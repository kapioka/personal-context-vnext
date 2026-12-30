import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import workerModule from '../src/index.js';
import {createTask,getTask} from '../src/domain/tasks.js';
import {ingestEvent} from '../src/domain/events.js';
import {saveTaskReport,getTaskSituation} from '../src/dashboard/work-actions.js';
import {listWorkItems} from '../src/dashboard/work-items.js';
import {getContextPacket} from '../src/context/service.js';
import {getTaskMonitoringTargets} from '../src/domain/task-monitoring.js';
import {getSafeReviewBatch} from '../src/mcp/safe-review.js';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env,w;
before(async()=>{await harness.listen();w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB;});
after(async()=>harness.close());
const owner='access:owner';
const makeTask=async(id,extra={})=>(await createTask(db,{task_id:id,title:'Install the app',status:'open',sensitivity:'normal',...extra})).task;
const input=(task,id,outcome='continue')=>({request_id:id,task_id:task.task_id,expected_task_version:task.version,expected_status:task.status,expected_version:0,report:'インストール完了。起動できることを確認した。',outcome});

test('report keeps an unfinished task monitored and completion records owner evidence without caller IDs',async()=>{
  const task=await makeTask('task:report-continue');
  const continued=await saveTaskReport(db,input(task,'report:continue'),owner);
  assert.equal(continued.status,'open');assert.equal(continued.readback.current.next_step,'次回も現状を確認する');
  assert.equal(continued.readback.history[0].report.outcome,'continue');
  assert.equal((await listWorkItems(db,{q:task.title})).items.flatMap(g=>g.members).some(i=>i.source_id===task.task_id),true);
  const completed=await saveTaskReport(db,{...input(task,'report:complete','complete'),expected_version:1},owner);
  assert.equal(completed.status,'done');assert.equal(completed.readback.current.next_step,null);
  assert.equal(completed.readback.refs.length,1);assert.equal(completed.readback.refs[0].ref_type,'acceptance');
  assert.equal(completed.readback.refs[0].detail.evidence_basis,'user_explicit');assert.equal(completed.readback.refs[0].detail.note,completed.readback.current.current_state);
  assert.equal(completed.readback.history[0].actor,owner);
  assert.equal((await listWorkItems(db,{q:task.title})).items.flatMap(g=>g.members).some(i=>i.source_id===task.task_id),false);
  assert.equal((await saveTaskReport(db,{...input(task,'report:complete','complete'),expected_version:1},owner)).duplicate,true);
});

test('complete and monitor atomically creates one related follow-up at the same sensitivity and project',async()=>{
  await ingestEvent(db,{event_id:'event:report-origin',source_type:'test',source_key:'report-origin',summary:'Owner request',status:'needs_review',evidence_basis:'user_explicit',sensitivity:'restricted'});
  const task=await makeTask('task:report-monitor',{project_key:'project:private',sensitivity:'restricted',origin_event_id:'event:report-origin'});
  const origin=await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(task.origin_event_id).first();
  const report={...input(task,'report:monitor','complete_and_monitor'),monitoring_target:'通常の操作で不具合が出ないか'};
  const result=await saveTaskReport(db,report,owner);
  const follow=await getTask(db,result.follow_up_task_id),situation=await getTaskSituation(db,follow.task_id);
  assert.equal(result.status,'done');assert.equal(follow.status,'open');assert.equal(follow.sensitivity,'restricted');assert.equal(follow.project_key,'project:private');assert.equal(follow.origin_event_id,null);
  assert.equal(situation.current.next_step,report.monitoring_target);
  await assert.rejects(getContextPacket(db,{target_type:'task',target_id:follow.task_id}),e=>e.code==='context_target_not_found');
  assert.equal((await getContextPacket(db,{target_type:'task',target_id:follow.task_id,sensitivity:'restricted'})).current.next_step,report.monitoring_target);
  assert.equal(result.readback.history[0].report.follow_up_task_id,follow.task_id);
  assert.equal((await listWorkItems(db)).items.flatMap(g=>g.members).some(i=>i.source_id===follow.task_id),false);
  const visible=(await listWorkItems(db,{sensitivity:'restricted'})).items.flatMap(g=>g.members);
  assert.equal(visible.some(i=>i.source_id===follow.task_id),true);assert.equal(visible.some(i=>i.source_id===task.task_id),false);
  const link=await db.prepare("SELECT * FROM work_item_links WHERE left_id=?1 AND right_id=?2").bind(task.task_id,follow.task_id).first();assert.equal(link.relation,'related');
  assert.deepEqual(await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(task.origin_event_id).first(),origin);
  assert.equal((await saveTaskReport(db,report,owner)).follow_up_task_id,follow.task_id);
  assert.equal((await db.prepare("SELECT count(*) n FROM tasks WHERE task_id LIKE 'task:follow-up:%'").first()).n,1);
  await assert.rejects(saveTaskReport(db,{...report,monitoring_target:'different'},owner),e=>e.code==='idempotency_conflict');
});

