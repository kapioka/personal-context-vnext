import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";
import { updateKnowledge } from "../src/domain/knowledge.js";
import { transitionTask } from "../src/domain/tasks.js";
import { applySourceOutcomes } from "../src/daily-review/service.js";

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
    env.DB.prepare("DELETE FROM insight_sources"),
    env.DB.prepare("DELETE FROM insights"),
    env.DB.prepare("DELETE FROM knowledge_revisions"),
    env.DB.prepare("DELETE FROM knowledge_sources"),
    env.DB.prepare("DELETE FROM relations"),
    env.DB.prepare("DELETE FROM tasks"),
    env.DB.prepare("DELETE FROM knowledge"),
    env.DB.prepare("DELETE FROM events")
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

async function createEvent({
  id,
  key = id,
  captured = "2026-10-01T00:00:00.000Z",
  evidence = "user_explicit",
  status = "pending",
  summary = id
}) {
  const result = await api("/api/v1/events", {
    method: "POST",
    body: {
      event_id: id,
      source_type: "daily_review_test",
      source_key: key,
      occurred_at: captured,
      captured_at: captured,
      summary,
      payload: { fixture: true },
      evidence_basis: evidence,
      sensitivity: "normal",
      status
    }
  });
  assert.equal(result.response.status, 201);
  return result.payload.event;
}

async function getBatch(limit = 30) {
  const result = await api(`/api/v1/daily-review/batch?limit=${limit}`);
  assert.equal(result.response.status, 200);
  return result.payload.batch;
}

test("batch reads pending Events only in stable oldest-first order", async () => {
  await createEvent({
    id: "event:review:newer",
    captured: "2026-10-01T02:00:00.000Z"
  });
  await createEvent({
    id: "event:review:oldest",
    captured: "2026-10-01T01:00:00.000Z"
  });
  await createEvent({
    id: "event:review:processed",
    captured: "2026-10-01T00:00:00.000Z",
    status: "processed"
  });

  const batch = await getBatch(1);
  assert.equal(batch.event_count, 1);
  assert.equal(batch.pending_total, 2);
  assert.equal(batch.has_more, true);
  assert.equal(batch.events[0].event_id, "event:review:oldest");
  assert.match(batch.batch_id, /^review-batch:[a-f0-9]{64}$/);
  assert.equal("content_hash" in batch.events[0], false);

  const repeat = await getBatch(1);
  assert.equal(repeat.batch_id, batch.batch_id);
});

test("related context is bounded and returns direct provenance plus current context", async () => {
  await createEvent({ id: "event:review:context" });

  const knowledge = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:review:context",
      kind: "fact",
      title: "Context fact",
      statement: "Directly sourced context.",
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:review:context"]
    }
  });
  assert.equal(knowledge.response.status, 201);

  const task = await api("/api/v1/tasks", {
    method: "POST",
    body: {
      task_id: "task:review:context",
      title: "Context task",
      status: "open",
      origin_event_id: "event:review:context"
    }
  });
  assert.equal(task.response.status, 201);

  const result = await api("/api/v1/daily-review/context", {
    method: "POST",
    body: {
      event_ids: ["event:review:context"],
      limit: 5
    }
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.payload.context.source_events.length, 1);
  assert.equal(
    result.payload.context.directly_related.knowledge[0].knowledge_id,
    "knowledge:review:context"
  );
  assert.equal(
    result.payload.context.directly_related.tasks[0].task_id,
    "task:review:context"
  );
  assert.equal(result.payload.context.bounds.per_section_limit, 5);
});

