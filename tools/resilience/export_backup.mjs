#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { buildBackupStatusSql } from "./backup_status_sql.mjs";
import { runWrangler } from "./wrangler-cli.mjs";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      index += 1;
    }
  }
  return args;
}

function recordBackupStatus({
  root,
  database,
  mode,
  environment,
  config,
  record
}) {
  const command = [
    "d1", "execute", database,
    mode === "remote" ? "--remote" : "--local",
    "--command", buildBackupStatusSql(record),
    "--yes"
  ];
  if (environment) command.push("--env", environment);
  if (config) command.push("--config", path.resolve(root, config));
  runWrangler(command, root);
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function timestampLabel(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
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
  const outputDir = path.resolve(
    root,
    args["output-dir"] || ".resilience-private/backups"
  );

  if (!["local", "remote"].includes(mode)) {
    throw new Error("--mode must be local or remote");
  }

  await mkdir(outputDir, { recursive: true });

  const label = timestampLabel();
  const backupId = `backup:sql-export:${label}`;
  const sqlFile = path.join(outputDir, `${database}-${label}.sql`);
  const manifestFile = `${sqlFile}.manifest.json`;

  const command = [
    "d1", "export", database,
    mode === "remote" ? "--remote" : "--local",
    "--output", sqlFile,
    "--skip-confirmation"
  ];
  if (environment) command.push("--env", environment);
  if (args.config) command.push("--config", path.resolve(root, args.config));

  const startedAt = new Date().toISOString();

  try {
    runWrangler(command, root);
  } catch (error) {
    const completedAt = new Date().toISOString();
    let observabilityStatus = "success";
    try {
      recordBackupStatus({
        root,
        database,
        mode,
        environment,
        config: args.config,
        record: {
          backup_id: backupId,
          kind: "sql_export",
          status: "failed",
          source_database: database,
          environment: mode,
          artifact_ref: path.basename(sqlFile),
          failure_code: "d1_export_failed",
          started_at: startedAt,
          completed_at: completedAt
        }
      });
    } catch {
      observabilityStatus = "failed";
    }

    const failureManifest = {
      schema_version: 1,
      backup_id: backupId,
      kind: "sql_export",
      status: "failed",
      observability_status: observabilityStatus,
      database,
      mode,
      environment,
      started_at: startedAt,
      completed_at: completedAt,
      failure_code: "d1_export_failed"
    };
    await writeFile(
      manifestFile,
      JSON.stringify(failureManifest, null, 2) + "\n",
      "utf8"
    );
    throw error;
  }

  const bytes = await readFile(sqlFile);
  const info = await stat(sqlFile);
  if (info.size === 0) {
    const completedAt = new Date().toISOString();
    let observabilityStatus = "success";
    try {
      recordBackupStatus({
        root,
        database,
        mode,
        environment,
        config: args.config,
        record: {
          backup_id: backupId,
          kind: "sql_export",
          status: "failed",
          source_database: database,
          environment: mode,
          artifact_ref: path.basename(sqlFile),
          size_bytes: 0,
          failure_code: "empty_export_artifact",
          started_at: startedAt,
          completed_at: completedAt
        }
      });
    } catch {
      observabilityStatus = "failed";
    }

    const failureManifest = {
      schema_version: 1,
      backup_id: backupId,
      kind: "sql_export",
      status: "failed",
      observability_status: observabilityStatus,
      database,
      mode,
      environment,
      artifact_file: path.basename(sqlFile),
      size_bytes: 0,
      started_at: startedAt,
      completed_at: completedAt,
      failure_code: "empty_export_artifact"
    };
    await writeFile(
      manifestFile,
      JSON.stringify(failureManifest, null, 2) + "\n",
      "utf8"
    );
    throw new Error("D1 export produced an empty SQL artifact");
  }

  const completedAt = new Date().toISOString();
  const digest = sha256(bytes);
  let observabilityStatus = "success";
  let observabilityError = null;

  try {
    recordBackupStatus({
      root,
      database,
      mode,
      environment,
      config: args.config,
      record: {
        backup_id: backupId,
        kind: "sql_export",
        status: "success",
        source_database: database,
        environment: mode,
        artifact_ref: path.basename(sqlFile),
        sha256: digest,
        size_bytes: info.size,
        started_at: startedAt,
        completed_at: completedAt
      }
    });
  } catch {
    observabilityStatus = "failed";
    observabilityError = "backup_status_record_failed";
  }

  const manifest = {
    schema_version: 1,
    backup_id: backupId,
    kind: "sql_export",
    status: "success",
    observability_status: observabilityStatus,
    database,
    mode,
    environment,
    artifact_file: path.basename(sqlFile),
    sha256: digest,
    size_bytes: info.size,
    started_at: startedAt,
    completed_at: completedAt,
    ...(observabilityError ? { observability_error: observabilityError } : {})
  };

  await writeFile(
    manifestFile,
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8"
  );

  if (observabilityStatus !== "success") {
    throw new Error(
      "D1 export succeeded but backup observability state could not be recorded"
    );
  }

  process.stdout.write(JSON.stringify({
    backup_id: backupId,
    sql_file: sqlFile,
    manifest_file: manifestFile,
    sha256: manifest.sha256,
    size_bytes: manifest.size_bytes,
    observability_status: manifest.observability_status
  }, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
