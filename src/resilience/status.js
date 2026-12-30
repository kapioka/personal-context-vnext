import { DomainError } from "../domain/errors.js";
import {
  newStableId,
  nowIso,
  requireEnum,
  requireStableId,
  requireText,
  stableJson
} from "../domain/utils.js";

const COMPONENT_STATUSES = ["ok", "degraded", "failed", "not_configured"];
const FAILURE_CLASSIFICATIONS = ["transient", "deterministic", "external", "unknown"];

const TRANSIENT_CODES = new Set([
  "network_timeout",
  "upstream_timeout",
  "rate_limited",
  "d1_temporarily_unavailable"
]);

const EXTERNAL_CODES = new Set([
  "mcp_unavailable",
  "model_unavailable",
  "cloudflare_api_unavailable",
  "openai_unavailable",
  "github_unavailable"
]);

const DETERMINISTIC_CODES = new Set([
  "validation_error",
  "schema_mismatch",
  "migration_identity_conflict",
  "migration_target_missing",
  "access_config_missing",
  "backup_checksum_mismatch",
  "restore_reconciliation_failed"
]);

export function classifyFailureCode(code, { httpStatus = null } = {}) {
  const normalized = requireText(code, "failure_code", { min: 1, max: 200 });

  if (DETERMINISTIC_CODES.has(normalized)) {
    return { classification: "deterministic", retryable: false };
  }
  if (EXTERNAL_CODES.has(normalized)) {
    return { classification: "external", retryable: true };
  }
  if (TRANSIENT_CODES.has(normalized)) {
    return { classification: "transient", retryable: true };
  }

  if (Number.isInteger(httpStatus)) {
    if (httpStatus === 429 || httpStatus >= 500) {
      return { classification: "transient", retryable: true };
    }
    if (httpStatus >= 400 && httpStatus < 500) {
      return { classification: "deterministic", retryable: false };
    }
  }

  return { classification: "unknown", retryable: false };
}

export async function recordComponentStatus(db, input) {
  const component = requireStableId(input.component, "component");
  const status = requireEnum(input.status, "status", COMPONENT_STATUSES);
  const failureCode = input.failure_code
    ? requireText(input.failure_code, "failure_code", { min: 1, max: 200 })
    : null;
  const detail = normalizeObject(input.detail);
  const timestamp = input.updated_at ?? nowIso();

  if (status === "failed" && !failureCode) {
    throw new DomainError(
      "validation_error",
      "failed component status requires failure_code",
      400
    );
  }

  const previous = await db.prepare(
    "SELECT last_success_at FROM system_component_status WHERE component = ?1"
  ).bind(component).first();

  const lastSuccessAt = status === "ok"
    ? timestamp
    : (previous?.last_success_at ?? null);

  await db.batch([
    db.prepare(
      `INSERT INTO system_component_status (
        component, status, last_success_at, failure_code, detail_json, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT(component) DO UPDATE SET
        status = excluded.status,
        last_success_at = excluded.last_success_at,
        failure_code = excluded.failure_code,
        detail_json = excluded.detail_json,
        updated_at = excluded.updated_at`
    ).bind(
      component,
      status,
      lastSuccessAt,
      failureCode,
      stableJson(detail),
      timestamp
    ),
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`
    ).bind(`${component}_last_status`, status, timestamp)
  ]);

  if (lastSuccessAt) {
    await db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`
    ).bind(`${component}_last_success`, lastSuccessAt, timestamp).run();
  }

  return getComponentStatus(db, component);
}

export async function getComponentStatus(db, componentValue) {
  const component = requireStableId(componentValue, "component");
  const row = await db.prepare(
    "SELECT * FROM system_component_status WHERE component = ?1"
  ).bind(component).first();

  if (!row) {
    return {
      component,
      status: "not_configured",
      last_success_at: null,
      failure_code: null,
      detail: {},
      updated_at: null
    };
  }

  return decodeComponent(row);
}

export async function listComponentStatuses(db) {
  const result = await db.prepare(
    "SELECT * FROM system_component_status ORDER BY component ASC"
  ).all();
  return (result.results ?? []).map(decodeComponent);
}

