import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";

import {
  normalizeConversationInboxRow,
  normalizeGithubFile,
  normalizeLegacyTaskRow,
  normalizeStructuralRow,
  normalizeThoughtMemoRow
} from "../src/migration/normalizers.js";
import {
  applyMigrationBatch,
  applyMigrationEntry
} from "../src/migration/engine.js";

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

test("ConversationInbox preserves evidence and routes inference to needs_review", async () => {
  const explicit = await normalizeConversationInboxRow({
    capture_id: "capture:test:explicit",
    created_at: "2026-09-30T01:00:00+09:00",
    source_type: "chatgpt_conversation",
    source_scope: "test",
    signal_types: "decision,workflow",
    summary: "Explicit legacy capture",
    evidence_basis: "user_explicit",
    confidence: "high",
    payload_json: '{"decision":{"statement":"keep"}}',
    actor: "chatgpt"
  }, "213");

  assert.equal(explicit.result, "imported");
  assert.equal(explicit.operations[0].type, "event");
  assert.equal(explicit.operations[0].input.evidence_basis, "user_explicit");
  assert.equal(explicit.operations[0].input.status, "pending");

  const inferred = await normalizeConversationInboxRow({
    capture_id: "capture:test:inferred",
    created_at: "2026-09-30T01:00:01+09:00",
    summary: "Assistant-only inference",
    evidence_basis: "assistant_inference",
    payload_json: "{}"
  }, "213");

  assert.equal(inferred.operations[0].input.evidence_basis, "assistant_inference");
  assert.equal(inferred.operations[0].input.status, "needs_review");
});

test("Thought Inbox skips explicit test/deleted rows and preserves real memos as user-authored Events", async () => {
  const testMemo = await normalizeThoughtMemoRow({
    sourceSystem: "google_sheets_thought_inbox_v2",
    sourceRevision: "49",
    row: {
      id: "memo:test",
      created_at: "2026-08-18T20:44:15+09:00",
      text: "スマホ動作確認",
      status: "inbox",
      source: "web-ui"
    }
  });
  assert.equal(testMemo.result, "skipped");
  assert.equal(testMemo.reason, "explicit_test_record");
  assert.deepEqual(testMemo.operations, []);

  const deleted = await normalizeThoughtMemoRow({
    sourceSystem: "google_sheets_thought_inbox_legacy",
    sourceRevision: "13",
    row: {
      id: "memo:deleted",
      text: "old record",
      status: "deleted"
    }
  });
  assert.equal(deleted.result, "skipped");
  assert.equal(deleted.reason, "legacy_memo_deleted");

  const real = await normalizeThoughtMemoRow({
    sourceSystem: "google_sheets_thought_inbox_v2",
    sourceRevision: "49",
    row: {
      id: "memo:real",
      created_at: "2026-08-31T13:02:49.921Z",
      text: "knowledge mapのスマホ版でピンチ操作を改善する",
      tags: "github,開発",
      status: "inbox",
      source: "android"
    }
  });
  assert.equal(real.result, "imported");
  assert.equal(real.operations[0].input.evidence_basis, "user_authored");
  assert.equal(real.operations[0].input.status, "pending");
});

test("legacy Tasks map directly while old structural records remain needs_review", async () => {
  const task = await normalizeLegacyTaskRow({
    task_id: "task:legacy:test",
    topic_id: "topic:legacy",
    origin_episode_id: "episode:legacy",
    title: "Legacy completed task",
    status: "done",
    created_at: "2026-08-18T08:00:00+09:00",
    completed_at: "2026-08-19T21:26:22+09:00"
  }, "213");

  assert.equal(task.result, "imported");
  assert.equal(task.primary_target.type, "task");
  assert.equal(task.operations[0].input.status, "done");

  const appliedTask = await applyMigrationEntry(env.DB, structuredClone(task));
  assert.equal(appliedTask.ok, true);
  const storedTask = await env.DB.prepare(
    "SELECT created_at, completed_at FROM tasks WHERE task_id = ?1"
  ).bind(task.primary_target.id).first();
  assert.equal(
    storedTask.created_at,
    new Date("2026-08-18T08:00:00+09:00").toISOString()
  );
  assert.equal(
    storedTask.completed_at,
    new Date("2026-08-19T21:26:22+09:00").toISOString()
  );

  const topic = await normalizeStructuralRow({
    sourceSystem: "google_sheets_action_graph",
    sourceRevision: "213",
    sheetName: "Topics",
    row: {
      topic_id: "topic:legacy",
      title: "Old architecture topic",
      summary: "Contains useful history mixed with legacy architecture.",
      created_at: "2026-08-16T10:00:00+09:00"
    }
  });

  assert.equal(topic.result, "needs_review");
  assert.equal(topic.operations[0].input.status, "needs_review");
  assert.equal(topic.operations[0].input.evidence_basis, "external_source");
});

