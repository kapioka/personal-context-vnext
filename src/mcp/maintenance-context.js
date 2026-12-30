import * as z from 'zod/v4';
import {id} from './safe-schemas.js';
import {DomainError} from '../domain/errors.js';
import {nowIso,sha256Hex,stableJson} from '../domain/utils.js';
import {provenanceSql} from './connection-scope.js';
import {jstDay} from '../inspection/service.js';

export const maintenanceContextSchema=z.object({knowledge_ids:z.array(id).min(1).max(10).optional(),
 offset:z.number().int().min(0).max(100000).optional(),limit:z.number().int().min(1).max(20).optional(),
 sensitivity:z.enum(['normal','sensitive']).optional()}).strict().refine(v=>!v.knowledge_ids||v.offset===undefined&&v.limit===undefined,'IDs and inventory paging are separate');
export function assertMaintenanceOwner(actor){if(!actor.startsWith('access:'))throw new DomainError('owner_required','Owner credentials are required for connection maintenance',403)}
export const maintenanceUsage=results=>results.reduce((a,r)=>({rows_read:a.rows_read+(r.meta?.rows_read??0),rows_written:a.rows_written+(r.meta?.rows_written??0),duration_ms:a.duration_ms+(r.meta?.duration??0)}),{rows_read:0,rows_written:0,duration_ms:0});
export function boundMaintenanceRead(result){if(new TextEncoder().encode(JSON.stringify(result)).length>60*1024)throw new DomainError('context_budget_exceeded','Context exceeds 60 KiB; request fewer IDs or defer incomplete evidence',413);return result}
export const maintenanceReviewToken=(entity,signature)=>sha256Hex(stableJson({knowledge_id:entity.knowledge_id,version:entity.version,
 content_hash:entity.content_hash,status:entity.status,sensitivity:entity.sensitivity,provenance:signature}));
const snapshotFields=['kind','title','statement','scope','status','confidence','sensitivity','valid_from','valid_to','superseded_by_id','source_event_ids'];
function historySnapshot(raw,allowed){if(!raw)return null;const value=JSON.parse(raw);if(value.sensitivity==='restricted'||value.sensitivity==='sensitive'&&allowed!=='sensitive')return {withheld:true};return Object.fromEntries(snapshotFields.filter(k=>k in value).map(k=>[k,value[k]]))}

