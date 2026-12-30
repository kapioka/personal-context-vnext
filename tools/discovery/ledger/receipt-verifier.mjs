// Format-independent receipt adapter; no network calls of its own.
// An actual transport must persist the acceptance binding before readback.
// readStoredMessage and getAcceptedReceipt are independent, trusted server calls.
// Never pass model-supplied response JSON into these dependency functions.
import { sha256Hex } from '../../../src/domain/utils.js';
export function createReceiptVerifier({authorId,roomId,getAcceptedReceipt,readStoredMessage}={}) {
 return async (requestId,receiptId)=>{
   if(!authorId||!roomId||typeof getAcceptedReceipt!=='function'||typeof readStoredMessage!=='function')return null;
   const a=await getAcceptedReceipt(requestId);
   if(!a||a.status!=='accepted'||a.requestId!==requestId||a.messageId!==receiptId||a.roomId!==roomId)return null;
   const r=await readStoredMessage(receiptId,roomId), m=r?.message;
   if(r?.partial!==false||r.room_id!==roomId||!m||m.message_id!==receiptId||m.channel!=='chatgpt'||m.author!=='aeon'||m.author_id!==authorId||m.deleted_at!==null||typeof m.content?.text!=='string')return null;
   return {accepted:true,requestId,messageId:receiptId,roomId,sender:'configured_dot',proposalDigest:await sha256Hex(m.content.text),partial:false,deleted:false,sentAt:m.sent_at};
 };
}
