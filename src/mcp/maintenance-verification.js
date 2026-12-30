import {sha256Hex} from '../domain/utils.js';
import {maintenanceUsage} from './maintenance-context.js';
import {provenanceSql} from './connection-scope.js';

// Read-only comparison with the approved scope. No new authorization or repair.
export async function verifyKnowledgeMaintenance(db,row) {
 const decisions=JSON.parse(row.decisions_json),scope=JSON.parse(row.scope_json),applied=decisions.slice(0,row.next_index),expected=[];
 for(const d of applied)for(const l of d.links){
  const [a,b]=l.relation_type==='related_to'?[d.knowledge_id,l.target_id].sort():[d.knowledge_id,l.target_id];
  const evidence=scope.evidence.find(e=>e.knowledge_id===d.knowledge_id);
  const sensitivity=[...scope.entities.filter(e=>[a,b].includes(e.knowledge_id)),evidence].some(e=>e.sensitivity==='sensitive')?'sensitive':'normal';
  expected.push({relation_id:`relation:connection:${await sha256Hex(`${a}:${l.relation_type}:${b}`)}`,source_type:'knowledge',source_id:a,target_type:'knowledge',target_id:b,
   relation_type:l.relation_type,basis:'inferred',confidence:'tentative',status:'candidate',version:1,evidence_event_id:evidence.event_id,sensitivity});
 }
 const endpointIds=new Set(applied.flatMap(d=>[d.knowledge_id,...d.links.map(l=>l.target_id)]));
 const results=await db.batch([
  db.prepare('SELECT knowledge_id,knowledge_version,outcome,reason FROM knowledge_maintenance_reviews WHERE plan_id=?1 ORDER BY knowledge_id').bind(row.plan_id),
  db.prepare('SELECT relation_id,source_type,source_id,target_type,target_id,relation_type,basis,confidence,status,version,evidence_event_id,sensitivity FROM relations WHERE relation_id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(expected.map(e=>e.relation_id))),
  db.prepare(`SELECT k.knowledge_id,k.version,k.content_hash,k.status,k.sensitivity,${provenanceSql} signature FROM knowledge k WHERE k.knowledge_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify([...endpointIds]))
 ]);
 const receipts=results[0].results??[],relations=results[1].results??[];
 const receiptMismatches=applied.filter(d=>{const r=receipts.find(r=>r.knowledge_id===d.knowledge_id);return !r||r.outcome!==d.outcome||r.reason!==d.reason||r.knowledge_version!==scope.entities.find(e=>e.knowledge_id===d.knowledge_id).version});
 const relationMismatches=expected.filter(e=>{const r=relations.find(r=>r.relation_id===e.relation_id);return !r||Object.entries(e).some(([k,v])=>r[k]!==v)});
 const contextMismatches=scope.entities.filter(e=>endpointIds.has(e.knowledge_id)).filter(e=>{const k=results[2].results?.find(k=>k.knowledge_id===e.knowledge_id);return !k||['version','content_hash','status','sensitivity'].some(field=>k[field]!==e[field])||k.signature!==scope.provenance.find(p=>p.knowledge_id===e.knowledge_id).signature});
 const mismatch=receipts.length!==applied.length||receiptMismatches.length>0||relationMismatches.length>0||contextMismatches.length>0;
 return {status:mismatch?'mismatch':row.status==='completed'&&row.next_index===decisions.length?'matched':'incomplete',approved_focals:decisions.length,
  applied_focals:applied.length,matched_receipts:applied.length-receiptMismatches.length,expected_relations:expected.length,matched_relations:expected.length-relationMismatches.length,
  receipt_mismatches:receiptMismatches.length,relation_mismatches:relationMismatches.length,context_mismatches:contextMismatches.length,unexpected_receipts:receipts.filter(r=>!applied.some(d=>d.knowledge_id===r.knowledge_id)).length,
  usage:maintenanceUsage(results),guidance:'Readback compares applied receipts and current candidate fields with the exact approved plan. Later owner changes can cause mismatch. No semantic confirmation or automatic repair.'};
}
