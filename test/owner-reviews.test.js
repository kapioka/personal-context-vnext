import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import workerModule from '../src/index.js';
import {getOwnerReview,saveOwnerReview} from '../src/dashboard/owner-reviews.js';
import {ingestEvent,getEvent,transitionEvent} from '../src/domain/events.js';
import {createKnowledge,getKnowledge} from '../src/domain/knowledge.js';
import {listWorkItems} from '../src/dashboard/work-items.js';
import {getDashboardOverview} from '../src/dashboard/service.js';
import {getSafeReviewBatch} from '../src/mcp/safe-review.js';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env,w;
const owner='access:owner@example.invalid';
before(async()=>{await harness.listen();w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB;});
after(async()=>harness.close());
beforeEach(async()=>{
  for(const table of ['owner_review_actions','work_item_requests','knowledge_sources','knowledge_revisions','knowledge','daily_review_receipts','daily_review_receipt_requests','events'])await db.prepare(`DELETE FROM ${table}`).run();
});
async function source(status='needs_review',sensitivity='normal'){
  const result=await ingestEvent(db,{event_id:'event:review:1',source_type:'test',source_key:'review:1',summary:'Unconfirmed original',payload:{project:'review-case',details:{cue:'original'}},evidence_basis:'assistant_inference',status,sensitivity});
  return {...result.event,content_hash:(await db.prepare('SELECT content_hash FROM events WHERE event_id=?1').bind(result.event.event_id).first()).content_hash};
}
async function knowledge(kind='preference',sensitivity='normal'){
  await source('processed',sensitivity);
  return (await createKnowledge(db,{knowledge_id:'knowledge:review:1',kind,title:'Proposed preference',statement:'An inferred preference, not yet approved.',status:'needs_review',confidence:'tentative',sensitivity,source_event_ids:['event:review:1']})).knowledge;
}
async function input(type='knowledge',action='approve',overrides={}){
  const id=type==='knowledge'?'knowledge:review:1':'event:review:1',read=await getOwnerReview(db,type,id);
  return {request_id:'review:'+crypto.randomUUID(),source_type:type,source_id:id,expected_revision:read.revision,expected_status:read.item.status,expected_review_version:read.review_version,action,reason:'I checked the source and confirmed the content.',...overrides};
}
async function daily(event,status='needs_review'){
  const request='daily:review:'+crypto.randomUUID(),run='run:'+crypto.randomUUID();
  await db.batch([
    db.prepare('INSERT INTO daily_review_receipt_requests VALUES(?1,?2,?3,?4,?5,?6)').bind(request,run,'access-mcp:daily','hash','{}',new Date().toISOString()),
    db.prepare('INSERT INTO daily_review_receipts VALUES(?1,?2,?3,?4,?5,?6,?7,?8)').bind(request,run,'batch:1',event.event_id,event.content_hash,status,'deferred',new Date().toISOString())
  ]);
  return request;
}

