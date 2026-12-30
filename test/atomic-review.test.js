import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from 'wrangler';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import { ingestEvent } from '../src/domain/events.js';
import { getDailyReviewPacket, commitDailyReview, getDailyReviewResult } from '../src/daily-review/atomic-review.js';
import { commitDailyReviewAdditions, recordDailyReviewOutcomes } from '../src/mcp/safe-review.js';
import { commitReviewBundle, getReviewRun } from '../src/daily-review/service.js';
import { dailyReviewSchema } from '../src/mcp/safe-schemas.js';
import { createKnowledge } from '../src/domain/knowledge.js';
import { getDashboardOverview } from '../src/dashboard/service.js';
import { insertRows } from '../src/domain/insert-rows.js';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let env, db;
const actor='access:owner@test.invalid';
const tables=['daily_review_receipts','daily_review_receipt_requests','mcp_review_requests','daily_review_claims',
  'daily_review_operations','daily_review_sources','daily_review_commits','review_runs','mcp_scope_assertions',
  'knowledge_revisions','knowledge_sources','insight_sources','relations','insights','tasks','knowledge','events'];
before(async()=>{await harness.listen();const worker=harness.getWorker();await worker.applyD1Migrations('DB');env=await worker.getEnv();db=env.DB;});
after(()=>harness.close());
beforeEach(async()=>{await db.batch(tables.map(t=>db.prepare(`DELETE FROM ${t}`)));});
const event=(id='event:atomic',evidence_basis='user_explicit',sensitivity='normal')=>ingestEvent(db,{event_id:id,source_type:'test',source_key:id,summary:'ベース 練習についての本人の依頼',evidence_basis,sensitivity});
const knowledge=(i=0,overrides={})=>({operation_id:`op:k:${i}`,type:'knowledge_create',knowledge_id:`knowledge:atomic:${i}`,kind:'fact',title:'事実',statement:'本人の継続に役立つ事実',source_event_ids:['event:atomic'],...overrides});
async function input(additions=[],outcomes,options={}) {
  const packet=await getDailyReviewPacket(db,options,actor);
  return {request_id:packet.review_identity.commit_request_id,run_id:packet.review_identity.run_id,batch_id:packet.batch_id,
    batch_version:packet.batch_version,context_snapshot_id:packet.context_snapshot_id,additions,
    outcomes:outcomes??packet.events.map(e=>({event_id:e.event_id,status:'processed',resolution:additions.length?'applied':'no_entity_required'}))};
}
const reject=(p,code)=>assert.rejects(p,e=>e.code===code);
async function assertEmpty() {for(const table of tables.filter(t=>t!=='events')) assert.equal((await db.prepare(`SELECT count(*) AS n FROM ${table}`).first()).n,0,table);}
function instrument(base,{beforeWrite,failAfter}={}) {
  const stats={queries:0,maxBinds:0,writeStatements:0};let armed=false;
  const wrap=stmt=>({bind(...args){stats.maxBinds=Math.max(stats.maxBinds,args.length);return wrap(stmt.bind(...args));},
    first(...args){stats.queries++;return stmt.first(...args);},all(...args){stats.queries++;return stmt.all(...args);},run(...args){stats.queries++;return stmt.run(...args);},stmt});
  const proxy={prepare(sql){if(sql.startsWith('INSERT INTO mcp_scope_assertions'))armed=true;return wrap(base.prepare(sql));},async batch(items){
    stats.queries+=items.length;const unwrapped=items.map(i=>i.stmt??i);
    if(armed){armed=false;stats.writeStatements=items.length;if(beforeWrite)await beforeWrite();
      if(failAfter!==undefined)unwrapped.splice(failAfter+1,0,base.prepare("INSERT INTO mcp_scope_assertions VALUES('fault',0)"));}
    return base.batch(unwrapped);
  }};
  return {proxy,stats};
}

