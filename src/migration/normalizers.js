import {
  EVIDENCE_BASES,
  TASK_STATUSES
} from "../domain/constants.js";
import {
  sha256Hex,
  stableJson
} from "../domain/utils.js";
import { legacyLinks } from "./legacy-links.js";

const EVIDENCE_SET = new Set(EVIDENCE_BASES);
const TASK_STATUS_SET = new Set(TASK_STATUSES);

export async function normalizeWorkbookBundle(bundle) {
  const sourceSystem = String(bundle.source_system || "").trim();
  const sourceRevision = String(bundle.source_revision || "").trim();
  if (!sourceSystem || !sourceRevision || !Array.isArray(bundle.sheets)) {
    throw new Error("Invalid extracted workbook bundle");
  }

  const entries = [];
  for (const sheet of bundle.sheets) {
    for (const row of sheet.rows ?? []) {
      const normalized = await normalizeWorkbookRow({
        sourceSystem,
        sourceRevision,
        sheetName: sheet.name,
        row
      });
      if (normalized) entries.push(normalized);
    }
  }
  return entries;
}

export async function normalizeWorkbookRow({
  sourceSystem,
  sourceRevision,
  sheetName,
  row
}) {
  if (sourceSystem === "google_sheets_action_graph") {
    if (sheetName === "ConversationInbox") {
      return normalizeConversationInboxRow(row, sourceRevision);
    }
    if (sheetName === "Tasks") {
      return normalizeLegacyTaskRow(row, sourceRevision);
    }
    if (["Topics", "Episodes", "Facets"].includes(sheetName)) {
      return normalizeStructuralRow({
        sourceSystem,
        sourceRevision,
        sheetName,
        row
      });
    }
    if (sheetName === "IngestionQueue") {
      return archiveRow({
        sourceSystem,
        sourceRevision,
        sheetName,
        row,
        reason: "legacy_derived_ingestion_record"
      });
    }
    if (["Meta", "OperationLog", "CanonicalQueue", "ActionRequests"].includes(sheetName)) {
      return archiveRow({
        sourceSystem,
        sourceRevision,
        sheetName,
        row,
        reason: "legacy_transport_or_audit_record"
      });
    }
    return archiveRow({
      sourceSystem,
      sourceRevision,
      sheetName,
      row,
      reason: "unsupported_or_empty_legacy_table"
    });
  }

  if (
    sourceSystem === "google_sheets_thought_inbox_v2" ||
    sourceSystem === "google_sheets_thought_inbox_legacy"
  ) {
    if (sheetName === "Memos") {
      return normalizeThoughtMemoRow({
        sourceSystem,
        sourceRevision,
        row
      });
    }
    return archiveRow({
      sourceSystem,
      sourceRevision,
      sheetName,
      row,
      reason: "thought_inbox_supporting_record"
    });
  }

  return archiveRow({
    sourceSystem,
    sourceRevision,
    sheetName,
    row,
    reason: "unknown_legacy_source"
  });
}

export async function normalizeConversationInboxRow(row, sourceRevision) {
  const sourceSystem = "google_sheets_action_graph";
  const captureId = String(row.capture_id || "").trim();
  const sourceKey = `ConversationInbox:${captureId || await shortHash(row)}`;
  const evidenceBasis = normalizeEvidence(row.evidence_basis);
  const payload = parseJsonObject(row.payload_json);
  const summary = boundedText(row.summary || "Legacy ConversationInbox record", 4000);
  const eventId = await stableEventId("conversation", sourceKey);

  return makeEntry({
    sourceSystem,
    sourceKey,
    sourceRevision,
    raw: row,
    result: "imported",
    reason: "legacy_conversation_capture_preserved_as_event",
    primaryTarget: { type: "event", id: eventId },
    operations: [{
      type: "event",
      input: {
        event_id: eventId,
        source_type: "legacy_conversation_inbox",
        source_key: sourceKey,
        occurred_at: row.created_at || null,
        captured_at: row.created_at || null,
        summary,
        payload: {
          legacy_capture_id: captureId || null,
          legacy_source_type: row.source_type || null,
          legacy_source_scope: row.source_scope || null,
          legacy_source_ref: row.source_ref || null,
          legacy_signal_types: splitList(row.signal_types),
          legacy_confidence: row.confidence || null,
          legacy_actor: row.actor || null,
          legacy_payload: payload
        },
        evidence_basis: evidenceBasis,
        sensitivity: "normal",
        status: ["assistant_inference", "assistant_proposal"].includes(evidenceBasis)
          ? "needs_review"
          : "pending"
      }
    }]
  });
}

