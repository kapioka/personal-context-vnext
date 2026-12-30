const $=id=>document.getElementById(id);
let proposal=null,preview=null,plan=null,busy=false,uncertain=null,blocked=false;
const api='/api/v1/dashboard/knowledge-maintenance';
function text(id,value){$(id).textContent=value}
function controls(){for(const id of ['preview','approve','apply','cancel','refresh-plan','context-read'])$(id).disabled=busy||blocked;
 $('preview').disabled||= !proposal;$('approve').disabled||= !preview||Boolean(plan);
 $('apply').disabled||= !plan||plan.status!=='approved'||plan.expired||plan.remaining_today===0;
 $('cancel').disabled||= !plan||plan.status!=='approved'||plan.expired;
 $('proposal-file').disabled=busy||blocked;$('plan-id').disabled=busy||blocked;
 $('check-original').hidden=!uncertain;$('check-original').disabled=busy;
}
async function request(path,input){const response=await fetch(path,input?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)}:{});
 const result=await response.json();if(!response.ok||result.ok===false)throw new Error(result.error?.message??`取得できませんでした (${response.status})`);
 return result.data??result;
}
async function run(action){busy=true;text('operation-error','');controls();try{await action()}catch(error){blocked=true;text('operation-error',`${error.message}。処理を停止しました。自動再送はしません。${uncertain?' 元の要求: '+Object.values(uncertain)[0]:''}`)}finally{busy=false;controls()}}
async function write(action,input,identity){uncertain=identity;controls();const result=await request(`${api}/${action}`,input);uncertain=null;return result}
function showPlan(p){plan=p;$('plan-id').value=p.plan_id;text('plan-summary',`${p.mode==='concentrated'?'集中整理':'通常整理'} / 状態: ${p.status} / 点検済み ${p.reviewed}件 / 残り ${p.remaining}件 / 本日の残り ${p.remaining_today??'未取得'}件 / 期限 ${p.expires_at}`);
 if(p.verification){const v=p.verification;text('verification-summary',`保存照合: ${v.status} / 点検記録 ${v.matched_receipts}/${v.applied_focals} / 関係候補 ${v.matched_relations}/${v.expected_relations}`);if(v.status==='mismatch')throw new Error('承認計画と保存結果が一致しません。自動修復せず停止します')}else text('verification-summary','');controls()}
function showPreview(p){text('preview-summary',`${p.mode==='concentrated'?'集中整理':'通常整理'}: ${p.focal_count}件、追加する関係候補 ${p.link_count}件。全整理を合わせて1日${p.daily_limit}件まで。期限: ${p.expires_at}`);const container=$('preview-items');container.replaceChildren();
 for(const item of p.items){const section=document.createElement('section');section.className='panel';const h=document.createElement('h3');h.textContent=item.title;section.append(h);
  const reason=document.createElement('p');reason.textContent=`${item.outcome}: ${item.reason}`;section.append(reason);
  for(const link of item.links){const row=document.createElement('p');row.textContent=`${link.relation_type} → ${link.title}（未確認の候補）`;section.append(row)}container.append(section)}
}
$('proposal-file').addEventListener('change',()=>run(async()=>{proposal=null;preview=null;plan=null;const file=$('proposal-file').files[0];if(!file)return;
 if(file.size>60*1024)throw new Error('ファイルは60 KiB以内にしてください');proposal=JSON.parse(await file.text());text('plan-summary','');text('verification-summary','');text('preview-summary','ファイルを読み込みました。現在の出典と照合してください。');$('preview-items').replaceChildren()}));
$('preview').addEventListener('click',()=>run(async()=>{preview=await request(`${api}/preview`,proposal);showPreview(preview)}));
$('approve').addEventListener('click',()=>run(async()=>{const input={...proposal,plan_hash:preview.plan_hash,request_id:`maintenance-approval:${crypto.randomUUID()}`};
 const result=await write('approve',input,{approval_request_id:input.request_id});showPlan(await request(`${api}?plan_id=${encodeURIComponent(result.plan_id)}`));text('operation-status','表示した整理案を承認しました。')}));
$('refresh-plan').addEventListener('click',()=>run(async()=>showPlan(await request(`${api}?plan_id=${encodeURIComponent($('plan-id').value.trim())}&verify=true`))));
$('apply').addEventListener('click',()=>run(async()=>{for(let batch=0;batch<40;batch++){
 const input={plan_id:plan.plan_id,request_id:`maintenance-apply:${crypto.randomUUID()}`,action:'apply'};
 await write('apply',input,{apply_request_id:input.request_id});showPlan(await request(`${api}?plan_id=${encodeURIComponent(input.plan_id)}`));
 if(plan.status!=='approved'||plan.expired||plan.remaining_today===0)break;
 }showPlan(await request(`${api}?plan_id=${encodeURIComponent(plan.plan_id)}&verify=true`));text('operation-status',plan.remaining_today===0&&plan.remaining?'本日の一時整理枠を使いました。保存済み分を照合しました。残りは期限内に改めて適用できます。':'承認済みの整理を保存し、計画との一致を照合しました。')}));
$('cancel').addEventListener('click',()=>run(async()=>{const input={plan_id:plan.plan_id,request_id:`maintenance-cancel:${crypto.randomUUID()}`,action:'cancel'};
 await write('apply',input,{apply_request_id:input.request_id});showPlan(await request(`${api}?plan_id=${encodeURIComponent(input.plan_id)}`));text('operation-status','残りの適用を取り消しました。保存済みの履歴は保持しています。')}));
$('check-original').addEventListener('click',()=>run(async()=>{const identity=uncertain;const query=new URLSearchParams(identity);const result=await request(`${api}?${query}`);
 if(result.found===false)throw new Error('元の要求の保存結果を確認できませんでした');showPlan(result);uncertain=null;text('operation-status','元の要求の保存結果を確認しました。停止状態は維持します。再開は状況を確認してから画面を開き直してください。')}));
$('context-read').addEventListener('click',()=>run(async()=>{
 const ids=$('context-ids').value.split(/[\s,]+/).filter(Boolean),sensitivity=$('context-sensitivity').value;
 const input=ids.length?{knowledge_ids:ids,sensitivity}:{offset:Number($('context-offset').value),limit:20,sensitivity};
 const result=await request(`${api}/context`,input),blob=new Blob([JSON.stringify(result,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),link=document.createElement('a');
 link.href=url;link.download='knowledge-maintenance-context.json';link.click();URL.revokeObjectURL(url);
 text('context-summary',`${result.items.length}件を保存しました。${result.page?.has_more?'続きの一覧も取得してください。':''}${result.items.some(k=>k.context_complete===false)?'非公開の根拠を含む記録があります。根拠不足は保留してください。':''}`);
}));
controls();
