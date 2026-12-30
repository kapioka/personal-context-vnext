import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync} from 'node:fs';
import {getContextPacket} from '../src/context/service.js';
import {recallPlan} from '../src/context/recall-fallback.js';
const stamp='2026-01-01T00:00:00Z';
function fixture() {
  const s=new DatabaseSync(':memory:');
  const dir=new URL('../migrations/',import.meta.url);
  for (const name of readdirSync(dir).filter(x=>x.endsWith('.sql')).sort()) s.exec(readFileSync(new URL(name,dir),'utf8'));
  const add=(id,title,statement,{status='active',sensitivity='normal',valid_from=null,valid_to=null,confidence='confirmed',updated=stamp}={})=>s.prepare(`INSERT INTO knowledge(knowledge_id,kind,title,statement,status,sensitivity,valid_from,valid_to,confidence,content_hash,last_mutation_id,created_at,updated_at) VALUES(?,'fact',?,?,?,?,?,?,?,?,?,?,?)`).run(id,title,statement,status,sensitivity,valid_from,valid_to,confidence,id,id,stamp,updated);
  let queries=0;
  const db={prepare(sql){assert.match(sql,/^\s*(WITH|SELECT)\b/i);return{bind(...values){return{async all(){queries++;return{results:s.prepare(sql).all(Object.fromEntries(values.map((v,i)=>['?'+(i+1),v])))}}}}}}};
  const packet=async(query,enabled,extra={})=>{const start=queries;const p=await getContextPacket(db,{target_type:'knowledge',query,...extra},{lexicalRecallEnabled:enabled,relatedKnowledgeEnabled:true});return {p,ids:p.knowledge.map(x=>x.knowledge_id),calls:queries-start,bytes:Buffer.byteLength(JSON.stringify(p))}};
  return{add,s,packet,lock:()=>s.exec('PRAGMA query_only=ON')};
}
const examples=[
 ['a','試作オーブン','予熱温度は180度に設定する。'],
 ['b','架空駅集合時刻','月曜の午前9時15分に集合する。'],
 ['c','研究ノート退避','退避ファイルは毎週土曜日に作成する。'],
 ['d','倉庫保管箱在庫管理','保管箱の在庫は12個。毎週確認する。'],
 ['e','試験機械冷却装置','冷却装置の水温を記録する。'],
 ['f','顧客納品書照合','出荷指示と納品書を比較する。'],
 ['g','北部公園整備計画','桜の植樹は11月に実施予定。'],
 ['h','紫色筐体部品設計','固定ねじ長さは3mm。'],
 ['i','LAN-1234接続試験','認証方式は鍵。'],
 ['j','試験用定期点検手順','点検表の項目を確認する。'],
 ['k','赤色光学測定装置','測定精度は0.5mm。'],
 ['l','公開用文書作成','最終確認後に公開する。'],
 ['m','試験環境用共有書庫','設計資料を保存する。'],
 ['n','月次点検温度記録','室温をログへ転記する。'],
 ['o','低音楽器練習','月曜の低音楽器の練習は20分。'],
];
// Labels set before running comparisons. Include genuinely semantic misses,
// polarity, identifiers, impossible questions, and same-topic distractors.
const cases=[
 ['exact','試作オーブン',['a']],['exact','架空駅集合時刻',['b']],['exact','退避ファイル',['c']],['exact','LAN-1234',['i']],
 ['split','試作オーブン 180度',['a']],['split','架空駅 午前9時15分',['b']],['split','研究ノート 土曜日',['c']],['split','保管箱 12個',['d']],['split','冷却装置 水温',['e']],['split','納品書 出荷指示',['f']],['split','北部公園 植樹',['g']],['split','紫色筐体 3mm',['h']],['split','光学測定 0.5mm',['k']],
 ['variant','倉庫の保管箱在庫管理',['d']],['variant','試験機械の冷却装置',['e']],['variant','北部公園の整備計画',['g']],['variant','試験用の定期点検手順',['j']],['variant','月次点検の温度記録',['n']],
 ['semantic','バックアップ',['c']],['semantic','ベース',['o']],['semantic','待ち合わせ時間',['b']],
 ['negative','火星探査旅行計画',[]],['negative','試作オーブン 250度',[]],['negative','LAN-1235',[]],['negative','倉庫保管箱在庫管理禁止',[]],['negative','低音楽器練習なし',[]],['negative','存在しない電子顕微鏡',[]],['negative','顧客納品書照合中止',[]],['negative','無関係 オーブン',[]],['negative','青色光学測定装置',[]],['negative','北部公園の閉鎖計画',[]],['negative','LAN-123 接続試験',[]],['negative','保管箱 2個',[]],
];
test('fixed benchmark: exact, multi-term, Japanese variants, semantic misses, refusal',async()=>{
 const f=fixture();for(const r of examples)f.add(...r);
 for(let i=0;i<400;i++)f.add('noise:'+i,`設備点検 ${i}`,`${i}号装置の温度と設定を確認する。`);
 const report={};let oldBytes=0,newBytes=0,oldCalls=0,newCalls=0;
 f.lock();for(const [kind,q,want] of cases){const old=await f.packet(q,false),next=await f.packet(q,true);const tally=report[kind]??={n:0,before:0,after:0,noiseBefore:0,noiseAfter:0};tally.n++;const correct=x=>want.length?want.every(id=>x.ids.includes(id)):!x.ids.length;tally.before+=Number(correct(old));tally.after+=Number(correct(next));tally.noiseBefore+=old.ids.filter(id=>!want.includes(id)).length;tally.noiseAfter+=next.ids.filter(id=>!want.includes(id)).length;oldBytes+=old.bytes;newBytes+=next.bytes;oldCalls+=old.calls;newCalls+=next.calls;assert.ok(next.calls<=2);assert.ok(next.bytes<=8192);if(kind==='exact')assert.deepEqual(next.ids,old.ids);console.log('CASE',kind,q,old.ids,next.ids);}
 console.log('BENCH',JSON.stringify({report,oldCalls,newCalls,oldBytes,newBytes}));
 assert.equal(report.exact.after,report.exact.n);assert.equal(report.split.after,report.split.n);assert.equal(report.negative.after,report.negative.n);assert.ok(report.variant.after>report.variant.before);assert.equal(report.semantic.after,report.semantic.before);assert.equal(f.s.prepare('PRAGMA integrity_check').get().integrity_check,'ok');f.s.close();
});
test('fallback never reads hidden or historical rows, does not promote candidates, obeys packet limit',async()=>{
 const f=fixture();for(const [id,o] of [['allowed',{}],['secret',{sensitivity:'restricted'}],['sensitive',{sensitivity:'sensitive'}],['old',{status:'superseded'}],['archived',{status:'archived'}],['expired',{valid_to:'2020-01-01'}],['future',{valid_from:'2099-01-01'}],['candidate',{status:'candidate',confidence:'tentative'}]])f.add(id,'青色観測装置','温度22度',o);
 for(let i=0;i<20;i++)f.add('long:'+i,`青色観測装置 ${i}`,'温度22度'+('長文'.repeat(400)));
 // Test current revision and visible authority as returned by the unchanged hydrator.
 f.lock();const r=await f.packet('青色観測装置 22度',true);assert.ok(r.ids.includes('allowed'));assert.ok(r.ids.every(x=>!['secret','sensitive','old','archived','expired','future'].includes(x)));assert.ok(r.bytes<=8192);assert.ok(r.p.bounds.has_more);const restricted=await f.packet('青色観測装置 22度',true,{sensitivity:'restricted'});assert.ok(restricted.ids.includes('allowed'));const candidate=await f.packet('青色観測装置',true,{target_id:'candidate'});assert.equal(candidate.p.knowledge[0].status,'candidate');assert.equal(candidate.p.knowledge[0].confidence,'tentative');assert.equal(candidate.calls,1);const low=await f.packet('青色観測装置 22度',true,{mode:'low_load'});assert.ok(low.ids.length<=3);assert.ok(low.bytes<=8192);assert.equal(low.calls,2);
 const related=await f.packet('青色観測装置 22度',true,{related:'one_hop'});assert.deepEqual(related.ids,[]);assert.equal(related.calls,1);f.s.close();
});
test('corpus cap and unsupported inputs fail closed; no runaway term expansion',async()=>{
 const f=fixture();f.add('target','青色観測装置','温度22度');for(let i=0;i<2000;i++)f.add('crowd:'+i,'他の設備','無関係');f.lock();const r=await f.packet('青色観測装置 22度',true);assert.deepEqual(r.ids,[]);assert.equal(r.calls,2);assert.ok(r.p.guidance.includes('2000'));assert.deepEqual((await f.packet('青色観測装置',true)).ids,['target']);assert.equal(recallPlan('a'.repeat(150)),null);assert.equal(recallPlan('設計'.repeat(100)),null);assert.equal(recallPlan('日本語の設定禁止'),null);for(const q of ["' OR 1=1 --",'"*"','% _']){const r=await f.packet(q,true);assert.deepEqual(r.ids,[]);}f.s.close();
});