test('SDK aggregates six persisted batches and Task creations without replay inflation or partial totals',async()=>{
  await ingestEvent(db,{event_id:'event:summary:prior',source_type:'test',source_key:'prior',
    summary:'Previously deferred fixture',evidence_basis:'user_explicit',status:'needs_review'});
  const client=new Client({name:'daily-summary-test',version:'1'},{versionNegotiation:{mode:'auto'}});
  await client.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{
    fetch:(url,init)=>workerModule.fetch(new Request(url,init),env,{access:{getIdentity:async()=>({email:'owner@test.invalid'})}})}));
  const requests=[];let first;
  try {
    for(let batch=0;batch<5;batch++) {
      for(let i=0;i<5;i++)await event(`event:summary:${batch}:${i}`);
      const batchRead=(await client.callTool({name:'get_daily_review_packet',arguments:{include_reporting:false}})).structuredContent;
      const p=batchRead.packet;
      assert.equal('monitoring' in batchRead,false);
      assert.equal('pending_total' in p,false);
      assert.equal('judgment_waiting_total' in p,false);
      assert.ok(p.events.every(e=>e.task_creation.allowed));
      const applied=[3,2,3,2,2][batch], processed=[3,3,3,2,2][batch];
      const raw={request_id:p.review_identity.commit_request_id,run_id:p.review_identity.run_id,batch_id:p.batch_id,
        batch_version:p.batch_version,context_snapshot_id:p.context_snapshot_id,
        additions:p.events.slice(0,applied).map((e,i)=>({type:'task_create',operation_id:`op:summary:${batch}:${i}`,
          task_id:`task:summary:${batch}:${i}`,title:'本人が依頼した未完了の練習',origin_event_id:e.event_id})),
        outcomes:p.events.map((e,i)=>({event_id:e.event_id,status:i<processed?'processed':'needs_review',
          resolution:i<applied?'applied':i<processed?'no_entity_required':'deferred'}))};
      const saved=await client.callTool({name:'commit_daily_review',arguments:raw});
      assert.equal(saved.isError,undefined,JSON.stringify(saved));requests.push(raw.request_id);first??=raw;
    }
    const empty=(await client.callTool({name:'get_daily_review_packet',arguments:{include_reporting:false}})).structuredContent.packet;
    assert.equal(empty.event_count,0);
    const noop=await client.callTool({name:'commit_daily_review',arguments:{request_id:empty.review_identity.commit_request_id,
      run_id:empty.review_identity.run_id,batch_id:empty.batch_id,batch_version:empty.batch_version,context_snapshot_id:empty.context_snapshot_id,additions:[],outcomes:[]}});
    assert.equal(noop.structuredContent.status,'noop');requests.push(empty.review_identity.commit_request_id);
    assert.equal((await client.callTool({name:'commit_daily_review',arguments:first})).structuredContent.applied_count,0);
    const read=await client.callTool({name:'get_daily_review_result',arguments:{request_ids:requests}});
    assert.equal(read.isError,undefined,JSON.stringify(read));
    assert.deepEqual(read.structuredContent.summary,{batch_count:6,noop_count:1,applied_count:12,
      event_outcomes:{total:25,processed:13,needs_review:12,archived:0,applied_events:12}});
    const final=(await client.callTool({name:'get_daily_review_result',arguments:{request_ids:requests,include_reporting:true}})).structuredContent;
    const legacy=(await client.callTool({name:'get_daily_review_packet',arguments:{}})).structuredContent;
    assert.deepEqual(final.summary,read.structuredContent.summary);
    const {current_judgment_event_ids,other_judgment_waiting_total,no_entity_required,...reportCounts}=final.reporting;
    assert.equal(current_judgment_event_ids.length,12);
    assert.ok(current_judgment_event_ids.every(id=>id!=='event:summary:prior'));
    assert.equal(other_judgment_waiting_total,1);
    assert.deepEqual(no_entity_required,{processed:1,with_prior_knowledge_source:0});
    for(const [key,value] of Object.entries(reportCounts))assert.deepEqual(value,legacy.packet[key],key);
    assert.deepEqual(final.monitoring,legacy.monitoring);
    const tasks=(await db.prepare('SELECT task_id,origin_event_id,status FROM tasks').all()).results;
    assert.equal(tasks.length,12);assert.ok(tasks.every(t=>t.status==='open'&&t.origin_event_id.startsWith('event:summary:')));
    const before=(await db.prepare('SELECT count(*) AS n FROM mcp_review_requests').first()).n;
    const measured=instrument(db);
    assert.deepEqual((await getDailyReviewResult(measured.proxy,{request_ids:requests},actor)).summary,read.structuredContent.summary);
    assert.equal(measured.stats.queries,1);assert.equal(measured.stats.writeStatements,0);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM mcp_review_requests').first()).n,before);
    assert.deepEqual((await getDailyReviewResult(db,{request_ids:[requests[0],requests[0]]},actor)).summary,
      (await getDailyReviewResult(db,{request_ids:[requests[0]]},actor)).summary);
    const missing=await getDailyReviewResult(db,{request_ids:[requests[0],'request:absent']},actor);
    assert.equal(missing.found,false);assert.equal(missing.summary,null);assert.deepEqual(missing.missing_request_ids,['request:absent']);
    const foreign=await getDailyReviewResult(db,{request_ids:requests,include_reporting:true},'access:other');
    assert.equal(foreign.found,false);assert.equal(foreign.summary,null);assert.equal('results' in foreign,false);
    assert.equal('reporting' in foreign,false);
    for(const query of [{},{request_ids:[]},{request_ids:[...requests,requests[0]]},{request_id:requests[0],request_ids:requests},
      {request_ids:requests,run_id:first.run_id},{request_id:requests[0],include_reporting:true}])await reject(getDailyReviewResult(db,query,actor),'validation_error');
    const invalid=await client.callTool({name:'get_daily_review_result',arguments:{request_id:requests[0],request_ids:requests}});
    assert.equal(invalid.isError,true);
  } finally {await client.close();}
});

