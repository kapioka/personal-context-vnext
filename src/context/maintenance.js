import {reviewDay} from '../domain/time.js';
import {nowIso,sha256Hex,stableJson} from '../domain/utils.js';
import {prepareRelationCreation} from '../domain/relations.js';

// Deterministic short suggestions from retained relationship evidence, no new LLM,
// no event receipts, no Decision promotion, no new notification channel.
export async function runCognitiveMaintenance(env,at=nowIso()) {
  if(env.WORK_ITEMS_ENABLED!=='true')return {status:'disabled'};
  const db=env.DB,day=reviewDay(at);
  const rows=(await db.prepare(`SELECT r.relation_id,r.version,r.relation_type,r.basis,a.title AS left_title,b.title AS right_title,
    a.knowledge_id AS left_id,a.version AS left_version,b.knowledge_id AS right_id,b.version AS right_version
    FROM relations r JOIN knowledge a ON r.source_type='knowledge' AND a.knowledge_id=r.source_id
    JOIN knowledge b ON r.target_type='knowledge' AND b.knowledge_id=r.target_id
    WHERE r.status IN ('candidate','confirmed') AND a.status IN ('active','candidate','needs_review') AND b.status IN ('active','candidate','needs_review')
    AND a.sensitivity='normal' AND b.sensitivity='normal' AND r.sensitivity='normal'
    AND NOT EXISTS(SELECT 1 FROM cognitive_notices n WHERE n.relation_id=r.relation_id AND n.relation_version=r.version)
    ORDER BY r.updated_at DESC,r.relation_id ASC LIMIT 2`).all()).results??[];
  for(const r of rows)await db.prepare(`INSERT OR IGNORE INTO cognitive_notices SELECT ?1,?2,?3,?4,?5,?6,?7,?8
    WHERE (SELECT count(*) FROM cognitive_notices WHERE notice_day=?2)<2`)
    .bind(`notice:${r.relation_id}:${r.version}`,day,r.relation_id,r.version,`${r.left_title.slice(0,100)} ↔ ${r.right_title.slice(0,100)} (${r.relation_type})`,r.basis==='inferred'?'assistant_inference':'tool_verified',at,
      stableJson({[r.left_id]:r.left_version,[r.right_id]:r.right_version})).run();
  await proposeLexicalConnections(db,day,at);
  // A pending reflection completes only after an actual full source read shows closed.
  await db.prepare(`UPDATE external_reflection_outbox SET status='observed',observed_at=?1 WHERE status='pending' AND EXISTS(
    SELECT 1 FROM engineering_issue_cache c JOIN engineering_issue_sync s ON s.repository=c.repository AND s.generation=c.generation
    WHERE c.repository=external_reflection_outbox.repository AND c.issue_id=external_reflection_outbox.issue_id
    AND c.state='closed' AND c.availability='available' AND s.last_success_at>=external_reflection_outbox.created_at)`).bind(at).run();
  return {status:'ok',day};
}

