import {reviewDay} from '../../../src/domain/time.js';
// Isolated D1 pilot only. No registered MCP, Worker, schedule, or network sender.
// Identity/approval/evidence/presentation must come from server-owned adapters.
import { actorForIdentity } from '../../../src/auth.js';
import { sha256Hex, stableJson } from '../../../src/domain/utils.js';
import { evaluateProposal } from '../../../src/domain/rediscovery-policy.js';

const id = x => typeof x === 'string' && /^[A-Za-z0-9._:-]{3,200}$/.test(x);
const ver = x => Number.isSafeInteger(x) && x > 0;
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const response = (status, extra={}) => ({status,...extra});
const dayFor = reviewDay;
const row = (db,sql,args) => db.prepare(sql).bind(...args).first();
const validRequest = c => c && Object.keys(c).sort().join(',')==='evidenceId,evidenceVersion,requestId,scopeId,scopeRevision' && id(c.requestId) && id(c.scopeId) && id(c.evidenceId) && ver(c.evidenceVersion) && ver(c.scopeRevision);
// All existing source and Knowledge revisions are checked within the same statement
// used to reserve/claim, not just during the preflight read. No raw model fields
// enter the facts or identity checks. Restrict pilot to one evidence and reuse.
const eligible = `SELECT s.*,e.knowledge_id AS evidence_id,e.knowledge_version AS evidence_version,
 e.substantive_key AS evidence_key,e.knowledge_hash AS evidence_hash,e.source_event_hash AS evidence_source_hash,e.source_event_id AS evidence_source_id
 FROM rediscovery_scope_admissions s
 JOIN rediscovery_evidence_keys e ON e.scope_id=s.scope_id
 JOIN knowledge p ON p.knowledge_id=s.policy_knowledge_id
 JOIN knowledge t ON t.knowledge_id=s.target_knowledge_id
 JOIN knowledge k ON k.knowledge_id=e.knowledge_id
 JOIN events o ON o.event_id=s.owner_event_id
 JOIN events f ON f.event_id=e.source_event_id
 WHERE s.owner_actor=?1 AND s.scope_id=?2 AND s.revision=?3 AND e.knowledge_id=?4 AND e.knowledge_version=?5
 AND s.state='open' AND s.baseline='verified_new'
 AND p.version=s.policy_version AND p.content_hash=s.policy_hash AND p.kind IN('policy','decision','preference')
 AND t.version=s.target_version AND t.content_hash=s.target_hash
 AND k.version=e.knowledge_version AND k.content_hash=e.knowledge_hash
 AND p.status='active' AND t.status='active' AND k.status='active'
 AND p.sensitivity='normal' AND t.sensitivity='normal' AND k.sensitivity='normal'
 AND p.confidence IN('confirmed','high') AND t.confidence IN('confirmed','high') AND k.confidence IN('confirmed','high')
 AND p.valid_from IS NULL AND p.valid_to IS NULL AND t.valid_from IS NULL AND t.valid_to IS NULL AND k.valid_from IS NULL AND k.valid_to IS NULL
 AND o.content_hash=s.owner_event_hash AND o.evidence_basis IN('user_explicit','user_confirmed') AND o.sensitivity='normal' AND o.status<>'archived'
 AND f.content_hash=e.source_event_hash AND f.evidence_basis IN('user_explicit','user_confirmed','user_authored','tool_verified','external_source') AND f.sensitivity='normal' AND f.status<>'archived'
 AND EXISTS(SELECT 1 FROM knowledge_sources WHERE knowledge_id=p.knowledge_id AND event_id=o.event_id AND relation='supports')
 AND EXISTS(SELECT 1 FROM knowledge_sources WHERE knowledge_id=k.knowledge_id AND event_id=f.event_id AND relation='supports')
 AND NOT EXISTS(SELECT 1 FROM relations r WHERE r.relation_type='contradicts' AND r.status IN('candidate','confirmed') AND
   ((r.source_type='knowledge' AND r.source_id IN(p.knowledge_id,t.knowledge_id,k.knowledge_id)) OR
    (r.target_type='knowledge' AND r.target_id IN(p.knowledge_id,t.knowledge_id,k.knowledge_id))))`;