test('packet reads are bounded, principal-bound and write no state; connections are independent',async()=>{
  await event();const p=await getDailyReviewPacket(db,{},actor);
  assert.equal(p.events[0].task_creation.allowed,true);assert.ok(p.context.source_events.length);assert.ok(p.review_identity.commit_request_id.endsWith(':commit'));
  assert.equal('knowledge_connection_review' in p.context,false);await assertEmpty();
  const raw=await input([knowledge()]);await reject(commitDailyReview(db,raw,'access:other'),'context_snapshot_conflict');
  await reject(getDailyReviewPacket(db,{limit:6},actor),'validation_error');
});

test('five typed additions, create then reference, duplicate source, shared target and deferred outcomes save together',async()=>{
  await event();await event('event:second');await event('event:wait','assistant_proposal');
  const additions=[knowledge(0,{status:'active',source_event_ids:['event:atomic','event:second']}),
    {operation_id:'op:source',type:'knowledge_add_source',target_id:'knowledge:atomic:0',event_id:'event:second',relation:'context'},
    {operation_id:'op:source:duplicate',type:'knowledge_add_source',target_id:'knowledge:atomic:0',event_id:'event:second',relation:'context'},
    {operation_id:'op:task',type:'task_create',task_id:'task:atomic',title:'次の練習',origin_event_id:'event:atomic'},
    {operation_id:'op:insight',type:'insight_create',insight_id:'insight:atomic',insight_type:'connection',title:'気づき',statement:'関連の仮説',source_event_ids:['event:atomic']},
    {operation_id:'op:relation',type:'relation_create',relation_id:'relation:atomic',source_type:'knowledge',source_id:'knowledge:atomic:0',
      target_type:'task',target_id:'task:atomic',relation_type:'supports_task',evidence_event_id:'event:atomic'}];
  const raw=await input(additions,[{event_id:'event:atomic',status:'processed',resolution:'applied'},
    {event_id:'event:second',status:'processed',resolution:'applied'},{event_id:'event:wait',status:'needs_review',resolution:'deferred'}]);
  const result=await commitDailyReview(db,raw,actor);
  assert.equal(result.applied_count,5);assert.equal(result.results[2].status,'duplicate');
  assert.deepEqual(result.event_outcomes,{total:3,processed:2,needs_review:1,archived:0,applied_events:2});
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_sources').first()).n,3);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_revisions').first()).n,1);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM daily_review_claims').first()).n,0);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM events WHERE status='pending'").first()).n,3);
  const run=await getReviewRun(db,raw.run_id);assert.equal(run.status,'success');assert.equal(run.knowledge_created,1);assert.equal(run.tasks_updated,1);
  assert.ok(run.operations.every(o=>o.status==='completed'));assert.ok(run.sources.every(s=>s.applied_at));
  const next=await getDailyReviewPacket(db,{},actor);assert.equal(next.pending_total,0);assert.equal(next.judgment_waiting_total,1);
});