async function proposeLexicalConnections(db,day,at) {
  if((await db.prepare('SELECT count(*) n FROM cognitive_notices WHERE notice_day=?1').bind(day).first()).n>=2)return;
  // Bounded current corpus, retained sources, lexical cues only. Absence of a cue
  // does not claim absence of semantic connections elsewhere in the knowledge.
  const corpus=(await db.prepare(`SELECT k.knowledge_id,k.title,k.version,min(ks.event_id) AS event_id FROM knowledge k
    JOIN knowledge_sources ks ON ks.knowledge_id=k.knowledge_id JOIN events e ON e.event_id=ks.event_id
    WHERE k.status IN ('active','candidate','needs_review') AND k.sensitivity='normal' AND e.sensitivity='normal'
    GROUP BY k.knowledge_id ORDER BY k.updated_at DESC,k.knowledge_id LIMIT 24`).all()).results??[];
  const tokens=title=>new Set((title.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu)??[]).filter(t=>!['personal','context','state','task','the','and'].includes(t)));
  const ids=JSON.stringify(corpus.map(k=>k.knowledge_id));
  const existing=(await db.prepare(`SELECT source_id,target_id FROM relations WHERE source_type='knowledge' AND target_type='knowledge'
    AND source_id IN (SELECT value FROM json_each(?1)) AND target_id IN (SELECT value FROM json_each(?1))`).bind(ids).all()).results??[];
  const known=new Set(existing.map(r=>stableJson([r.source_id,r.target_id].sort())));
  let remaining=2-(await db.prepare('SELECT count(*) n FROM cognitive_notices WHERE notice_day=?1').bind(day).first()).n;
  for(let i=0;i<corpus.length;i++)for(let j=i+1;j<corpus.length;j++) {
    if(remaining<=0)return;
    const a=corpus[i],b=corpus[j],shared=[...tokens(a.title)].find(t=>tokens(b.title).has(t));if(!shared)continue;
    const pair=[a.knowledge_id,b.knowledge_id].sort();if(known.has(stableJson(pair)))continue;
    const id='relation:notice:'+await sha256Hex(stableJson(pair));
    const prepared=await prepareRelationCreation(db,{relation_id:id,source_type:'knowledge',source_id:pair[0],target_type:'knowledge',target_id:pair[1],relation_type:'related',basis:'inferred',confidence:'tentative',status:'candidate',evidence_event_id:a.event_id,sensitivity:'normal'});
    if(prepared.existing)continue;
    try{await db.batch([
      db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?1,CASE WHEN
        EXISTS(SELECT 1 FROM knowledge WHERE knowledge_id=?2 AND version=?3 AND sensitivity='normal' AND status IN ('active','candidate','needs_review'))
        AND EXISTS(SELECT 1 FROM knowledge WHERE knowledge_id=?4 AND version=?5 AND sensitivity='normal' AND status IN ('active','candidate','needs_review'))
        AND (SELECT count(*) FROM cognitive_notices WHERE notice_day=?6)<2 THEN 1 ELSE 0 END`)
        .bind(`notice-guard:${crypto.randomUUID()}`,a.knowledge_id,a.version,b.knowledge_id,b.version,day),prepared.statement,
      db.prepare('INSERT INTO cognitive_notices VALUES(?1,?2,?3,1,?4,\'assistant_inference\',?5,?6)')
        .bind(`notice:${id}:1`,day,id,`「${shared}」が共通: ${a.title.slice(0,90)} ↔ ${b.title.slice(0,90)}（関連候補・未確認）`,at,stableJson({[a.knowledge_id]:a.version,[b.knowledge_id]:b.version}))
    ]);remaining--;known.add(stableJson(pair));}catch(error){
      if(await db.prepare('SELECT relation_id FROM relations WHERE relation_id=?1').bind(id).first())continue;
      if((await db.prepare('SELECT count(*) n FROM cognitive_notices WHERE notice_day=?1').bind(day).first()).n>=2)return;
      throw error;
    }
  }
}

export async function cognitiveFindings(db,at=nowIso()) {
  // Older compatible deployments have no extension. A missing table is detected
  // explicitly, rather than hiding arbitrary SQL/storage failures.
  if(!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='external_reflection_outbox'").first())return [];
  const result=await db.batch([
    db.prepare("SELECT count(*) AS n FROM external_reflection_outbox o JOIN tasks t ON t.task_id=o.task_id WHERE o.status='pending' AND t.sensitivity='normal'"),
    db.prepare(`SELECT count(*) AS n FROM relations r JOIN knowledge a ON r.source_type='knowledge' AND a.knowledge_id=r.source_id
      JOIN knowledge b ON r.target_type='knowledge' AND b.knowledge_id=r.target_id
      WHERE r.relation_type='contradicts' AND r.status IN ('candidate','confirmed') AND a.status='active' AND b.status='active'
      AND a.sensitivity='normal' AND b.sensitivity='normal' AND r.sensitivity='normal'`),
    db.prepare(`SELECT count(*) AS n FROM work_item_links l JOIN tasks t ON
      ((l.left_type='task' AND l.left_id=t.task_id) OR (l.right_type='task' AND l.right_id=t.task_id))
      JOIN engineering_issue_cache c ON ((l.left_type='github_issue' AND l.left_id=c.issue_id) OR (l.right_type='github_issue' AND l.right_id=c.issue_id))
      JOIN engineering_issue_sync s ON s.repository=c.repository AND s.generation=c.generation
      WHERE l.active=1 AND l.relation='same_case' AND t.sensitivity='normal' AND c.availability='available'
      AND ((t.status IN ('done','cancelled','archived') AND c.state='open') OR (t.status IN ('open','in_progress','blocked','deferred') AND c.state='closed'))`),
    db.prepare("SELECT count(*) AS n FROM engineering_issue_sync WHERE status<>'complete' OR last_success_at IS NULL OR last_success_at<?1")
      .bind(new Date(Date.parse(at)-7200000).toISOString()),
    db.prepare("SELECT count(*) AS n FROM system_component_status WHERE component='cognitive_maintenance' AND status='failed'")
  ]);
  const codes=[['reflection_pending','外部への反映が確認待ち'],['knowledge_contradiction','有効な知識の矛盾候補'],['work_state_mismatch','同じ案件の元状態が不一致'],['engineering_sync','GitHub取得が未完了・失敗・古い'],['cognitive_maintenance','気づき・反映点検の保存が失敗']];
  return codes.flatMap(([code,title],i)=>Number(result[i].results?.[0]?.n)?[{issue_id:`inspection:${code}`,code,title,detail:{count:Number(result[i].results[0].n),advisory:true}}]:[]);
}

export async function listCognitiveNotices(db) {
  return (await db.prepare(`SELECT n.* FROM cognitive_notices n JOIN relations r ON r.relation_id=n.relation_id AND r.version=n.relation_version
    JOIN knowledge a ON r.source_type='knowledge' AND a.knowledge_id=r.source_id JOIN knowledge b ON r.target_type='knowledge' AND b.knowledge_id=r.target_id
    WHERE r.status IN ('candidate','confirmed') AND a.sensitivity='normal' AND b.sensitivity='normal' AND r.sensitivity='normal'
    AND a.status IN ('active','candidate','needs_review') AND b.status IN ('active','candidate','needs_review')
    AND json_extract(n.source_refs_json,'$."' || a.knowledge_id || '"')=a.version
    AND json_extract(n.source_refs_json,'$."' || b.knowledge_id || '"')=b.version
    ORDER BY n.created_at DESC,n.notice_id DESC LIMIT 2`).all()).results??[];
}
