import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";
import { buildBackupStatusSql } from "../tools/resilience/backup_status_sql.mjs";

import {
  classifyFailureCode,
  getComponentStatus,
  listBackupRuns,
  listComponentStatuses,
  listFailures,
  recordBackupRun,
  recordComponentStatus,
  recordFailure,
  resolveFailure
} from "../src/resilience/status.js";

const server = createTestHarness({
  workers: [{ configPath: "./wrangler.jsonc" }]
});

let worker;
let env;

before(async () => {
  await server.listen();
  worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  env = await worker.getEnv();
});

after(async () => {
  await server.close();
});

test("resilience migration creates health/failure/backup tables and neutral initial states", async () => {
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  ).all();
  const names = new Set((tables.results ?? []).map((row) => row.name));

  for (const table of [
    "system_component_status",
    "system_failures",
    "backup_runs"
  ]) {
    assert.equal(names.has(table), true, `missing table: ${table}`);
  }

  const schema = await env.DB.prepare(
    "SELECT value FROM system_meta WHERE key = 'schema_version'"
  ).first();
  assert.equal(typeof schema.value, "string");
  assert.ok(schema.value.length > 0);

  const components = await listComponentStatuses(env.DB);
  const byName = new Map(components.map((item) => [item.component, item]));
  assert.equal(byName.get("mcp").status, "not_configured");
  assert.equal(byName.get("backup").status, "not_configured");
});

test("failure classifier distinguishes deterministic, external, transient and unknown errors", () => {
  assert.deepEqual(classifyFailureCode("validation_error"), {
    classification: "deterministic",
    retryable: false
  });
  assert.deepEqual(classifyFailureCode("mcp_unavailable"), {
    classification: "external",
    retryable: true
  });
  assert.deepEqual(classifyFailureCode("rate_limited"), {
    classification: "transient",
    retryable: true
  });
  assert.deepEqual(classifyFailureCode("unexpected_fixture"), {
    classification: "unknown",
    retryable: false
  });
  assert.deepEqual(
    classifyFailureCode("http_503", { httpStatus: 503 }),
    { classification: "transient", retryable: true }
  );
  assert.deepEqual(
    classifyFailureCode("http_400", { httpStatus: 400 }),
    { classification: "deterministic", retryable: false }
  );
});

