import { insertRows } from './insert-rows.js';
import {
  CONFIDENCES,
  RELATION_BASES,
  RELATION_STATUSES,
  SENSITIVITIES
} from "./constants.js";
import { DomainError } from "./errors.js";
import {
  newStableId,
  nowIso,
  parseLimit,
  requireEnum,
  requireStableId,
  requireText,
  sha256Hex,
  stableJson
} from "./utils.js";

export async function createRelation(db, input) {
  const prepared = await prepareRelationCreation(db, input);
  if (prepared.existing) return { relation: decodeRelation(prepared.existing), duplicate: true };
  await db.batch(relationCreationStatements(db,[prepared]));
  const row=await db.prepare('SELECT * FROM relations WHERE relation_id=?1').bind(prepared.id).first();
  return { relation: decodeRelation(row), duplicate: false };
}

// Shared validation and insert plan for atomic additive maintenance.
export async function prepareRelationCreation(db, input, options = {}) {
  const normalized = await normalizeRelationInput(db, input, options);
  const contentHash = await sha256Hex(stableJson(normalized));
  const existing = options.existing !== undefined ? options.existing : await db.prepare(
    "SELECT * FROM relations WHERE relation_id = ?1"
  ).bind(normalized.relation_id).first();

  if (existing) {
    if (existing.content_hash === contentHash) {
      return { id: normalized.relation_id, existing, normalized };
    }
    throw new DomainError(
      "relation_identity_conflict",
      "The same relation_id already exists with different content",
      409
    );
  }

  const timestamp = options.at ?? nowIso();
  const mutationId = newStableId("mutation");
  const plan = { id: normalized.relation_id, normalized, row: [normalized.relation_id,normalized.source_type,normalized.source_id,normalized.relation_type,normalized.target_type,normalized.target_id,normalized.basis,normalized.confidence,normalized.status,normalized.evidence_event_id,normalized.sensitivity,contentHash,1,mutationId,timestamp,timestamp] };
  plan.statement = relationCreationStatements(db,[plan])[0];
  return plan;
}

export function relationCreationStatements(db, plans) {
  return insertRows(db,'relations',['relation_id','source_type','source_id','relation_type','target_type','target_id','basis','confidence','status','evidence_event_id','sensitivity','content_hash','version','last_mutation_id','created_at','updated_at'],plans.filter(p=>!p.existing).map(p=>p.row));
}

export async function listRelations(db, query = {}) {
  const status = query.status ? requireEnum(query.status, "status", RELATION_STATUSES) : null;
  const limit = parseLimit(query.limit, 50, 100);

  const result = status
    ? await db.prepare(
        "SELECT * FROM relations WHERE status = ?1 ORDER BY updated_at DESC, relation_id ASC LIMIT ?2"
      ).bind(status, limit).all()
    : await db.prepare(
        "SELECT * FROM relations ORDER BY updated_at DESC, relation_id ASC LIMIT ?1"
      ).bind(limit).all();

  return (result.results ?? []).map(decodeRelation);
}

async function normalizeRelationInput(db, input, options = {}) {
  const evidenceEventId = input.evidence_event_id
    ? requireStableId(input.evidence_event_id, "evidence_event_id")
    : null;

  let evidenceEvent = null;
  if (evidenceEventId) {
    evidenceEvent = options.events ? options.events.get(evidenceEventId) : await db.prepare(
      "SELECT event_id, evidence_basis FROM events WHERE event_id = ?1"
    ).bind(evidenceEventId).first();
    if (!evidenceEvent) {
      throw new DomainError(
        "source_event_not_found",
        "Evidence event not found",
        404
      );
    }
  }

  const value = {
    relation_id: requireStableId(input.relation_id, "relation_id"),
    source_type: requireStableId(input.source_type, "source_type"),
    source_id: requireStableId(input.source_id, "source_id"),
    relation_type: requireStableId(input.relation_type, "relation_type"),
    target_type: requireStableId(input.target_type, "target_type"),
    target_id: requireStableId(input.target_id, "target_id"),
    basis: requireEnum(input.basis ?? "inferred", "basis", RELATION_BASES),
    confidence: requireEnum(input.confidence ?? "tentative", "confidence", CONFIDENCES),
    status: requireEnum(input.status ?? "candidate", "status", RELATION_STATUSES),
    evidence_event_id: evidenceEventId,
    sensitivity: requireEnum(input.sensitivity ?? "normal", "sensitivity", SENSITIVITIES)
  };

  if (
    value.source_type === value.target_type &&
    value.source_id === value.target_id
  ) {
    throw new DomainError(
      "validation_error",
      "Relation cannot target itself",
      400
    );
  }

  await ensureKnownEntityExists(
    db,
    value.source_type,
    value.source_id,
    "source", options.entities
  );
  await ensureKnownEntityExists(
    db,
    value.target_type,
    value.target_id,
    "target", options.entities
  );

  validateRelationEvidence(value, evidenceEvent);

  return value;
}

const EXPLICIT_EVENT_BASES = new Set([
  "user_explicit",
  "user_confirmed",
  "user_authored",
  "external_source"
]);

export function validateRelationEvidence(relation, evidenceEvent) {
  if (relation.basis === "inferred") {
    if (relation.status === "confirmed") {
      throw new DomainError(
        "inferred_relation_not_confirmed",
        "An inferred relation must remain candidate until independently confirmed",
        422
      );
    }
    return;
  }

  if (!evidenceEvent) {
    throw new DomainError(
      "relation_evidence_required",
      `${relation.basis} relation requires an evidence Event`,
      422
    );
  }

  if (
    relation.basis === "explicit" &&
    !EXPLICIT_EVENT_BASES.has(evidenceEvent.evidence_basis)
  ) {
    throw new DomainError(
      "insufficient_relation_evidence",
      "Explicit relation requires explicit/user-authored/external evidence",
      422
    );
  }

  if (
    relation.basis === "tool_verified" &&
    evidenceEvent.evidence_basis !== "tool_verified"
  ) {
    throw new DomainError(
      "insufficient_relation_evidence",
      "Tool-verified relation requires tool-verified evidence",
      422
    );
  }
}

async function ensureKnownEntityExists(db, type, id, role, entities) {
  const tables = {
    event: ["events", "event_id"],
    knowledge: ["knowledge", "knowledge_id"],
    task: ["tasks", "task_id"],
    insight: ["insights", "insight_id"]
  };

  const mapping = tables[type];
  if (!mapping) return;

  if (entities) {
    if (!entities.has(`${type}:${id}`)) throw new DomainError('relation_entity_not_found',`Relation ${role} does not exist`,404);
    return;
  }
  const [table, column] = mapping;
  const row = await db.prepare(
    `SELECT ${column} AS id
     FROM ${table}
     WHERE ${column} = ?1`
  ).bind(id).first();

  if (!row) {
    throw new DomainError(
      "relation_entity_not_found",
      `Relation ${role} does not exist: ${type}:${id}`,
      404
    );
  }
}

function decodeRelation(row) {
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
