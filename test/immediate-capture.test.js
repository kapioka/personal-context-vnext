import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from 'wrangler';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import { captureContextEvent } from '../src/capture/service.js';
import { addKnowledgeSource, getKnowledge, listKnowledgeRevisions, updateKnowledge } from '../src/domain/knowledge.js';
import { ingestEvent } from '../src/domain/events.js';
import { getContextPacket } from '../src/context/service.js';
import { getDailyReviewPacket, commitDailyReview } from '../src/daily-review/atomic-review.js';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let env;
const actor='access:owner@test.invalid';
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();});
after(()=>harness.close());
beforeEach(async()=>{
  const tables=['daily_review_receipts','daily_review_receipt_requests','mcp_review_requests','mcp_explicit_requests','mcp_scope_assertions',
    'daily_review_claims','daily_review_operations','daily_review_sources','daily_review_commits','review_runs','system_failures',
    'knowledge_revisions','knowledge_sources','insight_sources','relations','insights','tasks','knowledge','events'];
  await env.DB.batch(tables.map(t=>env.DB.prepare(`DELETE FROM ${t}`)));
});
const input=(id='one',extra={})=>({capture_id:`capture:immediate:${id}`,summary:'今後は簡潔な回答を希望する',
  evidence_basis:'user_explicit',signal_types:['preference'],...extra});
const capture=(id,extra,db=env.DB)=>captureContextEvent(db,input(id,extra),actor);
const count=async table=>(await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first()).n;
async function recoveryClient(intercept) {
  const c=new Client({name:'manual-recovery-fixture',version:'1'},{versionNegotiation:{mode:'auto'}});
  const dispatch=(url,init)=>workerModule.fetch(new Request(url,init),{...env,ACCESS_POLICY_AUD:'owner-audience',ACCESS_MCP_POLICY_AUD:'mcp-audience'},
    {access:{aud:'mcp-audience',getIdentity:async()=>({email:'owner@test.invalid'})}});
  await c.connect(new StreamableHTTPClientTransport(new URL('https://fixture.invalid/mcp'),{
    fetch:intercept?(url,init)=>intercept(url,init,dispatch):dispatch}));
  return c;
}
const recoveryInput=(id,sensitivity='normal')=>({capture_id:'capture:recovery:'+id,summary:'Owner-prepared historical inventory '+id,
  evidence_basis:'external_source',sensitivity,source_ref:'owner-prepared:inventory:'+id,
  details:{unresolved:['Original utterance and current intent remain unverified']},knowledge:{kind:'fact',status:'candidate'}});
const reviewInput=(p,additions=[],applied=[])=>({request_id:p.review_identity.commit_request_id,run_id:p.review_identity.run_id,
  batch_id:p.batch_id,batch_version:p.batch_version,context_snapshot_id:p.context_snapshot_id,additions,
  outcomes:p.events.map(e=>({event_id:e.event_id,status:'processed',resolution:applied.includes(e.event_id)?'applied':'no_entity_required'}))});
const toolName=init=>typeof init?.body==='string'?JSON.parse(init.body)?.params?.name:undefined;