export async function normalizeThoughtMemoRow({
  sourceSystem,
  sourceRevision,
  row
}) {
  const memoId = String(row.id || "").trim();
  const sourceKey = `Memos:${memoId || await shortHash(row)}`;
  const text = boundedText(row.text || "", 4000);
  const status = String(row.status || "").trim().toLowerCase();

  if (status === "deleted") {
    return makeEntry({
      sourceSystem,
      sourceKey,
      sourceRevision,
      raw: row,
      result: "skipped",
      reason: "legacy_memo_deleted",
      operations: []
    });
  }

  if (isExplicitTestMemo(row)) {
    return makeEntry({
      sourceSystem,
      sourceKey,
      sourceRevision,
      raw: row,
      result: "skipped",
      reason: "explicit_test_record",
      operations: []
    });
  }

  const eventId = await stableEventId("thought", `${sourceSystem}:${sourceKey}`);
  return makeEntry({
    sourceSystem,
    sourceKey,
    sourceRevision,
    raw: row,
    result: "imported",
    reason: "legacy_user_authored_thought_preserved_as_event",
    primaryTarget: { type: "event", id: eventId },
    operations: [{
      type: "event",
      input: {
        event_id: eventId,
        source_type: "legacy_thought_memo",
        source_key: `${sourceSystem}:${sourceKey}`,
        occurred_at: row.created_at || null,
        captured_at: row.created_at || null,
        summary: text || "Legacy thought memo",
        payload: {
          legacy_memo_id: memoId || null,
          tags: splitList(row.tags),
          pinned: normalizeBoolean(row.pinned),
          legacy_status: row.status || null,
          legacy_source: row.source || null,
          legacy_updated_at: row.updated_at || null
        },
        evidence_basis: "user_authored",
        sensitivity: "normal",
        status: "pending"
      }
    }]
  });
}

export async function normalizeLegacyTaskRow(row, sourceRevision) {
  const sourceSystem = "google_sheets_action_graph";
  const legacyId = String(row.task_id || "").trim();
  const sourceKey = `Tasks:${legacyId || await shortHash(row)}`;
  const taskId = legacyId && isStableId(legacyId)
    ? legacyId
    : `legacy-task:${await shortHash(sourceKey)}`;

  const legacyStatus = String(row.status || "").trim();
  const status = TASK_STATUS_SET.has(legacyStatus) ? legacyStatus : "archived";

  return makeEntry({
    sourceSystem,
    sourceKey,
    sourceRevision,
    raw: row,
    result: "imported",
    reason: "legacy_task_state_preserved",
    primaryTarget: { type: "task", id: taskId },
    operations: [{
      type: "task",
      input: {
        task_id: taskId,
        title: boundedText(row.title || "Legacy task", 500),
        description: boundedText(
          [
            row.topic_id ? `legacy topic: ${row.topic_id}` : "",
            row.origin_episode_id ? `legacy episode: ${row.origin_episode_id}` : ""
          ].filter(Boolean).join("\n"),
          12000
        ) || null,
        status,
        project_key: row.topic_id || null,
        due_at: row.due_at || null,
        deferred_until: row.deferred_until || null,
        origin_event_id: null,
        sensitivity: "normal",
        created_at: row.created_at || null,
        completed_at: row.completed_at || null
      }
    }]
  });
}

export async function normalizeStructuralRow({
  sourceSystem,
  sourceRevision,
  sheetName,
  row
}) {
  const structuralIdFields = {
    Topics: [row.topic_id],
    Episodes: [row.episode_id],
    Facets: [row.facet_id]
  };
  const rowId = firstNonEmpty(
    ...(structuralIdFields[sheetName] ?? []),
    row.candidate_id,
    row.request_id
  ) || await shortHash(row);
  const sourceKey = `${sheetName}:${rowId}`;
  const eventId = await stableEventId(sheetName.toLowerCase(), sourceKey);
  const summary = boundedText(
    row.summary || row.title || row.value || `Legacy ${sheetName} record`,
    4000
  );

  return makeEntry({
    sourceSystem,
    sourceKey,
    sourceRevision,
    raw: row,
    result: "needs_review",
    reason: "legacy_structural_semantics_require_reclassification",
    primaryTarget: { type: "event", id: eventId },
    operations: [{
      type: "event",
      input: {
        event_id: eventId,
        source_type: `legacy_action_graph_${sheetName.toLowerCase()}`,
        source_key: sourceKey,
        occurred_at: row.started_at || row.created_at || row.occurred_at || null,
        captured_at: row.created_at || row.updated_at || row.started_at || null,
        summary,
        payload: {
          legacy_table: sheetName,
          legacy_record: compactObject(row),
          suggested_target: suggestStructuralTarget(sheetName, row)
        },
        evidence_basis: "external_source",
        sensitivity: "normal",
        status: "needs_review"
      }
    }]
  });
}

