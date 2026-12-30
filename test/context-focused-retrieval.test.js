import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
const root = new URL('..', import.meta.url).pathname.replace(/\/$/,'');
const {getContextPacket}=await import(root+'/src/context/service.js');
const {captureContextEvent}=await import(root+'/src/capture/service.js');
const stamp='2026-12-01T00:00:00Z';
const bytes=x=>Buffer.byteLength(JSON.stringify(x));
function fixture(){
 const s=new DatabaseSync(':memory:');
 for(const n of readdirSync(join(root,'migrations')).filter(x=>x.endsWith('.sql')).sort())s.exec(readFileSync(join(root,'migrations',n),'utf8'));
 let queries=0,last={},readOnly=false;
 function adapt(){
  function prepare(sql){
   if(readOnly&&!/^\s*(SELECT|WITH)\b/i.test(sql))throw Error('non-read refused');
   function stmt(vals=[]){const exec=(type)=>{queries++;
     const p=s.prepare(sql), numbered=/\?\d+/.test(sql), params=numbered?[Object.fromEntries(vals.map((v,i)=>['?'+(i+1),v]))]:vals;
     last={sql,params};
     if(type==='first')return p.get(...params)??null;
     if(type==='all')return{results:p.all(...params),meta:{changes:0}};
     return{success:true,meta:{changes:Number(p.run(...params).changes)}};
    };return{bind:(...a)=>stmt(a),all:()=>exec('all'),first:(c)=>{let v=exec('first');return c&&v?v[c]:v},run:()=>exec('run')};}
   return stmt();
  }
  return{prepare,batch:async(stmts)=>{s.exec('BEGIN');try{const out=[];for(const st of stmts)out.push(await st.all());s.exec('COMMIT');return out}catch(e){s.exec('ROLLBACK');throw e}}};
 }
 const db=adapt();
 const insert=s.prepare("INSERT INTO knowledge(knowledge_id,kind,title,statement,status,sensitivity,content_hash,last_mutation_id,created_at,updated_at) VALUES (?,'fact',?,?,?,?,?,?,?,?)");
 const know=(id,title,statement,opts={})=>{insert.run(id,title,statement,opts.status??'active',opts.sensitivity??'normal',id,id,stamp,opts.updated??stamp);return id};
 const ev=s.prepare("INSERT INTO events(event_id,source_type,source_key,captured_at,summary,evidence_basis,status,sensitivity,content_hash,created_at,updated_at) VALUES(?,'test',?,?,'fixture evidence','user_explicit','pending',?,?,?,?)");
 const evidence=(id,sensitivity='normal')=>{ev.run(id,id,stamp,sensitivity,id,stamp,stamp);return id};
 const rel=s.prepare("INSERT INTO relations(relation_id,source_type,source_id,relation_type,target_type,target_id,basis,confidence,status,sensitivity,evidence_event_id,content_hash,last_mutation_id,created_at,updated_at) VALUES(?,'knowledge',?,?,'knowledge',?,?,?,?,?,?,?,?,?,?)");
 const edge=(id,source,target,type='related',o={})=>rel.run(id,source,type,target,o.basis??'explicit',o.confidence??'high',o.status??'confirmed',o.sensitivity??'normal',o.evidence??null,id,id,stamp,stamp);
 const packet=async(input,purpose=null)=>{const start=queries;const result=await getContextPacket(adapt(),{target_type:'knowledge',...input,...(purpose?{relation_type:purpose}:{})},{relatedKnowledgeEnabled:true,memoryReviewEnabled:true});return{result,queries:queries-start,sql:last.sql,params:last.params}};
 const plan=({sql,params})=>s.prepare('EXPLAIN QUERY PLAN '+sql).all(...params).map(x=>x.detail).filter(x=>/idx_relations|TEMP B-TREE/.test(x));
 return{s,db,know,evidence,edge,packet,plan,lock:()=>{s.exec('PRAGMA query_only=ON');readOnly=true}};
}
const capture=async(f,id,summary,title,extra={})=>captureContextEvent(f.db,{capture_id:'capture:audit:'+id,summary,details:{title,...extra},signal_types:['fact'],evidence_basis:'user_explicit'},'access:fixture');
const hits=(p,id)=>p.result.knowledge.some(k=>k.knowledge_id===id);
const f=fixture(),ids={};
for(const [key,summary,title] of [
 ['guitar','月曜の低音楽器の練習は20分とする。','低音楽器の練習'],
 ['oven','試作オーブンは予熱温度180度に設定する。','試作オーブン'],
 ['backup','研究ノートの退避ファイルは毎週土曜に作る。','研究ノート退避'],
 ['trip','架空駅の集合時刻は午前9時15分。','架空駅集合時刻'],
 ['stock','試作ラインの保管箱は12個ある。','保管箱の在庫']]) ids[key]=(await capture(f,key,summary,title)).knowledge.knowledge_id;
