import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import workerModule from '../src/index.js';
import {getContextPacket} from '../src/context/service.js';

test('isolated D1 and existing MCP/API entrypoints; default off and read-only pilot on',async()=>{
 const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});
 await harness.listen();
 try {
  const w=harness.getWorker();await w.applyD1Migrations('DB');const env=await w.getEnv();
  const access={access:{getIdentity:async()=>({email:'owner@test.invalid'})}};
  const fetcher=(enabled)=>(input,init)=>workerModule.fetch(new Request(input,init),{...env,CONTEXT_LEXICAL_RECALL_ENABLED:enabled?'true':'false'},access);
  const count=()=>env.DB.prepare('SELECT COUNT(*) n,SUM(version) versions FROM knowledge').first();
  const original=await count();
  const c=new Client({name:'recall-test',version:'1.0.0'},{versionNegotiation:{mode:'auto'}});
  try {
   await c.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'),{fetch:fetcher(true)}));
   const saved=await c.callTool({name:'capture_context_event',arguments:{capture_id:'capture:recall:synthetic',summary:'予熱温度は180度に設定する。',details:{title:'架空試作オーブン'},signal_types:['fact'],evidence_basis:'user_explicit'}});
   assert.equal(saved.isError??false,false);
   const id=saved.structuredContent.knowledge.knowledge_id;
   const before=await count();assert.equal(before.n,original.n+1);
   const q={target_type:'knowledge',query:'架空試作オーブン 180度'};
   const result=await c.callTool({name:'get_context_packet',arguments:q});
   assert.equal(result.isError??false,false);const packet=result.structuredContent.packet;assert.equal(packet.knowledge[0].knowledge_id,id);assert.equal(packet.knowledge[0].sources[0].evidence_basis,'user_explicit');assert.match(packet.guidance,/Bounded lexical fallback/);
   const get=async(enabled,body)=>{const r=await fetcher(enabled)('https://test.invalid/api/v1/context/packet',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200);return(await r.json()).packet};
   assert.deepEqual((await get(false,q)).knowledge,[]);assert.equal((await get(true,q)).knowledge[0].knowledge_id,id);
   const exact={target_type:'knowledge',query:'架空試作オーブン'};assert.deepEqual((await get(false,exact)).knowledge,(await get(true,exact)).knowledge);
   assert.deepEqual(await count(),before);
   // Compare actual local D1 query metadata. Do not assert remote billing from an emulator.
   const meta=[];const db={prepare(sql){assert.match(sql,/^\s*(WITH|SELECT)\b/i);return{bind(...args){return{async all(){const r=await env.DB.prepare(sql).bind(...args).all();meta.push(r.meta);return r;}}}}}};
   await getContextPacket(db,q,{lexicalRecallEnabled:true});assert.equal(meta.length,2);console.log('LOCAL_D1_META',JSON.stringify(meta));
   // At a production-like corpus size, measure actual emulator rows-read metadata.
   for(let offset=0;offset<400;offset+=50) await env.DB.batch(Array.from({length:50},(_,j)=>{const i=offset+j,id='knowledge:synthetic:'+i;return env.DB.prepare("INSERT INTO knowledge(knowledge_id,kind,title,statement,status,content_hash,last_mutation_id,created_at,updated_at) VALUES(?1,'fact',?2,'無関係な設備説明','active',?1,?1,'2026-01-01','2026-01-01')").bind(id,'架空設備 '+i)}));
   const scaleBefore=await count();meta.length=0;
   const scaled=await getContextPacket(db,q,{lexicalRecallEnabled:true});assert.equal(scaled.knowledge[0].knowledge_id,id);
   assert.equal(meta.length,2);assert.ok(meta.every(m=>m.rows_written===0));console.log('SCALE_LOCAL_D1_META',JSON.stringify(meta));
   assert.deepEqual(await count(),scaleBefore);
   // Capability probe only: no persistent derived index or migration.
   await env.DB.prepare("CREATE VIRTUAL TABLE recall_synthetic_fts USING fts5(body,tokenize='trigram')").run();
   await env.DB.prepare('INSERT INTO recall_synthetic_fts(body) VALUES(?)').bind('架空試作オーブンの温度').run();
   assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM recall_synthetic_fts WHERE recall_synthetic_fts MATCH ?1').bind('試作オーブン').first()).n,1);
   assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM recall_synthetic_fts WHERE recall_synthetic_fts MATCH ?1').bind('温度').first()).n,0);
   await env.DB.prepare('DROP TABLE recall_synthetic_fts').run();
   assert.deepEqual(await count(),scaleBefore);
  } finally {await c.close();}
 } finally {await harness.close();}
});
