import {
  EVIDENCE_BASES,
  SENSITIVITIES
} from "../domain/constants.js";
import { DomainError } from "../domain/errors.js";
import { prepareEventIngestion, getEvent } from "../domain/events.js";
import { saveCapturedKnowledge, readCapturedKnowledge } from './knowledge.js';
import { captureKnowledgeSchema } from '../mcp/safe-schemas.js';
import {
  normalizeIso,
  optionalText,
  requireEnum,
  requireStableId,
  requireText,
  sha256Hex
} from "../domain/utils.js";

const FORBIDDEN_KEYS = new Set([
  "raw_transcript",
  "conversation_text",
  "full_conversation",
  "chat_history",
  "messages",
  "prompt",
  "response",
  "raw_text",
  "verbatim",
  "verbatim_text",
  "hidden_reasoning",
  "chain_of_thought",
  "cot"
]);

const MAX_SUMMARY_LENGTH = 1600;
const MAX_DETAILS_BYTES = 8 * 1024;
const MAX_DETAIL_DEPTH = 4;
const MAX_OBJECT_KEYS = 24;
const MAX_ARRAY_ITEMS = 16;
const MAX_DETAIL_STRING = 1000;

export async function captureContextEvent(db, input, actor = 'conversation-capture') {
  if (!input || Array.isArray(input) || typeof input !== "object") {
    throw new DomainError(
      "validation_error",
      "Capture input must be an object",
      400
    );
  }

  const captureId = requireStableId(input.capture_id, "capture_id");
  const semantic = validateSemanticEventContent({
    summary: input.summary,
    payload: input.details
  });
  const summary = semantic.summary;
  const evidenceBasis = requireEnum(
    input.evidence_basis,
    "evidence_basis",
    EVIDENCE_BASES
  );
  const sensitivity = requireEnum(
    input.sensitivity ?? "normal",
    "sensitivity",
    SENSITIVITIES
  );
  const occurredAt = normalizeIso(input.occurred_at, "occurred_at");
  const sourceRef = optionalText(input.source_ref, "source_ref", {
    min: 1,
    max: 1000
  });
  const signalTypes = normalizeSignalTypes(input.signal_types);
  const details = semantic.payload;

  const parsed = input.knowledge === undefined ? null : captureKnowledgeSchema.safeParse(input.knowledge);
  if (parsed && !parsed.success) throw new DomainError('validation_error','Invalid Knowledge classification',400);
  const classification = parsed?.data;
  const prepared = await prepareEventIngestion(db, {
    event_id: `event:capture:${await sha256Hex(captureId)}`,
    source_type: "chatgpt_conversation",
    source_key: captureId,
    occurred_at: occurredAt,
    summary,
    payload: {
      source_ref: sourceRef,
      signal_types: signalTypes,
      details,
      ...(classification === undefined ? {} : { knowledge: classification })
    },
    evidence_basis: evidenceBasis,
    sensitivity,
    status: "pending"
  });
  const readPrevious = async () => {
    const previous = await db.prepare('SELECT event_id,content_hash FROM events WHERE source_type=?1 AND source_key=?2')
      .bind('chatgpt_conversation', captureId).first();
    if (!previous) return null;
    if (previous.content_hash !== prepared.event.content_hash) {
      throw new DomainError('source_identity_conflict', 'The same capture identity has different content', 409);
    }
    return { event: await getEvent(db, previous.event_id), duplicate: true,
      knowledge: await readCapturedKnowledge(db, previous.event_id) };
  };
  const previous = await readPrevious();
  if (previous) return previous;
  try {
    const knowledge = await saveCapturedKnowledge(db, prepared, classification ?? {}, actor);
    return { event: await getEvent(db, prepared.event.event_id), duplicate: false, knowledge };
  } catch (error) {
    // Read-only race resolution, never resubmit a failed write.
    const concurrent = await readPrevious();
    if (concurrent) return concurrent;
    throw error;
  }
}

export function validateSemanticEventContent(input = {}) {
  const summary = requireText(input.summary, "summary", {
    min: 1,
    max: MAX_SUMMARY_LENGTH
  });
  const payload = normalizeDetails(input.payload);

  return { summary, payload };
}

function normalizeSignalTypes(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 16) {
    throw new DomainError(
      "validation_error",
      "signal_types must be an array of at most 16 values",
      400
    );
  }

  const out = value.map((item) =>
    requireStableId(item, "signal_types[]")
  );

  if (new Set(out).size !== out.length) {
    throw new DomainError(
      "validation_error",
      "signal_types must not contain duplicates",
      400
    );
  }
  return out;
}

function normalizeDetails(value) {
  if (value === undefined || value === null) return {};
  if (Array.isArray(value) || typeof value !== "object") {
    throw new DomainError(
      "validation_error",
      "details must be a JSON object",
      400
    );
  }

  validateDetailsValue(value, 0, "details");

  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new DomainError(
      "validation_error",
      "details must be JSON serializable",
      400
    );
  }

  const bytes = new TextEncoder().encode(encoded).byteLength;
  if (bytes > MAX_DETAILS_BYTES) {
    throw new DomainError(
      "validation_error",
      "details exceeds the 8 KiB capture limit",
      413
    );
  }

  return value;
}

function validateDetailsValue(value, depth, path) {
  if (depth > MAX_DETAIL_DEPTH) {
    throw new DomainError(
      "validation_error",
      `${path} exceeds the maximum nesting depth`,
      400
    );
  }

  if (value === null || typeof value === "boolean") return;

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new DomainError(
        "validation_error",
        `${path} must contain only finite numbers`,
        400
      );
    }
    return;
  }

  if (typeof value === "string") {
    if (value.length > MAX_DETAIL_STRING) {
      throw new DomainError(
        "validation_error",
        `${path} string exceeds ${MAX_DETAIL_STRING} characters`,
        400
      );
    }
    return;
  }

  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) {
      throw new DomainError(
        "validation_error",
        `${path} array exceeds ${MAX_ARRAY_ITEMS} items`,
        400
      );
    }
    value.forEach((item, index) =>
      validateDetailsValue(item, depth + 1, `${path}[${index}]`)
    );
    return;
  }

  if (!value || typeof value !== "object") {
    throw new DomainError(
      "validation_error",
      `${path} contains an unsupported value`,
      400
    );
  }

  const entries = Object.entries(value);
  if (entries.length > MAX_OBJECT_KEYS) {
    throw new DomainError(
      "validation_error",
      `${path} exceeds ${MAX_OBJECT_KEYS} keys`,
      400
    );
  }

  for (const [key, item] of entries) {
    const normalizedKey = key.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (FORBIDDEN_KEYS.has(normalizedKey)) {
      throw new DomainError(
        "capture_raw_conversation_forbidden",
        "Raw conversation, prompt/response history or hidden reasoning must not be stored in Personal Context capture details",
        422
      );
    }
    if (key.length === 0 || key.length > 100) {
      throw new DomainError(
        "validation_error",
        `${path} contains an invalid key length`,
        400
      );
    }
    validateDetailsValue(item, depth + 1, `${path}.${key}`);
  }
}
