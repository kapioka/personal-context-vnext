import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import workerModule from '../src/index.js';
import {createTask,transitionTask} from '../src/domain/tasks.js';
import {ingestEvent} from '../src/domain/events.js';
import {saveTaskSituation,getTaskSituation} from '../src/dashboard/work-actions.js';
import {getOwnerReview} from '../src/dashboard/owner-reviews.js';
import {saveResumeCapsule,getResumeCapsule,getContextPacket} from '../src/context/service.js';
import {listWorkItems} from '../src/dashboard/work-items.js';
import {syncEngineeringIssues,readEngineeringIssue,engineeringCoverage} from '../src/engineering/issues.js';
import {withResumeNote} from '../src/domain/task-current.js';
const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env,w;
before(async()=>{await harness.listen();w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB;});
after(async()=>harness.close());
const owner='access:owner',repo='example-owner/memory-demo';
const makeTask=id=>createTask(db,{task_id:id,title:id,status:'open',sensitivity:'normal'});
const sit=(task,request,complete=false)=>({request_id:request,task_id:task.task_id,expected_task_version:task.version,expected_status:task.status,expected_version:0,current_state:'Implementation accepted',next_step:'Owner effect review belongs to separate acceptance',evidence_basis:'user_explicit',evidence_refs:[{type:'acceptance',id:'acceptance:current',note:'Owner approved exact implementation completion'}],complete});
const cap=(task,request,version=0)=>({request_id:request,expected_version:version,target_type:'task',target_id:task.task_id,goal:'Implement',current_state:'Old plan',next_step:'Implement again',unresolved:['Old implementation'],invalidation_conditions:['Verify changed source'],references:[],decision_checks:[],evidence_basis:'assistant_proposal',sensitivity:'normal'});

test('current Task/list/detail/packet agree, fresh capsule note remains labelled and explicit history retains old next work',async()=>{
  const {task}=await makeTask('task:current');await saveResumeCapsule(db,cap(task,'capsule:current'),owner);
  const fresh=await getTaskSituation(db,task.task_id);assert.equal(fresh.current.next_step_source,'resume_capsule');assert.equal(fresh.current.status,'open');
  assert.equal(withResumeNote(fresh.current,{target_revision:String(task.version)},{status:'stale'}).next_step,null);
  const saved=await saveTaskSituation(db,sit(task,'situation:current'),owner);
  let packet=await getContextPacket(db,{target_type:'task',target_id:task.task_id});
  assert.equal(packet.current.next_step_source,'task_situation');assert.equal(packet.next_step,saved.readback.current.next_step);assert.equal(packet.capsule.current_state,'Implementation accepted');
  const completed=await saveTaskSituation(db,{...sit(task,'situation:done',true),expected_version:1},owner);
  assert.equal(completed.readback.task.status,'done');assert.equal(completed.readback.current.next_step,null);assert.equal(completed.readback.history[1].next_step,saved.readback.history[0].next_step);
  packet=await getContextPacket(db,{target_type:'task',target_id:task.task_id});assert.equal(packet.current.status,'done');assert.equal(packet.next_step,null);assert.deepEqual(packet.capsule.unresolved,[]);
  assert.equal((await listWorkItems(db)).items.flatMap(g=>g.members).some(i=>i.source_id===task.task_id),false);
  assert.equal((await getResumeCapsule(db,{target_type:'task',target_id:task.task_id})).next_step,null);
  assert.equal((await getResumeCapsule(db,{target_type:'task',target_id:task.task_id},1)).next_step,'Implement again');
  await saveResumeCapsule(db,cap(completed.readback.task,'capsule:completed',1),owner);
  assert.equal((await getContextPacket(db,{target_type:'task',target_id:task.task_id})).next_step,null);
  const detail=await (await w.fetch('/api/v1/dashboard/tasks/'+encodeURIComponent(task.task_id))).json();
  assert.equal(detail.detail.task.status,detail.situation.current.status);assert.equal(detail.packet.current.status,'done');assert.equal(detail.packet.next_step,null);
  await transitionTask(db,task.task_id,{expected_status:'done',status:'archived'});
  assert.equal((await getTaskSituation(db,task.task_id)).current.current_state,null);
});