export async function normalizeGithubFile({
  path,
  blobSha,
  content,
  sourceCommit
}) {
  const sourceSystem = "github_knowledge";
  const sourceRevision = sourceCommit;
  const sourceKey = path;
  const checksum = blobSha || await sha256Hex(content);
  const fileName = path.split("/").pop() || path;

  if (/^README\.md$/i.test(fileName)) {
    return {
      source_system: sourceSystem,
      source_key: sourceKey,
      source_revision: sourceRevision,
      checksum,
      result: "archived",
      reason: "navigation_or_index_document",
      primary_target: null,
      operations: []
    };
  }

  const { metadata, body } = parseFrontmatter(content);
  const links = legacyLinks(content);
  const title = markdownTitle(body) || metadata.id || fileName;
  const type = String(metadata.type || "").trim().toLowerCase();

  if (type === "event") {
    const eventId = isStableId(metadata.id)
      ? metadata.id
      : await stableEventId("github-event", path);

    return {
      source_system: sourceSystem,
      source_key: sourceKey,
      source_revision: sourceRevision,
      checksum,
      result: "imported",
      reason: "legacy_github_event_preserved",
      primary_target: { type: "event", id: eventId },
      operations: [{
        type: "event",
        input: {
          event_id: eventId,
          source_type: "legacy_github_event",
          source_key: path,
          occurred_at: metadata.occurred_at || metadata.last_updated || null,
          captured_at: metadata.last_updated || metadata.occurred_at || null,
          summary: boundedText(title, 4000),
          payload: {
            path,
            blob_sha: blobSha || null,
            legacy_type: type,
            legacy_status: metadata.status || null,
            legacy_source: metadata.source || null,
            ...(links.relations.length ? { legacy_relations: links.relations } : {}),
            content_excerpt: boundedText(stripHeading(body), 8000),
            full_content_available_in_snapshot: true
          },
          evidence_basis: mapLegacySourceEvidence(metadata.source),
          sensitivity: normalizeGithubSensitivity(path, metadata.sensitivity),
          status: "archived"
        }
      }]
    };
  }

  const eventId = await stableEventId("github-review", path);
  return {
    source_system: sourceSystem,
    source_key: sourceKey,
    source_revision: sourceRevision,
    checksum,
    result: "needs_review",
    reason: "legacy_github_semantics_require_reclassification",
    primary_target: { type: "event", id: eventId },
    operations: [{
      type: "event",
      input: {
        event_id: eventId,
        source_type: "legacy_github_knowledge",
        source_key: path,
        occurred_at: metadata.occurred_at || metadata.last_updated || null,
        captured_at: metadata.last_updated || metadata.occurred_at || null,
        summary: boundedText(title, 4000),
        payload: {
          path,
          blob_sha: blobSha || null,
          legacy_id: metadata.id || null,
          legacy_type: type || null,
          legacy_status: metadata.status || null,
          legacy_source: metadata.source || null,
          ...(links.relations.length ? { legacy_relations: links.relations } : {}),
          suggested_knowledge_kind: suggestKnowledgeKind(path, type),
          content_excerpt: boundedText(stripHeading(body), 8000),
          full_content_available_in_snapshot: true
        },
        evidence_basis: mapLegacySourceEvidence(metadata.source),
        sensitivity: normalizeGithubSensitivity(path, metadata.sensitivity),
        status: "pending"
      }
    }]
  };
}

async function archiveRow({
  sourceSystem,
  sourceRevision,
  sheetName,
  row,
  reason
}) {
  let rowKey;
  if (sheetName === "Meta") {
    rowKey = firstNonEmpty(row.key) || await shortHash(row);
  } else if (sheetName === "IngestionQueue") {
    rowKey = firstNonEmpty(row.candidate_id) || await shortHash(row);
  } else if (sheetName === "CanonicalQueue") {
    rowKey = firstNonEmpty(row.change_set_id) || await shortHash(row);
  } else if (sheetName === "ActionRequests") {
    rowKey = firstNonEmpty(row.batch_id) || await shortHash(row);
  } else if (sheetName === "OperationLog") {
    rowKey = await shortHash(row);
  } else {
    rowKey = firstNonEmpty(
      row.id,
      row.operation_id,
      row.queue_id,
      row.candidate_id,
      row.change_set_id,
      row.batch_id,
      row.key
    ) || await shortHash(row);
  }

  return makeEntry({
    sourceSystem,
    sourceKey: `${sheetName}:${rowKey}`,
    sourceRevision,
    raw: row,
    result: "archived",
    reason,
    operations: []
  });
}