test('fault after every mutation statement rolls back domain, history, receipts and final request',async()=>{
  await event();const additions=[knowledge(),{operation_id:'op:t',type:'task_create',task_id:'task:a',title:'続ける',origin_event_id:'event:atomic'},
    {operation_id:'op:i',type:'insight_create',insight_id:'insight:a',insight_type:'connection',title:'仮説',statement:'仮説',source_event_ids:['event:atomic']},
    {operation_id:'op:r',type:'relation_create',relation_id:'relation:a',source_type:'knowledge',source_id:'knowledge:atomic:0',target_type:'task',target_id:'task:a',relation_type:'related_to',evidence_event_id:'event:atomic'}];
  const raw=await input(additions);let length=0;
  // Capture the actual transaction length without saving, then inject a failing
  // CHECK after each statement, including after the final result insert.
  const captured=instrument(db,{beforeWrite:()=>{throw new Error('capture only');}});
  await assert.rejects(commitDailyReview(captured.proxy,raw,actor),/capture only/);length=captured.stats.writeStatements;
  assert.ok(length>=14);
  for(let i=0;i<length;i++){
    const fault=instrument(db,{failAfter:i});await reject(commitDailyReview(fault.proxy,raw,actor),'scope_revision_conflict');await assertEmpty();
  }
});

test('lost response is discoverable without raw payload; replay and concurrent same identity have one effect',async()=>{
  await event();const raw=await input([knowledge()]);
  const results=await Promise.all([commitDailyReview(db,raw,actor),commitDailyReview(db,raw,actor)]);
  assert.equal(results.filter(r=>!r.duplicate).length,1);
  const lookup=await getDailyReviewResult(db,{request_id:raw.request_id,run_id:raw.run_id},actor);
  assert.equal(lookup.found,true);assert.equal(lookup.result.event_outcomes.total,1);assert.equal('payload' in lookup,false);
  assert.equal((await getDailyReviewResult(db,{request_id:raw.request_id},'access:other')).found,false);
  assert.equal((await commitDailyReview(db,raw,actor)).applied_count,0);
  await reject(commitDailyReview(db,{...raw,additions:[]},actor),'idempotency_conflict');
  await reject(commitDailyReview(db,raw,'access:other'),'idempotency_conflict');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge').first()).n,1);
});

test('another run for the same Event cannot duplicate receipts',async()=>{
  await event();const raw=await input([knowledge()]);
  const other={...raw,run_id:'review:other',request_id:'request:other'};
  const result=await Promise.allSettled([commitDailyReview(db,raw,actor),commitDailyReview(db,other,actor)]);
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM daily_review_receipts').first()).n,1);
});

for(const [field,value] of [['evidence_basis','assistant_proposal'],['sensitivity','restricted'],['content_hash','changed']])
test(`transaction guards Event ${field} after all preflight reads`,async()=>{
  await event();const raw=await input([knowledge()]);const raced=instrument(db,{beforeWrite:()=>db.prepare(`UPDATE events SET ${field}=?1`).bind(value).run()});
  await reject(commitDailyReview(raced.proxy,raw,actor),'scope_revision_conflict');await assertEmpty();
});

test('read-time evidence changes invalidate the principal-bound snapshot',async()=>{
  await event();const raw=await input([knowledge()]);await db.prepare("UPDATE events SET evidence_basis='tool_verified'").run();
  await reject(commitDailyReview(db,raw,actor),'context_snapshot_conflict');await assertEmpty();
});

test('invalid outcomes, inference Tasks, active user policies, restricted or out-of-scope evidence never write',async()=>{
  await event('event:atomic','assistant_proposal');
  for(const [additions,code] of [[[{operation_id:'op:t',type:'task_create',task_id:'task:a',title:'Unsupported',origin_event_id:'event:atomic'}],'task_evidence_required'],
    [[knowledge(0,{kind:'policy',status:'active'})],'insufficient_evidence'],[[knowledge(0,{source_event_ids:['event:outside']})],'cross_batch_event']]){
    await reject(commitDailyReview(db,await input(additions),actor),code);await assertEmpty();
  }
  const raw=await input([],[{event_id:'event:atomic',status:'processed',resolution:'applied'}]);
  await reject(commitDailyReview(db,raw,actor),'validation_error');await assertEmpty();
  assert.equal(dailyReviewSchema.safeParse({...raw,sql:'DELETE FROM events'}).success,false);
  await db.prepare("UPDATE events SET sensitivity='restricted'").run();
  await reject(commitDailyReview(db,await input([knowledge()]),actor),'restricted_review');await assertEmpty();
  const deferred=await input([],[{event_id:'event:atomic',status:'needs_review',resolution:'deferred'}]);
  assert.equal((await commitDailyReview(db,deferred,actor)).event_outcomes.needs_review,1);
});

