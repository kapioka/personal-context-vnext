import { insertRows } from './insert-rows.js';
import {
  SENSITIVITIES,
  TASK_STATUSES
} from "./constants.js";
import { DomainError } from "./errors.js";
import {
  newStableId,
  normalizeIso,
  nowIso,
  optionalText,
  parseLimit,
  requireEnum,
  requireStableId,
  requireText,
  sha256Hex,
  stableJson
} from "./utils.js";

const TASK_TRANSITIONS = {
  open: new Set(["in_progress", "blocked", "deferred", "done", "cancelled", "archived"]),
  in_progress: new Set(["open", "blocked", "deferred", "done", "cancelled", "archived"]),
  blocked: new Set(["open", "in_progress", "deferred", "cancelled", "archived"]),
  deferred: new Set(["open", "in_progress", "cancelled", "archived"]),
  done: new Set(["archived"]),
  cancelled: new Set(["archived"]),
  archived: new Set()
};

export async function createTask(db, input, options = {}) {
  const plan = await prepareTaskCreation(db, input, options);
  if (!plan.existing) await db.batch(taskCreationStatements(db,[plan]));
  return { task: await getTask(db, plan.id), duplicate: Boolean(plan.existing) };
}

export async function prepareTaskCreation(db, input, options = {}) {
  const normalized = await normalizeTaskInput(db, input, options);
  const preserveHistoricalTimestamps =
    options.preserveHistoricalTimestamps === true;
  const contentHash = await sha256Hex(stableJson(taskSnapshot(normalized)));

  const existing = options.existing !== undefined ? options.existing : await db.prepare(
    "SELECT * FROM tasks WHERE task_id = ?1"
  ).bind(normalized.task_id).first();

  if (existing) {
    if (existing.content_hash === contentHash) {
      return { id: normalized.task_id, existing, normalized };
    }
    throw new DomainError(
      "task_identity_conflict",
      "The same task_id already exists with different content",
      409
    );
  }

  const timestamp = options.at ?? nowIso();
  const mutationId = newStableId("mutation");
  const createdAt = preserveHistoricalTimestamps && normalized.created_at
    ? normalized.created_at
    : timestamp;
  const completedAt = normalized.status === "done"
    ? (
        preserveHistoricalTimestamps && normalized.completed_at
          ? normalized.completed_at
          : timestamp
      )
    : null;
  const updatedAt = preserveHistoricalTimestamps
    ? (completedAt ?? createdAt)
    : timestamp;

  return { id: normalized.task_id, normalized, row: [normalized.task_id,normalized.title,normalized.description,normalized.status,normalized.project_key,normalized.due_at,normalized.deferred_until,normalized.origin_event_id,normalized.sensitivity,contentHash,1,mutationId,createdAt,completedAt,updatedAt] };
}

export function taskCreationStatements(db, plans) {
  return insertRows(db,'tasks',['task_id','title','description','status','project_key','due_at','deferred_until','origin_event_id','sensitivity','content_hash','version','last_mutation_id','created_at','completed_at','updated_at'],plans.filter(p=>!p.existing).map(p=>p.row));
}

export async function getTask(db, taskId) {
  const id = requireStableId(taskId, "task_id");
  const row = await db.prepare("SELECT * FROM tasks WHERE task_id = ?1").bind(id).first();
  if (!row) throw new DomainError("task_not_found", "Task not found", 404);
  return decodeTask(row);
}

export async function listTasks(db, query = {}) {
  const status = query.status ? requireEnum(query.status, "status", TASK_STATUSES) : null;
  const limit = parseLimit(query.limit, 50, 100);

  const result = status
    ? await db.prepare(
        "SELECT * FROM tasks WHERE status = ?1 ORDER BY updated_at DESC, task_id ASC LIMIT ?2"
      ).bind(status, limit).all()
    : await db.prepare(
        "SELECT * FROM tasks ORDER BY updated_at DESC, task_id ASC LIMIT ?1"
      ).bind(limit).all();

  return (result.results ?? []).map(decodeTask);
}