test("normal review commit applies semantic operations then source outcomes and is replay-safe", async () => {
  await createEvent({
    id: "event:review:one",
    captured: "2026-10-01T01:00:00.000Z"
  });
  await createEvent({
    id: "event:review:two",
    captured: "2026-10-01T02:00:00.000Z"
  });

  const batch = await getBatch();
  const body = {
    run_id: "review:2026-10-01:success",
    mode: "normal",
    model: "gpt-6.1-sol",
    scheduled_for: "2026-10-01T09:00:00+09:00",
    batch_id: batch.batch_id,
    source_event_ids: batch.events.map((event) => event.event_id),
    operations: [
      {
        operation_id: "op:knowledge:create",
        type: "knowledge_create",
        input: {
          knowledge_id: "knowledge:review:preference",
          kind: "preference",
          title: "Review preference",
          statement: "The user explicitly prefers the reviewed option.",
          status: "active",
          confidence: "confirmed",
          source_event_ids: ["event:review:one"]
        }
      },
      {
        operation_id: "op:knowledge:source",
        type: "knowledge_add_source",
        target_id: "knowledge:review:preference",
        input: {
          event_id: "event:review:two",
          relation: "context"
        }
      },
      {
        operation_id: "op:task:create",
        type: "task_create",
        input: {
          task_id: "task:review:one",
          title: "Review task",
          status: "open",
          project_key: "personal-context",
          origin_event_id: "event:review:two"
        }
      },
      {
        operation_id: "op:insight:create",
        type: "insight_create",
        input: {
          insight_id: "insight:review:one",
          type: "connection",
          title: "Review connection",
          statement: "A candidate connection.",
          source_event_ids: [
            "event:review:one",
            "event:review:two"
          ]
        }
      },
      {
        operation_id: "op:relation:create",
        type: "relation_create",
        input: {
          relation_id: "relation:review:one",
          source_type: "knowledge",
          source_id: "knowledge:review:preference",
          relation_type: "supports_task",
          target_type: "task",
          target_id: "task:review:one",
          basis: "explicit",
          confidence: "high",
          status: "confirmed",
          evidence_event_id: "event:review:one"
        }
      }
    ],
    outcomes: [
      {
        event_id: "event:review:one",
        status: "processed"
      },
      {
        event_id: "event:review:two",
        status: "needs_review"
      }
    ]
  };

  const committed = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body
  });
  assert.equal(committed.response.status, 200);
  assert.equal(committed.payload.duplicate, false);
  assert.equal(committed.payload.run.status, "success");
  assert.equal(committed.payload.run.events_seen, 2);
  assert.equal(committed.payload.run.knowledge_created, 1);
  assert.equal(committed.payload.run.knowledge_updated, 1);
  assert.equal(committed.payload.run.tasks_updated, 1);
  assert.equal(committed.payload.run.relations_created, 1);
  assert.equal(committed.payload.run.insights_created, 1);
  assert.equal(committed.payload.run.needs_review_count, 1);
  assert.equal(
    committed.payload.run.operations.every((operation) => operation.status === "completed"),
    true
  );

  const sourceOne = await api("/api/v1/events/event%3Areview%3Aone");
  const sourceTwo = await api("/api/v1/events/event%3Areview%3Atwo");
  assert.equal(sourceOne.payload.event.status, "processed");
  assert.equal(sourceTwo.payload.event.status, "needs_review");

  const storedKnowledge = await api(
    "/api/v1/knowledge/knowledge%3Areview%3Apreference"
  );
  assert.equal(storedKnowledge.payload.knowledge.sources.length, 2);

  const replay = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body
  });
  assert.equal(replay.response.status, 200);
  assert.equal(replay.payload.duplicate, true);
  assert.equal(replay.payload.run.status, "success");

  const revisions = await api(
    "/api/v1/knowledge/knowledge%3Areview%3Apreference/revisions"
  );
  assert.equal(revisions.payload.revisions.length, 1);
});

test("partial failure keeps source pending and same bundle resumes without duplicate semantic writes", async () => {
  await createEvent({ id: "event:review:resume" });

  const task = await api("/api/v1/tasks", {
    method: "POST",
    body: {
      task_id: "task:review:resume",
      title: "Resume task",
      status: "open"
    }
  });
  assert.equal(task.response.status, 201);

  const batch = await getBatch();
  const body = {
    run_id: "review:2026-10-01:resume",
    mode: "normal",
    model: "gpt-6.1-sol",
    batch_id: batch.batch_id,
    source_event_ids: ["event:review:resume"],
    operations: [
      {
        operation_id: "op:resume:knowledge",
        type: "knowledge_create",
        input: {
          knowledge_id: "knowledge:review:resume",
          kind: "fact",
          title: "Resume fact",
          statement: "Created before a later operation fails.",
          status: "active",
          confidence: "confirmed",
          source_event_ids: ["event:review:resume"]
        }
      },
      {
        operation_id: "op:resume:task",
        type: "task_transition",
        target_id: "task:review:resume",
        input: {
          expected_status: "blocked",
          status: "open"
        }
      }
    ],
    outcomes: [
      {
        event_id: "event:review:resume",
        status: "processed"
      }
    ]
  };

  const failed = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body
  });
  assert.equal(failed.response.status, 409);
  assert.equal(failed.payload.error.code, "task_state_conflict");

  const runAfterFailure = await api(
    "/api/v1/daily-review/runs/review%3A2026-10-01%3Aresume"
  );
  assert.equal(runAfterFailure.payload.run.status, "partial");
  assert.equal(runAfterFailure.payload.run.operations[0].status, "completed");
  assert.equal(runAfterFailure.payload.run.operations[1].status, "failed");

  const pending = await api("/api/v1/events/event%3Areview%3Aresume");
  assert.equal(pending.payload.event.status, "pending");

  const blockTask = await api(
    "/api/v1/tasks/task%3Areview%3Aresume/transition",
    {
      method: "POST",
      body: {
        expected_status: "open",
        status: "blocked"
      }
    }
  );
  assert.equal(blockTask.response.status, 200);

  const resumed = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body
  });
  assert.equal(resumed.response.status, 200);
  assert.equal(resumed.payload.resumed, true);
  assert.equal(resumed.payload.run.status, "success");

  const processed = await api("/api/v1/events/event%3Areview%3Aresume");
  assert.equal(processed.payload.event.status, "processed");

  const revisions = await api(
    "/api/v1/knowledge/knowledge%3Areview%3Aresume/revisions"
  );
  assert.equal(revisions.payload.revisions.length, 1);
});

