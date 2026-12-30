import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from 'wrangler';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import worker from '../src/index.js';
import { getContextPacket } from '../src/context/service.js';
import { memoryReviewEnabled } from '../src/context/memory-review.js';

const harness = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });
const now = '2026-12-01T00:00:00Z';
const enabled = { memoryReviewEnabled: true, relatedKnowledgeEnabled: true };
const brief = {target_type:'knowledge', memory_view:'topic_brief', target_id:'knowledge:current'};
const review = {...brief, memory_view:'dreaming_review', review_trigger:'explicit_correction', related:'one_hop'};
let env, DB;

before(async () => {
  await harness.listen();
  const instance = harness.getWorker();
  await instance.applyD1Migrations('DB');
  env = await instance.getEnv();
  ({DB} = env);
  const insert = (sql, ...args) => DB.prepare(sql).bind(...args).run();
  for (const [id,title,body,status,sensitivity,version] of [
    ['knowledge:current','Field check','Current field-specific decision: use bench B after it is available.', 'active','normal',2],
    ['knowledge:neighbor','Prerequisite','Require recorded calibration before moving a test from simulation.','candidate','normal',1],
    ['knowledge:lexical','Test checklist','Lexical match: checklist before and after calibration.','needs_review','normal',1],
    ['knowledge:private','Test checklist','HIDDEN KNOWLEDGE','active','restricted',1],
    ['knowledge:long','Long excerpt','😀'.repeat(600),'active','normal',1]
  ]) {
    await insert(`INSERT INTO knowledge(knowledge_id,kind,title,statement,status,confidence,sensitivity,version,
      content_hash,last_mutation_id,created_at,updated_at,valid_from) VALUES (?1,'fact',?2,?3,?4,'tentative',?5,?6,'h',?1,?7,?7,?7)`,
      id,title,body,status,sensitivity,version,now);
  }
  await insert(`INSERT INTO knowledge_revisions(revision_id,knowledge_id,revision_no,before_json,after_json,reason,actor,mutation_id,created_at)
    VALUES ('rev:two','knowledge:current',2,?1,?2,'corrected','access:owner','mutation:two',?3)`,
    JSON.stringify({statement:'PRIVATE-OLD-TEXT',sensitivity:'restricted',source_event_ids:['event:hidden']}),
    JSON.stringify({statement:'New',sensitivity:'normal',source_event_ids:['event:explicit']}), now);
  for (const [id, basis, sensitivity, relation] of [
    ['event:explicit','user_explicit','normal','supports'],
    ['event:contrary','tool_verified','normal','contradicts'],
    ['event:hidden','external_source','restricted','contradicts']
  ]) {
    await insert(`INSERT INTO events(event_id,source_type,source_key,captured_at,summary,evidence_basis,sensitivity,content_hash,created_at,updated_at)
      VALUES (?1,'manual',?1,?2,'Fixture evidence',?3,?4,'h',?2,?2)`,id,now,basis,sensitivity);
    await insert(`INSERT INTO knowledge_sources(knowledge_id,event_id,relation,created_at)
      VALUES ('knowledge:current',?1,?2,?3)`,id,relation,now);
  }
  await insert(`INSERT INTO relations(relation_id,source_type,source_id,relation_type,target_type,target_id,status,
    sensitivity,content_hash,last_mutation_id,created_at,updated_at)
    VALUES ('relation:visible','knowledge','knowledge:current','related','knowledge','knowledge:neighbor','confirmed',
      'normal','h','fixture',?1,?1)`,now);
});
after(async () => harness.close());

test('disabled and delegated profiles never gain access; ordinary packet content is unchanged', async () => {
  const normal = {target_type:'knowledge',target_id:'knowledge:current'};
  const normalize = ({retrieved_at,...body}) => body;
  assert.deepEqual(normalize(await getContextPacket(DB, normal)), normalize(await getContextPacket(DB, normal, enabled)));
  await assert.rejects(getContextPacket(DB, brief), {code:'context_memory_review_disabled'});
  for (const actor of ['access-mcp:delegated','access-machine:service','access-muse','mcp']) {
    assert.equal(memoryReviewEnabled({CONTEXT_MEMORY_REVIEW_ENABLED:'true'}, actor), false);
  }
  assert.equal(memoryReviewEnabled({CONTEXT_MEMORY_REVIEW_ENABLED:'true'}, 'access:owner'), true);
  await assert.rejects(getContextPacket(DB, {...brief,target_id:'knowledge:private'}, enabled), {code:'context_target_not_found'});
  await assert.rejects(getContextPacket(DB, {...brief,review_trigger:'revised'}, enabled), {code:'validation_error'});
  await assert.rejects(getContextPacket(DB, {...review,target_id:undefined}, enabled), {code:'validation_error'});
});

