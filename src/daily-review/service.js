import { DomainError } from "../domain/errors.js";
import { findRelatedKnowledge } from './knowledge-retrieval.js';
import {
  addKnowledgeSource,
  createKnowledge,
  updateKnowledge
} from "../domain/knowledge.js";
import {
  createTask,
  transitionTask
} from "../domain/tasks.js";
import { createRelation } from "../domain/relations.js";
import { createInsight } from "../domain/insights.js";
import {
  recordComponentStatus,
  recordFailure,
  resolveFailureIfPresent
} from "../resilience/status.js";
import {
  normalizeIso,
  nowIso,
  optionalText,
  parseLimit,
  requireEnum,
  requireStableId,
  requireText,
  sha256Hex,
  stableJson
} from "../domain/utils.js";

const REVIEW_MODES = ["normal", "deferred", "noop"];
const REVIEW_STATUSES = ["running", "success", "partial", "deferred", "failed", "noop"];
const SOURCE_OUTCOMES = ["processed", "needs_review", "archived"];
const REVIEW_CLAIM_STALE_MS = 2 * 60 * 60 * 1000;

const OPERATION_TYPES = [
  "knowledge_create",
  "knowledge_add_source",
  "knowledge_update",
  "task_create",
  "task_transition",
  "relation_create",
  "insight_create"
];

export async function getPendingReviewTotal(db) {
  const total = await db.prepare(
    "SELECT COUNT(*) AS count FROM events_with_review_status WHERE status = 'pending'"
  ).first();
  return Number(total?.count ?? 0);
}

export async function getDailyReviewBatch(db, query = {}, { includePendingTotal = true } = {}) {
  const limit = parseLimit(query.limit, 30, 50);
  const result = await db.prepare(
    `SELECT *
     FROM events_with_review_status
     WHERE status = 'pending'
     ORDER BY captured_at ASC, event_id ASC
     LIMIT ?1`
  ).bind(limit + 1).all();

  const rows = result.results ?? [];
  const selected = rows.slice(0, limit);
  return {
    batch_id: await batchIdForRows(selected),
    event_count: selected.length,
    ...(includePendingTotal ? { pending_total: await getPendingReviewTotal(db) } : {}),
    has_more: rows.length > limit,
    events: selected.map(decodeEventRow)
  };
}

export async function getRelatedContext(db, input = {}, options = {}) {
  const eventIds = normalizeEventIds(input.event_ids, { min: 1, max: 50 });
  const limit = parseLimit(input.limit, 20, 50);
  const sourceRows = await loadEventRows(db, eventIds);
  const canonicalIds = sourceRows.map((row) => row.event_id);

  const placeholders = canonicalIds.map((_, index) => `?${index + 1}`).join(",");
  const limitIndex = canonicalIds.length + 1;
  const values = [...canonicalIds, limit];

  const results = await db.batch([
    db.prepare(
      `SELECT DISTINCT
         k.knowledge_id, k.kind, k.title,
         substr(k.statement, 1, 4000) AS statement,
         k.status, k.confidence, k.sensitivity, k.version, k.updated_at
       FROM knowledge_sources ks
       JOIN knowledge k ON k.knowledge_id = ks.knowledge_id
       WHERE ks.event_id IN (${placeholders})
       ORDER BY k.updated_at DESC
       LIMIT ?${limitIndex}`
    ).bind(...values),
    db.prepare(
      `SELECT task_id, title, substr(description, 1, 4000) AS description,
              status, project_key, due_at, deferred_until, origin_event_id,
              sensitivity, version, updated_at
       FROM tasks
       WHERE origin_event_id IN (${placeholders})
       ORDER BY updated_at DESC
       LIMIT ?${limitIndex}`
    ).bind(...values),
    db.prepare(
      `SELECT DISTINCT
         i.insight_id, i.type, i.title,
         substr(i.statement, 1, 4000) AS statement,
         i.status, i.confidence, i.sensitivity, i.version, i.updated_at
       FROM insight_sources s
       JOIN insights i ON i.insight_id = s.insight_id
       WHERE s.event_id IN (${placeholders})
       ORDER BY i.updated_at DESC
       LIMIT ?${limitIndex}`
    ).bind(...values),
    db.prepare(
      `SELECT relation_id, source_type, source_id, relation_type,
              target_type, target_id, basis, confidence, status,
              evidence_event_id, sensitivity, version, updated_at
       FROM relations
       WHERE evidence_event_id IN (${placeholders})
       ORDER BY updated_at DESC
       LIMIT ?${limitIndex}`
    ).bind(...values),
    db.prepare(
      `SELECT knowledge_id, kind, title,
              substr(statement, 1, 2500) AS statement,
              status, confidence, sensitivity, version, updated_at
       FROM knowledge
       WHERE status IN ('active', 'needs_review')
       ORDER BY updated_at DESC
       LIMIT ?1`
    ).bind(limit),
    db.prepare(
      `SELECT task_id, title, substr(description, 1, 2500) AS description,
              status, project_key, due_at, deferred_until, origin_event_id,
              sensitivity, version, updated_at
       FROM tasks
       WHERE status IN ('open', 'in_progress', 'blocked', 'deferred')
       ORDER BY updated_at DESC
       LIMIT ?1`
    ).bind(limit),
    db.prepare(
      `SELECT insight_id, type, title,
              substr(statement, 1, 2500) AS statement,
              status, confidence, sensitivity, version, updated_at
       FROM insights
       WHERE status IN ('candidate', 'accepted', 'tried')
       ORDER BY updated_at DESC
       LIMIT ?1`
    ).bind(limit)
  ]);

  const resumeContext = options.contextSupport
    ? await db.prepare(`SELECT c.content_json,c.version,c.created_at FROM resume_capsule_revisions c
        WHERE c.version = (SELECT MAX(h.version) FROM resume_capsule_revisions h WHERE h.target_type=c.target_type AND h.target_id=c.target_id)
          AND ((c.target_type='task' AND c.target_id IN (SELECT task_id FROM tasks WHERE origin_event_id IN (${placeholders})))
            OR (c.target_type='project' AND c.target_id IN (SELECT project_key FROM tasks WHERE origin_event_id IN (${placeholders}))))
        ORDER BY c.created_at DESC LIMIT ?${limitIndex}`).bind(...canonicalIds, Math.min(limit, 3)).all()
    : null;
  const relevantKnowledge = await findRelatedKnowledge(db, sourceRows.map(row => row.summary).join(' '), limit);
  return {
    source_events: sourceRows.map(decodeEventRow),
    directly_related: {
      knowledge: results?.[0]?.results ?? [],
      tasks: results?.[1]?.results ?? [],
      insights: results?.[2]?.results ?? [],
      relations: results?.[3]?.results ?? []
    },
    recent_context: {
      knowledge: relevantKnowledge.length ? relevantKnowledge : results?.[4]?.results ?? [],
      open_tasks: results?.[5]?.results ?? [],
      insights: results?.[6]?.results ?? []
    },
    bounds: {
      knowledge_retrieval: relevantKnowledge.length ? 'lexical_candidates_not_confirmed_links' : 'recent_fallback_no_lexical_match',
      source_event_count: canonicalIds.length,
      per_section_limit: limit
    },
    ...(resumeContext ? { resume_context: resumeContext.results.map(row => ({
      ...JSON.parse(row.content_json), version: Number(row.version), updated_at: row.created_at,
      guidance: 'Resume summary is source context, not a confirmed Decision. Recheck source revisions and decision conditions before reuse.'
    })) } : {})
  };
}