test("assistant inference cannot activate user-owned Knowledge and backlog is preserved", async () => {
  await createEvent({
    id: "event:review:inference",
    evidence: "assistant_inference"
  });

  const batch = await getBatch();
  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:2026-10-01:inference",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:inference"],
      operations: [
        {
          operation_id: "op:inference:decision",
          type: "knowledge_create",
          input: {
            knowledge_id: "knowledge:review:unsafe-decision",
            kind: "decision",
            title: "Unsafe decision",
            statement: "Assistant inference must not become user decision.",
            status: "active",
            confidence: "tentative",
            source_event_ids: ["event:review:inference"]
          }
        }
      ],
      outcomes: [
        {
          event_id: "event:review:inference",
          status: "processed"
        }
      ]
    }
  });

  assert.equal(result.response.status, 422);
  assert.equal(result.payload.error.code, "insufficient_evidence");

  const event = await api("/api/v1/events/event%3Areview%3Ainference");
  assert.equal(event.payload.event.status, "pending");

  const run = await api(
    "/api/v1/daily-review/runs/review%3A2026-10-01%3Ainference"
  );
  assert.equal(run.payload.run.status, "failed");
});

test("Daily Review cannot rewrite active user-owned Knowledge from new assistant inference", async () => {
  await createEvent({
    id: "event:review:update-base",
    evidence: "user_explicit",
    status: "processed"
  });

  const created = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:review:update-evidence",
      kind: "preference",
      title: "Evidence-bound preference",
      statement: "The user prefers option A.",
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:review:update-base"]
    }
  });
  assert.equal(created.response.status, 201);

  await createEvent({
    id: "event:review:update-inference",
    evidence: "assistant_inference"
  });
  const batch = await getBatch();

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:test:update-inference",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:update-inference"],
      operations: [{
        operation_id: "op:update:inference",
        type: "knowledge_update",
        target_id: "knowledge:review:update-evidence",
        input: {
          expected_version: 1,
          statement: "The user prefers option B.",
          evidence_event_id: "event:review:update-inference"
        }
      }],
      outcomes: [{
        event_id: "event:review:update-inference",
        status: "processed"
      }]
    }
  });

  assert.equal(result.response.status, 422);
  assert.equal(
    result.payload.error.code,
    "insufficient_update_evidence"
  );

  const knowledge = await api(
    "/api/v1/knowledge/knowledge%3Areview%3Aupdate-evidence"
  );
  assert.equal(knowledge.payload.knowledge.version, 1);
  assert.equal(
    knowledge.payload.knowledge.statement,
    "The user prefers option A."
  );
  assert.equal(knowledge.payload.knowledge.sources.length, 1);

  const event = await api(
    "/api/v1/events/event%3Areview%3Aupdate-inference"
  );
  assert.equal(event.payload.event.status, "pending");
});

test("Daily Review active Knowledge update atomically adds fresh explicit provenance", async () => {
  await createEvent({
    id: "event:review:update-explicit-base",
    evidence: "user_explicit",
    status: "processed"
  });

  const created = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:review:update-explicit",
      kind: "preference",
      title: "Explicitly updated preference",
      statement: "The user prefers option A.",
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:review:update-explicit-base"]
    }
  });
  assert.equal(created.response.status, 201);

  await createEvent({
    id: "event:review:update-explicit-new",
    evidence: "user_explicit"
  });
  const batch = await getBatch();

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:test:update-explicit",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:update-explicit-new"],
      operations: [{
        operation_id: "op:update:explicit",
        type: "knowledge_update",
        target_id: "knowledge:review:update-explicit",
        input: {
          expected_version: 1,
          statement: "The user now prefers option B.",
          evidence_event_id: "event:review:update-explicit-new"
        }
      }],
      outcomes: [{
        event_id: "event:review:update-explicit-new",
        status: "processed"
      }]
    }
  });

  assert.equal(result.response.status, 200);
  assert.equal(result.payload.run.status, "success");

  const knowledge = await api(
    "/api/v1/knowledge/knowledge%3Areview%3Aupdate-explicit"
  );
  assert.equal(knowledge.payload.knowledge.version, 2);
  assert.equal(
    knowledge.payload.knowledge.statement,
    "The user now prefers option B."
  );
  assert.deepEqual(
    knowledge.payload.knowledge.sources.map((item) => item.event_id).sort(),
    [
      "event:review:update-explicit-base",
      "event:review:update-explicit-new"
    ]
  );

  const revisions = await api(
    "/api/v1/knowledge/knowledge%3Areview%3Aupdate-explicit/revisions"
  );
  assert.equal(revisions.payload.revisions.length, 2);
  assert.deepEqual(
    revisions.payload.revisions[1].after.source_event_ids,
    [
      "event:review:update-explicit-base",
      "event:review:update-explicit-new"
    ]
  );
});

