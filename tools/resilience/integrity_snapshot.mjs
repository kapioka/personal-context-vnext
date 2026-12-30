#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { runWrangler } from "./wrangler-cli.mjs";

const DEFAULT_TABLES = [
  "events",
  "knowledge",
  "tasks",
  "relations",
  "insights",
  "review_runs",
  "migration_ledger",
  "system_component_status",
  "system_failures",
  "backup_runs",
  "resume_capsule_revisions",
  "mcp_review_requests",
  "knowledge_connection_requests",
  "knowledge_connection_reviews",
  "knowledge_maintenance_plans",
  "knowledge_maintenance_reviews",
  "inspection_events",
  "inspection_issues",
  "inspection_actions",
  "inspection_monitor",
  "engineering_issue_sync", "engineering_issue_cache", "work_item_links", "work_item_requests",
  "task_situation_revisions", "task_evidence_refs", "external_reflection_outbox", "cognitive_notices",
  "daily_review_receipts",
  "daily_review_receipt_requests",
  "mcp_explicit_requests",
  "owner_review_actions"
];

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

function parseJsonOutput(text) {
  const trimmed = text.trim();
  const candidates = [trimmed.indexOf("["), trimmed.indexOf("{")]
    .filter((value) => value >= 0)
    .sort((a, b) => a - b);
  if (!candidates.length) throw new Error("Wrangler did not return JSON");
  return JSON.parse(trimmed.slice(candidates[0]));
}

function validateIdentifier(value, label) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`Invalid SQL identifier for ${label}: ${value}`);
  }
  return value;
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = path.resolve(args.root || process.cwd());
  const database = args.database || "personal-context-vnext-local";
  const mode = args.mode || "local";
  const environment = args.env || null;
  if(mode === "remote" && (!args.database || !args.config)) throw new Error("Remote access requires explicit --database and --config");
  if(!/^[A-Za-z0-9_-]{1,100}$/.test(database)) throw new Error("Invalid database name");
  process.umask(0o077);
  const output = path.resolve(
    root,
    args.output || ".resilience-private/integrity-snapshot.json"
  );

  if (!["local", "remote"].includes(mode)) {
    throw new Error("--mode must be local or remote");
  }

  const global = [
    "d1", "execute", database,
    mode === "remote" ? "--remote" : "--local"
  ];
  if (environment) global.push("--env", environment);
  if (args.config) global.push("--config", path.resolve(root, args.config));

  const execute = (sql) => {
    const raw = runWrangler([...global, "--command", sql, "--json"], root);
    const parsed = parseJsonOutput(raw);
    return parsed?.[0]?.results ?? [];
  };

  const counts = {};
  for (const table of DEFAULT_TABLES) {
    validateIdentifier(table, "table");
    const row = execute(`SELECT COUNT(*) AS count FROM ${table}`)[0];
    counts[table] = Number(row?.count ?? -1);
  }

  const schema = execute(
    "SELECT value FROM system_meta WHERE key = 'schema_version'"
  )[0]?.value ?? null;

  const foreignKeyViolations = execute("PRAGMA foreign_key_check");

  let probes = [];
  if (args.probes) {
    const probeInput = JSON.parse(await readFile(path.resolve(root, args.probes), "utf8"));
    if (!Array.isArray(probeInput)) throw new Error("Probe file must contain a JSON array");

    probes = probeInput.map((probe) => {
      const table = validateIdentifier(probe.table, "probe table");
      const column = validateIdentifier(probe.column, "probe column");
      const value = String(probe.value);
      const rows = execute(
        `SELECT ${column} AS value FROM ${table} WHERE ${column} = ${sqlLiteral(value)} LIMIT 1`
      );
      return {
        table,
        column,
        value,
        found: rows?.[0]?.value === value
      };
    });
  }

  const payload = {
    schema_version: 1,
    captured_at: new Date().toISOString(),
    database,
    mode,
    environment,
    runtime_schema_version: schema,
    counts,
    foreign_key_violations: foreignKeyViolations,
    probes
  };

  await writeFile(output, JSON.stringify(payload, null, 2) + "\n", "utf8");
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
