import test, {before, after, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import worker from '../src/index.js';
import {createInsight, getInsight} from '../src/domain/insights.js';
import {ingestEvent} from '../src/domain/events.js';
import {getOwnerReview, saveOwnerReview} from '../src/dashboard/owner-reviews.js';
import {saveInsightJudgment} from '../src/dashboard/insight-judgments.js';
import {listWorkItems} from '../src/dashboard/work-items.js';
import {getDashboardInsightDetail, getDashboardOverview, listDashboardInsights} from '../src/dashboard/service.js';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env;const id='insight:judgment:1',actor='access:owner@example.invalid';
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB;});
after(async()=>harness.close());
beforeEach(async()=>{for(const table of ['mcp_scope_assertions','insight_sources','insights','owner_review_actions','work_item_requests','events'])await db.prepare(`DELETE FROM ${table}`).run();});
async function seed(){await ingestEvent(db,{event_id:'event:judgment:1',source_type:'test',source_key:'judgment:1',summary:'Candidate source',evidence_basis:'assistant_proposal',status:'processed'});await createInsight(db,{insight_id:id,type:'opportunity',title:'Unadopted idea',statement:'Consider only if measured friction warrants it.',source_event_ids:['event:judgment:1']});}
async function input(decision='dismiss'){const read=await getOwnerReview(db,'insight',id);return {request_id:'judgment:'+crypto.randomUUID(),insight_id:id,expected_version:read.item.version,expected_revision:read.revision,expected_status:read.item.status,decision,reason:'Not doing now. Reconsider only after measured deployment friction.'};}
const count=async table=>(await db.prepare(`SELECT count(*) n FROM ${table}`).first()).n;

