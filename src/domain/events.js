import {
  EVIDENCE_BASES,
  EVENT_STATUSES,
  SENSITIVITIES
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

const EVENT_TRANSITIONS = {
  pending: new Set(["processed", "needs_review", "archived"]),
  needs_review: new Set(["pending", "processed", "archived"]),
  processed: new Set(["archived"]),
  archived: new Set()
};

export async function ingestEvent(db, input) {
  const prepared = await prepareEventIngestion(db, input);
  const inserted = await prepared.statement.first();
  if (inserted) return { event: decodeEvent(inserted), duplicate: false };
  const existing = await db.prepare(
    'SELECT * FROM events WHERE source_type = ?1 AND source_key = ?2'
  ).bind(prepared.event.source_type, prepared.event.source_key).first();
  if (!existing) throw new DomainError('write_conflict', 'Event identity could not be resolved', 409);
  if (existing.content_hash !== prepared.event.content_hash) {
    throw new DomainError('source_identity_conflict', 'The same source identity already exists with different content', 409);
  }
  return { event: decodeEvent(existing), duplicate: true };
}

// Allows a validated evidence Event to commit atomically with an owner action.
export async function prepareEventIngestion(db, input) {
  const sourceType = requireStableId(input.source_type, "source_type");
  const sourceKey = requireText(input.source_key, "source_key", { min: 1, max: 500 });
  const occurredAt = normalizeIso(input.occurred_at, "occurred_at");
  const summary = requireText(input.summary, "summary", { min: 1, max: 4000 });
  const payload = input.payload ?? {};
  if (Array.isArray(payload) || payload === null || typeof payload !== "object") {
    throw new DomainError("validation_error", "payload must be a JSON object", 400);
  }
  const payloadJson = stableJson(payload);
  const evidenceBasis = requireEnum(input.evidence_basis, "evidence_basis", EVIDENCE_BASES);
  const sensitivity = requireEnum(input.sensitivity ?? "normal", "sensitivity", SENSITIVITIES);
  const status = requireEnum(input.status ?? "pending", "status", EVENT_STATUSES);
  const eventId = input.event_id
    ? requireStableId(input.event_id, "event_id")
    : newStableId("event");
  const capturedAt = input.captured_at
    ? normalizeIso(input.captured_at, "captured_at", { nullable: false })
    : nowIso();
  const timestamp = nowIso();

  const contentHash = await sha256Hex(stableJson({
    source_type: sourceType,
    source_key: sourceKey,
    occurred_at: occurredAt,
    summary,
    payload,
    evidence_basis: evidenceBasis,
    sensitivity
  }));

  const statement = db.prepare(
    `INSERT INTO events (
      event_id, source_type, source_key, occurred_at, captured_at, summary,
      payload_json, evidence_basis, sensitivity, status, content_hash,
      created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)
    ON CONFLICT(source_type, source_key) DO NOTHING
    RETURNING *`
  ).bind(
    eventId,
    sourceType,
    sourceKey,
    occurredAt,
    capturedAt,
    summary,
    payloadJson,
    evidenceBasis,
    sensitivity,
    status,
    contentHash,
    timestamp
  );
  return {statement, event:{event_id:eventId,source_type:sourceType,source_key:sourceKey,
    occurred_at:occurredAt,captured_at:capturedAt,summary,payload,evidence_basis:evidenceBasis,
    sensitivity,status,content_hash:contentHash,created_at:timestamp,updated_at:timestamp}};
}

export async function getEvent(db, eventId) {
  const id = requireStableId(eventId, "event_id");
  const row = await db.prepare("SELECT * FROM events_with_review_status WHERE event_id = ?1").bind(id).first();
  if (!row) throw new DomainError("event_not_found", "Event not found", 404);
  return decodeEvent(row);
}

export async function listEvents(db, query = {}) {
  const status = query.status
    ? requireEnum(query.status, "status", EVENT_STATUSES)
    : null;
  const limit = parseLimit(query.limit, 50, 100);

  const result = status
    ? await db.prepare(
        "SELECT * FROM events_with_review_status WHERE status = ?1 ORDER BY captured_at ASC, event_id ASC LIMIT ?2"
      ).bind(status, limit).all()
    : await db.prepare(
        "SELECT * FROM events_with_review_status ORDER BY captured_at DESC, event_id DESC LIMIT ?1"
      ).bind(limit).all();

  return (result.results ?? []).map(decodeEvent);
}

export async function transitionEvent(db, eventId, input) {
  const id = requireStableId(eventId, "event_id");
  const expectedStatus = requireEnum(input.expected_status, "expected_status", EVENT_STATUSES);
  const targetStatus = requireEnum(input.status, "status", EVENT_STATUSES);

  if (!EVENT_TRANSITIONS[expectedStatus].has(targetStatus)) {
    throw new DomainError(
      "invalid_event_transition",
      `Event cannot transition from ${expectedStatus} to ${targetStatus}`,
      422
    );
  }

  const updatedAt = nowIso();
  const receipt = await db.prepare(`SELECT 1 AS present FROM daily_review_receipts r JOIN events e ON e.event_id=r.event_id AND e.content_hash=r.event_revision WHERE r.event_id=?1
    UNION ALL SELECT 1 FROM owner_review_actions a JOIN events e ON a.source_id=e.event_id AND a.source_revision=e.content_hash
    WHERE a.source_type='event' AND a.source_id=?1 LIMIT 1`).bind(id).first();
  if (receipt) throw new DomainError('reviewed_event_immutable','Reviewed revisions require a separate reconsideration workflow',409);
  const row = await db.prepare(
    `UPDATE events
     SET status = ?1, updated_at = ?2
     WHERE event_id = ?3 AND status = ?4
     RETURNING *`
  ).bind(targetStatus, updatedAt, id, expectedStatus).first();

  if (row) return decodeEvent(row);

  const current = await db.prepare(
    "SELECT status FROM events WHERE event_id = ?1"
  ).bind(id).first();
  if (!current) throw new DomainError("event_not_found", "Event not found", 404);

  throw new DomainError(
    "event_state_conflict",
    "Event status changed before this transition was applied",
    409
  );
}

function decodeEvent(row) {
  const {
    payload_json,
    content_hash,
    ...publicRow
  } = row;
  return {
    ...publicRow,
    payload: JSON.parse(payload_json || "{}")
  };
}
