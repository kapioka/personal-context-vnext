import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";

import workerModule from "../src/index.js";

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

test("health endpoint verifies D1", async () => {
  const response = await worker.fetch("/health");
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "personal-context-vnext");
  assert.equal(typeof body.schema_version, "string");
  assert.ok(body.schema_version.length > 0);
  assert.equal(body.database.ok, true);
  assert.equal(typeof body.request_id, "string");
});

test("version endpoint exposes runtime and schema versions", async () => {
  const response = await worker.fetch("/version");
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.environment, "development");
  assert.equal(body.version, "0.1.0");
  assert.equal(typeof body.schema_version, "string");
  assert.ok(body.schema_version.length > 0);
});

test("authenticated write probe writes, reads back, and cleans up", async () => {
  const response = await worker.fetch("/api/v1/system/write-probe", {
    method: "POST"
  });
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.write_verified, true);

  const env = await worker.getEnv();
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM system_write_probes").first();
  assert.equal(Number(row.count), 0);
});

test("unknown API route returns a structured 404", async () => {
  const response = await worker.fetch("/api/v1/unknown");
  assert.equal(response.status, 404);

  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "route_not_found");
  assert.equal(typeof body.request_id, "string");
});

test("static asset shell is served after authentication", async () => {
  const response = await worker.fetch("/");
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /class="brand" href="#overview">Personal Context/);
});


test("readiness endpoint distinguishes liveness from operational readiness", async () => {
  let response = await worker.fetch("/ready");
  assert.equal(response.status, 503);
  let body = await response.json();
  assert.equal(body.ready, false);
  assert.equal(body.database.ok, true);
  assert.equal(
    body.reasons.some((reason) => reason.startsWith("component:mcp:")),
    true
  );

  const timestamp = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE system_component_status
       SET status='ok', last_success_at=?1, failure_code=NULL,
           detail_json='{}', updated_at=?1
       WHERE component IN ('mcp','backup','daily_review')`
    ).bind(timestamp),
    env.DB.prepare(
      `INSERT INTO review_runs (
        run_id, scheduled_for, started_at, completed_at, status, model,
        events_seen, knowledge_created, knowledge_updated, tasks_updated,
        relations_created, insights_created, needs_review_count,
        failure_code, created_at, updated_at
      ) VALUES (
        'review:worker:ready',
        ?1, ?1, ?1, 'success', 'gpt-5.6-sol',
        0, 0, 0, 0, 0, 0, 0,
        NULL, ?1, ?1
      )`
    ).bind(timestamp)
  ]);

  response = await worker.fetch("/ready");
  assert.equal(response.status, 200);
  body = await response.json();
  assert.equal(body.ready, true);
  assert.deepEqual(body.reasons, []);
  assert.equal(body.daily_review.status, "success");
});

test("readiness rejects stale Daily Review success", async () => {
  const stale = new Date(
    Date.now() - (48 * 60 * 60 * 1000)
  ).toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE system_component_status
       SET status='ok', last_success_at=?1, failure_code=NULL,
           detail_json='{}', updated_at=?1
       WHERE component IN ('mcp','backup','daily_review')`
    ).bind(stale),
    env.DB.prepare("DELETE FROM review_runs"),
    env.DB.prepare(
      `INSERT INTO review_runs (
        run_id, scheduled_for, started_at, completed_at, status, model,
        events_seen, knowledge_created, knowledge_updated, tasks_updated,
        relations_created, insights_created, needs_review_count,
        failure_code, created_at, updated_at
      ) VALUES (
        'review:worker:stale',
        ?1, ?1, ?1, 'success', 'gpt-5.6-sol',
        0, 0, 0, 0, 0, 0, 0,
        NULL, ?1, ?1
      )`
    ).bind(stale)
  ]);

  const response = await worker.fetch("/ready");
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.ready, false);
  assert.equal(body.daily_review.status, "success");
  assert.equal(body.daily_review.fresh, false);
  assert.equal(body.daily_review.max_age_hours, 36);
  assert.equal(
    body.reasons.includes("daily_review_stale"),
    true
  );
});

test("static assets fail closed without Access identity", async () => {
  const response = await workerModule.fetch(
    new Request("https://personal-context.test/"),
    env,
    {}
  );

  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "access_required");
});
