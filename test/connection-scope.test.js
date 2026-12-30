import test, {before, beforeEach, after} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import {ingestEvent} from '../src/domain/events.js';
import {createKnowledge} from '../src/domain/knowledge.js';
import {getKnowledgeConnectionReview, commitKnowledgeConnectionReview} from '../src/mcp/knowledge-connections.js';

// Synthetic local fixtures only. No production IDs, statements or credentials.
const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
const actor='access-mcp:synthetic-audit', at='2026-10-29T00:00:00.000Z';
let db;
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');db=(await w.getEnv()).DB;});
after(async()=>harness.close());
beforeEach(async()=>{await db.batch(['knowledge_maintenance_reviews','knowledge_maintenance_plans','inspection_events','knowledge_connection_reviews','knowledge_connection_requests','mcp_scope_assertions','relations','knowledge_sources','knowledge_revisions','knowledge','events'].map(t=>db.prepare(`DELETE FROM ${t}`)));});
async function seed(id, term) {
  await ingestEvent(db,{event_id:`event:synthetic-${id}`,source_type:'test',source_key:`synthetic-${id}`,summary:term,evidence_basis:'user_explicit',status:'processed'});
  await createKnowledge(db,{knowledge_id:`knowledge:synthetic-${id}`,kind:'fact',title:term,statement:term,status:'active',source_event_ids:[`event:synthetic-${id}`]});
  await db.prepare("UPDATE knowledge_sources SET created_at='2026-10-01' WHERE knowledge_id=?1").bind(`knowledge:synthetic-${id}`).run();
}
async function fixture(policy={}) {
  await seed('a','alpha');await seed('b','beta');await seed('c','alpha');await seed('d','alpha');
  const review=await getKnowledgeConnectionReview(db,actor,at,policy);
  assert.deepEqual(review.focals.map(f=>f.knowledge_id),['knowledge:synthetic-a','knowledge:synthetic-b','knowledge:synthetic-c']);
  assert(review.focals[0].neighbors.some(n=>n.knowledge_id==='knowledge:synthetic-d'));
  assert(!review.focals[1].neighbors.some(n=>n.knowledge_id==='knowledge:synthetic-d'));
  assert(review.scope.entities.some(e=>e.knowledge_id==='knowledge:synthetic-d'&&e.status==='active'&&e.sensitivity==='normal'&&e.version===1));
  return {review,input:{request_id:review.request_id,review_id:review.review_id,decisions:review.focals.map(f=>({knowledge_id:f.knowledge_id,outcome:'no_relation',reason:'Synthetic bounded comparison',links:[]}))}};
}
const link={target_id:'knowledge:synthetic-d',relation_type:'related_to'};
async function emptyLedger(){for(const table of ['relations','knowledge_connection_requests','knowledge_connection_reviews','knowledge_maintenance_reviews'])assert.equal((await db.prepare(`SELECT count(*) n FROM ${table}`).first()).n,0,table);}
for(const daily_limit of ['3','12']) test(`another focal's accessible neighbor is rejected before partial save (daily ${daily_limit})`,async()=>{
  const policy={KNOWLEDGE_CONNECTION_DAILY_LIMIT:daily_limit};const {input}=await fixture(policy);
  input.decisions[0]={...input.decisions[0],outcome:'related',links:[link]};
  input.decisions[1]={...input.decisions[1],outcome:'related',links:[link]};
  await assert.rejects(commitKnowledgeConnectionReview(db,input,actor,at,policy),e=>e.code==='context_target_forbidden'&&e.message==='Target is outside returned neighbors');
  await emptyLedger();
  assert.equal((await db.prepare('SELECT sum(version) n FROM knowledge').first()).n,4);
  assert.equal((await db.prepare('SELECT count(*) n FROM knowledge_sources').first()).n,4);
});
test('a link within its own focal scope is accepted, stays candidate and exact replay has one effect',async()=>{
  const {input}=await fixture();input.decisions[0]={...input.decisions[0],outcome:'related',links:[link]};
  const result=await commitKnowledgeConnectionReview(db,input,actor,at);assert.equal(result.connection_review.reviewed,3);assert.equal(result.applied_count,1);
  const row=await db.prepare('SELECT basis,confidence,status FROM relations').first();assert.deepEqual(row,{basis:'inferred',confidence:'tentative',status:'candidate'});
  const replay=await commitKnowledgeConnectionReview(db,input,actor,at);assert.equal(replay.duplicate,true);assert.equal(replay.applied_count,0);
  assert.equal((await db.prepare('SELECT count(*) n FROM knowledge_connection_reviews').first()).n,3);
});
for(const mode of ['unknown','duplicate']) test(`${mode} focal has its own exact rejection without domain writes`,async()=>{
  const {input}=await fixture();input.decisions[1].knowledge_id=mode==='unknown'?'knowledge:synthetic-unknown':input.decisions[0].knowledge_id;
  await assert.rejects(commitKnowledgeConnectionReview(db,input,actor,at),e=>e.code==='context_target_forbidden'&&e.message==='Focal is outside the selected review');
  await emptyLedger();
});
