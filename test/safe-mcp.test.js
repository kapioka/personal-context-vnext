import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from 'wrangler';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import { getSafeReviewBatch, getSafeRelatedContext, commitDailyReviewAdditions, recordDailyReviewOutcomes, explicitMutation } from '../src/mcp/safe-review.js';
import { captureSchema, additionsSchema, outcomesSchema } from '../src/mcp/safe-schemas.js';
import { ingestEvent } from '../src/domain/events.js';
import { createKnowledge } from '../src/domain/knowledge.js';
import { EVIDENCE_BASES } from '../src/domain/constants.js';
import { readFileSync } from 'node:fs';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let worker,env;
const owner='access:owner@test.invalid';
before(async()=>{await harness.listen();worker=harness.getWorker();await worker.applyD1Migrations('DB');env=await worker.getEnv();});
after(async()=>harness.close());
beforeEach(async()=>{
  const tables=['daily_review_receipts','daily_review_receipt_requests','mcp_review_requests','mcp_explicit_requests','mcp_scope_assertions','daily_review_claims','daily_review_operations','daily_review_sources','daily_review_commits','review_runs','system_failures','knowledge_revisions','knowledge_sources','insight_sources','relations','insights','tasks','knowledge','events'];
  await env.DB.batch(tables.map(table=>env.DB.prepare(`DELETE FROM ${table}`)));
});
async function event(id='event:safe',basis='user_explicit',sensitivity='normal'){
  return ingestEvent(env.DB,{event_id:id,source_type:'safe-test',source_key:id,summary:'A concise real requirement',evidence_basis:basis,sensitivity});
}
async function prepared(additions=[], overrides={}){
  const batch=await getSafeReviewBatch(env.DB);
  const context=await getSafeRelatedContext(env.DB,{batch_id:batch.batch_id,batch_version:batch.batch_version},owner);
  return {request_id:'request:additions',run_id:'review:safe',batch_id:batch.batch_id,batch_version:batch.batch_version,context_snapshot_id:context.context_snapshot_id,additions,...overrides};
}
const knowledge=(overrides={})=>({type:'knowledge_create',operation_id:'operation:knowledge',knowledge_id:'knowledge:new',kind:'fact',title:'Fact',statement:'A bounded fact',source_event_ids:['event:safe'],...overrides});
const task=(overrides={})=>({type:'task_create',operation_id:'operation:task',task_id:'task:new',title:'Do one step',origin_event_id:'event:safe',...overrides});
const outcomes=(input,rows)=>({request_id:`request:outcomes:${input.run_id}`,run_id:input.run_id,batch_id:input.batch_id,batch_version:input.batch_version,outcomes:rows});
const processed={event_id:'event:safe',status:'processed',resolution:'applied'};

test('historical additions service retains its original UTF-8 budget for recovery',async()=>{
  await event();const input=await prepared(Array.from({length:10},(_,i)=>knowledge({operation_id:`operation:large:${i}`,knowledge_id:`knowledge:large:${i}`,statement:'あ'.repeat(2000)})));
  assert.ok(Buffer.byteLength(JSON.stringify(input))>60*1024);
  assert.equal((await commitDailyReviewAdditions(env.DB,input,owner)).applied_count,10);
  assert.equal((await commitDailyReviewAdditions(env.DB,input,owner)).duplicate,true);
  await recordDailyReviewOutcomes(env.DB,outcomes(input,[processed]),owner);
  assert.equal((await getSafeReviewBatch(env.DB)).pending_total,0);
});

test('knowledge and relation evidence failures reject before saving requests or records',async()=>{
  await event('event:safe','assistant_proposal');
  for(const [additions,code] of [
    [[knowledge({kind:'decision',status:'active'})],'insufficient_evidence'],
    [[knowledge(),{type:'relation_create',operation_id:'operation:relation',relation_id:'relation:new',source_type:'event',source_id:'event:safe',
      target_type:'knowledge',target_id:'knowledge:new',relation_type:'related_to',basis:'inferred',status:'confirmed',evidence_event_id:'event:safe'}],'inferred_relation_not_confirmed']
  ]) {
    await rejects(commitDailyReviewAdditions(env.DB,await prepared(additions),owner),code);
    for(const table of ['mcp_review_requests','daily_review_claims','knowledge','relations'])
      assert.equal((await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first()).n,0);
  }
  await env.DB.prepare("UPDATE events SET evidence_basis='tool_verified' WHERE event_id='event:safe'").run();
  await rejects(commitDailyReviewAdditions(env.DB,await prepared([knowledge({kind:'policy',status:'active'})]),owner),'insufficient_user_evidence');
});

