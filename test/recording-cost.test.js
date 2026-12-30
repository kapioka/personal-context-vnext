import test, {before, after} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import {readWorkItems} from '../src/dashboard/work-items.js';
import {eventReviewSummary} from '../src/context/owner-judgment.js';
import {getContextPacket} from '../src/context/service.js';
import {getDailyReviewPacket,commitDailyReview,getDailyReviewResult} from '../src/daily-review/atomic-review.js';
import {getInspectionStatus,getInspectionSummary} from '../src/inspection/service.js';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db;
before(async()=>{
  await harness.listen();const worker=harness.getWorker();await worker.applyD1Migrations('DB');db=(await worker.getEnv()).DB;
  // A growing corpus must not scan all supporting Knowledge for each Event.
  await db.batch([
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<400)
      INSERT INTO events(event_id,source_type,source_key,captured_at,summary,evidence_basis,status,content_hash,created_at,updated_at)
      SELECT 'cost:event:'||i,'test','cost:'||i,'2026-11-03','Synthetic record '||i,'tool_verified','needs_review','hash:'||i,'2026-11-03','2026-11-03' FROM n`),
    db.prepare(`INSERT INTO knowledge(knowledge_id,kind,title,statement,status,confidence,content_hash,last_mutation_id,created_at,updated_at)
      SELECT 'cost:knowledge:'||source_key,'fact',summary,summary,'active','high',content_hash,'cost:seed','2026-11-03','2026-11-03' FROM events`),
    db.prepare(`INSERT INTO knowledge_sources SELECT 'cost:knowledge:'||source_key,event_id,'supports','2026-11-03' FROM events`)
  ]);
});
after(()=>harness.close());

function measuredDatabase(){
  let reads=0,writes=0;
  const originals=new WeakMap();
  const record=result=>{reads+=result.meta?.rows_read??0;writes+=result.meta?.rows_written??0;return result;};
  const wrap=statement=>{
    const wrapped={bind:(...args)=>wrap(statement.bind(...args)),all:async()=>record(await statement.all()),
      first:async()=>record(await statement.all()).results[0]??null};
    originals.set(wrapped,statement);return wrapped;
  };
  // Batch statements stay native so Workerd accounts for the real query plans.
  return {db:{prepare:sql=>wrap(db.prepare(sql)),batch:async statements=>(await db.batch(statements.map(s=>originals.get(s)))).map(record)},
    usage:()=>({reads,writes})};
}

test('Dashboard and Daily recording diagnostics stay below a linear read budget for 400 supported Events',async t=>{
  for(const [name,read] of [['dashboard',readWorkItems],['daily',eventReviewSummary]]){
    await t.test(name,async()=>{
    const measured=measuredDatabase();const result=await read(measured.db);const usage=measured.usage();
    t.diagnostic(`${name}: ${usage.reads} rows read, ${usage.writes} written`);
    assert.equal(usage.writes,0);
    assert.ok(usage.reads<20000,`${name} read ${usage.reads} rows for 400 Events`);
    if(name==='dashboard'){
      const events=result.items.filter(item=>item.source_type==='event');assert.equal(events.length,400);
      assert.ok(events.every(item=>item.recorded_exactly&&item.review_deferred&&!item.needs_judgment));
    }else{assert.equal(result.stored_deferred_total,400);assert.equal(result.judgment_waiting_total,0);}
    });
  }
});

test('an exact Knowledge lookup keeps its D1 read cost independent of unrelated records', async t => {
  const measured = measuredDatabase();
  const result = await getContextPacket(measured.db, {target_type:'knowledge', target_id:'cost:knowledge:cost:200'});
  const {reads, writes} = measured.usage();
  t.diagnostic(`Knowledge lookup: ${reads} rows read, ${writes} written`);
  assert.equal(result.knowledge[0].sources[0].event_id, 'cost:event:200');
  assert.ok(reads > 0 && reads < 40, `Knowledge lookup read ${reads} rows in a 400-record fixture`);
  assert.equal(writes, 0);
});

test('six Daily batches keep identical write scope while reporting only once', async t => {
  const actor='access:cost@example.invalid';
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30)
    INSERT INTO events(event_id,source_type,source_key,captured_at,summary,evidence_basis,status,content_hash,created_at,updated_at)
    SELECT 'cost:pending:'||i,'test','pending:'||i,'2026-11-08','Pending fixture '||i,'user_explicit','pending','pending:'||i,
      '2026-11-08','2026-11-08' FROM n`).run();
  await db.prepare("INSERT INTO knowledge_sources VALUES('cost:knowledge:cost:200','cost:pending:1','supports','2026-11-03')").run();
  const legacy=measuredDatabase(), compact=measuredDatabase(), ids=[];
  let oldBytes=0,newBytes=0;
  const bytes=value=>Buffer.byteLength(JSON.stringify(value),'utf8');
  for(let i=0;i<6;i++){
    const full=await getDailyReviewPacket(legacy.db,{},actor);
    const packet=await getDailyReviewPacket(compact.db,{include_reporting:false},actor);
    assert.equal(packet.events.length,5);
    assert.deepEqual(packet,Object.fromEntries(Object.keys(packet).map(key=>[key,full[key]])));
    oldBytes+=bytes(full);newBytes+=bytes(packet);
    const {run_id,commit_request_id}=packet.review_identity;
    const saved=await commitDailyReview(db,{run_id,request_id:commit_request_id,batch_id:packet.batch_id,
      batch_version:packet.batch_version,context_snapshot_id:packet.context_snapshot_id,additions:[],
      outcomes:packet.events.map(e=>({event_id:e.event_id,status:'processed',resolution:'no_entity_required'}))},actor);
    assert.equal(saved.status,'success');
    ids.push(commit_request_id);
  }
  const finalPacket=await getDailyReviewPacket(legacy.db,{},actor);
  const oldResult=await getDailyReviewResult(legacy.db,{request_ids:ids},actor);
  const final=await getDailyReviewResult(compact.db,{request_ids:ids,include_reporting:true},actor);
  assert.deepEqual(final.summary,oldResult.summary);
  const {current_judgment_event_ids,other_judgment_waiting_total,no_entity_required,...reportCounts}=final.reporting;
  for(const [key,value] of Object.entries(reportCounts))assert.deepEqual(value,finalPacket[key],key);
  assert.deepEqual(current_judgment_event_ids,[]);
  assert.equal(other_judgment_waiting_total,0);
  assert.deepEqual(no_entity_required,{processed:30,with_prior_knowledge_source:1});
  assert.equal(final.reporting.pending_total,0);
  assert.equal(final.summary.event_outcomes.processed,30);
  oldBytes+=bytes(finalPacket)+bytes(oldResult);newBytes+=bytes(final);
  const oldUsage=legacy.usage(),newUsage=compact.usage();
  assert.equal(oldUsage.writes+newUsage.writes,0);
  assert.ok(newUsage.reads<oldUsage.reads*0.6);
  assert.ok(newBytes<oldBytes);
  t.diagnostic(`6 batches: ${oldUsage.reads} → ${newUsage.reads} read rows, ${oldBytes} → ${newBytes} packet/result bytes`);
});

test('inspection counts skip the paged Knowledge projection and history payload',async t=>{
  const at='2026-11-08T09:00:00.000Z';
  await db.prepare("INSERT INTO inspection_events VALUES('cost:inspection:0','access:cost','fixture','2026-11-08','success','server_commit',1,NULL,?1)").bind(at).run();
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<400)
    INSERT INTO inspection_events SELECT 'cost:inspection:'||i,'access:cost','fixture','2026-11-08',
      'success','server_commit',1,NULL,'2026-11-08T08:00:00.000Z' FROM n`).run();
  const detailed=measuredDatabase(), light=measuredDatabase();
  const page=await getInspectionStatus(detailed.db,{at,limit:1});
  const summary=await getInspectionSummary(light.db,{at});
  assert.deepEqual(summary,Object.fromEntries(Object.keys(summary).map(key=>[key,page[key]])));
  assert.equal(page.events.length,30);
  assert.ok(light.usage().reads<detailed.usage().reads);
  assert.equal(light.usage().writes,0);
  t.diagnostic(`inspection: ${detailed.usage().reads} → ${light.usage().reads} read rows`);
});