test("GitHub canonical-looking documents are not blindly promoted to active Knowledge", async () => {
  const readme = await normalizeGithubFile({
    path: "context/README.md",
    blobSha: "a".repeat(40),
    sourceCommit: "b".repeat(40),
    content: "# context\n"
  });
  assert.equal(readme.result, "archived");
  assert.deepEqual(readme.operations, []);

  const decision = await normalizeGithubFile({
    path: "decisions/example.md",
    blobSha: "c".repeat(40),
    sourceCommit: "b".repeat(40),
    content: `---
id: decision.example
type: decision
status: active
last_updated: 2026-08-16
occurred_at: 2026-08-16
sensitivity: normal
source: user-confirmed + implemented-system-description
---

# Example decision

## 判断

This was canonical in the legacy repository.
`
  });

  assert.equal(decision.result, "needs_review");
  assert.equal(decision.primary_target.type, "event");
  assert.equal(decision.operations[0].input.status, "pending");
  assert.equal(decision.operations[0].input.evidence_basis, "user_confirmed");
  assert.equal(
    decision.operations[0].input.payload.suggested_knowledge_kind,
    "decision"
  );

  const history = await normalizeGithubFile({
    path: "history/example.md",
    blobSha: "d".repeat(40),
    sourceCommit: "b".repeat(40),
    content: `---
id: event.example.2026-08-11
type: event
status: snapshot
last_updated: 2026-08-16
occurred_at: 2026-08-11
sensitivity: normal
source: conversation:2026-08-11
---

# Historical event

A historical observation.
`
  });

  assert.equal(history.result, "imported");
  assert.equal(history.operations[0].input.status, "archived");
  assert.equal(history.operations[0].input.evidence_basis, "external_source");
});

test("legacy GitHub sensitivity fallback and evidence variants are preserved", async () => {
  const profile = await normalizeGithubFile({
    path: "context/profile/health-context.md",
    blobSha: "e".repeat(40),
    sourceCommit: "f".repeat(40),
    content: `---
id: profile.health
type: fact
source: user_explicit
---

# Health profile

Private legacy profile.
`
  });

  assert.equal(profile.operations[0].input.sensitivity, "sensitive");
  assert.equal(profile.operations[0].input.evidence_basis, "user_explicit");

  const explicitNormal = await normalizeGithubFile({
    path: "context/profile/example.md",
    blobSha: "1".repeat(40),
    sourceCommit: "f".repeat(40),
    content: `---
id: profile.example
type: fact
source: user_confirmed
sensitivity: normal
---

# Explicit normal profile

Explicit metadata remains authoritative.
`
  });

  assert.equal(explicitNormal.operations[0].input.sensitivity, "normal");
  assert.equal(explicitNormal.operations[0].input.evidence_basis, "user_confirmed");

  const authored = await normalizeGithubFile({
    path: "projects/example/state.md",
    blobSha: "2".repeat(40),
    sourceCommit: "f".repeat(40),
    content: `---
id: project.example
type: state
source: user_authored
---

# User-authored state

Ordinary project source.
`
  });

  assert.equal(authored.operations[0].input.sensitivity, "normal");
  assert.equal(authored.operations[0].input.evidence_basis, "user_authored");

  const instructions = await normalizeGithubFile({
    path: "projects/example/workflow.md",
    blobSha: "3".repeat(40),
    sourceCommit: "f".repeat(40),
    content: `---
id: project.workflow
type: workflow
source: user-instructions
---

# User instruction workflow

Explicit user instruction.
`
  });

  assert.equal(
    instructions.operations[0].input.evidence_basis,
    "user_explicit"
  );

  const unknown = await normalizeGithubFile({
    path: "projects/example/external.md",
    blobSha: "4".repeat(40),
    sourceCommit: "f".repeat(40),
    content: `---
id: project.external
type: fact
source: imported-system
---

# External source

Unknown legacy source remains external.
`
  });

  assert.equal(unknown.operations[0].input.sensitivity, "normal");
  assert.equal(
    unknown.operations[0].input.evidence_basis,
    "external_source"
  );
});

