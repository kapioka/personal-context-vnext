import test,{before,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import {ingestEvent} from '../src/domain/events.js';
import {createKnowledge} from '../src/domain/knowledge.js';
import {createRelation} from '../src/domain/relations.js';
import {findRelatedKnowledge} from '../src/daily-review/knowledge-retrieval.js';
import {getSafeReviewBatch,getSafeRelatedContext} from '../src/mcp/safe-review.js';
import {getKnowledgeConnectionReview,commitKnowledgeConnectionReview} from '../src/mcp/knowledge-connections.js';
const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let db,env;
const actor='mcp:daily',at='2026-10-04T21:00:00Z'; // Oct 5 JST
before(async()=>{await harness.listen();const worker=harness.getWorker();await worker.applyD1Migrations('DB');env=await worker.getEnv();db=env.DB;});
after(async()=>harness.close());
beforeEach(async()=>{await db.batch(['inspection_actions','inspection_issues','inspection_events','knowledge_connection_reviews','knowledge_connection_requests','mcp_scope_assertions','relations','knowledge_sources','knowledge_revisions','knowledge','events'].map(t=>db.prepare(`DELETE FROM ${t}`)));});
async function knowledge(id,title='ベース 練習',sensitivity='normal'){
  await ingestEvent(db,{event_id:`event:${id}`,source_type:'test',source_key:id,summary:title,evidence_basis:'user_authored',sensitivity,status:'processed'});
  await createKnowledge(db,{knowledge_id:`knowledge:${id}`,kind:'fact',title,statement:`${title}の経験を継続して整理する`,status:'active',source_event_ids:[`event:${id}`],sensitivity});
  // Keep retained source timestamps before the simulated review clock. Otherwise
  // running this test later makes every source look newly added after the review.
  await db.prepare("UPDATE knowledge_sources SET created_at='2026-10-01T00:00:00.000Z' WHERE knowledge_id=?1").bind(`knowledge:${id}`).run();
}
function payload(review,outcome='no_relation'){
  return {request_id:review.request_id,review_id:review.review_id,decisions:review.focals.map(f=>({knowledge_id:f.knowledge_id,outcome,reason:'Statements reviewed; no additional supported connection.',links:[]}))};
}
const reject=(p,code)=>assert.rejects(p,e=>e.code===code);
test('old relevant Knowledge wins over unrelated recency, and empty intake still returns connection review',async()=>{
  await knowledge('bass');await db.prepare("UPDATE knowledge SET updated_at='2020-01-01' WHERE knowledge_id='knowledge:bass'").run();
  await knowledge('hair','ヘアブラシ');
  assert.equal((await findRelatedKnowledge(db,'ベース 練習の再開',1))[0].knowledge_id,'knowledge:bass');
  const batch=await getSafeReviewBatch(db);assert.equal(batch.event_count,0);
  const context=await getSafeRelatedContext(db,{batch_id:batch.batch_id,batch_version:batch.batch_version},actor);
  assert.equal('knowledge_connection_review' in context,false);
  assert.equal((await getKnowledgeConnectionReview(db,actor,at)).focals.length,2);
});
test('atomic candidate links inherit sensitivity, use retained source, replay once and enforce daily bound',async()=>{
  for(const id of ['a','b','c','d'])await knowledge(id,'ベース 練習',id==='b'?'sensitive':'normal');
  const review=await getKnowledgeConnectionReview(db,actor,at);assert.equal(review.focals.length,3);
  const input=payload(review);const focal=review.focals.find(f=>f.knowledge_id!=='knowledge:b');
  const decision=input.decisions.find(d=>d.knowledge_id===focal.knowledge_id);
  decision.outcome='related';decision.links=[{target_id:'knowledge:b',relation_type:'related_to'}];
  assert.equal((await commitKnowledgeConnectionReview(db,input,actor,at)).applied_count,1);
  const row=await db.prepare('SELECT * FROM relations').first();
  assert.equal(row.status,'candidate');assert.equal(row.basis,'inferred');assert.equal(row.sensitivity,'sensitive');
  assert.equal(row.evidence_event_id,`event:${focal.knowledge_id.split(':')[1]}`);
  assert.equal((await commitKnowledgeConnectionReview(db,input,actor,at)).duplicate,true);
  await reject(commitKnowledgeConnectionReview(db,{...input,decisions:input.decisions.map(d=>({...d,reason:'Changed'}))},actor,at),'idempotency_conflict');
  await reject(commitKnowledgeConnectionReview(db,input,'mcp:other',at),'idempotency_conflict');
  assert.equal((await getKnowledgeConnectionReview(db,actor,at)).focals.length,0);
  assert.equal((await getKnowledgeConnectionReview(db,actor,'2026-10-05T21:00:00Z')).focals.length,1);
});
test('no relation does not force edges; deferred waits seven days and changed versions return next day',async()=>{
  await knowledge('a');await knowledge('b');
  const review=await getKnowledgeConnectionReview(db,actor,at),input=payload(review);
  input.decisions[0].outcome='deferred';
  await commitKnowledgeConnectionReview(db,input,actor,at);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM relations').first()).n,0);
  assert.equal((await getKnowledgeConnectionReview(db,actor,'2026-10-06T00:00:00Z')).focals.length,0);
  assert.equal((await getKnowledgeConnectionReview(db,actor,'2026-10-12T00:00:00Z')).focals.length,1);
  const changed=input.decisions[1].knowledge_id;
  await db.prepare('UPDATE knowledge SET version=version+1 WHERE knowledge_id=?1').bind(changed).run();
  assert.ok((await getKnowledgeConnectionReview(db,actor,'2026-10-06T00:00:00Z')).focals.some(f=>f.knowledge_id===changed));
});
test('reject stale, another actor, arbitrary target, rejected links, and atomic source race without partial writes',async()=>{
  await knowledge('a');await knowledge('b');await knowledge('private','ベース 練習','restricted');
  let review=await getKnowledgeConnectionReview(db,actor,at),input=payload(review);
  assert.equal(review.focals.some(f=>f.knowledge_id==='knowledge:private'),false);
  await reject(commitKnowledgeConnectionReview(db,input,'mcp:other',at),'connection_review_conflict');
  input.decisions[0].outcome='related';input.decisions[0].links=[{target_id:'knowledge:private',relation_type:'related_to'}];
  await reject(commitKnowledgeConnectionReview(db,input,actor,at),'context_target_forbidden');
  await createRelation(db,{relation_id:'relation:rejected',source_type:'knowledge',source_id:'knowledge:a',target_type:'knowledge',target_id:'knowledge:b',relation_type:'related_to',status:'rejected'});
  assert.equal((await getKnowledgeConnectionReview(db,actor,at)).review_id,review.review_id);
  review=await getKnowledgeConnectionReview(db,actor,at);input=payload(review);
  input.decisions[0].outcome='related';input.decisions[0].links=[{target_id:review.focals[0].neighbors[0].knowledge_id,relation_type:'related_to'}];
  await reject(commitKnowledgeConnectionReview(db,input,actor,at),'existing_relation');
  input=payload(review);
  // Mutate source after validation but before the transactional guard executes.
  const raced={prepare:db.prepare.bind(db),batch:async statements=>{await db.prepare("UPDATE events SET content_hash='changed' WHERE event_id='event:a'").run();return db.batch(statements);}};
  await reject(commitKnowledgeConnectionReview(raced,input,actor,at),'connection_review_conflict');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_connection_reviews').first()).n,0);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_connection_requests').first()).n,0);
});
test('delegated MCP SDK completes empty-intake connection review with typed output and retained receipts',async()=>{
  await knowledge('a');
  const client=new Client({name:'connection-review-test',version:'1'},{versionNegotiation:{mode:'auto'}});
  await client.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{
    fetch:(input,init)=>workerModule.fetch(new Request(input,init),{...env,ACCESS_POLICY_AUD:'owner-audience',ACCESS_MCP_POLICY_AUD:'daily-audience'},
      {access:{aud:'daily-audience',getIdentity:async()=>({email:'owner@test.invalid'})}})}));
  try{
    const review=(await client.callTool({name:'get_knowledge_connection_review',arguments:{}})).structuredContent.review;
    assert.equal('scope' in review,false);
    const result=await client.callTool({name:'commit_knowledge_connection_review',arguments:payload(review)});
    assert.equal(result.isError,undefined);assert.equal(result.structuredContent.ok,true);
    assert.equal(result.structuredContent.applied_count,0);
    assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_connection_reviews').first()).n,1);
  }finally{await client.close();}
});

