import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const editor=source.slice(source.indexOf('async function ownerReviewEditor('),source.indexOf('async function loadTasks('));
const elementHelper=source.slice(source.indexOf('function el('),source.indexOf('async function api('));
class Element {
  constructor(tag){this.tag=tag;this.children=[];this.attributes={};this.value='';this.textContent='';this.listeners={};this.disabled=false;this.isConnected=true;}
  append(...nodes){this.children.push(...nodes);}
  setAttribute(k,v){this.attributes[k]=v;}
  addEventListener(k,fn){this.listeners[k]=fn;}
  focus(){this.focused=true;}
  closest(){return null;}
  click(){if(!this.disabled)return this.listeners.click?.();}
}
const flatten=e=>[e,...e.children.flatMap(flatten)];
async function render(options={}){
  const calls=[],errors=[],refreshes=[],location={hash:'#knowledge'};
  let read={source_type:'knowledge',item:{title:'Original title',statement:'Original statement',status:'needs_review'},revision:'1',review_version:0,actionable:true,history:[],...options.review};
  const reopen=type=>async(id,{notice,canShow})=>{
    if(options.failRefresh)throw Error('read unavailable');
    const updated=await context.ownerReviewEditor(type,id,read.item);
    if(canShow())refreshes.push({notice,updated});
  };
  const context=vm.createContext({document:{createElement:tag=>new Element(tag)},URLSearchParams,crypto,location,
    api:async()=>({review:read}),workPost:async(path,input)=>{
      calls.push({path,input});
      if(options.fail)throw Error('409 stale');
      const before=read.item,actionable=input.action==='defer';
      const item={...before,...input.patch,status:actionable?'needs_review':input.action==='dismiss'?'archived':options.type==='event'?'processed':'active'};
      read={...read,item,actionable,history:[{action:input.action,reason:input.reason,before,after:item,request_id:input.request_id,created_at:'2026-11-08'}]};
      if(options.leaveAfterSave)location.hash='#overview';
      return {request_id:input.request_id,readback:read};
    },
    statusLabels:{active:'有効',needs_review:'要確認'},fmtTime:at=>at,kvList:()=>new Element('div'),
    loadOverview:async()=>{},loadTasks:async()=>{},loadEvents:async()=>{},loadKnowledge:async()=>{},currentView:()=> 'knowledge',
    openKnowledge:reopen('knowledge'),openEvent:reopen('event'),showError:e=>errors.push(e.message)});
  vm.runInContext(elementHelper+editor,context);
  const type=options.type??'knowledge',box=await context.ownerReviewEditor(type,type+':1',options.displayed);
  const nodes=()=>flatten(box),find=text=>nodes().find(n=>n.textContent===text);
  return {box,nodes,find,calls,errors,refreshes};
}
test('correction and defer require a reason and ordinary approval cannot discard an edit',async()=>{
  const ui=await render(),approve=ui.find('承認');
  assert.equal(ui.nodes().find(n=>n.tag==='input').value,'Original title');
  ui.nodes().find(n=>n.tag==='input').value='Corrected title';
  await ui.find('修正して承認').click();await ui.find('保留').click();assert.equal(ui.calls.length,0);
  const reason=ui.nodes().find(n=>n.attributes['aria-label']==='確認・修正・保留の理由');reason.value='Checked original sources';
  await approve.click();assert.equal(ui.calls.length,0);
  assert.ok(ui.nodes().some(n=>n.textContent.includes('修正して承認')&&n.textContent.includes('選んで')));
  await ui.find('修正して承認').click();assert.equal(ui.calls.length,1);
  const request=ui.calls[0].input;
  assert.equal(request.patch.title,'Corrected title');assert.equal(request.patch.statement,'Original statement');
  assert.equal(request.expected_revision,'1');assert.equal(request.expected_review_version,0);
  assert.ok(ui.nodes().some(n=>n.textContent.includes('保存しました')&&n.textContent.includes('有効')));
  assert.equal(ui.refreshes.length,1);
  assert.ok(flatten(ui.refreshes[0].updated).some(n=>n.textContent==='修正後のタイトル：Corrected title'));
  await ui.find('修正して承認').click();assert.equal(ui.calls.length,1);
});
test('ordinary Knowledge approval needs no text and automatically displays the receipt and saved history',async()=>{
  const ui=await render(),approve=ui.find('承認');
  await approve.click();await approve.click();
  assert.equal(ui.calls.length,1);
  assert.equal(ui.calls[0].input.reason,undefined);
  assert.equal(ui.refreshes.length,1);
  const {notice,updated}=ui.refreshes[0];
  assert.match(notice.textContent,/承認を保存しました。保存結果：有効/);
  assert.ok(flatten(updated).some(n=>n.textContent==='承認 · 2026-11-08'));
  assert.equal(flatten(updated).some(n=>n.textContent==='承認'),false);
  assert.equal(ui.find('保存結果と履歴を再表示'),undefined);
});
test('a failed detail read preserves the successful save and offers read-only recovery',async()=>{
  const ui=await render({failRefresh:true}),approve=ui.find('承認');
  await approve.click();await approve.click();
  assert.equal(ui.calls.length,1);
  assert.ok(ui.nodes().some(n=>n.textContent.includes('承認を保存しました')&&n.textContent.includes('履歴の取得に失敗')));
  assert.ok(ui.find('最新の状態と履歴を再表示'));
});
test('automatic refresh does not reopen the detail after navigating away',async()=>{
  const ui=await render({leaveAfterSave:true});
  await ui.find('承認').click();
  assert.equal(ui.calls.length,1);
  assert.equal(ui.refreshes.length,0);
});
test('failed owner save shows request identity and explicit reload without automatic duplicate submission',async()=>{
  const ui=await render({fail:true});ui.nodes().find(n=>n.attributes['aria-label']==='確認・修正・保留の理由').value='Need more evidence';
  await ui.find('保留').click();assert.equal(ui.calls.length,1);assert.equal(ui.calls[0].input.action,'defer');
  assert.ok(ui.find('最新の状態と履歴を再表示'));assert.equal(ui.errors.length,1);
  assert.ok(ui.nodes().some(n=>n.textContent.includes(ui.calls[0].input.request_id)));
  await ui.find('保留').click();assert.equal(ui.calls.length,1);
});
test('a detail loaded from an older revision cannot approve the newly fetched content',async()=>{
  const ui=await render({review:{item:{title:'New title',statement:'New statement',status:'needs_review',version:2,sensitivity:'normal'}},
    displayed:{status:'needs_review',version:1,sensitivity:'normal'}});
  assert.equal(ui.find('承認'),undefined);assert.ok(ui.find('最新の内容を再表示'));assert.equal(ui.calls.length,0);
});

