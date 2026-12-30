import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {coverageSql,CONNECTION_DUE_SQL,CONNECTION_ELIGIBLE_SQL} from '../src/inspection/service.js';
// Fixed baseline from the former inspection aggregation; actual selection
// still uses CONNECTION_DUE_SQL to protect atomic review claims.
const parked=`(SELECT count(*) FROM (SELECT r.outcome,r.created_at FROM knowledge_connection_review_history r WHERE r.knowledge_id=k.knowledge_id AND r.knowledge_version=k.version ORDER BY r.created_at DESC,r.request_id DESC LIMIT 3) recent WHERE recent.outcome='deferred' AND NOT EXISTS (SELECT 1 FROM knowledge_sources ks WHERE ks.knowledge_id=k.knowledge_id AND ks.created_at>recent.created_at))=3`;
const before=`WITH ranked AS (SELECT *,row_number() OVER (PARTITION BY knowledge_id ORDER BY created_at DESC,request_id DESC) AS position FROM knowledge_connection_review_history),coverage AS (SELECT k.knowledge_id,k.title,k.version,k.sensitivity,k.created_at,k.updated_at,r.review_day,r.outcome,substr(r.reason,1,200) AS reason,r.created_at AS reviewed_at,CASE WHEN r.knowledge_version=k.version AND NOT EXISTS(SELECT 1 FROM knowledge_sources ks WHERE ks.knowledge_id=k.knowledge_id AND ks.created_at>r.created_at) THEN 1 ELSE 0 END AS current_reviewed,CASE WHEN ${CONNECTION_DUE_SQL} THEN 1 ELSE 0 END AS due,CASE WHEN ${parked} THEN 1 ELSE 0 END AS parked_deferred,(SELECT count(*) FROM knowledge_connection_review_history d WHERE d.knowledge_id=k.knowledge_id AND d.knowledge_version=k.version AND d.outcome='deferred') AS deferred_count FROM knowledge k LEFT JOIN ranked r ON r.knowledge_id=k.knowledge_id AND r.position=1 WHERE ${CONNECTION_ELIGIBLE_SQL})`;
const stamp=d=>`2026-12-${String(d).padStart(2,'0')}T00:00:00.000Z`;
test('single-pass inspection coverage has identical full rows across mixed history, current and old revisions, sources, and date boundaries',()=>{
 const s=new DatabaseSync(':memory:');try{
 for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())s.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 s.prepare("INSERT INTO knowledge_maintenance_plans VALUES('plan:synthetic','test','fp','hash','[]','{}','2099-01-01',0,'approved','2026-12-01')").run();
 for(let i=0;i<401;i++){
  const k='knowledge:cost:'+i,version=i%5===0?2:1;
  s.prepare("INSERT INTO knowledge(knowledge_id,kind,title,statement,status,sensitivity,version,content_hash,last_mutation_id,created_at,updated_at) VALUES(?,'fact',?,'Synthetic',?,?,?,?,?,?,?)").run(k,k,i%17===0?'archived':i%11===0?'candidate':'active',i%19===0?'restricted':i%13===0?'sensitive':'normal',version,k,k,stamp(1),stamp(i%28+1));
  if(i%9===0)continue;
  const e='event:cost:'+i;s.prepare("INSERT INTO events(event_id,source_type,source_key,captured_at,summary,evidence_basis,status,sensitivity,content_hash,created_at,updated_at) VALUES(?,'test',?,?,'synthetic','user_explicit','processed','normal',?,?,?)").run(e,e,stamp(1),e,stamp(1),stamp(1));
  s.prepare("INSERT INTO knowledge_sources VALUES(?,?,'supports',?)").run(k,e,stamp(i%4===0?29:1));
  for(let j=0;j<5;j++){
   const r='request:cost:'+i+':'+j,rd=stamp(2+j*5).slice(0,10),ver=version===2&&j<2?1:version,outcome=i%7===0?'deferred':j%3===0?'related':'no_relation',created=stamp(2+j*5);
   s.prepare("INSERT INTO knowledge_connection_requests VALUES(?,'test','fp','{}',?)").run(r,created);
   if(j%2===0)s.prepare("INSERT INTO knowledge_connection_reviews VALUES(?,?,?,?,?,'synthetic','{}',?)").run(r,k,ver,rd,outcome,created);
   else s.prepare("INSERT INTO knowledge_maintenance_reviews VALUES(?,?,?,?,?,'synthetic','{}',?,'plan:synthetic')").run(r,k,ver,rd,outcome,created);
  }
 }
 const changes=s.prepare('SELECT total_changes() n').get().n;s.exec('PRAGMA query_only=ON');
 for(const day of ['2026-12-01','2026-12-12','2026-12-20','2026-12-30','2027-01-30']){
  const tail=' SELECT * FROM coverage ORDER BY knowledge_id';const a=s.prepare(before+tail).all({'?1':day}),b=s.prepare(coverageSql+tail).all({'?1':day});assert.deepEqual(b,a);
  assert.ok(b.length>350);assert.ok(b.some(x=>x.sensitivity==='sensitive'));assert.ok(b.every(x=>x.sensitivity!=='restricted'));
  const dueIds=s.prepare(`SELECT knowledge_id FROM knowledge k WHERE ${CONNECTION_ELIGIBLE_SQL} AND ${CONNECTION_DUE_SQL} ORDER BY knowledge_id`).all({'?1':day}).map(x=>x.knowledge_id);assert.deepEqual(b.filter(x=>x.due===1).map(x=>x.knowledge_id),dueIds);
  const page=' SELECT * FROM coverage WHERE current_reviewed=0 OR due=1 OR outcome=\'deferred\' ORDER BY current_reviewed ASC,coalesce(review_day,\'\') ASC,created_at ASC,knowledge_id ASC LIMIT 20 OFFSET 10';assert.deepEqual(s.prepare(coverageSql+page).all({'?1':day}),s.prepare(before+page).all({'?1':day}));
 }
 assert.equal(s.prepare('SELECT total_changes() n').get().n,changes);assert.equal(s.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 }finally{s.close()}
});