test('topic brief is short, versioned, grounded and does not disclose hidden event identifiers', async () => {
  const view = await getContextPacket(DB, {...brief, related:'one_hop'}, enabled);
  assert.equal(view.items[0].version, 2);
  assert.equal(view.items[0].valid_from, now);
  assert.equal(view.items[0].confidence,'tentative');
  assert.deepEqual(view.items[0].counterevidence,['event:contrary']);
  assert.equal(view.items[0].evidence[0].statement_change_evidence,true);
  assert.equal(view.items[1].status,'candidate');
  assert.equal(view.items[1].via.id,'relation:visible');
  assert.doesNotMatch(JSON.stringify(view), /event:hidden|PRIVATE-OLD-TEXT/);
  const long = await getContextPacket(DB,{...brief,target_id:'knowledge:long'}, enabled);
  assert.equal(Array.from(long.items[0].excerpt).length,150);
  assert.equal(long.items[0].excerpt_truncated,true);
  assert.equal(long.items[0].evidence_coverage,'unavailable');
});

test('correction reviews are scoped, do not claim lexical matches as facts, and make zero writes', async () => {
  const counts = () => DB.prepare(`SELECT
    (SELECT count(*) FROM knowledge) AS k, (SELECT sum(version) FROM knowledge) AS v,
    (SELECT count(*) FROM events) AS e, (SELECT count(*) FROM relations) AS r,
    (SELECT count(*) FROM knowledge_revisions) AS h`).first();
  const before = await counts();
  const result = await getContextPacket(DB,{...review,review_query:'checklist'},enabled);
  assert.equal(result.review.state,'candidate_only');
  assert.equal(result.review.interpretation_changed,true);
  assert.deepEqual(result.review.candidates.map(x=>x.kind),[
    'possible_contradiction','check_stale_interpretation','review_existing_link','compare_search_match']);
  assert.equal(result.review.candidates[3].knowledge_id,'knowledge:lexical');
  assert.equal(result.review.candidates[3].basis,'keyword_match_not_relationship');
  assert.doesNotMatch(JSON.stringify(result), /HIDDEN|event:hidden|PRIVATE-OLD-TEXT/);
  const unproved = await getContextPacket(DB,{...review, target_id:'knowledge:neighbor',review_query:'checklist'},enabled);
  assert.equal(unproved.review.state,'trigger_not_evidenced');
  assert.deepEqual(unproved.review.candidates,[]);
  assert.equal(unproved.items.length,1);
  assert.deepEqual(await counts(),before);
});

test('owner REST and MCP expose the same explicit optional view; default MCP schema stays compatible', async () => {
  const ctx = {access:{getIdentity:async()=>({email:'owner@example.invalid'})},waitUntil:()=>{}};
  const envOn ={...env,CONTEXT_MEMORY_REVIEW_ENABLED:'true'};
  const invoke = (url, init, selected=envOn) => worker.fetch(new Request(url,init),selected,ctx);
  const url = 'https://test.invalid/api/v1/context/packet?target_type=knowledge&target_id=knowledge:current&memory_view=topic_brief';
  const expansionUrl = 'https://test.invalid/api/v1/context/expansion';
  assert.equal((await (await invoke(expansionUrl)).json()).expansion.memory_review_enabled,true);
  assert.equal((await (await invoke(expansionUrl,undefined,env)).json()).expansion.memory_review_enabled,undefined);
  const rest = await invoke(url);
  assert.equal(rest.status,200);
  assert.equal((await rest.json()).packet.items[0].knowledge_id,'knowledge:current');
  assert.equal((await invoke(url,undefined,env)).status,404);
  for (const [isEnabled, activeEnv] of [[false,env],[true,envOn]]) {
    const client = new Client({name:'dreaming-test',version:'1'},{versionNegotiation:{mode:'auto'}});
    await client.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{fetch:(u,i)=>invoke(u,i,activeEnv)}));
    try {
      const {tools} = await client.listTools();
      const tool = tools.find(x=>x.name==='get_context_packet');
      assert.equal(Object.hasOwn(tool.inputSchema.properties,'memory_view'),isEnabled);
      const result = await client.callTool({name:'get_context_packet',arguments:brief});
      if (isEnabled) assert.equal(result.structuredContent.packet.items[0].version,2);
      else assert.equal(result.isError,true);
    } finally { await client.close(); }
  }
});


