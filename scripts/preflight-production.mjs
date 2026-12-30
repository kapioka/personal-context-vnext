import fs from 'node:fs';import {pathToFileURL} from 'node:url';
const placeholders=x=>typeof x!=='string'||/^REPLACE|^0+$/.test(x);
const reId=/^[a-f0-9]{32}$/i, uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, aud=/^[a-f0-9]{64}$/i;
export function validateProduction(c){
 const e=[];const v=c?.vars??{};const bad=(b,msg)=>{if(b)e.push(msg)};
 bad(!c||typeof c!=='object','Invalid configuration');
 bad(!c?.name||!/^[a-z0-9][a-z0-9-]{2,62}$/.test(c.name)||/local|your-instance/.test(c.name),'Set a distinct production Worker name');
 bad(!reId.test(c?.account_id??'')||placeholders(c?.account_id),'Set your own account ID');
 bad(v.APP_ENV!=='production','APP_ENV must be production');
 bad(!!c?.access?.dev,'Local Access identity must never be present in production');
 let team;try{team=new URL(v.ACCESS_TEAM_DOMAIN)}catch{};
 bad(!team||team.protocol!=='https:'||team.username||team.password||team.pathname!=='/'||team.search||team.hash||!/^([a-z0-9-]+)\.cloudflareaccess\.com$/.test(team.hostname),'Set your own HTTPS Access team origin');
 const audiences=[v.ACCESS_POLICY_AUD,v.ACCESS_MCP_POLICY_AUD,v.ACCESS_MUSE_POLICY_AUD].filter(x=>x!==undefined);
 bad(!aud.test(v.ACCESS_POLICY_AUD??'')||audiences.some(x=>!aud.test(x)||placeholders(x))||new Set(audiences).size!==audiences.length,'Set a real owner audience; optional MCP and Muse audiences must be valid and distinct');
 bad(v.MUSE_CAPTURE_ENABLED==='true'&&!v.ACCESS_MUSE_POLICY_AUD,'Muse capture requires a separate Muse audience');
 const d=c?.d1_databases??[];
 bad(d.length!==1||d[0]?.binding!=='DB'||!uuid.test(d[0]?.database_id??'')||d[0]?.database_id==='00000000-0000-4000-8000-000000000000'||placeholders(d[0]?.database_name)||/local|fixture|probe/.test(d[0]?.database_name??''),'Set a new dedicated D1 database; local/test database is forbidden');
 bad(c?.main!=='./src/index.js'||c?.assets?.binding!=='ASSETS'||c?.assets?.directory!=='./public'||c?.assets?.run_worker_first!==true,'Asset requests must run through the authenticated Worker');
 bad(c?.preview_urls!==false,'Disable preview URLs');
 bad(c?.observability?.logs?.invocation_logs!==false,'Automatic invocation logging must be disabled');
 bad(v.EMERGENCY_READ_ONLY!=='true'||v.CRON_DISABLED!=='true','Initial production setup must remain read-only with cron disabled');
 bad((c?.triggers?.crons??[]).length!==0,'No cron until the owner completes acceptance tests');
 bad(c?.workers_dev!==true&&!c?.routes?.length,'Configure an Access-protected route or explicitly choose workers.dev; verify Access before deploy');
 return e;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const file=process.argv[2]??'wrangler.production.local.jsonc';try{const c=JSON.parse(fs.readFileSync(file,'utf8'));const errors=validateProduction(c);if(errors.length){console.error(errors.join('\n'));process.exitCode=1;}else console.log('Static preflight passed; verify Access policies and target account/database independently before deployment.');}catch{console.error('Production config missing or invalid JSON. Copy the example and supply your own configuration.');process.exitCode=1;}}