test('separate holdout corpus: crowded topic, changed status, similar identifiers, and hard semantic limits',async()=>{
 const f=fixture();
 const records=[['g:one','月面標本保管棚','標本の収納数は24個。'],['g:two','月面標本保管棚','標本の収納数は124個。'],['g:three','緑色撮影装置','焦点距離は35mm。'],['g:four','緑色撮影装置','焦点距離は135mm。'],['g:five','QZ-88計測器','毎週水曜点検。'],['g:six','QZ-880計測器','毎週水曜点検。'],['g:seven','東棟会議室照明設備','点灯時間を記録。'],['g:eight','西棟会議室照明設備','点灯時間を記録。'],['g:nine','水循環ポンプ整備','軸の摩耗を整備記録に記載。'],['g:ten','映像記録媒体保全','金曜日に複製する。'],['g:eleven','試験金属箔の必要量','ローラー幅を記録する。']];
 for(const r of records)f.add(...r);for(let i=0;i<500;i++)f.add('hold:'+i,'点検用の照明設備 '+i,'通常の点灯時間と状態を記録。');
 const queries=[['月面標本保管棚 24個',['g:one']],['緑色撮影装置 35mm',['g:three']],['QZ-88 水曜',['g:five']],['東棟の会議室照明設備',['g:seven']],['水循環ポンプ 摩耗',['g:nine']],['映像記録媒体 金曜日',['g:ten']],['QZ-8 水曜',[]],['南棟の会議室照明設備',[]],['緑色撮影装置 5mm',[]],['月面標本保管棚 4個',[]],['バックアップ 媒体',['g:ten']],['ポンプの摩耗防止計画',['g:nine']],['試験金属 箔 必要量',['g:eleven']],['緑色撮影装置 度',[]]];
 let positive=0,oldHit=0,newHit=0,negative=0,noisy=0;f.lock();
 for(const [q,want] of queries){const a=await f.packet(q,false),b=await f.packet(q,true);if(want.length){positive++;oldHit+=Number(want.every(id=>a.ids.includes(id)));newHit+=Number(want.every(id=>b.ids.includes(id)));}else{negative++;assert.deepEqual(b.ids,[]);}noisy+=b.ids.filter(id=>!want.includes(id)).length;}
 console.log('HOLDOUT',JSON.stringify({positive,oldHit,newHit,negative,noisy}));assert.equal(newHit,7);assert.equal(noisy,0);f.s.close();
});
