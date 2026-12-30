import { DomainError } from '../domain/errors.js';
import { nowIso, requireStableId, requireText, sha256Hex, stableJson } from '../domain/utils.js';
import { getTask } from '../domain/tasks.js';
import { projectTaskCurrent } from '../domain/task-current.js';
import { getOwnerReview } from './owner-reviews.js';
import { getResumeCapsule } from '../context/service.js';
import { readWorkItems,workKey } from './work-items.js';
import { ENGINEERING_REPOSITORIES } from '../engineering/issues.js';

function owner(actor){if(!actor?.startsWith('access:'))throw new DomainError('owner_required','Owner action required',403);}
function version(v){if(!Number.isInteger(v)||v<0)throw new DomainError('validation_error','Expected version required',400);return v;}
const conflict=()=>new DomainError('revision_conflict','State changed; reload and read the receipt before retry',409);
async function receipt(db,input,actor) {
  owner(actor);const id=requireStableId(input.request_id,'request_id'),fingerprint=await sha256Hex(stableJson({actor,input}));
  const prior=await db.prepare('SELECT * FROM work_item_requests WHERE request_id=?1').bind(id).first();
  if(prior && (prior.actor!==actor||prior.fingerprint!==fingerprint))throw new DomainError('idempotency_conflict','Request identity changed',409);
  return {id,fingerprint,prior:prior?JSON.parse(prior.result_json):null};
}
function ledger(db,r,actor,result,at){return db.prepare('INSERT INTO work_item_requests VALUES(?1,?2,?3,?4,?5)').bind(r.id,actor,r.fingerprint,stableJson(result),at);}
function guard(db,sql,params){return db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?,CASE WHEN ${sql} THEN 1 ELSE 0 END`).bind(`work-guard:${crypto.randomUUID()}`,...params);}

export async function saveWorkItemLink(db,input,actor,at=nowIso()) {
  const r=await receipt(db,input,actor);if(r.prior)return {...r.prior,duplicate:true};
  const id=requireStableId(input.link_id,'link_id'),expected=version(input.expected_version);
  const current=await db.prepare('SELECT * FROM work_item_links WHERE link_id=?1').bind(id).first();
  if((current?.version??0)!==expected)throw conflict();
  if(!['same_case','related'].includes(input.relation)||typeof input.active!=='boolean')throw new DomainError('validation_error','Invalid link',400);
  const all=await readWorkItems(db,{sensitivity:'restricted',at});
  const visible=new Set(all.items.map(i=>i.key));
  const a=workKey(input.left_type,input.left_id),b=workKey(input.right_type,input.right_id);
  if(a===b||!visible.has(a)||!visible.has(b))throw new DomainError('source_not_found','Both source identities must exist',404);
  if(current && [current.left_type,current.left_id,current.right_type,current.right_id,current.relation].join('|')!==[input.left_type,input.left_id,input.right_type,input.right_id,input.relation].join('|'))throw new DomainError('link_identity_conflict','Unlink the existing relation; endpoints are immutable',409);
  const basis=requireText(input.basis,'basis',{max:800}),result={saved:true,link_id:id,version:expected+1,active:input.active};
  try{await db.batch([
    guard(db,expected?'EXISTS(SELECT 1 FROM work_item_links WHERE link_id=? AND version=?)':'NOT EXISTS(SELECT 1 FROM work_item_links WHERE link_id=?)',expected?[id,expected]:[id]),
    db.prepare(`INSERT INTO work_item_links VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(link_id) DO UPDATE SET active=excluded.active,version=excluded.version,basis=excluded.basis,updated_at=excluded.updated_at`)
      .bind(id,input.left_type,input.left_id,input.right_type,input.right_id,input.relation,input.active?1:0,expected+1,basis,at),ledger(db,r,actor,result,at)
  ]);}catch{throw conflict();}
  const readback=await db.prepare('SELECT * FROM work_item_links WHERE link_id=?1').bind(id).first();
  return {...result,readback};
}

function evidenceRefs(value) {
  if(!Array.isArray(value)||value.length>12)throw new DomainError('validation_error','Up to twelve typed evidence IDs required',400);
  const result=value.map(r=>{
    if(!['issue','artifact','deploy','acceptance'].includes(r.type))throw new DomainError('validation_error','Invalid evidence type',400);
    const id=requireText(r.id,'ref_id',{max:300}),note=requireText(r.note,'evidence note',{max:800});
    if(r.type==='issue'&&!ENGINEERING_REPOSITORIES.some(repo=>id.startsWith(repo+'#')&&/^[1-9][0-9]*$/.test(id.slice(repo.length+1))))throw new DomainError('validation_error','Issue must be in configured scope',400);
    return {type:r.type,id,note};
  });
  if(new Set(result.map(r=>r.type+':'+r.id)).size!==result.length)throw new DomainError('validation_error','Duplicate evidence IDs',400);
  return result;
}

export async function getTaskSituation(db,taskId,knownTask=null) {
  const task=knownTask??await getTask(db,taskId);
  const results=await db.batch([
    db.prepare('SELECT s.*,r.result_json FROM task_situation_revisions s JOIN work_item_requests r ON r.request_id=s.request_id WHERE s.task_id=?1 ORDER BY s.version DESC LIMIT 30').bind(taskId),
    db.prepare('SELECT * FROM task_evidence_refs WHERE task_id=?1 ORDER BY ref_type,ref_id').bind(taskId),
    db.prepare('SELECT * FROM external_reflection_outbox WHERE task_id=?1 ORDER BY created_at DESC LIMIT 30').bind(taskId)
  ]);
  const base=projectTaskCurrent(task,results[0].results?.[0]);
  const capsule=await getResumeCapsule(db,{target_type:'task',target_id:taskId},null,{current:base});
  return {task,current:capsule?.current??base,history:(results[0].results??[]).map(({result_json,...r})=>{
    const result=JSON.parse(result_json);
    return {...r,evidence:JSON.parse(r.evidence_json),stale:r.task_version!==task.version,
      ...(result.operation==='task_report'?{report:{outcome:result.outcome,monitoring_target:result.monitoring_target??null,follow_up_task_id:result.follow_up_task_id??null}}:{})};
  }),
    refs:(results[1].results??[]).map(r=>({...r,detail:JSON.parse(r.detail_json)})),outbox:results[2].results??[]};
}

export async function saveTaskSituation(db,input,actor,at=nowIso()) {
  return saveSituation(db,input,actor,at);
}

// The owner's report and explicit outcome are the evidence; internal identities
// are generated here, never supplied or looked up by the person using the form.
export async function saveTaskReport(db,input,actor,at=nowIso()) {
  owner(actor);
  if(Object.keys(input).some(k=>!['request_id','task_id','expected_task_version','expected_status','expected_version','report','outcome','monitoring_target'].includes(k)))throw new DomainError('validation_error','Unexpected report field',400);
  const request=requireStableId(input.request_id,'request_id'),report=requireText(input.report,'現状の報告',{max:2000});
  if(!['continue','complete','complete_and_monitor'].includes(input.outcome))throw new DomainError('validation_error','報告後の扱いを選んでください。',400);
  const monitoring=input.outcome==='complete_and_monitor'?requireText(input.monitoring_target,'次回も確認する対象',{max:800}):null;
  if(input.outcome!=='complete_and_monitor'&&Object.hasOwn(input,'monitoring_target'))throw new DomainError('validation_error','次回確認を選んだときだけ監視対象を入力してください。',400);
  if(input.outcome==='continue'&&!['open','in_progress','blocked','deferred'].includes(input.expected_status))throw new DomainError('invalid_task_transition','完了済みの作業を継続中には戻せません。次回確認を選んでください。',422);
  const completed=input.outcome!=='continue';
  const acceptance=completed?[{type:'acceptance',id:'acceptance:'+await sha256Hex(request),note:report.slice(0,800)}]:[];
  return saveSituation(db,{request_id:request,task_id:input.task_id,expected_task_version:input.expected_task_version,expected_status:input.expected_status,expected_version:input.expected_version,
    current_state:report,next_step:monitoring??(completed?'このTaskの次作業なし':'次回も現状を確認する'),evidence_basis:'user_explicit',evidence_refs:acceptance,complete:completed&&input.expected_status!=='done'},actor,at,
    {receiptInput:input,report:{operation:'task_report',outcome:input.outcome,monitoring_target:monitoring},monitoring});
}

async function saveSituation(db,input,actor,at,options={}) {
  if(Object.keys(input).some(k=>!['request_id','task_id','expected_task_version','expected_status','expected_version','current_state','next_step','evidence_basis','evidence_refs','complete','fulfilled_requests'].includes(k)))throw new DomainError('validation_error','Unexpected situation field',400);
  const r=await receipt(db,options.receiptInput??input,actor);if(r.prior)return {...r.prior,duplicate:true,readback:await getTaskSituation(db,r.prior.task_id)};
  const task=await getTask(db,requireStableId(input.task_id,'task_id'));
  if(task.version!==version(input.expected_task_version)||task.status!==input.expected_status)throw conflict();
  const expected=version(input.expected_version),latest=await db.prepare('SELECT max(version) AS version FROM task_situation_revisions WHERE task_id=?1').bind(task.task_id).first();
  if((latest?.version??0)!==expected)throw conflict();
  const currentState=requireText(input.current_state,'current_state',{max:2000}),nextStep=requireText(input.next_step,'next_step',{max:800});
  if(input.evidence_basis!=='user_explicit')throw new DomainError('explicit_owner_evidence_required','Owner must explicitly confirm situation/completion',422);
  const refs=evidenceRefs(input.evidence_refs??[]),complete=input.complete===true;
  const fulfilled=input.fulfilled_requests??[];
  if(!Array.isArray(fulfilled)||fulfilled.length>8||new Set(fulfilled.map(f=>f?.event_id)).size!==fulfilled.length)throw new DomainError('validation_error','Invalid fulfilled requests',400);
  if(fulfilled.length&&(!complete&&task.status!=='done'||!refs.some(e=>e.type==='acceptance')))throw new DomainError('completion_evidence_required','Only an accepted completed Task can settle a fulfilled request',422);
  const requestReviews=[];
  for(const f of fulfilled){
    if(!f||Object.keys(f).some(k=>!['event_id','expected_revision','expected_review_version','expected_daily_request'].includes(k)))throw new DomainError('validation_error','Invalid fulfilled request fields',400);
    const read=await getOwnerReview(db,'event',f.event_id);
    if(read.revision!==f.expected_revision||read.review_version!==f.expected_review_version||read.daily_request!==f.expected_daily_request)throw conflict();
    if(!read.actionable||!['user_explicit','user_confirmed'].includes(read.item.evidence_basis))throw new DomainError('fulfilled_request_required','Select an explicit owner request awaiting review',422);
    if(read.item.sensitivity!==task.sensitivity)throw new DomainError('sensitivity_conflict','Request and Task sensitivity must match',422);
    requestReviews.push(read);
  }
  if(complete && (!['open','in_progress'].includes(task.status)||!refs.some(e=>e.type==='acceptance')))throw new DomainError('completion_evidence_required','Completion requires a current actionable Task and acceptance evidence',422);
  const nextVersion=task.version+(complete?1:0),result={saved:true,task_id:task.task_id,version:expected+1,task_version:nextVersion,status:complete?'done':task.status,request_id:r.id,...options.report};
  const statements=[guard(db,'EXISTS(SELECT 1 FROM tasks WHERE task_id=? AND version=? AND status=?) AND coalesce((SELECT max(version) FROM task_situation_revisions WHERE task_id=?),0)=?',
    [task.task_id,task.version,task.status,task.task_id,expected]),ledger(db,r,actor,result,at),
    db.prepare('INSERT INTO task_situation_revisions VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)').bind(r.id,task.task_id,expected+1,nextVersion,currentState,nextStep,stableJson(refs),actor,at)];
  for(const ref of refs)statements.push(db.prepare(`INSERT INTO task_evidence_refs VALUES(?1,?2,?3,?4,?5,?6,?7)
    ON CONFLICT(task_id,ref_type,ref_id) DO UPDATE SET version=excluded.version,detail_json=excluded.detail_json,request_id=excluded.request_id,created_at=excluded.created_at`)
    .bind(task.task_id,ref.type,ref.id,expected+1,stableJson({note:ref.note,evidence_basis:'user_explicit'}),r.id,at));
  for(const read of requestReviews){
    const eventId=read.item.event_id,actionRequest=`fulfilled:${await sha256Hex(r.id+':'+eventId)}`;
    const actionResult={saved:true,source_type:'event',source_id:eventId,status:'processed',fulfilled_by:task.task_id,request_id:actionRequest};
    statements.push(guard(db,`EXISTS(SELECT 1 FROM events_with_review_status WHERE event_id=? AND content_hash=? AND status='needs_review' AND evidence_basis=? AND sensitivity=?)
      AND coalesce((SELECT max(version) FROM owner_review_actions WHERE source_type='event' AND source_id=?),0)=?
      AND (SELECT request_id FROM daily_review_receipts WHERE event_id=? AND event_revision=?) IS ?`,
      [eventId,read.revision,read.item.evidence_basis,task.sensitivity,eventId,read.review_version,eventId,read.revision,read.daily_request]),
      ledger(db,{id:actionRequest,fingerprint:await sha256Hex(stableJson({actor,task_id:task.task_id,event_id:eventId,parent_request:r.id}))},actor,actionResult,at),
      db.prepare('INSERT INTO owner_review_actions VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)')
        .bind(actionRequest,'event',eventId,read.review_version+1,read.revision,read.daily_request,'approve','processed',
          `本人が依頼の実施完了を確認: ${task.task_id} / ${currentState}`,
          stableJson({summary:read.item.summary,status:read.item.status}),stableJson({summary:read.item.summary,status:'processed',fulfilled_by:task.task_id,acceptance:refs}),null,actor,at),
      db.prepare('INSERT INTO work_item_links VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)')
        .bind(`work-link:${actionRequest}`,'task',task.task_id,'event',eventId,'same_case',1,1,'本人がTaskの受入根拠と依頼実施完了を照合',at));
  }
  if(options.monitoring) {
    const hash=await sha256Hex(r.id),id='task:follow-up:'+hash,followRequest='follow-up:'+hash;
    const nextTask={task_id:id,title:('次回確認：'+options.monitoring).slice(0,500),description:`完了した作業：${task.title}\n現状の報告：${currentState}\n次回も確認する対象：${options.monitoring}`,
      status:'open',project_key:task.project_key??null,due_at:null,deferred_until:null,origin_event_id:null,sensitivity:task.sensitivity};
    const followResult={saved:true,operation:'monitoring_follow_up',task_id:id,parent_task_id:task.task_id,request_id:followRequest,version:1,status:'open'};
    statements.push(db.prepare(`INSERT INTO tasks (task_id,title,description,status,project_key,due_at,deferred_until,origin_event_id,sensitivity,content_hash,version,last_mutation_id,created_at,completed_at,updated_at)
      VALUES(?1,?2,?3,'open',?4,NULL,NULL,NULL,?5,?6,1,?7,?8,NULL,?8)`)
      .bind(id,nextTask.title,nextTask.description,nextTask.project_key,nextTask.sensitivity,await sha256Hex(stableJson(nextTask)),followRequest,at),
      ledger(db,{id:followRequest,fingerprint:await sha256Hex(stableJson({actor,parent_request:r.id,task:nextTask}))},actor,followResult,at),
      db.prepare('INSERT INTO task_situation_revisions VALUES(?1,?2,1,1,?3,?4,?5,?6,?7)').bind(followRequest,id,'次回確認待ち',options.monitoring,'[]',actor,at),
      db.prepare("INSERT INTO work_item_links VALUES(?1,'task',?2,'task',?3,'related',1,1,?4,?5)").bind('work-link:'+followRequest,task.task_id,id,'本人が完了後の次回確認を指定',at));
    result.follow_up_task_id=id;
  }
  result.fulfilled_requests=requestReviews.map(read=>read.item.event_id);
  // Build the receipt after the complete result is known.
  statements[1]=ledger(db,r,actor,result,at);
  if(complete) {
    const contentHash=await sha256Hex(stableJson({task_id:task.task_id,title:task.title,description:task.description??null,status:'done',project_key:task.project_key??null,due_at:task.due_at??null,deferred_until:null,origin_event_id:task.origin_event_id??null,sensitivity:task.sensitivity}));
    statements.push(db.prepare("UPDATE tasks SET status='done',deferred_until=NULL,version=?1,completed_at=?2,updated_at=?2,content_hash=?3,last_mutation_id=?4 WHERE task_id=?5").bind(nextVersion,at,contentHash,r.id,task.task_id));
    // Completion enqueues an intent, never sends a GitHub mutation.
    const links=(await db.prepare(`SELECT l.*,c.repository,c.issue_id FROM work_item_links l JOIN engineering_issue_cache c ON
      ((l.left_type='github_issue' AND l.left_id=c.issue_id) OR (l.right_type='github_issue' AND l.right_id=c.issue_id))
      JOIN engineering_issue_sync s ON s.repository=c.repository AND s.generation=c.generation
      WHERE l.active=1 AND l.relation='same_case' AND ((l.left_type='task' AND l.left_id=?1) OR (l.right_type='task' AND l.right_id=?1))`).bind(task.task_id).all()).results??[];
    for(const l of links)if(ENGINEERING_REPOSITORIES.includes(l.repository)) {
      statements.push(guard(db,"EXISTS(SELECT 1 FROM work_item_links WHERE link_id=? AND version=? AND active=1)",[l.link_id,l.version]));
      statements.push(db.prepare("INSERT OR IGNORE INTO external_reflection_outbox VALUES(?1,?2,?3,?4,'close','pending',?5,?6,NULL,?7)")
        .bind(`outbox:${r.id}:${l.issue_id}`,task.task_id,l.repository,l.issue_id,stableJson(refs),at,r.id));
    }
  }
  try{await db.batch(statements);}catch(error){
    const replay=await receipt(db,options.receiptInput??input,actor);
    if(replay.prior)return {...replay.prior,duplicate:true,readback:await getTaskSituation(db,task.task_id)};
    if(/CHECK constraint|UNIQUE constraint/i.test(String(error)))throw conflict();
    throw error;
  }
  return {...result,readback:await getTaskSituation(db,task.task_id)};
}