test('zero focals commit distinguishes no due from daily budget consumed without another telemetry write',async()=>{
  const empty=await getKnowledgeConnectionReview(db,actor,at);
  assert.equal(empty.empty_reason,'no_due');
  const noDue=await commitKnowledgeConnectionReview(db,payload(empty),actor,at);
  assert.deepEqual(noDue.connection_review,{reviewed:0,empty_reason:'no_due'});
  assert.equal((await commitKnowledgeConnectionReview(db,payload(empty),actor,at)).duplicate,true);
  for(const id of ['a','b','c','d'])await knowledge(id);
  const full=await getKnowledgeConnectionReview(db,actor,at);await commitKnowledgeConnectionReview(db,payload(full),actor,at);
  const exhausted=await getKnowledgeConnectionReview(db,actor,at);
  assert.equal(exhausted.empty_reason,'daily_limit_reached');assert.equal(exhausted.focals.length,0);
  const result=await commitKnowledgeConnectionReview(db,payload(exhausted),actor,at);
  assert.deepEqual(result.connection_review,{reviewed:0,empty_reason:'daily_limit_reached'});
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_connection_reviews').first()).n,3);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM inspection_events WHERE status='noop'").first()).n,2);
});

test('unrelated relation changes before and inside commit do not invalidate review',async()=>{
  for(const id of ['a','b','c','d'])await knowledge(id);
  const review=await getKnowledgeConnectionReview(db,actor,at),input=payload(review);
  const unrelated=()=>createRelation(db,{relation_id:'relation:unrelated',source_type:'knowledge',source_id:'knowledge:c',target_type:'knowledge',target_id:'knowledge:d',relation_type:'depends_on'});
  const raced={prepare:db.prepare.bind(db),batch:async statements=>{await unrelated();return db.batch(statements);}};
  assert.equal((await commitKnowledgeConnectionReview(raced,input,actor,at)).connection_review.reviewed,3);
});