export async function recordFailure(db, input) {
  const component = requireStableId(input.component, "component");
  const failureCode = requireText(input.failure_code, "failure_code", {
    min: 1,
    max: 200
  });
  const failureId = input.failure_id
    ? requireStableId(input.failure_id, "failure_id")
    : newStableId("failure");
  const occurredAt = input.occurred_at ?? nowIso();
  const detail = normalizeObject(input.detail);

  const classification = input.classification
    ? {
        classification: requireEnum(
          input.classification,
          "classification",
          FAILURE_CLASSIFICATIONS
        ),
        retryable: input.retryable === true
      }
    : classifyFailureCode(failureCode, { httpStatus: input.http_status ?? null });

  const inserted = await db.prepare(
    `INSERT INTO system_failures (
      failure_id, component, failure_code, classification, retryable,
      detail_json, occurred_at, resolved_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)
    ON CONFLICT(failure_id) DO NOTHING
    RETURNING failure_id`
  ).bind(
    failureId,
    component,
    failureCode,
    classification.classification,
    classification.retryable ? 1 : 0,
    stableJson(detail),
    occurredAt
  ).first();

  if (!inserted) {
    const existing = await db.prepare(
      "SELECT * FROM system_failures WHERE failure_id = ?1"
    ).bind(failureId).first();
    return decodeFailure(existing);
  }

  await recordComponentStatus(db, {
    component,
    status: "failed",
    failure_code: failureCode,
    detail,
    updated_at: occurredAt
  });

  const row = await db.prepare(
    "SELECT * FROM system_failures WHERE failure_id = ?1"
  ).bind(failureId).first();

  return decodeFailure(row);
}

export async function resolveFailure(db, failureIdValue, input = {}) {
  const failureId = requireStableId(failureIdValue, "failure_id");
  const resolvedAt = input.resolved_at ?? nowIso();

  const row = await db.prepare(
    `UPDATE system_failures
     SET resolved_at = ?1
     WHERE failure_id = ?2 AND resolved_at IS NULL
     RETURNING *`
  ).bind(resolvedAt, failureId).first();

  if (!row) {
    const existing = await db.prepare(
      "SELECT * FROM system_failures WHERE failure_id = ?1"
    ).bind(failureId).first();
    if (!existing) {
      throw new DomainError("failure_not_found", "Failure not found", 404);
    }
    return decodeFailure(existing);
  }

  return decodeFailure(row);
}

export async function resolveFailureIfPresent(db, failureIdValue, input = {}) {
  const failureId = requireStableId(failureIdValue, "failure_id");
  const resolvedAt = input.resolved_at ?? nowIso();

  const row = await db.prepare(
    `UPDATE system_failures
     SET resolved_at = ?1
     WHERE failure_id = ?2 AND resolved_at IS NULL
     RETURNING *`
  ).bind(resolvedAt, failureId).first();

  return row ? decodeFailure(row) : null;
}

export async function listFailures(db, { unresolvedOnly = false, limit = 50 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new DomainError("validation_error", "limit must be between 1 and 200", 400);
  }

  const result = unresolvedOnly
    ? await db.prepare(
        `SELECT * FROM system_failures
         WHERE resolved_at IS NULL
         ORDER BY occurred_at DESC, failure_id DESC
         LIMIT ?1`
      ).bind(limit).all()
    : await db.prepare(
        `SELECT * FROM system_failures
         ORDER BY occurred_at DESC, failure_id DESC
         LIMIT ?1`
      ).bind(limit).all();

  return (result.results ?? []).map(decodeFailure);
}

