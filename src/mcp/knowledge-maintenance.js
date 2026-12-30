import * as z from 'zod/v4';
import {id} from './safe-schemas.js';
import {connectionDecisionSchema} from './knowledge-connections.js';
import {provenanceSql,scopeConditions,pairTypeSql} from './connection-scope.js';
import {prepareRelationCreation,relationCreationStatements} from '../domain/relations.js';
import {insertRows} from '../domain/insert-rows.js';
import {DomainError} from '../domain/errors.js';
import {nowIso,sha256Hex,stableJson} from '../domain/utils.js';
import {jstDay} from '../inspection/service.js';
import {MAINTENANCE_LIMITS as limits,maintenancePolicy} from './connection-policy.js';
import {assertMaintenanceOwner,maintenanceReviewToken,maintenanceUsage} from './maintenance-context.js';
import {verifyKnowledgeMaintenance} from './maintenance-verification.js';

export const maintenanceProposalSchema=z.object({expires_at:z.string().datetime({offset:true}),mode:z.enum(['standard','concentrated']).optional(),
 review_tokens:z.record(id,z.string().regex(/^[a-f0-9]{64}$/)).optional(),
 decisions:z.array(connectionDecisionSchema).min(1).max(limits.focals)}).strict();
export const maintenanceApprovalSchema=maintenanceProposalSchema.extend({request_id:id,plan_hash:id}).strict();
export const maintenanceReadSchema=z.object({plan_id:id.optional(),approval_request_id:id.optional(),apply_request_id:id.optional(),verify:z.boolean().optional()}).strict()
 .refine(value=>['plan_id','approval_request_id','apply_request_id'].filter(k=>value[k]).length===1,'Supply exactly one plan or original request identity');