test('manual SDK recovery combines existing pending enrichment and reviewed external captures without duplication or adoption',async()=>{
  const {ingestEvent}=await import('../src/domain/events.js');
  await ingestEvent(env.DB,{event_id:'event:existing-pending',source_type:'test',source_key:'existing-pending',summary:'Existing pending source',evidence_basis:'user_explicit'});
  const c=await recoveryClient();
  try{
    const saved=[];
    for(const [id,sensitivity] of [['one','normal'],['two','sensitive']]){
      const request=recoveryInput(id,sensitivity),result=await c.callTool({name:'capture_context_event',arguments:request});
      assert.equal(result.isError,undefined);const receipt=result.structuredContent;saved.push(receipt);
      assert.equal(receipt.knowledge.status,'candidate');assert.equal(receipt.event.sensitivity,sensitivity);
      const read=await c.callTool({name:'get_context_packet',arguments:{target_type:'knowledge',target_id:receipt.knowledge.knowledge_id,sensitivity}});
      const k=read.structuredContent.packet.knowledge[0];assert.equal(k.statement,request.summary);assert.equal(k.status,'candidate');
      assert.equal(k.sources[0].event_id,receipt.event.event_id);assert.equal(k.sources[0].evidence_basis,'external_source');
    }
    const duplicate=await c.callTool({name:'capture_context_event',arguments:recoveryInput('one')});
    assert.equal(duplicate.structuredContent.duplicate,true);assert.equal(await count('events'),3);assert.equal(await count('knowledge'),2);
    const p=(await c.callTool({name:'get_daily_review_packet',arguments:{limit:5}})).structuredContent.packet;
    assert.equal(p.pending_total,3);assert.ok(saved.every(s=>p.events.some(e=>e.event_id===s.event.event_id&&e.saved_knowledge.some(k=>k.knowledge_id===s.knowledge.knowledge_id))));
    const additions=[{type:'knowledge_create',operation_id:'op:recover-existing',knowledge_id:'knowledge:recover-existing',kind:'fact',title:'Existing source',
      statement:'Existing pending source',status:'candidate',confidence:'tentative',source_event_ids:['event:existing-pending']}];
    const input=reviewInput(p,additions,['event:existing-pending']);
    const committed=await c.callTool({name:'commit_daily_review',arguments:input});assert.equal(committed.isError,undefined);
    const result=await c.callTool({name:'get_daily_review_result',arguments:{request_ids:[input.request_id]}});
    assert.deepEqual(result.structuredContent.summary,{batch_count:1,noop_count:0,applied_count:1,event_outcomes:{total:3,processed:3,needs_review:0,archived:0,applied_events:1}});
    assert.equal((await c.callTool({name:'get_daily_review_packet',arguments:{}})).structuredContent.packet.pending_total,0);
    assert.equal(await count('knowledge'),3);assert.equal(await count('tasks'),0);
    assert.equal((await env.DB.prepare("SELECT count(*) n FROM knowledge WHERE status!='candidate'").first()).n,0);
    assert.equal(await count('events'),3); // Source Events survive Daily processing.
  }finally{await c.close();}
});

test('partial recovery failure retains prior captures and leaves the failed source absent and pending results distinguishable',async()=>{
  const c=await recoveryClient();
  try{
    const first=(await c.callTool({name:'capture_context_event',arguments:recoveryInput('before-failure')})).structuredContent;
    await env.DB.prepare("CREATE TRIGGER reject_recovery BEFORE INSERT ON knowledge WHEN NEW.statement='Owner-prepared historical inventory fail' BEGIN SELECT RAISE(ABORT,'injected recovery storage failure'); END").run();
    try{
      const failed=await c.callTool({name:'capture_context_event',arguments:recoveryInput('fail')});assert.equal(failed.isError,true);
      assert.equal(await count('events'),1);assert.equal(await count('knowledge'),1);assert.equal(await count('knowledge_sources'),1);
      assert.equal(await env.DB.prepare("SELECT event_id FROM events WHERE source_key='capture:recovery:fail'").first(),null);
      const read=await c.callTool({name:'get_context_packet',arguments:{target_type:'knowledge',target_id:first.knowledge.knowledge_id}});
      assert.equal(read.structuredContent.packet.knowledge[0].status,'candidate');
      const p=(await c.callTool({name:'get_daily_review_packet',arguments:{}})).structuredContent.packet;
      assert.equal(p.pending_total,1);assert.equal(p.events[0].event_id,first.event.event_id);
      assert.equal(await count('daily_review_receipts'),0); // No Daily write after a rejected capture.
    }finally{await env.DB.prepare('DROP TRIGGER reject_recovery').run();}
  }finally{await c.close();}
});

test('lost Daily response after recovery is read by its original request, without SDK resending the write',async()=>{
  let lose=false,commits=0;
  const c=await recoveryClient(async(url,init,dispatch)=>{
    if(toolName(init)==='commit_daily_review'){
      commits++;const response=await dispatch(url,init);
      if(lose){lose=false;await response.text();throw new TypeError('simulated response loss after commit');}
      return response;
    }
    return dispatch(url,init);
  });
  try{
    await c.callTool({name:'capture_context_event',arguments:recoveryInput('lost-response')});
    const p=(await c.callTool({name:'get_daily_review_packet',arguments:{}})).structuredContent.packet,input=reviewInput(p);
    lose=true;await assert.rejects(c.callTool({name:'commit_daily_review',arguments:input}));
    const result=await c.callTool({name:'get_daily_review_result',arguments:{request_id:input.request_id,run_id:input.run_id}});
    assert.equal(result.structuredContent.found,true);assert.equal(result.structuredContent.result.event_outcomes.processed,1);
    assert.equal(commits,1);assert.equal(await count('daily_review_receipts'),1);assert.equal(await count('knowledge'),1);
    assert.equal((await c.callTool({name:'get_daily_review_packet',arguments:{}})).structuredContent.packet.pending_total,0);
  }finally{await c.close();}
});

