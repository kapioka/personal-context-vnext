import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import {readFileSync,readdirSync} from 'node:fs';import {getContextPacket} from '../src/context/service.js';
const t=d=>`2026-11-${String(d).padStart(2,'0')}T00:00:00.000Z`;
const fixture=()=>{const s=new DatabaseSync(':memory:');for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(n=>n.endsWith('.sql')).sort())s.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 let reads=0;const db={prepare(sql){assert.match(sql,/^\s*(WITH|SELECT)\b/);return{bind(...params){return{async all(){reads++;return{results:s.prepare(sql).all(Object.fromEntries(params.map((v,i)=>['?'+(i+1),v])))}}}}}}};
 const K=s.prepare("INSERT INTO knowledge(knowledge_id,kind,title,statement,scope_json,status,confidence,sensitivity,version,content_hash,last_mutation_id,created_at,updated_at) VALUES(?,'fact',?,?,? ,?,'high',?,?,?,?,?,?)");
 const R=s.prepare('INSERT INTO knowledge_revisions VALUES(?,?,?,?,?,?,?,?,?)');
 const E=s.prepare("INSERT INTO events(event_id,source_type,source_key,captured_at,summary,evidence_basis,status,sensitivity,content_hash,created_at,updated_at) VALUES(?,'test',?,?,'synthetic evidence','user_explicit','processed',?,?,?,?)");
 const S=s.prepare('INSERT INTO knowledge_sources VALUES(?,?,?,?)');
 function add(id,versions,opts={}){const latest=versions.at(-1);K.run(id,latest.title??id,latest.statement,JSON.stringify(latest.scope??{}),opts.status??latest.status??'active',opts.currentSensitivity??latest.sensitivity??'normal',versions.length,id,id,t(versions[0].recorded??1),t(latest.recorded??1));let prev=null;
 for(const [i,v] of versions.entries()){const e=`e:${id}:${i+1}`,at=t(v.recorded??1);if(!v.noEvidence){E.run(e,e,t(v.eventCaptured??v.recorded??1),v.eventSensitivity??'normal',e,at,t(v.eventUpdated??v.recorded??1));S.run(id,e,v.relation??'supports',t(v.linkCreated??v.recorded??1))}
 const snap={knowledge_id:id,kind:'fact',title:v.title??id,statement:v.statement,scope:v.scope??{},status:v.status??'active',confidence:'high',sensitivity:v.sensitivity??'normal',valid_from:v.valid_from??null,valid_to:v.valid_to??null,version:i+1,source_event_ids:v.noEvidence?[]:[e]};if(v.unknownSensitivity)delete snap.sensitivity;if(!v.noRevision)R.run(`rev:${id}:${i+1}`,id,i+1,prev?JSON.stringify(prev):null,JSON.stringify(snap),'synthetic','test',`m:${id}:${i+1}`,at);prev=snap}
 }
 async function packet(q,enabled=true){const start=reads;const p=await getContextPacket(db,{target_type:'knowledge',...q},{temporalRecallEnabled:enabled});return{p,calls:reads-start,ids:p.knowledge.map(x=>x.knowledge_id),statements:p.knowledge.map(x=>x.statement)}}return{s,add,packet,lock:()=>s.exec('PRAGMA query_only=ON')};};