export const maintenanceApplySchema=z.object({plan_id:id,request_id:id,action:z.enum(['apply','cancel']).default('apply')}).strict();
const fail=(code,message,status=409)=>{throw new DomainError(code,message,status)};
const owner=assertMaintenanceOwner;
function parse(schema,input) {
 if(new TextEncoder().encode(JSON.stringify(input)).length>60*1024)fail('payload_too_large','Maintenance arguments exceed 60 KiB',413);
 const result=schema.safeParse(input);if(!result.success)fail('validation_error','Invalid bounded maintenance input',400);
 return result.data;
}
function pairsFor(decisions) {
 const seen=new Set();const focals=new Set();const pairs=[];
 for(const d of decisions) {
  if(focals.has(d.knowledge_id))fail('validation_error','Duplicate maintenance focal',400);focals.add(d.knowledge_id);
  if((d.outcome==='related')!==Boolean(d.links.length))fail('validation_error','Related requires links; other outcomes forbid links',400);
  for(const link of d.links) {
   if(link.target_id===d.knowledge_id)fail('validation_error','A relation cannot target itself',400);
   const symmetric=link.relation_type==='related_to';
   const [a,b]=symmetric?[d.knowledge_id,link.target_id].sort():[d.knowledge_id,link.target_id];
   const key=stableJson([a,link.relation_type,b]);if(seen.has(key))fail('validation_error','Duplicate maintenance pair',400);
   seen.add(key);pairs.push([a,b,link.relation_type,symmetric?1:0]);
  }
 }
 return pairs;
}
async function prepare(db,raw,actor,at) {
 owner(actor);const proposal=parse(maintenanceProposalSchema,raw);
 const policy=maintenancePolicy(proposal);
 if(proposal.decisions.length>policy.focals)fail('validation_error','Concentrated plans contain at most 90 focals',400);
 if(proposal.mode==='concentrated'&&!proposal.review_tokens)fail('validation_error','Concentrated plans require reviewed endpoint tokens',400);
 const expiry=Date.parse(proposal.expires_at),clock=Date.parse(at);
 if(expiry<=clock||expiry>clock+limits.days*86400000)fail('maintenance_expiry_invalid','Expiry must be in the future and within seven days',400);
 proposal.expires_at=new Date(expiry).toISOString();
 const pairs=pairsFor(proposal.decisions);
 const ids=stableJson([...new Set(proposal.decisions.flatMap(d=>[d.knowledge_id,...d.links.map(l=>l.target_id)]))].sort());
 const results=await db.batch([
  db.prepare(`SELECT knowledge_id,title,version,content_hash,status,sensitivity FROM knowledge WHERE knowledge_id IN (SELECT value FROM json_each(?1)) ORDER BY knowledge_id`).bind(ids),
  db.prepare(`SELECT * FROM (SELECT s.knowledge_id,e.event_id,e.content_hash,e.evidence_basis,e.sensitivity,
   row_number() OVER(PARTITION BY s.knowledge_id ORDER BY e.event_id,s.relation) n FROM knowledge_sources s JOIN events e ON e.event_id=s.event_id
   WHERE s.knowledge_id IN (SELECT value FROM json_each(?1)) AND s.relation IN ('supports','context') AND e.sensitivity<>'restricted') WHERE n=1 ORDER BY knowledge_id`).bind(ids),
  db.prepare(`SELECT k.knowledge_id,${provenanceSql} signature FROM knowledge k WHERE k.knowledge_id IN (SELECT value FROM json_each(?1)) ORDER BY k.knowledge_id`).bind(ids),
  db.prepare(`SELECT r.relation_id FROM json_each(?1) p JOIN relations r ON r.source_type='knowledge' AND r.target_type='knowledge'
   AND ${pairTypeSql}=json_extract(p.value,'$[2]') AND ((r.source_id=json_extract(p.value,'$[0]') AND r.target_id=json_extract(p.value,'$[1]'))
   OR (json_extract(p.value,'$[3]')=1 AND r.source_id=json_extract(p.value,'$[1]') AND r.target_id=json_extract(p.value,'$[0]'))) LIMIT 1`).bind(stableJson(pairs))
 ]);
 const [entities,evidence,provenance]=results.map(r=>r.results??[]);
 if(entities.length!==JSON.parse(ids).length||entities.some(e=>!['active','candidate','needs_review'].includes(e.status)||e.sensitivity==='restricted'))
  fail('context_target_forbidden','Every maintenance endpoint must be accessible and current',422);
 if(evidence.length!==entities.length)fail('source_event_not_found','Each endpoint requires usable retained provenance',422);
 if(proposal.review_tokens){
  if(Object.keys(proposal.review_tokens).length!==entities.length)fail('connection_review_conflict','Review tokens must cover exactly the planned endpoints');
  for(const e of entities)if(proposal.review_tokens[e.knowledge_id]!==await maintenanceReviewToken(e,provenance.find(p=>p.knowledge_id===e.knowledge_id).signature))
   fail('connection_review_conflict','Reviewed context changed; inspect current evidence before a new approval');
 }
 if(results[3].results?.length)fail('existing_relation','An approved pair already exists, including rejected/archived links');
 const scope={entities,evidence,provenance,pairs};
 // Omitted fields preserve legacy preview hashes and approval replay inputs.
 if(proposal.mode==='concentrated')scope.policy={mode:'concentrated',focals:policy.focals,daily:policy.daily};
 if(new TextEncoder().encode(stableJson(scope)).length>512*1024)fail('context_budget_exceeded','Maintenance provenance exceeds its bounded snapshot',413);
 const plan_hash=`maintenance-plan:${await sha256Hex(stableJson({actor,proposal,scope}))}`;
 const usage=maintenanceUsage(results);
 return {proposal,scope,plan_hash,usage};
}
export async function previewKnowledgeMaintenance(db,input,actor,at=nowIso()) {
 const p=await prepare(db,input,actor,at);
 const result={plan_hash:p.plan_hash,expires_at:p.proposal.expires_at,focal_count:p.proposal.decisions.length,link_count:p.scope.pairs.length,
  mode:p.proposal.mode??'standard',focal_limit:maintenancePolicy(p.proposal).focals,batch_limit:limits.batch,daily_limit:maintenancePolicy(p.proposal).daily,usage:p.usage,
  focals:p.proposal.decisions.map(d=>{const e=p.scope.entities.find(e=>e.knowledge_id===d.knowledge_id);return {knowledge_id:e.knowledge_id,version:e.version,status:e.status}}),
  items:p.proposal.decisions.map(d=>({...d,title:p.scope.entities.find(e=>e.knowledge_id===d.knowledge_id).title,
    links:d.links.map(l=>({...l,title:p.scope.entities.find(e=>e.knowledge_id===l.target_id).title}))})),
  guidance:'Approve only after comparing both endpoint meanings, times, conditions and sources. Approval authorizes this exact inferred/candidate plan, not factual confirmation. No Knowledge revisions.'};
 if(new TextEncoder().encode(JSON.stringify(result)).length>60*1024)fail('context_budget_exceeded','Preview is too large; review a smaller plan',413);
 return result;
}
export async function approveKnowledgeMaintenance(db,raw,actor,at=nowIso()) {
 owner(actor);const input=parse(maintenanceApprovalSchema,raw);
 const plan_id=`maintenance:${(await sha256Hex(stableJson({actor,request_id:input.request_id}))).slice(0,40)}`;
 const input_hash=await sha256Hex(stableJson({actor,input}));
 const prior=await db.prepare('SELECT * FROM knowledge_maintenance_plans WHERE plan_id=?1').bind(plan_id).first();
 if(prior){if(prior.input_hash!==input_hash)fail('idempotency_conflict','Approval identity has different input');return {...summary(prior),duplicate:true}}
 const {request_id,plan_hash,...proposal}=input;
 const p=await prepare(db,proposal,actor,at);
 if(p.plan_hash!==plan_hash)fail('connection_review_conflict','Preview changed; inspect a fresh preview before approval');
 const scope=stableJson(p.scope);
 const guard=db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?2,CASE WHEN ${scopeConditions} THEN 1 ELSE 0 END`).bind(scope,`maintenance-approve:${crypto.randomUUID()}`);
 try {await db.batch([guard,db.prepare(`INSERT INTO knowledge_maintenance_plans(plan_id,actor,fingerprint,input_hash,decisions_json,scope_json,expires_at,next_index,status,approved_at)
  VALUES(?1,?2,?3,?4,?5,?6,?7,0,'approved',?8)`).bind(plan_id,actor,plan_hash,input_hash,stableJson(p.proposal.decisions),scope,p.proposal.expires_at,at)]);}
 catch(error){if(!/constraint/i.test(String(error)))throw error;fail('connection_review_conflict','Approval conflicted; read original plan before explicit recovery')}
 return {plan_id,plan_hash,status:'approved',mode:p.proposal.mode??'standard',daily_limit:maintenancePolicy(p.proposal).daily,focal_count:p.proposal.decisions.length,reviewed:0,remaining:p.proposal.decisions.length,expires_at:p.proposal.expires_at,duplicate:false};
}
function summary(row) {
 const decisions=JSON.parse(row.decisions_json),policy=JSON.parse(row.scope_json).policy;
 return {plan_id:row.plan_id,plan_hash:row.fingerprint,status:row.status,mode:policy?.mode??'standard',daily_limit:maintenancePolicy(policy).daily,focal_count:decisions.length,reviewed:row.next_index,
  remaining:decisions.length-row.next_index,expires_at:row.expires_at};
}
async function load(db,plan_id,actor) {
 owner(actor);const row=await db.prepare('SELECT * FROM knowledge_maintenance_plans WHERE plan_id=?1 AND actor=?2').bind(plan_id,actor).first();
 if(!row)fail('maintenance_not_found','No accessible maintenance plan',404);return row;
}
export async function getKnowledgeMaintenance(db,input,actor,at=nowIso()) {
 owner(actor);const identity=parse(maintenanceReadSchema,input);
 let plan_id=identity.plan_id,result;
 if(identity.approval_request_id)plan_id=`maintenance:${(await sha256Hex(stableJson({actor,request_id:identity.approval_request_id}))).slice(0,40)}`;
 if(identity.apply_request_id) {
  const receipt=await db.prepare('SELECT result_json FROM knowledge_connection_requests WHERE request_id=?1 AND actor=?2').bind(identity.apply_request_id,actor).first();
  result=receipt?JSON.parse(receipt.result_json):null;
  if(!result?.plan_id)return {found:false,result:null};plan_id=result.plan_id;
 }
 const row=await load(db,plan_id,actor);
 const day=jstDay(at);const used=await db.prepare('SELECT count(*) n FROM knowledge_maintenance_reviews WHERE review_day=?1').bind(day).first();
 return {...summary(row),...(identity.apply_request_id?{found:true,result}:{}),expired:Date.parse(row.expires_at)<=Date.parse(at),remaining_today:Math.max(0,maintenancePolicy(JSON.parse(row.scope_json).policy).daily-Number(used.n)),batch_limit:limits.batch,
  ...(identity.verify?{verification:await verifyKnowledgeMaintenance(db,row)}:{})};
}
export async function applyKnowledgeMaintenance(db,raw,actor,at=nowIso()) {
 owner(actor);const input=parse(maintenanceApplySchema,raw);
 const hash=await sha256Hex(stableJson({actor,input}));
 const prior=await db.prepare('SELECT * FROM knowledge_connection_requests WHERE request_id=?1').bind(input.request_id).first();
 if(prior){if(prior.actor!==actor||prior.fingerprint!==hash)fail('idempotency_conflict','Apply identity has different content or principal');return {...JSON.parse(prior.result_json),duplicate:true,applied_count:0}}
 const row=await load(db,input.plan_id,actor);
 if(row.status!=='approved')fail('maintenance_closed','Maintenance plan is no longer approved');
 if(Date.parse(row.expires_at)<=Date.parse(at))fail('maintenance_expired','Maintenance approval expired');
 const decisions=JSON.parse(row.decisions_json),full=JSON.parse(row.scope_json),day=jstDay(at);
 const policy=maintenancePolicy(full.policy);
 const count=await db.prepare('SELECT count(*) n FROM knowledge_maintenance_reviews WHERE review_day=?1').bind(day).first();
 const remaining=Math.max(0,policy.daily-Number(count.n));
 if(input.action==='apply'&&!remaining)fail('maintenance_daily_limit_reached','Maintenance daily allowance consumed');
 const selected=input.action==='cancel'?[]:decisions.slice(row.next_index,row.next_index+Math.min(limits.batch,remaining));
 const ids=new Set(selected.flatMap(d=>[d.knowledge_id,...d.links.map(l=>l.target_id)]));
 const scope={entities:full.entities.filter(e=>ids.has(e.knowledge_id)),evidence:full.evidence.filter(e=>ids.has(e.knowledge_id)),
  provenance:full.provenance.filter(e=>ids.has(e.knowledge_id)),pairs:pairsFor(selected)};
 const plans=[];
 for(const d of selected)for(const l of d.links) {
  const symmetric=l.relation_type==='related_to';const [a,b]=symmetric?[d.knowledge_id,l.target_id].sort():[d.knowledge_id,l.target_id];
  const event=scope.evidence.find(e=>e.knowledge_id===d.knowledge_id);
  const sensitivity=[...scope.entities.filter(e=>[a,b].includes(e.knowledge_id)),event].some(e=>e.sensitivity==='sensitive')?'sensitive':'normal';
  plans.push(await prepareRelationCreation(db,{relation_id:`relation:connection:${await sha256Hex(`${a}:${l.relation_type}:${b}`)}`,
   source_type:'knowledge',source_id:a,target_type:'knowledge',target_id:b,relation_type:l.relation_type,basis:'inferred',confidence:'tentative',status:'candidate',evidence_event_id:event.event_id,sensitivity},
   {existing:null,events:new Map(scope.evidence.map(e=>[e.event_id,e])),entities:new Set([...ids].map(id=>`knowledge:${id}`)),at}));
 }
 const next=row.next_index+selected.length;
 const status=input.action==='cancel'?'cancelled':next===decisions.length?'completed':'approved';
 const output={ok:true,plan_id:row.plan_id,request_id:input.request_id,status,reviewed:selected.length,remaining:decisions.length-next,applied_count:plans.length,duplicate:false};
 const guard=db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?2,CASE WHEN
  EXISTS(SELECT 1 FROM knowledge_maintenance_plans WHERE plan_id=?3 AND actor=?4 AND fingerprint=?5 AND next_index=?6 AND status='approved' AND expires_at>?7)
  AND (SELECT count(*) FROM knowledge_maintenance_reviews WHERE review_day=?8)+?9<=${policy.daily}
  AND ${scopeConditions}
  AND NOT EXISTS(SELECT 1 FROM json_each(?10) j JOIN knowledge_connection_review_history h ON h.knowledge_id=json_extract(j.value,'$.knowledge_id') AND h.review_day=?8)
  THEN 1 ELSE 0 END`).bind(stableJson(scope),`maintenance-apply:${crypto.randomUUID()}`,row.plan_id,actor,row.fingerprint,row.next_index,at,day,selected.length,stableJson(selected));
 const receipts=insertRows(db,'knowledge_maintenance_reviews',['request_id','knowledge_id','knowledge_version','review_day','outcome','reason','context_json','created_at','plan_id'],
  selected.map(d=>[input.request_id,d.knowledge_id,scope.entities.find(e=>e.knowledge_id===d.knowledge_id).version,day,d.outcome,d.reason,stableJson(scope),at,row.plan_id]));
 try {await db.batch([guard,db.prepare('INSERT INTO knowledge_connection_requests VALUES(?1,?2,?3,?4,?5)').bind(input.request_id,actor,hash,stableJson(output),at),
  ...relationCreationStatements(db,plans),...receipts,
  db.prepare('UPDATE knowledge_maintenance_plans SET next_index=?1,status=?2 WHERE plan_id=?3').bind(next,status,row.plan_id)]);}
 catch(error){if(!/constraint/i.test(String(error)))throw error;fail('connection_review_conflict','Plan, evidence, pair or allowance changed; read original result before explicit recovery')}
 return output;
}