test('empty batch atomically records one noop; legacy APIs cannot replay or overwrite atomic requests',async()=>{
  const raw=await input();assert.equal((await commitDailyReview(db,raw,actor)).status,'noop');
  assert.equal((await commitDailyReview(db,raw,actor)).duplicate,true);
  const {outcomes,...old}=raw;
  await reject(commitDailyReviewAdditions(db,old,actor),'review_protocol_conflict');
  const {additions,context_snapshot_id,...receipt}=raw;
  await reject(recordDailyReviewOutcomes(db,receipt,actor),'review_protocol_conflict');
  await reject(commitReviewBundle(db,{run_id:raw.run_id},actor),'review_protocol_conflict');
});

test('old partial request/claim is preserved and blocks atomic review',async()=>{
  await event();const raw=await input();const legacy={...raw,run_id:'review:legacy',request_id:'request:legacy'};delete legacy.outcomes;
  await commitDailyReviewAdditions(db,legacy,actor);
  await reject(commitDailyReview(db,raw,actor),'scope_revision_conflict');
  assert.equal((await db.prepare('SELECT run_id FROM daily_review_claims').first()).run_id,'review:legacy');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM daily_review_receipts').first()).n,0);
});

test('maximum five Events / twenty Japanese additions and one hundred provenance references fit Free query/bind budgets',async()=>{
  for(let i=0;i<5;i++)await event(`event:max:${i}`);
  const ids=Array.from({length:5},(_,i)=>`event:max:${i}`);
  const raw=await input(Array.from({length:20},(_,i)=>knowledge(i,{statement:'あ'.repeat(700),source_event_ids:ids})));
  assert.ok(Buffer.byteLength(JSON.stringify(raw))<64*1024);
  const measured=instrument(db);const result=await commitDailyReview(measured.proxy,raw,actor);
  assert.equal(result.applied_count,20);assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_sources').first()).n,100);
  assert.ok(measured.stats.queries<=45,JSON.stringify(measured.stats));assert.ok(measured.stats.maxBinds<=100);
  console.log('ATOMIC_MAX_BUDGET',JSON.stringify(measured.stats));
  await reject(commitDailyReview(db,{...raw,extra:'あ'.repeat(22000)},actor),'payload_too_large');
});

test('metadata recording failure cannot reverse saved receipts',async()=>{
  await event();const raw=await input([knowledge()]);const proxy={prepare(sql){
    if(sql.includes('system_component_status'))throw new Error('metadata unavailable');return db.prepare(sql);
  },batch:db.batch.bind(db)};
  assert.equal((await commitDailyReview(proxy,raw,actor)).status,'success');
  assert.equal((await getDailyReviewResult(db,{request_id:raw.request_id},actor)).found,true);
});

test('existing target changes are refused and identical creations are counted as duplicates',async()=>{
  await event();await commitDailyReview(db,await input([knowledge(0,{status:'active'})]),actor);
  await event('event:later');
  const additions=[{operation_id:'op:later:source',type:'knowledge_add_source',target_id:'knowledge:atomic:0',event_id:'event:later',relation:'context'},
    {operation_id:'op:later:source:two',type:'knowledge_add_source',target_id:'knowledge:atomic:0',event_id:'event:later',relation:'supports'}];
  const raw=await input(additions);
  const raced=instrument(db,{beforeWrite:()=>db.prepare('UPDATE knowledge SET version=version+1').run()});
  await reject(commitDailyReview(raced.proxy,raw,actor),'scope_revision_conflict');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_sources').first()).n,1);
  const refreshed=await input(additions);assert.equal((await commitDailyReview(db,refreshed,actor)).applied_count,2);
  const audit=await db.prepare('SELECT scope_json FROM mcp_review_requests WHERE request_id=?1').bind(refreshed.request_id).first();
  assert.equal(JSON.parse(audit.scope_json).targets[0].version,2);
  await event('event:duplicate');
  const duplicate=knowledge(99,{source_event_ids:['event:duplicate']});
  await createKnowledge(db,duplicate,actor);
  const saved=await commitDailyReview(db,await input([duplicate]),actor);
  assert.equal(saved.applied_count,0);assert.equal(saved.results[0].status,'duplicate');
  assert.equal((await getReviewRun(db,saved.run_id)).knowledge_created,0);
});

