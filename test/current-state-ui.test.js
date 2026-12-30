import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
test('Task detail gets current situation and resume in one exact-ID request',async()=>{
  const code=source.slice(source.indexOf('async function openTask('),source.indexOf('async function loadContextOverview('));
  const calls=[],rendered=[],task={task_id:'task:current',title:'Current',status:'done',sensitivity:'normal',version:2};
  const data={detail:{task,origin_event:null,relations:[]},packet:{current:{status:'done',next_step:null}},situation:{task,current:{status:'done',next_step:null}}};
  const context=vm.createContext({selectDetailRoute:()=>false,state:{contextRequest:0,contextMode:'low_load',overview:{work_items_enabled:true}},
    api:async path=>{calls.push(path);return data;},taskContextSections:async(t,packet)=>{assert.equal(t,task);assert.equal(packet,data.packet);return [];},
    taskSituationEditor:async(t,situation)=>{assert.equal(t,task);assert.equal(situation,data.situation);return {};},
    kvList:rows=>rows,el:()=>({}),linkedList:()=>({}),empty:()=>({}),fmtTime:()=>'',statusLabels:{done:'完了'},
    showDetail:detail=>rendered.push(detail)});
  vm.runInContext(code,context);await context.openTask(task.task_id);
  assert.deepEqual(calls,['/api/v1/dashboard/tasks/task%3Acurrent?mode=low_load']);assert.equal(rendered.length,1);
});

test('direct Issue detail uses one positive Issue number and existing immutable ID, errors remain latest-unverified',async()=>{
  const code=source.slice(source.indexOf('function openWorkItem('),source.indexOf('async function workPost('));
  class Node{constructor(){this.children=[];}append(...nodes){this.children.push(...nodes);}replaceChildren(...nodes){this.children=nodes;}}
  const calls=[],details=[];
  const context=vm.createContext({selectDetailRoute:()=>false,URLSearchParams,location:{},openTask:()=>{},openEvent:()=>{},openKnowledge:()=>{},openInsight:()=>{},el:(tag,props={})=>Object.assign(new Node(),props),kvList:rows=>rows,
    showDetail:d=>details.push(d),workLinkEditor:()=>new Node(),fmtTime:()=>'',statusLabels:{},showError:()=>{},
    api:async path=>{calls.push(path);throw Error('upstream unavailable');}});
  vm.runInContext(code,context);
  context.openWorkItem({source_id:'900',number:40,repository:'example-owner/memory-demo',status:'open',title:'Old title',freshness:{last_success_at:null},related_sources:[],detail_ref:{kind:'external',url:'https://github.com/example-owner/memory-demo/issues/40'}});
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(calls,['/api/v1/dashboard/github-issue?number=40&expected_issue_id=900']);
  const current=details[0].sections[0][1];assert.match(current.children[0].text,/最新状態未確認/);
});

function reportForm({failWrite=false,failRefresh=false,status='open'}={}){
  const code=source.slice(source.indexOf('async function taskSituationEditor('),source.indexOf('async function loadInsights('));
  const nodes=[],calls=[],errors=[];
  class Node {
    constructor(tag,props={}){Object.assign(this,props);this.tag=tag;this.children=[];this.listeners={};this.value='';nodes.push(this);}
    append(...nodes){this.children.push(...nodes);}setAttribute(key,value){this[key]=value;}
    addEventListener(type,fn){this.listeners[type]=fn;}focus(){this.focused=true;}
  }
  const context=vm.createContext({el:(tag,props)=>new Node(tag,props),kvList:rows=>rows,statusLabels:{},fmtTime:()=>'',dashboardRoute:()=>'/next',crypto:{randomUUID:()=> 'generated'},
    showError:e=>errors.push(e.message),workPost:async(path,input)=>{calls.push({path,input});if(failWrite)throw Error('network lost');return {saved:true};},
    loadOverview:async()=>{if(failRefresh)throw Error('refresh failed');},loadTasks:async()=>{},openTask:async id=>calls.push({readback:id})});
  vm.runInContext(code,context);
  const task={task_id:'task:report-ui',status,version:1};
  const ready=context.taskSituationEditor(task,{task,current:{status,current_state:''},history:[],refs:[],outbox:[]});
  return {nodes,calls,errors,ready};
}