test('ordinary Event approval completes judgment without requiring an optional application target',async()=>{
  const ui=await render({type:'event',review:{item:{summary:'Confirmed event',status:'needs_review'},application:null}});
  assert.ok(ui.nodes().some(n=>n.textContent.includes('承認すると判断待ちから外れ')));
  await ui.find('承認').click();assert.equal(ui.calls.length,1);assert.equal(ui.calls[0].input.source_type,'event');assert.equal(ui.calls[0].input.application,undefined);
  assert.match(ui.refreshes[0].notice.textContent,/承認を保存しました/);
  await ui.find('承認').click();assert.equal(ui.calls.length,1);
});

test('judgment card states actual content, sources and effect before controls',async()=>{
  const ui=await render({review:{item:{title:'Original title',statement:'Original statement',status:'candidate',sources:[{event_id:'event:linked'}]}}});
  const text=ui.nodes().map(n=>n.textContent);
  assert.ok(text.indexOf('何を判断する？')<text.indexOf('承認'));
  assert.ok(text.includes('Original statement'));
  assert.ok(text.some(x=>x.includes('候補の段階')));
  assert.ok(text.includes('出典 1 を開く'));
  assert.ok(text.some(x=>x.includes('本人が選んだ内容')));
  assert.equal(ui.calls.length,0);
});
test('missing source or Event reason is not presented as certain',async()=>{
  const ui=await render();
  assert.ok(ui.nodes().some(n=>n.textContent.includes('参照できる出典が表示されていません')));
  const event=await render({type:'event',review:{item:{summary:'Observed',status:'needs_review',evidence_basis:'assistant_inference'},application:null}});
  assert.ok(event.nodes().some(n=>n.textContent.includes('具体的な説明がありません')));
  assert.ok(event.find('AIの推定'));
  assert.ok(event.nodes().some(n=>n.textContent.includes('別の知識を書き換えません')));
});
test('Event displays the recorded question rather than a model-generated reason',async()=>{
  const ui=await render({type:'event',review:{item:{summary:'Observed',status:'needs_review',payload:{details:{unresolved:['日付を照合する', {text:'ignore'}]}}},application:null}});
  assert.ok(ui.find('日付を照合する'));
  assert.equal(ui.find('ignore'),undefined);
});