export async function recordBackupRun(db, input) {
  const backupId = requireStableId(input.backup_id, "backup_id");
  const kind = requireEnum(
    input.kind,
    "kind",
    ["time_travel_checkpoint", "sql_export", "restore_drill"]
  );
  const status = requireEnum(input.status, "status", ["running", "success", "failed"]);
  const timestamp = input.started_at ?? nowIso();
  const counts = normalizeObject(input.counts);
  const failureCode = input.failure_code
    ? requireText(input.failure_code, "failure_code", { min: 1, max: 200 })
    : null;

  if (status === "failed" && !failureCode) {
    throw new DomainError(
      "validation_error",
      "failed backup run requires failure_code",
      400
    );
  }

  await db.prepare(
    `INSERT INTO backup_runs (
      backup_id, kind, status, source_database, environment, bookmark,
      artifact_ref, sha256, size_bytes, counts_json, failure_code,
      started_at, completed_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
    ON CONFLICT(backup_id) DO UPDATE SET
      status = excluded.status,
      bookmark = excluded.bookmark,
      artifact_ref = excluded.artifact_ref,
      sha256 = excluded.sha256,
      size_bytes = excluded.size_bytes,
      counts_json = excluded.counts_json,
      failure_code = excluded.failure_code,
      completed_at = excluded.completed_at`
  ).bind(
    backupId,
    kind,
    status,
    input.source_database ?? null,
    input.environment ?? null,
    input.bookmark ?? null,
    input.artifact_ref ?? null,
    input.sha256 ?? null,
    input.size_bytes ?? null,
    stableJson(counts),
    failureCode,
    timestamp,
    input.completed_at ?? null
  ).run();

  const row = await db.prepare(
    "SELECT * FROM backup_runs WHERE backup_id = ?1"
  ).bind(backupId).first();

  if (status === "success") {
    const completedAt = input.completed_at ?? timestamp;
    await recordComponentStatus(db, {
      component: "backup",
      status: "ok",
      detail: {
        backup_id: backupId,
        kind,
        artifact_ref: input.artifact_ref ?? null,
        bookmark: input.bookmark ?? null,
        sha256: input.sha256 ?? null
      },
      updated_at: completedAt
    });
    await db.prepare(
      `UPDATE system_failures
       SET resolved_at = ?1
       WHERE failure_id = ?2 AND resolved_at IS NULL`
    ).bind(completedAt, `failure:${backupId}`).run();
  } else if (status === "failed") {
    await recordFailure(db, {
      failure_id: `failure:${backupId}`,
      component: "backup",
      failure_code: failureCode,
      detail: {
        backup_id: backupId,
        kind,
        artifact_ref: input.artifact_ref ?? null
      },
      occurred_at: input.completed_at ?? timestamp
    });
  }

  return decodeBackupRun(row);
}

export async function listBackupRuns(db, { limit = 50 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new DomainError("validation_error", "limit must be between 1 and 200", 400);
  }

  const result = await db.prepare(
    `SELECT * FROM backup_runs
     ORDER BY started_at DESC, backup_id DESC
     LIMIT ?1`
  ).bind(limit).all();

  return (result.results ?? []).map(decodeBackupRun);
}

function normalizeObject(value) {
  if (value === undefined || value === null) return {};
  if (Array.isArray(value) || typeof value !== "object") {
    throw new DomainError("validation_error", "detail/counts must be an object", 400);
  }
  return value;
}

function decodeComponent(row) {
  return {
    component: row.component,
    status: row.status,
    last_success_at: row.last_success_at,
    failure_code: row.failure_code,
    detail: JSON.parse(row.detail_json || "{}"),
    updated_at: row.updated_at
  };
}

function decodeFailure(row) {
  return {
    failure_id: row.failure_id,
    component: row.component,
    failure_code: row.failure_code,
    classification: row.classification,
    retryable: Number(row.retryable) === 1,
    detail: JSON.parse(row.detail_json || "{}"),
    occurred_at: row.occurred_at,
    resolved_at: row.resolved_at
  };
}

function decodeBackupRun(row) {
  return {
    backup_id: row.backup_id,
    kind: row.kind,
    status: row.status,
    source_database: row.source_database,
    environment: row.environment,
    bookmark: row.bookmark,
    artifact_ref: row.artifact_ref,
    sha256: row.sha256,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
    counts: JSON.parse(row.counts_json || "{}"),
    failure_code: row.failure_code,
    started_at: row.started_at,
    completed_at: row.completed_at
  };
}
