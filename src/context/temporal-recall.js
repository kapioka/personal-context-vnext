import { DomainError } from '../domain/errors.js';
import { nowIso, requireEnum, requireStableId, requireText } from '../domain/utils.js';
import { SENSITIVITIES } from '../domain/constants.js';
const RANK={normal:0,sensitive:1,restricted:2};
const cap=2000, revisionCap=64, candidateCap=25;
export const temporalRecallEnabled=(env,actor)=>env.CONTEXT_TEMPORAL_RECALL_ENABLED==='true'&&typeof actor==='string'&&(actor.startsWith('access:')||actor.startsWith('access-mcp:'))&&!actor.endsWith(':unknown');
const rank=x=>`CASE ${x} WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 WHEN 'restricted' THEN 2 ELSE 99 END`;
const fail=(message)=>{throw new DomainError('validation_error',message,400)};
function instant(value,name){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))fail(`${name} must be an explicit UTC instant`);
 const ms=Date.parse(value);if(!Number.isFinite(ms))fail(`${name} is invalid`);
 const fixed=new Date(ms).toISOString();const normalized=value.includes('.')?value:value.replace(/Z$/u,'.000Z');if(fixed!==normalized)fail(`${name} is invalid`);return fixed;
}
// Read only explicitly requested historic versions. Never return a raw snapshot,
// and never infer historical visibility from the current row alone. Archived,
// missing revision history, later visibility tightening, missing supporting
// evidence, and unknown source timestamps all abstain. No guessed time parsing.
export async function temporalRecall(db,input){
 const asOf=instant(input.as_of,'as_of'),knownAt=instant(input.known_at??input.as_of,'known_at');
 if(Date.parse(knownAt)>Date.now())fail('known_at may not be in the future');
 const id=input.target_id?requireStableId(input.target_id,'target_id'):null;
 const query=input.query?requireText(input.query,'query',{max:200}):null;
 if(Boolean(id)===Boolean(query))fail('Temporal recall requires exactly one Knowledge ID or query');
 if(query&&Array.from(query).length<2)fail('Temporal query requires two or more characters');
 const sensitivity=requireEnum(input.sensitivity??'normal','sensitivity',SENSITIVITIES);
 const mode=requireEnum(input.mode??'normal','mode',['normal','low_load']),limit=mode==='low_load'?3:8;
 const result=await db.prepare(`WITH current_candidates AS MATERIALIZED (
   SELECT knowledge_id,version,sensitivity FROM knowledge
   WHERE ${rank('sensitivity')}<=?1 AND status<>'archived'
     AND ${id?'knowledge_id=?2':'?2 IS NULL'} AND julianday(created_at)<=julianday(?4)
   LIMIT ${cap+1}
 ), snapshots AS MATERIALIZED (
   SELECT k.knowledge_id,k.version,r.revision_no,r.created_at,r.after_json
   FROM current_candidates k JOIN knowledge_revisions r ON r.knowledge_id=k.knowledge_id
     AND r.revision_no=(SELECT revision_no FROM knowledge_revisions WHERE knowledge_id=k.knowledge_id
       AND julianday(created_at)<=julianday(?4) ORDER BY revision_no DESC LIMIT 1)
   WHERE (SELECT count(*) FROM current_candidates)<=${cap}
     AND (?5 IS NULL OR instr(lower(json_extract(r.after_json,'$.title')),lower(?5))>0 OR instr(lower(json_extract(r.after_json,'$.statement')),lower(?5))>0)
 ), chosen AS MATERIALIZED (
   SELECT k.knowledge_id,k.version AS current_version,k.revision_no,k.created_at AS recorded_at,k.after_json AS snapshot
   FROM snapshots k WHERE 1=1
     AND k.revision_no<=k.version AND k.version<=${revisionCap}
     AND json_extract(k.after_json,'$.knowledge_id')=k.knowledge_id
     AND json_extract(k.after_json,'$.version')=k.revision_no
     AND ${rank("json_extract(k.after_json,'$.sensitivity')")}<=?1
     AND json_extract(k.after_json,'$.status')='active'
     AND (json_type(k.after_json,'$.valid_from')='null' OR julianday(json_extract(k.after_json,'$.valid_from'))<=julianday(?3))
     AND (json_type(k.after_json,'$.valid_to')='null' OR julianday(json_extract(k.after_json,'$.valid_to'))>julianday(?3))
     AND json_type(k.after_json,'$.title')='text' AND json_type(k.after_json,'$.statement')='text'
     AND json_type(k.after_json,'$.scope')='object' AND json_type(k.after_json,'$.source_event_ids')='array'
     AND NOT EXISTS(SELECT 1 FROM knowledge_revisions x WHERE x.knowledge_id=k.knowledge_id
       AND x.revision_no BETWEEN k.revision_no AND k.version AND ${rank("json_extract(x.after_json,'$.sensitivity')")}>?1)
     AND (SELECT count(*) FROM knowledge_revisions x WHERE x.knowledge_id=k.knowledge_id AND x.revision_no BETWEEN 1 AND k.version)=k.version
     AND NOT EXISTS(SELECT 1 FROM knowledge_revisions x JOIN knowledge_revisions y ON y.knowledge_id=x.knowledge_id AND y.revision_no=x.revision_no+1
       WHERE x.knowledge_id=k.knowledge_id AND (julianday(x.created_at) IS NULL OR julianday(y.created_at) IS NULL OR julianday(x.created_at)>julianday(y.created_at)))
   ORDER BY recorded_at DESC,k.knowledge_id LIMIT ${candidateCap+1}
 ), supported AS MATERIALIZED (
 SELECT c.*, (SELECT json_group_array(json_object('event_id',event_id,'evidence_basis',evidence_basis,'relation','supports')) FROM (
   SELECT e.event_id,e.evidence_basis FROM knowledge_sources ks JOIN events e ON e.event_id=ks.event_id
   WHERE ks.knowledge_id=c.knowledge_id AND ks.relation='supports'
     AND ks.event_id IN (SELECT value FROM json_each(c.snapshot,'$.source_event_ids'))
     AND ${rank('e.sensitivity')}<=?1 AND e.status<>'archived'
     AND julianday(ks.created_at)<=julianday(?4) AND julianday(e.captured_at)<=julianday(?4)
     AND julianday(e.updated_at)<=julianday(?4)
     AND (e.occurred_at IS NULL OR julianday(e.occurred_at)<=julianday(?4))
   ORDER BY e.event_id LIMIT 5)) AS evidence
 FROM (SELECT * FROM chosen ORDER BY recorded_at DESC,knowledge_id LIMIT ${candidateCap}) c
 ), visible AS MATERIALIZED (SELECT knowledge_id,current_version,revision_no,recorded_at,
   json_extract(snapshot,'$.title') AS title,substr(json_extract(snapshot,'$.statement'),1,600) AS statement,
   length(json_extract(snapshot,'$.statement'))>600 AS statement_truncated,
   json_extract(snapshot,'$.kind') AS kind,json_extract(snapshot,'$.status') AS status,
   json_extract(snapshot,'$.sensitivity') AS sensitivity,json_extract(snapshot,'$.confidence') AS confidence,
   json_extract(snapshot,'$.scope') AS scope_json,json_extract(snapshot,'$.valid_from') AS valid_from,
   json_extract(snapshot,'$.valid_to') AS valid_to,evidence
 FROM supported WHERE json_array_length(evidence)>0
 ORDER BY recorded_at DESC,knowledge_id LIMIT ?6)
 SELECT v.*,(SELECT count(*) FROM current_candidates)>${cap} AS corpus_limited,
   (SELECT count(*) FROM chosen)>${candidateCap} AS candidate_limited
 FROM (SELECT 1) m LEFT JOIN visible v ON 1=1 ORDER BY recorded_at DESC,knowledge_id`).bind(RANK[sensitivity],id,asOf,knownAt,query,limit+1).all();
 const corpusLimited=Boolean(result.results[0]?.corpus_limited),candidateLimited=Boolean(result.results[0]?.candidate_limited),rows=result.results.filter(r=>r.knowledge_id!==null);
 const packet={target_type:'knowledge',mode,temporal:{valid_at:asOf,known_at:knownAt,view:'historical_version',coverage:'permitted_version_with_visible_support_only'},
 knowledge:rows.slice(0,limit).map(({scope_json,evidence,statement_truncated,corpus_limited,candidate_limited,...row})=>({...row,scope:JSON.parse(scope_json),sources:JSON.parse(evidence),statement_truncated:Boolean(statement_truncated)})),
 bounds:{limit,has_more:rows.length>limit||corpusLimited||candidateLimited,corpus_limited:corpusLimited,candidate_limited:candidateLimited,corpus_cap:cap,revision_cap:revisionCap,candidate_cap:candidateCap},omitted:{knowledge:0},retrieved_at:nowIso(),
 guidance:'Historical versions only; not current instructions. Later restricted visibility, archived records, missing snapshots or contemporaneous supporting evidence are excluded. Bounded partial view; no result does not prove absence. Explicit time filters apply to stored validity and recorded version separately; unbounded validity is not independently verified.'};
 while(new TextEncoder().encode(JSON.stringify(packet)).byteLength>8192&&packet.knowledge.length){packet.knowledge.pop();packet.omitted.knowledge++;packet.bounds.has_more=true}return packet;
}
