import {DomainError} from '../domain/errors.js';
import {nowIso,requireStableId,requireText,stableJson,sha256Hex} from '../domain/utils.js';
import {getEvent,prepareEventIngestion} from '../domain/events.js';
import {getKnowledge,prepareKnowledgeUpdate} from '../domain/knowledge.js';
import {approvedApplicationState,prepareApprovedApplication} from './approved-application.js';
import {getInsightJudgment} from './insight-judgments.js';

const conflict=()=>new DomainError('review_revision_conflict','状態が更新されています。再表示して内容と履歴を確認してください。',409);
const owner=actor=>{if(!actor?.startsWith('access:'))throw new DomainError('owner_required','本人の確認が必要です。',403);};
// Owner adoption is authoritative for their own choices, not verification of an external claim.
const ownerChoiceKinds=new Set(['decision','preference','policy']);
const allowed=new Set(['request_id','source_type','source_id','expected_revision','expected_status','expected_review_version','action','reason','patch','application']);
// Migration 0011 allows only approve/correct/defer. An archived result with
// no approval evidence encodes owner dismissal without a schema change.
const publicAction=row=>row.action==='defer'&&row.result_status==='archived'?'dismiss':row.action;
const snapshot=item=>item.event_id?{summary:item.summary,status:item.status,content_hash:item.content_hash}:
  {title:item.title,statement:item.statement,status:item.status,confidence:item.confidence,version:item.version};

export async function getOwnerReview(db,type,id) {
  if(type==='insight')return getInsightJudgment(db,id);
  if(!['event','knowledge'].includes(type))throw new DomainError('validation_error','Unknown review source',400);
  requireStableId(id,'source_id');
  const item=type==='event'?await getEvent(db,id):await getKnowledge(db,id);
  if(type==='event')item.content_hash=(await db.prepare('SELECT content_hash FROM events WHERE event_id=?1').bind(id).first()).content_hash;
  const history=(await db.prepare('SELECT * FROM owner_review_actions WHERE source_type=?1 AND source_id=?2 ORDER BY version DESC LIMIT 30').bind(type,id).all()).results??[];
  // Only take bounded, linked sources at an allowed sensitivity. An approval receipt
  // is shown in history, never promoted into independent substantiation.
  const evidence_context=type==='knowledge'?(await db.prepare(`
    SELECT e.event_id,e.evidence_basis,e.captured_at,substr(e.summary,1,240) AS summary,
      length(e.summary)>240 AS truncated,ks.relation
    FROM knowledge_sources ks JOIN events e ON e.event_id=ks.event_id
    WHERE ks.knowledge_id=?1 AND e.source_type<>'owner-review'
      AND (e.sensitivity='normal' OR e.sensitivity=?2)
    ORDER BY (ks.relation='contradicts') DESC,e.captured_at DESC,e.event_id LIMIT 3
  `).bind(id,item.sensitivity).all()).results??[]:[];
  const daily=type==='event'?await db.prepare('SELECT request_id FROM daily_review_receipts WHERE event_id=?1 AND event_revision=?2').bind(id,item.content_hash).first():null;
  return {source_type:type,item,revision:type==='event'?item.content_hash:String(item.version),
    review_version:history[0]?.version??0,daily_request:daily?.request_id??null,
    actionable:type==='event'?item.status==='needs_review':['candidate','needs_review'].includes(item.status),
    evidence_context,
    review_effect:type==='knowledge'?(ownerChoiceKinds.has(item.kind)?'owner_choice':'record_only'):'queue_event',
    application:type==='event'?await approvedApplicationState(db,item):null,
    history:history.map(({before_json,after_json,...r})=>({...r,action:publicAction(r),before:JSON.parse(before_json),after:JSON.parse(after_json)}))};
}

