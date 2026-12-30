import { insertRows } from './insert-rows.js';
import {
  CONFIDENCES,
  INDEPENDENT_EVIDENCE_BASES,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_STATUSES,
  SENSITIVITIES,
  USER_EVIDENCE_BASES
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

const USER_OWNED_KINDS = new Set(["decision", "preference", "policy"]);

const KNOWLEDGE_TRANSITIONS = {
  candidate: new Set(["active", "needs_review", "archived"]),
  needs_review: new Set(["candidate", "active", "archived"]),
  active: new Set(["needs_review", "superseded", "archived"]),
  superseded: new Set(["archived"]),
  archived: new Set()
};

export async function createKnowledge(db, input, actor = "authenticated") {
  const plan = await prepareKnowledgeCreation(db, input, actor);
  if (!plan.existing) await db.batch(knowledgeCreationStatements(db,[plan]));
  return { knowledge: await getKnowledge(db, plan.id), duplicate: Boolean(plan.existing) };
}

export async function prepareKnowledgeCreation(db, input, actor = 'authenticated', options = {}) {
  const normalized = normalizeKnowledgeInput(input);
  const sourceEvents = options.events ? normalized.source_event_ids.map(id => options.events.get(id)) : await loadSourceEvents(db, normalized.source_event_ids);
  if (sourceEvents.some(e => !e)) throw new DomainError('source_event_not_found','Source event not found',404);
  validateKnowledgeEvidence(normalized.kind, normalized.status, sourceEvents);

  const contentHash = await hashKnowledge(normalized);
  const existing = options.existing !== undefined ? options.existing : await db.prepare(
    "SELECT * FROM knowledge WHERE knowledge_id = ?1"
  ).bind(normalized.knowledge_id).first();

  if (existing) {
    if (existing.content_hash === contentHash) {
      return { id: normalized.knowledge_id, existing, normalized };
    }
    throw new DomainError(
      "knowledge_identity_conflict",
      "The same knowledge_id already exists with different content",
      409
    );
  }

  const timestamp = options.at ?? nowIso();
  const mutationId = newStableId("mutation");
  const revisionId = newStableId("revision");
  const after = knowledgeSnapshot({
    ...normalized,
    version: 1,
    source_event_ids: normalized.source_event_ids
  });

  return { id: normalized.knowledge_id, normalized, row: [normalized.knowledge_id,normalized.kind,normalized.title,normalized.statement,stableJson(normalized.scope),normalized.status,normalized.confidence,normalized.sensitivity,normalized.valid_from,normalized.valid_to,null,contentHash,1,mutationId,timestamp,timestamp],
    sources: normalized.source_event_ids.map(id => [normalized.knowledge_id,id,'supports',timestamp]),
    revision: [revisionId,normalized.knowledge_id,1,null,stableJson(after),'create',actor,mutationId,timestamp] };
}

export function knowledgeCreationStatements(db, plans) {
  const fresh = plans.filter(p => !p.existing);
  return [...insertRows(db,'knowledge',['knowledge_id', 'kind', 'title', 'statement', 'scope_json', 'status', 'confidence', 'sensitivity', 'valid_from', 'valid_to', 'superseded_by_id', 'content_hash', 'version', 'last_mutation_id', 'created_at', 'updated_at'],fresh.map(p => p.row)),
    ...knowledgeSourceStatements(db,fresh.flatMap(p => p.sources)),
    ...insertRows(db,'knowledge_revisions',['revision_id','knowledge_id','revision_no','before_json','after_json','reason','actor','mutation_id','created_at'],fresh.map(p => p.revision))];
}

export function knowledgeSourceStatements(db, rows) {
  return insertRows(db,'knowledge_sources',['knowledge_id','event_id','relation','created_at'],rows);
}

export async function getKnowledge(db, knowledgeId) {
  const id = requireStableId(knowledgeId, "knowledge_id");
  const row = await db.prepare("SELECT * FROM knowledge WHERE knowledge_id = ?1").bind(id).first();
  if (!row) throw new DomainError("knowledge_not_found", "Knowledge not found", 404);

  const sourceResult = await db.prepare(
    `SELECT ks.event_id, ks.relation, e.evidence_basis, e.source_type, e.source_key
     FROM knowledge_sources ks
     JOIN events e ON e.event_id = ks.event_id
     WHERE ks.knowledge_id = ?1
     ORDER BY ks.event_id ASC`
  ).bind(id).all();

  return {
    ...decodeKnowledge(row),
    sources: sourceResult.results ?? []
  };
}

export async function addKnowledgeSource(db, knowledgeId, input) {
  const plan = await prepareKnowledgeSource(db, knowledgeId, input);
  const inserted = plan.existing ? null : await db.prepare(`INSERT INTO knowledge_sources
    (knowledge_id,event_id,relation,created_at) VALUES(?1,?2,?3,?4)
    ON CONFLICT(knowledge_id,event_id,relation) DO NOTHING RETURNING knowledge_id`).bind(...plan.row).first();
  return { knowledge: await getKnowledge(db, plan.id), duplicate: !inserted };
}

export async function prepareKnowledgeSource(db, knowledgeId, input, options = {}) {
  const id = requireStableId(knowledgeId,'knowledge_id'), eventId = requireStableId(input.event_id,'event_id');
  const relation = requireEnum(input.relation ?? 'supports','relation',['supports','contradicts','supersedes','context']);
  const knowledge = options.knowledge ?? await db.prepare('SELECT kind,status FROM knowledge WHERE knowledge_id=?1').bind(id).first();
  if (!knowledge) throw new DomainError('knowledge_not_found','Knowledge not found',404);
  const event = options.event ?? await db.prepare('SELECT evidence_basis FROM events WHERE event_id=?1').bind(eventId).first();
  if (!event) throw new DomainError('source_event_not_found','Source event not found',404);
  validateKnowledgeSourceEvidence(knowledge,relation,event);
  const existing = options.existing !== undefined ? options.existing : Boolean(await db.prepare(
    'SELECT 1 FROM knowledge_sources WHERE knowledge_id=?1 AND event_id=?2 AND relation=?3').bind(id,eventId,relation).first());
  return { id, existing, row: [id,eventId,relation,options.at ?? nowIso()] };
}

export async function listKnowledge(db, query = {}) {
  const kind = query.kind ? requireEnum(query.kind, "kind", KNOWLEDGE_KINDS) : null;
  const status = query.status ? requireEnum(query.status, "status", KNOWLEDGE_STATUSES) : null;
  const limit = parseLimit(query.limit, 50, 100);

  let sql = "SELECT * FROM knowledge";
  const conditions = [];
  const values = [];

  if (kind) {
    values.push(kind);
    conditions.push(`kind = ?${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`status = ?${values.length}`);
  }
  if (conditions.length) sql += " WHERE " + conditions.join(" AND ");
  values.push(limit);
  sql += ` ORDER BY updated_at DESC, knowledge_id ASC LIMIT ?${values.length}`;

  const result = await db.prepare(sql).bind(...values).all();
  return (result.results ?? []).map(decodeKnowledge);
}

export async function updateKnowledge(
  db,
  knowledgeId,
  input,
  actor = "authenticated",
  options = {}
) {
  const prepared = await prepareKnowledgeUpdate(db, knowledgeId, input, actor, options);
  if (prepared.existing) return getKnowledge(db, knowledgeId);
  const results = await db.batch(prepared.statements);
  if (!(results?.[0]?.results?.length > 0)) {
    throw new DomainError('knowledge_version_conflict', 'Knowledge changed before this update was applied', 409);
  }
  return getKnowledge(db, knowledgeId);
}

// A prepared source Event is validated by the Event domain and must be inserted
// in the caller's same guarded batch. Normal API updates never supply this option.
export async function prepareKnowledgeUpdate(db, knowledgeId, input, actor = 'authenticated', options = {}) {
  const id = requireStableId(knowledgeId, "knowledge_id");
  const deterministicMutationId = options.mutationId
    ? requireStableId(options.mutationId, "mutation_id")
    : null;
  const sourceEventId = options.sourceEventId
    ? requireStableId(options.sourceEventId, "source_event_id")
    : null;

  if (deterministicMutationId) {
    const prior = await db.prepare(
      `SELECT knowledge_id
       FROM knowledge_revisions
       WHERE mutation_id = ?1`
    ).bind(deterministicMutationId).first();

    if (prior) {
      if (prior.knowledge_id !== id) {
        throw new DomainError(
          "mutation_identity_conflict",
          "mutation_id is already associated with different knowledge",
          409
        );
      }
      return {existing:true};
    }
  }

  const expectedVersion = Number(input.expected_version);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new DomainError("validation_error", "expected_version must be a positive integer", 400);
  }

  const currentRow = await db.prepare(
    "SELECT * FROM knowledge WHERE knowledge_id = ?1"
  ).bind(id).first();
  if (!currentRow) throw new DomainError("knowledge_not_found", "Knowledge not found", 404);

  const current = decodeKnowledge(currentRow);
  if (Number(current.version) !== expectedVersion) {
    throw new DomainError(
      "knowledge_version_conflict",
      "Knowledge changed before this update was applied",
      409
    );
  }

  let sources = await loadKnowledgeSourceEvents(db, id);
  const previousSourceIds = sources.map((row) => row.event_id).sort();
  let sourceIds = [...previousSourceIds];
  let updateSource = null;

  if (sourceEventId) {
    updateSource = options.preparedSourceEvent?.event_id === sourceEventId
      ? options.preparedSourceEvent : await db.prepare(
      `SELECT event_id, evidence_basis, source_type, source_key
       FROM events
       WHERE event_id = ?1`
    ).bind(sourceEventId).first();

    if (!updateSource) {
      throw new DomainError(
        "source_event_not_found",
        "Knowledge update source event not found",
        404
      );
    }

    if (!sourceIds.includes(sourceEventId)) {
      sources = [...sources, updateSource];
      sourceIds = [...sourceIds, sourceEventId].sort();
    }
  }

  const next = {
    knowledge_id: id,
    kind: input.kind === undefined
      ? current.kind
      : requireEnum(input.kind, "kind", KNOWLEDGE_KINDS),
    title: input.title === undefined
      ? current.title
      : requireText(input.title, "title", { min: 1, max: 500 }),
    statement: input.statement === undefined
      ? current.statement
      : requireText(input.statement, "statement", { min: 1, max: 12000 }),
    scope: input.scope === undefined ? current.scope : normalizeScope(input.scope),
    status: input.status === undefined
      ? current.status
      : requireEnum(input.status, "status", KNOWLEDGE_STATUSES),
    confidence: input.confidence === undefined
      ? current.confidence
      : requireEnum(input.confidence, "confidence", CONFIDENCES),
    sensitivity: input.sensitivity === undefined
      ? current.sensitivity
      : requireEnum(input.sensitivity, "sensitivity", SENSITIVITIES),
    valid_from: input.valid_from === undefined
      ? current.valid_from
      : normalizeIso(input.valid_from, "valid_from"),
    valid_to: input.valid_to === undefined
      ? current.valid_to
      : normalizeIso(input.valid_to, "valid_to"),
    superseded_by_id: input.superseded_by_id === undefined
      ? current.superseded_by_id
      : (input.superseded_by_id === null
          ? null
          : requireStableId(input.superseded_by_id, "superseded_by_id")),
    source_event_ids: sourceIds
  };

  validateTemporalRange(next.valid_from, next.valid_to);
  validateKnowledgeTransition(current.status, next.status);

  if (next.superseded_by_id === id) {
    throw new DomainError("validation_error", "Knowledge cannot supersede itself", 400);
  }
  if (next.status === "superseded" && !next.superseded_by_id) {
    throw new DomainError(
      "validation_error",
      "superseded knowledge requires superseded_by_id",
      400
    );
  }
  if (next.status !== "superseded" && next.superseded_by_id && current.status !== "superseded") {
    throw new DomainError(
      "validation_error",
      "superseded_by_id is only valid for superseded knowledge",
      400
    );
  }
  if (next.superseded_by_id) {
    const replacement = await db.prepare(
      "SELECT knowledge_id FROM knowledge WHERE knowledge_id = ?1"
    ).bind(next.superseded_by_id).first();
    if (!replacement) {
      throw new DomainError("knowledge_not_found", "Replacement knowledge not found", 404);
    }
  }

  if (sourceEventId && next.status === "active") {
    if (!INDEPENDENT_EVIDENCE_BASES.has(updateSource.evidence_basis)) {
      throw new DomainError(
        "insufficient_update_evidence",
        "Active Knowledge updates require new independent evidence",
        422
      );
    }

    if (
      USER_OWNED_KINDS.has(next.kind) &&
      !USER_EVIDENCE_BASES.has(updateSource.evidence_basis)
    ) {
      throw new DomainError(
        "insufficient_user_evidence",
        "Active user-owned Knowledge updates require new explicit user evidence",
        422
      );
    }
  }

  validateKnowledgeEvidence(next.kind, next.status, sources);

  const nextVersion = expectedVersion + 1;
  const mutationId = deterministicMutationId ?? newStableId("mutation");
  const revisionId = deterministicMutationId
    ? `revision:${(await sha256Hex(deterministicMutationId)).slice(0, 48)}`
    : newStableId("revision");
  const timestamp = nowIso();
  const contentHash = await hashKnowledge(next);
  const reason = optionalText(input.reason, "reason", { min: 1, max: 1000 }) ?? "update";

  const beforeJson = stableJson(knowledgeSnapshot({
    ...current,
    source_event_ids: previousSourceIds
  }));
  const afterJson = stableJson(knowledgeSnapshot({
    ...next,
    version: nextVersion
  }));

  const statements = [
    db.prepare(
      `UPDATE knowledge
       SET kind = ?1,
           title = ?2,
           statement = ?3,
           scope_json = ?4,
           status = ?5,
           confidence = ?6,
           sensitivity = ?7,
           valid_from = ?8,
           valid_to = ?9,
           superseded_by_id = ?10,
           content_hash = ?11,
           version = ?12,
           last_mutation_id = ?13,
           updated_at = ?14
       WHERE knowledge_id = ?15 AND version = ?16
       RETURNING *`
    ).bind(
      next.kind,
      next.title,
      next.statement,
      stableJson(next.scope),
      next.status,
      next.confidence,
      next.sensitivity,
      next.valid_from,
      next.valid_to,
      next.superseded_by_id,
      contentHash,
      nextVersion,
      mutationId,
      timestamp,
      id,
      expectedVersion
    ),
    db.prepare(
      `INSERT INTO knowledge_revisions (
        revision_id, knowledge_id, revision_no, before_json, after_json,
        reason, actor, mutation_id, created_at
      )
      SELECT ?1, knowledge_id, ?2, ?3, ?4, ?5, ?6, ?7, ?8
      FROM knowledge
      WHERE knowledge_id = ?9 AND version = ?2 AND last_mutation_id = ?7`
    ).bind(
      revisionId,
      nextVersion,
      beforeJson,
      afterJson,
      reason,
      actor,
      mutationId,
      timestamp,
      id
    )
  ];

  if (sourceEventId && !previousSourceIds.includes(sourceEventId)) {
    statements.push(
      db.prepare(
        `INSERT INTO knowledge_sources (
          knowledge_id, event_id, relation, created_at
        )
        SELECT knowledge_id, ?1, 'supports', ?2
        FROM knowledge
        WHERE knowledge_id = ?3
          AND version = ?4
          AND last_mutation_id = ?5
        ON CONFLICT(knowledge_id, event_id, relation) DO NOTHING`
      ).bind(
        sourceEventId,
        timestamp,
        id,
        nextVersion,
        mutationId
      )
    );
  }

  return {statements, version:nextVersion, mutationId};
}

export async function listKnowledgeRevisions(db, knowledgeId) {
  const id = requireStableId(knowledgeId, "knowledge_id");
  const exists = await db.prepare(
    "SELECT knowledge_id FROM knowledge WHERE knowledge_id = ?1"
  ).bind(id).first();
  if (!exists) throw new DomainError("knowledge_not_found", "Knowledge not found", 404);

  const result = await db.prepare(
    `SELECT * FROM knowledge_revisions
     WHERE knowledge_id = ?1
     ORDER BY revision_no ASC`
  ).bind(id).all();

  return (result.results ?? []).map((row) => ({
    ...row,
    before: row.before_json ? JSON.parse(row.before_json) : null,
    after: JSON.parse(row.after_json),
    before_json: undefined,
    after_json: undefined
  }));
}

function normalizeKnowledgeInput(input) {
  const sourceIds = normalizeSourceIds(input.source_event_ids);
  const value = {
    knowledge_id: requireStableId(input.knowledge_id, "knowledge_id"),
    kind: requireEnum(input.kind, "kind", KNOWLEDGE_KINDS),
    title: requireText(input.title, "title", { min: 1, max: 500 }),
    statement: requireText(input.statement, "statement", { min: 1, max: 12000 }),
    scope: normalizeScope(input.scope ?? {}),
    status: requireEnum(input.status ?? "candidate", "status", KNOWLEDGE_STATUSES),
    confidence: requireEnum(input.confidence ?? "unknown", "confidence", CONFIDENCES),
    sensitivity: requireEnum(input.sensitivity ?? "normal", "sensitivity", SENSITIVITIES),
    valid_from: normalizeIso(input.valid_from, "valid_from"),
    valid_to: normalizeIso(input.valid_to, "valid_to"),
    source_event_ids: sourceIds
  };
  validateTemporalRange(value.valid_from, value.valid_to);
  return value;
}

function normalizeSourceIds(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
    throw new DomainError(
      "validation_error",
      "source_event_ids must contain 1..50 event IDs",
      400
    );
  }
  return [...new Set(value.map((id) => requireStableId(id, "source_event_ids[]")))].sort();
}

function normalizeScope(value) {
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new DomainError("validation_error", "scope must be a JSON object", 400);
  }
  return value;
}

function validateTemporalRange(validFrom, validTo) {
  if (validFrom && validTo && validTo < validFrom) {
    throw new DomainError("validation_error", "valid_to must not precede valid_from", 400);
  }
}

function validateKnowledgeTransition(from, to) {
  if (from === to) return;
  if (!KNOWLEDGE_TRANSITIONS[from]?.has(to)) {
    throw new DomainError(
      "invalid_knowledge_transition",
      `Knowledge cannot transition from ${from} to ${to}`,
      422
    );
  }
}

export function validateKnowledgeSourceEvidence(knowledge, relation, event) {
  if (relation === 'supports' && knowledge.status === 'active' && USER_OWNED_KINDS.has(knowledge.kind) &&
      ['assistant_proposal', 'assistant_inference'].includes(event.evidence_basis)) {
    throw new DomainError('insufficient_user_evidence',
      'Assistant proposal/inference cannot be added as supporting evidence for active user-owned knowledge', 422);
  }
}

export function validateKnowledgeEvidence(kind, status, sourceEvents) {
  if (status !== "active") return;

  const bases = new Set(sourceEvents.map((event) => event.evidence_basis));
  const hasIndependentEvidence = [...bases].some((basis) => INDEPENDENT_EVIDENCE_BASES.has(basis));

  if (!hasIndependentEvidence) {
    throw new DomainError(
      "insufficient_evidence",
      "Assistant proposal/inference alone cannot activate long-term knowledge",
      422
    );
  }

  if (USER_OWNED_KINDS.has(kind)) {
    const hasUserEvidence = [...bases].some((basis) => USER_EVIDENCE_BASES.has(basis));
    if (!hasUserEvidence) {
      throw new DomainError(
        "insufficient_user_evidence",
        `Active ${kind} knowledge requires explicit user evidence`,
        422
      );
    }
  }
}

async function loadSourceEvents(db, ids) {
  const sourceIds = normalizeSourceIds(ids);
  const results = await db.batch(
    sourceIds.map((id) =>
      db.prepare(
        "SELECT event_id, evidence_basis, source_type, source_key FROM events WHERE event_id = ?1"
      ).bind(id)
    )
  );

  const rows = [];
  for (let index = 0; index < sourceIds.length; index += 1) {
    const row = results?.[index]?.results?.[0];
    if (!row) {
      throw new DomainError(
        "source_event_not_found",
        `Source event not found: ${sourceIds[index]}`,
        404
      );
    }
    rows.push(row);
  }
  return rows;
}

async function loadKnowledgeSourceEvents(db, knowledgeId) {
  const result = await db.prepare(
    `SELECT e.event_id, e.evidence_basis, e.source_type, e.source_key
     FROM knowledge_sources ks
     JOIN events e ON e.event_id = ks.event_id
     WHERE ks.knowledge_id = ?1
     ORDER BY e.event_id ASC`
  ).bind(knowledgeId).all();
  return result.results ?? [];
}

async function hashKnowledge(value) {
  return sha256Hex(stableJson(knowledgeSnapshot(value)));
}

function knowledgeSnapshot(value) {
  return {
    knowledge_id: value.knowledge_id,
    kind: value.kind,
    title: value.title,
    statement: value.statement,
    scope: value.scope ?? {},
    status: value.status,
    confidence: value.confidence,
    sensitivity: value.sensitivity,
    valid_from: value.valid_from ?? null,
    valid_to: value.valid_to ?? null,
    superseded_by_id: value.superseded_by_id ?? null,
    version: Number(value.version ?? 1),
    source_event_ids: [...(value.source_event_ids ?? [])].sort()
  };
}

function decodeKnowledge(row) {
  const {
    scope_json,
    content_hash,
    last_mutation_id,
    ...publicRow
  } = row;
  return {
    ...publicRow,
    version: Number(row.version),
    scope: JSON.parse(scope_json || "{}")
  };
}