test('active user Knowledge cannot receive AI supporting evidence before request persistence',async()=>{
  await event();const initial=await prepared([knowledge({kind:'policy',status:'active'})]);
  await commitDailyReviewAdditions(env.DB,initial,owner);await recordDailyReviewOutcomes(env.DB,outcomes(initial,[processed]),owner);
  await event('event:proposal','assistant_inference');
  const input=await prepared([{type:'knowledge_add_source',operation_id:'operation:source',target_id:'knowledge:new',event_id:'event:proposal',relation:'supports'}],
    {request_id:'request:proposal',run_id:'review:proposal'});
  await rejects(commitDailyReviewAdditions(env.DB,input,owner),'insufficient_user_evidence');
  assert.equal(await env.DB.prepare('SELECT request_id FROM mcp_review_requests WHERE request_id=?').bind(input.request_id).first(),null);
  assert.equal(await env.DB.prepare('SELECT event_id FROM knowledge_sources WHERE event_id=?').bind('event:proposal').first(),null);
});

// Keep expected policy explicit here rather than deriving it from the gate.
for (const [basis,sensitivity,reason_code] of [
  ...EVIDENCE_BASES.map(basis=>[basis,'normal', ['user_explicit','user_confirmed','user_authored'].includes(basis)?null:'task_evidence_required']),
  ['user_confirmed','sensitive',null],
  ['assistant_proposal','sensitive','task_evidence_required'],
  ['user_explicit','restricted','restricted_review'],
  ['assistant_proposal','restricted','restricted_review']
]) test(`Task eligibility matches save-time gate: ${basis}/${sensitivity}`,async()=>{
  await event('event:safe',basis,sensitivity);
  const batch=await getSafeReviewBatch(env.DB);
  const context=await getSafeRelatedContext(env.DB,{batch_id:batch.batch_id,batch_version:batch.batch_version},owner);
  const expected={allowed:reason_code===null,reason_code};
  assert.deepEqual(batch.events[0].task_creation,expected);
  assert.deepEqual(context.source_events[0].task_creation,expected);
  // Projection reads must not create protocol or domain state.
  for(const table of ['mcp_review_requests','daily_review_receipts','review_runs','tasks'])
    assert.equal((await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first()).n,0);
  const input={request_id:'request:eligibility',run_id:'review:eligibility',batch_id:batch.batch_id,
    batch_version:batch.batch_version,context_snapshot_id:context.context_snapshot_id,
    additions:[task({sensitivity:sensitivity==='sensitive'?'sensitive':'normal'})]};
  if(expected.allowed){
    assert.equal((await commitDailyReviewAdditions(env.DB,input,owner)).status,'additions_ready');
    assert.equal((await env.DB.prepare('SELECT status FROM tasks').first()).status,'open');
  }else{
    await rejects(commitDailyReviewAdditions(env.DB,input,owner),reason_code);
    for(const table of ['mcp_review_requests','daily_review_receipts','review_runs','tasks'])
      assert.equal((await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first()).n,0);
  }
});

