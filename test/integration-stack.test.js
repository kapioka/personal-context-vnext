import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";

import { applyMigrationEntry } from "../src/migration/engine.js";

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

async function api(path, { method = "GET", body } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await worker.fetch(path, init);
  const payload = await response.json();
  return { response, payload };
}

test("integrated migration -> Daily Review -> Dashboard path preserves history and state", async () => {
  const createdAt = "2026-08-18T08:00:00.000Z";

  const migrated = await applyMigrationEntry(env.DB, {
    source_system: "integration_fixture",
    source_key: "task:historical",
    source_revision: "fixture-v1",
    checksum: "a".repeat(64),
    result: "imported",
    reason: "integration fixture",
    primary_target: {
      type: "task",
      id: "task:integration:historical"
    },
    operations: [{
      type: "task",
      input: {
        task_id: "task:integration:historical",
        title: "Historical migrated task",
        status: "open",
        sensitivity: "normal",
        created_at: createdAt
      }
    }]
  });

  assert.equal(migrated.ok, true);

  let detail = await api(
    "/api/v1/dashboard/tasks/task%3Aintegration%3Ahistorical"
  );
  assert.equal(detail.response.status, 200);
  assert.equal(detail.payload.detail.task.created_at, createdAt);
  assert.equal(detail.payload.detail.task.status, "open");

  const event = await api("/api/v1/events", {
    method: "POST",
    body: {
      event_id: "event:integration:review",
      source_type: "integration_fixture",
      source_key: "review:1",
      occurred_at: "2026-10-01T01:00:00.000Z",
      captured_at: "2026-10-01T01:00:00.000Z",
      summary: "Complete the historical task",
      payload: {},
      evidence_basis: "user_explicit",
      sensitivity: "normal",
      status: "pending"
    }
  });
  assert.equal(event.response.status, 201);

  const batch = await api("/api/v1/daily-review/batch?limit=10");
  assert.equal(batch.response.status, 200);
  assert.equal(batch.payload.batch.event_count, 1);

  const committed = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:integration:1",
      mode: "normal",
      model: "future-integration-runtime",
      batch_id: batch.payload.batch.batch_id,
      source_event_ids: ["event:integration:review"],
      operations: [{
        operation_id: "op:integration:task-done",
        type: "task_transition",
        target_id: "task:integration:historical",
        input: {
          expected_status: "open",
          status: "done"
        }
      }],
      outcomes: [{
        event_id: "event:integration:review",
        status: "processed"
      }]
    }
  });

  assert.equal(committed.response.status, 200);
  assert.equal(committed.payload.run.status, "success");

  detail = await api(
    "/api/v1/dashboard/tasks/task%3Aintegration%3Ahistorical"
  );
  assert.equal(detail.response.status, 200);
  assert.equal(detail.payload.detail.task.status, "done");
  assert.equal(detail.payload.detail.task.created_at, createdAt);

  const runs = await api("/api/v1/dashboard/runs?limit=10");
  assert.equal(runs.response.status, 200);
  assert.equal(runs.payload.runs[0].run_id, "review:integration:1");
  assert.equal(runs.payload.runs[0].status, "success");

  const overview = await api("/api/v1/dashboard/overview");
  assert.equal(overview.response.status, 200);
  assert.equal(overview.payload.overview.daily_review.status, "success");
});

test("all integrated purpose-level routes coexist behind one Worker", async () => {
  for (const path of [
    "/api/v1/dashboard/overview",
    "/api/v1/daily-review/batch",
    "/api/v1/system/components",
    "/api/v1/system/backups"
  ]) {
    const result = await api(path);
    assert.equal(result.response.status, 200, path);
    assert.equal(result.payload.ok, true, path);
  }
});
