import test,{before,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import {getInspectionStatus,runInspectionMonitor,recordInspectionEvent,recordInspectionAction,recordInspectionFailure} from '../src/inspection/service.js';
import {getKnowledgeConnectionReview,commitKnowledgeConnectionReview} from '../src/mcp/knowledge-connections.js';
import {ingestEvent} from '../src/domain/events.js';
import {createKnowledge} from '../src/domain/knowledge.js';
const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env;
const owner='access:owner@test.invalid',at='2026-10-05T00:00:00.000Z'; // 09:00 JST
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB;});
after(async()=>harness.close());
beforeEach(async()=>{
  await db.batch(['inspection_actions','inspection_issues','inspection_events','knowledge_connection_reviews','knowledge_connection_requests','mcp_scope_assertions','relations','knowledge_sources','knowledge_revisions','knowledge','events'].map(t=>db.prepare(`DELETE FROM ${t}`)));
  await db.prepare("UPDATE inspection_monitor SET enabled_at='2026-10-04T00:00:00.000Z',last_checked_at=NULL").run();
});
async function knowledge(id,sensitivity='normal'){
  await ingestEvent(db,{event_id:`event:${id}`,source_type:'inspection-test',source_key:id,summary:'Knowledge inspection source',evidence_basis:'user_authored',sensitivity,status:'processed'});
  await createKnowledge(db,{knowledge_id:`knowledge:${id}`,kind:'fact',title:'ベース '+id,statement:'A retained source',status:'active',source_event_ids:[`event:${id}`],sensitivity});
  await db.prepare("UPDATE knowledge SET created_at='2026-09-01T00:00:00.000Z',updated_at='2026-09-01T00:00:00.000Z' WHERE knowledge_id=?1").bind(`knowledge:${id}`).run();
  // Source age uses the same simulated clock as Knowledge and the review receipt.
  await db.prepare("UPDATE knowledge_sources SET created_at='2026-09-01T00:00:00.000Z' WHERE knowledge_id=?1").bind(`knowledge:${id}`).run();
}
async function review(outcome='no_relation',when=at,id='request:review'){
  const r=await getKnowledgeConnectionReview(db,owner,when);
  await commitKnowledgeConnectionReview(db,{request_id:r.request_id,review_id:r.review_id,decisions:r.focals.map(f=>({knowledge_id:f.knowledge_id,outcome,reason:'Inspected with retained sources',links:[]}))},owner,when);
}
test('current-version coverage excludes restricted/archived and reopens on new revision/source',async()=>{
  await knowledge('a');await knowledge('private','restricted');await knowledge('archived');
  await db.prepare("UPDATE knowledge SET status='archived' WHERE knowledge_id='knowledge:archived'").run();
  let s=await getInspectionStatus(db,{at});assert.equal(s.counts.total,1);assert.equal(s.counts.unreviewed,1);assert.equal(s.findings.some(f=>f.code==='long_unreviewed'),true);
  await review();s=await getInspectionStatus(db,{at});assert.equal(s.coverage_complete,true);assert.equal(s.last_success_at,at);
  await db.prepare("UPDATE knowledge SET version=version+1 WHERE knowledge_id='knowledge:a'").run();
  s=await getInspectionStatus(db,{at});assert.equal(s.counts.unreviewed,1);
  await db.prepare("UPDATE knowledge SET version=version-1 WHERE knowledge_id='knowledge:a'").run();
  await db.prepare("UPDATE knowledge_sources SET created_at='2026-10-06T00:00:00.000Z' WHERE knowledge_id='knowledge:a'").run();
  assert.equal((await getInspectionStatus(db,{at:'2026-10-06T01:00:00.000Z'})).counts.unreviewed,1);
});
test('unreviewed oldest knowledge cannot be displaced by later new arrivals',async()=>{
  for(const id of ['old','new1','new2','new3'])await knowledge(id);
  await db.prepare("UPDATE knowledge SET created_at='2026-08-01',updated_at='2026-08-01' WHERE knowledge_id='knowledge:old'").run();
  const r=await getKnowledgeConnectionReview(db,owner,at);assert.equal(r.focals[0].knowledge_id,'knowledge:old');
});
test('watchdog missing/stalled detection has installation and schedule grace and runs without AI',async()=>{
  let s=await getInspectionStatus(db,{at:'2026-10-04T22:59:00.000Z'}); // 07:59 JST
  assert.equal(s.findings.some(f=>f.code==='daily_missing'),false); // installed after yesterday's schedule
  assert.equal((await getInspectionStatus(db,{at})).findings.some(f=>f.code==='daily_missing'),true);
  await db.prepare("UPDATE inspection_monitor SET enabled_at='2026-10-04T21:30:00.000Z'").run();
  assert.equal((await getInspectionStatus(db,{at})).findings.some(f=>f.code==='daily_missing'),false);
  await recordInspectionEvent(db,{request_id:'inspection:start',status:'started'},owner,'2026-10-04T21:00:00.000Z');
  let task;await workerModule.scheduled({scheduledTime:Date.parse(at)},env,{waitUntil:p=>{task=p;}});await task;
  s=await getInspectionStatus(db,{at});assert.equal(s.monitor.last_checked_at,at);assert.equal(s.monitor.fresh,true);
  assert.equal(s.issues.some(i=>i.code==='connection_stalled'&&i.state==='open'),true);
});
test('watchdog accepts server completion before 06:00 only for the applicable JST review day', async () => {
  await review('no_relation', '2026-10-04T14:57:00.000Z'); // Oct 4, 23:57 JST
  const afterGrace = '2026-10-04T23:00:00.000Z'; // Oct 5, 08:00 JST
  const beforeGrace = await getInspectionStatus(db, {at:'2026-10-04T22:59:00.000Z'});
  assert.equal(beforeGrace.findings.some(f => f.code === 'daily_missing'), false);
  await runInspectionMonitor(db, afterGrace);
  let status = await getInspectionStatus(db, {at:afterGrace});
  assert.equal(status.findings.some(f => f.code === 'daily_missing'), true);

  await knowledge('early');
  await review('no_relation', '2026-10-05T20:57:00.000Z'); // Oct 6, 05:57 JST
  const nextDay = '2026-10-06T00:00:00.000Z';
  await runInspectionMonitor(db, nextDay);
  status = await getInspectionStatus(db, {at:nextDay});
  assert.equal(status.counts.reviewed_today, 1);
  assert.equal(status.findings.some(f => f.code === 'daily_missing'), false);
  assert.equal(status.issues.find(i => i.code === 'daily_missing').state, 'resolved');
});
test('acknowledge does not resolve; server success resolves and later failure reopens with history',async()=>{
  await recordInspectionFailure(db,'context_unavailable',owner,at);await runInspectionMonitor(db,at);
  let s=await getInspectionStatus(db,{at});const issue=s.issues.find(i=>i.code==='connection_failed');
  const input={request_id:'action:ack',issue_id:issue.issue_id,expected_version:issue.version,action:'acknowledge',note:'Checking the cause'};
  await recordInspectionAction(db,input,owner,at);assert.equal((await recordInspectionAction(db,input,owner,at)).duplicate,true);
  await assert.rejects(recordInspectionAction(db,{...input,note:'different'},owner,at),e=>e.code==='idempotency_conflict');
  await assert.rejects(recordInspectionAction(db,{...input,request_id:'action:other'},'access-mcp:daily',at),e=>e.code==='owner_required');
  await runInspectionMonitor(db,at);s=await getInspectionStatus(db,{at});assert.equal(s.issues.find(i=>i.code==='connection_failed').state,'acknowledged');
  await knowledge('a');await review('no_relation','2026-10-05T00:01:00.000Z');await runInspectionMonitor(db,'2026-10-05T00:02:00.000Z');
  s=await getInspectionStatus(db,{at:'2026-10-05T00:02:00.000Z'});assert.equal(s.issues.find(i=>i.code==='connection_failed').state,'resolved');
  await recordInspectionFailure(db,'context_unavailable',owner,'2026-10-05T00:03:00.000Z');await runInspectionMonitor(db,'2026-10-05T00:04:00.000Z');
  s=await getInspectionStatus(db,{at:'2026-10-05T00:04:00.000Z'});assert.equal(s.issues.find(i=>i.code==='connection_failed').state,'open');
  assert.equal(s.actions.some(a=>a.action==='reopened'),true);assert.equal(s.actions.some(a=>a.action==='resolved'),true);
});
test('no_due cannot invent success, exact replay is retained, failed commit leaves no success',async()=>{
  await knowledge('a');const input={request_id:'inspection:no-due',status:'no_due'};
  const check=async()=>!(await getKnowledgeConnectionReview(db,owner,at)).focals.length;
  await assert.rejects(recordInspectionEvent(db,input,owner,at,check),e=>e.code==='inspection_work_remaining');
  await review();assert.equal((await recordInspectionEvent(db,input,owner,at,check)).ok,true);
  assert.equal((await recordInspectionEvent(db,input,owner,at,check)).duplicate,true);
  assert.equal((await getInspectionStatus(db,{at})).events.filter(e=>e.status==='success').length,1);
});
test('repeated deferral, bounded pagination and read-only status preserve all domain rows',async()=>{
  await knowledge('a');
  for(const [i,when] of ['2026-10-05T00:00:00.000Z','2026-10-12T00:00:00.000Z','2026-10-19T00:00:00.000Z'].entries())await review('deferred',when,`request:deferral:${i}`);
  const before=await db.prepare('SELECT * FROM knowledge').all();
  const s=await getInspectionStatus(db,{at:'2026-10-20T00:00:00.000Z',limit:1});
  assert.equal(s.findings.some(f=>f.code==='repeated_deferred'),true);
  assert.deepEqual((await db.prepare('SELECT * FROM knowledge').all()).results,before.results);
  assert.equal(s.knowledge[0].outcome,'deferred');
});
test('third unchanged deferral frees the normal queue without clearing warning or history',async()=>{
  await knowledge('a');
  const dates=['2026-10-05','2026-10-12','2026-10-19'].map(d=>d+'T00:00:00.000Z');
  for(const d of dates)await review('deferred',d);
  const date='2026-10-27T00:00:00.000Z';
  const s=await getInspectionStatus(db,{at:date});
  assert.equal(s.counts.parked_deferred,1);
  assert.equal(s.counts.repeated_deferred,1);
  assert.equal(s.knowledge[0].parked_deferred,1);
  assert.equal(s.knowledge[0].due,0);
  const packet=await getKnowledgeConnectionReview(db,owner,date);
  assert.equal(packet.empty_reason,'no_due');
  assert.deepEqual(packet.focals,[]);
  await commitKnowledgeConnectionReview(db,{review_id:packet.review_id,request_id:packet.request_id,decisions:[]},owner,date);
  assert.equal((await db.prepare('SELECT count(*) n FROM knowledge_connection_review_history').first()).n,3);
  await knowledge('b');
  assert.deepEqual((await getKnowledgeConnectionReview(db,owner,date)).focals.map(x=>x.knowledge_id),['knowledge:b']);
});
for(const changed of ['version','source'])test(`a new ${changed} restores normal eligibility and restarts the deferral streak`,async()=>{
  await knowledge('a');
  for(const d of ['2026-10-05','2026-10-12','2026-10-19'])await review('deferred',d+'T00:00:00.000Z');
  if(changed==='version'){
    await db.prepare("UPDATE knowledge SET version=version+1 WHERE knowledge_id='knowledge:a'").run();
  }else{
    const event='event:new-supporting-evidence';
    await ingestEvent(db,{event_id:event,source_type:'inspection-test',source_key:'new-supporting-evidence',summary:'Additional retained source',evidence_basis:'tool_verified',sensitivity:'normal',status:'processed'});
    await db.prepare("INSERT INTO knowledge_sources(knowledge_id,event_id,relation,created_at) VALUES('knowledge:a',?1,'supports','2026-10-20T00:00:00.000Z')").bind(event).run();
  }
  const next='2026-10-21T00:00:00.000Z';
  assert.equal((await getInspectionStatus(db,{at:next})).counts.parked_deferred,0);
  assert.deepEqual((await getKnowledgeConnectionReview(db,owner,next)).focals.map(x=>x.knowledge_id),['knowledge:a']);
  await review('deferred',next);
  const later='2026-10-29T00:00:00.000Z';
  assert.equal((await getInspectionStatus(db,{at:later})).counts.parked_deferred,0);
  assert.deepEqual((await getKnowledgeConnectionReview(db,owner,later)).focals.map(x=>x.knowledge_id),['knowledge:a']);
});
test('delegated SDK sees shared status and typed telemetry, not owner actions; errors persist independently',async()=>{
  const client=new Client({name:'inspection-test',version:'1'},{versionNegotiation:{mode:'auto'}});
  await client.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{
    fetch:(input,init)=>workerModule.fetch(new Request(input,init),{...env,ACCESS_POLICY_AUD:'owner-audience',ACCESS_MCP_POLICY_AUD:'daily-audience'},
      {access:{aud:'daily-audience',getIdentity:async()=>({email:'owner@test.invalid'})}})}));
  try{
    const names=(await client.listTools()).tools.map(t=>t.name);assert.equal(names.includes('get_inspection_status'),true);assert.equal(names.includes('record_inspection_event'),true);assert.equal(names.includes('record_inspection_action'),false);
    const result=await client.callTool({name:'record_inspection_event',arguments:{request_id:'inspection:sdk:start',status:'started'}});assert.equal(result.structuredContent.ok,true);
    const status=await client.callTool({name:'get_inspection_status',arguments:{}});assert.ok(status.structuredContent.inspection.events.length);
    const summary=(await client.callTool({name:'get_inspection_status',arguments:{summary_only:true}})).structuredContent.inspection;
    assert.deepEqual(summary.counts,status.structuredContent.inspection.counts);
    assert.deepEqual(summary.findings,status.structuredContent.inspection.findings);
    for(const key of ['knowledge','issues','actions','events','history_page'])assert.equal(key in summary,false);
    const bad=await client.callTool({name:'commit_knowledge_connection_review',arguments:{request_id:'request:wrong',review_id:'review:wrong',decisions:[]}});assert.equal(bad.isError,true);
    assert.equal((await db.prepare("SELECT count(*) AS n FROM inspection_events WHERE status='failed'").first()).n,1);
    const response=await workerModule.fetch(new Request('https://test.invalid/api/v1/dashboard/inspection'),{...env,ACCESS_POLICY_AUD:'owner-audience'},
      {access:{aud:'owner-audience',getIdentity:async()=>({email:'owner@test.invalid'})}});
    assert.equal(response.status,200);assert.equal((await response.json()).inspection.counts.total,0);
  }finally{await client.close();}
});