export async function commitReviewBundle(
  db,
  rawInput,
  actor = "daily-review",
  options = {}
) {
  const atomic = await db.prepare("SELECT 1 FROM mcp_review_requests WHERE run_id=?1 AND json_extract(payload_json,'$.protocol') IS NOT NULL").bind(requireStableId(rawInput.run_id,'run_id')).first();
  if (atomic) throw new DomainError('review_protocol_conflict','Atomic requests cannot be resumed through the historical service',409);
  const bundle = await normalizeReviewBundle(db, rawInput);
  const existing = await getCommit(db, bundle.run_id);

  if (existing) {
    ensureSameCommit(existing, bundle);

    if (["success", "deferred", "noop"].includes(existing.status)) {
      return {
        duplicate: true,
        resumed: false,
        run: await getReviewRun(db, bundle.run_id)
      };
    }

    await claimReviewSources(db, bundle);
    await markRunRunning(db, bundle.run_id);
  } else {
    await initializeReviewRun(db, bundle);
  }

  if (bundle.mode === "deferred") {
    await finalizeTerminalWithoutMutation(db, bundle, "deferred");
    await recordComponentStatus(db, {
      component: "daily_review",
      status: "degraded",
      failure_code: bundle.failure_code,
      detail: {
        run_id: bundle.run_id,
        mode: bundle.mode,
        model: bundle.model
      }
    });
    return {
      duplicate: false,
      resumed: false,
      run: await getReviewRun(db, bundle.run_id)
    };
  }

  if (bundle.mode === "noop") {
    await finalizeTerminalWithoutMutation(db, bundle, "noop");
    await recordComponentStatus(db, {
      component: "daily_review",
      status: "ok",
      detail: {
        run_id: bundle.run_id,
        mode: bundle.mode
      }
    });
    return {
      duplicate: false,
      resumed: false,
      run: await getReviewRun(db, bundle.run_id)
    };
  }

  let resumed = existing !== null;

  try {
    for (const operation of bundle.operations) {
      const applied = await applyReviewOperation(db, bundle, operation, actor);
      resumed = resumed || applied.duplicate;
    }

    if (options.additionsOnly) return { duplicate: existing !== null, resumed, run: await getReviewRun(db, bundle.run_id) };

    await applySourceOutcomes(db, bundle);

    const counts = countOperations(bundle.operations);
    const needsReviewCount = bundle.outcomes.filter(
      (item) => item.status === "needs_review"
    ).length;
    const completedAt = nowIso();

    await db.batch([
      db.prepare(
        `UPDATE review_runs
         SET completed_at = ?1,
             status = 'success',
             knowledge_created = ?2,
             knowledge_updated = ?3,
             tasks_updated = ?4,
             relations_created = ?5,
             insights_created = ?6,
             needs_review_count = ?7,
             failure_code = NULL,
             updated_at = ?1
         WHERE run_id = ?8`
      ).bind(
        completedAt,
        counts.knowledge_created,
        counts.knowledge_updated,
        counts.tasks_updated,
        counts.relations_created,
        counts.insights_created,
        needsReviewCount,
        bundle.run_id
      ),
      db.prepare(
        `UPDATE daily_review_commits
         SET status = 'success',
             failure_code = NULL,
             updated_at = ?1
         WHERE run_id = ?2`
      ).bind(completedAt, bundle.run_id),
      db.prepare(
        `DELETE FROM daily_review_claims
         WHERE run_id = ?1`
      ).bind(bundle.run_id)
    ]);

    await resolveFailureIfPresent(
      db,
      await reviewFailureId(bundle.run_id),
      { resolved_at: completedAt }
    );
    await recordComponentStatus(db, {
      component: "daily_review",
      status: "ok",
      detail: {
        run_id: bundle.run_id,
        mode: bundle.mode,
        model: bundle.model,
        resumed
      },
      updated_at: completedAt
    });

    return {
      duplicate: false,
      resumed,
      run: await getReviewRun(db, bundle.run_id)
    };
  } catch (error) {
    await recordReviewFailure(db, bundle.run_id, error);
    if (!options.keepClaims) await releaseReviewClaimsIfSourcesPending(db, bundle);
    await recordFailure(db, {
      failure_id: await reviewFailureId(bundle.run_id),
      component: "daily_review",
      failure_code: error?.code ?? "daily_review_commit_failed",
      detail: {
        run_id: bundle.run_id,
        mode: bundle.mode,
        model: bundle.model
      }
    });
    throw error;
  }
}