test('mixed SDK packet atomically creates explicit Task and defers AI proposal',async()=>{
  await event('event:requested','user_explicit');await event('event:proposal','assistant_proposal');const c=await client(true);
  try{
    const p=(await c.callTool({name:'get_daily_review_packet',arguments:{limit:5}})).structuredContent.packet;
    const sources=new Map(p.context.source_events.map(e=>[e.event_id,e]));
    for(const e of p.events)assert.deepEqual(e.task_creation,sources.get(e.event_id).task_creation);
    const input={request_id:p.review_identity.commit_request_id,run_id:p.review_identity.run_id,batch_id:p.batch_id,batch_version:p.batch_version,context_snapshot_id:p.context_snapshot_id,
      additions:p.events.filter(e=>e.task_creation.allowed).map(e=>task({origin_event_id:e.event_id})),
      outcomes:p.events.map(e=>({event_id:e.event_id,status:e.task_creation.allowed?'processed':'needs_review',resolution:e.task_creation.allowed?'applied':'deferred'}))};
    const saved=await c.callTool({name:'commit_daily_review',arguments:input});
    assert.equal(saved.isError,undefined);assert.deepEqual(saved.structuredContent.event_outcomes,{total:2,processed:1,needs_review:1,archived:0,applied_events:1});
    assert.equal((await c.callTool({name:'commit_daily_review',arguments:input})).structuredContent.applied_count,0);
    const next=await getSafeReviewBatch(env.DB);assert.equal(next.pending_total,0);assert.equal(next.judgment_waiting_total,1);
    assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM tasks').first()).n,1);
    assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM events WHERE status='pending'").first()).n,2);
  }finally{await c.close();}
});

test('Task-ineligible evidence completes saved storage and valid enrichment without reapproval or candidate promotion',async()=>{
  for(const [id,basis] of [['saved','tool_verified'],['new','tool_verified'],['tentative','assistant_inference']])await event('event:'+id,basis);
  for(const [id,status] of [['saved','active'],['tentative','candidate']])await createKnowledge(env.DB,{knowledge_id:'knowledge:'+id,kind:'fact',title:id,statement:'Retained '+id,status,confidence:status==='active'?'confirmed':'tentative',source_event_ids:['event:'+id]});
  const c=await client(true);
  try{
    const p=(await c.callTool({name:'get_daily_review_packet',arguments:{limit:5}})).structuredContent.packet;
    assert.ok(p.events.every(e=>e.task_creation.allowed===false));
    const saved=await c.callTool({name:'commit_daily_review',arguments:{request_id:p.review_identity.commit_request_id,run_id:p.review_identity.run_id,
      batch_id:p.batch_id,batch_version:p.batch_version,context_snapshot_id:p.context_snapshot_id,
      additions:[knowledge({source_event_ids:['event:new'],statement:'Verified operational result',status:'active'})],
      outcomes:p.events.map(e=>({event_id:e.event_id,status:'processed',resolution:e.event_id==='event:new'?'applied':'no_entity_required'}))}});
    assert.equal(saved.isError,undefined);assert.deepEqual(saved.structuredContent.event_outcomes,{total:3,processed:3,needs_review:0,archived:0,applied_events:1});
    assert.equal((await env.DB.prepare("SELECT status FROM knowledge WHERE knowledge_id='knowledge:tentative'").first()).status,'candidate');
    assert.equal((await env.DB.prepare('SELECT count(*) n FROM tasks').first()).n,0);
    const next=await getSafeReviewBatch(env.DB);assert.equal(next.pending_total,0);assert.equal(next.judgment_waiting_total,0);
  }finally{await c.close();}
});

test('all ineligible Task proposals can be deferred without additions or Task mutation',async()=>{
  await event('event:safe','assistant_inference');
  const input=await prepared([]);
  assert.equal((await commitDailyReviewAdditions(env.DB,input,owner)).applied_count,0);
  const saved=await recordDailyReviewOutcomes(env.DB,outcomes(input,[{event_id:'event:safe',status:'needs_review',resolution:'deferred'}]),owner);
  assert.equal(saved.status,'success');assert.equal(saved.event_outcomes.needs_review,1);
  assert.equal((await getSafeReviewBatch(env.DB)).pending_total,0);
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM tasks').first()).n,0);
});

test('ineligible Task rejects entire additions preflight and client cannot supply eligibility',async()=>{
  await event('event:safe','assistant_proposal');
  const input=await prepared([knowledge(),task()]);
  await rejects(commitDailyReviewAdditions(env.DB,input,owner),'task_evidence_required');
  for(const table of ['knowledge','tasks','mcp_review_requests','review_runs','daily_review_receipts'])
    assert.equal((await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first()).n,0);
  await rejects(commitDailyReviewAdditions(env.DB,{...input,additions:[task({task_creation:{allowed:true,reason_code:null}})]},owner),'validation_error');
});