test('lost Capture response can be positively identified in pending by original source key and full input, without resend',async()=>{
  let captures=0;
  const c=await recoveryClient(async(url,init,dispatch)=>{
    if(toolName(init)==='capture_context_event'){
      captures++;const response=await dispatch(url,init);await response.text();throw new TypeError('simulated Capture response loss');
    }
    return dispatch(url,init);
  });
  try{
    const original=recoveryInput('lost-capture','sensitive');
    await assert.rejects(c.callTool({name:'capture_context_event',arguments:original}));
    const p=(await c.callTool({name:'get_daily_review_packet',arguments:{limit:5}})).structuredContent.packet;
    const e=p.events.find(e=>e.source_type==='chatgpt_conversation'&&e.source_key===original.capture_id);
    assert.ok(e);assert.equal(e.summary,original.summary);assert.equal(e.evidence_basis,original.evidence_basis);assert.equal(e.sensitivity,original.sensitivity);
    assert.equal(e.payload.source_ref,original.source_ref);assert.deepEqual(e.payload.details,original.details);assert.deepEqual(e.payload.knowledge,original.knowledge);
    const k=(await c.callTool({name:'get_context_packet',arguments:{target_type:'knowledge',target_id:e.saved_knowledge[0].knowledge_id,sensitivity:original.sensitivity}})).structuredContent.packet.knowledge[0];
    assert.equal(k.statement,original.summary);assert.equal(k.status,'candidate');assert.equal(k.sources[0].event_id,e.event_id);
    assert.equal(captures,1);assert.equal(await count('events'),1);assert.equal(await count('knowledge'),1);assert.equal(await count('daily_review_receipts'),0);
  }finally{await c.close();}
});

test('simulated pre-delivery refusal creates no recovery records and SDK does not switch identity or resend',async()=>{
  let attempts=0;
  const c=await recoveryClient(async(url,init,dispatch)=>{
    if(toolName(init)==='capture_context_event'){attempts++;throw new TypeError('simulated pre-delivery refusal');}
    return dispatch(url,init);
  });
  try{
    await assert.rejects(c.callTool({name:'capture_context_event',arguments:recoveryInput('not-delivered')}));
    assert.equal(attempts,1);
    assert.equal(await count('events'),0);assert.equal(await count('knowledge'),0);assert.equal(await count('daily_review_receipts'),0);
  }finally{await c.close();}
});

test('one capture saves immediately readable Knowledge and provenance without Daily',async()=>{
  const result=await capture('now');
  assert.equal(result.knowledge.status,'active');assert.equal(result.event.status,'pending');
  const knowledge=await getKnowledge(env.DB,result.knowledge.knowledge_id);
  assert.equal(knowledge.statement,input().summary);assert.equal(knowledge.kind,'preference');
  assert.equal(knowledge.sources[0].evidence_basis,'user_explicit');
  const packet=await getContextPacket(env.DB,{target_type:'knowledge',query:'簡潔'});
  assert.equal(packet.knowledge[0].knowledge_id,knowledge.knowledge_id);
  assert.equal(packet.knowledge[0].sources[0].event_id,result.event.event_id);
  assert.equal(await count('review_runs'),0);
});

test('AI suggestions, external preferences and unresolved statements remain saved candidates',async()=>{
  for(const [i,extra] of [{evidence_basis:'assistant_inference'},{evidence_basis:'assistant_proposal'},
    {evidence_basis:'external_source'},{details:{unresolved:['まだ決めていない']}},
    {knowledge:{status:'candidate'}}].entries()){
    const r=await capture(`candidate${i}`,extra);assert.equal(r.knowledge.status,'candidate');
    assert.equal(r.event.evidence_basis,extra.evidence_basis??'user_explicit');
  }
  assert.equal((await getContextPacket(env.DB,{target_type:'knowledge'})).knowledge[0].status,'candidate');
  await assert.rejects(capture('force',{evidence_basis:'assistant_inference',knowledge:{status:'active'}}),{code:'insufficient_evidence'});
  assert.equal(await count('events'),5);
});