export function createLedger(db,{enabled=false,ownerActor,clock=()=>new Date(),assess,verifyReceipt,roomId,transportKind='configured_dot',scheduleId=null,dailyRequestId=null,authorizePrincipal=null}={}) {
 // This closure takes verified Access identity from a server, never identity JSON from a request.
 // Pilot permits only specifically configured owner identity. A delegated/machine profile,
 // even with the same email, is denied. Production transport/role remains unregistered.
 const actor = (identity,op) => {
   if(typeof authorizePrincipal==='function')return authorizePrincipal(identity,op)===true?ownerActor:null;
   if(!identity || identity.principal_type!=='user' || identity.route_scope==='mcp' || identity.mcp_profile ||
      !['access_jwt','ctx_access'].includes(identity.auth_type) || !identity.principal_id || !ownerActor) return null;
   const a=actorForIdentity(identity);return a===ownerActor?a:null;
 };
 const targetDigest=async()=>id(roomId)&&['configured_dot','scheduled_work'].includes(transportKind)&&(transportKind!=='scheduled_work'||id(scheduleId))&&(transportKind!=='configured_dot'||scheduleId===null)?sha256Hex(stableJson([transportKind,roomId,scheduleId])):null;
 const args=(a,c)=>[a,c.scopeId,c.scopeRevision,c.evidenceId,c.evidenceVersion];
 const get=(a,requestId)=>row(db,'SELECT * FROM rediscovery_proposal_receipts WHERE owner_actor=?1 AND request_id=?2',[a,requestId]);
 const snapshot=s=>stableJson([s.scope_id,s.revision,s.purpose_id,s.target_knowledge_id,s.target_version,s.target_hash,s.policy_knowledge_id,s.policy_version,s.policy_hash,s.owner_event_id,s.owner_event_hash,s.evidence_id,s.evidence_version,s.evidence_hash,s.evidence_source_hash,s.evidence_source_id,s.evidence_key]);
 async function reserve(identity,c){
   const a=actor(identity,'reserve');if(!a)return response('denied');if(!enabled||!validRequest(c)||typeof assess!=='function')return response('hold');
   const target=await targetDigest();if(!target)return response('hold');
   const now=clock(), day=dayFor(now), params=args(a,c);
   const s=await row(db,eligible,params);if(!s)return response('hold');
   // Unknown/attempted/reserved from earlier day blocks the *scope*. Never drop
   // reservations by expiry. A successful lookup is not proof of actual reading.
   const history=await db.prepare('SELECT evidence_key,state FROM rediscovery_proposal_receipts WHERE scope_id=?1 ORDER BY reserved_at LIMIT 101').bind(s.scope_id).all();
   const h=history.results??[];if(h.length>100)return response('hold');
   const verdict=await assess(Object.freeze({...s}),Object.freeze({...c}));
   if(!verdict||!digest(verdict.proposalDigest)||!Number.isInteger(verdict.ordinaryCount)||!Number.isInteger(verdict.readsUsed))return response('hold');
   const proposal={scopeId:s.scope_id,purposeId:s.purpose_id,expectedPolicyVersion:s.policy_version,route:'reuse',
     evidence:[{id:s.evidence_id,version:s.evidence_version}],substantiveChange:verdict.substantiveChange===true,benefit:verdict.benefit===true,independentPurpose:verdict.independentPurpose===true,fit:verdict.fit===true};
   const trusted={authorized:true,sensitivity:'normal',scope:{id:s.scope_id,purposeId:s.purpose_id},enabled:true,channel:'daily',
     readsUsed:verdict.readsUsed,suggestedTotal:verdict.ordinaryCount,rediscoveredTotal:0,
     policy:{scopeId:s.scope_id,version:s.policy_version,current:true,state:'open'},
     history:{scopeId:s.scope_id,current:true,complete:true,entries:h.map(r=>({purposeId:s.purpose_id,substantiveKeys:[r.evidence_key],delivery:r.state==='recorded'?'delivered':'unknown'}))},
     facts:{[s.evidence_id]:{visible:true,sensitivity:'normal',current:true,version:s.evidence_version,substantiveKey:s.evidence_key,truncated:false,deleted:false,conflicting:false,relevant:true}}};
   // Replay stays a readback, never another reservation/delivery claim. Avoid revealing foreign receipts.
   const fingerprint=await sha256Hex(stableJson([snapshot(s),verdict.proposalDigest,verdict.ordinaryCount,transportKind,target,dailyRequestId]));
   const prior=await get(a,c.requestId);if(prior)return response(prior.assessment_digest===fingerprint?'already_reserved':'conflict');
   const decision=evaluateProposal(proposal,trusted);if(dayFor(clock())!==day)return response('hold');if(decision.decision!=='suggest')return response(decision.decision==='suppress'?'suppressed':'hold');
   // Reservation, identity uniqueness and daily quota are atomic across concurrent invocations.
   const result=await row(db,`WITH eligible AS (${eligible})
     INSERT INTO rediscovery_proposal_receipts(request_id,owner_actor,scope_id,scope_revision,evidence_id,evidence_version,evidence_key,assessment_digest,proposal_digest,run_day,state,reserved_at,ordinary_count,transport_kind,target_digest,daily_request_id,reserved_by)
     SELECT ?6,owner_actor,scope_id,revision,evidence_id,evidence_version,evidence_key,?7,?8,?9,'reserved',?10,?24,?25,?26,?27,?28 FROM eligible
     WHERE policy_hash=?11 AND target_hash=?12 AND owner_event_hash=?13 AND evidence_hash=?14 AND evidence_source_hash=?15 AND evidence_key=?16
     AND purpose_id=?17 AND target_knowledge_id=?18 AND policy_knowledge_id=?19 AND owner_event_id=?20 AND evidence_source_id=?21 AND target_version=?22 AND policy_version=?23
     AND NOT EXISTS(SELECT 1 FROM rediscovery_proposal_receipts r WHERE r.scope_id=eligible.scope_id AND r.state<>'recorded')
     AND NOT EXISTS(SELECT 1 FROM rediscovery_proposal_receipts r WHERE r.scope_id=eligible.scope_id AND r.evidence_key=eligible.evidence_key)
     AND NOT EXISTS(SELECT 1 FROM rediscovery_proposal_receipts r WHERE r.owner_actor=eligible.owner_actor AND r.run_day=?9)
     ON CONFLICT DO NOTHING RETURNING request_id`,[...params,c.requestId,fingerprint,verdict.proposalDigest,day,now.toISOString(),s.policy_hash,s.target_hash,s.owner_event_hash,s.evidence_hash,s.evidence_source_hash,s.evidence_key,s.purpose_id,s.target_knowledge_id,s.policy_knowledge_id,s.owner_event_id,s.evidence_source_id,s.target_version,s.policy_version,verdict.ordinaryCount,transportKind,target,dailyRequestId,actorForIdentity(identity)]);
   return response(result?'reserved':'hold',result?{requestId:result.request_id}:{});
 }
 async function claim(identity,requestId){
   const a=actor(identity,'claim');if(!a)return response('denied');if(!enabled||!id(requestId))return response('hold');
   const r=await get(a,requestId);const target=await targetDigest();if(!r||r.state!=='reserved'||!target||r.transport_kind!==transportKind||r.target_digest!==target||r.daily_request_id!==dailyRequestId)return response('hold');
   const now=clock();if(r.run_day!==dayFor(now))return response('hold');
   const c={scopeId:r.scope_id,scopeRevision:r.scope_revision,evidenceId:r.evidence_id,evidenceVersion:r.evidence_version};
   const s=await row(db,eligible,args(a,c));if(!s||s.evidence_key!==r.evidence_key||await sha256Hex(stableJson([snapshot(s),r.proposal_digest,r.ordinary_count,r.transport_kind,r.target_digest,r.daily_request_id]))!==r.assessment_digest)return response('hold');
   const found=await row(db,`WITH eligible AS (${eligible}) UPDATE rediscovery_proposal_receipts AS u SET state='attempted',attempted_at=?6,claimed_by=?21
     WHERE u.owner_actor=?1 AND u.request_id=?7 AND u.state='reserved' AND u.run_day=?8
     AND EXISTS(SELECT 1 FROM eligible WHERE evidence_key=u.evidence_key AND policy_hash=?9 AND target_hash=?10 AND owner_event_hash=?11 AND evidence_hash=?12 AND evidence_source_hash=?13 AND purpose_id=?14 AND target_knowledge_id=?15 AND policy_knowledge_id=?16 AND owner_event_id=?17 AND evidence_source_id=?18 AND target_version=?19 AND policy_version=?20)
     RETURNING request_id`,[...args(a,c),now.toISOString(),requestId,dayFor(now),s.policy_hash,s.target_hash,s.owner_event_hash,s.evidence_hash,s.evidence_source_hash,s.purpose_id,s.target_knowledge_id,s.policy_knowledge_id,s.owner_event_id,s.evidence_source_id,s.target_version,s.policy_version,actorForIdentity(identity)]);
   return response(found?'claimed':'hold',found?{requestId,proposalDigest:r.proposal_digest}:{});
 }
 // No sender here. Confirm only an independently fetched complete message record
 // matching receipt, configured private room, sender, and actual body digest.
 async function confirm(identity,requestId,receiptId){
   const a=actor(identity,'confirm');if(!a)return response('denied');if(!id(requestId)||!id(receiptId)||!roomId||typeof verifyReceipt!=='function')return response('hold');
   const r=await get(a,requestId);const target=await targetDigest();if(!r||!target||r.transport_kind!==transportKind||r.target_digest!==target)return response('hold');
   if(r.state==='recorded')return response(r.message_id===receiptId?'already_recorded':'conflict');
   if(!['attempted','unknown'].includes(r.state))return response('hold');
   const record=await verifyReceipt(requestId,receiptId,Object.freeze({roomId,scheduleId,transportKind,runDay:r.run_day,attemptedAt:r.attempted_at,ordinaryCount:r.ordinary_count,proposalDigest:r.proposal_digest}));
   if(!record||(transportKind==='configured_dot'?record.accepted!==true:record.runVerified!==true||!id(record.runId))||record.requestId!==requestId||record.partial!==false||record.messageId!==receiptId||record.roomId!==roomId||record.sender!==transportKind||record.proposalDigest!==r.proposal_digest||record.deleted!==false||typeof record.sentAt!=='string'||!Number.isFinite(Date.parse(record.sentAt))||Date.parse(record.sentAt)<Date.parse(r.attempted_at)||Date.parse(record.sentAt)>clock().getTime())return response('hold');
   const found=await row(db,`UPDATE rediscovery_proposal_receipts SET state='recorded',recorded_at=?1,message_id=?2,observer_run_id=?5,confirmed_by=?6
     WHERE owner_actor=?3 AND request_id=?4 AND state IN ('attempted','unknown')
     AND NOT EXISTS(SELECT 1 FROM rediscovery_proposal_receipts WHERE owner_actor=?3 AND (message_id=?2 OR (?5 IS NOT NULL AND observer_run_id=?5))) RETURNING request_id`,[clock().toISOString(),receiptId,a,requestId,transportKind==='scheduled_work'?record.runId:null,actorForIdentity(identity)]);
   return response(found?'recorded':'hold');
 }
 async function markUnknown(identity,requestId){
   const a=actor(identity,'markUnknown');if(!a)return response('denied');if(!id(requestId))return response('hold');
   const target=await targetDigest();if(!target)return response('hold');
   const found=await row(db,`UPDATE rediscovery_proposal_receipts SET state='unknown' WHERE owner_actor=?1 AND request_id=?2 AND state='attempted' AND transport_kind=?3 AND target_digest=?4 RETURNING request_id`,[a,requestId,transportKind,target]);
   return response(found?'unknown':'hold');
 }
 async function status(identity,requestId){
   const a=actor(identity,'status');if(!a)return response('denied');if(!id(requestId))return response('hold');
   const r=await get(a,requestId);return r?response(r.state,{requestId,runDay:r.run_day}):response('hold');
 }
 return Object.freeze({reserve,claim,confirm,markUnknown,status});
}