export async function getReviewRun(db, runIdValue) {
  const runId = requireStableId(runIdValue, "run_id");
  const run = await db.prepare(
    "SELECT * FROM review_runs WHERE run_id = ?1"
  ).bind(runId).first();

  if (!run) {
    throw new DomainError("review_run_not_found", "Review run not found", 404);
  }

  const [commit, sources, operations] = await Promise.all([
    db.prepare(
      "SELECT * FROM daily_review_commits WHERE run_id = ?1"
    ).bind(runId).first(),
    db.prepare(
      `SELECT event_id, position, target_status, applied_at
       FROM daily_review_sources
       WHERE run_id = ?1
       ORDER BY position ASC`
    ).bind(runId).all(),
    db.prepare(
      `SELECT operation_id, position, operation_type, target_id,
              status, error_code, updated_at
       FROM daily_review_operations
       WHERE run_id = ?1
       ORDER BY position ASC`
    ).bind(runId).all()
  ]);

  return {
    ...normalizeRun(run),
    commit: commit ? {
      batch_id: commit.batch_id,
      mode: commit.mode,
      model: commit.model,
      source_event_ids: JSON.parse(commit.source_event_ids_json || "[]"),
      source_count: Number(commit.source_count),
      operation_count: Number(commit.operation_count),
      status: commit.status,
      failure_code: commit.failure_code,
      created_at: commit.created_at,
      updated_at: commit.updated_at
    } : null,
    sources: sources.results ?? [],
    operations: operations.results ?? []
  };
}

async function normalizeReviewBundle(db, input) {
  if (!input || Array.isArray(input) || typeof input !== "object") {
    throw new DomainError("validation_error", "Review bundle must be an object", 400);
  }

  const runId = requireStableId(input.run_id, "run_id");
  const mode = requireEnum(input.mode ?? "normal", "mode", REVIEW_MODES);
  const model = optionalText(input.model, "model", { min: 1, max: 200 });
  const scheduledFor = normalizeIso(input.scheduled_for, "scheduled_for");
  const failureCode = optionalText(input.failure_code, "failure_code", {
    min: 1,
    max: 200
  });

  // Client-declared provenance, not an authorization credential or model attestation.
  if (mode !== "noop") {
    if (!model) {
      throw new DomainError("validation_error", "model is required for review/deferred runs", 400);
    }
  }

  const sourceIds = normalizeEventIds(input.source_event_ids ?? [], {
    min: mode === "noop" ? 0 : 1,
    max: 50
  });
  const sourceRows = await loadEventRows(db, sourceIds);
  const canonicalSourceIds = sourceRows.map((row) => row.event_id);
  const expectedBatchId = await batchIdForRows(sourceRows);
  const batchId = requireStableId(input.batch_id, "batch_id");

  if (batchId !== expectedBatchId) {
    throw new DomainError(
      "review_batch_conflict",
      "Review batch no longer matches the supplied source identities/content",
      409
    );
  }

  const sourceSet = new Set(canonicalSourceIds);
  const operations = mode === "normal"
    ? await normalizeOperations(input.operations ?? [], sourceSet)
    : [];
  const outcomes = mode === "normal"
    ? normalizeOutcomes(input.outcomes, canonicalSourceIds)
    : [];

  if (mode !== "normal" && (input.operations?.length || input.outcomes?.length)) {
    throw new DomainError(
      "validation_error",
      "deferred/noop review bundle must not contain operations or outcomes",
      400
    );
  }
  if (mode === "deferred" && !failureCode) {
    throw new DomainError(
      "validation_error",
      "deferred review requires failure_code",
      400
    );
  }
  if (mode === "noop" && canonicalSourceIds.length !== 0) {
    throw new DomainError(
      "validation_error",
      "noop review requires an empty source batch",
      400
    );
  }

  if (mode === "noop") {
    const pending = await db.prepare(
      "SELECT COUNT(*) AS count FROM events_with_review_status WHERE status = 'pending'"
    ).first();

    if (Number(pending?.count ?? 0) !== 0) {
      throw new DomainError(
        "review_noop_backlog_conflict",
        "noop review is invalid while pending Events exist",
        409
      );
    }
  }

  const bundleHash = await sha256Hex(stableJson({
    mode,
    batch_id: batchId,
    model,
    source_event_ids: canonicalSourceIds,
    operations: operations.map(stripOperationHash),
    outcomes,
    failure_code: failureCode
  }));

  return {
    run_id: runId,
    mode,
    model,
    scheduled_for: scheduledFor,
    failure_code: failureCode,
    batch_id: batchId,
    bundle_hash: bundleHash,
    source_rows: sourceRows,
    source_event_ids: canonicalSourceIds,
    operations,
    outcomes
  };
}