test("migration entry is idempotent and ledger blocks changed source content", async () => {
  const entry = await normalizeThoughtMemoRow({
    sourceSystem: "google_sheets_thought_inbox_v2",
    sourceRevision: "49",
    row: {
      id: "memo:apply",
      created_at: "2026-09-30T00:00:00Z",
      text: "Persistent migration fixture",
      status: "inbox",
      source: "android"
    }
  });

  const first = await applyMigrationEntry(env.DB, entry);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);

  const second = await applyMigrationEntry(env.DB, entry);
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);

  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM events WHERE event_id = ?1"
  ).bind(entry.primary_target.id).first();
  assert.equal(Number(count.count), 1);

  await assert.rejects(
    () => applyMigrationEntry(env.DB, {
      ...entry,
      checksum: "f".repeat(64)
    }),
    (error) => error?.code === "migration_identity_conflict"
  );
});

test("partial target write can resume without duplicating the already-written Event", async () => {
  const eventId = "event:migration:partial";
  const knowledgeId = "knowledge:migration:partial";
  const base = {
    source_system: "test_migration",
    source_key: "partial:1",
    source_revision: "fixture-v1",
    checksum: "1".repeat(64),
    result: "needs_review",
    reason: "partial failure fixture",
    primary_target: { type: "knowledge", id: knowledgeId },
    operations: [
      {
        type: "event",
        input: {
          event_id: eventId,
          source_type: "test_migration",
          source_key: "partial:1:event",
          occurred_at: "2026-09-30T00:00:00Z",
          captured_at: "2026-09-30T00:00:00Z",
          summary: "Assistant inference requiring review",
          payload: {},
          evidence_basis: "assistant_inference",
          sensitivity: "normal",
          status: "needs_review"
        }
      },
      {
        type: "knowledge",
        input: {
          knowledge_id: knowledgeId,
          kind: "decision",
          title: "Unsafe active decision",
          statement: "Must fail the evidence gate.",
          status: "active",
          confidence: "tentative",
          source_event_ids: [eventId]
        }
      }
    ]
  };

  await assert.rejects(
    () => applyMigrationEntry(env.DB, structuredClone(base)),
    (error) => error?.code === "insufficient_evidence"
  );

  const eventCountAfterFailure = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM events WHERE event_id = ?1"
  ).bind(eventId).first();
  assert.equal(Number(eventCountAfterFailure.count), 1);

  const ledgerAfterFailure = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM migration_ledger WHERE source_system = ?1 AND source_key = ?2"
  ).bind(base.source_system, base.source_key).first();
  assert.equal(Number(ledgerAfterFailure.count), 0);

  const corrected = structuredClone(base);
  corrected.operations[1].input.status = "needs_review";

  const resumed = await applyMigrationEntry(env.DB, corrected);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.duplicate, false);
  assert.equal(resumed.resumed, true);

  const eventCountAfterResume = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM events WHERE event_id = ?1"
  ).bind(eventId).first();
  assert.equal(Number(eventCountAfterResume.count), 1);

  const knowledge = await env.DB.prepare(
    "SELECT status FROM knowledge WHERE knowledge_id = ?1"
  ).bind(knowledgeId).first();
  assert.equal(knowledge.status, "needs_review");
});

test("batch checkpoint survives failure and whole-batch replay is safe", async () => {
  const good = {
    source_system: "test_migration",
    source_key: "batch:good",
    source_revision: "fixture-v1",
    checksum: "2".repeat(64),
    result: "imported",
    reason: "batch good",
    primary_target: { type: "event", id: "event:migration:batch-good" },
    operations: [{
      type: "event",
      input: {
        event_id: "event:migration:batch-good",
        source_type: "test_migration",
        source_key: "batch:good:event",
        captured_at: "2026-09-30T00:00:00Z",
        summary: "Good batch entry",
        payload: {},
        evidence_basis: "user_explicit",
        sensitivity: "normal",
        status: "pending"
      }
    }]
  };

  const bad = {
    source_system: "test_migration",
    source_key: "batch:bad",
    source_revision: "fixture-v1",
    checksum: "3".repeat(64),
    result: "merged",
    reason: "missing merge target",
    primary_target: { type: "knowledge", id: "knowledge:missing" },
    operations: []
  };

  await assert.rejects(
    () => applyMigrationBatch(env.DB, [structuredClone(good), structuredClone(bad)]),
    (error) => {
      assert.equal(error?.code, "migration_target_missing");
      assert.equal(error?.migration_results?.[0]?.ok, true);
      return true;
    }
  );

  const goodLedger = await env.DB.prepare(
    "SELECT result FROM migration_ledger WHERE source_system = ?1 AND source_key = ?2"
  ).bind(good.source_system, good.source_key).first();
  assert.equal(goodLedger.result, "imported");

  const replay = await applyMigrationEntry(env.DB, structuredClone(good));
  assert.equal(replay.duplicate, true);
});

