// SQL round trip of additive tables in the isolated disposable local probe only.
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {runWrangler} from './wrangler-cli.mjs';
const root=process.cwd(),config='tools/resilience/wrangler.work-items-restore-probe.jsonc',database='personal-context-work-items-restore-probe';
const output=path.join(root,'.resilience-private','work-items-restore');await mkdir(output,{recursive:true});
const run=args=>runWrangler([...args,'--config',config],root);
const rows=sql=>{const text=run(['d1','execute',database,'--local','--command',sql,'--json']);return JSON.parse(text.slice(text.indexOf('[')))[0].results;};
const tables=['engineering_issue_sync','engineering_issue_cache','work_item_links','work_item_requests','task_situation_revisions','task_evidence_refs','external_reflection_outbox','cognitive_notices'];
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
run(['d1','migrations','apply',database,'--local']);
// Preserve every unrelated domain row. This fixture is in the probe database.
run(['d1','execute',database,'--local','--command',`
INSERT OR IGNORE INTO events VALUES('event:work-restore','restore','work-restore',NULL,'2026-10-07','Fixture source','{}','tool_verified','normal','processed','hash','2026-10-07','2026-10-07');
INSERT OR IGNORE INTO tasks VALUES('task:work-restore','Fixture task',NULL,'done',NULL,NULL,NULL,'event:work-restore','normal','hash',2,'mutation:restore','2026-10-07','2026-10-07','2026-10-07');
INSERT OR IGNORE INTO relations VALUES('relation:work-restore','event','event:work-restore','related','task','task:work-restore','explicit','confirmed','confirmed','event:work-restore','normal','hash',1,'mutation:restore','2026-10-07','2026-10-07');
INSERT OR IGNORE INTO engineering_issue_sync(repository,generation,last_success_at,status) VALUES('example-owner/memory-demo','restore','2026-10-07','complete');
INSERT OR IGNORE INTO engineering_issue_cache VALUES('example-owner/memory-demo','restore','40',40,'Fixture issue','open','https://github.com/example-owner/memory-demo/issues/40','[]',NULL,'2026-10-07','2026-10-07','available');
INSERT OR IGNORE INTO work_item_links VALUES('link:work-restore','task','task:work-restore','github_issue','40','same_case',1,2,'Explicit case','2026-10-07');
INSERT OR IGNORE INTO work_item_requests VALUES('request:work-restore','access:restore','hash','{"saved":true}','2026-10-07');
INSERT OR IGNORE INTO task_situation_revisions VALUES('request:work-restore','task:work-restore',1,2,'Passed','Owner QA','[]','access:restore','2026-10-07');
INSERT OR IGNORE INTO task_evidence_refs VALUES('task:work-restore','acceptance','acceptance:fixture',1,'{"note":"verified"}','request:work-restore','2026-10-07');
INSERT OR IGNORE INTO external_reflection_outbox VALUES('outbox:work-restore','task:work-restore','example-owner/memory-demo','40','close','pending','[]','2026-10-07',NULL,'request:work-restore');
INSERT OR IGNORE INTO cognitive_notices VALUES('notice:work-restore','2026-10-07','relation:work-restore',1,'Retained candidate','assistant_proposal','2026-10-07','{}');`,'--yes']);
const domain=['events','tasks','knowledge','relations','insights'];
const beforeDomain=Object.fromEntries(domain.map(t=>[t,hash(rows(`SELECT * FROM ${t} ORDER BY 1,2`))]));
const before=Object.fromEntries(tables.map(t=>[t,rows(`SELECT * FROM ${t} ORDER BY 1,2`)]));
const artifacts=[];
for(const table of tables){const file=path.join(output,table+'.sql');run(['d1','export',database,'--local','--table',table,'--no-schema','--output',file,'--skip-confirmation']);artifacts.push({table,file,sha256:createHash('sha256').update(await readFile(file)).digest('hex')});}
const order=['cognitive_notices','external_reflection_outbox','task_evidence_refs','task_situation_revisions','work_item_requests','work_item_links','engineering_issue_cache','engineering_issue_sync'];
run(['d1','execute',database,'--local','--command',order.map(t=>`DELETE FROM ${t};`).join('\n'),'--yes']);
for(const table of [...order].reverse())run(['d1','execute',database,'--local','--file',artifacts.find(a=>a.table===table).file,'--yes']);
for(const t of tables)if(JSON.stringify(rows(`SELECT * FROM ${t} ORDER BY 1,2`))!==JSON.stringify(before[t]))throw Error('Restore mismatch: '+t);
for(const t of domain)if(hash(rows(`SELECT * FROM ${t} ORDER BY 1,2`))!==beforeDomain[t])throw Error('Domain changed: '+t);
if(rows('PRAGMA foreign_key_check').length)throw Error('Foreign key violations');
const result={status:'verified',tables:artifacts.map(({table,sha256})=>({table,sha256,rows:before[table].length})),domain_preserved:true,foreign_key_violations:0};
await writeFile(path.join(output,'manifest.json'),JSON.stringify(result,null,2)+'\n');
process.stdout.write(JSON.stringify(result)+'\n');