test("Daily Review generated Task Relation and Insight require current-batch provenance", async () => {
  const cases = [
    {
      name: "task",
      operation: {
        operation_id: "op:missing-evidence:task",
        type: "task_create",
        input: {
          task_id: "task:review:missing-evidence",
          title: "Missing provenance task",
          status: "open"
        }
      }
    },
    {
      name: "relation",
      operation: {
        operation_id: "op:missing-evidence:relation",
        type: "relation_create",
        input: {
          relation_id: "relation:review:missing-evidence",
          source_type: "knowledge",
          source_id: "knowledge:placeholder",
          relation_type: "related_to",
          target_type: "task",
          target_id: "task:placeholder",
          basis: "inferred",
          status: "candidate"
        }
      }
    },
    {
      name: "insight",
      operation: {
        operation_id: "op:missing-evidence:insight",
        type: "insight_create",
        input: {
          insight_id: "insight:review:missing-evidence",
          type: "connection",
          title: "Missing provenance insight",
          statement: "Must not be stored without current evidence."
        }
      }
    }
  ];

  for (const item of cases) {
    await env.DB.prepare("DELETE FROM events").run();

    const eventId = `event:review:missing-evidence:${item.name}`;
    await createEvent({ id: eventId });
    const batch = await getBatch();

    const result = await api("/api/v1/daily-review/commit", {
      method: "POST",
      body: {
        run_id: `review:test:missing-evidence:${item.name}`,
        mode: "normal",
        model: "gpt-6.1-sol",
        batch_id: batch.batch_id,
        source_event_ids: [eventId],
        operations: [item.operation],
        outcomes: [{
          event_id: eventId,
          status: "processed"
        }]
      }
    });

    assert.equal(result.response.status, 422, item.name);
    assert.equal(
      result.payload.error.code,
      "review_evidence_required",
      item.name
    );

    const run = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM review_runs WHERE run_id = ?1"
    ).bind(`review:test:missing-evidence:${item.name}`).first();
    assert.equal(Number(run.count), 0, item.name);
  }
});

test("review operations cannot borrow evidence from outside the current batch", async () => {
  await createEvent({ id: "event:review:inside" });
  await createEvent({
    id: "event:review:outside",
    captured: "2026-10-01T03:00:00.000Z"
  });

  const batch = await getBatch(1);
  assert.equal(batch.events[0].event_id, "event:review:inside");

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:2026-10-01:outside-evidence",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:inside"],
      operations: [
        {
          operation_id: "op:outside:knowledge",
          type: "knowledge_create",
          input: {
            knowledge_id: "knowledge:review:outside",
            kind: "fact",
            title: "Outside evidence",
            statement: "Should be rejected.",
            status: "active",
            source_event_ids: ["event:review:outside"]
          }
        }
      ],
      outcomes: [
        {
          event_id: "event:review:inside",
          status: "processed"
        }
      ]
    }
  });

  assert.equal(result.response.status, 422);
  assert.equal(result.payload.error.code, "review_evidence_outside_batch");

  const runs = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM review_runs"
  ).first();
  assert.equal(Number(runs.count), 0);
});

test("deferred runtime-unavailable run records provenance without consuming pending Events", async () => {
  await createEvent({ id: "event:review:deferred" });
  const batch = await getBatch();

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:2026-10-01:deferred",
      mode: "deferred",
      model: "future-provider:runtime-unavailable",
      failure_code: "reasoning_runtime_unavailable",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:deferred"],
      operations: [],
      outcomes: []
    }
  });

  assert.equal(result.response.status, 200);
  assert.equal(result.payload.run.status, "deferred");
  assert.equal(result.payload.run.failure_code, "reasoning_runtime_unavailable");
  assert.equal(result.payload.run.model, "future-provider:runtime-unavailable");

  const event = await api("/api/v1/events/event%3Areview%3Adeferred");
  assert.equal(event.payload.event.status, "pending");

  const replay = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:2026-10-01:deferred",
      mode: "deferred",
      model: "future-provider:runtime-unavailable",
      failure_code: "reasoning_runtime_unavailable",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:deferred"],
      operations: [],
      outcomes: []
    }
  });
  assert.equal(replay.payload.duplicate, true);
});

for (const declaredModel of ["gpt-5.6-sol", "gpt-6.1-sol", "gpt-future-model", "other-provider/reasoner-next"]) {
test(`model provenance ${declaredModel} permits a valid semantic commit and remains replay-safe`, async () => {
  await createEvent({ id: "event:review:provenance" });
  const batch = await getBatch();
  const bundle = {
      run_id: "review:2026-10-03:provenance",
      mode: "normal",
      model: ` ${declaredModel} `,
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:provenance"],
      operations: [{
        operation_id: "op:provenance:knowledge",
        type: "knowledge_create",
        input: {
          knowledge_id: "knowledge:review:provenance",
          kind: "fact",
          title: "Audited semantic review",
          statement: "A valid batch can be reviewed by a new reasoning client.",
          status: "active",
          source_event_ids: ["event:review:provenance"]
        }
      }],
      outcomes: [
        {
          event_id: "event:review:provenance",
          status: "processed"
        }
      ]
  };
  const result = await api("/api/v1/daily-review/commit", {
    method: "POST", body: bundle
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.payload.run.status, "success");
  assert.equal(result.payload.run.model, declaredModel);
  const audit = await env.DB.prepare(
    `SELECT r.model AS run_model, c.model AS commit_model
     FROM review_runs r JOIN daily_review_commits c USING (run_id)
     WHERE r.run_id = ?1`
  ).bind(bundle.run_id).first();
  assert.deepEqual(audit, { run_model: declaredModel, commit_model: declaredModel });
  const knowledge = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM knowledge WHERE knowledge_id = 'knowledge:review:provenance'"
  ).first();
  assert.equal(Number(knowledge.count), 1);
  const event = await api("/api/v1/events/event%3Areview%3Aprovenance");
  assert.equal(event.payload.event.status, "processed");
  const replay = await api("/api/v1/daily-review/commit", { method: "POST", body: bundle });
  assert.equal(replay.response.status, 200);
  assert.equal(replay.payload.duplicate, true);
  const changed = await api("/api/v1/daily-review/commit", {
    method: "POST", body: { ...bundle, model: "another-runtime" }
  });
  assert.equal(changed.response.status, 409);
  assert.equal(changed.payload.error.code, "review_run_identity_conflict");
});
}

