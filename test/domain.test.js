import test, { after, before } from "node:test";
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
  event_id,
  source_key,
  evidence_basis,
  summary = "test event"
}) {
  return api("/api/v1/events", {
    method: "POST",
    body: {
      event_id,
      source_type: "test",
      source_key,
      occurred_at: "2026-09-30T00:00:00+09:00",
      summary,
      payload: { fixture: true },
      evidence_basis,
      sensitivity: "normal"
    }
  });
}

test("domain migration is clean and foreign keys are valid", async () => {
  const expectedTables = [
    "events",
    "knowledge",
    "knowledge_sources",
    "knowledge_revisions",
    "tasks",
    "relations",
    "insights",
    "insight_sources",
    "review_runs",
    "migration_ledger"
  ];

  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
  ).all();
  const names = new Set((tables.results ?? []).map((row) => row.name));

  for (const table of expectedTables) {
    assert.equal(names.has(table), true, `missing table: ${table}`);
  }

  const foreignKeys = await env.DB.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(foreignKeys.results ?? [], []);

  const schema = await env.DB.prepare(
    "SELECT value FROM system_meta WHERE key = 'schema_version'"
  ).first();
  assert.equal(typeof schema.value, "string");
  assert.ok(schema.value.length > 0);
});

test("event ingestion is idempotent and rejects source identity conflicts", async () => {
  const input = {
    event_id: "event:test:idempotent",
    source_type: "test",
    source_key: "capture:idempotent",
    occurred_at: "2026-09-30T00:00:00+09:00",
    summary: "same event",
    payload: { value: 1 },
    evidence_basis: "user_explicit",
    sensitivity: "normal"
  };

  const first = await api("/api/v1/events", { method: "POST", body: input });
  assert.equal(first.response.status, 201);
  assert.equal(first.payload.duplicate, false);

  const second = await api("/api/v1/events", { method: "POST", body: input });
  assert.equal(second.response.status, 200);
  assert.equal(second.payload.duplicate, true);
  assert.equal(second.payload.event.event_id, "event:test:idempotent");

  const conflict = await api("/api/v1/events", {
    method: "POST",
    body: { ...input, summary: "different content" }
  });
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.payload.error.code, "source_identity_conflict");
});

test("public Event capture enforces the semantic privacy boundary", async () => {
  const hidden = await api("/api/v1/events", {
    method: "POST",
    body: {
      event_id: "event:test:privacy-hidden",
      source_type: "test",
      source_key: "capture:privacy-hidden",
      summary: "Concise semantic event.",
      payload: {
        hidden_reasoning: "must not be stored"
      },
      evidence_basis: "user_explicit",
      sensitivity: "normal"
    }
  });
  assert.equal(hidden.response.status, 422);
  assert.equal(
    hidden.payload.error.code,
    "capture_raw_conversation_forbidden"
  );

  const oversized = await api("/api/v1/events", {
    method: "POST",
    body: {
      event_id: "event:test:privacy-long",
      source_type: "test",
      source_key: "capture:privacy-long",
      summary: "Concise semantic event.",
      payload: {
        note: "x".repeat(1001)
      },
      evidence_basis: "user_explicit",
      sensitivity: "normal"
    }
  });
  assert.equal(oversized.response.status, 400);
  assert.equal(oversized.payload.error.code, "validation_error");

  const count = await env.DB.prepare(
    `SELECT COUNT(*) AS count
     FROM events
     WHERE event_id IN (
       'event:test:privacy-hidden',
       'event:test:privacy-long'
     )`
  ).first();
  assert.equal(Number(count.count), 0);
});

test("event lifecycle rejects backward transitions", async () => {
  await createEvent({
    event_id: "event:test:lifecycle",
    source_key: "capture:lifecycle",
    evidence_basis: "user_explicit"
  });

  const processed = await api("/api/v1/events/event%3Atest%3Alifecycle/transition", {
    method: "POST",
    body: { expected_status: "pending", status: "processed" }
  });
  assert.equal(processed.response.status, 200);
  assert.equal(processed.payload.event.status, "processed");

  const invalid = await api("/api/v1/events/event%3Atest%3Alifecycle/transition", {
    method: "POST",
    body: { expected_status: "processed", status: "pending" }
  });
  assert.equal(invalid.response.status, 422);
  assert.equal(invalid.payload.error.code, "invalid_event_transition");
});

