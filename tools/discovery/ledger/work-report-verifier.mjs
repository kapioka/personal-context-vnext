import {reviewDay} from '../../../src/domain/time.js';
// Optional readback adapter for an existing scheduled Work report. No sender,
// schedule mutation, D1 mutation or platform requests in this module.
import {sha256Hex} from '../../../src/domain/utils.js';
const stableId=x=>typeof x==='string'&&/^[A-Za-z0-9._:-]{3,200}$/.test(x);
const time=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))?Date.parse(x):NaN;
const dateJst=reviewDay;
const maxLagMs=60000; // Chat item commit can follow the recorded run completion.
const mark=/【(?:発見記録|通常提案|追加提案)/u;
const normalize=x=>x?.structuredContent?.structuredContent??x?.structuredContent??x;
const boundedText=x=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=2000&&!mark.test(x)&&!/[\x00-\x08\x0b-\x1f]/.test(x);

// The server-owned presentation adapter must render this exact block before
// reservation; the digest binds the entire single Discovery section, including
// ordinary proposal count/content. Do not trust model-supplied digest/markers.
export function renderWorkDiscoveryBlock({requestId,ordinary=[],proposal}={}) {
 if(!stableId(requestId)||!Array.isArray(ordinary)||ordinary.length>1||!ordinary.every(boundedText)||!boundedText(proposal))return null;
 return [`【発見記録 ${requestId}】`,...ordinary.flatMap(s=>['【通常提案】',s]),'【追加提案】',proposal,`【発見記録終了 ${requestId}】`].join('\n');
}
export function extractWorkDiscoveryBlock(text,requestId,ordinaryCount){
 if(typeof text!=='string'||text.length>64000||!stableId(requestId)||![0,1].includes(ordinaryCount))return null;
 // Never search/accept a fragment of a second or malformed envelope.
 const lines=text.split('\n'), markers=lines.map((l,i)=>mark.test(l)?{l,i}:null).filter(Boolean);
 const expected=[`【発見記録 ${requestId}】`,...Array(ordinaryCount).fill('【通常提案】'),'【追加提案】',`【発見記録終了 ${requestId}】`];
 if(markers.length!==expected.length||!markers.every((m,i)=>m.l===expected[i]))return null;
 const pieces=markers.slice(1,-1).map((m,i)=>lines.slice(m.i+1,markers[i+2].i).join('\n'));
 if(!pieces.every(boundedText)||markers[1].i!==markers[0].i+1)return null;
 const block=lines.slice(markers[0].i,markers.at(-1).i+1).join('\n');
 return renderWorkDiscoveryBlock({requestId,ordinary:pieces.slice(0,-1),proposal:pieces.at(-1)})===block?block:null;
}

// Independently compare the provider's run record with the stored assistant
// message. This function can also verify an ordinary report with no proposals.
// It does not claim a notification was delivered or read by the owner.
export function matchLatestWorkReport(taskResponse,chatResponse,{scheduleId,conversationId}={}){
 if(!stableId(scheduleId)||!stableId(conversationId))return null;
 const task=normalize(taskResponse),chat=normalize(chatResponse);
 if(task?.automations?.length!==1||chat?.threadId!==conversationId||!Array.isArray(chat.items))return null;
 const a=task.automations[0], run=a?.run_details?.last_run, result=a?.run_details?.latest_result;
 if(a.id!==scheduleId||a.conversation_id!==conversationId||run?.recorded_status!=='completed'||!stableId(run.id)||result?.run_id!==run.id||result.is_failure_message!==false||result.content_truncated!==false||result.requires_user_action!==false||typeof result.content_text!=='string'||result.content_text.length>64000||!result.content_text||run.chat_ref?.type!=='chatgpt'||run.chat_ref.id!==conversationId||result.chat_ref?.type!=='chatgpt'||result.chat_ref.id!==conversationId||result.scheduled_for!==run.scheduled_for)return null;
 const scheduled=time(run.scheduled_for),start=time(run.started_at),end=time(run.completed_at),created=time(result.created_at),completed=time(result.completed_at);
 if(![scheduled,start,end,created,completed].every(Number.isFinite)||start>end||created<start||created>end+maxLagMs||completed<created||Math.abs(completed-end)>maxLagMs)return null;
 // A page with omitted older history can still prove a *specific* latest report
 // when it contains the complete exact message; it proves no absence elsewhere.
 const matching=chat.items.filter(m=>m.role==='assistant'&&m.truncated===false&&stableId(m.id)&&Number.isFinite(m.startedAtMs)&&m.startedAtMs>=start&&m.startedAtMs<=end+maxLagMs&&m.text===result.content_text);
 if(matching.length!==1)return null;
 const m=matching[0];return {messageId:m.id,runId:run.id,scheduledDay:dateJst(scheduled),startedAt:run.started_at,completedAt:run.completed_at,sentAt:new Date(m.startedAtMs).toISOString(),reportText:m.text};
}

export function createWorkReportVerifier({scheduleId,conversationId,readSchedule,readChat}={}){
 return async (requestId,receiptId,binding)=>{
   if(typeof readSchedule!=='function'||typeof readChat!=='function'||!stableId(requestId)||!stableId(receiptId)||binding?.transportKind!=='scheduled_work'||binding.scheduleId!==scheduleId||binding.roomId!==conversationId||![0,1].includes(binding.ordinaryCount))return null;
   const t=await readSchedule(scheduleId), c=await readChat(conversationId);
   const found=matchLatestWorkReport(t,c,{scheduleId,conversationId});
   if(!found||found.messageId!==receiptId||found.scheduledDay!==binding.runDay)return null;
   const claimed=time(binding.attemptedAt);if(!Number.isFinite(claimed)||claimed<time(found.startedAt)||claimed>time(found.completedAt)||claimed>time(found.sentAt))return null;
   const block=extractWorkDiscoveryBlock(found.reportText,requestId,binding.ordinaryCount);if(!block)return null;
   const proposalDigest=await sha256Hex(block);if(proposalDigest!==binding.proposalDigest)return null;
   return {runVerified:true,requestId,messageId:receiptId,roomId:conversationId,sender:'scheduled_work',proposalDigest,partial:false,deleted:false,sentAt:found.sentAt,runId:found.runId};
 };
}
