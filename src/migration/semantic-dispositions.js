import { DomainError } from "../domain/errors.js";

const ACTIONS = new Set([
  "archive_only",
  "preserve_event_archived"
]);

export function applySemanticDispositions(entriesValue, policy) {
  if (!Array.isArray(entriesValue)) {
    throw new DomainError(
      "migration_semantic_policy_invalid",
      "Migration entries must be an array",
      400
    );
  }
  if (
    !policy ||
    Array.isArray(policy) ||
    typeof policy !== "object" ||
    policy.schema_version !== 1 ||
    !Array.isArray(policy.overrides)
  ) {
    throw new DomainError(
      "migration_semantic_policy_invalid",
      "Semantic disposition policy is invalid",
      400
    );
  }

  const entries = structuredClone(entriesValue);
  const byIdentity = new Map();

  for (const entry of entries) {
    const identity = sourceIdentity(entry);
    if (byIdentity.has(identity)) {
      throw new DomainError(
        "migration_semantic_source_duplicate",
        "Migration source identity is duplicated",
        409
      );
    }
    byIdentity.set(identity, entry);
  }

  const seenOverrides = new Set();
  let applied = 0;

  for (const override of policy.overrides) {
    validateOverride(override);
    const identity = sourceIdentity(override);

    if (seenOverrides.has(identity)) {
      throw new DomainError(
        "migration_semantic_policy_duplicate",
        "Semantic disposition policy repeats a source identity",
        409
      );
    }
    seenOverrides.add(identity);

    const entry = byIdentity.get(identity);
    if (!entry) {
      throw new DomainError(
        "migration_semantic_source_missing",
        "Semantic disposition source identity is not present in the migration plan",
        409
      );
    }

    assertExpectedState(entry, override);
    applyOverride(entry, override);
    applied += 1;
  }

  return {
    entries,
    applied_overrides: applied
  };
}

function validateOverride(override) {
  if (!override || Array.isArray(override) || typeof override !== "object") {
    throw new DomainError(
      "migration_semantic_policy_invalid",
      "Semantic disposition override must be an object",
      400
    );
  }

  if (
    typeof override.source_system !== "string" ||
    !override.source_system ||
    typeof override.source_key !== "string" ||
    !override.source_key ||
    !ACTIONS.has(override.action) ||
    typeof override.reason !== "string" ||
    !override.reason
  ) {
    throw new DomainError(
      "migration_semantic_policy_invalid",
      "Semantic disposition override fields are invalid",
      400
    );
  }
}

function sourceIdentity(value) {
  return `${value.source_system}\0${value.source_key}`;
}

function eventOperations(entry) {
  return (entry.operations ?? []).filter(
    (operation) => operation?.type === "event"
  );
}

function assertExpectedState(entry, override) {
  if (
    override.expected_original_result &&
    entry.result !== override.expected_original_result
  ) {
    throw new DomainError(
      "migration_semantic_policy_drift",
      "Migration result changed since semantic review",
      409
    );
  }

  if (override.expected_event_status) {
    const events = eventOperations(entry);
    if (
      events.length !== 1 ||
      events[0]?.input?.status !== override.expected_event_status
    ) {
      throw new DomainError(
        "migration_semantic_policy_drift",
        "Migration Event state changed since semantic review",
        409
      );
    }
  }
}

function applyOverride(entry, override) {
  if (override.action === "archive_only") {
    entry.result = "archived";
    entry.reason = override.reason;
    entry.primary_target = null;
    entry.operations = [];
    return;
  }

  if (override.action === "preserve_event_archived") {
    const events = eventOperations(entry);
    if (events.length !== 1 || entry.operations.length !== 1) {
      throw new DomainError(
        "migration_semantic_policy_invalid",
        "preserve_event_archived requires exactly one Event operation",
        409
      );
    }

    entry.result = "imported";
    entry.reason = override.reason;
    events[0].input.status = "archived";
  }
}
