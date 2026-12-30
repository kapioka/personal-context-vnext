export function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  return "'" + String(value).replaceAll("'", "''") + "'";
}

export function buildBackupStatusSql(input) {
  const status = input.status;
  if (!["success", "failed"].includes(status)) {
    throw new Error("backup status must be success or failed");
  }

  const backupId = String(input.backup_id || "").trim();
  const kind = String(input.kind || "sql_export");
  const startedAt = String(input.started_at || "");
  const completedAt = String(input.completed_at || "");
  if (!backupId || !startedAt || !completedAt) {
    throw new Error("backup_id, started_at and completed_at are required");
  }

  const failureCode = status === "failed"
    ? String(input.failure_code || "d1_export_failed")
    : null;
  const detail = JSON.stringify({
    backup_id: backupId,
    kind,
    artifact_ref: input.artifact_ref ?? null,
    sha256: input.sha256 ?? null
  });

  const statements = [
    `INSERT INTO backup_runs (
       backup_id, kind, status, source_database, environment, bookmark,
       artifact_ref, sha256, size_bytes, counts_json, failure_code,
       started_at, completed_at
     ) VALUES (
       ${sqlLiteral(backupId)},
       ${sqlLiteral(kind)},
       ${sqlLiteral(status)},
       ${sqlLiteral(input.source_database ?? null)},
       ${sqlLiteral(input.environment ?? null)},
       NULL,
       ${sqlLiteral(input.artifact_ref ?? null)},
       ${sqlLiteral(input.sha256 ?? null)},
       ${input.size_bytes === null || input.size_bytes === undefined
         ? "NULL"
         : Number(input.size_bytes)},
       '{}',
       ${sqlLiteral(failureCode)},
       ${sqlLiteral(startedAt)},
       ${sqlLiteral(completedAt)}
     )
     ON CONFLICT(backup_id) DO UPDATE SET
       status = excluded.status,
       artifact_ref = excluded.artifact_ref,
       sha256 = excluded.sha256,
       size_bytes = excluded.size_bytes,
       failure_code = excluded.failure_code,
       completed_at = excluded.completed_at`
  ];

  if (status === "success") {
    statements.push(
      `INSERT INTO system_component_status (
         component, status, last_success_at, failure_code, detail_json, updated_at
       ) VALUES (
         'backup', 'ok', ${sqlLiteral(completedAt)}, NULL,
         ${sqlLiteral(detail)}, ${sqlLiteral(completedAt)}
       )
       ON CONFLICT(component) DO UPDATE SET
         status = 'ok',
         last_success_at = excluded.last_success_at,
         failure_code = NULL,
         detail_json = excluded.detail_json,
         updated_at = excluded.updated_at`,
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES ('backup_last_status', 'ok', ${sqlLiteral(completedAt)})
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES ('backup_last_success', ${sqlLiteral(completedAt)}, ${sqlLiteral(completedAt)})
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      `UPDATE system_failures
       SET resolved_at = ${sqlLiteral(completedAt)}
       WHERE failure_id = ${sqlLiteral("failure:" + backupId)}
         AND resolved_at IS NULL`
    );
  } else {
    const failureId = "failure:" + backupId;
    statements.push(
      `INSERT INTO system_component_status (
         component, status, last_success_at, failure_code, detail_json, updated_at
       ) VALUES (
         'backup', 'failed', NULL, ${sqlLiteral(failureCode)},
         ${sqlLiteral(detail)}, ${sqlLiteral(completedAt)}
       )
       ON CONFLICT(component) DO UPDATE SET
         status = 'failed',
         failure_code = excluded.failure_code,
         detail_json = excluded.detail_json,
         updated_at = excluded.updated_at`,
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES ('backup_last_status', 'failed', ${sqlLiteral(completedAt)})
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      `INSERT INTO system_failures (
         failure_id, component, failure_code, classification, retryable,
         detail_json, occurred_at, resolved_at
       ) VALUES (
         ${sqlLiteral(failureId)}, 'backup', ${sqlLiteral(failureCode)},
         'unknown', 0, ${sqlLiteral(detail)}, ${sqlLiteral(completedAt)}, NULL
       )
       ON CONFLICT(failure_id) DO NOTHING`
    );
  }

  return statements
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .join(";\n") + ";";
}