for (const mode of ["normal", "deferred"]) {
test(`${mode} requires bounded nonblank string model provenance before ledger writes`, async () => {
  await createEvent({ id: "event:review:invalid-model" });
  const batch = await getBatch();
  for (const model of [undefined, null, "", "   ", "x".repeat(201), 123, ["runtime"]]) {
    const result = await api("/api/v1/daily-review/commit", {
      method: "POST",
      body: {
        run_id: "review:invalid-model", mode, model,
        failure_code: mode === "deferred" ? "context_unavailable" : undefined,
        batch_id: batch.batch_id, source_event_ids: ["event:review:invalid-model"],
        operations: [], outcomes: mode === "normal" ? [{ event_id: "event:review:invalid-model", status: "processed" }] : []
      }
    });
    assert.equal(result.response.status, 400);
    assert.equal(result.payload.error.code, "validation_error");
  }
  for (const table of ["review_runs", "daily_review_commits"]) {
    const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first();
    assert.equal(Number(count.count), 0);
  }
  const event = await api("/api/v1/events/event%3Areview%3Ainvalid-model");
  assert.equal(event.payload.event.status, "pending");
});
}

test("future model metadata does not bypass batch, outcome, operation or body bounds", async () => {
  await createEvent({ id: "event:review:bounds" });
  const batch = await getBatch();
  const bundle = {
    run_id: "review:bounds", mode: "normal", model: "unrecognized/runtime",
    batch_id: batch.batch_id, source_event_ids: ["event:review:bounds"],
    operations: [], outcomes: [{ event_id: "event:review:bounds", status: "processed" }]
  };
  for (const [change, status, code] of [
    [{ batch_id: `review-batch:${"0".repeat(64)}` }, 409, "review_batch_conflict"],
    [{ source_event_ids: Array.from({ length: 51 }, (_, i) => `event:bounds:${i}`) }, 400, "validation_error"],
    [{ operations: Array.from({ length: 51 }, () => ({ operation_id: "op:bounds", type: "knowledge_create", input: {} })) }, 400, "validation_error"],
    [{ outcomes: [] }, 400, "validation_error"],
    [{ outcomes: [...bundle.outcomes, ...bundle.outcomes] }, 400, "validation_error"],
    [{ model: "x".repeat(256 * 1024) }, 413, "payload_too_large"]
  ]) {
    const result = await api("/api/v1/daily-review/commit", { method: "POST", body: { ...bundle, ...change } });
    assert.equal(result.response.status, status);
    assert.equal(result.payload.error.code, code);
  }
  const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM review_runs").first();
  assert.equal(Number(count.count), 0);
  const event = await api("/api/v1/events/event%3Areview%3Abounds");
  assert.equal(event.payload.event.status, "pending");
});

test("noop run can be recorded only for an empty pending batch", async () => {
  const batch = await getBatch();
  assert.equal(batch.event_count, 0);

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:2026-10-01:noop",
      mode: "noop",
      batch_id: batch.batch_id,
      source_event_ids: [],
      operations: [],
      outcomes: []
    }
  });

  assert.equal(result.response.status, 200);
  assert.equal(result.payload.run.status, "noop");
  assert.equal(result.payload.run.events_seen, 0);
});

test("noop is rejected when pending work appears after an empty batch read", async () => {
  const emptyBatch = await getBatch();
  assert.equal(emptyBatch.event_count, 0);

  await createEvent({ id: "event:review:noop-race" });

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:2026-10-01:noop-race",
      mode: "noop",
      batch_id: emptyBatch.batch_id,
      source_event_ids: [],
      operations: [],
      outcomes: []
    }
  });

  assert.equal(result.response.status, 409);
  assert.equal(
    result.payload.error.code,
    "review_noop_backlog_conflict"
  );

  const runCount = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM review_runs WHERE run_id = ?1"
  ).bind("review:2026-10-01:noop-race").first();
  assert.equal(Number(runCount.count), 0);

  const event = await api(
    "/api/v1/events/event%3Areview%3Anoop-race"
  );
  assert.equal(event.payload.event.status, "pending");
});

test("review bundle identity is immutable for the same run_id", async () => {
  await createEvent({ id: "event:review:identity" });
  const batch = await getBatch();

  const firstBody = {
    run_id: "review:2026-10-01:identity",
    mode: "normal",
    model: "gpt-6.1-sol",
    batch_id: batch.batch_id,
    source_event_ids: ["event:review:identity"],
    operations: [],
    outcomes: [{
      event_id: "event:review:identity",
      status: "processed"
    }]
  };

  const first = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: firstBody
  });
  assert.equal(first.response.status, 200);

  const changed = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      ...firstBody,
      outcomes: [{
        event_id: "event:review:identity",
        status: "archived"
      }]
    }
  });

  assert.equal(changed.response.status, 409);
  assert.equal(changed.payload.error.code, "review_run_identity_conflict");
});


