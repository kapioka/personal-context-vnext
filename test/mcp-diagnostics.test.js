import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from 'wrangler';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import { releaseId, safeLog } from '../src/system/release.js';
import { mcpDiagnostics, diagnosticCode } from '../src/mcp/diagnostics.js';

const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
let env;
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();});
after(()=>harness.close());
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const input=(id,details)=>({capture_id:`capture:diagnostics:${id}`,summary:'架空の検証用メモ 😀',evidence_basis:'assistant_proposal',sensitivity:'sensitive',...(details?{details}:{})});
const owner={access:{getIdentity:async()=>({email:'owner@test.invalid'})}};

// The real SDK speaks to the Worker entrypoint and migrated local D1. Only the
// test transport adds metadata, fault injection or an Access fixture.
async function connected(t,{wireSize,db,context=owner,vars={},forbidBodyClone=false}={}){
  const lines=[];t.mock.method(console,'log',line=>lines.push(line));
  const c=new Client({name:'diagnostic-fixture',version:'1'},{versionNegotiation:{mode:'auto'}});
  const wire=[];
  await c.connect(new StreamableHTTPClientTransport(new URL('https://fixture.invalid/mcp'),{fetch:async(url,init)=>{
    let body=init.body;
    if(typeof body==='string'){
      const value=JSON.parse(body);
      if(value.method==='tools/call'&&wireSize){
        value.params._meta={...value.params._meta,'test/padding':''};
        const remaining=wireSize-bytes(value);
        assert.ok(remaining>0);
        value.params._meta['test/padding']='あ😀'.repeat(Math.floor(remaining/7))+'x'.repeat(remaining%7);
        body=JSON.stringify(value);assert.equal(Buffer.byteLength(body),wireSize);
      }
    }
    const req=new Request(url,{...init,body});
    if(forbidBodyClone)req.clone=()=>{throw new Error('A valid MCP body must not be cloned');};
    const response=await workerModule.fetch(req,{...env,...vars,DB:db??env.DB},context);
    wire.push({status:response.status,request_id:response.headers.get('x-request-id'),bytes:typeof body==='string'?Buffer.byteLength(body):null});
    return response;
  }}));
  t.after(()=>c.close());return {c,lines,wire};
}
const records=lines=>lines.filter(x=>x.event==='mcp_request');
const bounded=lines=>lines.filter(x=>x.event==='bounded_request').at(-1);

test('connection scope denial keeps its known diagnostic code without recording targets or private text',async t=>{
  const lines=[];t.mock.method(console,'log',line=>lines.push(line));
  const diagnostics=mcpDiagnostics('http:scope-fixture');
  diagnostics.identifyReview({method:'tools/call',params:{name:'commit_knowledge_connection_review',arguments:{request_id:'connections:2026-10-29:0123456789abcdef'}}});
  const result=await diagnostics.invoke('commit_knowledge_connection_review',async()=>({isError:true,content:[{type:'text',text:JSON.stringify({ok:false,error:{code:'context_target_forbidden',status:409,message:'PRIVATE_TARGET'}})}]}),{},{});
  assert.equal(result.isError,true);
  assert.equal(records(lines).find(x=>x.result==='error').error_code,'context_target_forbidden');
  assert.equal(records(lines).find(x=>x.result==='error').review_request_id,'connections:2026-10-29:0123456789abcdef');
  assert.equal(JSON.stringify(lines).includes('PRIVATE_TARGET'),false);
  assert.equal(diagnosticCode({code:'UNTRUSTED_PRIVATE_CODE'}),'unknown');
});

test('valid SDK requests use one body read without a clone and preserve storage/readback',async t=>{
  const {c,lines}=await connected(t,{forbidBodyClone:true});
  const value=input('single-body-read');
  const result=await c.callTool({name:'capture_context_event',arguments:value});
  assert.equal(result.isError,undefined);
  assert.equal(bounded(lines).result,'success');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE source_key=?').bind(value.capture_id).first()).n,1);
});

test('malformed/empty/primitive bodies and declared length keep existing SDK rejection behavior',async t=>{
  t.mock.method(console,'log',()=>{});
  for(const [body,type,length,status] of [
    ['{','application/json',null,406],['','application/json',null,406],
    ['null','application/json',null,400],['[]','application/json',null,400],
    ['{}','text/plain',null,415],['{}','application/json','65537',413]
  ]) {
    const headers={'content-type':type,...(length?{'content-length':length}:{})};
    const response=await workerModule.fetch(new Request('https://fixture.invalid/mcp',{method:'POST',headers,body}),env,owner);
    assert.equal(response.status,status);
    assert.equal(typeof (await response.json()).error.code,'number');
  }
});