test('failed follow-up rolls back completion, evidence, report receipt and history',async()=>{
  const task=await makeTask('task:report-rollback');
  const report={...input(task,'report:rollback','complete_and_monitor'),monitoring_target:'Check startup'};
  await db.prepare("CREATE TRIGGER fail_follow_up BEFORE INSERT ON tasks WHEN NEW.task_id LIKE 'task:follow-up:%' BEGIN SELECT RAISE(ABORT,'injected follow-up failure'); END").run();
  try{
    await assert.rejects(saveTaskReport(db,report,owner),/injected follow-up failure/);
    assert.equal((await getTask(db,task.task_id)).status,'open');
    assert.equal((await getTaskSituation(db,task.task_id)).history.length,0);
    assert.equal(await db.prepare('SELECT * FROM work_item_requests WHERE request_id=?1').bind(report.request_id).first(),null);
    assert.equal((await db.prepare('SELECT count(*) n FROM task_evidence_refs WHERE task_id=?1').bind(task.task_id).first()).n,0);
  }finally{await db.prepare('DROP TRIGGER fail_follow_up').run();}
});

test('a follow-up for an already completed Task does not reopen or revise completion, and accepts the maximum target length',async()=>{
  const task=await makeTask('task:report-already-done',{status:'done'});
  const report={...input(task,'report:already-done','complete_and_monitor'),monitoring_target:'x'.repeat(800),report:'r'.repeat(2000)};
  const result=await saveTaskReport(db,report,owner);
  assert.equal(result.status,'done');assert.equal(result.task_version,task.version);
  assert.equal(result.readback.current.current_state.length,2000);assert.equal(result.readback.refs[0].detail.note.length,800);
  const original=await getTask(db,task.task_id);assert.equal(original.completed_at,task.completed_at);
  assert.equal((await getTaskSituation(db,result.follow_up_task_id)).current.next_step.length,800);
  await assert.rejects(saveTaskReport(db,{...input(original,'report:reopen'),expected_version:1},owner),e=>e.code==='invalid_task_transition');
});

test('stale situation, competing completion and invalid/simple report input cannot mutate state',async()=>{
  const task=await makeTask('task:report-race');
  const report={...input(task,'report:race-a','complete_and_monitor'),monitoring_target:'Check next time'};
  const results=await Promise.allSettled([saveTaskReport(db,report,owner),saveTaskReport(db,{...report,request_id:'report:race-b'},owner)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.filter(r=>r.status==='rejected').length,1);
  assert.equal((await getTaskSituation(db,task.task_id)).history.length,1);
  const fresh=await makeTask('task:report-invalid');
  for(const patch of [{report:' '},{outcome:'unknown'},{outcome:'complete_and_monitor',monitoring_target:''},{source_id:'event:anything'},{outcome:'continue',monitoring_target:'unexpected'}]){
    await assert.rejects(saveTaskReport(db,{...input(fresh,'report:invalid'),...patch},owner),e=>e.code==='validation_error');
  }
  await assert.rejects(saveTaskReport(db,input(fresh,'report:not-owner'),'access-mcp:daily'),e=>e.code==='owner_required');
  await saveTaskReport(db,input(fresh,'report:fresh'),owner);
  await assert.rejects(saveTaskReport(db,input(fresh,'report:stale'),owner),e=>e.code==='revision_conflict');
  assert.equal((await getTask(db,fresh.task_id)).status,'open');
});

test('task-report HTTP route is owner-only, gated, same-origin JSON and returns saved readback',async()=>{
  const configured={...env,WORK_ITEMS_ENABLED:'true',ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64)};
  const task=await makeTask('task:report-http'),body=input(task,'report:http','complete');
  const ctx={access:{aud:'b'.repeat(64),getIdentity:async()=>({email:'owner@example.invalid'})}};
  const request=headers=>new Request('https://test.invalid/api/v1/dashboard/task-report',{method:'POST',headers,body:JSON.stringify(body)});
  for(const [identity,aud] of [[{service_token_id:'machine'},'b'.repeat(64)],[{email:'daily@example.invalid'},'a'.repeat(64)]]){
    assert.equal((await workerModule.fetch(request({'content-type':'application/json'}),configured,{access:{aud,getIdentity:async()=>identity}})).status,403);
  }
  for(const [headers,status] of [[{'content-type':'text/plain'},415],[{'content-type':'application/json',origin:'https://outside.invalid'},403],[{'content-type':'application/json','sec-fetch-site':'cross-site'},403]]){
    assert.equal((await workerModule.fetch(request(headers),configured,ctx)).status,status);
  }
  const disabled=await workerModule.fetch(request({'content-type':'application/json'}),{...configured,WORK_ITEMS_ENABLED:'false'},ctx);assert.equal(disabled.status,404);
  const response=await workerModule.fetch(request({'content-type':'application/json',origin:'https://test.invalid'}),configured,ctx),result=await response.json();
  assert.equal(response.status,200);assert.equal(result.status,'done');assert.equal(result.readback.task.status,'done');
});