async function normalizeOperations(value, sourceSet) {
  if (!Array.isArray(value) || value.length > 50) {
    throw new DomainError(
      "validation_error",
      "operations must be an array of at most 50 items",
      400
    );
  }

  const seen = new Set();
  const normalized = [];

  for (let position = 0; position < value.length; position += 1) {
    const raw = value[position];
    if (!raw || Array.isArray(raw) || typeof raw !== "object") {
      throw new DomainError("validation_error", "operation must be an object", 400);
    }

    const operationId = requireStableId(raw.operation_id, "operation_id");
    if (seen.has(operationId)) {
      throw new DomainError("validation_error", "operation_id must be unique within a run", 400);
    }
    seen.add(operationId);

    const type = requireEnum(raw.type, "operation.type", OPERATION_TYPES);
    const input = raw.input;
    if (!input || Array.isArray(input) || typeof input !== "object") {
      throw new DomainError("validation_error", "operation.input must be an object", 400);
    }

    const targetId = operationTargetId(type, raw, input);
    assertOperationEvidenceIsFromBatch(type, input, sourceSet);

    const contentHash = await sha256Hex(stableJson({
      type,
      target_id: targetId,
      input
    }));

    normalized.push({
      operation_id: operationId,
      position,
      type,
      target_id: targetId,
      input,
      content_hash: contentHash
    });
  }

  return normalized;
}

function normalizeOutcomes(value, canonicalSourceIds) {
  if (!Array.isArray(value)) {
    throw new DomainError("validation_error", "outcomes must be an array", 400);
  }
  if (value.length !== canonicalSourceIds.length) {
    throw new DomainError(
      "validation_error",
      "outcomes must account for every source event exactly once",
      400
    );
  }

  const expected = new Set(canonicalSourceIds);
  const seen = new Set();
  const normalized = [];

  for (const item of value) {
    if (!item || Array.isArray(item) || typeof item !== "object") {
      throw new DomainError("validation_error", "outcome must be an object", 400);
    }
    const eventId = requireStableId(item.event_id, "outcome.event_id");
    const status = requireEnum(item.status, "outcome.status", SOURCE_OUTCOMES);
    if (!expected.has(eventId) || seen.has(eventId)) {
      throw new DomainError(
        "validation_error",
        "outcomes contain an unknown or duplicate source event",
        400
      );
    }
    seen.add(eventId);
    normalized.push({ event_id: eventId, status });
  }

  return canonicalSourceIds.map((eventId) =>
    normalized.find((item) => item.event_id === eventId)
  );
}

async function initializeReviewRun(db, bundle) {
  if (bundle.mode === "normal") {
    await ensureReviewClaimsAvailable(db, bundle);
  }

  for (const row of bundle.source_rows) {
    if (row.status !== "pending") {
      throw new DomainError(
        "review_source_state_conflict",
        `Source event is no longer pending: ${row.event_id}`,
        409
      );
    }
  }

  const timestamp = nowIso();
  const terminal = bundle.mode === "deferred"
    ? "deferred"
    : bundle.mode === "noop"
      ? "noop"
      : "running";
  const completedAt = terminal === "running" ? null : timestamp;

  const statements = [
    db.prepare(
      `INSERT INTO review_runs (
        run_id, scheduled_for, started_at, completed_at, status, model,
        events_seen, knowledge_created, knowledge_updated, tasks_updated,
        relations_created, insights_created, needs_review_count,
        failure_code, created_at, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6,
        ?7, 0, 0, 0, 0, 0, 0,
        ?8, ?3, ?3
      )`
    ).bind(
      bundle.run_id,
      bundle.scheduled_for,
      timestamp,
      completedAt,
      terminal,
      bundle.model,
      bundle.source_event_ids.length,
      bundle.mode === "deferred" ? bundle.failure_code : null
    ),
    db.prepare(
      `INSERT INTO daily_review_commits (
        run_id, batch_id, bundle_hash, mode, model,
        source_event_ids_json, source_count, operation_count,
        status, failure_code, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)`
    ).bind(
      bundle.run_id,
      bundle.batch_id,
      bundle.bundle_hash,
      bundle.mode,
      bundle.model,
      stableJson(bundle.source_event_ids),
      bundle.source_event_ids.length,
      bundle.operations.length,
      terminal,
      bundle.mode === "deferred" ? bundle.failure_code : null,
      timestamp
    )
  ];

  if (bundle.mode === "normal") {
    const outcomeMap = new Map(
      bundle.outcomes.map((item) => [item.event_id, item.status])
    );

    bundle.source_event_ids.forEach((eventId, position) => {
      statements.push(
        db.prepare(
          `INSERT INTO daily_review_claims (
            event_id, run_id, claimed_at
          ) VALUES (?1, ?2, ?3)`
        ).bind(eventId, bundle.run_id, timestamp),
        db.prepare(
          `INSERT INTO daily_review_sources (
            run_id, event_id, position, target_status, applied_at
          ) VALUES (?1, ?2, ?3, ?4, NULL)`
        ).bind(
          bundle.run_id,
          eventId,
          position,
          outcomeMap.get(eventId)
        )
      );
    });

    bundle.operations.forEach((operation) => {
      statements.push(
        db.prepare(
          `INSERT INTO daily_review_operations (
            run_id, operation_id, position, operation_type, target_id,
            content_hash, status, error_code, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', NULL, ?7, ?7)`
        ).bind(
          bundle.run_id,
          operation.operation_id,
          operation.position,
          operation.type,
          operation.target_id,
          operation.content_hash,
          timestamp
        )
      );
    });
  }

  try {
    await db.batch(statements);
  } catch (error) {
    if (isReviewClaimConstraint(error)) {
      throw new DomainError(
        "review_source_claim_conflict",
        "One or more source Events are already claimed by another Daily Review run",
        409
      );
    }
    throw error;
  }
}