test('report form has no manual IDs, sends each explicit outcome and requires a monitoring target only when selected',async()=>{
  for(const outcome of ['continue','complete','complete_and_monitor']){
    const form=reportForm();await form.ready;
    assert.equal(form.nodes.some(n=>/受入ID|Event ID|実ID/.test(n.placeholder??n['aria-label']??'')),false);
    const report=form.nodes.find(n=>n['aria-label']==='現状の報告'),target=form.nodes.find(n=>n['aria-label']==='次回も確認する対象'),save=form.nodes.find(n=>n.text==='報告を保存');
    await save.listeners.click();assert.equal(form.calls.length,0);assert.equal(report.focused,true);
    report.value='インストール完了';
    for(const radio of form.nodes.filter(n=>n.type==='radio'))radio.checked=radio.value===outcome;
    const selected=form.nodes.find(n=>n.type==='radio'&&n.checked);selected.listeners.change();
    const label=form.nodes.find(n=>n.children.includes(target));assert.equal(label.hidden,outcome!=='complete_and_monitor');
    if(outcome==='complete_and_monitor'){await save.listeners.click();assert.equal(form.calls.length,0);assert.equal(target.focused,true);}
    target.value='起動時に不具合が出ないか';await save.listeners.click();
    const sent=form.calls[0];assert.equal(sent.path,'task-report');assert.equal(sent.input.report,report.value);assert.equal(sent.input.outcome,outcome);
    assert.equal(sent.input.monitoring_target,outcome==='complete_and_monitor'?target.value:undefined);
    assert.equal('evidence_refs' in sent.input,false);assert.equal(form.calls[1].readback,'task:report-ui');
  }
});

test('uncertain write and failed refresh keep input, prevent repeat submission and offer explicit readback with correct saved status',async()=>{
  for(const options of [{failWrite:true},{failRefresh:true}]){
    const form=reportForm(options);await form.ready;
    const report=form.nodes.find(n=>n['aria-label']==='現状の報告'),save=form.nodes.find(n=>n.text==='報告を保存'),reload=form.nodes.find(n=>n.text==='保存された状態と履歴を確認');
    report.value='ユーザーの報告';await save.listeners.click();
    assert.equal(report.value,'ユーザーの報告');assert.equal(save.disabled,true);assert.equal(reload.hidden,false);assert.equal(form.calls.length,1);
    const feedback=form.nodes.find(n=>n.role==='status');assert.match(feedback.textContent,options.failWrite?/保存を確認できませんでした/:/報告は保存済み/);
    await reload.listeners.click();assert.equal(form.calls[1].readback,'task:report-ui');
  }
});

test('completed form defaults to completion and never implies reopening; blocked form keeps completion choices disabled',async()=>{
  const done=reportForm({status:'done'});await done.ready;
  assert.equal(done.nodes.find(n=>n.type==='radio'&&n.value==='continue').disabled,true);
  assert.equal(done.nodes.find(n=>n.type==='radio'&&n.value==='complete').checked,true);
  const blocked=reportForm({status:'blocked'});await blocked.ready;
  assert.equal(blocked.nodes.find(n=>n.type==='radio'&&n.value==='complete').disabled,true);
});

test('registered Daily prompt checks targets on empty intake with read-only context and preserves existing refusal boundary',()=>{
  const prompt=readFileSync(new URL('../docs/ai-client-prompts.md',import.meta.url),'utf8');
  for(const phrase of ['新着Eventがゼロでも','get_context_packet','monitoringはEventのadditions/outcomes','get_daily_review_packetを毎回include_reporting=false','get_daily_review_resultのrequest_idsへ最大6件','include_reporting=true','get_inspection_status','summary_only','今回、判断が必要になったこと','other_judgment_waiting_total','ホストの安全判定による拒否は自動再送せず停止','Task状態を変更せず','非空batch','取得済み未保存run_id','batch保存成功を日次全体完了と呼ばず','成功した全batchのcommit_request_idを保持','summary.event_outcomes','summary.applied_count','processed+needs_review+archived=total','monitoring.enabled=true','原入力取得不可','Worker HTTP要求ID','拒否payload本文や認証情報'])assert.ok(prompt.includes(phrase),phrase);
  assert.doesNotMatch(prompt,/最後にget_daily_review_packet/);
  assert.doesNotMatch(prompt,/schedule_local_time: 06:00 daily/);

});