test("assistant inference alone cannot activate a decision", async () => {
  await createEvent({
    event_id: "event:test:inference",
    source_key: "capture:inference",
    evidence_basis: "assistant_inference"
  });

  const result = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:test:inferred-decision",
      kind: "decision",
      title: "Inferred decision",
      statement: "Assistant thinks the user decided this.",
      status: "active",
      confidence: "tentative",
      source_event_ids: ["event:test:inference"]
    }
  });

  assert.equal(result.response.status, 422);
  assert.equal(result.payload.error.code, "insufficient_evidence");
});

test("tool evidence alone cannot activate a user preference", async () => {
  await createEvent({
    event_id: "event:test:tool-only",
    source_key: "capture:tool-only",
    evidence_basis: "tool_verified"
  });

  const result = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:test:tool-preference",
      kind: "preference",
      title: "Tool-only preference",
      statement: "A tool observation must not become a user preference.",
      status: "active",
      confidence: "high",
      source_event_ids: ["event:test:tool-only"]
    }
  });

  assert.equal(result.response.status, 422);
  assert.equal(result.payload.error.code, "insufficient_user_evidence");
});

test("explicit user evidence can create active knowledge with revisions", async () => {
  await createEvent({
    event_id: "event:test:user-preference",
    source_key: "capture:user-preference",
    evidence_basis: "user_explicit",
    summary: "User explicitly stated a preference"
  });

  const created = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:test:preference",
      kind: "preference",
      title: "Test preference",
      statement: "Initial preference statement.",
      scope: { area: "test" },
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:test:user-preference"]
    }
  });

  assert.equal(created.response.status, 201);
  assert.equal(created.payload.knowledge.version, 1);
  assert.equal(created.payload.knowledge.status, "active");
  assert.equal(created.payload.knowledge.sources.length, 1);

  const duplicate = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:test:preference",
      kind: "preference",
      title: "Test preference",
      statement: "Initial preference statement.",
      scope: { area: "test" },
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:test:user-preference"]
    }
  });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.payload.duplicate, true);

  const updated = await api("/api/v1/knowledge/knowledge%3Atest%3Apreference", {
    method: "PATCH",
    body: {
      expected_version: 1,
      statement: "Updated preference statement.",
      reason: "test update"
    }
  });

  assert.equal(updated.response.status, 200);
  assert.equal(updated.payload.knowledge.version, 2);
  assert.equal(updated.payload.knowledge.statement, "Updated preference statement.");

  const revisions = await api(
    "/api/v1/knowledge/knowledge%3Atest%3Apreference/revisions"
  );
  assert.equal(revisions.response.status, 200);
  assert.equal(revisions.payload.revisions.length, 2);
  assert.equal(revisions.payload.revisions[0].revision_no, 1);
  assert.equal(revisions.payload.revisions[1].revision_no, 2);
  assert.equal(
    revisions.payload.revisions[1].before.statement,
    "Initial preference statement."
  );
  assert.equal(
    revisions.payload.revisions[1].after.statement,
    "Updated preference statement."
  );

  const stale = await api("/api/v1/knowledge/knowledge%3Atest%3Apreference", {
    method: "PATCH",
    body: {
      expected_version: 1,
      statement: "stale update"
    }
  });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.payload.error.code, "knowledge_version_conflict");
});

