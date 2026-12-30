import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestHarness } from "wrangler";

import {
  applyReviewedMigrationPlan,
  preflightMigrationTarget,
  reconcileMigrationTarget,
  verifyRemoteBatchAtomicity
} from "../src/migration/remote-apply.js";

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
    env.DB.prepare("DELETE FROM migration_ledger"),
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

function plan() {
  return {
    schema_version: 1,
    entries: [
      {
        source_system: "fixture",
        source_key: "one",
        source_revision: "r1",
        checksum: "a".repeat(64),
        result: "imported",
        reason: "fixture event",
        primary_target: {
          type: "event",
          id: "event:remote-apply:one"
        },
        operations: [{
          type: "event",
          input: {
            event_id: "event:remote-apply:one",
            source_type: "fixture",
            source_key: "one:event",
            captured_at: "2026-10-01T00:00:00.000Z",
            summary: "Remote apply fixture",
            payload: {},
            evidence_basis: "user_explicit",
            sensitivity: "normal",
            status: "pending"
          }
        }]
      },
      {
        source_system: "fixture",
        source_key: "two",
        source_revision: "r1",
        checksum: "b".repeat(64),
        result: "archived",
        reason: "archive only fixture",
        primary_target: null,
        operations: []
      }
    ]
  };
}

test("atomicity canary rejects transport failure without claiming rollback", async () => {
  const db = {
    async batch() { throw new Error("fetch failed"); },
    prepare() {
      return { bind() { return this; }, async first() { return { count: 0 }; } };
    }
  };
  await assert.rejects(() => verifyRemoteBatchAtomicity(db),
    (error) => error?.code === "migration_remote_batch_probe_invalid");
});

test("atomicity canary rejects missing count evidence", async () => {
  const db = {
    async batch() { throw new Error("UNIQUE constraint failed: system_write_probes.probe_id"); },
    prepare() {
      return { bind() { return this; }, async first() { return null; } };
    }
  };
  await assert.rejects(() => verifyRemoteBatchAtomicity(db),
    (error) => error?.code === "migration_remote_batch_probe_invalid");
});

test("atomicity canary rejects and cleans a partially committed probe", async () => {
  let cleaned = false;
  const db = {
    async batch() { throw new Error("UNIQUE constraint failed: system_write_probes.probe_id"); },
    prepare() {
      return {
        bind() { return this; }, async first() { return { count: 1 }; },
        async run() { cleaned = true; }
      };
    }
  };
  await assert.rejects(() => verifyRemoteBatchAtomicity(db),
    (error) => error?.code === "migration_remote_batch_not_atomic");
  assert.equal(cleaned, true);
});

test("remote migration preflight accepts clean target and exact replay subset", async () => {
  let result = await preflightMigrationTarget(env.DB, plan());
  assert.equal(result.plan_entries, 2);
  assert.equal(result.existing_ledger_entries, 0);
  assert.equal(result.foreign_key_violations, 0);

  await applyReviewedMigrationPlan(env.DB, {
    ...plan(),
    entries: [plan().entries[0]]
  });

  result = await preflightMigrationTarget(env.DB, plan());
  assert.equal(result.existing_ledger_entries, 1);
  assert.equal(result.replayable_existing_entries, 1);
});

test("remote batch atomicity canary proves failed batch leaves no probe write", async () => {
  const result = await verifyRemoteBatchAtomicity(env.DB);
  assert.equal(result.ok, true);
  assert.equal(result.rolled_back, true);

  const probes = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM system_write_probes"
  ).first();
  assert.equal(Number(probes.count), 0);
});

test("remote migration apply is replay-safe and reconciles exact ledger", async () => {
  const progress = [];
  const first = await applyReviewedMigrationPlan(
    env.DB,
    plan(),
    {
      batchSize: 1,
      onProgress(value) {
        progress.push(value.processed);
      }
    }
  );

  assert.deepEqual(progress, [1, 2]);
  assert.equal(first.accounted, 2);
  assert.equal(first.expected, 2);
  assert.equal(first.foreign_key_violations, 0);
  assert.equal(first.by_result.imported, 1);
  assert.equal(first.by_result.archived, 1);

  const second = await applyReviewedMigrationPlan(env.DB, plan());
  assert.equal(second.accounted, 2);

  const events = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM events"
  ).first();
  assert.equal(Number(events.count), 1);
});

test("remote migration preflight rejects unknown or conflicting ledger state", async () => {
  await env.DB.prepare(
    `INSERT INTO migration_ledger (
      source_system, source_key, source_revision, checksum,
      target_type, target_id, result, reason, migrated_at
    ) VALUES (?1, ?2, ?3, ?4, NULL, NULL, 'archived', ?5, ?6)`
  ).bind(
    "other",
    "unknown",
    "r1",
    "c".repeat(64),
    "unknown fixture",
    "2026-10-01T00:00:00.000Z"
  ).run();

  await assert.rejects(
    () => preflightMigrationTarget(env.DB, plan()),
    (error) => error?.code === "migration_remote_ledger_conflict"
  );
});

test("remote migration reconciliation rejects missing ledger entries", async () => {
  await applyReviewedMigrationPlan(env.DB, {
    ...plan(),
    entries: [plan().entries[0]]
  });

  await assert.rejects(
    () => reconcileMigrationTarget(env.DB, plan()),
    (error) =>
      error?.code === "migration_remote_reconciliation_failed"
  );
});


test("remote migration reconciliation rejects a ledger target that no longer exists", async () => {
  await applyReviewedMigrationPlan(env.DB, {
    ...plan(),
    entries: [plan().entries[0]]
  });

  await env.DB.prepare(
    "DELETE FROM events WHERE event_id = ?1"
  ).bind("event:remote-apply:one").run();

  await assert.rejects(
    () => preflightMigrationTarget(env.DB, plan()),
    (error) => error?.code === "migration_remote_ledger_conflict"
  );

  await assert.rejects(
    () => reconcileMigrationTarget(
      env.DB,
      {
        ...plan(),
        entries: [plan().entries[0]]
      }
    ),
    (error) =>
      error?.code === "migration_remote_reconciliation_failed"
  );
});