test("deterministic mutation IDs make Knowledge update and Task transition replay-safe", async () => {
  await createEvent({ id: "event:review:mutation-replay" });

  const knowledge = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:review:mutation-replay",
      kind: "fact",
      title: "Replay-safe fact",
      statement: "Version one.",
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:review:mutation-replay"]
    }
  });
  assert.equal(knowledge.response.status, 201);

  const firstKnowledgeUpdate = await updateKnowledge(
    env.DB,
    "knowledge:review:mutation-replay",
    {
      expected_version: 1,
      statement: "Version two.",
      reason: "replay test"
    },
    "daily-review-test",
    { mutationId: "reviewop:mutation-replay-knowledge" }
  );
  assert.equal(firstKnowledgeUpdate.version, 2);

  const replayKnowledgeUpdate = await updateKnowledge(
    env.DB,
    "knowledge:review:mutation-replay",
    {
      expected_version: 1,
      statement: "Version two.",
      reason: "replay test"
    },
    "daily-review-test",
    { mutationId: "reviewop:mutation-replay-knowledge" }
  );
  assert.equal(replayKnowledgeUpdate.version, 2);

  const revisions = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM knowledge_revisions WHERE knowledge_id = ?1"
  ).bind("knowledge:review:mutation-replay").first();
  assert.equal(Number(revisions.count), 2);

  const task = await api("/api/v1/tasks", {
    method: "POST",
    body: {
      task_id: "task:review:mutation-replay",
      title: "Replay-safe task",
      status: "open"
    }
  });
  assert.equal(task.response.status, 201);

  const firstTaskTransition = await transitionTask(
    env.DB,
    "task:review:mutation-replay",
    {
      expected_status: "open",
      status: "done"
    },
    { mutationId: "reviewop:mutation-replay-task" }
  );
  assert.equal(firstTaskTransition.status, "done");
  assert.equal(firstTaskTransition.version, 2);

  const replayTaskTransition = await transitionTask(
    env.DB,
    "task:review:mutation-replay",
    {
      expected_status: "open",
      status: "done"
    },
    { mutationId: "reviewop:mutation-replay-task" }
  );
  assert.equal(replayTaskTransition.status, "done");
  assert.equal(replayTaskTransition.version, 2);
});


test("source outcome conflict does not partially consume a review batch", async () => {
  await createEvent({ id: "event:review:atomic-one" });
  await createEvent({ id: "event:review:atomic-two" });

  const runId = "review:test:atomic-outcomes";
  const createdAt = "2026-10-01T05:00:00.000Z";

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO review_runs (
        run_id, started_at, status, events_seen,
        knowledge_created, knowledge_updated, tasks_updated,
        relations_created, insights_created, needs_review_count,
        created_at, updated_at
      ) VALUES (?1, ?2, 'running', 2, 0, 0, 0, 0, 0, 0, ?2, ?2)`
    ).bind(runId, createdAt),
    env.DB.prepare(
      `INSERT INTO daily_review_commits (
        run_id, batch_id, bundle_hash, mode, model,
        source_event_ids_json, source_count, operation_count,
        status, created_at, updated_at
      ) VALUES (?1, 'review-batch:test-atomic', 'hash-atomic',
                'normal', 'gpt-6.1-sol', ?2, 2, 0,
                'running', ?3, ?3)`
    ).bind(
      runId,
      JSON.stringify([
        "event:review:atomic-one",
        "event:review:atomic-two"
      ]),
      createdAt
    ),
    env.DB.prepare(
      `INSERT INTO daily_review_sources (
        run_id, event_id, position, target_status, applied_at
      ) VALUES (?1, 'event:review:atomic-one', 0, 'processed', NULL)`
    ).bind(runId),
    env.DB.prepare(
      `INSERT INTO daily_review_sources (
        run_id, event_id, position, target_status, applied_at
      ) VALUES (?1, 'event:review:atomic-two', 1, 'processed', NULL)`
    ).bind(runId),
    env.DB.prepare(
      `INSERT INTO daily_review_claims (event_id, run_id, claimed_at)
       VALUES ('event:review:atomic-one', ?1, ?2)`
    ).bind(runId, createdAt),
    env.DB.prepare(
      `INSERT INTO daily_review_claims (event_id, run_id, claimed_at)
       VALUES ('event:review:atomic-two', ?1, ?2)`
    ).bind(runId, createdAt)
  ]);

  const moved = await api(
    "/api/v1/events/event%3Areview%3Aatomic-two/transition",
    {
      method: "POST",
      body: {
        expected_status: "pending",
        status: "needs_review"
      }
    }
  );
  assert.equal(moved.response.status, 200);

  await assert.rejects(
    () => applySourceOutcomes(env.DB, {
      run_id: runId,
      outcomes: [
        {
          event_id: "event:review:atomic-one",
          status: "processed"
        },
        {
          event_id: "event:review:atomic-two",
          status: "processed"
        }
      ]
    }),
    (error) => error?.code === "review_source_state_conflict"
  );

  const first = await api(
    "/api/v1/events/event%3Areview%3Aatomic-one"
  );
  const second = await api(
    "/api/v1/events/event%3Areview%3Aatomic-two"
  );
  assert.equal(first.payload.event.status, "pending");
  assert.equal(second.payload.event.status, "needs_review");

  const applied = await env.DB.prepare(
    `SELECT COUNT(*) AS count
     FROM daily_review_sources
     WHERE run_id = ?1 AND applied_at IS NOT NULL`
  ).bind(runId).first();
  assert.equal(Number(applied.count), 0);
});

test("another Daily Review run cannot claim an in-flight source Event", async () => {
  await createEvent({ id: "event:review:claimed" });
  const batch = await getBatch();

  const ownerRun = "review:test:claim-owner";
  const createdAt = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO review_runs (
        run_id, started_at, status, events_seen,
        knowledge_created, knowledge_updated, tasks_updated,
        relations_created, insights_created, needs_review_count,
        created_at, updated_at
      ) VALUES (?1, ?2, 'running', 1, 0, 0, 0, 0, 0, 0, ?2, ?2)`
    ).bind(ownerRun, createdAt),
    env.DB.prepare(
      `INSERT INTO daily_review_commits (
        run_id, batch_id, bundle_hash, mode, model,
        source_event_ids_json, source_count, operation_count,
        status, created_at, updated_at
      ) VALUES (?1, ?2, 'hash-owner', 'normal', 'gpt-6.1-sol',
                ?3, 1, 0, 'running', ?4, ?4)`
    ).bind(
      ownerRun,
      batch.batch_id,
      JSON.stringify(["event:review:claimed"]),
      createdAt
    ),
    env.DB.prepare(
      `INSERT INTO daily_review_claims (event_id, run_id, claimed_at)
       VALUES ('event:review:claimed', ?1, ?2)`
    ).bind(ownerRun, createdAt)
  ]);

  const competing = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:test:claim-competitor",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:claimed"],
      operations: [],
      outcomes: [{
        event_id: "event:review:claimed",
        status: "processed"
      }]
    }
  });

  assert.equal(competing.response.status, 409);
  assert.equal(
    competing.payload.error.code,
    "review_source_claim_conflict"
  );

  const competingRun = await env.DB.prepare(
    `SELECT COUNT(*) AS count
     FROM review_runs
     WHERE run_id = 'review:test:claim-competitor'`
  ).first();
  assert.equal(Number(competingRun.count), 0);

  const event = await api("/api/v1/events/event%3Areview%3Aclaimed");
  assert.equal(event.payload.event.status, "pending");
});

