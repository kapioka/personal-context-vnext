import {DomainError} from '../domain/errors.js';
import {getEvent} from '../domain/events.js';
import {getKnowledge,prepareKnowledgeUpdate} from '../domain/knowledge.js';
import {nowIso,requireStableId,requireText,stableJson,sha256Hex} from '../domain/utils.js';
const conflict=()=>new DomainError('application_conflict','承認根拠または反映先が更新されています。反映済みとせず再表示してください。',409);
const owner=actor=>{if(!actor?.startsWith('access:'))throw new DomainError('owner_required','本人の適用先指定が必要です。',403);};
const fields=new Set(['request_id','approval_event_id','expected_approval_revision','expected_status','expected_review_version','expected_daily_request','knowledge_id','expected_version','content_field','replace_text']);

async function proofFor(db,id,prepared=null){
 const item=prepared?.proof??await getEvent(db,id);
 const hash=prepared?.proof?.content_hash??(await db.prepare('SELECT content_hash FROM events WHERE event_id=?1').bind(id).first())?.content_hash;
 const approval=prepared?.approval??await db.prepare('SELECT * FROM owner_review_actions WHERE evidence_event_id=?1 AND request_id=?2').bind(id,item.source_key).first();
 if(item.source_type!=='owner-review'||item.evidence_basis!=='user_confirmed'||!approval||!['approve','correct'].includes(approval.action)||!approval.actor?.startsWith('access:')||approval.source_type!=='event'||approval.source_id!==item.payload?.details?.original_event_id||approval.source_revision!==item.payload?.details?.original_revision||JSON.parse(approval.after_json).summary!==item.summary)throw new DomainError('approval_proof_required','本人承認の元記録と内容が一致していません。',422);
 return {item,hash,approval};
}
export async function approvedApplicationState(db,event){
 if(event.source_type!=='owner-review'||event.evidence_basis!=='user_confirmed')return null;
 let proof;try{proof=await proofFor(db,event.event_id);}catch(e){if(e.code==='approval_proof_required')return null;throw e;}
 const latest=await db.prepare("SELECT request_id FROM owner_review_actions WHERE source_type=?1 AND source_id=?2 AND json_extract(after_json,'$.application') IS NULL ORDER BY version DESC LIMIT 1").bind(proof.approval.source_type,proof.approval.source_id).first();
 if(latest?.request_id!==proof.approval.request_id)return {status:'conflict',approval_event_id:event.event_id};
 const receipt=await db.prepare("SELECT result_json FROM work_item_requests WHERE json_extract(result_json,'$.operation')='approved_application' AND json_extract(result_json,'$.approval_event_id')=?1 ORDER BY created_at DESC LIMIT 1").bind(event.event_id).first();
 if(!receipt)return {status:'unapplied',approval_event_id:event.event_id,approval_revision:proof.hash,approved_summary:proof.item.summary,approved_reason:proof.item.payload.details.reason};
 const result=JSON.parse(receipt.result_json),target=await getKnowledge(db,result.knowledge_id);
 return {status:result.approval_revision!==proof.hash?'conflict':target.version===result.target_version?'applied':'changed_after_application',approval_event_id:event.event_id,receipt:result,target_version:target.version};
}