test('SDK capture preserves evidence, pending, replay/conflict, public limits, scoped diagnostics and privacy',async t=>{
  const {c,lines}=await connected(t);
  const definition=(await c.listTools()).tools.find(x=>x.name==='capture_context_event');
  assert.match(definition.description,/entire details object.*8 KiB/);
  for(const basis of ['user_explicit','user_confirmed','user_authored','assistant_proposal','assistant_inference','tool_verified','external_source'])assert.ok(definition.description.includes(basis+'='));
  assert.match(definition.description,/entire HTTP JSON-RPC body/);
  const privateText='PRIVATE_FIXTURE_DO_NOT_LOG';
  const value=input('normal',{next_step:privateText});
  let saved=await c.callTool({name:'capture_context_event',arguments:value});
  assert.equal(saved.isError,undefined);assert.equal(saved.structuredContent.event.status,'pending');
  assert.equal(saved.structuredContent.event.evidence_basis,'assistant_proposal');
  assert.equal(saved.structuredContent.event.sensitivity,'sensitive');
  assert.equal(bounded(lines).result,'success');
  saved=await c.callTool({name:'capture_context_event',arguments:value});assert.equal(saved.structuredContent.duplicate,true);
  const conflict=await c.callTool({name:'capture_context_event',arguments:{...value,summary:'内容の変更'}});
  assert.equal(conflict.isError,true);assert.equal(bounded(lines).status,200);assert.equal(bounded(lines).result,'error');
  assert.equal(JSON.parse(conflict.content[0].text).error.request_id,bounded(lines).request_id);
  assert.ok(records(lines).some(x=>x.stage==='handler'&&x.error_code==='source_identity_conflict'));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE source_key=?').bind(value.capture_id).first()).n,1);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM knowledge').first()).n,1);
  assert.equal(saved.structuredContent.knowledge.status,'candidate');
  const schema=await c.callTool({name:'capture_context_event',arguments:{...input('schema'),details:{forbidden:privateText}}});
  assert.equal(schema.isError,true);assert.equal(bounded(lines).result,'error');
  const request=bounded(lines).request_id;
  assert.ok(records(lines).some(x=>x.request_id===request&&x.stage==='sdk_input'&&x.result==='error'));
  assert.equal(records(lines).some(x=>x.request_id===request&&x.stage==='handler'),false);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM inspection_events WHERE status=\'failed\'').first()).n,0);
  const allowed=['event','request_id','tool','stage','result','error_code','body_bytes','release_id','review_request_id','review_run_id'];
  for(const line of records(lines))assert.deepEqual(Object.keys(line).sort(),allowed.sort());
  for(const token of [privateText,value.summary,value.capture_id,'owner@test.invalid','forbidden'])assert.equal(JSON.stringify(lines).includes(token),false);
  for(const basis of ['user_explicit','user_confirmed','user_authored','assistant_inference','tool_verified','external_source']){
    const saved=await c.callTool({name:'capture_context_event',arguments:{...input(basis),evidence_basis:basis}});
    assert.equal(saved.structuredContent.event.evidence_basis,basis);
  }
});

test('SDK capture enforces the aggregate 8192 UTF-8 JSON byte boundary including keys and emoji',async t=>{
  const {c,lines}=await connected(t);
  const details={project:'試験'.repeat(20),facts:Array.from({length:12},(_,i)=>({key:`fact:${i}`,value:i?'あ'.repeat(200):'あ'.repeat(198)+'😀'})),next_step:'x'};
  details.next_step='x'.repeat(8192-bytes(details)+1);
  assert.ok(details.next_step.length<=600);assert.equal(bytes(details),8192);
  assert.ok(JSON.stringify(details).length<8192);
  const accepted=await c.callTool({name:'capture_context_event',arguments:input('8k',details)});
  assert.equal(accepted.isError,undefined);
  const rejected=await c.callTool({name:'capture_context_event',arguments:input('8k-over',{...details,next_step:details.next_step+'x'})});
  assert.equal(rejected.isError,true);assert.equal(JSON.parse(rejected.content[0].text).error.status,413);
  assert.ok(records(lines).some(x=>x.stage==='handler'&&x.error_code==='validation_error'));
  assert.equal(bounded(lines).result,'error');
});