test('Task evidence changed after preflight is rechecked inside the atomic mutation',async()=>{
  await event();const input=await prepared([task()]);let guardedTask=false,injected=false;
  const racing={prepare(sql){if(/^\s*INSERT INTO tasks/.test(sql))guardedTask=true;return env.DB.prepare(sql);},async batch(items){
    if(guardedTask&&!injected){
      injected=true;
      await env.DB.prepare("UPDATE events SET evidence_basis='assistant_proposal' WHERE event_id='event:safe'").run();
    }
    return env.DB.batch(items);
  }};
  await rejects(commitDailyReviewAdditions(racing,input,owner),'scope_revision_conflict');
  assert.equal(injected,true);
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM tasks').first()).n,0);
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM daily_review_receipts').first()).n,0);
});

test('registered prompt defers Tasks before atomic save and stops after rejection',()=>{
  const prompt=readFileSync(new URL('../docs/ai-client-prompts.md',import.meta.url),'utf8');
  assert.match(prompt,/task_creation.allowed\/reason_code/);assert.match(prompt,/allowed:false、field欠落、不一致、依頼か不明/);
  assert.match(prompt,/本人の判断が必要な未解決事項がある対象Eventはneeds_review\/deferred/);assert.match(prompt,/同じbatchの他の正常な追加は続けます/);
  assert.match(prompt,/Task作成不可だけを理由にneeds_review\/deferredへ戻しません/);
  assert.match(prompt,/保存済みで追加不要ならprocessed\/no_entity_required/);
  assert.match(prompt,/Task以外の正当な追加があればprocessed\/applied/);
  assert.match(prompt,/ホストの安全判定による拒否は自動再送せず停止/);assert.match(prompt,/機械検証は保存処理内部で行います/);
  assert.match(prompt,/get_daily_review_packet/);assert.match(prompt,/commit_daily_review/);assert.match(prompt,/get_daily_review_result/);
  assert.doesNotMatch(prompt,/commit_daily_review_additions|record_daily_review_outcomes|validate_daily_review_additions/);
});

test('server IDs reject scheduled hash mismatches before any writes and return separate receipt counts', async () => {
  await event();
  const batch = await getSafeReviewBatch(env.DB);
  const input = await prepared([], { run_id: batch.review_identity.run_id, request_id: batch.review_identity.additions_request_id });
  await rejects(commitDailyReviewAdditions(env.DB, { ...input, run_id: input.run_id.slice(0, -16) + '0000000000000000' }, owner), 'run_identity_mismatch');
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM mcp_review_requests').first()).n, 0);
  await commitDailyReviewAdditions(env.DB, input, owner);
  const receipt = { ...outcomes(input, [{ event_id: 'event:safe', status: 'needs_review', resolution: 'deferred' }]), request_id: batch.review_identity.outcomes_request_id };
  const saved = await recordDailyReviewOutcomes(env.DB, receipt, owner);
  assert.deepEqual(saved.event_outcomes, { total: 1, processed: 0, needs_review: 1, archived: 0, applied_events: 0 });
  const next = await getSafeReviewBatch(env.DB);
  assert.equal(next.pending_total, 0); assert.equal(next.needs_review_total, 1);
  assert.equal((await recordDailyReviewOutcomes(env.DB, receipt, owner)).duplicate, true);
});
const rejects=(promise,code)=>assert.rejects(promise,error=>error.code===code);
async function client(delegated=false,overrides={}){
  const c=new Client({name:'safe-test',version:'1'},{versionNegotiation:{mode:'auto'}});
  const vars=delegated?{ACCESS_POLICY_AUD:'owner-audience',ACCESS_MCP_POLICY_AUD:'mcp-audience'}:{};
  await c.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{fetch:(input,init)=>workerModule.fetch(new Request(input,init),{...env,...vars,...overrides},{access:{aud:delegated?'mcp-audience':undefined,getIdentity:async()=>({email:'owner@test.invalid'})}})}));
  return c;
}

