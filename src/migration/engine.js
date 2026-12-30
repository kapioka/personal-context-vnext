import { createInsight } from "../domain/insights.js";
import { createKnowledge } from "../domain/knowledge.js";
import { createRelation } from "../domain/relations.js";
import { createTask } from "../domain/tasks.js";
import { ingestEvent } from "../domain/events.js";
import { DomainError } from "../domain/errors.js";
import {
  nowIso,
  optionalText,
  requireEnum,
  requireStableId,
  requireText
} from "../domain/utils.js";

const RESULTS = [
  "imported",
  "merged",
  "canonicalized",
  "archived",
  "skipped",
  "needs_review"
];

const OP_TYPES = ["event", "knowledge", "task", "relation", "insight"];

export async function applyMigrationBatch(
  db,
  entries,
  { actor = "migration", stopOnError = true } = {}
) {
  const results = [];

  for (const entry of entries) {
    try {
      results.push(await applyMigrationEntry(db, entry, actor));
    } catch (error) {
      const failure = {
        source_system: entry?.source_system ?? null,
        source_key: entry?.source_key ?? null,
        ok: false,
        error
      };
      results.push(failure);
      if (stopOnError) throw attachPartialResults(error, results);
    }
  }

  return results;
}

export async function applyMigrationEntry(db, rawEntry, actor = "migration") {
  const entry = validateEntry(rawEntry);
  const existing = await getLedger(db, entry.source_system, entry.source_key);

  if (existing) {
    ensureLedgerMatches(existing, entry);
    return {
      ok: true,
      duplicate: true,
      resumed: false,
      ledger: normalizeLedger(existing)
    };
  }

  for (const operation of entry.operations) {
    await applyOperation(db, operation, actor);
  }

  if (entry.primary_target) {
    await verifyTargetExists(db, entry.primary_target);
  }

  const migratedAt = nowIso();
  try {
    await db.prepare(
      `INSERT INTO migration_ledger (
        source_system, source_key, source_revision, checksum,
        target_type, target_id, result, reason, migrated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
    ).bind(
      entry.source_system,
      entry.source_key,
      entry.source_revision,
      entry.checksum,
      entry.primary_target?.type ?? null,
      entry.primary_target?.id ?? null,
      entry.result,
      entry.reason,
      migratedAt
    ).run();
  } catch (error) {
    const raced = await getLedger(db, entry.source_system, entry.source_key);
    if (!raced) throw error;
    ensureLedgerMatches(raced, entry);
    return {
      ok: true,
      duplicate: true,
      resumed: true,
      ledger: normalizeLedger(raced)
    };
  }

  return {
    ok: true,
    duplicate: false,
    resumed: entry.operations.some((operation) => operation.__duplicate === true),
    ledger: normalizeLedger(await getLedger(db, entry.source_system, entry.source_key))
  };
}

async function applyOperation(db, operation, actor) {
  if (!operation || typeof operation !== "object") {
    throw new DomainError("migration_validation_error", "Invalid migration operation", 400);
  }
  requireEnum(operation.type, "operation.type", OP_TYPES);
  if (!operation.input || typeof operation.input !== "object" || Array.isArray(operation.input)) {
    throw new DomainError("migration_validation_error", "Migration operation input must be an object", 400);
  }

  let result;
  if (operation.type === "event") {
    result = await ingestEvent(db, operation.input);
  } else if (operation.type === "knowledge") {
    result = await createKnowledge(db, operation.input, actor);
  } else if (operation.type === "task") {
    result = await createTask(db, operation.input, {
      preserveHistoricalTimestamps: true
    });
  } else if (operation.type === "relation") {
    result = await createRelation(db, operation.input);
  } else if (operation.type === "insight") {
    result = await createInsight(db, operation.input);
  }

  operation.__duplicate = result?.duplicate === true;
  return result;
}

function validateEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new DomainError("migration_validation_error", "Migration entry must be an object", 400);
  }

  const sourceSystem = requireStableId(entry.source_system, "source_system");
  const sourceKey = requireText(entry.source_key, "source_key", { min: 1, max: 1000 });
  const sourceRevision = optionalText(entry.source_revision, "source_revision", { min: 1, max: 300 });
  const checksum = requireText(entry.checksum, "checksum", { min: 16, max: 128 });
  if (!/^[a-fA-F0-9]+$/.test(checksum)) {
    throw new DomainError("migration_validation_error", "checksum must be hexadecimal", 400);
  }

  const result = requireEnum(entry.result, "result", RESULTS);
  const reason = optionalText(entry.reason, "reason", { min: 1, max: 1000 });
  const operations = Array.isArray(entry.operations) ? entry.operations : [];
  if (operations.length > 10) {
    throw new DomainError("migration_validation_error", "Too many migration operations for one source", 400);
  }

  const primaryTarget = entry.primary_target
    ? {
        type: requireEnum(entry.primary_target.type, "primary_target.type", OP_TYPES),
        id: requireStableId(entry.primary_target.id, "primary_target.id")
      }
    : null;

  if (["imported", "canonicalized"].includes(result) && operations.length === 0) {
    throw new DomainError(
      "migration_validation_error",
      `${result} requires at least one operation`,
      400
    );
  }

  if (result === "merged" && !primaryTarget) {
    throw new DomainError(
      "migration_validation_error",
      "merged requires an existing primary_target",
      400
    );
  }

  if (["skipped", "archived"].includes(result) && operations.length > 0) {
    throw new DomainError(
      "migration_validation_error",
      `${result} must not mutate target domain data`,
      400
    );
  }

  return {
    source_system: sourceSystem,
    source_key: sourceKey,
    source_revision: sourceRevision,
    checksum: checksum.toLowerCase(),
    result,
    reason,
    primary_target: primaryTarget,
    operations
  };
}

async function getLedger(db, sourceSystem, sourceKey) {
  return db.prepare(
    `SELECT *
     FROM migration_ledger
     WHERE source_system = ?1 AND source_key = ?2`
  ).bind(sourceSystem, sourceKey).first();
}

function ensureLedgerMatches(existing, entry) {
  const expectedType = entry.primary_target?.type ?? null;
  const expectedId = entry.primary_target?.id ?? null;

  if (
    existing.checksum !== entry.checksum ||
    existing.result !== entry.result ||
    (existing.target_type ?? null) !== expectedType ||
    (existing.target_id ?? null) !== expectedId
  ) {
    throw new DomainError(
      "migration_identity_conflict",
      "The same migration source identity is already accounted with different content or disposition",
      409
    );
  }
}

async function verifyTargetExists(db, target) {
  const tables = {
    event: ["events", "event_id"],
    knowledge: ["knowledge", "knowledge_id"],
    task: ["tasks", "task_id"],
    relation: ["relations", "relation_id"],
    insight: ["insights", "insight_id"]
  };
  const [table, column] = tables[target.type];
  const row = await db.prepare(
    `SELECT ${column} AS id FROM ${table} WHERE ${column} = ?1`
  ).bind(target.id).first();

  if (!row) {
    throw new DomainError(
      "migration_target_missing",
      `Migration primary target does not exist: ${target.type}:${target.id}`,
      409
    );
  }
}

function normalizeLedger(row) {
  return row
    ? {
        source_system: row.source_system,
        source_key: row.source_key,
        source_revision: row.source_revision,
        checksum: row.checksum,
        target_type: row.target_type,
        target_id: row.target_id,
        result: row.result,
        reason: row.reason,
        migrated_at: row.migrated_at
      }
    : null;
}

function attachPartialResults(error, results) {
  if (error && typeof error === "object") {
    error.migration_results = results.map((item) => ({
      source_system: item.source_system ?? item.ledger?.source_system ?? null,
      source_key: item.source_key ?? item.ledger?.source_key ?? null,
      ok: item.ok === true,
      duplicate: item.duplicate ?? false,
      error_code: item.error?.code ?? null
    }));
  }
  return error;
}