test('capture identity replay and exact duplicate meaning preserve one Knowledge with separate evidence',async()=>{
  const first=await capture('stable');
  const again=await capture('stable');assert.equal(again.duplicate,true);
  assert.equal(again.knowledge.knowledge_id,first.knowledge.knowledge_id);
  await assert.rejects(capture('stable',{summary:'Changed'}),{code:'source_identity_conflict'});
  const second=await capture('another');assert.equal(second.knowledge.action,'source_added');
  assert.equal(await count('events'),2);assert.equal(await count('knowledge'),1);assert.equal(await count('knowledge_sources'),2);
});

test('unresolved contradiction saves needs_review and never changes prior meaning',async()=>{
  const old=await capture('old');
  const r=await capture('conflict',{summary:'詳細な説明を希望するかは検討中',knowledge:{conflicts_with:old.knowledge.knowledge_id}});
  assert.equal(r.knowledge.status,'needs_review');
  const packet=await getContextPacket(env.DB,{target_type:'knowledge',target_id:r.knowledge.knowledge_id});
  assert.equal(packet.knowledge[0].sources[0].conflicts_with,old.knowledge.knowledge_id);
  const unknown=await capture('uncertain',{evidence_basis:'assistant_inference',details:{unresolved:['既存判断との関係が不明']},knowledge:{status:'needs_review'}});
  assert.equal(unknown.knowledge.status,'needs_review');
  assert.equal((await getKnowledge(env.DB,old.knowledge.knowledge_id)).statement,input().summary);
});

test('explicit correction updates immediately with retained source/history and version guard',async()=>{
  const old=await capture('before');
  const changes={summary:'今後は詳しい説明を希望する',knowledge:{replaces:{knowledge_id:old.knowledge.knowledge_id,expected_version:1}}};
  const r=await capture('correction',changes);assert.equal(r.knowledge.action,'updated');assert.equal(r.knowledge.version,2);
  assert.equal((await capture('correction',changes)).duplicate,true);
  const k=await getKnowledge(env.DB,old.knowledge.knowledge_id);assert.equal(k.statement,changes.summary);assert.equal(k.sources.length,2);
  assert.equal((await listKnowledgeRevisions(env.DB,k.knowledge_id)).length,2);
  const daily=await getDailyReviewPacket(env.DB,{},actor);
  assert.equal(daily.events.find(e=>e.event_id===old.event.event_id).saved_knowledge[0].knowledge_id,k.knowledge_id);
  await assert.rejects(capture('stale',changes),{code:'knowledge_version_conflict'});
  await assert.rejects(capture('ai-correction',{...changes,evidence_basis:'assistant_inference'}),{code:'explicit_evidence_required'});
  assert.equal(await count('events'),2);
});

test('Knowledge search keeps the current statement evidence in the bounded source list', async () => {
  const original = await capture('many-sources');
  const target_id = original.knowledge.knowledge_id;
  for (let i = 0; i < 5; i++) {
    const event_id = `event:before:${i}`;
    await ingestEvent(env.DB, {event_id, source_type:'test', source_key:event_id,
      summary:'Historical evidence', evidence_basis:'user_explicit'});
    await addKnowledgeSource(env.DB, target_id, {event_id});
  }
  const correction = await capture('latest-evidence', {
    summary:'今後は詳しい説明を希望する',
    knowledge:{replaces:{knowledge_id:target_id, expected_version:1}}
  });
  const read = async args => (await getContextPacket(env.DB, {target_type:'knowledge', ...args})).knowledge[0];
  assert.equal((await read({query:'詳しい説明'})).title, '今後は詳しい説明を希望する');
  assert.equal((await getKnowledge(env.DB, target_id)).title, '今後は簡潔な回答を希望する');
  const valid_to = '2026-12-01T00:00:00.000Z';
  await updateKnowledge(env.DB, target_id, {expected_version:2, title:'回答の希望', valid_to}, actor);

  const current = await read({query:'詳しい説明'});
  assert.equal(current.version, 3);
  assert.equal(current.statement, '今後は詳しい説明を希望する');
  assert.equal(current.title, '回答の希望');
  assert.equal(current.valid_to, valid_to);
  assert.equal(current.sources.length, 5);
  assert.equal(current.source_count, 7);
  assert.equal(current.sources[0].event_id, correction.event.event_id);
  assert.deepEqual(current.sources.filter(source => source.statement_change_evidence).map(source => source.event_id),
    [correction.event.event_id]);
  assert.equal((await read({target_id})).sources[0].event_id, correction.event.event_id);
  assert.equal((await listKnowledgeRevisions(env.DB, target_id)).length, 3);

  const next = await capture('replacement-evidence', {
    summary:'今後は箇条書きを希望する',
    knowledge:{replaces:{knowledge_id:target_id, expected_version:3}}
  });
  const updated = await read({target_id});
  assert.equal(updated.sources[0].event_id, next.event.event_id);
  assert.equal(updated.sources[0].statement_change_evidence, true);
  assert.equal(updated.title, '回答の希望');
});