test('SDK discovery exposes typed safe writes, correct metadata and no generic commit; delegated cannot edit existing state',async()=>{
  for(const delegated of [false,true]){
    const c=await client(delegated);
    try{
      const tools=(await c.listTools()).tools,by=Object.fromEntries(tools.map(t=>[t.name,t]));
      assert.equal('commit_review_bundle' in by,false);
      for(const name of ['get_daily_review_packet','get_daily_review_result','get_knowledge_connection_review','get_system_health']) assert.equal(by[name].annotations.readOnlyHint,true);
      assert.equal('validate_daily_review_additions' in by,false);
      for(const name of ['commit_daily_review','capture_context_event','commit_knowledge_connection_review']){
        assert.deepEqual(by[name].annotations,{readOnlyHint:false,destructiveHint:name==='capture_context_event'&&!delegated,openWorldHint:false,idempotentHint:true});
        assert.equal(by[name].inputSchema.additionalProperties,false);
      }
      assert.equal(JSON.stringify(by.commit_daily_review.inputSchema).includes('"input"'),false);
      assert.equal(by.commit_daily_review.inputSchema.properties.additions.maxItems,20);
      assert.match(by.commit_daily_review.description,/Task ineligibility alone does not defer an Event/);
      assert.match(by.commit_daily_review.description,/saved Knowledge needs no further action, use processed\/no_entity_required/);
      assert.match(by.commit_daily_review.description,/Preserve candidate uncertainty/);
      assert.match(by.commit_daily_review.description,/owner choice/);
      for(const name of ['commit_daily_review','capture_context_event','save_resume_capsule'])assert.equal(Boolean(by[name].outputSchema),true);
      assert.equal(Boolean(by.revise_knowledge_record),!delegated);
      if(!delegated)assert.equal(by.revise_knowledge_record.annotations.destructiveHint,true);
    }finally{await c.close();}
  }
});

test('strict schemas reject arbitrary JSON, mutation branches, external targets, unknown keys and excessive payload',async()=>{
  const capture={capture_id:'capture:safe',summary:'Concise',evidence_basis:'user_explicit'};
  for(const details of [{messages:['raw']},{token:'secret'},{facts:[{key:'fact:key',value:{nested:'object'}}]}]) assert.equal(captureSchema.safeParse({...capture,details}).success,false);
  await event();const input=await prepared([knowledge()]);
  for(const extra of [{workspace_id:'another'},{recipient:'public'},{public_url:'https://test.invalid'}])await rejects(commitDailyReviewAdditions(env.DB,{...input,...extra},owner),'validation_error');
  for(const type of ['knowledge_update','task_transition','delete','rename','merge','split']) await rejects(commitDailyReviewAdditions(env.DB,{...input,additions:[{...knowledge(),type}]},owner),'validation_error');
  for(const item of [knowledge({status:'superseded'}),knowledge({title:'a'.repeat(501)}),{...knowledge(),input:{anything:true}},task({status:'done'})])assert.equal(additionsSchema.safeParse({...input,additions:[item]}).success,false);
  await rejects(commitDailyReviewAdditions(env.DB,{...input,additions:Array(21).fill(knowledge())},owner),'validation_error');
  await rejects(commitDailyReviewAdditions(env.DB,{...input,unused:'a'.repeat(65536)},owner),'payload_too_large');
  assert.equal(outcomesSchema.safeParse({request_id:'request:x'}).success,false);
});

test('batch/context scopes reject fabricated batch, stale source, cross-batch evidence and unreviewed targets',async()=>{
  await event();await event('event:later');
  const b=await getSafeReviewBatch(env.DB,{limit:1});
  const ctx=await getSafeRelatedContext(env.DB,{batch_id:b.batch_id,batch_version:b.batch_version},owner);
  const input={request_id:'request:a',run_id:'review:a',batch_id:b.batch_id,batch_version:b.batch_version,context_snapshot_id:ctx.context_snapshot_id,additions:[knowledge()]};
  await rejects(commitDailyReviewAdditions(env.DB,{...input,additions:[knowledge({source_event_ids:['event:later']})]},owner),'cross_batch_event');
  await rejects(commitDailyReviewAdditions(env.DB,{...input,additions:[{type:'knowledge_add_source',operation_id:'operation:s',target_id:'knowledge:unknown',event_id:'event:safe'}]},owner),'context_target_forbidden');
  await rejects(commitDailyReviewAdditions(env.DB,input,'access:other-principal'),'context_snapshot_conflict');
  await rejects(commitDailyReviewAdditions(env.DB,{...input,batch_id:'review-batch:fake'},owner),'review_batch_conflict');
  await env.DB.prepare("UPDATE events SET content_hash='changed' WHERE event_id='event:safe'").run();
  await rejects(commitDailyReviewAdditions(env.DB,input,owner),'review_batch_conflict');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM knowledge').first()).count,0);
});

