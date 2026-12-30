import test,{before,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import {ingestEvent} from '../src/domain/events.js';
import {createKnowledge} from '../src/domain/knowledge.js';
import {createRelation} from '../src/domain/relations.js';
import {getKnowledgeConnectionReview,commitKnowledgeConnectionReview} from '../src/mcp/knowledge-connections.js';
import {previewKnowledgeMaintenance,approveKnowledgeMaintenance,applyKnowledgeMaintenance,getKnowledgeMaintenance} from '../src/mcp/knowledge-maintenance.js';
import {connectionPolicy} from '../src/mcp/connection-policy.js';
import {guardedDatabase} from '../src/runtime/cost-guard.js';
import {getInspectionStatus} from '../src/inspection/service.js';
const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env;const actor='access:owner',at='2026-10-29T00:00:00.000Z',expiry='2026-11-01T00:00:00.000Z';
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB});
after(async()=>harness.close());
beforeEach(async()=>{await db.batch(['knowledge_maintenance_reviews','knowledge_maintenance_plans','inspection_events','knowledge_connection_reviews','knowledge_connection_requests','mcp_scope_assertions','relations','knowledge_sources','knowledge_revisions','knowledge','events'].map(t=>db.prepare(`DELETE FROM ${t}`)))});
async function knowledge(id,sensitivity='normal') {
 await ingestEvent(db,{event_id:`event:${id}`,source_type:'test',source_key:id,summary:'練習と経験',evidence_basis:'user_explicit',sensitivity,status:'processed'});
 await createKnowledge(db,{knowledge_id:`knowledge:${id}`,kind:'fact',title:`練習 ${id}`,statement:'練習の経験を整理する',status:'active',source_event_ids:[`event:${id}`],sensitivity});
 await db.prepare("UPDATE knowledge_sources SET created_at='2026-10-01' WHERE knowledge_id=?1").bind(`knowledge:${id}`).run();
}
const decision=(id,links=[])=>({knowledge_id:`knowledge:${id}`,outcome:links.length?'related':'no_relation',reason:'Compared meaning, scope, time and retained sources',links});
async function approve(decisions,request='approval:test') {
 const proposal={expires_at:expiry,decisions};const preview=await previewKnowledgeMaintenance(db,proposal,actor,at);
 const input={...proposal,request_id:request,plan_hash:preview.plan_hash};
 return {proposal,preview,input,plan:await approveKnowledgeMaintenance(db,input,actor,at)};
}
const rejects=(promise,code)=>assert.rejects(promise,e=>e.code===code);
async function n(table){return (await db.prepare(`SELECT count(*) n FROM ${table}`).first()).n}

