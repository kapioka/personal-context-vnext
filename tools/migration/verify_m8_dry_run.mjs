#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = value;
      index += 1;
    }
  }
  return args;
}

async function readJson(file) {
  return JSON.parse(await readFile(path.resolve(file), "utf8"));
}

function increment(target, key) {
  target[key] = (target[key] ?? 0) + 1;
}

function compute(plan) {
  if (!plan || !Array.isArray(plan.entries)) {
    throw new Error("Migration plan must contain entries[]");
  }

  const bySource = {};
  const byResult = {};
  const byTarget = {};
  const eventStatuses = {};
  const identities = new Set();
  const duplicates = [];

  for (const entry of plan.entries) {
    const identity = `${entry.source_system}\0${entry.source_key}`;
    if (identities.has(identity)) duplicates.push(identity);
    identities.add(identity);

    increment(bySource, entry.source_system);
    increment(byResult, entry.result);
    increment(byTarget, entry.primary_target?.type ?? "none");

    for (const operation of entry.operations ?? []) {
      if (operation.type === "event") {
        increment(eventStatuses, operation.input?.status ?? "unknown");
      }
    }
  }

  return {
    total_entries: plan.entries.length,
    unique_source_identities: identities.size,
    duplicate_source_identity_count: duplicates.length,
    by_source_system: bySource,
    by_result: byResult,
    by_primary_target: byTarget,
    initial_event_status: eventStatuses
  };
}

function compareMap(label, actual, expected, failures) {
  const keys = new Set([
    ...Object.keys(actual ?? {}),
    ...Object.keys(expected ?? {})
  ]);
  for (const key of [...keys].sort()) {
    const a = Number(actual?.[key] ?? 0);
    const e = Number(expected?.[key] ?? 0);
    if (a !== e) {
      failures.push({
        type: label,
        key,
        expected: e,
        actual: a
      });
    }
  }
}

export async function verifyM8Plan(plan, baseline, {
  repoRoot = process.cwd(),
  sourcePinsText,
  semanticPolicyText
} = {}) {
  if (plan?.schema_version !== 1) {
    throw new Error("Migration plan schema_version must be 1");
  }
  const actual = compute(plan);
  const expected = baseline.source_accounting;
  const deterministic =
    baseline.expected_plan ?? baseline.deterministic_initial_plan;
  if (!deterministic) {
    throw new Error(
      "Baseline must contain expected_plan or deterministic_initial_plan"
    );
  }
  const failures = [];

  if (actual.total_entries !== expected.expected_total) {
    failures.push({
      type: "total_entries",
      expected: expected.expected_total,
      actual: actual.total_entries
    });
  }
  if (actual.unique_source_identities !== expected.combined_unique_source_identities) {
    failures.push({
      type: "unique_source_identities",
      expected: expected.combined_unique_source_identities,
      actual: actual.unique_source_identities
    });
  }
  if (actual.duplicate_source_identity_count !== 0) {
    failures.push({
      type: "duplicate_source_identities",
      expected: 0,
      actual: actual.duplicate_source_identity_count
    });
  }

  compareMap(
    "source_system",
    actual.by_source_system,
    expected.expected_by_source_system,
    failures
  );
  compareMap(
    "initial_result",
    actual.by_result,
    deterministic.by_result,
    failures
  );
  compareMap(
    "primary_target",
    actual.by_primary_target,
    deterministic.by_primary_target,
    failures
  );
  compareMap(
    "initial_event_status",
    actual.initial_event_status,
    deterministic.initial_event_status,
    failures
  );


  if (baseline.provenance) {
    const provenance = baseline.provenance;
    const sourcePinsFile = provenance.source_pins_file;
    const semanticFile = provenance.semantic_dispositions_file;

    if (!sourcePinsFile || !semanticFile) {
      throw new Error(
        "Reviewed baseline provenance requires source pin and semantic policy files"
      );
    }

    const [pinsText, policyText] = await Promise.all([
      sourcePinsText ?? readFile(path.resolve(repoRoot, sourcePinsFile)),
      semanticPolicyText ?? readFile(path.resolve(repoRoot, semanticFile))
    ]);
    const digest = (text) => createHash("sha256").update(text, "utf8").digest("hex");
    const expectedPinsSha = digest(pinsText);
    const expectedSemanticSha = digest(policyText);
    const sourcePins = JSON.parse(pinsText);

    const planPins = plan.sources?.source_pins;
    if (
      planPins?.file !== path.basename(sourcePinsFile) ||
      planPins?.sha256 !== expectedPinsSha
    ) {
      failures.push({
        type: "source_pins_provenance",
        expected_file: path.basename(sourcePinsFile),
        expected_sha256: expectedPinsSha,
        actual_file: planPins?.file ?? null,
        actual_sha256: planPins?.sha256 ?? null
      });
    }

    if (plan.sources?.github_commit !== sourcePins.github_source?.source_commit) {
      failures.push({ type: "github_commit_provenance" });
    }

    for (const pin of sourcePins.workbook_sources ?? []) {
      const actual = plan.sources?.workbook_extracts?.[
        pin.source_system
      ];
      if (
        actual?.sha256 !== pin.extracted_json_sha256
      ) {
        failures.push({
          type: "workbook_extract_provenance",
          source_system: pin.source_system,
          expected_sha256: pin.extracted_json_sha256,
          actual_sha256: actual?.sha256 ?? null
        });
      }
    }

    if (
      plan.sources?.github_manifest?.git_blob_sha !==
        sourcePins.github_source?.manifest_blob_sha
    ) {
      failures.push({
        type: "github_manifest_provenance",
        expected_blob_sha:
          sourcePins.github_source?.manifest_blob_sha ?? null,
        actual_blob_sha:
          plan.sources?.github_manifest?.git_blob_sha ?? null
      });
    }

    const planSemantic = plan.sources?.semantic_dispositions;
    if (
      planSemantic?.file !== path.basename(semanticFile) ||
      planSemantic?.sha256 !== expectedSemanticSha ||
      Number(planSemantic?.applied_overrides) !==
        Number(provenance.semantic_override_count)
    ) {
      failures.push({
        type: "semantic_policy_provenance",
        expected_file: path.basename(semanticFile),
        expected_sha256: expectedSemanticSha,
        expected_overrides: Number(provenance.semantic_override_count),
        actual_file: planSemantic?.file ?? null,
        actual_sha256: planSemantic?.sha256 ?? null,
        actual_overrides:
          planSemantic?.applied_overrides === undefined
            ? null
            : Number(planSemantic.applied_overrides)
      });
    }
  }

  return {
    ok: failures.length === 0,
    checked_at: new Date().toISOString(),
    actual,
    failures
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.plan) throw new Error("--plan is required");
  if(!args.baseline) throw new Error("--baseline is required: provide your own independently reviewed baseline");
  const baselinePath=args.baseline;
  const [plan, baseline] = await Promise.all([
    readJson(args.plan), readJson(baselinePath)
  ]);
  const result = {
    ...await verifyM8Plan(plan, baseline),
    baseline: path.basename(path.resolve(baselinePath))
  };

  if (args.output) {
    await writeFile(
      path.resolve(args.output),
      JSON.stringify(result, null, 2) + "\n",
      "utf8"
    );
  }

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