test('fulfilled owner request settlement is atomic, replay safe and preserves captures, pending confirmations and history',async()=>{
  const {task}=await makeTask('task:fulfilled');
  await ingestEvent(db,{event_id:'event:request',source_type:'test',source_key:'fulfilled',summary:'Make the plan',status:'needs_review',evidence_basis:'user_explicit'});
  await ingestEvent(db,{event_id:'event:confirmed-pending',source_type:'test',source_key:'confirmed',summary:'Accepted content waiting for Daily',status:'pending',evidence_basis:'user_confirmed'});
  const read=await getOwnerReview(db,'event','event:request');
  const input={...sit(task,'situation:fulfilled',true),fulfilled_requests:[{event_id:read.item.event_id,expected_revision:read.revision,expected_review_version:read.review_version,expected_daily_request:read.daily_request}]};
  const original=await db.prepare("SELECT * FROM events WHERE event_id='event:request'").first();
  await db.prepare("CREATE TRIGGER fail_fulfilled BEFORE INSERT ON owner_review_actions BEGIN SELECT RAISE(ABORT,'injected owner action failure'); END").run();
  try{await assert.rejects(saveTaskSituation(db,input,owner),/injected/);
    assert.equal((await getTaskSituation(db,task.task_id)).task.status,'open');
    assert.equal(await db.prepare('SELECT request_id FROM work_item_requests WHERE request_id=?1').bind(input.request_id).first(),null);
  }finally{await db.prepare('DROP TRIGGER fail_fulfilled').run();}
  const race=await Promise.allSettled([saveTaskSituation(db,input,owner),saveTaskSituation(db,{...input,request_id:'situation:fulfilled-race'},owner)]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal(race.filter(r=>r.status==='rejected'&&r.reason.code==='revision_conflict').length,1);
  const winning=race[0].status==='fulfilled'?input:{...input,request_id:'situation:fulfilled-race'};
  assert.equal((await saveTaskSituation(db,winning,owner)).duplicate,true);
  await assert.rejects(saveTaskSituation(db,{...winning,current_state:'Changed retry'},owner),e=>e.code==='idempotency_conflict');
  assert.equal((await getOwnerReview(db,'event','event:request')).item.status,'processed');
  assert.deepEqual(await db.prepare("SELECT * FROM events WHERE event_id='event:request'").first(),original);
  assert.equal((await db.prepare("SELECT status FROM events_with_review_status WHERE event_id='event:confirmed-pending'").first()).status,'pending');
  assert.equal((await db.prepare("SELECT count(*) n FROM owner_review_actions WHERE source_id='event:request'").first()).n,1);
  assert.equal((await listWorkItems(db)).items.flatMap(g=>g.members).some(i=>[task.task_id,'event:request'].includes(i.source_id)),false);
  assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length,0);
});

test('fulfilled request never consumes a pending confirmation or assistant proposal, and owner permission is required',async()=>{
  const {task}=await makeTask('task:boundaries');
  for(const [id,status,basis] of [['event:pending-boundary','pending','user_confirmed'],['event:inferred-boundary','needs_review','assistant_proposal']]){
    await ingestEvent(db,{event_id:id,source_type:'test',source_key:id,summary:'Not an accepted fulfilled request',status,evidence_basis:basis});
    const read=await getOwnerReview(db,'event',id);
    await assert.rejects(saveTaskSituation(db,{...sit(task,'situation:'+id,true),fulfilled_requests:[{event_id:id,expected_revision:read.revision,expected_review_version:0,expected_daily_request:null}]},owner),e=>e.code==='fulfilled_request_required');
  }
  await assert.rejects(saveTaskSituation(db,sit(task,'situation:forbidden',true),'access-mcp:daily'),e=>e.code==='owner_required');
});

