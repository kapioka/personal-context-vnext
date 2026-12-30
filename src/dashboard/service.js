import { eventReviewSummary } from '../context/owner-judgment.js';
import {
  EVIDENCE_BASES,
  EVENT_STATUSES,
  INSIGHT_STATUSES,
  INSIGHT_TYPES,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_STATUSES,
  TASK_STATUSES
} from "../domain/constants.js";
import { DomainError } from "../domain/errors.js";
import { getEvent } from "../domain/events.js";
import {
  getKnowledge,
  listKnowledgeRevisions
} from "../domain/knowledge.js";
import { parseLimit, requireEnum, requireStableId } from "../domain/utils.js";

export async function getDashboardOverview(db) {
  const results = await db.batch([
    db.prepare("SELECT COUNT(*) AS count FROM events_with_review_status WHERE status = 'pending'"),
    db.prepare("SELECT COUNT(*) AS count FROM events_with_review_status WHERE status = 'needs_review'"),
    db.prepare("SELECT COUNT(*) AS count FROM knowledge WHERE status = 'needs_review'"),
    db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE status IN ('open','in_progress','blocked','deferred')"),
    db.prepare("SELECT COUNT(*) AS count FROM insights WHERE status = 'candidate'"),
    db.prepare(
      `SELECT * FROM review_runs
       ORDER BY COALESCE(completed_at, started_at) DESC, run_id DESC
       LIMIT 1`
    ),
    db.prepare(
      `SELECT key, value, updated_at
       FROM system_meta
       WHERE key IN (
         'schema_version',
         'backup_last_status',
         'backup_last_success',
         'mcp_last_status',
         'mcp_last_success'
       )`
    ),
    db.prepare(
      `SELECT captured_at AS at, 'event' AS entity_type, event_id AS entity_id,
              summary AS title, status
       FROM events_with_review_status
       UNION ALL
       SELECT updated_at AS at, 'knowledge' AS entity_type, knowledge_id AS entity_id,
              title, status
       FROM knowledge
       UNION ALL
       SELECT updated_at AS at, 'task' AS entity_type, task_id AS entity_id,
              title, status
       FROM tasks
       UNION ALL
       SELECT updated_at AS at, 'insight' AS entity_type, insight_id AS entity_id,
              title, status
       FROM insights
       ORDER BY at DESC
       LIMIT 12`
    )
  ]);

  const meta = {};
  for (const row of results?.[6]?.results ?? []) {
    meta[row.key] = {
      value: row.value,
      updated_at: row.updated_at
    };
  }

  const lastRun = results?.[5]?.results?.[0] ?? null;

  return {
    event_review: await eventReviewSummary(db),
    counts: {
      pending_events: countResult(results, 0),
      needs_review_events: countResult(results, 1),
      needs_review_knowledge: countResult(results, 2),
      open_tasks: countResult(results, 3),
      candidate_insights: countResult(results, 4)
    },
    daily_review: lastRun
      ? normalizeRun(lastRun)
      : { status: "not_run_yet" },
    components: {
      d1: {
        status: "ok",
        schema_version: meta.schema_version?.value ?? "unknown"
      },
      mcp: componentState(meta, "mcp"),
      backup: componentState(meta, "backup")
    },
    recent_activity: results?.[7]?.results ?? []
  };
}

export async function listDashboardEvents(db, query = {}) {
  const limit = parseLimit(query.limit, 50, 100);
  const offset = parseOffset(query.offset);
  const evidence = query.evidence_basis
    ? requireEnum(query.evidence_basis, "evidence_basis", EVIDENCE_BASES)
    : null;
  const status = query.status
    ? requireEnum(query.status, "status", EVENT_STATUSES)
    : null;

  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`status = ?${params.length}`);
  }
  if (evidence) {
    params.push(evidence);
    conditions.push(`evidence_basis = ?${params.length}`);
  }

  let sql = `SELECT event_id, source_type, source_key, occurred_at, captured_at,
                    summary, evidence_basis, sensitivity, status
             FROM events_with_review_status`;
  if (conditions.length) sql += " WHERE " + conditions.join(" AND ");
  params.push(limit);
  sql += ` ORDER BY captured_at DESC, event_id DESC LIMIT ?${params.length}`;
  params.push(offset);
  sql += ` OFFSET ?${params.length}`;

  const result = await db.prepare(sql).bind(...params).all();
  return result.results ?? [];
}

