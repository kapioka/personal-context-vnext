// Letta-inspired candidate-only review. Never edit/merge/delete a Knowledge
// record or imply the records have interchangeable authority/provenance.
// Exact equality deliberately misses semantic duplicates rather than creating
// false positives. A current owner-backed statement and known scope are required.
export const duplicateReviewEnabled=(env,actor)=>env.CONTEXT_DUPLICATE_REVIEW_ENABLED==='true'&&typeof actor==='string'&&actor.startsWith('access:')&&!actor.endsWith(':unknown');
const groupCap=64, resultCap=5;
const supportedKinds="('fact','workflow','lesson','requirement')";
const eligible=(a)=>`${a}.kind IN ${supportedKinds} AND ${a}.status='active' AND ${a}.confidence IN ('high','confirmed') AND ${a}.sensitivity='normal'
 AND ${a}.superseded_by_id IS NULL
 AND json_type(${a}.scope_json)='object' AND EXISTS(SELECT 1 FROM json_each(${a}.scope_json))
 AND NOT EXISTS(SELECT 1 FROM json_each(${a}.scope_json) WHERE type<>'text' OR trim(value)='')
 AND (${a}.valid_from IS NULL OR julianday(${a}.valid_from)<=julianday('now')) AND (${a}.valid_to IS NULL OR julianday(${a}.valid_to)>julianday('now'))
 AND NOT EXISTS(SELECT 1 FROM knowledge_sources ks WHERE ks.knowledge_id=${a}.knowledge_id AND ks.relation='contradicts')
 AND NOT EXISTS(SELECT 1 FROM relations r WHERE r.relation_type='contradicts' AND r.status IN ('candidate','confirmed') AND ((r.source_type='knowledge' AND r.source_id=${a}.knowledge_id) OR (r.target_type='knowledge' AND r.target_id=${a}.knowledge_id)))`;
// A corrected statement must have new owner support at its last statement
// change; an older unrelated owner source is insufficient. Missing revisions
// default to unknown. Both focal and candidate use this same proof gate.
const ownerEvidence=(a)=>`SELECT e.event_id FROM knowledge_revisions r JOIN knowledge_sources s ON s.knowledge_id=${a}.knowledge_id JOIN events e ON e.event_id=s.event_id
 WHERE r.knowledge_id=${a}.knowledge_id AND r.revision_no=(SELECT revision_no FROM knowledge_revisions x WHERE x.knowledge_id=${a}.knowledge_id AND x.revision_no<=${a}.version AND (x.revision_no=1 OR json_extract(x.before_json,'$.statement') IS NOT json_extract(x.after_json,'$.statement')) ORDER BY x.revision_no DESC LIMIT 1)
 AND (SELECT count(*) FROM knowledge_revisions y WHERE y.knowledge_id=${a}.knowledge_id AND y.revision_no BETWEEN 1 AND ${a}.version)=${a}.version
 AND json_extract(r.after_json,'$.statement')=${a}.statement
 AND s.relation='supports' AND e.sensitivity='normal' AND e.status<>'archived' AND e.evidence_basis IN ('user_explicit','user_confirmed','user_authored')
 AND s.event_id IN (SELECT value FROM json_each(r.after_json,'$.source_event_ids'))
 AND (r.revision_no=1 OR s.event_id NOT IN (SELECT value FROM json_each(r.before_json,'$.source_event_ids'))) ORDER BY e.event_id LIMIT 1`;
const ownerProof=a=>`EXISTS(${ownerEvidence(a)})`;
export async function findDuplicateCandidates(db,focal){
 const empty={state:'candidate_only',items:[],has_more:false,group_cap:groupCap,limit:resultCap};
 // Block unknown purpose, negated/stopped/corrected or conflicting language.
 // The SQL additionally confirms exact current-row equality and owner evidence.
 if(focal.status!=='active'||focal.sensitivity!=='normal'||!['fact','workflow','lesson','requirement'].includes(focal.kind)||focal.statement_truncated||!focal.statement||/停止|廃止|終了|今後.*(?:利用しない|使わない)|取り消し|中止|見送り|禁止|不要|未確定|訂正|矛盾|否定|対象外|使わない|利用しない|not |never |cancel|discontinue/i.test(focal.title+" "+focal.statement))return empty;
 const result=await db.prepare(`WITH focal AS MATERIALIZED (
  SELECT f.* FROM knowledge f WHERE f.knowledge_id=?1 AND f.version=?2 AND ${eligible('f')} AND ${ownerProof('f')}
 ), same_text AS MATERIALIZED (
  SELECT k.* FROM knowledge k JOIN focal f ON k.title=f.title AND k.statement=f.statement AND k.scope_json=f.scope_json AND k.kind=f.kind
    AND k.valid_from IS f.valid_from AND k.valid_to IS f.valid_to
  WHERE k.knowledge_id<>f.knowledge_id AND ${eligible('k')}
  LIMIT ${groupCap+1}
 ), supported AS MATERIALIZED (SELECT k.knowledge_id,k.version,k.kind,k.updated_at,(${ownerEvidence('k')}) AS support_event_id FROM same_text k WHERE (SELECT count(*) FROM same_text)<=${groupCap}), matches AS MATERIALIZED (SELECT * FROM supported WHERE support_event_id IS NOT NULL
  ORDER BY updated_at DESC,knowledge_id LIMIT ${resultCap+1})
 SELECT (SELECT count(*) FROM same_text)>${groupCap} AS group_limited, json_group_array(json_object('knowledge_id',knowledge_id,'version',version,'kind',kind,'support_event_id',support_event_id)) AS items FROM matches`).bind(focal.knowledge_id,focal.version).all();
 const groupLimited=Boolean(result.results[0]?.group_limited),items=JSON.parse(result.results[0]?.items??'[]');
 return {...empty,items:items.slice(0,resultCap).map(x=>({...x,basis:'same_exact_statement_scope_kind_validity_owner_evidence'})),has_more:groupLimited||items.length>resultCap,...(groupLimited?{group_limited:true}:{} )};
}