export async function transitionTask(db, taskId, input, options = {}) {
  const id = requireStableId(taskId, "task_id");
  const deterministicMutationId = options.mutationId
    ? requireStableId(options.mutationId, "mutation_id")
    : null;
  const expectedStatus = requireEnum(input.expected_status, "expected_status", TASK_STATUSES);
  const targetStatus = requireEnum(input.status, "status", TASK_STATUSES);

  if (!TASK_TRANSITIONS[expectedStatus]?.has(targetStatus)) {
    throw new DomainError(
      "invalid_task_transition",
      `Task cannot transition from ${expectedStatus} to ${targetStatus}`,
      422
    );
  }

  const current = await db.prepare(
    "SELECT * FROM tasks WHERE task_id = ?1"
  ).bind(id).first();
  if (!current) throw new DomainError("task_not_found", "Task not found", 404);

  if (deterministicMutationId && current.last_mutation_id === deterministicMutationId) {
    return decodeTask(current);
  }

  if (options.expectedVersion !== undefined && Number(current.version) !== options.expectedVersion) {
    throw new DomainError('revision_conflict', 'Task revision changed', 409);
  }

  if (current.status !== expectedStatus) {
    throw new DomainError(
      "task_state_conflict",
      "Task status changed before this transition was applied",
      409
    );
  }

  const next = {
    task_id: id,
    title: current.title,
    description: current.description,
    status: targetStatus,
    project_key: current.project_key,
    due_at: current.due_at,
    deferred_until: targetStatus === "deferred"
      ? normalizeIso(input.deferred_until, "deferred_until", { nullable: false })
      : null,
    origin_event_id: current.origin_event_id,
    sensitivity: current.sensitivity
  };

  if (targetStatus === "deferred" && !next.deferred_until) {
    throw new DomainError("validation_error", "deferred task requires deferred_until", 400);
  }
  const contentHash = await sha256Hex(stableJson(taskSnapshot(next)));
  const mutationId = deterministicMutationId ?? newStableId("mutation");
  const timestamp = nowIso();
  const completedAt = targetStatus === "done" ? timestamp : current.completed_at;
  const nextVersion = Number(current.version) + 1;

  const row = await db.prepare(
    `UPDATE tasks
     SET status = ?1,
         deferred_until = ?2,
         completed_at = ?3,
         content_hash = ?4,
         version = ?5,
         last_mutation_id = ?6,
         updated_at = ?7
     WHERE task_id = ?8 AND status = ?9 AND version = ?10
     RETURNING *`
  ).bind(
    targetStatus,
    next.deferred_until,
    completedAt,
    contentHash,
    nextVersion,
    mutationId,
    timestamp,
    id,
    expectedStatus,
    Number(current.version)
  ).first();

  if (!row) {
    throw new DomainError(
      "task_state_conflict",
      "Task changed before this transition was applied",
      409
    );
  }

  return decodeTask(row);
}

async function normalizeTaskInput(db, input, options = {}) {
  const originEventId = input.origin_event_id
    ? requireStableId(input.origin_event_id, "origin_event_id")
    : null;

  if (originEventId) {
    const event = options.events ? options.events.get(originEventId) : await db.prepare(
      "SELECT event_id FROM events WHERE event_id = ?1"
    ).bind(originEventId).first();
    if (!event) throw new DomainError("source_event_not_found", "Origin event not found", 404);
  }

  const value = {
    task_id: requireStableId(input.task_id, "task_id"),
    title: requireText(input.title, "title", { min: 1, max: 500 }),
    description: optionalText(input.description, "description", { min: 1, max: 12000 }),
    status: requireEnum(input.status ?? "open", "status", TASK_STATUSES),
    project_key: optionalText(input.project_key, "project_key", { min: 1, max: 300 }),
    due_at: normalizeIso(input.due_at, "due_at"),
    deferred_until: normalizeIso(input.deferred_until, "deferred_until"),
    origin_event_id: originEventId,
    sensitivity: requireEnum(input.sensitivity ?? "normal", "sensitivity", SENSITIVITIES),
    created_at: normalizeIso(input.created_at, "created_at"),
    completed_at: normalizeIso(input.completed_at, "completed_at")
  };

  if (value.status === "deferred" && !value.deferred_until) {
    throw new DomainError("validation_error", "deferred task requires deferred_until", 400);
  }
  return value;
}

function taskSnapshot(value) {
  return {
    task_id: value.task_id,
    title: value.title,
    description: value.description ?? null,
    status: value.status,
    project_key: value.project_key ?? null,
    due_at: value.due_at ?? null,
    deferred_until: value.deferred_until ?? null,
    origin_event_id: value.origin_event_id ?? null,
    sensitivity: value.sensitivity
  };
}

function decodeTask(row) {
  const {
    content_hash,
    last_mutation_id,
    ...publicRow
  } = row;
  return {
    ...publicRow,
    version: Number(row.version)
  };
}