async function claimReviewSources(db, bundle) {
  if (bundle.mode !== "normal") return;

  await ensureReviewClaimsAvailable(db, bundle);

  const existing = await db.batch(
    bundle.source_event_ids.map((eventId) =>
      db.prepare(
        `SELECT event_id, run_id
         FROM daily_review_claims
         WHERE event_id = ?1`
      ).bind(eventId)
    )
  );

  const missing = [];
  for (let index = 0; index < bundle.source_event_ids.length; index += 1) {
    const eventId = bundle.source_event_ids[index];
    const claim = existing?.[index]?.results?.[0];

    if (!claim) {
      missing.push(eventId);
      continue;
    }

    if (claim.run_id !== bundle.run_id) {
      throw new DomainError(
        "review_source_claim_conflict",
        `Source event is already claimed by another review run: ${eventId}`,
        409
      );
    }
  }

  if (missing.length === 0) return;

  const sourceById = new Map(
    bundle.source_rows.map((row) => [row.event_id, row])
  );
  for (const eventId of missing) {
    if (sourceById.get(eventId)?.status !== "pending") {
      throw new DomainError(
        "review_source_state_conflict",
        `Source event is no longer pending: ${eventId}`,
        409
      );
    }
  }

  const claimedAt = nowIso();
  try {
    await db.batch(
      missing.map((eventId) =>
        db.prepare(
          `INSERT INTO daily_review_claims (
            event_id, run_id, claimed_at
          ) VALUES (?1, ?2, ?3)`
        ).bind(eventId, bundle.run_id, claimedAt)
      )
    );
  } catch (error) {
    if (isReviewClaimConstraint(error)) {
      throw new DomainError(
        "review_source_claim_conflict",
        "One or more source Events were claimed by another Daily Review run",
        409
      );
    }
    throw error;
  }
}

async function ensureReviewClaimsAvailable(db, bundle) {
  const claims = await db.batch(
    bundle.source_event_ids.map((eventId) =>
      db.prepare(
        `SELECT event_id, run_id, claimed_at
         FROM daily_review_claims
         WHERE event_id = ?1`
      ).bind(eventId)
    )
  );

  const staleOwners = new Set();
  const now = Date.now();

  for (let index = 0; index < bundle.source_event_ids.length; index += 1) {
    const eventId = bundle.source_event_ids[index];
    const claim = claims?.[index]?.results?.[0];
    if (!claim || claim.run_id === bundle.run_id) continue;

    const claimedAt = Date.parse(claim.claimed_at);
    const stale = Number.isFinite(claimedAt) &&
      now - claimedAt >= REVIEW_CLAIM_STALE_MS;

    if (!stale) {
      throw new DomainError(
        "review_source_claim_conflict",
        `Source event is already claimed by another review run: ${eventId}`,
        409
      );
    }

    staleOwners.add(claim.run_id);
  }

  for (const ownerRunId of staleOwners) {
    await recoverExpiredReviewClaim(db, ownerRunId);
  }
}

async function recoverExpiredReviewClaim(db, ownerRunId) {
  const safeRequest = await db.prepare('SELECT request_id FROM mcp_review_requests WHERE run_id=?1').bind(ownerRunId).first();
  if (safeRequest) {
    throw new DomainError('review_source_claim_conflict', 'A safe review requires explicit recovery with its original request identity', 409);
  }
  const claimResult = await db.prepare(
    `SELECT c.event_id, c.claimed_at, e.status
     FROM daily_review_claims c
     JOIN events e ON e.event_id = c.event_id
     WHERE c.run_id = ?1
     ORDER BY c.event_id ASC`
  ).bind(ownerRunId).all();

  const claims = claimResult.results ?? [];
  if (claims.length === 0) return;

  const completed = await db.prepare(
    `SELECT COUNT(*) AS count
     FROM daily_review_operations
     WHERE run_id = ?1 AND status = 'completed'`
  ).bind(ownerRunId).first();

  const completedCount = Number(completed?.count ?? 0);
  const allPending = claims.every((claim) => claim.status === "pending");
  const timestamp = nowIso();

  if (completedCount === 0 && allPending) {
    await db.batch([
      db.prepare(
        `UPDATE review_runs
         SET status = 'failed',
             completed_at = ?1,
             failure_code = 'review_claim_expired',
             updated_at = ?1
         WHERE run_id = ?2
           AND status NOT IN ('success', 'deferred', 'noop')`
      ).bind(timestamp, ownerRunId),
      db.prepare(
        `UPDATE daily_review_commits
         SET status = 'failed',
             failure_code = 'review_claim_expired',
             updated_at = ?1
         WHERE run_id = ?2
           AND status NOT IN ('success', 'deferred', 'noop')`
      ).bind(timestamp, ownerRunId),
      db.prepare(
        `DELETE FROM daily_review_claims
         WHERE run_id = ?1`
      ).bind(ownerRunId)
    ]);

    await recordFailure(db, {
      failure_id: await reviewFailureId(ownerRunId),
      component: "daily_review",
      failure_code: "review_claim_expired",
      detail: {
        run_id: ownerRunId,
        recovery: "released_without_completed_operations"
      },
      occurred_at: timestamp
    });
    return;
  }

  await db.batch([
    db.prepare(
      `UPDATE events
       SET status = 'needs_review',
           updated_at = ?1
       WHERE status = 'pending'
         AND event_id IN (
           SELECT event_id
           FROM daily_review_claims
           WHERE run_id = ?2
         )`
    ).bind(timestamp, ownerRunId),
    db.prepare(
      `UPDATE review_runs
       SET status = ?1,
           completed_at = ?2,
           failure_code = 'review_claim_expired_requires_review',
           updated_at = ?2
       WHERE run_id = ?3
         AND status NOT IN ('success', 'deferred', 'noop')`
    ).bind(
      completedCount > 0 ? "partial" : "failed",
      timestamp,
      ownerRunId
    ),
    db.prepare(
      `UPDATE daily_review_commits
       SET status = ?1,
           failure_code = 'review_claim_expired_requires_review',
           updated_at = ?2
       WHERE run_id = ?3
         AND status NOT IN ('success', 'deferred', 'noop')`
    ).bind(
      completedCount > 0 ? "partial" : "failed",
      timestamp,
      ownerRunId
    ),
    db.prepare(
      `DELETE FROM daily_review_claims
       WHERE run_id = ?1`
    ).bind(ownerRunId)
  ]);

  await recordFailure(db, {
    failure_id: await reviewFailureId(ownerRunId),
    component: "daily_review",
    failure_code: "review_claim_expired_requires_review",
    detail: {
      run_id: ownerRunId,
      completed_operations: completedCount,
      recovery: "quarantined_pending_sources"
    },
    occurred_at: timestamp
  });

  throw new DomainError(
    "review_stale_claim_requires_review",
    "An expired Daily Review claim had prior side effects or non-pending sources; affected pending Events were moved to needs_review",
    409
  );
}