export async function getDashboardEventDetail(db, eventId) {
  const event = await getEvent(db, eventId);
  const id = event.event_id;

  const results = await db.batch([
    db.prepare(
      `SELECT k.knowledge_id, k.kind, k.title, k.status, ks.relation
       FROM knowledge_sources ks
       JOIN knowledge k ON k.knowledge_id = ks.knowledge_id
       WHERE ks.event_id = ?1
       ORDER BY k.updated_at DESC`
    ).bind(id),
    db.prepare(
      `SELECT task_id, title, status, project_key
       FROM tasks
       WHERE origin_event_id = ?1
       ORDER BY updated_at DESC`
    ).bind(id),
    db.prepare(
      `SELECT i.insight_id, i.type, i.title, i.status, s.relation
       FROM insight_sources s
       JOIN insights i ON i.insight_id = s.insight_id
       WHERE s.event_id = ?1
       ORDER BY i.updated_at DESC`
    ).bind(id),
    db.prepare(
      `SELECT relation_id, source_type, source_id, relation_type,
              target_type, target_id, basis, confidence, status
       FROM relations
       WHERE evidence_event_id = ?1
       ORDER BY updated_at DESC`
    ).bind(id)
  ]);

  return {
    event,
    downstream: {
      knowledge: results?.[0]?.results ?? [],
      tasks: results?.[1]?.results ?? [],
      insights: results?.[2]?.results ?? [],
      relations: results?.[3]?.results ?? []
    }
  };
}