test('approval activates inferred user-owned Knowledge only with an atomic explicit owner source and revision',async()=>{
  await knowledge();const original=await db.prepare('SELECT * FROM events WHERE event_id=?1').bind('event:review:1').first();
  const request=await input();delete request.reason;
  const saved=await saveOwnerReview(db,request,owner);
  assert.equal(saved.readback.item.status,'active');assert.equal(saved.readback.item.confidence,'confirmed');assert.equal(saved.readback.item.version,2);
  assert.equal(saved.readback.history[0].before.status,'needs_review');assert.equal(saved.readback.history[0].after.status,'active');
  assert.equal(saved.readback.history[0].actor,owner);
  assert.equal(saved.readback.history[0].reason,'');
  const evidence=await getEvent(db,saved.evidence_event_id);
  assert.equal(evidence.evidence_basis,'user_confirmed');assert.equal(evidence.status,'processed');assert.equal(evidence.payload.details.statement,saved.readback.item.statement);
  assert.ok(saved.readback.item.sources.some(s=>s.event_id===evidence.event_id));
  assert.deepEqual(await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(original.event_id).first(),original);
  assert.equal((await db.prepare('SELECT * FROM knowledge_revisions WHERE mutation_id=?1').bind(request.request_id).first()).actor,owner);
  const after=await getDashboardOverview(db);assert.equal(after.counts.needs_review_knowledge,0);
  assert.equal((await listWorkItems(db)).items.flatMap(g=>g.members).some(i=>i.source_id===request.source_id),false);
});
test('correction stores before/after and explicit corrected content; defer retains needs_review with reason',async()=>{
  await knowledge('fact','restricted');
  const deferred=await saveOwnerReview(db,await input('knowledge','defer',{reason:'Need another source'}),owner);
  assert.equal(deferred.readback.item.status,'needs_review');assert.equal(deferred.readback.review_version,1);
  assert.equal(deferred.readback.history[0].reason,'Need another source');
  assert.equal(deferred.evidence_event_id,undefined);assert.equal((await db.prepare('SELECT count(*) n FROM events').first()).n,1);
  const corrected=await saveOwnerReview(db,await input('knowledge','correct',{patch:{title:'Corrected fact',statement:'The verified correction'}}),owner);
  assert.equal(corrected.readback.item.statement,'The verified correction');assert.equal(corrected.readback.item.version,3);
  assert.equal(corrected.readback.history.length,2);assert.equal(corrected.readback.history[0].before.statement,'An inferred preference, not yet approved.');
  assert.equal((await getEvent(db,corrected.evidence_event_id)).sensitivity,'restricted');
  assert.equal((await listWorkItems(db)).counts.knowledge??0,0);
});
test('reviewed Event approval preserves capture and immutable daily receipt; corrected confirmation enters next exact batch',async()=>{
  const event=await source('pending');await daily(event);
  const original=await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(event.event_id).first();
  const receipts=(await db.prepare('SELECT * FROM daily_review_receipts').all()).results;
  const saved=await saveOwnerReview(db,await input('event','correct',{patch:{summary:'Owner corrected source'}}),owner);
  assert.equal(saved.readback.item.summary,'Unconfirmed original');assert.equal(saved.readback.item.status,'processed');
  assert.equal(saved.readback.history[0].after.summary,'Owner corrected source');
  assert.deepEqual(await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(event.event_id).first(),original);
  assert.deepEqual((await db.prepare('SELECT * FROM daily_review_receipts').all()).results,receipts);
  const batch=await getSafeReviewBatch(db,{limit:5});assert.deepEqual(batch.events.map(e=>e.event_id),[saved.evidence_event_id]);
  assert.equal(batch.events[0].summary,'Owner corrected source');assert.equal(batch.events[0].evidence_basis,'user_confirmed');
  assert.equal(batch.events[0].payload.details.original_payload,undefined);
  assert.equal(batch.events[0].payload.details.original_event_id,event.event_id);
  assert.equal(batch.events[0].payload.project,'review-case');assert.equal((await getDashboardOverview(db)).counts.needs_review_events,0);
  const work=await listWorkItems(db);assert.equal(work.judgment_waiting_count,0);assert.equal(work.items.flatMap(g=>g.members).some(i=>[event.event_id,saved.evidence_event_id].includes(i.source_id)),false);
});
test('Event defer and later approval are repeat-safe, and newly arriving daily receipt invalidates old owner snapshot',async()=>{
  const event=await source();const deferredInput=await input('event','defer',{reason:'Cannot decide today'});
  const saved=await saveOwnerReview(db,deferredInput,owner);assert.equal(saved.readback.item.status,'needs_review');
  assert.equal((await listWorkItems(db)).judgment_waiting_count,1);
  await saveOwnerReview(db,deferredInput,owner);assert.equal((await getOwnerReview(db,'event',event.event_id)).history.length,1);
  const approved=await saveOwnerReview(db,await input('event','approve',{reason:'  '}),owner);assert.equal(approved.readback.item.status,'processed');
  assert.equal(approved.readback.history[0].reason,'');
  assert.equal((await getEvent(db,approved.evidence_event_id)).payload.details.reason,'');
  assert.equal((await listWorkItems(db)).judgment_waiting_count,0);
  await assert.rejects(transitionEvent(db,event.event_id,{expected_status:'needs_review',status:'archived'}),e=>e.code==='reviewed_event_immutable');
  await daily(event);
  assert.equal((await getOwnerReview(db,'event',event.event_id)).item.status,'needs_review');
  const work=await listWorkItems(db);assert.equal(work.judgment_waiting_count,1);assert.deepEqual(work.items.flatMap(g=>g.members).filter(i=>i.needs_judgment).map(i=>i.source_id),[event.event_id]);
  assert.equal((await db.prepare('SELECT count(*) n FROM owner_review_actions').first()).n,2);
});
test('receipt replay remains exact and stale versions, modified request, malformed edits and non-owner cannot mutate',async()=>{
  await knowledge();const request=await input();
  for(const actor of ['access-mcp:daily','service:machine',null])await assert.rejects(saveOwnerReview(db,request,actor),e=>e.status===403);
  for(const changes of [{reason:0},{action:'defer',reason:''},{action:'correct',reason:'',patch:{title:'Corrected title',statement:'Corrected statement'}},{patch:{status:'active'}},{expected_revision:['1']},{extra:true},{action:'correct',patch:{title:'Proposed preference',statement:'An inferred preference, not yet approved.'}}]){
    await assert.rejects(saveOwnerReview(db,{...request,...changes},owner));
  }
  const stale=await input();const saved=await saveOwnerReview(db,request,owner);
  const replay=await saveOwnerReview(db,request,owner);assert.equal(replay.duplicate,true);assert.equal(replay.request_id,saved.request_id);
  await assert.rejects(saveOwnerReview(db,{...request,reason:'Changed intent'},owner),e=>e.code==='idempotency_conflict');
  await assert.rejects(saveOwnerReview(db,stale,owner),e=>e.status===409);
  assert.equal((await db.prepare('SELECT count(*) n FROM owner_review_actions').first()).n,1);
  assert.equal((await db.prepare("SELECT count(*) n FROM events WHERE source_type='owner-review'").first()).n,1);
});
test('concurrent approval has one winner without orphan evidence or duplicate receipt',async()=>{
  await knowledge();const request=await input();
  const racing=await Promise.allSettled([saveOwnerReview(db,request,owner),saveOwnerReview(db,{...request,request_id:request.request_id+':other'},owner)]);
  assert.equal(racing.filter(r=>r.status==='fulfilled').length,1);assert.equal((await getKnowledge(db,request.source_id)).version,2);
  assert.equal((await db.prepare('SELECT count(*) n FROM owner_review_actions').first()).n,1);
});
test('atomic batch failure and evidence identity collision preserve source and leave no approval receipt',async()=>{
  await knowledge();const request=await input();
  const failing={prepare:sql=>db.prepare(sql),batch:statements=>db.batch([...statements,db.prepare('INSERT INTO mcp_scope_assertions VALUES(?1,0)').bind('failed:'+crypto.randomUUID())])};
  await assert.rejects(saveOwnerReview(failing,request,owner));
  assert.equal((await getKnowledge(db,request.source_id)).version,1);assert.equal((await db.prepare('SELECT count(*) n FROM owner_review_actions').first()).n,0);
  assert.equal((await db.prepare('SELECT count(*) n FROM work_item_requests').first()).n,0);
  assert.equal((await db.prepare("SELECT count(*) n FROM events WHERE source_type='owner-review'").first()).n,0);
  const {sha256Hex}=await import('../src/domain/utils.js');
  const evidenceId='event:owner-review:'+await sha256Hex(request.request_id);
  await ingestEvent(db,{event_id:evidenceId,source_type:'owner-review',source_key:request.request_id,summary:'Unrelated inference',evidence_basis:'assistant_inference',status:'processed'});
  await assert.rejects(saveOwnerReview(db,request,owner));
  assert.equal((await getKnowledge(db,request.source_id)).status,'needs_review');
});
test('Dashboard owner-review HTTP applies owner intent, while auth scope and disabled flag block mutation',async()=>{
  await knowledge();const request=await input();
  const url='https://example.invalid/api/v1/dashboard/owner-review';
  const configured={...env,APP_ENV:'production',ACCESS_TEAM_DOMAIN:'https://test.cloudflareaccess.com',ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64),WORK_ITEMS_ENABLED:'true'};
  const send=ctx=>workerModule.fetch(new Request(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request)}),configured,ctx);
  assert.equal((await send({})).status,401);
  for(const identity of [{email:'daily@example.invalid'},{service_token_id:'machine'}])assert.equal((await send({access:{aud:'a'.repeat(64),getIdentity:async()=>identity}})).status,403);
  const ctx={access:{aud:'b'.repeat(64),getIdentity:async()=>({email:'owner@example.invalid'})}};
  for(const [headers,status] of [[{'content-type':'text/plain'},415],[{'content-type':'application/json',origin:'https://outside.invalid'},403]]){
    const blocked=await workerModule.fetch(new Request(url,{method:'POST',headers,body:JSON.stringify(request)}),configured,ctx);
    assert.equal(blocked.status,status);assert.equal((await getKnowledge(db,request.source_id)).version,1);
  }
  const response=await send(ctx);assert.equal(response.status,200);assert.equal((await response.json()).readback.item.status,'active');
  const disabled=await workerModule.fetch(new Request(url),{...configured,WORK_ITEMS_ENABLED:'false'},ctx);assert.equal(disabled.status,404);
  assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length,0);
});

