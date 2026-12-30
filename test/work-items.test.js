import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import workerModule from '../src/index.js';
import {syncEngineeringIssues,readEngineeringIssue} from '../src/engineering/issues.js';
import {listWorkItems} from '../src/dashboard/work-items.js';
import {saveWorkItemLink,saveTaskSituation,getTaskSituation} from '../src/dashboard/work-actions.js';
import {runCognitiveMaintenance,listCognitiveNotices,cognitiveFindings} from '../src/context/maintenance.js';
import {createTask} from '../src/domain/tasks.js';
import {ingestEvent} from '../src/domain/events.js';
import {createKnowledge} from '../src/domain/knowledge.js';
import {createInsight} from '../src/domain/insights.js';
import {recordInspectionFailure,runInspectionMonitor} from '../src/inspection/service.js';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env,w;
const owner='access:owner',repo='example-owner/memory-demo';
before(async()=>{await harness.listen();w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB;});
after(async()=>harness.close());
beforeEach(async()=>{
  const tables=['cognitive_notices','external_reflection_outbox','task_evidence_refs','task_situation_revisions','work_item_requests','work_item_links','engineering_issue_cache','engineering_issue_sync','inspection_actions','inspection_issues','relations','insight_sources','insights','knowledge_sources','knowledge_revisions','knowledge','resume_capsule_revisions','tasks','events'];
  await db.batch(tables.map(t=>db.prepare(`DELETE FROM ${t}`)));
});
const issue=(n,state='open')=>({id:n,number:n,title:'Same title',state,html_url:`https://github.com/${repo}/issues/${n}`,labels:[{name:'label'}],updated_at:new Date().toISOString()});
const page=(data,next=null)=>new Response(JSON.stringify(data),{headers:next?{link:`<${next}>; rel="next"`}:{}});
const enabled=()=>({...env,ENGINEERING_SYNC_ENABLED:'true',ENGINEERING_GITHUB_TOKEN:'fixture-only',WORK_ITEMS_ENABLED:'true'});
async function sync(data,options={}) {return syncEngineeringIssues(enabled(),{fetcher:async()=>page(data),...options});}
async function task(id='task:a',status='open',sensitivity='normal'){return createTask(db,{task_id:id,title:'Same title',status,sensitivity,project_key:'case'});}
const link=(active=true,v=0,request='link:1')=>({request_id:request,link_id:'link:case',expected_version:v,left_type:'task',left_id:'task:a',right_type:'github_issue',right_id:'1',relation:'same_case',active,basis:'Owner confirmed exact case'});
const situation=(complete=false)=>({request_id:'situation:1',task_id:'task:a',expected_task_version:1,expected_status:'open',expected_version:0,current_state:'Machine acceptance passed',next_step:'Owner checks practical effect',evidence_basis:'user_explicit',evidence_refs:[{type:'acceptance',id:'acceptance:42',note:'Tests passed'},{type:'deploy',id:'deploy:42',note:'Worker release'},{type:'artifact',id:'artifact:42',note:'Implementation'},{type:'issue',id:`${repo}#1`,note:'Exact issue'}],complete});