test('sensitivity stays intact; restricted capture remains Event-only',async()=>{
  const r=await capture('sensitive',{sensitivity:'sensitive'});
  assert.equal((await getContextPacket(env.DB,{target_type:'knowledge'})).knowledge.length,0);
  const packet=await getContextPacket(env.DB,{target_type:'knowledge',sensitivity:'sensitive'});
  assert.equal(packet.knowledge[0].knowledge_id,r.knowledge.knowledge_id);
  assert.equal((await capture('restricted',{sensitivity:'restricted'})).knowledge,null);
  assert.equal(await count('knowledge'),1);
  const normal=await capture('normal',{summary:'Normal fixture'});
  await assert.rejects(capture('downgrade',{sensitivity:'sensitive',knowledge:{replaces:{knowledge_id:normal.knowledge.knowledge_id,expected_version:1}},summary:'Correction'}),{code:'sensitivity_conflict'});
  assert.equal(await count('events'),3);
  const target_id = normal.knowledge.knowledge_id;
  await addKnowledgeSource(env.DB, target_id, {event_id:r.event.event_id, relation:'context'});
  const read = async sensitivity => (await getContextPacket(env.DB, {target_type:'knowledge', target_id, sensitivity})).knowledge[0];
  const normalRead = await read('normal');
  assert.equal(normalRead.source_count, 1);
  assert.deepEqual(normalRead.sources.map(source => source.event_id), [normal.event.event_id]);
  assert.equal((await read('sensitive')).source_count, 2);
});

test('D1 failure rolls back Event, Knowledge, sources and revisions together',async()=>{
  const broken={prepare:sql=>env.DB.prepare(sql),batch:statements=>env.DB.batch([...statements,
    env.DB.prepare("INSERT INTO mcp_scope_assertions VALUES('fault',0)")])};
  await assert.rejects(capture('rollback',{},broken));
  for(const t of ['events','knowledge','knowledge_sources','knowledge_revisions','mcp_scope_assertions'])assert.equal(await count(t),0);
});

test('failed correction rolls back its source and all existing Knowledge changes',async()=>{
  const old=await capture('atomic-before');
  const broken={prepare:sql=>env.DB.prepare(sql),batch:statements=>env.DB.batch([...statements,
    env.DB.prepare("INSERT INTO mcp_scope_assertions VALUES('fault',0)")])};
  await assert.rejects(capture('atomic-correction',{summary:'Correction',knowledge:{replaces:{knowledge_id:old.knowledge.knowledge_id,expected_version:1}}},broken));
  const k=await getKnowledge(env.DB,old.knowledge.knowledge_id);
  assert.equal(k.statement,input().summary);assert.equal(k.version,1);assert.equal(k.sources.length,1);
  assert.equal(await count('events'),1);assert.equal(await count('knowledge_revisions'),1);
});

test('same-capture races resolve read-only; different captures never create duplicate Knowledge',async()=>{
  const both=await Promise.all([capture('simultaneous'),capture('simultaneous')]);
  assert.equal(both.filter(r=>r.duplicate).length,1);assert.equal(await count('knowledge'),1);
  const races=await Promise.allSettled([capture('race-a',{summary:'Second meaning'}),capture('race-b',{summary:'Second meaning'})]);
  assert.ok(races.some(r=>r.status==='fulfilled'));
  assert.equal(await count('knowledge'),2);
});

test('a previously corrected statement may be adopted again under a new capture identity',async()=>{
  const old=await capture('adopt-before');
  await capture('adopt-correction',{summary:'Use detailed answers',knowledge:{replaces:{knowledge_id:old.knowledge.knowledge_id,expected_version:1}}});
  const next=await capture('adopt-again');assert.equal(next.knowledge.status,'active');
  assert.notEqual(next.knowledge.knowledge_id,old.knowledge.knowledge_id);
});

test('large Japanese Knowledge is readable within budget and honestly truncated',async()=>{
  const r=await capture('large',{summary:'あ'.repeat(1600),details:{title:'い'.repeat(500)}});
  const packet=await getContextPacket(env.DB,{target_type:'knowledge',target_id:r.knowledge.knowledge_id});
  assert.equal(packet.knowledge.length,1);assert.equal(packet.knowledge[0].statement_truncated,true);
  assert.ok(Buffer.byteLength(JSON.stringify(packet))<=8192);
});