test('dismissed Event leaves review and preserves original, daily receipt, and reason',async()=>{
 const ev=await source('pending');await daily(ev);
 const original=await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(ev.event_id).first();
 const receipts=(await db.prepare('SELECT * FROM daily_review_receipts').all()).results;
 const request=await input('event','dismiss',{reason:'Not an item to adopt'});
 await assert.rejects(()=>saveOwnerReview(db,request,'access-mcp:daily'),e=>e.code==='owner_required');
 await assert.rejects(()=>saveOwnerReview(db,{...request,reason:''},owner),e=>e.code==='validation_error');
 const r=await saveOwnerReview(db,request,owner);
 assert.equal(r.readback.actionable,false);assert.equal(r.readback.item.status,'archived');
 assert.equal(r.readback.history[0].action,'dismiss');assert.equal(r.readback.history[0].reason,'Not an item to adopt');
 assert.equal(r.evidence_event_id,undefined);
 assert.deepEqual(await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(ev.event_id).first(),original);
 assert.deepEqual((await db.prepare('SELECT * FROM daily_review_receipts').all()).results,receipts);
 assert.equal((await getSafeReviewBatch(db,{limit:5})).events.length,0);
 assert.equal((await listWorkItems(db)).judgment_waiting_count,0);
 assert.equal((await saveOwnerReview(db,request,owner)).duplicate,true);
});
test('dismissed Knowledge is archived without changing its meaning or confirming evidence',async()=>{
 const k=await knowledge();
 const request=await input('knowledge','dismiss',{reason:'Inference has no value'});
 await assert.rejects(()=>saveOwnerReview(db,{...request,expected_revision:'0'},owner),e=>e.code==='review_revision_conflict');
 const r=await saveOwnerReview(db,request,owner);
 assert.equal(r.readback.item.status,'archived');assert.equal(r.readback.item.statement,k.statement);
 assert.equal(r.readback.item.confidence,k.confidence);assert.equal(r.readback.item.version,k.version+1);
 assert.equal(r.readback.history[0].action,'dismiss');assert.equal(r.evidence_event_id,undefined);
 assert.equal((await db.prepare('SELECT count(*) n FROM events').first()).n,1);
 assert.equal((await getDashboardOverview(db)).counts.needs_review_knowledge,0);
});