test('explicit bitemporal lookup respects historical versions, validity, sources and current/old visibility',async()=>{const f=fixture();
 f.add('k:change',[{title:'架空装置の温度',statement:'基準30度',recorded:1},{title:'架空装置の温度',statement:'基準40度',recorded:15}]);
 f.add('k:valid',[{title:'架空作業条件',statement:'期間内だけ適用',recorded:1,valid_from:t(5),valid_to:t(20)}]);
 f.add('k:late',[{statement:'遡及記録',recorded:20,valid_from:t(1),valid_to:t(10)}]);
 f.add('k:old-secret',[{statement:'旧機密値',recorded:1,sensitivity:'restricted'},{statement:'公開値',recorded:10}]);
 f.add('k:later-secret',[{statement:'当初公開',recorded:1},{statement:'中間機密',recorded:10,sensitivity:'restricted'},{statement:'公開に戻る',recorded:20}]);
 f.add('k:current-secret',[{statement:'当初公開',recorded:1},{statement:'現在機密',recorded:10,sensitivity:'restricted'}]);
 f.add('k:archive',[{statement:'廃止対象',recorded:1}],{status:'archived'});
 f.add('k:deleted-evidence',[{statement:'根拠不明',recorded:1,noEvidence:true}]);
 f.add('k:no-revision',[{statement:'途中不明',recorded:1,noRevision:true},{statement:'後で修正',recorded:10}]);
 f.add('k:unknown-sensitivity',[{statement:'旧不明権限',recorded:1,unknownSensitivity:true},{statement:'現在公開',recorded:10}]);
 f.add('k:late-evidence',[{statement:'根拠があとで追加',recorded:1,eventCaptured:10,eventUpdated:10}]);
 f.add('k:changed-evidence',[{statement:'根拠変更',recorded:1,eventUpdated:10}]);
 f.add('k:hidden-event',[{statement:'根拠機密',recorded:1,eventSensitivity:'restricted'}]);
 f.add('k:nonsupport',[{statement:'反証のみ',recorded:1,relation:'contradicts'}]);
 f.add('k:later-link',[{statement:'紐付け未成立',recorded:1,linkCreated:10}]);
 f.add('k:candidate',[{statement:'未確定案',recorded:1,status:'candidate'}]);
 f.add('k:future',[{statement:'未来の計画',recorded:1,valid_from:t(25)}]);
 for(let i=0;i<400;i++)f.add(`k:noise:${i}`,[{title:'無関係な物品',statement:'予備情報',recorded:1}]);
 f.lock();const before=f.s.prepare('SELECT total_changes() n').get().n;
 const cases=[['k:change',10,10,'基準30度'],['k:change',20,20,'基準40度'],['k:change',10,20,'基準40度'],['k:valid',4,10,null],['k:valid',5,10,'期間内だけ適用'],['k:valid',19,20,'期間内だけ適用'],['k:valid',20,20,null],['k:late',5,5,null],['k:late',5,25,'遡及記録'],['k:late',11,25,null],['k:old-secret',5,5,null],['k:later-secret',5,5,null],['k:later-secret',15,15,null],['k:later-secret',25,25,'公開に戻る'],['k:current-secret',5,5,null],['k:archive',5,5,null],['k:deleted-evidence',5,5,null],['k:no-revision',15,15,null],['k:unknown-sensitivity',5,5,null],['k:late-evidence',5,5,null],['k:late-evidence',15,15,'根拠があとで追加'],['k:changed-evidence',5,5,null],['k:changed-evidence',15,15,'根拠変更'],['k:hidden-event',5,5,null],['k:nonsupport',5,5,null],['k:later-link',5,5,null],['k:later-link',15,15,'紐付け未成立'],['k:candidate',5,5,null],['k:future',5,5,null],['k:future',25,5,'未来の計画']];
 for(const [target_id,a,k,want] of cases){const x=await f.packet({target_id,as_of:t(a),known_at:t(k)});assert.deepEqual(x.statements,want?[want]:[],`${target_id} ${a}/${k}`);assert.equal(x.calls,1);assert.ok(Buffer.byteLength(JSON.stringify(x.p))<=8192);assert.ok(x.p.guidance.includes('not current instructions'))}
 const q=await f.packet({query:'架空装置',as_of:t(10)});assert.deepEqual(q.ids,['k:change']);assert.deepEqual(q.statements,['基準30度']);assert.equal(q.calls,1);
 const r=await f.packet({target_id:'k:old-secret',as_of:t(5),sensitivity:'restricted'});assert.deepEqual(r.statements,['旧機密値']);
 await assert.rejects(f.packet({target_id:'k:change',as_of:t(10)},false),/Temporal recall is disabled/);
 await assert.rejects(f.packet({target_id:'k:change',as_of:'2026-11-31T00:00:00Z'}),/invalid/);
 await assert.rejects(f.packet({target_id:'k:change',as_of:'2026-11-10'}),/explicit UTC/);
 await assert.rejects(f.packet({target_id:'k:change',as_of:t(10),related:'one_hop'}),/explicit instant/);
 assert.equal(f.s.prepare('SELECT total_changes() n').get().n,before);console.log(JSON.stringify({records:417,explicitCases:cases.length+2,negativeGuards:4,allPassed:true,writes:0}));f.s.close();});
