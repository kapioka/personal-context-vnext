// Local disposable restore-probe database only; never connects to production.
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {runWrangler} from './wrangler-cli.mjs';
const root=process.cwd(),config='tools/resilience/wrangler.restore-probe.jsonc',database='personal-context-restore-probe';
const output=path.join(root,'.resilience-private','inspection-restore-probe');await mkdir(output,{recursive:true});
const run=args=>runWrangler([...args,'--config',config],root);
// CLI JSON may have notices before its array. Read only the actual structured result.
function readRows(sql){const result=run(['d1','execute',database,'--local','--command',sql,'--json']);return JSON.parse(result.slice(result.indexOf('[')))[0].results;}
run(['d1','migrations','apply',database,'--local']);
const deletion=['inspection_actions','inspection_issues','inspection_events','inspection_monitor'];
run(['d1','execute',database,'--local','--command',deletion.map(t=>`DELETE FROM ${t};`).join('\n'),'--yes']);
run(['d1','execute',database,'--local','--command',`
INSERT INTO inspection_events VALUES('inspection:restore','restore-probe','hash','2026-10-04','failed','client_report',0,'context_unavailable','2026-10-04T00:00:00Z');
INSERT INTO inspection_issues VALUES('inspection:connection_failed','connection_failed','acknowledged','{}','2026-10-04','2026-10-04',NULL,2);
INSERT INTO inspection_actions VALUES('inspection:restore:action','inspection:connection_failed','restore-probe','hash','acknowledge','Checked without resolving','2026-10-04');
INSERT INTO inspection_monitor VALUES(1,'2026-10-04','2026-10-04');`,'--yes']);
const artifacts=[];
for(const table of deletion){
  const before=readRows(`SELECT * FROM ${table} ORDER BY 1`),file=path.join(output,table+'.sql');
  run(['d1','export',database,'--local','--table',table,'--no-schema','--output',file,'--skip-confirmation']);
  artifacts.push({table,before,file,sha256:createHash('sha256').update(await readFile(file)).digest('hex')});
}
run(['d1','execute',database,'--local','--command',deletion.map(t=>`DELETE FROM ${t};`).join('\n'),'--yes']);
for(const table of [...deletion].reverse()){
  const artifact=artifacts.find(a=>a.table===table);run(['d1','execute',database,'--local','--file',artifact.file,'--yes']);
  if(JSON.stringify(readRows(`SELECT * FROM ${table} ORDER BY 1`))!==JSON.stringify(artifact.before))throw new Error('Inspection restore mismatch: '+table);
}
await writeFile(path.join(output,'manifest.json'),JSON.stringify({status:'verified',tables:artifacts.map(({table,sha256})=>({table,sha256}))},null,2)+'\n');
process.stdout.write('Inspection SQL export/restore: 4 tables verified\n');
