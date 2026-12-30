import { createHash } from "node:crypto";

export function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function stableJson(value) {
  return JSON.stringify(sortValue(value));
}

export function migrationBody(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw new Error("Migration plan must be an object");
  }
  if (plan.schema_version !== 1) {
    throw new Error("Migration plan schema_version must be 1");
  }
  return {
    schema_version: plan.schema_version,
    sources: plan.sources ?? null,
    summary: plan.summary ?? null,
    entries: plan.entries ?? null
  };
}

export function migrationBodySha256(plan) {
  return sha256Text(stableJson(migrationBody(plan)));
}

export function assertPlanMatchesExpected(plan, expectedPlan) {
  const actual = stableJson(migrationBody(plan));
  const expected = stableJson(migrationBody(expectedPlan));
  if (actual !== expected) {
    throw new Error(
      "Reviewed migration plan does not exactly match the deterministic rebuild"
    );
  }
}

export function createReviewSeal({
  planText,
  plan,
  expectedPlan,
  codeGitHead,
  baselineSha256,
  sourcePinsSha256,
  semanticPolicySha256
}) {
  assertPlanMatchesExpected(plan, expectedPlan);

  return {
    schema_version: 1,
    plan_sha256: sha256Text(planText),
    migration_body_sha256: migrationBodySha256(plan),
    code_git_head: requireSha(codeGitHead, 40, "code_git_head"),
    source_commit: String(plan.sources?.github_commit ?? ""),
    source_count: Array.isArray(plan.entries) ? plan.entries.length : 0,
    baseline_sha256: requireSha(
      baselineSha256,
      64,
      "baseline_sha256"
    ),
    source_pins_sha256: requireSha(
      sourcePinsSha256,
      64,
      "source_pins_sha256"
    ),
    semantic_policy_sha256: requireSha(
      semanticPolicySha256,
      64,
      "semantic_policy_sha256"
    )
  };
}

export function verifyReviewSeal({
  planText,
  plan,
  seal,
  codeGitHead,
  baselineSha256,
  sourcePinsSha256,
  semanticPolicySha256
}) {
  if (
    !seal ||
    Array.isArray(seal) ||
    typeof seal !== "object" ||
    seal.schema_version !== 1
  ) {
    throw new Error("Reviewed migration seal is invalid");
  }

  const checks = [
    ["plan_sha256", sha256Text(planText)],
    ["migration_body_sha256", migrationBodySha256(plan)],
    ["code_git_head", codeGitHead],
    ["baseline_sha256", baselineSha256],
    ["source_pins_sha256", sourcePinsSha256],
    ["semantic_policy_sha256", semanticPolicySha256],
    ["source_commit", String(plan.sources?.github_commit ?? "")],
    ["source_count", Array.isArray(plan.entries) ? plan.entries.length : 0]
  ];

  for (const [field, expected] of checks) {
    if (seal[field] !== expected) {
      throw new Error(
        "Reviewed migration seal mismatch: " + field
      );
    }
  }

  return {
    ok: true,
    plan_sha256: seal.plan_sha256,
    migration_body_sha256: seal.migration_body_sha256,
    code_git_head: seal.code_git_head,
    source_count: seal.source_count
  };
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortValue(value[key]);
    }
    return out;
  }
  return value;
}

function requireSha(value, length, field) {
  const text = String(value ?? "").toLowerCase();
  const pattern = new RegExp("^[a-f0-9]{" + length + "}$");
  if (!pattern.test(text)) {
    throw new Error(field + " is not a valid digest");
  }
  return text;
}