test('export/isolated restore retains atomic and legacy history, projections and rollback-compatible reads',async()=>{
  await event('event:legacy');const legacy=await input();delete legacy.outcomes;
  legacy.run_id='review:legacy:restore';legacy.request_id='request:legacy:restore';
  await commitDailyReviewAdditions(db,legacy,actor);
  await recordDailyReviewOutcomes(db,{request_id:'receipt:legacy:restore',run_id:legacy.run_id,batch_id:legacy.batch_id,
    batch_version:legacy.batch_version,outcomes:[{event_id:'event:legacy',status:'processed',resolution:'no_entity_required'}]},actor);
  await event();const raw=await input([knowledge()]);await commitDailyReview(db,raw,actor);
  const snapshots=Object.fromEntries(await Promise.all(tables.map(async table=>[table,(await db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()).results])));
  const exported=JSON.stringify(snapshots);
  await db.batch(tables.map(table=>db.prepare(`DELETE FROM ${table}`)));
  // Fresh empty fixture with the unchanged migrations, restored in FK order.
  for(const table of [...tables].reverse()) {
    const rows=JSON.parse(exported)[table];if(!rows.length)continue;
    const columns=Object.keys(rows[0]);await db.batch(insertRows(db,table,columns,rows.map(row=>columns.map(key=>row[key]))));
  }
  for(const table of tables)assert.deepEqual((await db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()).results,snapshots[table],table);
  assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length,0);
  assert.equal((await getReviewRun(db,raw.run_id)).status,'success');
  assert.equal((await getDailyReviewPacket(db,{},actor)).pending_total,0);
  assert.equal((await getDailyReviewResult(db,{request_id:raw.request_id},actor)).found,true);
  const dashboard=await getDashboardOverview(db),packet=await getDailyReviewPacket(db,{},actor);
  assert.equal(dashboard.event_review.judgment_waiting_total,packet.judgment_waiting_total);
  assert.equal(dashboard.event_review.needs_review_judged_total,packet.needs_review_judged_total);
  await reject(commitReviewBundle(db,{run_id:raw.run_id},actor),'review_protocol_conflict');
});