test('dismissal saves exact source/version/reason/history/receipt and agrees with live detail, candidates and worklist',async()=>{
  await seed();const before=await getInsight(db,id),source=(await db.prepare('SELECT * FROM events').all()).results;
  const request=await input(),saved=await saveInsightJudgment(db,request,actor);
  assert.equal(saved.readback.item.status,'dismissed');assert.equal(saved.readback.item.version,2);
  assert.equal(saved.readback.history[0].reason,request.reason);assert.deepEqual(saved.before,before);
  assert.equal(saved.readback.history[0].actor,actor);assert.equal(saved.source_revision,request.expected_revision);
  assert.equal((await getDashboardInsightDetail(db,id)).insight.status,'dismissed');assert.equal((await getDashboardOverview(db)).counts.candidate_insights,0);
  assert.equal((await listWorkItems(db)).items.flatMap(g=>g.members).some(m=>m.source_id===id),false);
  const history=await listWorkItems(db,{mode:'history',source_type:'insight'});assert.equal(history.insight_judgment_counts.dismissed,1);assert.equal(history.items[0].members[0].judgment_state,'dismissed');
  assert.deepEqual(saved.readback.item.sources,before.sources);assert.equal(saved.readback.item.statement,before.statement);assert.equal(saved.readback.item.confidence,'tentative');
  assert.deepEqual((await db.prepare('SELECT * FROM events').all()).results,source);assert.equal(await count('knowledge'),0);assert.equal(await count('tasks'),0);assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length,0);
});
test('defer retains candidate with explicit hold, reconsider clears hold, acceptance does not adopt or confirm content',async()=>{
  await seed();assert.equal((await getOwnerReview(db,'insight',id)).judgment_state,'unjudged');
  await saveInsightJudgment(db,await input('defer'),actor);assert.equal((await getOwnerReview(db,'insight',id)).judgment_state,'deferred');
  assert.equal((await listDashboardInsights(db,{status:'candidate'}))[0].judgment_state,'deferred');
  let work=await listWorkItems(db,{source_type:'insight'});assert.equal(work.insight_judgment_counts.deferred,1);assert.equal(work.items[0].members[0].unresolved,true);assert.equal((await getDashboardOverview(db)).counts.candidate_insights,1);
  await saveInsightJudgment(db,await input('reconsider'),actor);assert.equal((await getOwnerReview(db,'insight',id)).judgment_state,'unjudged');
  const saved=await saveInsightJudgment(db,await input('accept'),actor);assert.equal(saved.readback.item.status,'accepted');assert.equal(saved.readback.item.confidence,'tentative');assert.equal(saved.readback.history.length,3);
  assert.equal(await count('knowledge'),0);assert.equal(await count('tasks'),0);assert.equal(await count('events'),1);
});
test('replay is exactly once; changed request, revision/version/status, empty reason and unauthorized fields reject',async()=>{
  await seed();const request=await input();await saveInsightJudgment(db,request,actor);assert.equal((await saveInsightJudgment(db,request,actor)).duplicate,true);assert.equal(await count('work_item_requests'),1);
  await assert.rejects(saveInsightJudgment(db,{...request,reason:'Changed'},actor),e=>e.code==='idempotency_conflict');
  await assert.rejects(saveInsightJudgment(db,{...request,request_id:'judgment:stale'},actor),e=>e.status===409);
  const fresh=await input('reconsider');for(const extra of [{expected_revision:'changed'},{expected_version:1},{expected_status:'candidate'},{reason:''},{statement:'Unapproved rewrite'},{decision:'__proto__'}])await assert.rejects(saveInsightJudgment(db,{...fresh,...extra},actor));
  await assert.rejects(saveInsightJudgment(db,fresh,'access-mcp:daily'),e=>e.status===403);
  await assert.rejects(saveOwnerReview(db,{source_type:'insight'},actor),e=>e.status===400);assert.equal((await getInsight(db,id)).version,2);
});
test('intermediate receipt failure rolls back Insight and guard; concurrent distinct judgments have one winner',async()=>{
  await seed();const request=await input(),before=await getInsight(db,id);
  await db.prepare("CREATE TRIGGER judgment_abort BEFORE INSERT ON work_item_requests BEGIN SELECT RAISE(ABORT,'injected judgment failure'); END").run();
  await assert.rejects(saveInsightJudgment(db,request,actor),/injected judgment failure/);
  assert.deepEqual(await getInsight(db,id),before);assert.equal(await count('work_item_requests'),0);assert.equal(await count('mcp_scope_assertions'),0);
  await db.prepare('DROP TRIGGER judgment_abort').run();
  const race=await Promise.allSettled([saveInsightJudgment(db,request,actor),saveInsightJudgment(db,{...request,request_id:'judgment:race',decision:'defer'},actor)]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal((await getInsight(db,id)).version,2);assert.equal(await count('work_item_requests'),1);
});
test('HTTP owner can judge while machine/Daily, cross-site, non-JSON and disabled flag cannot',async()=>{
  await seed();const request=await input(),url='https://test.invalid/api/v1/dashboard/insight-judgment';
  const configured={...env,APP_ENV:'production',ACCESS_TEAM_DOMAIN:'https://test.cloudflareaccess.com',WORK_ITEMS_ENABLED:'true',ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64)};
  const ctx={access:{aud:'b'.repeat(64),getIdentity:async()=>({email:'owner@example.invalid'})}};
  const send=(context,headers={'content-type':'application/json'},runtime=configured)=>worker.fetch(new Request(url,{method:'POST',headers,body:JSON.stringify(request)}),runtime,context);
  for(const [identity,aud] of [[{service_token_id:'machine'},'b'.repeat(64)],[{email:'daily@example.invalid'},'a'.repeat(64)]])assert.equal((await send({access:{aud,getIdentity:async()=>identity}})).status,403);
  assert.equal((await send(ctx,{'content-type':'application/json',origin:'https://outside.invalid'})).status,403);
  assert.equal((await send(ctx,{'content-type':'text/plain'})).status,415);assert.equal((await send(ctx,undefined,{...configured,WORK_ITEMS_ENABLED:'false'})).status,404);
  assert.equal((await getInsight(db,id)).status,'candidate');const response=await send(ctx);assert.equal(response.status,200);assert.equal((await response.json()).readback.judgment_state,'dismissed');
});