test('GitHub full scan follows Link, excludes PRs, deduplicates immutable IDs and retains original states',async()=>{
  const next='https://api.github.com/repositories/123456789/issues?state=all&per_page=100&after=fixture&page=2';
  let calls=0;const first=Array.from({length:100},(_,i)=>issue(i+1));first[99].pull_request={};
  const result=await syncEngineeringIssues(enabled(),{fetcher:async(url,init)=>{assert.equal(init.redirect,'manual');assert.match(init.headers.Authorization,/fixture/);calls++;if(calls===2)assert.equal(url,next);return calls===1?page(first,next):page([issue(1,'closed'),issue(101)]);}});
  assert.equal(result.sources[0].status,'complete');assert.equal(result.sources[0].count,100);assert.equal(calls,2);
  const rows=(await listWorkItems(db,{mode:'all',source_type:'github_issue',limit:100})).items.flatMap(g=>g.members);
  assert.equal(rows.length,100);assert.equal(rows.find(r=>r.source_id==='1').status,'closed');assert.equal(rows.some(r=>r.source_id==='100'),false);
});
test('identical complete GitHub scans advance freshness with zero cache writes',async t=>{
  const issues=[issue(1),issue(2,'closed')];
  const firstAt=new Date().toISOString(), nextAt=new Date(Date.parse(firstAt)+1000).toISOString();
  const first=(await sync(issues,{at:firstAt})).sources[0];
  const cached=()=>db.prepare('SELECT * FROM engineering_issue_cache ORDER BY issue_id').all().then(r=>r.results);
  const before=await cached();
  let batchWrites=0;
  const measured={prepare:sql=>db.prepare(sql),async batch(statements){
    const result=await db.batch(statements);
    batchWrites+=result.reduce((sum,row)=>sum+(row.meta?.rows_written??0),0);
    return result;
  }};
  const second=(await syncEngineeringIssues({...enabled(),DB:measured},{at:nextAt,fetcher:async()=>page([...issues].reverse())})).sources[0];
  assert.equal(second.generation,first.generation);
  assert.deepEqual(await cached(),before);
  assert.equal(batchWrites,0);
  assert.deepEqual(await db.prepare('SELECT last_success_at,status,lease_id FROM engineering_issue_sync').first(),
    {last_success_at:nextAt,status:'complete',lease_id:null});
  t.diagnostic('unchanged GitHub scan: 0 cache/guard batch rows written');
  await sync([issues[0]]);
  assert.equal((await cached()).find(row=>row.issue_id==='2').availability,'unavailable');
  await sync(issues);
  assert.equal((await cached()).find(row=>row.issue_id==='2').availability,'available');
});
test('failed auth/rate limit/network/mid-page/limit cannot replace last successful cache; never fetched differs from zero',async()=>{
  let empty=await listWorkItems(db);assert.equal(empty.coverage[1].repositories[0].status,'never_fetched');
  await sync([issue(1)]);const generation=(await db.prepare('SELECT generation FROM engineering_issue_sync').first()).generation;
  for(const code of [401,403,404,429]){
    await db.prepare('UPDATE engineering_issue_sync SET retry_after=NULL').run();
    const r=await syncEngineeringIssues(enabled(),{fetcher:async()=>new Response('',{status:code})});assert.equal(r.sources[0].status,'failed');
    assert.equal((await db.prepare('SELECT generation FROM engineering_issue_sync').first()).generation,generation);
  }
  await db.prepare('UPDATE engineering_issue_sync SET retry_after=NULL').run();
  let i=0;await syncEngineeringIssues(enabled(),{fetcher:async()=>{if(i++)throw Error('private error');return page([issue(2)],`https://api.github.com/repos/${repo}/issues?state=all&page=2`);}});
  assert.equal((await db.prepare('SELECT generation FROM engineering_issue_sync').first()).generation,generation);
  await syncEngineeringIssues(enabled(),{fetcher:async()=>page([issue(3)],`https://api.github.com/repos/${repo}/issues?state=all&page=2`)});
  assert.equal((await db.prepare('SELECT status FROM engineering_issue_sync').first()).status,'partial');
  assert.deepEqual((await db.prepare('SELECT issue_id FROM engineering_issue_cache').all()).results.map(r=>r.issue_id),['1']);
});
test('repo escape is rejected, retry-after respected, concurrent lease has one fetch, and missing ID is unavailable rather than closed',async()=>{
  await sync([issue(1)]);
  for(const foreign of ['https://attacker.invalid/?state=all','https://api.github.com/repositories/987654321/issues?state=all&page=2']){
    const failed=await syncEngineeringIssues(enabled(),{fetcher:async()=>page([],foreign)});
    assert.equal(failed.sources[0].error_code,'invalid_pagination');
  }
  await sync([issue(2)]);
  const missing=(await listWorkItems(db)).items.flatMap(g=>g.members).find(i=>i.source_id==='1');assert.equal(missing.availability,'unavailable');assert.equal(missing.status,'open');
  let resolve,started;const wait=new Promise(r=>{resolve=r;});const entered=new Promise(r=>{started=r;});
  const first=syncEngineeringIssues(enabled(),{fetcher:async()=>{started();await wait;return page([issue(1)]);}});await entered;
  const second=await sync([issue(9)]);assert.equal(second.sources[0].status,'leased_or_backoff');resolve();await first;
  await syncEngineeringIssues(enabled(),{fetcher:async()=>new Response('',{status:403,headers:{'retry-after':'600'}})});
  let calls=0;await syncEngineeringIssues(enabled(),{fetcher:async()=>{calls++;return page([]);}});assert.equal(calls,0);
});
test('all sources >100, identical titles/times, global pagination/filter/counts preserve full IDs; private scope is explicit',async()=>{
  for(let i=0;i<105;i++)await task(`task:${i}`);
  await task('task:private','open','restricted');await sync([issue(1)]);
  await ingestEvent(db,{event_id:'event:a',source_type:'test',source_key:'one',summary:'Same title',status:'needs_review',evidence_basis:'assistant_proposal'});
  await createKnowledge(db,{knowledge_id:'knowledge:a',kind:'fact',title:'Same title',statement:'Candidate',source_event_ids:['event:a']});
  await createInsight(db,{insight_id:'insight:a',type:'insight',title:'Same title',statement:'Candidate',source_event_ids:['event:a']});
  const all=[];let total;for(let offset=0;;offset+=13){const p=await listWorkItems(db,{limit:13,offset,q:'Same title'});total=p.total_items;all.push(...p.items.flatMap(g=>g.members));if(!p.page.has_more)break;}
  assert.equal(all.length,109);assert.equal(total,109);assert.equal(new Set(all.map(i=>i.key)).size,109);assert.equal(all.some(i=>i.source_id==='task:private'),false);
  assert.equal((await listWorkItems(db,{q:'Same title',source_type:'task'})).counts.task,105);
  assert.equal((await listWorkItems(db,{q:'Same title',sensitivity:'restricted'})).total_items,110);
  assert.equal((await listWorkItems(db,{project_key:'case',status:'open'})).total_items,105);
});
test('same_case preserves all states, replay/CAS/unlink and origin never conceal unresolved Event',async()=>{
  await task();await sync([issue(1)]);let r=await listWorkItems(db,{q:'Same title'});assert.equal(r.total_groups,2);
  await saveWorkItemLink(db,link(),owner);assert.equal((await saveWorkItemLink(db,link(),owner)).duplicate,true);
  await assert.rejects(saveWorkItemLink(db,{...link(),basis:'changed'},owner),e=>e.code==='idempotency_conflict');
  r=await listWorkItems(db,{q:'Same title'});assert.equal(r.total_groups,1);assert.equal(r.total_items,2);
  await sync([issue(1,'closed')]);r=await listWorkItems(db,{q:'Same title'});assert.equal(r.items[0].state_mismatch,true);assert.equal(r.items[0].members.length,2);
  await assert.rejects(saveWorkItemLink(db,link(false,0,'link:stale'),owner),e=>e.code==='revision_conflict');
  await saveWorkItemLink(db,link(false,1,'link:remove'),owner);assert.equal((await listWorkItems(db,{mode:'all',q:'Same title'})).total_groups,2);
  await sync([issue(1,'open')]);assert.equal((await listWorkItems(db,{source_type:'github_issue'})).items[0].members[0].status,'open');
});

