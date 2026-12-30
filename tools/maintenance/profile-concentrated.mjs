import {mkdir,writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {createRequire} from 'node:module';
import {unstable_dev} from 'wrangler';
// Reuse the pinned Wrangler/Miniflare development dependency; no runtime package.
const {WebSocket}=createRequire(createRequire(import.meta.resolve('wrangler')).resolve('miniflare'))('ws');

// Synthetic local workerd only. No account, remote binding or production auth.
const root=path.resolve('.resilience-private/concentrated-profile',String(Date.now()));
await mkdir(root,{recursive:true});
const modulePath=relative=>JSON.stringify(path.resolve(relative).replaceAll('\\','/'));
const config=path.join(root,'wrangler.json');
await writeFile(config,JSON.stringify({name:'synthetic-focus-profile',main:'worker.mjs',compatibility_date:'2026-09-29',
 vars:{LOCAL_MEASUREMENT_FIXTURE:'true'},d1_databases:[{binding:'DB',database_name:'synthetic-focus-profile',database_id:'00000000-0000-0000-0000-000000000000',migrations_dir:path.resolve('migrations')}]}));
await writeFile(path.join(root,'worker.mjs'),`
import {ingestEvent} from ${modulePath('src/domain/events.js')};
import {createKnowledge} from ${modulePath('src/domain/knowledge.js')};
import {getKnowledgeMaintenanceContext} from ${modulePath('src/mcp/maintenance-context.js')};
import {previewKnowledgeMaintenance,approveKnowledgeMaintenance,applyKnowledgeMaintenance,getKnowledgeMaintenance} from ${modulePath('src/mcp/knowledge-maintenance.js')};
import {measureD1} from ${modulePath('tools/maintenance/measure-d1.js')};
export default {async fetch(request,env){
 if(env.LOCAL_MEASUREMENT_FIXTURE!=='true')return new Response('Local synthetic fixture only',{status:403});
 const action=new URL(request.url).pathname.slice(1),input=await request.json(),at='2026-10-30T00:00:00.000Z',actor='access:synthetic-profile';
 if(action==='seed'){for(let i=input.start;i<Math.min(input.start+10,90);i++){
  await ingestEvent(env.DB,{event_id:'event:profile-'+i,source_type:'test',source_key:'profile-'+i,summary:'Synthetic source with timing and explicit uncertainty.',evidence_basis:'user_explicit',status:'processed'});
  await createKnowledge(env.DB,{knowledge_id:'knowledge:profile-'+i,kind:'fact',title:'Synthetic '+i,statement:'Synthetic condition '+i,status:'active',source_event_ids:['event:profile-'+i]});
 }await env.DB.prepare("UPDATE knowledge_sources SET created_at='2026-10-01'").run();return Response.json({ok:true})}
 const functions={context:getKnowledgeMaintenanceContext,preview:previewKnowledgeMaintenance,approve:approveKnowledgeMaintenance,apply:applyKnowledgeMaintenance,read:getKnowledgeMaintenance};
 if(!functions[action])return new Response('Unknown fixture operation',{status:404});
 const measured=measureD1(env.DB);try{return Response.json({result:await functions[action](measured.db,input,actor,at),usage:measured.usage})}
 catch(e){return Response.json({error:{code:e.code,message:e.message}},{status:400})}
}};
`);
const migrated=spawnSync(process.execPath,[path.resolve('node_modules/wrangler/bin/wrangler.js'),'d1','migrations','apply','synthetic-focus-profile','--local','--config',config,'--persist-to',path.join(root,'state')],{encoding:'utf8',windowsHide:true});
if(migrated.status!==0)throw new Error(`Local migration failed: ${migrated.stderr}`);
const dev=await unstable_dev(path.join(root,'worker.mjs'),{config,ip:'127.0.0.1',port:0,local:true,persist:true,persistTo:path.join(root,'state'),inspectorPort:18979,logLevel:'error',experimental:{disableExperimentalWarning:true,showInteractiveDevSession:false}});
let ws;
try {
 const targets=await (await fetch('http://127.0.0.1:18979/json/list')).json();
 const target=targets.find(t=>t.webSocketDebuggerUrl&&t.title.includes('synthetic-focus-profile'))??targets.find(t=>t.webSocketDebuggerUrl);
 if(!target)throw new Error('Local workerd inspector is unavailable');
 const inspectorUrl=new URL(target.webSocketDebuggerUrl);inspectorUrl.hostname='127.0.0.1';
 console.log('Local inspector target:',inspectorUrl.href);
 ws=new WebSocket(inspectorUrl.href,{origin:'http://localhost'});await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);ws.once('unexpected-response',(_request,response)=>reject(new Error(`Local inspector handshake rejected: HTTP ${response.statusCode}`)))});
 let seq=0;const pending=new Map();ws.addEventListener('message',event=>{const msg=JSON.parse(event.data);if(msg.id&&pending.has(msg.id)){const {resolve,reject,timer}=pending.get(msg.id);pending.delete(msg.id);clearTimeout(timer);msg.error?reject(new Error(JSON.stringify(msg.error))):resolve(msg.result)}});
 const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(new Error(`Local inspector timeout: ${method}`))},15000);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}))});
 await send('Profiler.enable');await send('Profiler.setSamplingInterval',{interval:100});
 const post=async(action,input)=>{const response=await dev.fetch('/'+action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});const body=await response.json();if(!response.ok)throw new Error(JSON.stringify(body));return body};
 for(let start=0;start<90;start+=10)await post('seed',{start});
 await post('context',{limit:1}); // Warm local module and transport; not billed production startup evidence.
 const measurements=[];
 async function measured(action,input){
  await send('Profiler.start');const start=performance.now(),output=await post(action,input),wall_ms=performance.now()-start;
  const {profile}=await send('Profiler.stop'),names=new Map(profile.nodes.map(n=>[n.id,n.callFrame.functionName]));
  let active_us=0,idle_us=0;const functions=new Map();for(let i=0;i<(profile.samples??[]).length;i++){const dt=profile.timeDeltas?.[i]??0,name=names.get(profile.samples[i]);if(['(idle)','(root)'].includes(name))idle_us+=dt;else active_us+=dt;functions.set(name,(functions.get(name)??0)+dt/1000)}
  measurements.push({action,wall_ms,sampled_active_ms:active_us/1000,sampled_idle_ms:idle_us/1000,samples:profile.samples?.length??0,top_functions_ms:Object.fromEntries([...functions].sort((a,b)=>b[1]-a[1]).slice(0,12)),usage:output.usage});
  return output.result;
 }
 const review_tokens={};for(let start=0;start<90;start+=10){const context=await measured('context',{knowledge_ids:Array.from({length:10},(_,j)=>'knowledge:profile-'+(start+j))});for(const k of context.items)review_tokens[k.knowledge_id]=k.review_token;}
 const proposal={mode:'concentrated',expires_at:'2026-11-01T00:00:00.000Z',review_tokens,decisions:Array.from({length:90},(_,i)=>({knowledge_id:'knowledge:profile-'+i,outcome:'related',reason:'Synthetic context and counter-evidence compared.',links:[{target_id:'knowledge:profile-'+((i+1)%90),relation_type:'related_to'}]}))};
 const preview=await measured('preview',proposal),approved=await measured('approve',{...proposal,plan_hash:preview.plan_hash,request_id:'synthetic:profile-approval'});
 for(let i=0;i<30;i++)await measured('apply',{plan_id:approved.plan_id,request_id:'synthetic:profile-apply-'+i});
 const result=await measured('read',{plan_id:approved.plan_id,verify:true});if(result.verification.status!=='matched')throw new Error('Local profile readback mismatch');
 const report={environment:'local workerd V8 sampling, synthetic core handlers',focals:90,links:90,transactions:30,measurements,verification:result.verification,
  production_cpu_verified:false,limitations:'Different local CPU; sampling overhead/noise; excludes Access, MCP SDK and production transport/background load. Not Cloudflare billing evidence.'};
 await writeFile(path.join(root,'measurement.json'),JSON.stringify(report,null,2));
 const phases=Object.fromEntries([...new Set(measurements.map(m=>m.action))].map(action=>{const rows=measurements.filter(m=>m.action===action);return [action,{requests:rows.length,max_sampled_active_ms:Math.max(...rows.map(r=>r.sampled_active_ms)),total_sampled_active_ms:rows.reduce((n,r)=>n+r.sampled_active_ms,0)}]}));
 console.log(JSON.stringify({file:path.join(root,'measurement.json'),phases,verification:result.verification.status,production_cpu_verified:false},null,2));
} finally {ws?.close();await dev.stop()}