test("task lifecycle is conditional and terminal states cannot reopen", async () => {
  await createEvent({
    event_id: "event:test:task-origin",
    source_key: "capture:task-origin",
    evidence_basis: "user_explicit"
  });

  const created = await api("/api/v1/tasks", {
    method: "POST",
    body: {
      task_id: "task:test:one",
      title: "Test task",
      origin_event_id: "event:test:task-origin",
      status: "open"
    }
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.payload.task.status, "open");

  const done = await api("/api/v1/tasks/task%3Atest%3Aone/transition", {
    method: "POST",
    body: {
      expected_status: "open",
      status: "done"
    }
  });
  assert.equal(done.response.status, 200);
  assert.equal(done.payload.task.status, "done");
  assert.equal(typeof done.payload.task.completed_at, "string");

  const reopen = await api("/api/v1/tasks/task%3Atest%3Aone/transition", {
    method: "POST",
    body: {
      expected_status: "done",
      status: "open"
    }
  });
  assert.equal(reopen.response.status, 422);
  assert.equal(reopen.payload.error.code, "invalid_task_transition");
});

test("inferred relation cannot be written as confirmed", async () => {
  const result = await api("/api/v1/relations", {
    method: "POST",
    body: {
      relation_id: "relation:test:inferred",
      source_type: "knowledge",
      source_id: "knowledge:test:preference",
      relation_type: "related_to",
      target_type: "task",
      target_id: "task:test:one",
      basis: "inferred",
      status: "confirmed",
      confidence: "medium"
    }
  });

  assert.equal(result.response.status, 422);
  assert.equal(result.payload.error.code, "inferred_relation_not_confirmed");

  const candidate = await api("/api/v1/relations", {
    method: "POST",
    body: {
      relation_id: "relation:test:candidate",
      source_type: "knowledge",
      source_id: "knowledge:test:preference",
      relation_type: "related_to",
      target_type: "task",
      target_id: "task:test:one",
      basis: "inferred",
      status: "candidate",
      confidence: "medium"
    }
  });

  assert.equal(candidate.response.status, 201);
  assert.equal(candidate.payload.relation.status, "candidate");
});

test("new insight must enter the lifecycle as candidate", async () => {
  const rejected = await api("/api/v1/insights", {
    method: "POST",
    body: {
      insight_id: "insight:test:accepted-too-early",
      type: "opportunity",
      title: "Premature accepted insight",
      statement: "Must not start as accepted.",
      status: "accepted"
    }
  });
  assert.equal(rejected.response.status, 422);
  assert.equal(rejected.payload.error.code, "invalid_insight_initial_status");

  const created = await api("/api/v1/insights", {
    method: "POST",
    body: {
      insight_id: "insight:test:candidate",
      type: "connection",
      title: "Candidate connection",
      statement: "A candidate may be stored without being treated as user fact.",
      source_event_ids: ["event:test:user-preference"]
    }
  });

  assert.equal(created.response.status, 201);
  assert.equal(created.payload.insight.status, "candidate");
  assert.equal(created.payload.insight.sources.length, 1);
});

test("archive semantics do not expose hard-delete endpoints", async () => {
  const unknownDelete = await api("/api/v1/knowledge/knowledge%3Atest%3Apreference", {
    method: "DELETE"
  });
  assert.equal(unknownDelete.response.status, 404);
  assert.equal(unknownDelete.payload.error.code, "route_not_found");

  const archived = await api("/api/v1/knowledge/knowledge%3Atest%3Apreference", {
    method: "PATCH",
    body: {
      expected_version: 2,
      status: "archived",
      reason: "test archive"
    }
  });
  assert.equal(archived.response.status, 200);
  assert.equal(archived.payload.knowledge.status, "archived");
  assert.equal(archived.payload.knowledge.version, 3);
});

test("API responses hide storage-internal mutation fields", async () => {
  const event = await api("/api/v1/events/event%3Atest%3Aidempotent");
  assert.equal(event.response.status, 200);
  assert.equal("content_hash" in event.payload.event, false);
  assert.equal("payload_json" in event.payload.event, false);

  const knowledge = await api("/api/v1/knowledge/knowledge%3Atest%3Apreference");
  assert.equal(knowledge.response.status, 200);
  assert.equal("content_hash" in knowledge.payload.knowledge, false);
  assert.equal("last_mutation_id" in knowledge.payload.knowledge, false);
  assert.equal("scope_json" in knowledge.payload.knowledge, false);

  const task = await api("/api/v1/tasks/task%3Atest%3Aone");
  assert.equal(task.response.status, 200);
  assert.equal("content_hash" in task.payload.task, false);
  assert.equal("last_mutation_id" in task.payload.task, false);

  const relations = await api("/api/v1/relations?status=candidate");
  assert.equal(relations.response.status, 200);
  assert.equal(relations.payload.relations.length > 0, true);
  assert.equal("content_hash" in relations.payload.relations[0], false);
  assert.equal("last_mutation_id" in relations.payload.relations[0], false);

  const insight = await api("/api/v1/insights/insight%3Atest%3Acandidate");
  assert.equal(insight.response.status, 200);
  assert.equal("content_hash" in insight.payload.insight, false);
  assert.equal("last_mutation_id" in insight.payload.insight, false);
});


test("explicit confirmed Relation requires matching non-inferred evidence", async () => {
  await createEvent({
    event_id: "event:test:relation-explicit",
    source_key: "capture:relation-explicit",
    evidence_basis: "user_explicit",
    summary: "User explicitly states a relation."
  });
  await createEvent({
    event_id: "event:test:relation-inference",
    source_key: "capture:relation-inference",
    evidence_basis: "assistant_inference",
    summary: "Assistant infers a relation."
  });

  const knowledge = await api("/api/v1/knowledge", {
    method: "POST",
    body: {
      knowledge_id: "knowledge:test:relation-source",
      kind: "fact",
      title: "Relation source fact",
      statement: "Source entity for Relation evidence tests.",
      status: "active",
      confidence: "confirmed",
      source_event_ids: ["event:test:relation-explicit"]
    }
  });
  assert.equal(knowledge.response.status, 201);

  const task = await api("/api/v1/tasks", {
    method: "POST",
    body: {
      task_id: "task:test:relation-target",
      title: "Relation target task",
      status: "open",
      origin_event_id: "event:test:relation-explicit"
    }
  });
  assert.equal(task.response.status, 201);

  const missingEvidence = await api("/api/v1/relations", {
    method: "POST",
    body: {
      relation_id: "relation:test:missing-evidence",
      source_type: "knowledge",
      source_id: "knowledge:test:relation-source",
      relation_type: "supports_task",
      target_type: "task",
      target_id: "task:test:relation-target",
      basis: "explicit",
      confidence: "confirmed",
      status: "confirmed"
    }
  });
  assert.equal(missingEvidence.response.status, 422);
  assert.equal(
    missingEvidence.payload.error.code,
    "relation_evidence_required"
  );

  const laundered = await api("/api/v1/relations", {
    method: "POST",
    body: {
      relation_id: "relation:test:inference-launder",
      source_type: "knowledge",
      source_id: "knowledge:test:relation-source",
      relation_type: "supports_task",
      target_type: "task",
      target_id: "task:test:relation-target",
      basis: "explicit",
      confidence: "high",
      status: "confirmed",
      evidence_event_id: "event:test:relation-inference"
    }
  });
  assert.equal(laundered.response.status, 422);
  assert.equal(
    laundered.payload.error.code,
    "insufficient_relation_evidence"
  );

  const accepted = await api("/api/v1/relations", {
    method: "POST",
    body: {
      relation_id: "relation:test:explicit-evidence",
      source_type: "knowledge",
      source_id: "knowledge:test:relation-source",
      relation_type: "supports_task",
      target_type: "task",
      target_id: "task:test:relation-target",
      basis: "explicit",
      confidence: "confirmed",
      status: "confirmed",
      evidence_event_id: "event:test:relation-explicit"
    }
  });
  assert.equal(accepted.response.status, 201);
  assert.equal(accepted.payload.relation.status, "confirmed");
});

test("Relation rejects missing known D1 source or target entities", async () => {
  const result = await api("/api/v1/relations", {
    method: "POST",
    body: {
      relation_id: "relation:test:dangling",
      source_type: "knowledge",
      source_id: "knowledge:test:relation-source",
      relation_type: "supports_task",
      target_type: "task",
      target_id: "task:test:missing",
      basis: "inferred",
      confidence: "tentative",
      status: "candidate"
    }
  });

  assert.equal(result.response.status, 404);
  assert.equal(
    result.payload.error.code,
    "relation_entity_not_found"
  );
});