test("archived/skipped records are accounted without creating domain rows", async () => {
  const before = await env.DB.prepare("SELECT COUNT(*) AS count FROM events").first();

  const entry = {
    source_system: "test_migration",
    source_key: "archive:1",
    source_revision: "fixture-v1",
    checksum: "4".repeat(64),
    result: "archived",
    reason: "transport-only fixture",
    primary_target: null,
    operations: []
  };

  const applied = await applyMigrationEntry(env.DB, entry);
  assert.equal(applied.ok, true);

  const after = await env.DB.prepare("SELECT COUNT(*) AS count FROM events").first();
  assert.equal(Number(after.count), Number(before.count));

  const ledger = await env.DB.prepare(
    "SELECT result, reason FROM migration_ledger WHERE source_system = ?1 AND source_key = ?2"
  ).bind(entry.source_system, entry.source_key).first();
  assert.equal(ledger.result, "archived");
  assert.equal(ledger.reason, "transport-only fixture");
});


test("archive-only rows with shared request IDs keep distinct migration identities", async () => {
  const { normalizeWorkbookBundle } = await import("../src/migration/normalizers.js");

  const entries = await normalizeWorkbookBundle({
    source_system: "google_sheets_action_graph",
    source_revision: "fixture",
    sheets: [
      {
        name: "OperationLog",
        rows: [
          {
            request_id: "request:shared",
            operation: "create_topic",
            processed_at: "2026-09-30T00:00:01Z",
            status: "success",
            entity_type: "topic",
            entity_id: "topic:one"
          },
          {
            request_id: "request:shared",
            operation: "create_episode",
            processed_at: "2026-09-30T00:00:02Z",
            status: "success",
            entity_type: "episode",
            entity_id: "episode:one"
          }
        ]
      },
      {
        name: "CanonicalQueue",
        rows: [
          {
            change_set_id: "changeset:one",
            request_id: "request:shared",
            status: "success"
          }
        ]
      },
      {
        name: "ActionRequests",
        rows: [
          {
            batch_id: "batch:one",
            status: "success"
          }
        ]
      }
    ]
  });

  const identities = entries.map(
    (entry) => `${entry.source_system}\0${entry.source_key}`
  );

  assert.equal(entries.length, 4);
  assert.equal(new Set(identities).size, entries.length);
  assert.equal(entries.every((entry) => entry.result === "archived"), true);
  assert.match(entries[0].source_key, /^OperationLog:[a-f0-9]{24}$/);
  assert.match(entries[1].source_key, /^OperationLog:[a-f0-9]{24}$/);
  assert.equal(entries[2].source_key, "CanonicalQueue:changeset:one");
  assert.equal(entries[3].source_key, "ActionRequests:batch:one");
});


test("legacy Episodes and Facets use their own IDs rather than parent Topic IDs", async () => {
  const { normalizeWorkbookBundle } = await import("../src/migration/normalizers.js");

  const entries = await normalizeWorkbookBundle({
    source_system: "google_sheets_action_graph",
    source_revision: "fixture",
    sheets: [
      {
        name: "Episodes",
        rows: [
          {
            episode_id: "episode:one",
            topic_id: "topic:shared",
            summary: "first"
          },
          {
            episode_id: "episode:two",
            topic_id: "topic:shared",
            summary: "second"
          }
        ]
      },
      {
        name: "Facets",
        rows: [
          {
            facet_id: "facet:one",
            topic_id: "topic:shared",
            kind: "purpose",
            value: "one"
          },
          {
            facet_id: "facet:two",
            topic_id: "topic:shared",
            kind: "purpose",
            value: "two"
          }
        ]
      }
    ]
  });

  assert.deepEqual(
    entries.map((entry) => entry.source_key),
    [
      "Episodes:episode:one",
      "Episodes:episode:two",
      "Facets:facet:one",
      "Facets:facet:two"
    ]
  );
  assert.equal(new Set(entries.map((entry) => entry.source_key)).size, 4);
});