test('historical two-stage receipts remain readable and exact recovery stays idempotent',async()=>{
  await event();const input=await prepared([knowledge(),task()]);
  await rejects(recordDailyReviewOutcomes(env.DB,outcomes(input,[processed]),owner),'review_additions_missing');
  assert.equal((await commitDailyReviewAdditions(env.DB,input,owner)).status,'additions_ready');
  assert.equal((await commitDailyReviewAdditions(env.DB,input,owner)).applied_count,0);
  const receipt=outcomes(input,[processed]);assert.equal((await recordDailyReviewOutcomes(env.DB,receipt,owner)).status,'success');
  assert.equal((await getSafeReviewBatch(env.DB)).pending_total,0);
  assert.equal((await env.DB.prepare("SELECT status FROM events WHERE event_id='event:safe'").first()).status,'pending');
  const dashboard=await worker.fetch('/api/v1/dashboard/overview');assert.equal((await dashboard.json()).overview.counts.pending_events,0);
  assert.equal((await recordDailyReviewOutcomes(env.DB,receipt,owner)).duplicate,true);
  await rejects(recordDailyReviewOutcomes(env.DB,{...receipt,outcomes:[{...processed,status:'archived'}]},owner),'idempotency_conflict');
});

test('partial additions retain claims, reject premature processed and recover only with identical identities',async()=>{
  await event();const input=await prepared([knowledge(),task()]);
  const failed={prepare(sql){if(/^\s*INSERT INTO tasks/.test(sql))throw new Error('injected task failure');return env.DB.prepare(sql);},batch:items=>env.DB.batch(items)};
  await assert.rejects(commitDailyReviewAdditions(failed,input,owner),/injected task failure/);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM knowledge').first()).count,1);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM daily_review_claims').first()).count,1);
  await rejects(recordDailyReviewOutcomes(env.DB,outcomes(input,[processed]),owner),'required_additions_incomplete');
  await rejects(commitDailyReviewAdditions(env.DB,{...input,additions:[task()]},owner),'idempotency_conflict');
  await rejects(commitDailyReviewAdditions(env.DB,{...input,request_id:'request:other',run_id:'review:other'},owner),'context_snapshot_conflict');
  const resumed=await commitDailyReviewAdditions(env.DB,input,owner);assert.equal(resumed.status,'additions_ready');
  await recordDailyReviewOutcomes(env.DB,outcomes(input,[processed]),owner);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM knowledge').first()).count,1);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM tasks').first()).count,1);
});

test('source race is checked in the mutation transaction, with no false applied receipt',async()=>{
  await event();const input=await prepared([knowledge()]);let injected=false;
  const racing={prepare:sql=>env.DB.prepare(sql),async batch(items){
    if(!injected && items.length>1){
      // Inject immediately before the guarded domain batch, not before run initialization.
      if(items.length===4){injected=true;await env.DB.prepare("UPDATE events SET content_hash='race' WHERE event_id='event:safe'").run();}
    }
    return env.DB.batch(items);
  }};
  await rejects(commitDailyReviewAdditions(racing,input,owner),'scope_revision_conflict');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM knowledge').first()).count,0);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM daily_review_receipts').first()).count,0);
});

test('multiple batches advance using receipts; needs_review requires no long-term mutation',async()=>{
  for(let i=0;i<7;i++)await event(`event:backlog:${i}`);
  const all=new Set();
  for(let i=0;i<2;i++){
    const input=await prepared([],{request_id:`request:backlog:${i}`,run_id:`review:backlog:${i}`});
    const batch=await getSafeReviewBatch(env.DB);
    batch.event_ids.forEach(id=>{assert.equal(all.has(id),false);all.add(id);});
    await commitDailyReviewAdditions(env.DB,input,owner);
    const result=await recordDailyReviewOutcomes(env.DB,outcomes(input,batch.event_ids.map(event_id=>({event_id,status:'needs_review',resolution:'deferred'}))),owner);
    assert.equal(result.status,'success');
  }
  assert.equal(all.size,7);assert.equal((await getSafeReviewBatch(env.DB)).pending_total,0);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM knowledge').first()).count,0);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS count FROM events WHERE status='pending'").first()).count,7);
});

