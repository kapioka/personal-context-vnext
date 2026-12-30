import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";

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

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM daily_review_claims"),
    env.DB.prepare("DELETE FROM daily_review_operations"),
    env.DB.prepare("DELETE FROM daily_review_sources"),
    env.DB.prepare("DELETE FROM daily_review_commits"),
    env.DB.prepare("DELETE FROM review_runs"),
    env.DB.prepare("DELETE FROM system_failures"),
    env.DB.prepare("DELETE FROM insight_sources"),
    env.DB.prepare("DELETE FROM insights"),
    env.DB.prepare("DELETE FROM knowledge_revisions"),
    env.DB.prepare("DELETE FROM knowledge_sources"),
    env.DB.prepare("DELETE FROM relations"),
    env.DB.prepare("DELETE FROM tasks"),
    env.DB.prepare("DELETE FROM knowledge"),
    env.DB.prepare("DELETE FROM events"),
    env.DB.prepare(
      "UPDATE system_component_status SET status='not_configured', last_success_at=NULL, failure_code=NULL, detail_json='{}'"
    ),
    env.DB.prepare(
      "DELETE FROM system_meta WHERE key LIKE 'daily_review_%'"
    )
  ]);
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

async function createEvent(id) {
  const result = await api("/api/v1/events", {
    method: "POST",
    body: {
      event_id: id,
      source_type: "health_test",
      source_key: id,
      occurred_at: "2026-10-01T00:00:00.000Z",
      captured_at: "2026-10-01T00:00:00.000Z",
      summary: "Daily Review health fixture",
      payload: {},
      evidence_basis: "user_explicit",
      sensitivity: "normal",
      status: "pending"
    }
  });
  assert.equal(result.response.status, 201);
}

async function batch() {
  const result = await api("/api/v1/daily-review/batch?limit=10");
  assert.equal(result.response.status, 200);
  return result.payload.batch;
}

async function component() {
  const result = await api("/api/v1/system/components");
  assert.equal(result.response.status, 200);
  return result.payload.components.find(
    (item) => item.component === "daily_review"
  );
}

test("successful Daily Review marks component healthy", async () => {
  await createEvent("event:health:success");
  const current = await batch();

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:health:success",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: current.batch_id,
      source_event_ids: ["event:health:success"],
      operations: [],
      outcomes: [{
        event_id: "event:health:success",
        status: "processed"
      }]
    }
  });

  assert.equal(result.response.status, 200);
  assert.equal(result.payload.run.status, "success");

  const health = await component();
  assert.equal(health.status, "ok");
  assert.equal(health.failure_code, null);
  assert.ok(health.last_success_at);
  assert.equal(health.detail.run_id, "review:health:success");
});

test("deferred Daily Review is degraded and leaves backlog pending", async () => {
  await createEvent("event:health:deferred");
  const current = await batch();

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:health:deferred",
      mode: "deferred",
      model: "gpt-6.1-sol",
      failure_code: "model_unavailable",
      batch_id: current.batch_id,
      source_event_ids: ["event:health:deferred"],
      operations: [],
      outcomes: []
    }
  });

  assert.equal(result.response.status, 200);
  assert.equal(result.payload.run.status, "deferred");

  const health = await component();
  assert.equal(health.status, "degraded");
  assert.equal(health.failure_code, "model_unavailable");
  assert.equal(health.detail.run_id, "review:health:deferred");

  const event = await api("/api/v1/events/event%3Ahealth%3Adeferred");
  assert.equal(event.payload.event.status, "pending");
});

test("failed Daily Review becomes unhealthy and successful resume resolves its failure", async () => {
  await createEvent("event:health:resume");

  const createdTask = await api("/api/v1/tasks", {
    method: "POST",
    body: {
      task_id: "task:health:resume",
      title: "Health resume task",
      status: "open"
    }
  });
  assert.equal(createdTask.response.status, 201);

  const current = await batch();
  const body = {
    run_id: "review:health:resume",
    mode: "normal",
    model: "gpt-6.1-sol",
    batch_id: current.batch_id,
    source_event_ids: ["event:health:resume"],
    operations: [{
      operation_id: "op:health:resume",
      type: "task_transition",
      target_id: "task:health:resume",
      input: {
        expected_status: "blocked",
        status: "open"
      }
    }],
    outcomes: [{
      event_id: "event:health:resume",
      status: "processed"
    }]
  };

  const failed = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body
  });
  assert.equal(failed.response.status, 409);
  assert.equal(failed.payload.error.code, "task_state_conflict");

  let health = await component();
  assert.equal(health.status, "failed");
  assert.equal(health.failure_code, "task_state_conflict");

  let failures = await api(
    "/api/v1/system/failures?unresolved=true&limit=20"
  );
  assert.equal(failures.response.status, 200);
  assert.equal(
    failures.payload.failures.some(
      (item) =>
        item.component === "daily_review" &&
        item.failure_code === "task_state_conflict"
    ),
    true
  );

  const eventBeforeResume = await api(
    "/api/v1/events/event%3Ahealth%3Aresume"
  );
  assert.equal(eventBeforeResume.payload.event.status, "pending");

  const block = await api("/api/v1/tasks/task%3Ahealth%3Aresume/transition", {
    method: "POST",
    body: {
      expected_status: "open",
      status: "blocked"
    }
  });
  assert.equal(block.response.status, 200);

  const resumed = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body
  });
  assert.equal(resumed.response.status, 200);
  assert.equal(resumed.payload.run.status, "success");
  assert.equal(resumed.payload.resumed, true);

  health = await component();
  assert.equal(health.status, "ok");
  assert.equal(health.failure_code, null);
  assert.ok(health.last_success_at);

  failures = await api(
    "/api/v1/system/failures?unresolved=true&limit=20"
  );
  assert.equal(
    failures.payload.failures.some(
      (item) => item.component === "daily_review"
    ),
    false
  );

  const eventAfterResume = await api(
    "/api/v1/events/event%3Ahealth%3Aresume"
  );
  assert.equal(eventAfterResume.payload.event.status, "processed");
});