test('atomic Task evidence denial and pre-handler SDK denial have distinct correlated diagnostics',async t=>{
  const {c,lines,wire}=await connected(t);
  const p=(await c.callTool({name:'get_daily_review_packet',arguments:{limit:1}})).structuredContent.packet;
  const source=p.events[0];assert.equal(source.task_creation.allowed,false);
  const rejected=await c.callTool({name:'commit_daily_review',arguments:{request_id:p.review_identity.commit_request_id,
    run_id:p.review_identity.run_id,batch_id:p.batch_id,batch_version:p.batch_version,context_snapshot_id:p.context_snapshot_id,
    additions:[{type:'task_create',operation_id:'op:diagnostic-task',task_id:'task:diagnostic-denied',title:'未承認の案',
      origin_event_id:source.event_id,sensitivity:source.sensitivity}],outcomes:[{event_id:source.event_id,status:'processed',resolution:'applied'}]}});
  const error=JSON.parse(rejected.content[0].text).error;
  assert.equal(rejected.isError,true);assert.equal(error.code,'task_evidence_required');assert.equal(error.status,422);
  assert.equal(error.request_id,bounded(lines).request_id);assert.equal(wire.at(-1).request_id,error.request_id);
  assert.ok(records(lines).some(x=>x.request_id===error.request_id&&x.tool==='commit_daily_review'&&x.stage==='handler'&&x.error_code==='task_evidence_required'));
  const denial=records(lines).find(x=>x.request_id===error.request_id&&x.stage==='handler');
  assert.equal(denial.review_request_id,p.review_identity.commit_request_id);
  assert.equal(denial.review_run_id,p.review_identity.run_id);
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM tasks').first()).n,0);
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM daily_review_receipts').first()).n,0);
  const invalid=await c.callTool({name:'get_daily_review_result',arguments:{request_ids:[]}});
  assert.equal(invalid.isError,true);
  const id=wire.at(-1).request_id;assert.ok(id);
  assert.ok(records(lines).some(x=>x.request_id===id&&x.stage==='sdk_input'&&x.result==='error'));
  assert.equal(records(lines).some(x=>x.request_id===id&&x.stage==='handler'),false);
  assert.equal(records(lines).find(x=>x.request_id===id&&x.stage==='sdk_input').review_request_id,null);
});

test('generated review identities correlate pre-handler rejection and a successful commit without saving rejected input',async t=>{
  const {c,lines,wire}=await connected(t);
  const p=(await c.callTool({name:'get_daily_review_packet',arguments:{limit:1}})).structuredContent.packet;
  const args={request_id:p.review_identity.commit_request_id,run_id:p.review_identity.run_id,
    batch_id:p.batch_id,batch_version:p.batch_version,context_snapshot_id:p.context_snapshot_id,
    additions:[],outcomes:p.events.map(e=>({event_id:e.event_id,status:'processed',resolution:'no_entity_required'}))};
  const rejected=await c.callTool({name:'commit_daily_review',arguments:{...args,extra:'PRIVATE_REJECTED_INPUT'}});
  assert.equal(rejected.isError,true);
  const id=wire.at(-1).request_id;
  const denial=records(lines).find(x=>x.request_id===id&&x.stage==='sdk_input');
  assert.equal(denial.review_request_id,args.request_id);assert.equal(denial.review_run_id,args.run_id);
  assert.equal(records(lines).some(x=>x.request_id===id&&x.stage==='handler'),false);
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM mcp_review_requests WHERE request_id=?').bind(args.request_id).first()).n,0);
  assert.equal(JSON.stringify(lines).includes('PRIVATE_REJECTED_INPUT'),false);
  // Local fixture only: send the valid request once to verify success attribution.
  const saved=await c.callTool({name:'commit_daily_review',arguments:args});
  assert.equal(saved.isError,undefined);
  const success=records(lines).find(x=>x.request_id===wire.at(-1).request_id&&x.stage==='handler'&&x.result==='success');
  assert.equal(success.review_request_id,args.request_id);assert.equal(success.review_run_id,args.run_id);
});

test('review correlation stays request-local and rejects arbitrary identity text or other tools',t=>{
  const lines=[];t.mock.method(console,'log',line=>lines.push(line));
  const a=mcpDiagnostics('http:a'),b=mcpDiagnostics('http:b');
  const run='review:2026-10-19:0123456789abcdef';
  const call=(name,args)=>({method:'tools/call',params:{name,arguments:args}});
  a.identifyReview(call('commit_daily_review',{run_id:run,request_id:`${run}:commit`}));
  b.identifyReview(call('capture_context_event',{run_id:run,request_id:`${run}:commit`,summary:'PRIVATE_SUMMARY'}));
  a.record('handler','entered');b.record('handler','entered');
  assert.equal(lines[0].review_request_id,`${run}:commit`);assert.equal(lines[1].review_request_id,null);
  for(const body of [null,[],{method:'initialize'},call('commit_daily_review',{run_id:run,request_id:'PRIVATE_ID'}),
    call('commit_daily_review',{run_id:'review:owner@example.invalid',request_id:'PRIVATE_ID'}),
    call('commit_knowledge_connection_review',{request_id:'connections:PRIVATE_ID'})]) {
    a.identifyReview(body);a.record('sdk_input','error');
    assert.equal(lines.at(-1).review_request_id,null);assert.equal(lines.at(-1).review_run_id,null);
  }
  b.identifyReview(call('commit_knowledge_connection_review',{request_id:'connections:2026-10-19:0123456789abcdef'}));
  b.record('handler','entered');assert.equal(lines.at(-1).review_request_id,'connections:2026-10-19:0123456789abcdef');
  assert.equal(lines.at(-1).review_run_id,null);
  assert.equal(JSON.stringify(lines).includes('PRIVATE'),false);assert.equal(JSON.stringify(lines).includes('owner@'),false);
});