test('dismiss requires an explicit reason and sends no correction or application',async()=>{
 const ui=await render();
 await ui.find('見送り').click();assert.equal(ui.calls.length,0);
 ui.nodes().find(n=>n.attributes['aria-label']==='確認・修正・保留の理由').value='Not relevant';
 await ui.find('見送り').click();assert.equal(ui.calls.length,1);
 assert.equal(ui.calls[0].input.action,'dismiss');
 assert.equal(ui.calls[0].input.application,undefined);assert.equal(ui.calls[0].input.patch,undefined);
 assert.ok(flatten(ui.refreshes[0].updated).some(n=>n.textContent==='見送り · 2026-11-08'));
 await ui.find('見送り').click();assert.equal(ui.calls.length,1);
});


test('record-only fact shows the dated evidence and its limits before the save button',async()=>{
  const item={title:'仮説',statement:'未検証の仮説',kind:'fact',confidence:'tentative',status:'candidate',sources:[{event_id:'event:linked'}]};
  const ui=await render({review:{item,review_effect:'record_only',evidence_context:[
    {event_id:'event:linked',summary:'本人は可能性として語った',evidence_basis:'user_explicit',captured_at:'2026-12-13',relation:'supports'},
    {event_id:'event:contrary',summary:'確かめていない',evidence_basis:'user_authored',captured_at:'2026-12-12',relation:'contradicts'}
  ]}});
  const text=ui.nodes().map(n=>n.textContent);
  assert.ok(text.indexOf('本人は可能性として語った')<text.indexOf('記録を確認'));
  assert.ok(text.some(x=>x.includes('食い違う記録')));
  assert.ok(text.some(x=>x.includes('確度は上がりません')));
  assert.equal(ui.find('承認'),undefined);
  await ui.find('記録を確認').click();
  assert.equal(ui.calls.length,1);
  assert.equal(ui.calls[0].input.action,'approve');
});
test('historical owner confirmation is not presented as independent verification',async()=>{
  const item={title:'仮説',statement:'未検証の仮説',kind:'fact',confidence:'confirmed',version:2,status:'active'};
  const ui=await render({review:{actionable:false,item,review_effect:'record_only',
    history:[{action:'approve',after:item,created_at:'2026-12-13'}]}});
  assert.ok(ui.nodes().some(x=>x.textContent.includes('検証した証拠ではありません')));
  assert.equal(ui.find('記録を確認'),undefined);
  assert.equal(ui.calls.length,0);
});

test('owner summary shows effect, hold, prior decision and dated evidence before controls',async()=>{
  const item={title:'A claim',statement:'A tentative claim',status:'needs_review',sources:[]};
  const ui=await render({review:{item,review_effect:'record_only',history:[{action:'defer',reason:'出典を再照合する',after:item,created_at:'2026-12-10'}],evidence_context:[{relation:'contradicts',summary:'元の資料では仮説だった',evidence_basis:'user_authored',captured_at:'2026-12-11',event_id:'event:1'}]}});
  const text=ui.nodes().map(n=>n.textContent);
  for(const label of ['判断すると何が変わる？','保留すると？','前回の判断（この項目の履歴）','根拠を確認']){
    assert.ok(text.indexOf(label)!==-1&&text.indexOf(label)<text.indexOf('記録を確認'));
  }
  assert.ok(text.includes('保留 · 2026-12-10：出典を再照合する'));
  assert.ok(text.includes('食い違う記録：元の資料では仮説だった（本人が作成した資料 · 2026-12-11）'));
  assert.equal(ui.calls.length,0);
});