test('record review never promotes a hypothesis and owner receipts are excluded from evidence previews',async()=>{
  const k=await knowledge('fact');
  const read=await getOwnerReview(db,'knowledge',k.knowledge_id);
  assert.equal(read.review_effect,'record_only');
  assert.deepEqual(read.evidence_context.map(e=>[e.event_id,e.summary]),[['event:review:1','Unconfirmed original']]);
  const saved=await saveOwnerReview(db,await input(),owner);
  assert.equal(saved.readback.actionable,false);
  assert.equal(saved.readback.item.status,'active');
  assert.equal(saved.readback.item.confidence,'tentative');
  assert.equal(saved.readback.history[0].after.confidence,'tentative');
  assert.deepEqual(saved.readback.evidence_context,read.evidence_context);
  assert.equal((await getEvent(db,saved.evidence_event_id)).payload.details.review_effect,'record_only');
});
test('editing a statement cannot carry over confidence from the old wording',async()=>{
  await source('processed');
  await ingestEvent(db,{event_id:'event:review:human',source_type:'test',source_key:'review:human',summary:'Previously witnessed',payload:{},evidence_basis:'user_explicit',status:'processed',sensitivity:'normal'});
  await createKnowledge(db,{knowledge_id:'knowledge:review:1',kind:'fact',title:'Prior',statement:'Original assertion',status:'needs_review',confidence:'high',sensitivity:'normal',source_event_ids:['event:review:human']});
  const saved=await saveOwnerReview(db,await input('knowledge','correct',{patch:{title:'Updated',statement:'Unverified hypothesis'}}),owner);
  assert.equal(saved.readback.item.confidence,'tentative');
  assert.equal(saved.readback.history[0].before.confidence,'high');
  assert.equal(saved.readback.history[0].after.confidence,'tentative');
});