test('existing MCP batch returns explicit monitoring on empty intake without broadening Event scope or mutating Tasks',async()=>{
  const ordinary=await makeTask('task:ordinary-not-monitored'),task=await makeTask('task:daily-monitor');
  const before=await getSafeReviewBatch(db);
  await saveTaskReport(db,input(task,'report:daily-monitor'),owner);
  const monitoring=await getTaskMonitoringTargets(db);
  assert.equal(monitoring.items.some(i=>i.task_id===task.task_id),true);
  assert.equal(monitoring.items.some(i=>i.task_id===ordinary.task_id),false);
  assert.equal(monitoring.items.some(i=>i.sensitivity==='restricted'),false);
  const after=await getSafeReviewBatch(db);assert.equal(after.batch_id,before.batch_id);assert.equal(after.batch_version,before.batch_version);assert.equal(after.event_count,0);
  const receipts=(await db.prepare('SELECT count(*) n FROM work_item_requests').first()).n;
  const c=new Client({name:'monitoring-test',version:'1'},{versionNegotiation:{mode:'auto'}});
  await c.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{fetch:(input,init)=>workerModule.fetch(new Request(input,init),env,{access:{getIdentity:async()=>({email:'owner@test.invalid'})}})}));
  try{
    const result=(await c.callTool({name:'get_daily_review_packet',arguments:{limit:1}})).structuredContent;
    assert.equal(result.packet.event_count,0);assert.equal(result.monitoring.items.some(i=>i.task_id===task.task_id),true);
    assert.equal((await db.prepare('SELECT count(*) n FROM work_item_requests').first()).n,receipts);
    assert.equal((await getTask(db,task.task_id)).version,task.version);
  }finally{await c.close();}
  const done=await saveTaskReport(db,{...input(task,'report:stop-daily-monitor','complete'),expected_version:1},owner);
  assert.equal(done.status,'done');assert.equal((await getTaskMonitoringTargets(db)).items.some(i=>i.task_id===task.task_id),false);
});

test('monitoring projection is bounded and reports overflow without including restricted targets',async()=>{
  const restricted=await makeTask('task:daily-restricted',{sensitivity:'restricted'});await saveTaskReport(db,input(restricted,'report:daily-restricted'),owner);
  for(let n=0;n<11;n++){
    const task=await makeTask('task:bounded-monitor:'+n,{sensitivity:n===0?'sensitive':'normal'});
    await saveTaskReport(db,{...input(task,'report:bounded-monitor:'+n),report:'x'.repeat(500)},owner);
  }
  const monitoring=await getTaskMonitoringTargets(db);
  assert.equal(monitoring.items.length,10);assert.equal(monitoring.has_more,true);assert.ok(monitoring.total>10);
  assert.equal(monitoring.items.some(i=>i.task_id===restricted.task_id),false);
  assert.equal(monitoring.items.some(i=>i.sensitivity==='sensitive'),true);
  assert.ok(monitoring.items.every(i=>i.owner_report.length<=240));
});
