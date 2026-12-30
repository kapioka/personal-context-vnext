import test,{before,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {createTestHarness} from 'wrangler';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import {ingestEvent} from '../src/domain/events.js';
import {createKnowledge} from '../src/domain/knowledge.js';
import {createRelation} from '../src/domain/relations.js';
import {stableJson,sha256Hex} from '../src/domain/utils.js';
import {getKnowledgeMaintenanceContext} from '../src/mcp/maintenance-context.js';
import {previewKnowledgeMaintenance,approveKnowledgeMaintenance,applyKnowledgeMaintenance,getKnowledgeMaintenance} from '../src/mcp/knowledge-maintenance.js';
import {getKnowledgeConnectionReview} from '../src/mcp/knowledge-connections.js';
import {measureD1} from '../tools/maintenance/measure-d1.js';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env;const actor='access:synthetic-owner',at='2026-10-30T00:00:00.000Z',expiry='2026-11-01T00:00:00.000Z';
const bytes=v=>new TextEncoder().encode(JSON.stringify(v)).length;
const kid=i=>`knowledge:synthetic-focus-${String(i).padStart(3,'0')}`;
const eid=i=>`event:synthetic-focus-${String(i).padStart(3,'0')}`;
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB});
after(async()=>harness.close());
beforeEach(async()=>{await db.batch(['inspection_actions','inspection_issues','knowledge_maintenance_reviews','knowledge_maintenance_plans','inspection_events','knowledge_connection_reviews','knowledge_connection_requests','mcp_scope_assertions','relations','knowledge_sources','knowledge_revisions','knowledge','events'].map(t=>db.prepare(`DELETE FROM ${t}`)))});
async function seed(n=2){for(let i=0;i<n;i++){
 await ingestEvent(db,{event_id:eid(i),source_type:'test',source_key:`synthetic-focus-${i}`,summary:'Synthetic source summary; separate meaning, time and conditions.',evidence_basis:'user_explicit',status:'processed',payload:{not_exported:'PRIVATE_PAYLOAD'}});
 await createKnowledge(db,{knowledge_id:kid(i),kind:'fact',title:`Synthetic experience ${i}`,statement:`Synthetic condition ${i}; no real user data.`,status:'active',source_event_ids:[eid(i)]});
 }await db.prepare("UPDATE knowledge_sources SET created_at='2026-10-01'").run();}
const decision=(i,links=[])=>({knowledge_id:kid(i),outcome:links.length?'related':'no_relation',reason:'Compared synthetic subject, timing, conditions and source; inference only.',links});
async function proposal(decisions,database=db){
 const ids=[...new Set(decisions.flatMap(d=>[d.knowledge_id,...d.links.map(l=>l.target_id)]))],review_tokens={};
 for(let i=0;i<ids.length;i+=10){const context=await getKnowledgeMaintenanceContext(database,{knowledge_ids:ids.slice(i,i+10)},actor,at);assert(context.items.every(k=>k.context_complete));for(const k of context.items)review_tokens[k.knowledge_id]=k.review_token;}
 return {mode:'concentrated',expires_at:expiry,decisions,review_tokens};
}
async function approve(p,id='synthetic:approval',database=db){const preview=await previewKnowledgeMaintenance(database,p,actor,at);return {preview,plan:await approveKnowledgeMaintenance(database,{...p,request_id:id,plan_hash:preview.plan_hash},actor,at)}}
const count=async table=>(await db.prepare(`SELECT count(*) n FROM ${table}`).first()).n;
const rejects=(p,code)=>assert.rejects(p,e=>e.code===code);