test('historical capture replay leaves the original pending Event untouched',async()=>{
  const {ingestEvent}=await import('../src/domain/events.js');
  const original=await ingestEvent(env.DB,{source_type:'chatgpt_conversation',source_key:input('legacy').capture_id,
    summary:input().summary,payload:{source_ref:null,signal_types:['preference'],details:{}},evidence_basis:'user_explicit'});
  const replay=await capture('legacy');
  assert.equal(replay.duplicate,true);assert.equal(replay.event.event_id,original.event.event_id);assert.equal(replay.knowledge,null);
  assert.equal(await count('knowledge'),0);
});

test('target race is rejected atomically, without saving the correction Event',async()=>{
  const old=await capture('race-before');let injected=false;
  const racing={prepare:sql=>env.DB.prepare(sql),batch:async statements=>{
    if(!injected){injected=true;await env.DB.prepare('UPDATE knowledge SET version=version+1 WHERE knowledge_id=?1').bind(old.knowledge.knowledge_id).run();}
    return env.DB.batch(statements);
  }};
  await assert.rejects(capture('race',{summary:'Correction',knowledge:{replaces:{knowledge_id:old.knowledge.knowledge_id,expected_version:1}}},racing),{code:'scope_revision_conflict'});
  assert.equal(await count('events'),1);assert.equal(await count('knowledge_revisions'),1);
});

test('Daily receives saved Knowledge and completes enrichment without creating it again',async()=>{
  const saved=await capture('daily');
  const packet=await getDailyReviewPacket(env.DB,{},actor);
  assert.equal(packet.events[0].saved_knowledge[0].knowledge_id,saved.knowledge.knowledge_id);
  const result=await commitDailyReview(env.DB,{run_id:packet.review_identity.run_id,
    request_id:packet.review_identity.commit_request_id,
    batch_id:packet.batch_id,batch_version:packet.batch_version,context_snapshot_id:packet.context_snapshot_id,
    additions:[],outcomes:[{event_id:saved.event.event_id,status:'processed',resolution:'no_entity_required'}]},actor);
  assert.equal(result.applied_count,0);assert.equal(await count('knowledge'),1);
});

test('real MCP SDK exposes immediate result and owner corrections while delegated writes stay additive',async()=>{
  const old=await capture('sdk-before');
  for(const delegated of [false,true]){
    const client=new Client({name:'immediate-fixture',version:'1'},{versionNegotiation:{mode:'auto'}});
    await client.connect(new StreamableHTTPClientTransport(new URL('https://fixture.invalid/mcp'),{fetch:(url,init)=>
      workerModule.fetch(new Request(url,init),{...env,...(delegated?{ACCESS_POLICY_AUD:'owner-audience',ACCESS_MCP_POLICY_AUD:'mcp-audience'}:{})},
        {access:{aud:delegated?'mcp-audience':undefined,getIdentity:async()=>({email:'owner@test.invalid'})}})}));
    try{
      const captured=await client.callTool({name:'capture_context_event',arguments:input(`sdk-${delegated}`,{summary:`SDK ${delegated}`})});
      assert.equal(captured.isError,undefined);assert.equal(captured.structuredContent.knowledge.status,'active');
      const read=await client.callTool({name:'get_context_packet',arguments:{target_type:'knowledge',target_id:captured.structuredContent.knowledge.knowledge_id}});
      assert.equal(read.isError,undefined);
      const result=await client.callTool({name:'capture_context_event',arguments:input(`sdk-replace-${delegated}`,{summary:'SDK correction',knowledge:{replaces:{knowledge_id:old.knowledge.knowledge_id,expected_version:delegated?2:1}}})});
      assert.equal(Boolean(result.isError),delegated);
      const reread = await client.callTool({name:'get_context_packet',arguments:{target_type:'knowledge',target_id:old.knowledge.knowledge_id}});
      const corrected = reread.structuredContent.packet.knowledge[0];
      assert.equal(corrected.title, 'SDK correction');
      assert.equal(corrected.statement, 'SDK correction');
      assert.equal(corrected.sources[0].statement_change_evidence, true);
      if (!delegated) assert.equal(corrected.sources[0].event_id, result.structuredContent.event.event_id);
    }finally{await client.close();}
  }
});