// preserve the original benchmark's 111 records
for(let j=0;j<100;j++){const n=String(j).padStart(3,'0');f.know('knowledge:crowd:'+n,'設備点検 '+n,'設備点検 装置'+n+'の温度は'+(20+j)+'度。',{updated:j===0?'2026-01-01':stamp})}
for(let j=0;j<6;j++)f.know('knowledge:filler:'+j,'架空の他領域 '+j,'予備情報。');
f.lock();
const tests=[
 ['direct','低音楽器','guitar','低音楽器'],['direct','試作オーブン','oven','試作オーブン'],['direct','退避ファイル','backup','退避ファイル'],['direct','集合時刻','trip','集合時刻'],['direct','保管箱','stock','保管箱'],
 ['paraphrase','ベース','guitar','低音楽器'],['paraphrase','焼き物用加熱器','oven','試作オーブン'],['paraphrase','バックアップ','backup','退避ファイル'],['paraphrase','待ち合わせ時間','trip','集合時刻'],['paraphrase','ストック','stock','保管箱'],
 ['phrase','試作オーブン 180度','oven','試作オーブン'],['phrase','架空駅 午前9時15分','trip','架空駅'],
 ['crowd','設備点検','knowledge:crowd:000','装置000'],['crowd','装置000','knowledge:crowd:000','装置000']
];
let raw=0,afterRetry=0,extraCalls=0,totalBytes=0;
for(const [group,q,t,rewrite] of tests){
 const id=ids[t]??t,base=await f.packet({query:q}),found=hits(base,id);
 const candidate=(!found&&q!==rewrite)?await f.packet({query:rewrite}):null;
 raw+=Number(found); afterRetry+=Number(found||!!candidate&&hits(candidate,id));extraCalls+=candidate?candidate.queries:0;totalBytes+=bytes(base.result)+(candidate?bytes(candidate.result):0);
}
console.log('REGRESSION',JSON.stringify({records:f.s.prepare('SELECT COUNT(*) n FROM knowledge').get().n,cases:tests.length,raw,afterRetry,extraCalls,totalBytes,integrity:f.s.prepare('PRAGMA integrity_check').get().integrity_check}));
assert.equal(raw,6);assert.equal(afterRetry,14);f.s.close();
for(const n of [10,100,500]){
 const g=fixture(),anchor=g.know('k:anchor','紫色筐体の仕様','筐体の変更時に、依存する部品設計を確認する。'),ev=g.evidence('e:proof'),restrictedEv=g.evidence('e:secret','sensitive');
 for(let i=0;i<n-2;i++){const id=g.know('k:noise:'+String(i).padStart(4,'0'),'装飾候補 '+i,'共通の展示テーマだが部品設計ではない。');g.edge('r:noise:'+i,anchor,id,'related',{evidence:ev})}
 const valid1=g.know('k:gold-a','取付板の厚み','筐体寸法に依存するため、変更時に確認する。');
 const valid2=g.know('k:gold-b','固定ねじの長さ','筐体寸法に依存するため、変更時に確認する。');
 // meaningful edges late-added in the outgoing direction
 g.edge('r:gold-a',anchor,valid1,'depends_on',{evidence:ev});
 g.edge('r:gold-b',anchor,valid2,'depends_on',{evidence:ev});
 for(const [id,opts,ko] of [
 ['pending',{status:'candidate'},{}],
 ['hidden-source',{evidence:restrictedEv},{}],
 ['hidden-target',{}, {sensitivity:'sensitive'}],
 ['archived',{}, {status:'archived'}],
 ['weak',{basis:'inferred',confidence:'tentative'},{}],
 ['no-evidence',{evidence:null},{}]]){
  const k=g.know('k:'+id,'要確認の偽候補 '+id,'今回の目的には使用不可。',ko);
  g.edge('r:'+id,anchor,k,'depends_on',{evidence:ev,...opts});
 }
 g.lock();
 await assert.rejects(g.packet({target_id:anchor},'depends_on'),/Focused Relation/);
 await assert.rejects(g.packet({query:'紫色筐体',related:'one_hop'},'depends_on'),/Focused Relation/);
 await assert.rejects(g.packet({target_id:anchor, related:'one_hop',memory_view:'topic_brief'},'depends_on'),/Focused Relation/);
 await assert.rejects(g.packet({target_id:anchor,related:'one_hop'},'unrecognized'),/relation_type/);
 const base=await g.packet({target_id:anchor,related:'one_hop'});
 const proposal=await g.packet({target_id:anchor,related:'one_hop'},'depends_on');
 const idsOf=p=>p.result.knowledge.map(k=>k.knowledge_id);
 const baseIds=idsOf(base), propIds=idsOf(proposal), expected=[valid1,valid2], propRecall=expected.filter(x=>propIds.includes(x)).length;
 const unwanted=propIds.filter(x=>![anchor,...expected].includes(x));
 assert.equal(propRecall,2);assert.equal(proposal.result.bounds.relation_type,'depends_on');assert.equal(proposal.result.bounds.coverage,'selected_type_and_evidence_only');assert.equal(unwanted.length,0);assert.equal(proposal.queries,1);assert.ok(bytes(proposal.result)<=8192);
 const plans=g.plan(proposal),usingIndex=plans.some(x=>x.includes('idx_relations_focus_source'))&&plans.some(x=>x.includes('idx_relations_focus_target'));
 assert.ok(usingIndex);
 console.log('DENSE',JSON.stringify({nominalEdges:n,extraGuardCases:6,baselineRecall:expected.filter(x=>baseIds.includes(x)).length,proposedRecall:propRecall,baselineNoise:baseIds.filter(x=>![anchor,...expected].includes(x)).length,proposedNoise:unwanted.length,baselineQueries:base.queries,proposedQueries:proposal.queries,baseBytes:bytes(base.result),proposedBytes:bytes(proposal.result),usesIntentIndex:usingIndex,baseHasMore:base.result.bounds.has_more,proposedHasMore:proposal.result.bounds.has_more}));
 if(n===500)console.log('QUERY_PLAN',JSON.stringify(plans));
 g.s.close();
}
// Hard adversarial case: many equally strong same-type edges. A type filter can't know which is useful without a narrower target.
const g=fixture(),a=g.know('k:anchor','筐体仕様','架空筐体の全依存先'),ev=g.evidence('e:source');
for(let i=0;i<500;i++){const id=g.know('k:similar:'+String(i).padStart(3,'0'),'部品 '+i+' の仕様','同じ種類の依存先。');g.edge('r:similar:'+i,a,id,'depends_on',{evidence:ev})}
const gold=g.know('k:gold','防振ゴムの厚み','防振ゴムは厚さ3mm');g.edge('r:gold',a,gold,'depends_on',{evidence:ev});
g.lock();
const base=await g.packet({target_id:a,related:'one_hop'});
const proposed=await g.packet({target_id:a,related:'one_hop'},'depends_on');
const precise=await g.packet({query:'防振ゴム'});
assert.equal(hits(proposed,gold),false);assert.equal(hits(precise,gold),true);
console.log('HARD',JSON.stringify({edges:501,base: hits(base,gold),proposal:hits(proposed,gold),more:proposed.result.bounds.has_more,focusedSearch:hits(precise,gold),calls:proposed.queries+precise.queries}));
g.s.close();
// Verify the migration on a populated version-13 database without a row rewrite.
{
 const old=new DatabaseSync(':memory:');
 const migrationDir=join(root,'migrations');
 for(const n of readdirSync(migrationDir).filter(x=>x.endsWith('.sql') && !x.startsWith('0014_')).sort())old.exec(readFileSync(join(migrationDir,n),'utf8'));
 old.prepare("INSERT INTO knowledge(knowledge_id,kind,title,statement,status,content_hash,last_mutation_id,created_at,updated_at) VALUES(?,'fact',?,?,'active',?,?,?,?)").run('k:prior','Prior title','Prior fact','hash','mutation',stamp,stamp);
 const before=old.prepare('SELECT * FROM knowledge ORDER BY knowledge_id').all();
 const beforeChanges=old.prepare('SELECT total_changes() n').get().n;
 const sql=readFileSync(join(migrationDir,'0014_context_relation_focus.sql'),'utf8');
 old.exec(sql);old.exec(sql);
 assert.deepEqual(old.prepare('SELECT * FROM knowledge ORDER BY knowledge_id').all(),before);
 assert.equal(old.prepare('SELECT total_changes() n').get().n,beforeChanges);
 assert.equal(old.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='index' AND name LIKE 'idx_relations_focus_%'").get().n,2);
 assert.equal(old.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 console.log('MIGRATION',JSON.stringify({newIndexes:2,existingRowsPreserved:true,repeatSafe:true}));
 old.close();
}
