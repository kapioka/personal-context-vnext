import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createTestHarness} from 'wrangler';
import worker from '../src/index.js';
import {ingestEvent} from '../src/domain/events.js';
import {createKnowledge} from '../src/domain/knowledge.js';
import {getConnectionIndex,connectionRoot} from '../src/dashboard/connection-index.js';
const harness=createTestHarness({workers:[{configPath:'./wrangler.jsonc'}]});let db,env;
before(async()=>{await harness.listen();const w=harness.getWorker();await w.applyD1Migrations('DB');env=await w.getEnv();db=env.DB;});
after(async()=>harness.close());

test('navigation uses saved scope, known domain namespaces and an explicit unclassified fallback',()=>{
 assert.deepEqual(connectionRoot({knowledge_id:'knowledge:cooking:1',scope_json:'{"project":" Recipe "}'}),{key:'project:Recipe',title:'案件：Recipe'});
 assert.equal(connectionRoot({knowledge_id:'knowledge:opaque:1',scope_json:'{"domain":"家庭"}'}).title,'分野：家庭');
 assert.equal(connectionRoot({knowledge_id:'knowledge:opaque:1',scope_json:'{"topic":"園芸"}'}).title,'分野：園芸');
 assert.equal(connectionRoot({knowledge_id:'knowledge:cooking:1'}).title,'料理');
 assert.equal(connectionRoot({knowledge_id:'knowledge:opaque:1',scope_json:'{"project":{"name":"x"}}'}).key,'unclassified');
});

test('roots and selected branches omit unselected Knowledge; all leaf pages preserve exact IDs and classification counts',async()=>{
 await ingestEvent(db,{event_id:'event:index',source_type:'test',source_key:'index',summary:'Index source',status:'processed',evidence_basis:'user_explicit'});
 for(let i=0;i<25;i++)await createKnowledge(db,{knowledge_id:'knowledge:cooking:'+i,kind:'fact',title:'Recipe '+String(i).padStart(2,'0'),statement:'Stored fact',scope:i===24?{project:'Recipe project'}:{},source_event_ids:['event:index']});
 await createKnowledge(db,{knowledge_id:'knowledge:opaque:1',kind:'lesson',title:'Unknown category',statement:'Preserve an unclassified record',source_event_ids:['event:index']});
 const before=(await db.prepare('SELECT * FROM knowledge ORDER BY knowledge_id').all()).results;
 const roots=await getConnectionIndex(db);assert.deepEqual(roots.knowledge,[]);assert.deepEqual(roots.branches,[]);assert.equal(roots.roots.reduce((n,r)=>n+r.count,0),26);
 assert.equal(roots.roots.find(r=>r.key==='namespace:cooking').count,24);assert.equal(roots.roots.find(r=>r.key==='unclassified').count,1);
 const branches=await getConnectionIndex(db,{root:'namespace:cooking'});assert.deepEqual(branches.branches,[{kind:'fact',count:24}]);assert.deepEqual(branches.knowledge,[]);
 const first=await getConnectionIndex(db,{root:'namespace:cooking',kind:'fact'}),second=await getConnectionIndex(db,{root:'namespace:cooking',kind:'fact',offset:20});
 assert.equal(first.knowledge.length,20);assert.equal(first.page.has_more,true);assert.equal(second.knowledge.length,4);assert.equal(second.page.has_more,false);
 assert.equal(new Set([...first.knowledge,...second.knowledge].map(k=>k.knowledge_id)).size,24);
 assert.ok(first.knowledge.every(k=>!Object.hasOwn(k,'statement')&&!Object.hasOwn(k,'scope_json')));
 assert.deepEqual((await db.prepare('SELECT * FROM knowledge ORDER BY knowledge_id').all()).results,before);
 for(const query of [{root:'missing'},{kind:'fact'},{root:'namespace:cooking',kind:'bad'},{offset:-1},{limit:0}])await assert.rejects(getConnectionIndex(db,query));
});

test('the classification read uses existing owner authorization and denies delegated/machine principals',async()=>{
 const configured={...env,ACCESS_POLICY_AUD:'b'.repeat(64),ACCESS_MCP_POLICY_AUD:'a'.repeat(64)},request=()=>new Request('https://test.invalid/api/v1/dashboard/connection-index');
 const owner=await worker.fetch(request(),configured,{access:{aud:'b'.repeat(64),getIdentity:async()=>({email:'owner@example.invalid'})}});assert.equal(owner.status,200);assert.equal((await owner.json()).index.knowledge.length,0);
 for(const [identity,aud] of [[{service_token_id:'machine'},'b'.repeat(64)],[{email:'daily@example.invalid'},'a'.repeat(64)]])assert.equal((await worker.fetch(request(),configured,{access:{aud,getIdentity:async()=>identity}})).status,403);
 assert.equal((await worker.fetch(request(),configured,{})).status,401);
});