async function markRunRunning(db, runId) {
  const timestamp = nowIso();
  await db.batch([
    db.prepare(
      `UPDATE review_runs
       SET status = 'running',
           completed_at = NULL,
           failure_code = NULL,
           updated_at = ?1
       WHERE run_id = ?2`
    ).bind(timestamp, runId),
    db.prepare(
      `UPDATE daily_review_commits
       SET status = 'running',
           failure_code = NULL,
           updated_at = ?1
       WHERE run_id = ?2`
    ).bind(timestamp, runId)
  ]);
}

async function finalizeTerminalWithoutMutation(db, bundle, status) {
  if (!["deferred", "noop"].includes(status)) {
    throw new DomainError("validation_error", "Invalid terminal review status", 400);
  }

  const timestamp = nowIso();
  await db.batch([
    db.prepare(
      `UPDATE review_runs
       SET status = ?1,
           completed_at = ?2,
           failure_code = ?3,
           updated_at = ?2
       WHERE run_id = ?4`
    ).bind(
      status,
      timestamp,
      status === "deferred" ? bundle.failure_code : null,
      bundle.run_id
    ),
    db.prepare(
      `UPDATE daily_review_commits
       SET status = ?1,
           failure_code = ?2,
           updated_at = ?3
       WHERE run_id = ?4`
    ).bind(
      status,
      status === "deferred" ? bundle.failure_code : null,
      timestamp,
      bundle.run_id
    )
  ]);
}

async function applyReviewOperation(db, bundle, operation, actor) {
  const row = await db.prepare(
    `SELECT *
     FROM daily_review_operations
     WHERE run_id = ?1 AND operation_id = ?2`
  ).bind(bundle.run_id, operation.operation_id).first();

  if (!row) {
    throw new DomainError(
      "review_operation_missing",
      "Review operation ledger row is missing",
      409
    );
  }
  if (
    row.content_hash !== operation.content_hash ||
    row.operation_type !== operation.type ||
    row.target_id !== operation.target_id
  ) {
    throw new DomainError(
      "review_operation_conflict",
      "Review operation identity changed between retries",
      409
    );
  }
  if (row.status === "completed") {
    return { duplicate: true };
  }

  const timestamp = nowIso();
  await db.prepare(
    `UPDATE daily_review_operations
     SET status = 'running', error_code = NULL, updated_at = ?1
     WHERE run_id = ?2 AND operation_id = ?3`
  ).bind(timestamp, bundle.run_id, operation.operation_id).run();

  const mutationId = await operationMutationId(bundle.run_id, operation.operation_id);

  try {
    if (operation.type === "knowledge_create") {
      await createKnowledge(db, operation.input, actor);
    } else if (operation.type === "knowledge_add_source") {
      await addKnowledgeSource(db, operation.target_id, operation.input);
    } else if (operation.type === "knowledge_update") {
      await updateKnowledge(
        db,
        operation.target_id,
        operation.input,
        actor,
        {
          mutationId,
          sourceEventId: operation.input.evidence_event_id
        }
      );
    } else if (operation.type === "task_create") {
      await createTask(db, operation.input);
    } else if (operation.type === "task_transition") {
      await transitionTask(
        db,
        operation.target_id,
        operation.input,
        { mutationId }
      );
    } else if (operation.type === "relation_create") {
      await createRelation(db, operation.input);
    } else if (operation.type === "insight_create") {
      await createInsight(db, operation.input);
    }

    await db.prepare(
      `UPDATE daily_review_operations
       SET status = 'completed', error_code = NULL, updated_at = ?1
       WHERE run_id = ?2 AND operation_id = ?3`
    ).bind(nowIso(), bundle.run_id, operation.operation_id).run();

    return { duplicate: false };
  } catch (error) {
    await db.prepare(
      `UPDATE daily_review_operations
       SET status = 'failed', error_code = ?1, updated_at = ?2
       WHERE run_id = ?3 AND operation_id = ?4`
    ).bind(
      error?.code ?? "daily_review_operation_failed",
      nowIso(),
      bundle.run_id,
      operation.operation_id
    ).run();
    throw error;
  }
}