for(const reverse of [false,true])test(`planned pair is transaction-guarded including reverse symmetric pair: ${reverse}`,async()=>{
  await knowledge('a');await knowledge('b');const review=await getKnowledgeConnectionReview(db,actor,at),input=payload(review);
  const first=input.decisions[0];first.outcome='related';first.links=[{target_id:review.focals[0].neighbors[0].knowledge_id,relation_type:'related_to'}];
  const ids=[first.knowledge_id,first.links[0].target_id];if(reverse)ids.reverse();
  const raced={prepare:db.prepare.bind(db),batch:async statements=>{
    await createRelation(db,{relation_id:'relation:raced',source_type:'knowledge',source_id:ids[0],target_type:'knowledge',target_id:ids[1],relation_type:'related_to',status:'archived'});
    return db.batch(statements);
  }};
  await reject(commitKnowledgeConnectionReview(raced,input,actor,at),'connection_review_conflict');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_connection_requests').first()).n,0);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM knowledge_connection_reviews').first()).n,0);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM relations').first()).n,1);
});

test('zero-focal read cannot record no_due after new eligible Knowledge arrives',async()=>{
  const review=await getKnowledgeConnectionReview(db,actor,at);
  const raced={prepare:db.prepare.bind(db),batch:async statements=>{await knowledge('arrived');return db.batch(statements);}};
  await reject(commitKnowledgeConnectionReview(raced,payload(review),actor,at),'connection_review_conflict');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM inspection_events').first()).n,0);
});
