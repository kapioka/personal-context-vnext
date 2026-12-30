#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    args[key] = value;
    index += 1;
  }
  return args;
}

async function load(file) {
  return JSON.parse(await readFile(path.resolve(file), "utf8"));
}

function sameObject(left, right) {
  const keys = [...new Set([...Object.keys(left || {}), ...Object.keys(right || {})])].sort();
  const differences = [];
  for (const key of keys) {
    if (left?.[key] !== right?.[key]) {
      differences.push({ key, before: left?.[key] ?? null, after: right?.[key] ?? null });
    }
  }
  return differences;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.before || !args.after) throw new Error("--before and --after are required");

  const before = await load(args.before);
  const after = await load(args.after);

  const failures = [];

  if (before.runtime_schema_version !== after.runtime_schema_version) {
    failures.push({
      type: "schema_version",
      before: before.runtime_schema_version,
      after: after.runtime_schema_version
    });
  }

  for (const diff of sameObject(before.counts, after.counts)) {
    failures.push({ type: "count", ...diff });
  }

  if ((after.foreign_key_violations ?? []).length !== 0) {
    failures.push({
      type: "foreign_key",
      violations: after.foreign_key_violations
    });
  }

  const beforeProbes = new Map(
    (before.probes ?? []).map((probe) => [
      `${probe.table}:${probe.column}:${probe.value}`,
      probe
    ])
  );
  for (const probe of after.probes ?? []) {
    const key = `${probe.table}:${probe.column}:${probe.value}`;
    const expected = beforeProbes.get(key);
    if (!expected || expected.found !== probe.found || probe.found !== true) {
      failures.push({
        type: "probe",
        key,
        before: expected ?? null,
        after: probe
      });
    }
  }

  const result = {
    ok: failures.length === 0,
    checked_at: new Date().toISOString(),
    failures
  };

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (!result.ok) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