test('expanded daily allowance shares twelve across actors in transactions of three',async()=>{
 for(let i=0;i<13;i++)await knowledge(String(i));const policy={KNOWLEDGE_CONNECTION_DAILY_LIMIT:'12'};
 for(let i=0;i<4;i++) {
  const client=`mcp:client${i%2}`,review=await getKnowledgeConnectionReview(db,client,at,policy);
  assert.equal(review.focals.length,3);assert.equal(review.remaining_today,12-i*3);
  await commitKnowledgeConnectionReview(db,{request_id:review.request_id,review_id:review.review_id,decisions:review.focals.map(k=>decision(k.knowledge_id.slice(10)))},client,at,policy);
 }
 const done=await getKnowledgeConnectionReview(db,'mcp:other',at,policy);
 assert.equal(done.remaining_today,0);assert.equal(done.empty_reason,'daily_limit_reached');assert.equal(await n('knowledge_connection_reviews'),12);
 for(const value of ['0','31','3.5','NaN'])assert.throws(()=>connectionPolicy({KNOWLEDGE_CONNECTION_DAILY_LIMIT:value}),e=>e.code==='connection_policy_invalid');
});
test('owner preview is read-only, approval pins input, apply preserves Knowledge and inferred evidence',async()=>{
 await knowledge('a');await knowledge('b','sensitive');
 const d=decision('a',[{target_id:'knowledge:b',relation_type:'related_to'}]);
 const p=await approve([d]);
 assert.equal(await n('relations'),0);assert.equal(await n('knowledge_maintenance_reviews'),0);
 assert.equal((await approveKnowledgeMaintenance(db,p.input,actor,at)).duplicate,true);
 await rejects(approveKnowledgeMaintenance(db,{...p.input,decisions:[{...d,reason:'Changed'}]},actor,at),'idempotency_conflict');
 const input={plan_id:p.plan.plan_id,request_id:'apply:one'};
 const applied=await applyKnowledgeMaintenance(db,input,actor,at);
 assert.equal(applied.applied_count,1);assert.equal(applied.status,'completed');
 const r=await db.prepare('SELECT * FROM relations').first();
 assert.equal(r.status,'candidate');assert.equal(r.basis,'inferred');assert.equal(r.sensitivity,'sensitive');assert.equal(r.evidence_event_id,'event:a');
 assert.equal((await db.prepare("SELECT version FROM knowledge WHERE knowledge_id='knowledge:a'").first()).version,1);
 assert.equal(await n('knowledge_connection_reviews'),0);assert.equal(await n('inspection_events'),0);
 assert.equal((await getInspectionStatus(db,{at})).counts.reviewed,1);
 assert.equal((await applyKnowledgeMaintenance(db,input,actor,at)).applied_count,0);
 const receipt=await getKnowledgeMaintenance(db,{apply_request_id:'apply:one'},actor,at);
 assert.equal(receipt.found,true);assert.equal(receipt.result.applied_count,1);
 assert.equal((await getKnowledgeMaintenance(db,{approval_request_id:p.input.request_id},actor,at)).status,'completed');
});
test('unknown fields, restricted/foreign endpoints, expiry and delegated credentials cannot authorize maintenance',async()=>{
 await knowledge('a');await knowledge('b','restricted');const proposal={expires_at:expiry,decisions:[decision('a')]};
 await rejects(previewKnowledgeMaintenance(db,proposal,'access-mcp:owner',at),'owner_required');
 await rejects(previewKnowledgeMaintenance(db,{...proposal,sql:'SELECT 1'},actor,at),'validation_error');
 await rejects(previewKnowledgeMaintenance(db,{...proposal,decisions:[decision('a',[{target_id:'knowledge:b',relation_type:'related_to'}])]},actor,at),'context_target_forbidden');
 await rejects(previewKnowledgeMaintenance(db,{...proposal,expires_at:'2026-12-01T00:00:00Z'},actor,at),'maintenance_expiry_invalid');
 const p=await approve([decision('a')]);
 await rejects(applyKnowledgeMaintenance(db,{plan_id:p.plan.plan_id,request_id:'apply:expired'},actor,'2026-11-02T00:00:00Z'),'maintenance_expired');
 await rejects(getKnowledgeMaintenance(db,{plan_id:p.plan.plan_id},'access:other',at),'maintenance_not_found');
 assert.equal(await n('knowledge_maintenance_reviews'),0);
});
test('source revision racing inside apply rolls back receipts, relation and plan progress',async()=>{
 await knowledge('a');await knowledge('b');const p=await approve([decision('a',[{target_id:'knowledge:b',relation_type:'supports'}])]);
 const raced={prepare:db.prepare.bind(db),batch:async statements=>{await db.prepare("UPDATE events SET content_hash='changed' WHERE event_id='event:b'").run();return db.batch(statements)}};
 await rejects(applyKnowledgeMaintenance(raced,{plan_id:p.plan.plan_id,request_id:'apply:race'},actor,at),'connection_review_conflict');
 assert.equal(await n('relations'),0);assert.equal(await n('knowledge_connection_requests'),0);assert.equal(await n('knowledge_maintenance_reviews'),0);
 assert.equal((await getKnowledgeMaintenance(db,{plan_id:p.plan.plan_id},actor,at)).reviewed,0);
});
test('rejected historical aliases and concurrent pair inserts cannot be resurrected',async()=>{
 await knowledge('a');await knowledge('b');const proposal={expires_at:expiry,decisions:[decision('a',[{target_id:'knowledge:b',relation_type:'related_to'}])]};
 const preview=await previewKnowledgeMaintenance(db,proposal,actor,at);
 await createRelation(db,{relation_id:'relation:old',source_type:'knowledge',source_id:'knowledge:b',target_type:'knowledge',target_id:'knowledge:a',relation_type:'related',status:'rejected'});
 await rejects(approveKnowledgeMaintenance(db,{...proposal,plan_hash:preview.plan_hash,request_id:'approval:old'},actor,at),'existing_relation');
 assert.equal(await n('knowledge_maintenance_plans'),0);
});
test('two concurrent applies cannot consume the same approved chunk twice',async()=>{
 await knowledge('a');const p=await approve([decision('a')]);
 const results=await Promise.allSettled(['one','two'].map(x=>applyKnowledgeMaintenance(db,{plan_id:p.plan.plan_id,request_id:`apply:${x}`},actor,at)));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(await n('knowledge_maintenance_reviews'),1);assert.equal(await n('knowledge_connection_requests'),1);
});
test('maintenance shares a thirty-focal daily cap across plans and continues next day',async()=>{
 for(let i=0;i<31;i++)await knowledge(String(i));const p=await approve(Array.from({length:31},(_,i)=>decision(String(i))));
 for(let i=0;i<10;i++)assert.equal((await applyKnowledgeMaintenance(db,{plan_id:p.plan.plan_id,request_id:`apply:batch${i}`},actor,at)).reviewed,3);
 await rejects(applyKnowledgeMaintenance(db,{plan_id:p.plan.plan_id,request_id:'apply:over'},actor,at),'maintenance_daily_limit_reached');
 assert.equal((await applyKnowledgeMaintenance(db,{plan_id:p.plan.plan_id,request_id:'apply:tomorrow'},actor,'2026-10-30T00:00:00Z')).status,'completed');
 assert.equal(await n('knowledge_connection_reviews'),0);assert.equal(await n('knowledge_maintenance_reviews'),31);
});
test('daily and maintenance race on the same focal rejects daily without partial receipts',async()=>{
 await knowledge('a');const p=await approve([decision('a')]);const review=await getKnowledgeConnectionReview(db,'mcp:daily',at);
 const raced={prepare:db.prepare.bind(db),batch:async statements=>{await applyKnowledgeMaintenance(db,{plan_id:p.plan.plan_id,request_id:'apply:before-daily'},actor,at);return db.batch(statements)}};
 await rejects(commitKnowledgeConnectionReview(raced,{request_id:review.request_id,review_id:review.review_id,decisions:[decision('a')]},'mcp:daily',at),'connection_review_conflict');
 assert.equal(await n('knowledge_connection_reviews'),0);assert.equal(await n('knowledge_maintenance_reviews'),1);assert.equal(await n('inspection_events'),0);
});
test('cancel preserves history and emergency stop blocks approvals',async()=>{
 await knowledge('a');const p=await approve([decision('a')]);
 const readonly=guardedDatabase(db,{readOnly:true});
 await rejects(applyKnowledgeMaintenance(readonly,{plan_id:p.plan.plan_id,request_id:'apply:stop'},actor,at),'emergency_read_only');
 const result=await applyKnowledgeMaintenance(db,{plan_id:p.plan.plan_id,request_id:'apply:cancel',action:'cancel'},actor,at);
 assert.equal(result.status,'cancelled');assert.equal(result.applied_count,0);assert.equal(await n('knowledge_maintenance_plans'),1);assert.equal(await n('knowledge_maintenance_reviews'),0);
});
test('owner tools are absent from delegated discovery and Dashboard rejects cross-origin writes',async()=>{
 const c=new Client({name:'maintenance-test',version:'1'},{versionNegotiation:{mode:'auto'}});
 await c.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{fetch:(input,init)=>workerModule.fetch(new Request(input,init),{...env,ACCESS_POLICY_AUD:'owner-audience',ACCESS_MCP_POLICY_AUD:'daily-audience'},
  {access:{aud:'daily-audience',getIdentity:async()=>({email:'owner@test.invalid'})}})}));
 try{assert.equal((await c.listTools()).tools.some(t=>t.name.includes('maintenance')),false)}finally{await c.close()}
 const response=await workerModule.fetch(new Request('https://test.invalid/api/v1/dashboard/knowledge-maintenance/approve',{method:'POST',headers:{'content-type':'application/json',origin:'https://evil.invalid'},body:'{}'}),env,
  {access:{aud:'personal-context-local',getIdentity:async()=>({email:'owner@test.invalid'})}});
 assert.equal(response.status,403);
});

