#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { runWrangler as runInstalledWrangler } from "./wrangler-cli.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const config = path.join(root, "tools/resilience/wrangler.restore-probe.jsonc");
const outputDir = path.join(root, ".resilience-private/restore-probe");
const database = "personal-context-restore-probe";

function runWrangler(args) {
  return runInstalledWrangler([...args, "--config", config], root);
}

function parseJsonOutput(text) {
  const trimmed = text.trim();
  const firstArray = trimmed.indexOf("[");
  const firstObject = trimmed.indexOf("{");
  const start = [firstArray, firstObject]
    .filter((value) => value >= 0)
    .sort((a, b) => a - b)[0];

  if (start === undefined) {
    throw new Error(`Wrangler did not return JSON: ${trimmed}`);
  }

  return JSON.parse(trimmed.slice(start));
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

// Use only the isolated local restore-probe database, never the live D1 binding.
async function roundTripCapsules(probeId) {
  const execute = command => parseJsonOutput(runWrangler([
    'd1', 'execute', database, '--local', '--command', command, '--json'
  ]))?.[0]?.results ?? [];
  execute("DELETE FROM resume_capsule_revisions WHERE request_id LIKE 'restore-probe:%'");
  if (Number(execute('SELECT COUNT(*) AS count FROM resume_capsule_revisions')[0].count) !== 0) {
    throw new Error('Isolated restore DB contains unrelated capsules; refusing to replace them');
  }
  const target = `${probeId}:project`;
  for (let version = 1; version <= 2; version++) {
    const content = JSON.stringify({ goal: 'Resume safely', next_step: `Step ${version}`, evidence_basis: 'assistant_proposal', sensitivity: 'normal' });
    execute(`INSERT INTO resume_capsule_revisions(request_id,target_type,target_id,version,content_json,content_hash,actor,created_at)
      VALUES ('${probeId}:capsule:${version}','project','${target}',${version},'${content}','${sha256(content)}','restore-probe','2026-10-03T00:00:00Z')`);
  }
  const select = `SELECT * FROM resume_capsule_revisions WHERE target_id='${target}' ORDER BY version`;
  const before = execute(select);
  const file = path.join(outputDir, 'resume_capsule_revisions.sql');
  runWrangler(['d1', 'export', database, '--local', '--table', 'resume_capsule_revisions', '--no-schema', '--output', file, '--skip-confirmation']);
  const artifact = await readFile(file);
  if (!artifact.includes(Buffer.from(`${probeId}:capsule:2`))) throw new Error('Capsule export identity missing');
  execute(`DELETE FROM resume_capsule_revisions WHERE target_id='${target}'`);
  if (execute(select).length !== 0) throw new Error('Capsule deletion before restore failed');
  runWrangler(['d1', 'execute', database, '--local', '--file', file, '--yes']);
  if (JSON.stringify(execute(select)) !== JSON.stringify(before) || before.length !== 2) {
    throw new Error('Capsule history/payload reconciliation failed');
  }
  return { artifact_file: path.basename(file), sha256: sha256(artifact), versions_restored: 2, full_rows_match: true };
}

async function roundTripReviewReceipts(probeId) {
  const execute=command=>parseJsonOutput(runWrangler(['d1','execute',database,'--local','--command',command,'--json']))?.[0]?.results??[];
  execute("DELETE FROM owner_review_actions WHERE request_id LIKE 'restore-probe:%';DELETE FROM work_item_requests WHERE request_id LIKE 'restore-probe:%'");
  execute("DELETE FROM knowledge_maintenance_reviews WHERE plan_id LIKE 'restore-probe:%';DELETE FROM knowledge_maintenance_plans WHERE plan_id LIKE 'restore-probe:%'");
  const tables=['knowledge_maintenance_reviews','knowledge_maintenance_plans','knowledge_connection_reviews','knowledge_connection_requests','daily_review_receipts','daily_review_receipt_requests','mcp_review_requests'];
  for(const table of tables){
    execute(`DELETE FROM ${table} WHERE ${table==='knowledge_maintenance_plans'?'plan_id':'request_id'} LIKE 'restore-probe:%'`);
    if(Number(execute(`SELECT COUNT(*) AS count FROM ${table}`)[0].count)!==0)throw new Error('Isolated restore DB contains unrelated review data');
  }
  execute("DELETE FROM events WHERE source_type='restore-probe'");
  const eventId=`${probeId}:event`,requestId=`${probeId}:receipt`,runId=`${probeId}:run`;
  execute(`INSERT INTO events(event_id,source_type,source_key,occurred_at,captured_at,summary,payload_json,evidence_basis,sensitivity,status,content_hash,created_at,updated_at)
    VALUES('${eventId}','restore-probe','${eventId}','2026-10-04','2026-10-04','Restore receipt without changing the source','{}','tool_verified','normal','pending','revision:probe','2026-10-04','2026-10-04')`);
  const original=execute(`SELECT * FROM events WHERE event_id='${eventId}'`);
  execute(`INSERT INTO mcp_review_requests(request_id,run_id,actor,fingerprint,scope_json,payload_json,result_json,created_at)
    VALUES('${probeId}:additions','${runId}','restore-probe','hash','{}','{}','{"status":"additions_ready"}','2026-10-04')`);
  execute(`INSERT INTO daily_review_receipt_requests(request_id,run_id,actor,fingerprint,result_json,created_at)
    VALUES('${requestId}','${runId}','restore-probe','hash','{"status":"success"}','2026-10-04')`);
  execute(`INSERT INTO daily_review_receipts(request_id,run_id,batch_id,event_id,event_revision,status,resolution,created_at)
    VALUES('${requestId}','${runId}','batch:probe','${eventId}','revision:probe','processed','no_entity_required','2026-10-04')`);
  const knowledgeId=`${probeId}:knowledge`;
  execute(`INSERT INTO knowledge(knowledge_id,kind,title,statement,content_hash,last_mutation_id,created_at,updated_at)
    VALUES('${knowledgeId}','fact','Restore connection review','An unchanged knowledge source','hash','probe','2026-10-04','2026-10-04')`);
  execute(`INSERT INTO knowledge_connection_requests VALUES('${probeId}:connection','restore-probe','hash','{"ok":true}','2026-10-04')`);
  execute(`INSERT INTO knowledge_connection_reviews VALUES('${probeId}:connection','${knowledgeId}',1,'2026-10-04','no_relation','Reviewed without forcing links','{}','2026-10-04')`);
  execute(`INSERT INTO knowledge_maintenance_plans VALUES('${probeId}:plan','access:restore-probe','plan-hash','input-hash','[]','{}','2026-10-06',1,'completed','2026-10-04')`);
  execute(`INSERT INTO knowledge_maintenance_reviews VALUES('${probeId}:connection','${knowledgeId}',1,'2026-10-05','no_relation','Owner-approved bounded review','{}','2026-10-05','${probeId}:plan')`);
  // The same export/restore must retain markerless historical and atomic rows.
  const atomicId=`${probeId}:atomic`;
  execute(`INSERT INTO mcp_review_requests(request_id,run_id,actor,fingerprint,scope_json,payload_json,result_json,created_at)
    VALUES('${atomicId}','${atomicId}:run','restore-probe','atomic-hash','{}',
    '{"protocol":"atomic-daily-review-1","input":{"additions":[],"outcomes":[]}}','{"ok":true,"status":"noop","applied_count":0,"results":[]}','2026-10-17')`);
  const before=Object.fromEntries(tables.map(table=>[table,execute(`SELECT * FROM ${table} ORDER BY 1,2`)]));
  const artifacts=[];
  for(const table of tables){
    const file=path.join(outputDir,`${table}.sql`);
    runWrangler(['d1','export',database,'--local','--table',table,'--no-schema','--output',file,'--skip-confirmation']);
    artifacts.push({table,file,sha256:sha256(await readFile(file))});
  }
  for(const table of tables)execute(`DELETE FROM ${table}`);
  if(execute(`SELECT status FROM events_with_review_status WHERE event_id='${eventId}'`)[0].status!=='pending')throw new Error('Receipt fallback failed');
  for(const table of ['mcp_review_requests','daily_review_receipt_requests','daily_review_receipts','knowledge_connection_requests','knowledge_connection_reviews','knowledge_maintenance_plans','knowledge_maintenance_reviews']){
    const artifact=artifacts.find(item=>item.table===table);
    runWrangler(['d1','execute',database,'--local','--file',artifact.file,'--yes']);
    if(JSON.stringify(execute(`SELECT * FROM ${table} ORDER BY 1,2`))!==JSON.stringify(before[table]))throw new Error('Review ledger restore reconciliation failed');
  }
  if(execute(`SELECT status FROM events_with_review_status WHERE event_id='${eventId}'`)[0].status!=='processed')throw new Error('Receipt-derived status restore failed');
  if(JSON.stringify(execute(`SELECT * FROM events WHERE event_id='${eventId}'`))!==JSON.stringify(original))throw new Error('Original Event changed during receipt restore');
  if(execute('PRAGMA foreign_key_check').length)throw new Error('Restored receipt foreign keys are invalid');
  return {artifacts:artifacts.map(({table,file,sha256})=>({table,artifact_file:path.basename(file),sha256})),full_rows_match:true,source_event_preserved:true,effective_status_restored:true,atomic_protocol_retained:JSON.parse(execute(`SELECT payload_json FROM mcp_review_requests WHERE request_id='${atomicId}'`)[0].payload_json).protocol==='atomic-daily-review-1'};
}

async function roundTripOwnerReviews(probeId) {
  const execute=command=>parseJsonOutput(runWrangler(['d1','execute',database,'--local','--command',command,'--json']))?.[0]?.results??[];
  const id=`${probeId}:owner`,eventId=`${probeId}:event`,daily=`${probeId}:receipt`;
  execute(`INSERT INTO work_item_requests VALUES('${id}','access:owner','hash','{"saved":true}','2026-10-07');
    INSERT INTO owner_review_actions VALUES('${id}','event','${eventId}',1,'revision:probe','${daily}','defer','needs_review',
    'Owner retained review','{"status":"processed"}','{"status":"needs_review"}',NULL,'access:owner','2026-10-07')`);
  const tables=['work_item_requests','owner_review_actions'];
  const before=Object.fromEntries(tables.map(t=>[t,execute(`SELECT * FROM ${t} ORDER BY 1`)]));
  const original=execute(`SELECT * FROM events WHERE event_id='${eventId}'`);
  const artifacts=[];
  for(const table of tables){
    const file=path.join(outputDir,`${table}.sql`);
    runWrangler(['d1','export',database,'--local','--table',table,'--no-schema','--output',file,'--skip-confirmation']);
    artifacts.push({table,file,sha256:sha256(await readFile(file))});
  }
  execute('DELETE FROM owner_review_actions;DELETE FROM work_item_requests');
  if(execute(`SELECT status FROM events_with_review_status WHERE event_id='${eventId}'`)[0].status!=='processed')throw new Error('Daily receipt fallback lost');
  for(const {file} of artifacts)runWrangler(['d1','execute',database,'--local','--file',file,'--yes']);
  for(const table of tables)if(JSON.stringify(execute(`SELECT * FROM ${table} ORDER BY 1`))!==JSON.stringify(before[table]))throw new Error('Owner review full-row restore mismatch');
  if(execute(`SELECT status FROM events_with_review_status WHERE event_id='${eventId}'`)[0].status!=='needs_review')throw new Error('Owner review status not restored');
  if(JSON.stringify(execute(`SELECT * FROM events WHERE event_id='${eventId}'`))!==JSON.stringify(original))throw new Error('Owner restore changed capture');
  if(execute('PRAGMA foreign_key_check').length)throw new Error('Owner review restore FK invalid');
  return {tables:tables.length,full_rows_match:true,source_event_preserved:true,effective_status_restored:true,
    artifacts:artifacts.map(({table,file,sha256})=>({table,artifact_file:path.basename(file),sha256}))};
}

async function main() {
  await mkdir(outputDir, { recursive: true });

  runWrangler([
    "d1", "migrations", "apply", database,
    "--local"
  ]);

  const probeId = `restore-probe:${randomUUID()}`;
  runWrangler([
    "d1", "execute", database,
    "--local",
    "--command",
    "DELETE FROM system_write_probes"
  ]);
  runWrangler([
    "d1", "execute", database,
    "--local",
    "--command",
    `INSERT INTO system_write_probes (probe_id) VALUES ('${probeId}')`
  ]);

  const sqlFile = path.join(outputDir, "system_write_probes.sql");
  runWrangler([
    "d1", "export", database,
    "--local",
    "--table", "system_write_probes",
    "--no-schema",
    "--output", sqlFile,
    "--skip-confirmation"
  ]);

  const bytes = await readFile(sqlFile);
  const exportSha256 = sha256(bytes);
  if (!bytes.includes(Buffer.from(probeId, "utf8"))) {
    throw new Error("Export artifact does not contain the restore probe identity");
  }

  runWrangler([
    "d1", "execute", database,
    "--local",
    "--command",
    `DELETE FROM system_write_probes WHERE probe_id = '${probeId}'`
  ]);

  const absentRaw = runWrangler([
    "d1", "execute", database,
    "--local",
    "--command",
    `SELECT COUNT(*) AS count FROM system_write_probes WHERE probe_id = '${probeId}'`,
    "--json"
  ]);
  const absent = parseJsonOutput(absentRaw);
  const absentCount = Number(absent?.[0]?.results?.[0]?.count ?? -1);
  if (absentCount !== 0) {
    throw new Error("Probe deletion did not take effect before restore");
  }

  runWrangler([
    "d1", "execute", database,
    "--local",
    "--file", sqlFile,
    "--yes"
  ]);

  const restoredRaw = runWrangler([
    "d1", "execute", database,
    "--local",
    "--command",
    `SELECT probe_id FROM system_write_probes ORDER BY probe_id`,
    "--json"
  ]);
  const restored = parseJsonOutput(restoredRaw);
  const restoredRows = restored?.[0]?.results ?? [];
  const restoredId = restoredRows?.[0]?.probe_id ?? null;
  if (restoredRows.length !== 1 || restoredId !== probeId) {
    throw new Error(
      `Restore reconciliation failed: expected one probe ${probeId}, got ${JSON.stringify(restoredRows)}`
    );
  }

  const capsuleRestore = await roundTripCapsules(probeId);
  const receiptRestore = await roundTripReviewReceipts(probeId);
  const ownerRestore = await roundTripOwnerReviews(probeId);
  const manifest = {
    schema_version: 1,
    kind: "restore_drill",
    status: "success",
    database,
    probe_id: probeId,
    artifact_file: path.basename(sqlFile),
    sha256: exportSha256,
    capsule_restore: capsuleRestore,
    receipt_restore: receiptRestore,
    owner_review_restore: ownerRestore,
    started_and_completed_in_ci: process.env.CI === "1",
    verified: {
      export_contains_probe: true,
      deletion_confirmed: true,
      restore_count_match: true,
      restore_identity_match: true
    },
    completed_at: new Date().toISOString()
  };

  await writeFile(
    path.join(outputDir, "restore-probe-result.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8"
  );

  process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