export async function applySourceOutcomes(db, bundle) {
  const sourceResults = await db.batch(
    bundle.outcomes.map((outcome) =>
      db.prepare(
        `SELECT e.status, s.applied_at, s.target_status
         FROM events e
         JOIN daily_review_sources s
           ON s.event_id = e.event_id
          AND s.run_id = ?1
         WHERE e.event_id = ?2`
      ).bind(bundle.run_id, outcome.event_id)
    )
  );

  const unapplied = [];

  for (let index = 0; index < bundle.outcomes.length; index += 1) {
    const outcome = bundle.outcomes[index];
    const source = sourceResults?.[index]?.results?.[0];

    if (!source) {
      throw new DomainError(
        "review_source_missing",
        `Review source is missing: ${outcome.event_id}`,
        409
      );
    }

    if (source.target_status !== outcome.status) {
      throw new DomainError(
        "review_source_state_conflict",
        `Review source target changed: ${outcome.event_id}`,
        409
      );
    }

    if (source.applied_at) {
      if (source.status !== outcome.status) {
        throw new DomainError(
          "review_source_state_conflict",
          `Applied source Event no longer matches its review outcome: ${outcome.event_id}`,
          409
        );
      }
      continue;
    }

    unapplied.push({
      ...outcome,
      current_status: source.status
    });
  }

  if (unapplied.length === 0) return;

  const allPending = unapplied.every(
    (item) => item.current_status === "pending"
  );
  const allAlreadyAtTarget = unapplied.every(
    (item) => item.current_status === item.status
  );

  if (!allPending && !allAlreadyAtTarget) {
    throw new DomainError(
      "review_source_state_conflict",
      "Source Events changed before the review outcomes could be applied atomically",
      409
    );
  }

  const appliedAt = nowIso();

  if (allPending) {
    const values = [];
    const desiredRows = [];

    for (const item of unapplied) {
      values.push(item.event_id, item.status);
      const eventParam = values.length - 1;
      const statusParam = values.length;
      desiredRows.push(`(?${eventParam}, ?${statusParam})`);
    }

    values.push(appliedAt);
    const updatedAtParam = values.length;

    const result = await db.prepare(
      `WITH desired(event_id, target_status) AS (
         VALUES ${desiredRows.join(", ")}
       )
       UPDATE events
       SET status = (
             SELECT target_status
             FROM desired
             WHERE desired.event_id = events.event_id
           ),
           updated_at = ?${updatedAtParam}
       WHERE event_id IN (SELECT event_id FROM desired)
         AND status = 'pending'
         AND (
           SELECT COUNT(*)
           FROM events current
           WHERE current.event_id IN (SELECT event_id FROM desired)
             AND current.status = 'pending'
         ) = (SELECT COUNT(*) FROM desired)
       RETURNING event_id`
    ).bind(...values).all();

    if ((result.results ?? []).length !== unapplied.length) {
      throw new DomainError(
        "review_source_state_conflict",
        "Source Events changed before the review outcomes could be applied",
        409
      );
    }
  }

  await db.batch(
    unapplied.map((outcome) =>
      db.prepare(
        `UPDATE daily_review_sources
         SET applied_at = ?1
         WHERE run_id = ?2
           AND event_id = ?3
           AND applied_at IS NULL
           AND target_status = ?4`
      ).bind(
        appliedAt,
        bundle.run_id,
        outcome.event_id,
        outcome.status
      )
    )
  );
}

async function releaseReviewClaimsIfSourcesPending(db, bundle) {
  if (bundle.mode !== "normal" || bundle.source_event_ids.length === 0) return;

  const rows = await loadEventRows(db, bundle.source_event_ids);
  if (!rows.every((row) => row.status === "pending")) return;

  await db.prepare(
    `DELETE FROM daily_review_claims
     WHERE run_id = ?1`
  ).bind(bundle.run_id).run();
}

function isReviewClaimConstraint(error) {
  const message = String(error?.message ?? error ?? "");
  return (
    /daily_review_claims\.event_id/i.test(message) &&
    /unique|constraint/i.test(message)
  );
}

async function recordReviewFailure(db, runId, error) {
  const completed = await db.prepare(
    `SELECT COUNT(*) AS count
     FROM daily_review_operations
     WHERE run_id = ?1 AND status = 'completed'`
  ).bind(runId).first();

  const status = Number(completed?.count ?? 0) > 0 ? "partial" : "failed";
  const failureCode = error?.code ?? "daily_review_commit_failed";
  const timestamp = nowIso();
  const counts = await completedOperationCounts(db, runId);

  await db.batch([
    db.prepare(
      `UPDATE review_runs
       SET completed_at = ?1,
           status = ?2,
           knowledge_created = ?3,
           knowledge_updated = ?4,
           tasks_updated = ?5,
           relations_created = ?6,
           insights_created = ?7,
           failure_code = ?8,
           updated_at = ?1
       WHERE run_id = ?9`
    ).bind(
      timestamp,
      status,
      counts.knowledge_created,
      counts.knowledge_updated,
      counts.tasks_updated,
      counts.relations_created,
      counts.insights_created,
      failureCode,
      runId
    ),
    db.prepare(
      `UPDATE daily_review_commits
       SET status = ?1,
           failure_code = ?2,
           updated_at = ?3
       WHERE run_id = ?4`
    ).bind(status, failureCode, timestamp, runId)
  ]);
}

async function completedOperationCounts(db, runId) {
  const result = await db.prepare(
    `SELECT operation_type, COUNT(*) AS count
     FROM daily_review_operations
     WHERE run_id = ?1 AND status = 'completed'
     GROUP BY operation_type`
  ).bind(runId).all();

  const counts = Object.fromEntries(
    (result.results ?? []).map((row) => [row.operation_type, Number(row.count)])
  );

  return {
    knowledge_created: counts.knowledge_create ?? 0,
    knowledge_updated:
      (counts.knowledge_update ?? 0) +
      (counts.knowledge_add_source ?? 0),
    tasks_updated:
      (counts.task_create ?? 0) +
      (counts.task_transition ?? 0),
    relations_created: counts.relation_create ?? 0,
    insights_created: counts.insight_create ?? 0
  };
}