test('content search and judgment counts retain sensitivity, typed IDs and full-list pagination boundaries',async()=>{
  await createTask(db,{task_id:'shared',title:'Work',description:'Searchable task content'});
  await ingestEvent(db,{event_id:'shared',source_type:'test',source_key:'content-search',summary:'Source',status:'pending',evidence_basis:'user_authored'});
  await createKnowledge(db,{knowledge_id:'shared',kind:'fact',title:'Knowledge',statement:'Searchable knowledge content',source_event_ids:['shared']});
  await createInsight(db,{insight_id:'shared',type:'insight',title:'Insight',statement:'Searchable insight content',source_event_ids:['shared']});
  await createInsight(db,{insight_id:'private',type:'insight',title:'Hidden',statement:'Searchable hidden content',sensitivity:'restricted',source_event_ids:['shared']});
  const visible=await listWorkItems(db,{q:'SEARCHABLE',limit:1});
  assert.equal(visible.total_items,3);assert.equal(visible.items.length,1);assert.equal(visible.page.has_more,true);
  assert.equal(visible.judgment_waiting_count,1);
  const normal=await listWorkItems(db,{q:'hidden content'});assert.equal(normal.total_items,0);assert.equal(normal.judgment_waiting_count,0);
  const privateScope=await listWorkItems(db,{q:'hidden content',sensitivity:'restricted'});assert.equal(privateScope.items[0].members[0].preview,'Searchable hidden content');
  const all=await listWorkItems(db,{q:'searchable',limit:100});assert.equal(new Set(all.items.flatMap(g=>g.members).map(i=>i.key)).size,3);
  assert.equal(all.items.flatMap(g=>g.members).find(i=>i.source_type==='knowledge').needs_judgment,false);
});
test('owner situation history/readback/completion ID mapping and atomic outbox; daily clients cannot complete',async()=>{
  await task();await sync([issue(1)]);await saveWorkItemLink(db,link(),owner);
  await assert.rejects(saveTaskSituation(db,situation(true),'access-mcp:daily'),e=>e.code==='owner_required');
  await assert.rejects(saveTaskSituation(db,{...situation(true),evidence_refs:[]},owner),e=>e.code==='completion_evidence_required');
  const result=await saveTaskSituation(db,situation(true),owner);assert.equal(result.readback.task.status,'done');assert.equal(result.readback.task.version,2);assert.equal(result.readback.refs.length,4);assert.equal(result.readback.outbox[0].status,'pending');
  assert.equal((await saveTaskSituation(db,situation(true),owner)).duplicate,true);
  assert.equal((await db.prepare('SELECT count(*) n FROM external_reflection_outbox').first()).n,1);
  assert.ok((await cognitiveFindings(db)).some(f=>f.code==='work_state_mismatch'));
  await runCognitiveMaintenance(enabled());assert.equal((await getTaskSituation(db,'task:a')).outbox[0].status,'pending');
  await sync([issue(1,'closed')]);await runCognitiveMaintenance(enabled());assert.equal((await getTaskSituation(db,'task:a')).outbox[0].status,'observed');
  await db.prepare('UPDATE tasks SET version=3').run();assert.equal((await getTaskSituation(db,'task:a')).history[0].stale,true);
});
test('storage failure cannot claim saved or leave partial completion/outbox/ref mappings',async()=>{
  await task();await db.prepare("CREATE TRIGGER fail_situation BEFORE INSERT ON task_situation_revisions BEGIN SELECT RAISE(ABORT,'fixture'); END").run();
  try{await assert.rejects(saveTaskSituation(db,situation(true),owner));assert.equal((await getTaskSituation(db,'task:a')).task.status,'open');assert.equal((await db.prepare('SELECT count(*) n FROM work_item_requests').first()).n,0);}finally{await db.prepare('DROP TRIGGER fail_situation').run();}
});
test('no-new-event days retain 0–2 sourced short candidates, daily cap/replay/private filters; monitor integrates advisory contradiction',async()=>{
  assert.equal((await runCognitiveMaintenance(enabled())).status,'ok');assert.equal((await listCognitiveNotices(db)).length,0);
  await ingestEvent(db,{event_id:'event:source',source_type:'test',source_key:'source',summary:'source',status:'processed',evidence_basis:'user_authored'});
  for(let i=0;i<4;i++)await createKnowledge(db,{knowledge_id:`knowledge:${i}`,kind:'fact',title:'Concept '+i,statement:'Retained source',status:'active',source_event_ids:['event:source']});
  await runCognitiveMaintenance(enabled());assert.equal((await db.prepare('SELECT count(*) n FROM cognitive_notices').first()).n,2);
  assert.equal((await db.prepare("SELECT count(*) n FROM relations WHERE status='candidate' AND basis='inferred'").first()).n,2);
  await db.prepare('DELETE FROM cognitive_notices').run();await db.prepare('DELETE FROM relations').run();
  for(let i=1;i<4;i++)await db.prepare(`INSERT INTO relations VALUES(?1,'knowledge','knowledge:0','contradicts','knowledge',?2,'inferred','tentative','candidate','event:source','normal','hash',1,'mutation','2026-10-01','2026-10-01')`).bind(`relation:${i}`,`knowledge:${i}`).run();
  await Promise.all([runCognitiveMaintenance(enabled()),runCognitiveMaintenance(enabled())]);
  assert.equal((await db.prepare('SELECT count(*) n FROM cognitive_notices').first()).n,2);assert.equal((await listCognitiveNotices(db))[0].evidence_basis,'assistant_inference');
  assert.equal((await db.prepare("SELECT count(*) n FROM tasks").first()).n,0);
  await runInspectionMonitor(db);assert.ok((await listWorkItems(db)).items.flatMap(g=>g.members).some(i=>i.source_id==='inspection:knowledge_contradiction'));
  await db.prepare("UPDATE knowledge SET sensitivity='restricted'").run();assert.equal((await listCognitiveNotices(db)).length,0);
});
test('the owner view keeps actionable members and sends automated backlog to the full list',async()=>{
  await task();
  await sync([issue(1),issue(2)]);
  await sync([issue(1)]);
  for(const [id,status] of [['event:pending','pending'],['event:judgment','needs_review']]){
    await ingestEvent(db,{event_id:id,source_type:'test',source_key:id,summary:id,evidence_basis:'user_explicit',status});
  }
  await saveWorkItemLink(db,{...link(),right_type:'event',right_id:'event:pending'},owner);
  await recordInspectionFailure(db,'fixture_failure',owner);
  await runInspectionMonitor(db);
  const visible=await listWorkItems(db,{mode:'owner'});
  const ids=work=>work.items.flatMap(group=>group.members.map(i=>i.source_id));
  assert.deepEqual(new Set(ids(visible)),new Set(['task:a','1','event:judgment']));
  assert.equal(visible.total_groups,3);
  assert.equal(visible.judgment_waiting_count,1);
  assert.equal((await listWorkItems(db,{mode:'owner',q:'event:pending'})).total_groups,0);
  const all=ids(await listWorkItems(db,{mode:'all'}));
  assert.ok(all.includes('event:pending'));
  assert.ok(all.includes('2'));
  assert.ok(all.includes('inspection:connection_failed'));
});
test('owner API read preserves Overview counts and denies unauthenticated/delegated/machine; disabled rollout keeps old API',async()=>{
  await task();
  await ingestEvent(db,{event_id:'event:pending',source_type:'test',source_key:'pending',summary:'Pending fixture',evidence_basis:'user_explicit'});
  const url='https://test.invalid/api/v1/dashboard/work-items';
  for(const [identity,aud] of [[{service_token_id:'machine'},'b'.repeat(64)],[{email:'daily@test.invalid'},'a'.repeat(64)]]) {
    const r=await workerModule.fetch(new Request(url),{...enabled(),ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64)},{access:{aud,getIdentity:async()=>identity}});assert.equal(r.status,403);
  }
  const denied=await workerModule.fetch(new Request(url),{...enabled(),ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64),ACCESS_TEAM_DOMAIN:'https://test.cloudflareaccess.com'},{});assert.equal(denied.status,401);
  const overview=(await (await w.fetch('/api/v1/dashboard/overview')).json()).overview;
  assert.equal(overview.work_items.total_groups,(await listWorkItems(db,{mode:'owner',limit:1})).total_groups);
  assert.equal(overview.work_items.total_groups,1);
  const old=await workerModule.fetch(new Request('https://test.invalid/api/v1/dashboard/tasks'),{...env,WORK_ITEMS_ENABLED:'false'},{access:{getIdentity:async()=>({email:'owner@test.invalid'})}});assert.equal(old.status,200);
});