for(const size of [65536,65537])test(`SDK HTTP UTF-8 body including JSON-RPC metadata: ${size} bytes`,async t=>{
  const {c,lines,wire}=await connected(t,{wireSize:size});
  const call=c.callTool({name:'capture_context_event',arguments:input(`wire-${size}`)});
  if(size===65536)assert.equal((await call).isError,undefined);
  else await assert.rejects(call);
  assert.equal(wire.at(-1).bytes,size);assert.equal(wire.at(-1).status,size===65536?200:413);
  const request=bounded(lines).request_id;
  if(size>65536){
    assert.ok(records(lines).some(x=>x.request_id===request&&x.stage==='pre_sdk'&&x.body_bytes===size));
    assert.equal(records(lines).some(x=>x.request_id===request&&x.stage==='handler'),false);
  }
});

for(const phase of ['prepare','execute'])test(`D1 ${phase} failure is distinguished from schema/domain denial and cannot leak exception data`,async t=>{
  const failuresBefore=(await env.DB.prepare("SELECT COUNT(*) AS n FROM inspection_events WHERE status='failed'").first()).n;
  const failure=()=>{const e=new Error('SECRET_EXCEPTION_TOKEN');e.code='UNTRUSTED_CODE_SECRET';throw e;};
  const fault={prepare(sql){
    if(/^\s*INSERT INTO events/.test(sql)){
      if(phase==='prepare')failure();
      return {bind(){return this;},first:async()=>failure()};
    }
    return env.DB.prepare(sql);
  },batch:items=>env.DB.batch(items)};
  const {c,lines}=await connected(t,{db:fault});
  const result=await c.callTool({name:'capture_context_event',arguments:input('d1-fault')});
  assert.equal(result.isError,true);assert.equal(bounded(lines).status,200);assert.equal(bounded(lines).result,'error');
  assert.ok(records(lines).some(x=>x.stage==='database'&&x.error_code==='unknown'));
  assert.ok(records(lines).some(x=>x.stage==='handler'&&x.result==='error'));
  assert.equal(JSON.stringify(lines).includes('SECRET'),false);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM inspection_events WHERE status=\'failed\'').first()).n,failuresBefore);
});

test('Access scopes remain unchanged: delegated captures, no owner tools/API, authentication fails closed',async t=>{
  const context={access:{aud:'mcp-fixture-audience',getIdentity:owner.access.getIdentity}};
  const vars={ACCESS_POLICY_AUD:'owner-fixture-audience',ACCESS_MCP_POLICY_AUD:'mcp-fixture-audience'};
  const {c,lines}=await connected(t,{context,vars});
  assert.equal((await c.listTools()).tools.some(x=>x.name==='transition_task_state'),false);
  assert.equal((await c.callTool({name:'capture_context_event',arguments:input('delegated')})).isError,undefined);
  assert.equal((await workerModule.fetch(new Request('https://fixture.invalid/version'),{...env,...vars},context)).status,403);
  const denied=await workerModule.fetch(new Request('https://fixture.invalid/mcp',{method:'POST',headers:{'cf-ray':'PRIVATE_INVALID_ID'},body:'PRIVATE_BODY'}),env,{});
  assert.equal(denied.status,401);assert.equal(bounded(lines).result,'error');
  assert.ok(records(lines).some(x=>x.stage==='access'&&x.result==='error'));
  assert.equal(JSON.stringify(lines).includes('PRIVATE_'),false);
});

test('logging failure cannot turn a successful persisted capture into failure; release defaults to unknown',async t=>{
  const {c}=await connected(t);
  t.mock.method(console,'log',()=>{throw new Error('log unavailable');});
  const result=await c.callTool({name:'capture_context_event',arguments:input('logger-fault')});
  assert.equal(result.isError,undefined);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE source_key=?').bind(input('logger-fault').capture_id).first()).n,1);
  assert.doesNotThrow(()=>safeLog({event:'fixture'}));assert.equal(releaseId(),'unknown');
  const version=await workerModule.fetch(new Request('https://fixture.invalid/version'),{...env,APP_RELEASE_ID:'pretend-main-sha'},owner);
  assert.equal((await version.json()).release_id,'unknown');
  const health=await c.callTool({name:'get_system_health',arguments:{}});assert.equal(health.structuredContent.health.release_id,'unknown');
});