test('bounded synthetic holdout compares baseline bytes, evidence and database work', async t => {
  function observed() {
    const stats = {queries:0, writes:0, rows:0};
    const collect = result => {
      stats.queries++;
      stats.writes += result.meta?.rows_written ?? 0;
      stats.rows += result.meta?.rows_read ?? 0;
      return result;
    };
    const bind = statement => ({
      bind: (...args) => bind(statement.bind(...args)),
      all: async () => collect(await statement.all()),
      first: async () => collect(await statement.all()).results[0] ?? null
    });
    return {stat:stats, db:{prepare: sql => bind(DB.prepare(sql))}};
  }
  const pick = {target_type:'knowledge',target_id:'knowledge:current',related:'one_hop'};
  const baselineRun = observed();
  const baseline = await getContextPacket(baselineRun.db,pick,enabled);
  const briefRun = observed();
  const compact = await getContextPacket(briefRun.db,{...pick,memory_view:'topic_brief'},enabled);
  const reviewRun = observed();
  const reviewed = await getContextPacket(reviewRun.db,{...review,review_query:'checklist'},enabled);
  assert.deepEqual(compact.items.map(row=>row.knowledge_id),baseline.knowledge.map(row=>row.knowledge_id));
  for (const id of ['event:explicit','event:contrary']) {
    assert.ok(compact.items[0].evidence.some(e=>e.event_id===id));
  }
  assert.equal(reviewed.review.focal_version,2);
  const bytes = packet => Buffer.byteLength(JSON.stringify(packet));
  assert.ok(bytes(compact)<bytes(baseline));
  assert.ok(bytes(reviewed)<=8192);
  assert.equal(briefRun.stat.queries,baselineRun.stat.queries);
  assert.equal(briefRun.stat.rows,baselineRun.stat.rows);
  assert.equal(reviewRun.stat.queries,4);
  assert.deepEqual([baselineRun,briefRun,reviewRun].map(r=>r.stat.writes),[0,0,0]);
  t.diagnostic(JSON.stringify({baseline:{...baselineRun.stat,bytes:bytes(baseline)},
    brief:{...briefRun.stat,bytes:bytes(compact)},review:{...reviewRun.stat,bytes:bytes(reviewed)}}));
});

test('verified revision follows dependent decisions and tasks without following proximity, reversal, private evidence, or cycles', async () => {
  const exec = (sql,...args) => DB.prepare(sql).bind(...args).run();
  const at = '2026-11-30T00:00:00Z';
  const later = '2026-12-02T00:00:00Z';
  for (const key of ['decision','procedure','unrelated','guess','reversed','post-change','private-evidence','fourth-step']) {
    await exec(`INSERT INTO knowledge(knowledge_id,kind,title,statement,status,confidence,sensitivity,version,
      content_hash,last_mutation_id,created_at,updated_at)
      VALUES (?1,'decision',?1,'Fixture statement','active','confirmed','normal',1,'h',?1,?2,?3)`,
      `knowledge:${key}`,at,key==='procedure'?later:at);
  }
  await exec(`INSERT INTO tasks(task_id,title,status,sensitivity,content_hash,last_mutation_id,created_at,updated_at)
    VALUES ('task:dependent','Recheck existing task','deferred','normal','h','fixture',?1,?1)`,at);
  const edge = (id,source,target,rel,options={}) => exec(`INSERT INTO relations(
    relation_id,source_type,source_id,relation_type,target_type,target_id,basis,confidence,status,
    evidence_event_id,sensitivity,content_hash,last_mutation_id,created_at,updated_at)
    VALUES (?1,?2,?3,?4,'knowledge',?5,?6,'confirmed',?7,?8,'normal','h',?1,?9,?9)`,
    `relation:${id}`,source.startsWith('task:')?'task':'knowledge',source,rel,target,
    options.basis??'explicit',options.status??'confirmed',options.evidence??'event:explicit',options.at??at);
  await edge('chain-1','knowledge:decision','knowledge:current','depends_on');
  await edge('chain-2','knowledge:procedure','knowledge:decision','derived_from');
  await edge('chain-3','task:dependent','knowledge:procedure','depends_on');
  await edge('too-deep','knowledge:fourth-step','knowledge:procedure','depends_on',{at:later});
  await edge('cycle','knowledge:current','knowledge:procedure','derived_from');
  await edge('similar','knowledge:unrelated','knowledge:current','related_to');
  await edge('inferred','knowledge:guess','knowledge:current','depends_on',{basis:'inferred',status:'candidate'});
  await edge('wrong-direction','knowledge:current','knowledge:reversed','depends_on');
  await edge('later','knowledge:post-change','knowledge:current','derived_from',{at:later});
  await edge('private','knowledge:private-evidence','knowledge:current','depends_on',{evidence:'event:hidden'});
  const response = await getContextPacket(DB,{...review,mode:'low_load'},enabled);
  assert.equal(response.review.impact.coverage,'bounded_not_exhaustive');
  assert.deepEqual(response.review.impact.items.map(x=>[x.target_id,x.depth,x.premise_id]),[
    ['knowledge:decision',1,'knowledge:current'],['knowledge:procedure',2,'knowledge:decision'],['task:dependent',3,'knowledge:procedure']
  ]);
  assert.deepEqual(response.review.impact.items.map(x=>x.changed_after_correction),[false,true,false]);
  assert.equal(response.review.impact.items[2].proposed_action,'recheck_task_decision');
  assert.doesNotMatch(JSON.stringify(response.review.impact),/unrelated|guess|reversed|post-change|event:hidden|private-evidence/i);
  const notCorrection = await getContextPacket(DB,{...review,review_trigger:'retrieval_miss'},enabled);
  assert.equal(notCorrection.review.impact,undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(response))<=8192);
});
