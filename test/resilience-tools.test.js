import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "tools/resilience/compare_integrity_snapshots.mjs");

async function writeJson(file, value) {
  await writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function runCompare(before, after) {
  return spawnSync(
    process.execPath,
    [script, "--before", before, "--after", after],
    { cwd: root, encoding: "utf8" }
  );
}

test("integrity snapshot comparison succeeds for matching counts and key probes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pc-resilience-"));
  const before = path.join(dir, "before.json");
  const after = path.join(dir, "after.json");

  const snapshot = {
    runtime_schema_version: "m7-resilience-1",
    counts: {
      events: 10,
      knowledge: 5,
      tasks: 3
    },
    foreign_key_violations: [],
    probes: [
      {
        table: "knowledge",
        column: "knowledge_id",
        value: "knowledge:test:1",
        found: true
      }
    ]
  };

  await writeJson(before, snapshot);
  await writeJson(after, snapshot);

  const result = runCompare(before, after);
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.ok, true);
  assert.deepEqual(body.failures, []);
});

test("integrity snapshot comparison fails on changed counts or missing key identity", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pc-resilience-"));
  const before = path.join(dir, "before.json");
  const after = path.join(dir, "after.json");

  await writeJson(before, {
    runtime_schema_version: "m7-resilience-1",
    counts: { events: 10 },
    foreign_key_violations: [],
    probes: [{
      table: "events",
      column: "event_id",
      value: "event:test:1",
      found: true
    }]
  });

  await writeJson(after, {
    runtime_schema_version: "m7-resilience-1",
    counts: { events: 9 },
    foreign_key_violations: [],
    probes: [{
      table: "events",
      column: "event_id",
      value: "event:test:1",
      found: false
    }]
  });

  const result = runCompare(before, after);
  assert.notEqual(result.status, 0);
  const body = JSON.parse(result.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.failures.some((item) => item.type === "count"), true);
  assert.equal(body.failures.some((item) => item.type === "probe"), true);
});
