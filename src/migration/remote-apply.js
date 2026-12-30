import { DomainError } from "../domain/errors.js";
import { applyMigrationBatch } from "./engine.js";

const TARGET_TABLES = {
  event: ["events", "event_id"],
  knowledge: ["knowledge", "knowledge_id"],
  task: ["tasks", "task_id"],
  relation: ["relations", "relation_id"],
  insight: ["insights", "insight_id"]
};

export async function preflightMigrationTarget(
  db,
  plan,
  { expectedSchemaVersion = "m5-daily-intelligence-2" } = {}
) {
  const entries = requirePlanEntries(plan);
  const schema = await db.prepare(
    "SELECT value FROM system_meta WHERE key = ?1"
  ).bind("schema_version").first();

  if (schema?.value !== expectedSchemaVersion) {
    throw new DomainError(
      "migration_remote_schema_mismatch",
      "Remote D1 schema version does not match the accepted migration target",
      409
    );
  }

  const fk = await db.prepare("PRAGMA foreign_key_check").all();
  if ((fk.results ?? []).length !== 0) {
    throw new DomainError(
      "migration_remote_foreign_key_violation",
      "Remote D1 has foreign-key violations before migration",
      409
    );
  }

  const ledger = await loadMigrationLedger(db);
  const comparison = compareLedgerSubset(entries, ledger);
  const missingTargets = await countMissingLedgerTargets(db, ledger);
  if (
    comparison.unknown.length > 0 ||
    comparison.conflicts.length > 0 ||
    missingTargets > 0
  ) {
    throw new DomainError(
      "migration_remote_ledger_conflict",
      "Remote migration ledger is not a replay-safe subset of the reviewed plan",
      409
    );
  }

  return {
    schema_version: schema.value,
    plan_entries: entries.length,
    existing_ledger_entries: ledger.length,
    replayable_existing_entries: comparison.matched,
    missing_existing_targets: 0,
    foreign_key_violations: 0
  };
}

export async function verifyRemoteBatchAtomicity(db) {
  const probeId = "probe:m8-atomicity:" + crypto.randomUUID();
  let failedAsExpected = false;

  try {
    await db.batch([
      db.prepare(
        "INSERT INTO system_write_probes (probe_id) VALUES (?1)"
      ).bind(probeId),
      db.prepare(
        "INSERT INTO system_write_probes (probe_id) VALUES (?1)"
      ).bind(probeId)
    ]);
  } catch (error) {
    // Transport/auth/unknown failures are not evidence that statement two ran.
    const messages = [error?.message, error?.cause?.message];
    failedAsExpected = error?.probeConstraintFailure === true || messages.some((message) =>
      typeof message === "string" &&
      /UNIQUE constraint failed:\s*system_write_probes\.probe_id\b/i.test(message)
    );
  }

  const row = await db.prepare(
    "SELECT COUNT(*) AS count FROM system_write_probes WHERE probe_id = ?1"
  ).bind(probeId).first();
  const rawCount = row?.count;
  const count = Number(rawCount);
  if (
    !["number", "string"].includes(typeof rawCount) ||
    String(rawCount).trim() === "" ||
    !Number.isSafeInteger(count) || count < 0
  ) {
    throw new DomainError(
      "migration_remote_batch_probe_invalid",
      "Remote D1 atomicity probe did not return valid count evidence",
      409
    );
  }

  if (count !== 0) {
    await db.prepare(
      "DELETE FROM system_write_probes WHERE probe_id = ?1"
    ).bind(probeId).run();

    throw new DomainError(
      "migration_remote_batch_not_atomic",
      "Remote D1 batch failure did not roll back the probe write",
      409
    );
  }

  if (!failedAsExpected) {
    throw new DomainError(
      "migration_remote_batch_probe_invalid",
      "Remote D1 atomicity probe did not prove the expected duplicate primary key failure",
      409
    );
  }

  return {
    ok: true,
    rolled_back: true
  };
}

export async function applyReviewedMigrationPlan(
  db,
  plan,
  {
    batchSize = 25,
    actor = "migration:remote-cli",
    onProgress = null
  } = {}
) {
  const entries = requirePlanEntries(plan);
  const size = normalizeBatchSize(batchSize);
  let processed = 0;

  for (let index = 0; index < entries.length; index += size) {
    const chunk = entries.slice(index, index + size);
    await applyMigrationBatch(
      db,
      structuredClone(chunk),
      { actor, stopOnError: true }
    );
    processed += chunk.length;

    if (typeof onProgress === "function") {
      await onProgress({
        processed,
        total: entries.length
      });
    }
  }

  return reconcileMigrationTarget(db, plan);
}