async function makeEntry({
  sourceSystem,
  sourceKey,
  sourceRevision,
  raw,
  result,
  reason,
  primaryTarget = null,
  operations = []
}) {
  return {
    source_system: sourceSystem,
    source_key: sourceKey,
    source_revision: sourceRevision,
    checksum: await sha256Hex(stableJson(raw)),
    result,
    reason,
    primary_target: primaryTarget,
    operations
  };
}

function parseJsonObject(value) {
  if (!value || typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && !Array.isArray(parsed) && typeof parsed === "object"
      ? parsed
      : {};
  } catch {
    return { legacy_unparsed_payload: value };
  }
}

function parseFrontmatter(content) {
  if (!content.startsWith("---\n")) return { metadata: {}, body: content };
  const end = content.indexOf("\n---\n", 4);
  if (end < 0) return { metadata: {}, body: content };

  const raw = content.slice(4, end);
  const metadata = {};
  for (const line of raw.split("\n")) {
    if (/^\s/.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    const [, key, value] = match;
    if (!value || value === "|" || value === ">") continue;
    metadata[key] = value.replace(/^["']|["']$/g, "").trim();
  }

  return {
    metadata,
    body: content.slice(end + 5)
  };
}

function markdownTitle(body) {
  const match = body.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : null;
}

function stripHeading(body) {
  return body.replace(/^#\s+.+\n+/m, "").trim();
}

function mapLegacySourceEvidence(source) {
  const value = String(source || "").toLowerCase();
  if (
    value.includes("user-confirmed") ||
    value.includes("user_confirmed")
  ) {
    return "user_confirmed";
  }
  if (
    value.includes("user-authored") ||
    value.includes("user_authored")
  ) {
    return "user_authored";
  }
  if (
    value.includes("user-explicit") ||
    value.includes("user_explicit") ||
    value.includes("user-reported") ||
    value.includes("user_reported") ||
    value.includes("user-instructions") ||
    value.includes("user_instructions")
  ) {
    return "user_explicit";
  }
  return "external_source";
}

function normalizeEvidence(value) {
  return EVIDENCE_SET.has(value) ? value : "external_source";
}

function normalizeSensitivity(value) {
  return ["normal", "sensitive", "restricted"].includes(value)
    ? value
    : null;
}

function normalizeGithubSensitivity(path, value) {
  const explicit = normalizeSensitivity(value);
  if (explicit) return explicit;

  const sensitivePrefixes = [
    "context/profile/",
    "life/handover/",
    "projects/investment/",
    "history/family/",
    "history/investment/"
  ];

  return sensitivePrefixes.some((prefix) => path.startsWith(prefix))
    ? "sensitive"
    : "normal";
}

function suggestStructuralTarget(sheetName, row) {
  if (sheetName === "Topics") return "knowledge_or_archive";
  if (sheetName === "Episodes") return "event_or_knowledge";
  if (sheetName === "Facets") return row.kind === "principle"
    ? "knowledge"
    : "knowledge_or_archive";
  return "needs_review";
}

function suggestKnowledgeKind(path, type) {
  if (["decision", "preference", "policy", "workflow", "state", "fact", "lesson", "requirement"].includes(type)) {
    return type;
  }
  if (path.startsWith("decisions/")) return "decision";
  if (path.includes("/preferences/") || /preferences?\.md$/i.test(path)) return "preference";
  if (path.startsWith("context/profile/")) return "fact";
  return null;
}

function isExplicitTestMemo(row) {
  const text = String(row.text || "").trim();
  const tags = splitList(row.tags);
  if (tags.includes("テスト")) return true;

  return [
    /^Thought Inbox v2 動作確認$/,
    /^スマホ動作確認$/,
    /^端末ローカル保持テスト$/,
    /^再起動未送信保持テスト$/,
    /^初めての動作テスト/
  ].some((pattern) => pattern.test(text));
}

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeBoolean(value) {
  if (typeof value === "boolean") return value;
  return String(value || "").toLowerCase() === "true";
}

function compactObject(value) {
  const out = {};
  for (const [key, item] of Object.entries(value || {})) {
    if (item !== null && item !== "") out[key] = item;
  }
  return out;
}

function boundedText(value, max) {
  const text = String(value || "").trim();
  return text.length <= max ? text : text.slice(0, max);
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value !== null && value !== undefined && String(value).trim()) {
      return String(value).trim();
    }
  }
  return null;
}

function isStableId(value) {
  return typeof value === "string" &&
    value.length >= 3 &&
    value.length <= 200 &&
    /^[A-Za-z0-9._:-]+$/.test(value);
}

async function stableEventId(prefix, key) {
  return `legacy-event:${prefix}:${await shortHash(key)}`;
}

async function shortHash(value) {
  return (await sha256Hex(stableJson(value))).slice(0, 24);
}