test("expired claim with no semantic side effects is recovered by a new review run", async () => {
  await createEvent({ id: "event:review:stale-safe" });
  const batch = await getBatch();

  const ownerRun = "review:test:stale-safe-owner";
  const staleAt = "2000-01-01T00:00:00.000Z";

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO review_runs (
        run_id, started_at, status, events_seen,
        knowledge_created, knowledge_updated, tasks_updated,
        relations_created, insights_created, needs_review_count,
        created_at, updated_at
      ) VALUES (?1, ?2, 'running', 1, 0, 0, 0, 0, 0, 0, ?2, ?2)`
    ).bind(ownerRun, staleAt),
    env.DB.prepare(
      `INSERT INTO daily_review_commits (
        run_id, batch_id, bundle_hash, mode, model,
        source_event_ids_json, source_count, operation_count,
        status, created_at, updated_at
      ) VALUES (?1, ?2, 'hash-stale-safe', 'normal', 'gpt-6.1-sol',
                ?3, 1, 0, 'running', ?4, ?4)`
    ).bind(
      ownerRun,
      batch.batch_id,
      JSON.stringify(["event:review:stale-safe"]),
      staleAt
    ),
    env.DB.prepare(
      `INSERT INTO daily_review_sources (
        run_id, event_id, position, target_status, applied_at
      ) VALUES (?1, 'event:review:stale-safe', 0, 'processed', NULL)`
    ).bind(ownerRun),
    env.DB.prepare(
      `INSERT INTO daily_review_claims (event_id, run_id, claimed_at)
       VALUES ('event:review:stale-safe', ?1, ?2)`
    ).bind(ownerRun, staleAt)
  ]);

  const competing = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:test:stale-safe-new",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:stale-safe"],
      operations: [],
      outcomes: [{
        event_id: "event:review:stale-safe",
        status: "processed"
      }]
    }
  });

  assert.equal(competing.response.status, 200);
  assert.equal(competing.payload.run.status, "success");

  const prior = await env.DB.prepare(
    `SELECT status, failure_code
     FROM review_runs
     WHERE run_id = ?1`
  ).bind(ownerRun).first();
  assert.equal(prior.status, "failed");
  assert.equal(prior.failure_code, "review_claim_expired");

  const event = await api("/api/v1/events/event%3Areview%3Astale-safe");
  assert.equal(event.payload.event.status, "processed");

  const claims = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM daily_review_claims"
  ).first();
  assert.equal(Number(claims.count), 0);
});

test("expired claim with completed semantic side effects is quarantined instead of replayed", async () => {
  await createEvent({ id: "event:review:stale-partial" });
  const batch = await getBatch();

  const ownerRun = "review:test:stale-partial-owner";
  const staleAt = "2000-01-01T00:00:00.000Z";

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO review_runs (
        run_id, started_at, status, events_seen,
        knowledge_created, knowledge_updated, tasks_updated,
        relations_created, insights_created, needs_review_count,
        created_at, updated_at
      ) VALUES (?1, ?2, 'running', 1, 1, 0, 0, 0, 0, 0, ?2, ?2)`
    ).bind(ownerRun, staleAt),
    env.DB.prepare(
      `INSERT INTO daily_review_commits (
        run_id, batch_id, bundle_hash, mode, model,
        source_event_ids_json, source_count, operation_count,
        status, created_at, updated_at
      ) VALUES (?1, ?2, 'hash-stale-partial', 'normal', 'gpt-6.1-sol',
                ?3, 1, 1, 'running', ?4, ?4)`
    ).bind(
      ownerRun,
      batch.batch_id,
      JSON.stringify(["event:review:stale-partial"]),
      staleAt
    ),
    env.DB.prepare(
      `INSERT INTO daily_review_sources (
        run_id, event_id, position, target_status, applied_at
      ) VALUES (?1, 'event:review:stale-partial', 0, 'processed', NULL)`
    ).bind(ownerRun),
    env.DB.prepare(
      `INSERT INTO daily_review_operations (
        run_id, operation_id, position, operation_type, target_id,
        content_hash, status, error_code, created_at, updated_at
      ) VALUES (
        ?1, 'op:stale:completed', 0, 'knowledge_create',
        'knowledge:stale:completed', 'hash-stale-op',
        'completed', NULL, ?2, ?2
      )`
    ).bind(ownerRun, staleAt),
    env.DB.prepare(
      `INSERT INTO daily_review_claims (event_id, run_id, claimed_at)
       VALUES ('event:review:stale-partial', ?1, ?2)`
    ).bind(ownerRun, staleAt)
  ]);

  const competing = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:test:stale-partial-new",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:stale-partial"],
      operations: [],
      outcomes: [{
        event_id: "event:review:stale-partial",
        status: "processed"
      }]
    }
  });

  assert.equal(competing.response.status, 409);
  assert.equal(
    competing.payload.error.code,
    "review_stale_claim_requires_review"
  );

  const prior = await env.DB.prepare(
    `SELECT status, failure_code
     FROM review_runs
     WHERE run_id = ?1`
  ).bind(ownerRun).first();
  assert.equal(prior.status, "partial");
  assert.equal(
    prior.failure_code,
    "review_claim_expired_requires_review"
  );

  const event = await api(
    "/api/v1/events/event%3Areview%3Astale-partial"
  );
  assert.equal(event.payload.event.status, "needs_review");

  const claims = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM daily_review_claims"
  ).first();
  assert.equal(Number(claims.count), 0);

  const newRun = await env.DB.prepare(
    `SELECT COUNT(*) AS count
     FROM review_runs
     WHERE run_id = 'review:test:stale-partial-new'`
  ).first();
  assert.equal(Number(newRun.count), 0);
});