export async function saveOwnerReview(db,input,actor,at=nowIso()) {
  owner(actor);
  if(input.source_type==='insight')throw new DomainError('validation_error','Insight judgment uses insight-judgment, not content approval',400);
  if(Object.keys(input).some(k=>!allowed.has(k)))throw new DomainError('validation_error','Unexpected review field',400);
  const request=requireStableId(input.request_id,'request_id'),id=requireStableId(input.source_id,'source_id');
  if(!['approve','correct','defer','dismiss'].includes(input.action))throw new DomainError('validation_error','Invalid review action',400);
  const fingerprint=await sha256Hex(stableJson({actor,input}));
  const prior=await db.prepare('SELECT * FROM work_item_requests WHERE request_id=?1').bind(request).first();
  if(prior){
    if(prior.actor!==actor||prior.fingerprint!==fingerprint)throw new DomainError('idempotency_conflict','確認用IDの内容が変わっています。',409);
    return {...JSON.parse(prior.result_json),duplicate:true,readback:await getOwnerReview(db,input.source_type,id)};
  }
  const read=await getOwnerReview(db,input.source_type,id),item=read.item,type=read.source_type;
  if(read.application&&input.action!=='defer')throw new DomainError('already_confirmed','内容の本人承認は保存済みです。再承認せず反映先を指定してください。',422);
  const confirms=input.action==='approve'||input.action==='correct';
  if(input.application&&(typeof input.application!=='object'||Array.isArray(input.application)||type!=='event'||!confirms||Object.keys(input.application).some(k=>!['knowledge_id','expected_version','content_field','replace_text'].includes(k))))throw new DomainError('validation_error','Invalid application binding',400);
  if(typeof input.expected_revision!=='string'||input.expected_revision!==read.revision||input.expected_status!==item.status||
    !Number.isInteger(input.expected_review_version)||input.expected_review_version!==read.review_version)throw conflict();
  if(!read.actionable)throw new DomainError('review_not_actionable','確認待ちの項目ではありません。',422);
  const optionalReason=input.action==='approve';
  const reason=requireText(optionalReason&&input.reason===undefined?'':input.reason,'確認・保留・見送りの理由',{min:optionalReason?0:1,max:1000});
  const patch=input.patch??{};
  if(!patch||Array.isArray(patch)||typeof patch!=='object')throw new DomainError('validation_error','Invalid correction',400);
  const fields=type==='knowledge'?['title','statement']:['summary'];
  if(Object.keys(patch).some(k=>!fields.includes(k))||input.action!=='correct'&&Object.keys(patch).length)throw new DomainError('validation_error','Invalid correction fields',400);
  const corrected={};
  if(input.action==='correct'){
    for(const field of fields)corrected[field]=requireText(patch[field],field,{max:field==='title'?500:field==='statement'?12000:4000});
    if(fields.every(f=>corrected[f]===item[f]))throw new DomainError('validation_error','修正内容を入力してください。',400);
  }
  const version=read.review_version+1,status=input.action==='dismiss'?'archived':input.action==='defer'?'needs_review':type==='knowledge'?'active':'processed';
  const result={saved:true,request_id:request,source_type:type,source_id:id,action:input.action,version,status};
  const before=snapshot(item),after={...before,...corrected,status};
  const updatedConfidence=type==='knowledge'&&confirms
    ? (read.review_effect==='owner_choice'?'confirmed':
        corrected.statement!==undefined&&corrected.statement!==item.statement?'tentative':item.confidence)
    : undefined;
  let evidence=null;
  if(confirms){
    const evidenceId='event:owner-review:'+await sha256Hex(request);
    evidence=await prepareEventIngestion(db,{event_id:evidenceId,source_type:'owner-review',source_key:request,
      summary:type==='event'?(corrected.summary??item.summary):`知識の内容を本人が確認: ${corrected.title??item.title}`,
      payload:{project:item.payload?.project??item.payload?.details?.project??item.scope?.project??null,details:{review_target_type:type,review_target_id:id,
        action:input.action,reason,...(type==='knowledge'?{review_effect:read.review_effect}:{}),...(type==='knowledge'?{title:corrected.title??item.title,statement:corrected.statement??item.statement}:{original_event_id:id,original_revision:read.revision})}},
      evidence_basis:'user_confirmed',sensitivity:item.sensitivity,status:type==='event'&&!input.application?'pending':'processed',captured_at:at});
    result.evidence_event_id=evidenceId;
  }
  const table=type==='event'?'events_with_review_status':'knowledge',key=type==='event'?'event_id':'knowledge_id',revision=type==='event'?'content_hash':'CAST(version AS TEXT)';
  const guard=db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?1,CASE WHEN
    EXISTS(SELECT 1 FROM ${table} WHERE ${key}=?2 AND ${revision}=?3 AND status=?4 AND sensitivity=?5)
    AND coalesce((SELECT max(version) FROM owner_review_actions WHERE source_type=?6 AND source_id=?2),0)=?7
    ${type==='event'?'AND (SELECT request_id FROM daily_review_receipts WHERE event_id=?2 AND event_revision=?3) IS ?8':''}
    THEN 1 ELSE 0 END`).bind(`owner-review-guard:${request}`,id,read.revision,item.status,item.sensitivity,type,read.review_version,...(type==='event'?[read.daily_request]:[]));
  const statements=[guard];
  if(evidence)statements.push(evidence.statement,db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid)
    SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM events WHERE event_id=?2 AND content_hash=?3
      AND evidence_basis='user_confirmed' AND sensitivity=?4) THEN 1 ELSE 0 END`)
    .bind(`owner-review-evidence:${request}`,evidence.event.event_id,evidence.event.content_hash,item.sensitivity));
  if(type==='knowledge'){
    const prepared=await prepareKnowledgeUpdate(db,id,{expected_version:item.version,...corrected,status,
      ...(updatedConfidence!==undefined?{confidence:updatedConfidence}:{}),reason:reason||'本人が記録を確認'},actor,
      {mutationId:request,...(evidence?{sourceEventId:evidence.event.event_id,preparedSourceEvent:evidence.event}:{})});
    if(prepared.existing)throw conflict();
    statements.push(...prepared.statements);after.version=prepared.version;
    if(updatedConfidence!==undefined)after.confidence=updatedConfidence;
  }
  const approval={request_id:request,source_type:type,source_id:id,source_revision:read.revision,action:input.action,actor,after_json:stableJson(after)};
  let application=null;
  if(input.application){application=await prepareApprovedApplication(db,{...input.application,request_id:request+':application',approval_event_id:evidence.event.event_id,expected_approval_revision:evidence.event.content_hash,expected_status:'processed',expected_review_version:0,expected_daily_request:null},actor,{prepared:{proof:evidence.event,approval},at});result.application=application.result;}
  statements.push(db.prepare('INSERT INTO work_item_requests VALUES(?1,?2,?3,?4,?5)').bind(request,actor,fingerprint,stableJson(result),at),
    db.prepare('INSERT INTO owner_review_actions VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)')
    .bind(request,type,id,version,read.revision,read.daily_request,input.action==='dismiss'?'defer':input.action,status,reason,stableJson(before),stableJson(after),evidence?.event.event_id??null,actor,at));
  if(application)statements.push(...application.statements);
  try{await db.batch(statements);}catch(error){
    const replay=await db.prepare('SELECT actor,fingerprint,result_json FROM work_item_requests WHERE request_id=?1').bind(request).first();
    if(replay?.actor===actor&&replay.fingerprint===fingerprint)return {...JSON.parse(replay.result_json),duplicate:true,readback:await getOwnerReview(db,type,id)};
    if(/CHECK constraint|UNIQUE constraint/i.test(String(error)))throw conflict();
    throw error;
  }
  return {...result,readback:await getOwnerReview(db,type,id)};
}