// Trusted domain preparation: caller owns authenticated authorization/transaction.
// The maintenance CLI may use this directly with an honest maintenance audit actor;
// public requests always pass through saveApprovedApplication's owner check.
export async function prepareApprovedApplication(db,input,actor,{prepared=null,at=nowIso()}={}){
 if(Object.keys(input).some(k=>!fields.has(k)))throw new DomainError('validation_error','Unexpected application field',400);
 const request=requireStableId(input.request_id,'request_id'),id=requireStableId(input.approval_event_id,'approval_event_id'),targetId=requireStableId(input.knowledge_id,'knowledge_id');
 const fingerprint=await sha256Hex(stableJson({actor,input}));
 const prior=await db.prepare('SELECT * FROM work_item_requests WHERE request_id=?1').bind(request).first();
 if(prior){if(prior.actor!==actor||prior.fingerprint!==fingerprint)throw new DomainError('idempotency_conflict','適用IDの内容が変わっています。',409);return {existing:true,result:JSON.parse(prior.result_json)};}
 const {item,hash,approval}=await proofFor(db,id,prepared),target=await getKnowledge(db,targetId);
 const applied=await db.prepare("SELECT request_id FROM work_item_requests WHERE json_extract(result_json,'$.operation')='approved_application' AND json_extract(result_json,'$.approval_event_id')=?1 LIMIT 1").bind(id).first();
 if(applied)throw new DomainError('application_already_applied','この承認は反映済みです。保存結果を確認してください。',409);
 const targetHash=(await db.prepare('SELECT content_hash FROM knowledge WHERE knowledge_id=?1').bind(targetId).first()).content_hash;
 if(!prepared){const latestApproval=await db.prepare("SELECT request_id FROM owner_review_actions WHERE source_type=?1 AND source_id=?2 AND json_extract(after_json,'$.application') IS NULL ORDER BY version DESC LIMIT 1").bind(approval.source_type,approval.source_id).first();if(latestApproval?.request_id!==approval.request_id)throw conflict();}
 const latest=await db.prepare("SELECT max(version) AS version FROM owner_review_actions WHERE source_type='event' AND source_id=?1").bind(id).first();
 const daily=await db.prepare('SELECT request_id FROM daily_review_receipts WHERE event_id=?1 AND event_revision=?2').bind(id,hash).first();
 if(input.expected_approval_revision!==hash||input.expected_status!==item.status||input.expected_review_version!==(latest?.version??0)||input.expected_daily_request!==(daily?.request_id??null)||input.expected_version!==target.version||item.status==='archived')throw conflict();
 if(item.sensitivity!==target.sensitivity)throw new DomainError('sensitivity_conflict','承認と反映先の機密区分が異なります。',422);
 if(!['summary','reason'].includes(input.content_field))throw new DomainError('validation_error','Select approved summary or reason',400);
 const content=requireText(input.content_field==='summary'?item.summary:item.payload.details.reason,'approved content',{max:12000});
 let statement;
 if(input.replace_text==null)statement=target.statement.includes(content)?target.statement:target.statement+'\n'+content;
 else{const before=requireText(input.replace_text,'replace_text',{max:12000});if(target.statement.split(before).length!==2)throw new DomainError('application_scope_conflict','置換箇所は現在の反映先に一箇所だけ存在する必要があります。',409);statement=target.statement.replace(before,content+'\n');}
 if(statement===target.statement&&input.replace_text!=null)throw new DomainError('validation_error','No content change',400);
 const preparedKnowledge=await prepareKnowledgeUpdate(db,targetId,{expected_version:target.version,statement,reason:'本人承認済み内容を指定された実ID・版・箇所へ反映'},actor,{mutationId:request,sourceEventId:id,preparedSourceEvent:item});
 if(preparedKnowledge.existing)throw conflict();
 const result={saved:true,operation:'approved_application',request_id:request,approval_event_id:id,approval_revision:hash,approval_request_id:approval.request_id,knowledge_id:targetId,target_version:preparedKnowledge.version,scope:{content_field:input.content_field,mode:statement===target.statement?'already_present':input.replace_text==null?'append':'replace',before:input.replace_text??null},status:'applied'};
 const guard=db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?1,CASE WHEN
 EXISTS(SELECT 1 FROM events_with_review_status WHERE event_id=?2 AND content_hash=?3 AND status=?4 AND evidence_basis='user_confirmed' AND sensitivity=?5)
 AND EXISTS(SELECT 1 FROM owner_review_actions WHERE request_id=?6 AND evidence_event_id=?2 AND actor=?7 AND action IN ('approve','correct'))
 AND (SELECT request_id FROM owner_review_actions WHERE source_type='event' AND source_id=?13 AND json_extract(after_json,'$.application') IS NULL ORDER BY version DESC LIMIT 1)=?6
 AND NOT EXISTS(SELECT 1 FROM work_item_requests WHERE json_extract(result_json,'$.operation')='approved_application' AND json_extract(result_json,'$.approval_event_id')=?2)
 AND coalesce((SELECT max(version) FROM owner_review_actions WHERE source_type='event' AND source_id=?2),0)=?8
 AND (SELECT request_id FROM daily_review_receipts WHERE event_id=?2 AND event_revision=?3) IS ?9
 AND EXISTS(SELECT 1 FROM knowledge WHERE knowledge_id=?10 AND version=?11 AND content_hash=?12 AND sensitivity=?5)
 THEN 1 ELSE 0 END`).bind('application-guard:'+request,id,hash,item.status,item.sensitivity,approval.request_id,approval.actor,input.expected_review_version,input.expected_daily_request,targetId,target.version,targetHash,approval.source_id);
 const after={summary:item.summary,status:'processed',application:result};
 const statements=[guard,...preparedKnowledge.statements,
 db.prepare('INSERT INTO work_item_requests VALUES(?1,?2,?3,?4,?5)').bind(request,actor,fingerprint,stableJson(result),at),
 db.prepare('INSERT INTO owner_review_actions VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)').bind(request,'event',id,input.expected_review_version+1,hash,input.expected_daily_request,'approve','processed','承認済み内容を指定された既存情報へ反映',stableJson({summary:item.summary,status:item.status}),stableJson(after),id,actor,at)];
 return {statements,result};
}
export async function saveApprovedApplication(db,input,actor){
 owner(actor);const prepared=await prepareApprovedApplication(db,input,actor);
 if(!prepared.existing)try{await db.batch(prepared.statements);}catch(e){
  const replay=await db.prepare('SELECT actor,fingerprint,result_json FROM work_item_requests WHERE request_id=?1').bind(input.request_id).first();
  if(replay?.actor===actor&&replay.fingerprint===await sha256Hex(stableJson({actor,input})))return {...JSON.parse(replay.result_json),duplicate:true,readback:await getKnowledge(db,input.knowledge_id)};
  if(/CHECK constraint|UNIQUE constraint/i.test(String(e)))throw conflict();throw e;
 }
 return {...prepared.result,duplicate:!!prepared.existing,readback:await getKnowledge(db,input.knowledge_id)};
}