for(const [runtime,fullProvenance] of [['node',false],['workerd',false],['workerd',true]])test(`SDK maximum additions and read-only response-loss recovery through ${runtime}${fullProvenance?' with 100 references / 64 KiB HTTP':''}`,async()=>{
  for(let i=0;i<5;i++)await event(`event:max:${i}`);
  const measured=instrument(db);let dropResponse=false,commitCalls=0;
  const client=new Client({name:'atomic-max-test',version:'1'},{versionNegotiation:{mode:'auto'}});
  await client.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{fetch:async(url,init)=>{
    let request=new Request(url,init);const body=request.method==='POST'?await request.clone().json():null;
    if(fullProvenance&&body?.params?.name==='commit_daily_review') {
      body.params._meta={...body.params._meta,'test/padding':''};
      const remaining=65536-Buffer.byteLength(JSON.stringify(body));
      assert.ok(remaining>0);
      body.params._meta['test/padding']='あ😀'.repeat(Math.floor(remaining/7))+'x'.repeat(remaining%7);
      const text=JSON.stringify(body);assert.equal(Buffer.byteLength(text),65536);
      request=new Request(url,{...init,body:text});
    }
    const result=runtime==='workerd' ? await harness.getWorker().fetch(request.url,{
      method:request.method,headers:Object.fromEntries(request.headers),body:request.body?await request.arrayBuffer():undefined})
      : await workerModule.fetch(request,{...env,DB:measured.proxy},{access:{getIdentity:async()=>({email:'owner@test.invalid'})}});
    if(body?.params?.name==='commit_daily_review'){commitCalls++;if(dropResponse)throw new TypeError('response deliberately lost after DB commit');}
    return result;
  }}));
  try {
    const packet=(await client.callTool({name:'get_daily_review_packet',arguments:{}})).structuredContent.packet;
    const ids=packet.events.map(e=>e.event_id),additions=[];
    if(fullProvenance) {
      for(let i=0;i<20;i++)additions.push(knowledge(i,{source_event_ids:ids,statement:'あ'.repeat(700)}));
    } else {
    for(let i=0;i<5;i++)additions.push(knowledge(i,{source_event_ids:ids,statement:'あ'.repeat(500)}));
    for(let i=0;i<5;i++)additions.push({operation_id:`op:s:${i}`,type:'knowledge_add_source',target_id:`knowledge:atomic:${i}`,event_id:ids[i],relation:'context'});
    for(let i=0;i<4;i++)additions.push({operation_id:`op:t:${i}`,type:'task_create',task_id:`task:max:${i}`,title:'次の行動',origin_event_id:ids[i]});
    for(let i=0;i<3;i++)additions.push({operation_id:`op:i:${i}`,type:'insight_create',insight_id:`insight:max:${i}`,insight_type:'connection',title:'仮説',statement:'あ'.repeat(500),source_event_ids:ids});
    for(let i=0;i<3;i++)additions.push({operation_id:`op:r:${i}`,type:'relation_create',relation_id:`relation:max:${i}`,source_type:'knowledge',source_id:`knowledge:atomic:${i}`,
      target_type:'task',target_id:`task:max:${i}`,relation_type:'supports_task',evidence_event_id:ids[i]});
    }
    const raw={request_id:packet.review_identity.commit_request_id,run_id:packet.review_identity.run_id,batch_id:packet.batch_id,batch_version:packet.batch_version,
      context_snapshot_id:packet.context_snapshot_id,additions,outcomes:ids.map(event_id=>({event_id,status:'processed',resolution:'applied'}))};
    measured.stats.queries=0;dropResponse=true;
    await assert.rejects(client.callTool({name:'commit_daily_review',arguments:raw}));
    const queries=measured.stats.queries;
    if(runtime==='node')assert.ok(queries<=50,JSON.stringify(measured.stats));
    assert.equal(commitCalls,1);
    console.log('ATOMIC_SDK_MAX_BUDGET',JSON.stringify({runtime,...(runtime==='node'?measured.stats:{}),payload_bytes:Buffer.byteLength(JSON.stringify(raw))}));
    const saved=await client.callTool({name:'get_daily_review_result',arguments:{request_id:raw.request_id,run_id:raw.run_id}});
    assert.equal(saved.structuredContent.found,true);assert.equal(saved.structuredContent.result.applied_count,20);
    assert.equal(commitCalls,1);
    if(fullProvenance)assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM knowledge_sources').first()).n,100);
    else {
      const tasks=(await db.prepare('SELECT origin_event_id,status FROM tasks').all()).results;
      assert.equal(tasks.length,4);
      assert.ok(tasks.every(task=>task.status==='open'&&ids.includes(task.origin_event_id)));
    }
  }finally{await client.close();}
});

test('SDK exposes typed atomic tools and completes two-call Event review with bounded output',async()=>{
  await event();const client=new Client({name:'atomic-test',version:'1'},{versionNegotiation:{mode:'auto'}});
  await client.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{
    fetch:(url,init)=>workerModule.fetch(new Request(url,init),env,{access:{getIdentity:async()=>({email:'owner@test.invalid'})}})}));
  try {
    const by=Object.fromEntries((await client.listTools()).tools.map(t=>[t.name,t]));
    for(const old of ['commit_daily_review_additions','record_daily_review_outcomes','get_daily_review_batch','get_related_context','commit_review_bundle'])assert.equal(old in by,false);
    for(const name of ['get_daily_review_packet','get_daily_review_result','get_knowledge_connection_review'])assert.equal(by[name].annotations.readOnlyHint,true);
    assert.equal(by.commit_daily_review.inputSchema.additionalProperties,false);
    assert.equal(by.commit_daily_review.inputSchema.properties.additions.maxItems,20);
    const packet=(await client.callTool({name:'get_daily_review_packet',arguments:{}})).structuredContent.packet;
    const result=await client.callTool({name:'commit_daily_review',arguments:{request_id:packet.review_identity.commit_request_id,run_id:packet.review_identity.run_id,
      batch_id:packet.batch_id,batch_version:packet.batch_version,context_snapshot_id:packet.context_snapshot_id,additions:[knowledge()],
      outcomes:[{event_id:'event:atomic',status:'processed',resolution:'applied'}]}});
    assert.equal(result.isError,undefined,JSON.stringify(result));assert.equal(result.structuredContent.event_outcomes.total,1);
    assert.equal(result.structuredContent.applied_count,1);
  } finally {await client.close();}
});