function countOperations(operations) {
  const counts = {};
  for (const operation of operations) {
    counts[operation.type] = (counts[operation.type] ?? 0) + 1;
  }
  return {
    knowledge_created: counts.knowledge_create ?? 0,
    knowledge_updated:
      (counts.knowledge_update ?? 0) +
      (counts.knowledge_add_source ?? 0),
    tasks_updated:
      (counts.task_create ?? 0) +
      (counts.task_transition ?? 0),
    relations_created: counts.relation_create ?? 0,
    insights_created: counts.insight_create ?? 0
  };
}

async function getCommit(db, runId) {
  return db.prepare(
    "SELECT * FROM daily_review_commits WHERE run_id = ?1"
  ).bind(runId).first();
}

function ensureSameCommit(existing, bundle) {
  if (
    existing.batch_id !== bundle.batch_id ||
    existing.bundle_hash !== bundle.bundle_hash ||
    existing.mode !== bundle.mode ||
    (existing.model ?? null) !== (bundle.model ?? null)
  ) {
    throw new DomainError(
      "review_run_identity_conflict",
      "run_id is already associated with a different review bundle",
      409
    );
  }
}

async function loadEventRows(db, eventIds) {
  if (eventIds.length === 0) return [];

  const results = await db.batch(
    eventIds.map((id) =>
      db.prepare("SELECT * FROM events_with_review_status WHERE event_id = ?1").bind(id)
    )
  );

  const rows = [];
  for (let index = 0; index < eventIds.length; index += 1) {
    const row = results?.[index]?.results?.[0];
    if (!row) {
      throw new DomainError(
        "source_event_not_found",
        `Source event not found: ${eventIds[index]}`,
        404
      );
    }
    rows.push(row);
  }

  return rows.sort((left, right) => {
    const time = String(left.captured_at).localeCompare(String(right.captured_at));
    if (time !== 0) return time;
    return String(left.event_id).localeCompare(String(right.event_id));
  });
}

function normalizeEventIds(value, { min, max }) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new DomainError(
      "validation_error",
      `source_event_ids must contain ${min}..${max} event IDs`,
      400
    );
  }

  const ids = value.map((id) => requireStableId(id, "source_event_ids[]"));
  if (new Set(ids).size !== ids.length) {
    throw new DomainError(
      "validation_error",
      "source_event_ids must not contain duplicates",
      400
    );
  }
  return ids;
}

async function batchIdForRows(rows) {
  const digest = await sha256Hex(stableJson(
    rows.map((row) => ({
      event_id: row.event_id,
      content_hash: row.content_hash
    }))
  ));
  return `review-batch:${digest}`;
}

function decodeEventRow(row) {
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

function operationTargetId(type, raw, input) {
  if (type === "knowledge_create") {
    return requireStableId(input.knowledge_id, "operation.input.knowledge_id");
  }
  if (type === "knowledge_add_source" || type === "knowledge_update") {
    return requireStableId(raw.target_id, "operation.target_id");
  }
  if (type === "task_create") {
    return requireStableId(input.task_id, "operation.input.task_id");
  }
  if (type === "task_transition") {
    return requireStableId(raw.target_id, "operation.target_id");
  }
  if (type === "relation_create") {
    return requireStableId(input.relation_id, "operation.input.relation_id");
  }
  if (type === "insight_create") {
    return requireStableId(input.insight_id, "operation.input.insight_id");
  }
  throw new DomainError("validation_error", "Unknown operation type", 400);
}

function assertOperationEvidenceIsFromBatch(type, input, sourceSet) {
  const refs = [];

  if (type === "knowledge_create") {
    refs.push(...(input.source_event_ids ?? []));
  } else if (type === "knowledge_add_source") {
    if (input.event_id) refs.push(input.event_id);
  } else if (type === "knowledge_update") {
    if (!input.evidence_event_id) {
      throw new DomainError(
        "review_evidence_required",
        "Daily Review Knowledge updates require a current-batch evidence_event_id",
        422
      );
    }
    refs.push(input.evidence_event_id);
  } else if (type === "task_create") {
    if (!input.origin_event_id) {
      throw new DomainError(
        "review_evidence_required",
        "Daily Review Task creation requires a current-batch origin_event_id",
        422
      );
    }
    refs.push(input.origin_event_id);
  } else if (type === "relation_create") {
    if (!input.evidence_event_id) {
      throw new DomainError(
        "review_evidence_required",
        "Daily Review Relation creation requires a current-batch evidence_event_id",
        422
      );
    }
    refs.push(input.evidence_event_id);
  } else if (type === "insight_create") {
    if (
      !Array.isArray(input.source_event_ids) ||
      input.source_event_ids.length === 0
    ) {
      throw new DomainError(
        "review_evidence_required",
        "Daily Review Insight creation requires current-batch source_event_ids",
        422
      );
    }
    refs.push(...input.source_event_ids);
  }

  for (const ref of refs) {
    const id = requireStableId(ref, "operation source event");
    if (!sourceSet.has(id)) {
      throw new DomainError(
        "review_evidence_outside_batch",
        "Daily Review operation references evidence outside the current source batch",
        422
      );
    }
  }
}

async function operationMutationId(runId, operationId) {
  const digest = await sha256Hex(stableJson({ run_id: runId, operation_id: operationId }));
  return `reviewop:${digest.slice(0, 48)}`;
}

function stripOperationHash(operation) {
  return {
    operation_id: operation.operation_id,
    position: operation.position,
    type: operation.type,
    target_id: operation.target_id,
    input: operation.input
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


async function reviewFailureId(runId) {
  const digest = await sha256Hex(stableJson({ run_id: runId }));
  return `failure:daily-review:${digest.slice(0, 40)}`;
}