test("Daily Review cannot confirm an explicit Relation from assistant inference evidence", async () => {
  await createEvent({
    id: "event:review:relation-base",
    status: "processed",
    evidence: "user_explicit"
  });
  await createEvent({
    id: "event:review:relation-inference",
    evidence: "assistant_inference"
  });

  const knowledge = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:review:relation-base",
      kind: "fact",
      title: "Relation source",
      statement: "Existing relation source.",
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:review:relation-base"]
    }
  });
  assert.equal(knowledge.response.status, 201);

  const task = await api("/api/v1/tasks", {
    method: "POST",
    body: {
      task_id: "task:review:relation-base",
      title: "Relation target",
      status: "open",
      origin_event_id: "event:review:relation-base"
    }
  });
  assert.equal(task.response.status, 201);

  const batch = await getBatch();
  assert.deepEqual(
    batch.events.map((item) => item.event_id),
    ["event:review:relation-inference"]
  );

  const result = await api("/api/v1/daily-review/commit", {
    method: "POST",
    body: {
      run_id: "review:test:relation-evidence",
      mode: "normal",
      model: "gpt-6.1-sol",
      batch_id: batch.batch_id,
      source_event_ids: ["event:review:relation-inference"],
      operations: [{
        operation_id: "op:relation:evidence-launder",
        type: "relation_create",
        input: {
          relation_id: "relation:review:evidence-launder",
          source_type: "knowledge",
          source_id: "knowledge:review:relation-base",
          relation_type: "supports_task",
          target_type: "task",
          target_id: "task:review:relation-base",
          basis: "explicit",
          confidence: "high",
          status: "confirmed",
          evidence_event_id: "event:review:relation-inference"
        }
      }],
      outcomes: [{
        event_id: "event:review:relation-inference",
        status: "processed"
      }]
    }
  });

  assert.equal(result.response.status, 422);
  assert.equal(
    result.payload.error.code,
    "insufficient_relation_evidence"
  );

  const event = await api(
    "/api/v1/events/event%3Areview%3Arelation-inference"
  );
  assert.equal(event.payload.event.status, "pending");

  const claimCount = await env.DB.prepare(
    `SELECT COUNT(*) AS count
     FROM daily_review_claims
     WHERE run_id = 'review:test:relation-evidence'`
  ).first();
  assert.equal(Number(claimCount.count), 0);
});