export async function listDashboardKnowledge(db, query = {}) {
  const limit = parseLimit(query.limit, 50, 100);
  const offset = parseOffset(query.offset);
  const kind = query.kind
    ? requireEnum(query.kind, "kind", KNOWLEDGE_KINDS)
    : null;
  const status = query.status
    ? requireEnum(query.status, "status", KNOWLEDGE_STATUSES)
    : null;
  const conditions = [];
  const params = [];

  if (kind) {
    params.push(kind);
    conditions.push(`kind = ?${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`status = ?${params.length}`);
  }

  let sql = `SELECT knowledge_id, kind, title, statement, status, confidence,
                    sensitivity, valid_from, valid_to, superseded_by_id,
                    version, created_at, updated_at
             FROM knowledge`;
  if (conditions.length) sql += " WHERE " + conditions.join(" AND ");
  params.push(limit);
  sql += ` ORDER BY updated_at DESC, knowledge_id ASC LIMIT ?${params.length}`;
  params.push(offset);
  sql += ` OFFSET ?${params.length}`;

  const result = await db.prepare(sql).bind(...params).all();
  return result.results ?? [];
}

export async function getDashboardKnowledgeDetail(db, knowledgeId) {
  const id = requireStableId(knowledgeId, "knowledge_id");
  const knowledge = await getKnowledge(db, id);
  const revisions = await listKnowledgeRevisions(db, id);

  const results = await db.batch([
    db.prepare(
      `SELECT relation_id, source_type, source_id, relation_type,
              target_type, target_id, basis, confidence, status
       FROM relations
       WHERE (source_type = 'knowledge' AND source_id = ?1)
          OR (target_type = 'knowledge' AND target_id = ?1)
       ORDER BY updated_at DESC`
    ).bind(id),
    db.prepare(
      `SELECT knowledge_id, kind, title, status
       FROM knowledge
       WHERE superseded_by_id = ?1
       ORDER BY updated_at DESC`
    ).bind(id)
  ]);

  return {
    knowledge,
    revisions,
    relations: results?.[0]?.results ?? [],
    superseded_history: results?.[1]?.results ?? []
  };
}

export async function listDashboardTasks(db, query = {}) {
  const limit = parseLimit(query.limit, 50, 100);
  const offset = parseOffset(query.offset);
  const status = query.status
    ? requireEnum(query.status, "status", TASK_STATUSES)
    : null;
  const project = query.project_key || null;
  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`status = ?${params.length}`);
  }
  if (project) {
    params.push(project);
    conditions.push(`project_key = ?${params.length}`);
  }

  let sql = `SELECT task_id, title, description, status, project_key, due_at,
                    deferred_until, origin_event_id, sensitivity,
                    created_at, completed_at, updated_at, version
             FROM tasks`;
  if (conditions.length) sql += " WHERE " + conditions.join(" AND ");
  params.push(limit);
  sql += ` ORDER BY
             CASE status
               WHEN 'blocked' THEN 0
               WHEN 'in_progress' THEN 1
               WHEN 'open' THEN 2
               WHEN 'deferred' THEN 3
               ELSE 4
             END,
             COALESCE(due_at, '9999-12-31T23:59:59Z'),
             updated_at DESC, task_id ASC
           LIMIT ?${params.length}`;
  params.push(offset);
  sql += ` OFFSET ?${params.length}`;

  const result = await db.prepare(sql).bind(...params).all();
  return result.results ?? [];
}

export async function getDashboardTaskDetail(db, taskId) {
  const id = requireStableId(taskId, "task_id");
  const task = await db.prepare(
    `SELECT task_id, title, description, status, project_key, due_at,
            deferred_until, origin_event_id, sensitivity,
            created_at, completed_at, updated_at, version
     FROM tasks
     WHERE task_id = ?1`
  ).bind(id).first();

  if (!task) throw new DomainError("task_not_found", "Task not found", 404);

  const results = await db.batch([
    task.origin_event_id
      ? db.prepare(
          `SELECT event_id, source_type, source_key, occurred_at, captured_at,
                  summary, evidence_basis, sensitivity, status
           FROM events_with_review_status
           WHERE event_id = ?1`
        ).bind(task.origin_event_id)
      : db.prepare("SELECT NULL AS event_id WHERE 0"),
    db.prepare(
      `SELECT relation_id, source_type, source_id, relation_type,
              target_type, target_id, basis, confidence, status
       FROM relations
       WHERE (source_type = 'task' AND source_id = ?1)
          OR (target_type = 'task' AND target_id = ?1)
       ORDER BY updated_at DESC`
    ).bind(id)
  ]);

  return {
    task: {
      ...task,
      version: Number(task.version)
    },
    origin_event: results?.[0]?.results?.[0] ?? null,
    relations: results?.[1]?.results ?? []
  };
}

export async function getDashboardInsightDetail(db, insightId) {
  const id = requireStableId(insightId, "insight_id");
  const insight = await db.prepare(
    `SELECT insight_id, type, title, statement, status, confidence,
            sensitivity, created_at, updated_at, version
     FROM insights
     WHERE insight_id = ?1`
  ).bind(id).first();

  if (!insight) throw new DomainError("insight_not_found", "Insight not found", 404);

  const results = await db.batch([
    db.prepare(
      `SELECT e.event_id, e.source_type, e.source_key, e.occurred_at,
              e.captured_at, e.summary, e.evidence_basis, e.sensitivity,
              e.status, s.relation
       FROM insight_sources s
       JOIN events e ON e.event_id = s.event_id
       WHERE s.insight_id = ?1
       ORDER BY e.captured_at DESC, e.event_id ASC`
    ).bind(id),
    db.prepare(
      `SELECT relation_id, source_type, source_id, relation_type,
              target_type, target_id, basis, confidence, status
       FROM relations
       WHERE (source_type = 'insight' AND source_id = ?1)
          OR (target_type = 'insight' AND target_id = ?1)
       ORDER BY updated_at DESC`
    ).bind(id)
  ]);

  return {
    insight: {
      ...insight,
      version: Number(insight.version)
    },
    sources: results?.[0]?.results ?? [],
    relations: results?.[1]?.results ?? []
  };
}

export async function listDashboardInsights(db, query = {}) {
  const limit = parseLimit(query.limit, 50, 100);
  const offset = parseOffset(query.offset);
  const type = query.type
    ? requireEnum(query.type, "type", INSIGHT_TYPES)
    : null;
  const status = query.status
    ? requireEnum(query.status, "status", INSIGHT_STATUSES)
    : null;
  const conditions = [];
  const params = [];

  if (type) {
    params.push(type);
    conditions.push(`type = ?${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`status = ?${params.length}`);
  }

  let sql = `SELECT insight_id, type, title, statement, status, confidence,
                    sensitivity, created_at, updated_at,
                    CASE WHEN status='candidate' THEN CASE WHEN EXISTS(
                      SELECT 1 FROM work_item_requests r
                      WHERE json_extract(r.result_json,'$.operation')='insight_judgment'
                        AND json_extract(r.result_json,'$.insight_id')=insights.insight_id
                        AND json_extract(r.result_json,'$.version')=insights.version
                        AND json_extract(r.result_json,'$.decision')='defer'
                    ) THEN 'deferred' ELSE 'unjudged' END ELSE status END AS judgment_state
             FROM insights`;
  if (conditions.length) sql += " WHERE " + conditions.join(" AND ");
  params.push(limit);
  sql += ` ORDER BY updated_at DESC, insight_id ASC LIMIT ?${params.length}`;
  params.push(offset);
  sql += ` OFFSET ?${params.length}`;

  const result = await db.prepare(sql).bind(...params).all();
  return result.results ?? [];
}

export async function listDashboardRuns(db, query = {}) {
  const limit = parseLimit(query.limit, 30, 100);
  const offset = parseOffset(query.offset);
  const result = await db.prepare(
    `SELECT *
     FROM review_runs
     ORDER BY COALESCE(completed_at, started_at) DESC, run_id DESC
     LIMIT ?1 OFFSET ?2`
  ).bind(limit, offset).all();

  return (result.results ?? []).map(normalizeRun);
}

function parseOffset(value) {
  if (value === undefined || value === null || value === "") return 0;
  if (!/^\d+$/.test(String(value)) || Number(value) > 100000) {
    throw new DomainError("validation_error", "offset must be an integer between 0 and 100000", 400);
  }
  return Number(value);
}

function countResult(results, index) {
  return Number(results?.[index]?.results?.[0]?.count ?? 0);
}

function componentState(meta, prefix) {
  const status = meta[`${prefix}_last_status`]?.value;
  if (!status) return { status: "not_configured" };

  return {
    status,
    last_success: meta[`${prefix}_last_success`]?.value ?? null,
    updated_at: meta[`${prefix}_last_status`]?.updated_at ?? null
  };
}

function normalizeRun(row) {
  return {
    ...row,
    events_seen: Number(row.events_seen),
    knowledge_created: Number(row.knowledge_created),
    knowledge_updated: Number(row.knowledge_updated),
    tasks_updated: Number(row.tasks_updated),
    relations_created: Number(row.relations_created),
    insights_created: Number(row.insights_created),
    needs_review_count: Number(row.needs_review_count)
  };
}