test('owner SDK can preview, approve, apply and read the exact original maintenance result',async()=>{
 await knowledge('a');
 const c=new Client({name:'maintenance-owner',version:'1'},{versionNegotiation:{mode:'auto'}});
 await c.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{fetch:(input,init)=>workerModule.fetch(new Request(input,init),env,
  {access:{aud:'personal-context-local',getIdentity:async()=>({email:'owner@test.invalid'})}})}));
 try {
  const tools=(await c.listTools()).tools;assert.equal(tools.filter(t=>t.name.includes('maintenance')).length,5);
  // SDK handlers use the real clock; only direct domain tests inject `at`.
  const proposal={expires_at:new Date(Date.now()+3*86400000).toISOString(),decisions:[decision('a')]};
  const preview=await c.callTool({name:'preview_knowledge_connection_maintenance',arguments:proposal});assert.equal(preview.isError,undefined);
  const approved=await c.callTool({name:'approve_knowledge_connection_maintenance',arguments:{...proposal,request_id:'sdk:approve',plan_hash:preview.structuredContent.plan_hash}});assert.equal(approved.isError,undefined);
  const applied=await c.callTool({name:'apply_knowledge_connection_maintenance',arguments:{plan_id:approved.structuredContent.plan_id,request_id:'sdk:apply'}});assert.equal(applied.structuredContent.status,'completed');
  const result=await c.callTool({name:'get_knowledge_connection_maintenance',arguments:{apply_request_id:'sdk:apply'}});assert.equal(result.structuredContent.result.reviewed,1);
 } finally {await c.close()}
});