test('owner list separates first checks from evidence reconciliation and the backlog across pages',async()=>{
  await ingestEvent(db,{event_id:'event:lanes:1',source_type:'test',source_key:'lanes:1',
    summary:'An older observation awaiting reconciliation',payload:{details:{unresolved:['日付を元の記録と照合']}},
    evidence_basis:'user_explicit',status:'needs_review',sensitivity:'normal'});
  await createKnowledge(db,{knowledge_id:'knowledge:lanes:1',kind:'preference',title:'Which setting to keep',
    statement:'The owner must decide which setting to keep.',status:'needs_review',confidence:'tentative',
    sensitivity:'normal',source_event_ids:['event:lanes:1']});
  await task('task:lanes:1','open');
  const read=(offset=0)=>listWorkItems(db,{mode:'owner',limit:1,offset});
  const page=await read();
  assert.deepEqual(page.owner_lane_counts,{decision:1,check_evidence:1,backlog:1});
  assert.equal(page.items[0].owner_lane,'decision');
  assert.equal(page.total_groups,3);
  assert.equal(page.page.has_more,true);
  const followup=(await read(1)).items[0];
  assert.equal(followup.owner_lane,'check_evidence');
  assert.equal(followup.members[0].check_preview,'日付を元の記録と照合');
  assert.equal((await read(2)).items[0].owner_lane,'backlog');
  assert.equal((await listWorkItems(db,{mode:'all'})).owner_lane_counts,undefined);
  assert.equal((await db.prepare('SELECT status FROM events WHERE event_id=?1').bind('event:lanes:1').first()).status,'needs_review');
});