test('expired safe claims are retained and cannot be replaced by a different logical review',async()=>{
  await event();const input=await prepared([]);await commitDailyReviewAdditions(env.DB,input,owner);
  await env.DB.prepare("UPDATE daily_review_claims SET claimed_at='2020-01-01T00:00:00Z'").run();
  const another=await prepared([],{request_id:'request:other',run_id:'review:other'});
  await rejects(commitDailyReviewAdditions(env.DB,another,owner),'review_source_claim_conflict');
  assert.equal((await env.DB.prepare('SELECT run_id FROM daily_review_claims').first()).run_id,input.run_id);
  await recordDailyReviewOutcomes(env.DB,outcomes(input,[{event_id:'event:safe',status:'needs_review',resolution:'deferred'}]),owner);
});

test('uncertain or restricted sources do not become confirmed user decisions; needs_review/noop remain available',async()=>{
  await event('event:safe','assistant_proposal');
  const bad=await prepared([knowledge({kind:'decision',status:'active'})]);
  await rejects(commitDailyReviewAdditions(env.DB,bad,owner),'insufficient_evidence');
  const receipt=outcomes(bad,[{event_id:'event:safe',status:'needs_review',resolution:'deferred'}]);
  // Domain evidence now fails before a request/claim is persisted. A receipt
  // cannot pretend an additions stage succeeded or recover it automatically.
  await rejects(recordDailyReviewOutcomes(env.DB,receipt,owner),'review_additions_missing');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM mcp_review_requests').first()).count,0);
  await commitDailyReviewAdditions(env.DB,{...bad,additions:[]},owner);
  assert.equal((await recordDailyReviewOutcomes(env.DB,receipt,owner)).status,'success');
  assert.equal((await getSafeReviewBatch(env.DB)).pending_total,0);
  const empty=await prepared([], {request_id:'request:empty',run_id:'review:empty'});
  assert.equal((await commitDailyReviewAdditions(env.DB,empty,owner)).status,'noop');
  assert.equal((await recordDailyReviewOutcomes(env.DB,outcomes(empty,[]),owner)).status,'noop');
  await event('event:restricted','user_explicit','restricted');
  await rejects(commitDailyReviewAdditions(env.DB,await prepared([knowledge({source_event_ids:['event:restricted']})],{request_id:'request:private',run_id:'review:private'}),owner),'restricted_review');
});

test('owner mutations enforce revision/state/evidence and exact replay; delegated mutation is forbidden',async()=>{
  await event();const input=await prepared([knowledge(),task()]);await commitDailyReviewAdditions(env.DB,input,owner);
  const change={request_id:'request:edit',target_id:'knowledge:new',expected_revision:1,evidence_event_id:'event:safe',reason:'User requests correction',patch:{statement:'Corrected fact'}};
  assert.equal((await explicitMutation(env.DB,change,owner,'knowledge')).revision,2);
  assert.equal((await explicitMutation(env.DB,change,owner,'knowledge')).duplicate,true);
  await rejects(explicitMutation(env.DB,{...change,patch:{statement:'Other'}},owner,'knowledge'),'idempotency_conflict');
  await rejects(explicitMutation(env.DB,{...change,request_id:'request:stale'},owner,'knowledge'),'revision_conflict');
  const move={request_id:'request:move',task_id:'task:new',expected_revision:1,expected_status:'open',new_status:'in_progress',evidence_event_id:'event:safe',reason:'Start now'};
  assert.equal((await explicitMutation(env.DB,move,owner,'task')).revision,2);
  assert.equal((await explicitMutation(env.DB,move,owner,'task')).duplicate,true);
  await rejects(explicitMutation(env.DB,{...move,request_id:'request:move-old',expected_status:'in_progress',new_status:'done'},owner,'task'),'revision_conflict');
  await rejects(explicitMutation(env.DB,move,'access-mcp:owner@test.invalid','task'),'owner_mutation_required');
});