export async function reconcileMigrationTarget(db, plan) {
  const entries = requirePlanEntries(plan);
  const ledger = await loadMigrationLedger(db);
  const comparison = compareLedgerExact(entries, ledger);
  const missingTargets = await countMissingLedgerTargets(db, ledger);

  const fk = await db.prepare("PRAGMA foreign_key_check").all();
  const foreignKeyViolations = (fk.results ?? []).length;

  if (
    comparison.missing.length > 0 ||
    comparison.unknown.length > 0 ||
    comparison.conflicts.length > 0 ||
    missingTargets > 0 ||
    foreignKeyViolations > 0
  ) {
    throw new DomainError(
      "migration_remote_reconciliation_failed",
      "Remote migration ledger does not exactly match the reviewed plan",
      409
    );
  }

  const byResult = {};
  for (const row of ledger) {
    byResult[row.result] = (byResult[row.result] ?? 0) + 1;
  }

  return {
    accounted: ledger.length,
    expected: entries.length,
    missing: 0,
    unknown: 0,
    conflicts: 0,
    missing_targets: 0,
    foreign_key_violations: 0,
    by_result: byResult
  };
}

async function loadMigrationLedger(db) {
  const result = await db.prepare(
    `SELECT source_system, source_key, source_revision, checksum,
            target_type, target_id, result, reason
     FROM migration_ledger
     ORDER BY source_system ASC, source_key ASC`
  ).all();
  return result.results ?? [];
}

async function countMissingLedgerTargets(db, ledger) {
  const targets = ledger.filter(
    (row) => row.target_type !== null || row.target_id !== null
  );

  if (targets.length === 0) return 0;

  const statements = targets.map((row) => {
    const mapping = TARGET_TABLES[row.target_type];
    if (!mapping || !row.target_id) {
      throw new DomainError(
        "migration_remote_ledger_conflict",
        "Remote migration ledger contains an invalid target reference",
        409
      );
    }
    const [table, column] = mapping;
    return db.prepare(
      "SELECT " + column + " AS id FROM " + table +
      " WHERE " + column + " = ?1"
    ).bind(row.target_id);
  });

  const results = await db.batch(statements);
  return results.reduce(
    (count, result) =>
      count + ((result.results ?? []).length === 1 ? 0 : 1),
    0
  );
}

function compareLedgerSubset(entries, ledger) {
  const expected = new Map(
    entries.map((entry) => [identity(entry), entry])
  );
  const unknown = [];
  const conflicts = [];
  let matched = 0;

  for (const row of ledger) {
    const entry = expected.get(identity(row));
    if (!entry) {
      unknown.push(identity(row));
      continue;
    }
    if (!ledgerMatchesEntry(row, entry)) {
      conflicts.push(identity(row));
      continue;
    }
    matched += 1;
  }

  return { unknown, conflicts, matched };
}

function compareLedgerExact(entries, ledger) {
  const subset = compareLedgerSubset(entries, ledger);
  const actual = new Set(ledger.map(identity));
  const missing = entries
    .map(identity)
    .filter((value) => !actual.has(value));

  return {
    ...subset,
    missing
  };
}

function ledgerMatchesEntry(row, entry) {
  return (
    String(row.source_revision ?? "") ===
      String(entry.source_revision ?? "") &&
    String(row.checksum ?? "").toLowerCase() ===
      String(entry.checksum ?? "").toLowerCase() &&
    row.result === entry.result &&
    (row.target_type ?? null) ===
      (entry.primary_target?.type ?? null) &&
    (row.target_id ?? null) ===
      (entry.primary_target?.id ?? null) &&
    (row.reason ?? null) === (entry.reason ?? null)
  );
}

function identity(value) {
  return String(value.source_system) + "\u0000" +
    String(value.source_key);
}

function requirePlanEntries(plan) {
  if (!plan || !Array.isArray(plan.entries) || plan.entries.length === 0) {
    throw new DomainError(
      "migration_plan_invalid",
      "Migration plan must contain at least one entry",
      400
    );
  }

  const identities = new Set();
  for (const entry of plan.entries) {
    if (
      !entry ||
      typeof entry.source_system !== "string" ||
      typeof entry.source_key !== "string"
    ) {
      throw new DomainError(
        "migration_plan_invalid",
        "Migration plan contains an invalid source identity",
        400
      );
    }
    const key = identity(entry);
    if (identities.has(key)) {
      throw new DomainError(
        "migration_plan_invalid",
        "Migration plan contains duplicate source identities",
        400
      );
    }
    identities.add(key);
  }
  return plan.entries;
}

function normalizeBatchSize(value) {
  const size = Number(value);
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    throw new DomainError(
      "migration_plan_invalid",
      "Migration batch size must be between 1 and 100",
      400
    );
  }
  return size;
}