test('one direct Issue read verifies real identity, rejects redirect/null/PR/errors and never writes the scan cache',async()=>{
  const enabled={...env,ENGINEERING_SYNC_ENABLED:'true',ENGINEERING_GITHUB_TOKEN:'fixture-only'};
  const issue={id:40,number:40,title:'Current',state:'closed',html_url:`https://github.com/${repo}/issues/40`,updated_at:'2026-10-08T00:00:00Z'};
  let calls=0;
  const read=await readEngineeringIssue(enabled,{number:40,expected_issue_id:'40'},{fetcher:async(url,init)=>{calls++;assert.equal(url,`https://api.github.com/repos/${repo}/issues/40`);assert.equal(init.redirect,'manual');return new Response(JSON.stringify(issue));}});
  assert.equal(calls,1);assert.equal(read.issue.status,'closed');assert.equal(read.freshness.latest_verified,true);
  assert.equal((await db.prepare('SELECT count(*) n FROM engineering_issue_cache').first()).n,0);
  for(const value of [null,[],{...issue,id:0},{...issue,pull_request:{}},{...issue,html_url:'https://outside.invalid'}])await assert.rejects(readEngineeringIssue(enabled,{number:40},{fetcher:async()=>new Response(JSON.stringify(value))}),e=>e.code==='invalid_issue');
  await assert.rejects(readEngineeringIssue(enabled,{number:40,expected_issue_id:'41'},{fetcher:async()=>new Response(JSON.stringify(issue))}),e=>e.code==='source_identity_conflict');
  await assert.rejects(readEngineeringIssue(enabled,{number:40},{fetcher:async()=>new Response(null,{status:302,headers:{location:'https://outside.invalid'}})}),e=>e.code==='github_redirect_rejected');
  await syncEngineeringIssues(enabled,{fetcher:async()=>new Response(JSON.stringify([issue]))});
  const generation=(await db.prepare('SELECT generation FROM engineering_issue_sync').first()).generation;
  await syncEngineeringIssues(enabled,{fetcher:async()=>new Response(null,{status:302,headers:{location:'https://outside.invalid'}})});
  assert.equal((await db.prepare('SELECT generation FROM engineering_issue_sync').first()).generation,generation);
  assert.equal((await engineeringCoverage(db))[0].latest_verified,false);
  assert.equal((await db.prepare('SELECT count(*) n FROM engineering_issue_cache').first()).n,1);
});

test('direct Issue reads and current-state writes retain owner scope and cross-site/JSON protection',async()=>{
  const configured={...env,WORK_ITEMS_ENABLED:'true',ENGINEERING_SYNC_ENABLED:'true',ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64)};
  for(const path of ['github-issue?number=40','task-situation?task_id=task%3Acurrent'])for(const [identity,aud] of [[{service_token_id:'machine'},'b'.repeat(64)],[{email:'daily@example.invalid'},'a'.repeat(64)]]){
    const response=await workerModule.fetch(new Request('https://test.invalid/api/v1/dashboard/'+path),configured,{access:{aud,getIdentity:async()=>identity}});
    assert.equal(response.status,403);
  }
  const ctx={access:{aud:'b'.repeat(64),getIdentity:async()=>({email:'owner@example.invalid'})}};
  for(const [headers,status] of [[{'content-type':'text/plain'},415],[{'content-type':'application/json',origin:'https://outside.invalid'},403],[{'content-type':'application/json','sec-fetch-site':'cross-site'},403]]){
    const response=await workerModule.fetch(new Request('https://test.invalid/api/v1/dashboard/task-situation',{method:'POST',headers,body:'{}'}),configured,ctx);
    assert.equal(response.status,status);
  }
});