test("component success records last success and later failure preserves it", async () => {
  const successAt = "2026-09-30T10:00:00.000Z";
  const failureAt = "2026-09-30T10:05:00.000Z";

  const ok = await recordComponentStatus(env.DB, {
    component: "mcp",
    status: "ok",
    detail: { endpoint: "fixture" },
    updated_at: successAt
  });
  assert.equal(ok.status, "ok");
  assert.equal(ok.last_success_at, successAt);

  const failed = await recordComponentStatus(env.DB, {
    component: "mcp",
    status: "failed",
    failure_code: "mcp_unavailable",
    detail: { endpoint: "fixture" },
    updated_at: failureAt
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.failure_code, "mcp_unavailable");
  assert.equal(failed.last_success_at, successAt);

  const meta = await env.DB.prepare(
    `SELECT key, value FROM system_meta
     WHERE key IN ('mcp_last_status', 'mcp_last_success')
     ORDER BY key`
  ).all();
  const map = Object.fromEntries(
    (meta.results ?? []).map((row) => [row.key, row.value])
  );
  assert.equal(map.mcp_last_status, "failed");
  assert.equal(map.mcp_last_success, successAt);
});

test("failed component status cannot silently omit a failure code", async () => {
  await assert.rejects(
    () => recordComponentStatus(env.DB, {
      component: "backup",
      status: "failed"
    }),
    (error) => error?.code === "validation_error"
  );
});

test("recorded failure is classified, visible, resolvable and idempotent by failure_id", async () => {
  const failure = await recordFailure(env.DB, {
    failure_id: "failure:test:mcp",
    component: "mcp",
    failure_code: "mcp_unavailable",
    detail: { attempt: 1 },
    occurred_at: "2026-09-30T11:00:00.000Z"
  });

  assert.equal(failure.classification, "external");
  assert.equal(failure.retryable, true);

  const unresolved = await listFailures(env.DB, {
    unresolvedOnly: true,
    limit: 10
  });
  assert.equal(
    unresolved.some((item) => item.failure_id === "failure:test:mcp"),
    true
  );

  const duplicate = await recordFailure(env.DB, {
    failure_id: "failure:test:mcp",
    component: "mcp",
    failure_code: "mcp_unavailable",
    detail: { attempt: 2 },
    occurred_at: "2026-09-30T11:01:00.000Z"
  });
  assert.equal(duplicate.failure_id, failure.failure_id);
  assert.equal(duplicate.detail.attempt, 1);

  const resolved = await resolveFailure(env.DB, "failure:test:mcp", {
    resolved_at: "2026-09-30T11:10:00.000Z"
  });
  assert.equal(resolved.resolved_at, "2026-09-30T11:10:00.000Z");

  const unresolvedAfter = await listFailures(env.DB, {
    unresolvedOnly: true,
    limit: 10
  });
  assert.equal(
    unresolvedAfter.some((item) => item.failure_id === "failure:test:mcp"),
    false
  );
});

test("successful backup updates backup health only after success", async () => {
  const running = await recordBackupRun(env.DB, {
    backup_id: "backup:test:success",
    kind: "sql_export",
    status: "running",
    source_database: "fixture",
    environment: "local",
    started_at: "2026-09-30T12:00:00.000Z"
  });
  assert.equal(running.status, "running");

  const before = await getComponentStatus(env.DB, "backup");
  assert.equal(before.status, "not_configured");

  const completed = await recordBackupRun(env.DB, {
    backup_id: "backup:test:success",
    kind: "sql_export",
    status: "success",
    source_database: "fixture",
    environment: "local",
    artifact_ref: "fixture.sql",
    sha256: "a".repeat(64),
    size_bytes: 1234,
    counts: { events: 10 },
    started_at: "2026-09-30T12:00:00.000Z",
    completed_at: "2026-09-30T12:01:00.000Z"
  });
  assert.equal(completed.status, "success");
  assert.equal(completed.sha256, "a".repeat(64));

  const health = await getComponentStatus(env.DB, "backup");
  assert.equal(health.status, "ok");
  assert.equal(health.last_success_at, "2026-09-30T12:01:00.000Z");

  const runs = await listBackupRuns(env.DB, { limit: 10 });
  assert.equal(
    runs.some((item) => item.backup_id === "backup:test:success"),
    true
  );
});

test("failed backup requires code and makes failure visible instead of silent success", async () => {
  await assert.rejects(
    () => recordBackupRun(env.DB, {
      backup_id: "backup:test:invalid-failure",
      kind: "sql_export",
      status: "failed",
      started_at: "2026-09-30T12:30:00.000Z"
    }),
    (error) => error?.code === "validation_error"
  );

  const failed = await recordBackupRun(env.DB, {
    backup_id: "backup:test:failed",
    kind: "sql_export",
    status: "failed",
    source_database: "fixture",
    environment: "remote",
    failure_code: "cloudflare_api_unavailable",
    started_at: "2026-09-30T12:31:00.000Z",
    completed_at: "2026-09-30T12:31:10.000Z"
  });
  assert.equal(failed.status, "failed");

  const health = await getComponentStatus(env.DB, "backup");
  assert.equal(health.status, "failed");
  assert.equal(health.failure_code, "cloudflare_api_unavailable");
  assert.equal(
    health.last_success_at,
    "2026-09-30T12:01:00.000Z"
  );

  const failures = await listFailures(env.DB, {
    unresolvedOnly: true,
    limit: 50
  });
  const backupFailure = failures.find(
    (item) => item.failure_id === "failure:backup:test:failed"
  );
  assert.equal(backupFailure.failure_code, "cloudflare_api_unavailable");
  assert.equal(backupFailure.retryable, true);
});

test("read-only resilience API exposes components, failures and backup runs", async () => {
  const componentsResponse = await worker.fetch("/api/v1/system/components");
  assert.equal(componentsResponse.status, 200);
  const componentsBody = await componentsResponse.json();
  assert.equal(componentsBody.ok, true);
  assert.equal(Array.isArray(componentsBody.components), true);

  const failuresResponse = await worker.fetch(
    "/api/v1/system/failures?unresolved=true&limit=20"
  );
  assert.equal(failuresResponse.status, 200);
  const failuresBody = await failuresResponse.json();
  assert.equal(failuresBody.ok, true);
  assert.equal(
    failuresBody.failures.some(
      (item) => item.failure_id === "failure:backup:test:failed"
    ),
    true
  );

  const backupsResponse = await worker.fetch("/api/v1/system/backups?limit=20");
  assert.equal(backupsResponse.status, 200);
  const backupsBody = await backupsResponse.json();
  assert.equal(backupsBody.ok, true);
  assert.equal(
    backupsBody.backups.some(
      (item) => item.backup_id === "backup:test:success"
    ),
    true
  );

  const invalid = await worker.fetch(
    "/api/v1/system/failures?unresolved=maybe"
  );
  assert.equal(invalid.status, 400);
  const invalidBody = await invalid.json();
  assert.equal(invalidBody.error.code, "validation_error");

  const mutation = await worker.fetch("/api/v1/system/failures", {
    method: "POST"
  });
  assert.equal(mutation.status, 404);
});

test("recovered backup resolves its own failure and restores backup health", async () => {
  await recordBackupRun(env.DB, {
    backup_id: "backup:test:recover",
    kind: "sql_export",
    status: "failed",
    source_database: "fixture",
    environment: "remote",
    failure_code: "cloudflare_api_unavailable",
    started_at: "2026-09-30T13:00:00.000Z",
    completed_at: "2026-09-30T13:00:10.000Z"
  });

  let failure = await env.DB.prepare(
    "SELECT resolved_at FROM system_failures WHERE failure_id = ?1"
  ).bind("failure:backup:test:recover").first();
  assert.equal(failure.resolved_at, null);

  await recordBackupRun(env.DB, {
    backup_id: "backup:test:recover",
    kind: "sql_export",
    status: "success",
    source_database: "fixture",
    environment: "remote",
    artifact_ref: "recovered.sql",
    sha256: "b".repeat(64),
    size_bytes: 2048,
    started_at: "2026-09-30T13:00:00.000Z",
    completed_at: "2026-09-30T13:05:00.000Z"
  });

  failure = await env.DB.prepare(
    "SELECT resolved_at FROM system_failures WHERE failure_id = ?1"
  ).bind("failure:backup:test:recover").first();
  assert.equal(failure.resolved_at, "2026-09-30T13:05:00.000Z");

  const health = await getComponentStatus(env.DB, "backup");
  assert.equal(health.status, "ok");
  assert.equal(health.last_success_at, "2026-09-30T13:05:00.000Z");
});


test("backup export observability SQL updates D1 backup history and health", async () => {
  const successSql = buildBackupStatusSql({
    backup_id: "backup:test:cli-success",
    kind: "sql_export",
    status: "success",
    source_database: "personal-context-vnext",
    environment: "local",
    artifact_ref: "fixture.sql",
    sha256: "a".repeat(64),
    size_bytes: 4096,
    started_at: "2026-10-01T04:00:00.000Z",
    completed_at: "2026-10-01T04:00:10.000Z"
  });

  await env.DB.exec(successSql);

  let row = await env.DB.prepare(
    `SELECT status, sha256, size_bytes
     FROM backup_runs
     WHERE backup_id = 'backup:test:cli-success'`
  ).first();
  assert.equal(row.status, "success");
  assert.equal(row.sha256, "a".repeat(64));
  assert.equal(Number(row.size_bytes), 4096);

  let component = await getComponentStatus(env.DB, "backup");
  assert.equal(component.status, "ok");
  assert.equal(
    component.last_success_at,
    "2026-10-01T04:00:10.000Z"
  );

  const failureSql = buildBackupStatusSql({
    backup_id: "backup:test:cli-failed",
    kind: "sql_export",
    status: "failed",
    source_database: "personal-context-vnext",
    environment: "local",
    artifact_ref: "failed.sql",
    failure_code: "d1_export_failed",
    started_at: "2026-10-01T04:30:00.000Z",
    completed_at: "2026-10-01T04:30:05.000Z"
  });

  await env.DB.exec(failureSql);

  row = await env.DB.prepare(
    `SELECT status, failure_code
     FROM backup_runs
     WHERE backup_id = 'backup:test:cli-failed'`
  ).first();
  assert.equal(row.status, "failed");
  assert.equal(row.failure_code, "d1_export_failed");

  component = await getComponentStatus(env.DB, "backup");
  assert.equal(component.status, "failed");
  assert.equal(component.failure_code, "d1_export_failed");
  assert.equal(
    component.last_success_at,
    "2026-10-01T04:00:10.000Z"
  );

  const failure = await env.DB.prepare(
    `SELECT failure_code, resolved_at
     FROM system_failures
     WHERE failure_id = 'failure:backup:test:cli-failed'`
  ).first();
  assert.equal(failure.failure_code, "d1_export_failed");
  assert.equal(failure.resolved_at, null);
});