export async function getKnowledgeMaintenanceContext(db,raw,actor,at=nowIso()) {
 assertMaintenanceOwner(actor);const parsed=maintenanceContextSchema.safeParse(raw);
 if(!parsed.success)throw new DomainError('validation_error','Invalid bounded maintenance context request',400);
 const input=parsed.data,sensitivity=input.sensitivity??'normal';
 const access="k.sensitivity<>'restricted' AND (k.sensitivity='normal' OR ?1='sensitive')";
 if(!input.knowledge_ids){
  const limit=input.limit??20,offset=input.offset??0;
  const result=await db.prepare(`SELECT k.knowledge_id,k.title,k.kind,k.status,k.sensitivity,k.version,k.valid_from,k.valid_to,
   EXISTS(SELECT 1 FROM knowledge_connection_review_history h WHERE h.knowledge_id=k.knowledge_id AND h.knowledge_version=k.version
    AND NOT EXISTS(SELECT 1 FROM knowledge_sources s WHERE s.knowledge_id=k.knowledge_id AND s.created_at>h.created_at)) current_reviewed
   FROM knowledge k WHERE ${access} AND k.status IN ('active','candidate','needs_review') ORDER BY k.knowledge_id LIMIT ?2 OFFSET ?3`).bind(sensitivity,limit+1,offset).all();
  return boundMaintenanceRead({checked_at:at,review_day:jstDay(at),items:(result.results??[]).slice(0,limit),page:{offset,limit,has_more:(result.results??[]).length>limit},usage:maintenanceUsage([result]),guidance:'Inventory is not semantic review. Read explicit IDs and existing/possible counterpart IDs with their sources and histories.'});
 }
 const ids=stableJson([...new Set(input.knowledge_ids)].sort());
 const results=await db.batch([
  db.prepare(`SELECT k.*,${provenanceSql} provenance_signature,(SELECT count(*) FROM knowledge_sources s WHERE s.knowledge_id=k.knowledge_id) source_count,
   (SELECT count(*) FROM relations r WHERE r.source_type='knowledge' AND r.target_type='knowledge' AND (r.source_id=k.knowledge_id OR r.target_id=k.knowledge_id)) relation_count
   FROM knowledge k WHERE ${access} AND k.knowledge_id IN (SELECT value FROM json_each(?2)) ORDER BY k.knowledge_id`).bind(sensitivity,ids),
  db.prepare(`SELECT s.knowledge_id,s.relation,e.event_id,e.summary,e.evidence_basis,e.sensitivity,e.occurred_at,e.captured_at,e.content_hash
   FROM knowledge_sources s JOIN events e ON e.event_id=s.event_id WHERE s.knowledge_id IN (SELECT value FROM json_each(?2))
   AND e.sensitivity<>'restricted' AND (e.sensitivity='normal' OR ?1='sensitive') ORDER BY s.knowledge_id,e.event_id,s.relation`).bind(sensitivity,ids),
  db.prepare(`SELECT knowledge_id,revision_no,before_json,after_json,reason,created_at FROM knowledge_revisions
   WHERE knowledge_id IN (SELECT value FROM json_each(?1)) ORDER BY knowledge_id,revision_no`).bind(ids),
  db.prepare(`SELECT r.relation_id,r.source_type,r.source_id,r.target_type,r.target_id,r.relation_type,r.status,r.basis,r.confidence,r.evidence_event_id,r.version,r.created_at,r.updated_at
   FROM relations r WHERE r.source_type='knowledge' AND r.target_type='knowledge' AND ((r.source_type='knowledge' AND r.source_id IN (SELECT value FROM json_each(?2)))
   OR (r.target_type='knowledge' AND r.target_id IN (SELECT value FROM json_each(?2))))
   AND r.sensitivity<>'restricted' AND (r.sensitivity='normal' OR ?1='sensitive')
   AND NOT EXISTS(SELECT 1 FROM knowledge k WHERE (r.source_type='knowledge' AND k.knowledge_id=r.source_id OR r.target_type='knowledge' AND k.knowledge_id=r.target_id)
    AND (k.sensitivity='restricted' OR k.sensitivity='sensitive' AND ?1<>'sensitive')) ORDER BY r.relation_id`).bind(sensitivity,ids)
 ]);
 const rows=i=>results[i].results??[];
 if(rows(0).length!==JSON.parse(ids).length)throw new DomainError('context_target_forbidden','Every requested context must be accessible',422);
 const items=await Promise.all(rows(0).map(async k=>{
  const sources=rows(1).filter(s=>s.knowledge_id===k.knowledge_id),relations=rows(3).filter(r=>r.source_type==='knowledge'&&r.source_id===k.knowledge_id||r.target_type==='knowledge'&&r.target_id===k.knowledge_id);
  const revisions=rows(2).filter(r=>r.knowledge_id===k.knowledge_id).map(r=>{const before=historySnapshot(r.before_json,sensitivity),after=historySnapshot(r.after_json,sensitivity);return before?.withheld||after?.withheld?{revision_no:r.revision_no,created_at:r.created_at,withheld:true}:{revision_no:r.revision_no,created_at:r.created_at,reason:r.reason,before,after}});
  const complete=sources.length===k.source_count&&relations.length===k.relation_count&&!revisions.some(r=>r.withheld);
  return {knowledge_id:k.knowledge_id,kind:k.kind,title:k.title,statement:k.statement,scope:JSON.parse(k.scope_json),status:k.status,confidence:k.confidence,sensitivity:k.sensitivity,
   version:k.version,content_hash:k.content_hash,valid_from:k.valid_from,valid_to:k.valid_to,superseded_by_id:k.superseded_by_id,created_at:k.created_at,updated_at:k.updated_at,
   review_token:await maintenanceReviewToken(k,k.provenance_signature),sources,revisions,relations,context_complete:complete};
 }));
 return boundMaintenanceRead({checked_at:at,items,usage:maintenanceUsage(results),guidance:'Full retained summaries and projected history; no raw Event payload. Follow counterpart IDs explicitly. Withheld evidence is incomplete: defer. Token pins revisions/provenance, never certifies semantic correctness.'});
}
