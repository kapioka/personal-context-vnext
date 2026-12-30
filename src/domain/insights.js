import { insertRows } from './insert-rows.js';
import {
  CONFIDENCES,
  INSIGHT_STATUSES,
  INSIGHT_TYPES,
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

export async function createInsight(db, input) {
  const plan = await prepareInsightCreation(db, input);
  if (!plan.existing) await db.batch(insightCreationStatements(db,[plan]));
  return { insight: await getInsight(db, plan.id), duplicate: Boolean(plan.existing) };
}

export async function prepareInsightCreation(db, input, options = {}) {
  const sourceIds = normalizeSourceIds(input.source_event_ids ?? []);
  if (options.events) {
    if (sourceIds.some(id => !options.events.has(id))) throw new DomainError('source_event_not_found','Source event not found',404);
  } else await requireEvents(db, sourceIds);

  const normalized = {
    insight_id: requireStableId(input.insight_id, "insight_id"),
    type: requireEnum(input.type, "type", INSIGHT_TYPES),
    title: requireText(input.title, "title", { min: 1, max: 500 }),
    statement: requireText(input.statement, "statement", { min: 1, max: 12000 }),
    status: requireEnum(input.status ?? "candidate", "status", INSIGHT_STATUSES),
    confidence: requireEnum(input.confidence ?? "tentative", "confidence", CONFIDENCES),
    sensitivity: requireEnum(input.sensitivity ?? "normal", "sensitivity", SENSITIVITIES),
    source_event_ids: sourceIds
  };

  if (normalized.status !== "candidate") {
    throw new DomainError(
      "invalid_insight_initial_status",
      "New AI-generated insights must enter as candidate",
      422
    );
  }

  const contentHash = await sha256Hex(stableJson(normalized));
  const existing = options.existing !== undefined ? options.existing : await db.prepare(
    "SELECT * FROM insights WHERE insight_id = ?1"
  ).bind(normalized.insight_id).first();

  if (existing) {
    if (existing.content_hash === contentHash) {
      return { id: normalized.insight_id, existing, normalized };
    }
    throw new DomainError(
      "insight_identity_conflict",
      "The same insight_id already exists with different content",
      409
    );
  }

  const timestamp = options.at ?? nowIso();
  const mutationId = newStableId("mutation");
  return { id: normalized.insight_id, normalized, row: [normalized.insight_id,normalized.type,normalized.title,normalized.statement,normalized.status,normalized.confidence,normalized.sensitivity,contentHash,1,mutationId,timestamp,timestamp],
    sources: sourceIds.map(id => [normalized.insight_id,id,'supports',timestamp]) };
}

export function insightCreationStatements(db, plans) {
  const fresh=plans.filter(p => !p.existing);
  return [...insertRows(db,'insights',['insight_id', 'type', 'title', 'statement', 'status', 'confidence', 'sensitivity', 'content_hash', 'version', 'last_mutation_id', 'created_at', 'updated_at'],fresh.map(p=>p.row)),
    ...insertRows(db,'insight_sources',['insight_id','event_id','relation','created_at'],fresh.flatMap(p=>p.sources))];
}

export async function getInsight(db, insightId) {
  const id = requireStableId(insightId, "insight_id");
  const row = await db.prepare("SELECT * FROM insights WHERE insight_id = ?1").bind(id).first();
  if (!row) throw new DomainError("insight_not_found", "Insight not found", 404);

  const sources = await db.prepare(
    `SELECT event_id, relation
     FROM insight_sources
     WHERE insight_id = ?1
     ORDER BY event_id ASC`
  ).bind(id).all();

  return {
    ...decodeInsight(row),
    sources: sources.results ?? []
  };
}

export async function listInsights(db, query = {}) {
  const type = query.type ? requireEnum(query.type, "type", INSIGHT_TYPES) : null;
  const status = query.status ? requireEnum(query.status, "status", INSIGHT_STATUSES) : null;
  const limit = parseLimit(query.limit, 50, 100);

  let sql = "SELECT * FROM insights";
  const clauses = [];
  const values = [];
  if (type) {
    values.push(type);
    clauses.push(`type = ?${values.length}`);
  }
  if (status) {
    values.push(status);
    clauses.push(`status = ?${values.length}`);
  }
  if (clauses.length) sql += " WHERE " + clauses.join(" AND ");
  values.push(limit);
  sql += ` ORDER BY updated_at DESC, insight_id ASC LIMIT ?${values.length}`;

  const result = await db.prepare(sql).bind(...values).all();
  return (result.results ?? []).map(decodeInsight);
}

function normalizeSourceIds(value) {
  if (!Array.isArray(value) || value.length > 50) {
    throw new DomainError("validation_error", "source_event_ids must be an array of at most 50 IDs", 400);
  }
  return [...new Set(value.map((id) => requireStableId(id, "source_event_ids[]")))].sort();
}

async function requireEvents(db, sourceIds) {
  if (sourceIds.length === 0) return;
  const results = await db.batch(
    sourceIds.map((id) =>
      db.prepare("SELECT event_id FROM events WHERE event_id = ?1").bind(id)
    )
  );
  for (let index = 0; index < sourceIds.length; index += 1) {
    if (!results?.[index]?.results?.[0]) {
      throw new DomainError("source_event_not_found", `Source event not found: ${sourceIds[index]}`, 404);
    }
  }
}

function decodeInsight(row) {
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