test('context is owner-only, paged and complete beyond lexical excerpts, without Event payloads',async()=>{
 await seed();await rejects(getKnowledgeMaintenanceContext(db,{},'access-mcp:synthetic',at),'owner_required');
 await db.prepare('UPDATE knowledge SET statement=?1 WHERE knowledge_id=?2').bind('Full statement '.repeat(80),kid(0)).run();
 await db.prepare('UPDATE events SET summary=?1 WHERE event_id=?2').bind('Full source '.repeat(80),eid(0)).run();
 const inventory=await getKnowledgeMaintenanceContext(db,{limit:1},actor,at);assert.equal(inventory.items.length,1);assert.equal(inventory.page.has_more,true);
 const context=await getKnowledgeMaintenanceContext(db,{knowledge_ids:[kid(0)]},actor,at);
 assert(context.items[0].statement.length>600);assert(context.items[0].sources[0].summary.length>200);assert.equal(context.items[0].revisions.length,1);
 assert.equal(context.items[0].context_complete,true);assert.equal(context.items[0].review_token.length,64);assert(!JSON.stringify(context).includes('PRIVATE_PAYLOAD'));
 assert.equal(await count('knowledge_maintenance_plans'),0);assert.equal(context.usage.rows_written,0);
 await rejects(getKnowledgeMaintenanceContext(db,{knowledge_ids:Array(11).fill(kid(0))},actor,at),'validation_error');
});
test('withheld sources/history are explicit and sensitive/restricted contexts are not widened',async()=>{
 await seed();await db.prepare("UPDATE events SET sensitivity='restricted',summary='PRIVATE_RESTRICTED_SOURCE' WHERE event_id=?1").bind(eid(0)).run();
 const result=await getKnowledgeMaintenanceContext(db,{knowledge_ids:[kid(0)]},actor,at);assert.equal(result.items[0].context_complete,false);assert(!JSON.stringify(result).includes('PRIVATE_RESTRICTED_SOURCE'));
 await db.prepare("UPDATE knowledge SET sensitivity='sensitive' WHERE knowledge_id=?1").bind(kid(1)).run();
 await rejects(getKnowledgeMaintenanceContext(db,{knowledge_ids:[kid(1)]},actor,at),'context_target_forbidden');
 assert.equal((await getKnowledgeMaintenanceContext(db,{knowledge_ids:[kid(1)],sensitivity:'sensitive'},actor,at)).items.length,1);
 await db.prepare("UPDATE knowledge SET sensitivity='restricted' WHERE knowledge_id=?1").bind(kid(1)).run();
 await rejects(getKnowledgeMaintenanceContext(db,{knowledge_ids:[kid(1)],sensitivity:'sensitive'},actor,at),'context_target_forbidden');
});
test('concentrated approval requires exact fresh tokens, bounded plan size and explicit owner mode',async()=>{
 await seed();const p=await proposal([decision(0,[{target_id:kid(1),relation_type:'related_to'}])]);
 await rejects(previewKnowledgeMaintenance(db,{...p,review_tokens:undefined},actor,at),'validation_error');
 await rejects(previewKnowledgeMaintenance(db,{...p,review_tokens:{...p.review_tokens,[kid(99)]:'0'.repeat(64)}},actor,at),'connection_review_conflict');
 await rejects(previewKnowledgeMaintenance(db,{...p,decisions:Array.from({length:91},(_,i)=>decision(i))},actor,at),'validation_error');
 await rejects(previewKnowledgeMaintenance(db,p,'access-machine:synthetic',at),'owner_required');
 await db.prepare("UPDATE events SET content_hash='changed' WHERE event_id=?1").bind(eid(1)).run();
 await rejects(previewKnowledgeMaintenance(db,p,actor,at),'connection_review_conflict');assert.equal(await count('knowledge_maintenance_plans'),0);
});
test('legacy modeless proposal hashes and exact approval replay remain compatible',async()=>{
 await seed();const p={expires_at:expiry,decisions:[decision(0)]};const {preview,plan}=await approve(p);
 const row=await db.prepare('SELECT * FROM knowledge_maintenance_plans WHERE plan_id=?1').bind(plan.plan_id).first(),scope=JSON.parse(row.scope_json);
 assert.equal(scope.policy,undefined);assert.equal(preview.mode,'standard');assert.equal(preview.daily_limit,30);
 assert.equal(preview.plan_hash,`maintenance-plan:${await sha256Hex(stableJson({actor,proposal:p,scope}))}`);
 assert.equal((await approveKnowledgeMaintenance(db,{...p,request_id:'synthetic:approval',plan_hash:preview.plan_hash},actor,at)).duplicate,true);
});
for(const [focalCount,linksPerFocal] of [[90,1],[30,5]])test(`${focalCount} focals with ${linksPerFocal} links each apply in small transactions and verify exact saved results`,async()=>{
 await seed(focalCount);const measured=measureD1(db),stages=[],cpuStart=process.cpuUsage();
 async function timed(stage,action){const start=performance.now();const result=await action();stages.push({stage,wall_ms:performance.now()-start});return result}
 const decisions=Array.from({length:focalCount},(_,i)=>decision(i,Array.from({length:linksPerFocal},(_,j)=>({target_id:kid((i+j+1)%focalCount),relation_type:'related_to'}))));
 const p=await timed('context',()=>proposal(decisions,measured.db));assert(bytes(p)<=60*1024);
 if(focalCount===90){const dense={...p,decisions:Array.from({length:90},(_,i)=>decision(i,Array.from({length:5},(_,j)=>({target_id:kid((i+j+1)%90),relation_type:'supports'}))))};
  assert(bytes(dense)<=60*1024);await rejects(previewKnowledgeMaintenance(db,dense,actor,at),'context_budget_exceeded');assert.equal(await count('knowledge_maintenance_plans'),0);}
 const {preview,plan}=await timed('preview_and_approval',()=>approve(p,`synthetic:approval:${linksPerFocal}`,measured.db));
 assert.equal(preview.daily_limit,90);assert.equal(preview.link_count,focalCount*linksPerFocal);
 for(let i=0;i<focalCount/3;i++)assert.equal((await timed('apply',()=>applyKnowledgeMaintenance(measured.db,{plan_id:plan.plan_id,request_id:`synthetic:apply:${linksPerFocal}:${i}`},actor,at))).reviewed,3);
 const result=await timed('verify',()=>getKnowledgeMaintenance(measured.db,{plan_id:plan.plan_id,verify:true},actor,at));
 assert.equal(result.status,'completed');assert.equal(result.remaining_today,90-focalCount);assert.equal(result.verification.status,'matched');assert.equal(result.verification.matched_relations,focalCount*linksPerFocal);
 assert.equal(await count('knowledge_connection_reviews'),0);assert.equal(await count('inspection_events'),0);assert.equal(await count('knowledge_maintenance_reviews'),focalCount);
 assert.equal((await db.prepare('SELECT sum(version) n FROM knowledge').first()).n,focalCount);
 assert.equal((await getKnowledgeConnectionReview(db,'access-mcp:synthetic',at,{KNOWLEDGE_CONNECTION_DAILY_LIMIT:'12'})).remaining_today,12);
 const ordinary=await approve({expires_at:expiry,decisions:[decision(0)]},'synthetic:standard-after');assert.equal(ordinary.preview.daily_limit,30);
 const cpu=process.cpuUsage(cpuStart),measurement={focals:focalCount,links:focalCount*linksPerFocal,proposal_bytes:bytes(p),preview_bytes:bytes(preview),d1:measured.usage,stages,
  node_process_cpu_ms:(cpu.user+cpu.system)/1000,production_worker_cpu_verified:false,note:'Synthetic local D1 meta and Node-side timings only; not Cloudflare billed CPU or account capacity.'};
 assert(measured.usage.rows_read<5_000_000);assert(measured.usage.rows_written<100_000);assert(measured.usage.meta_samples>0);
 await mkdir('.resilience-private/concentrated-measurements',{recursive:true});await writeFile(`.resilience-private/concentrated-measurements/${focalCount}x${linksPerFocal}.json`,JSON.stringify(measurement,null,2));
});
test('shared maintenance ceiling includes standard work; concurrent plans cannot exceed ninety',async()=>{
 await seed(93);
 const previousStandard=await approve({expires_at:expiry,decisions:Array.from({length:30},(_,i)=>decision(i))},'synthetic:previous-standard');
 for(let i=0;i<10;i++)await applyKnowledgeMaintenance(db,{plan_id:previousStandard.plan.plan_id,request_id:`synthetic:previous-standard:${i}`},actor,at);
 const previousFocused=await approve(await proposal(Array.from({length:59},(_,i)=>decision(30+i))),'synthetic:previous-focus');
 for(let i=0;i<20;i++)await applyKnowledgeMaintenance(db,{plan_id:previousFocused.plan.plan_id,request_id:`synthetic:previous-focus:${i}`},actor,at);
 const p=await approve(await proposal([decision(89),decision(90),decision(91)]));
 const standard=await approve({expires_at:expiry,decisions:[decision(92)]},'synthetic:ordinary');
 await rejects(applyKnowledgeMaintenance(db,{plan_id:standard.plan.plan_id,request_id:'synthetic:standard-cap'},actor,at),'maintenance_daily_limit_reached');
 const concurrent=await Promise.allSettled(['a','b'].map(id=>applyKnowledgeMaintenance(db,{plan_id:p.plan.plan_id,request_id:`synthetic:race-${id}`},actor,at)));
 assert.equal(concurrent.filter(r=>r.status==='fulfilled').length,1);assert.equal(await count('knowledge_maintenance_reviews'),90);
});
test('large contexts and dense 90-focal proposals stop at existing byte bounds without approval writes',async()=>{
 await seed();await db.prepare('UPDATE knowledge SET statement=?1').bind('あ'.repeat(12000)).run();
 await rejects(getKnowledgeMaintenanceContext(db,{knowledge_ids:[kid(0),kid(1)]},actor,at),'context_budget_exceeded');
 assert.equal((await getKnowledgeMaintenanceContext(db,{knowledge_ids:[kid(0)]},actor,at)).items.length,1);
 const p={mode:'concentrated',expires_at:expiry,review_tokens:Object.fromEntries(Array.from({length:90},(_,i)=>[kid(i),'0'.repeat(64)])),
  decisions:Array.from({length:90},(_,i)=>({...decision(i,Array.from({length:5},(_,j)=>({target_id:kid((i+j+1)%90),relation_type:'related_to'}))),reason:'Synthetic bounded explanation '.repeat(8)}))};
 assert(bytes(p)>60*1024);await rejects(previewKnowledgeMaintenance(db,p,actor,at),'payload_too_large');assert.equal(await count('knowledge_maintenance_plans'),0);
});
test('concentrated apply retains the atomic source-race guard',async()=>{
 await seed();const {plan}=await approve(await proposal([decision(0,[{target_id:kid(1),relation_type:'supports'}])]));
 const raced={prepare:db.prepare.bind(db),batch:async statements=>{await db.prepare("UPDATE events SET content_hash='raced' WHERE event_id=?1").bind(eid(1)).run();return db.batch(statements)}};
 await rejects(applyKnowledgeMaintenance(raced,{plan_id:plan.plan_id,request_id:'synthetic:raced-apply'},actor,at),'connection_review_conflict');
 assert.equal(await count('relations'),0);assert.equal(await count('knowledge_maintenance_reviews'),0);assert.equal((await getKnowledgeMaintenance(db,{plan_id:plan.plan_id},actor,at)).reviewed,0);
});
test('readback detects candidate/provenance/receipt changes and never repairs them',async()=>{
 await seed();const {plan}=await approve(await proposal([decision(0,[{target_id:kid(1),relation_type:'supports'}])]));
 assert.equal((await getKnowledgeMaintenance(db,{plan_id:plan.plan_id,verify:true},actor,at)).verification.status,'incomplete');
 await applyKnowledgeMaintenance(db,{plan_id:plan.plan_id,request_id:'synthetic:verify'},actor,at);
 await db.prepare("UPDATE relations SET status='confirmed'").run();
 const changed=await getKnowledgeMaintenance(db,{plan_id:plan.plan_id,verify:true},actor,at);assert.equal(changed.verification.status,'mismatch');assert.equal(changed.verification.relation_mismatches,1);
 assert.equal((await db.prepare('SELECT status FROM relations').first()).status,'confirmed');
 await db.prepare("UPDATE relations SET status='candidate'").run();await db.prepare("UPDATE events SET content_hash='changed-after-save' WHERE event_id=?1").bind(eid(1)).run();
 const sourceChanged=await getKnowledgeMaintenance(db,{plan_id:plan.plan_id,verify:true},actor,at);assert.equal(sourceChanged.verification.status,'mismatch');assert.equal(sourceChanged.verification.context_mismatches,1);
});
test('context/readback API is owner-only and context endpoint writes no plan',async()=>{
 await seed();const ownerContext={access:{aud:'personal-context-local',getIdentity:async()=>({email:'owner@test.invalid'})}};
 const request=new Request('https://fixture.invalid/api/v1/dashboard/knowledge-maintenance/context',{method:'POST',headers:{'content-type':'application/json',origin:'https://fixture.invalid'},body:JSON.stringify({knowledge_ids:[kid(0)]})});
 const response=await workerModule.fetch(request,env,ownerContext);assert.equal(response.status,200);assert.equal(await count('knowledge_maintenance_plans'),0);
 const c=new Client({name:'concentrated-context-fixture',version:'1'},{versionNegotiation:{mode:'auto'}});
 await c.connect(new StreamableHTTPClientTransport(new URL('https://fixture.invalid/mcp'),{fetch:(input,init)=>workerModule.fetch(new Request(input,init),env,ownerContext)}));
 try{const context=await c.callTool({name:'get_knowledge_connection_maintenance_context',arguments:{knowledge_ids:[kid(0)]}});assert.equal(context.isError,undefined);assert.equal(context.structuredContent.items[0].sources.length,1)}finally{await c.close()}
});
