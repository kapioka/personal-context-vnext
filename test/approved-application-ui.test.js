import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const editor=source.slice(source.indexOf('async function ownerReviewEditor('),source.indexOf('async function loadTasks('));
const helper=source.slice(source.indexOf('function el('),source.indexOf('async function api('));
class Element{constructor(tag){this.tag=tag;this.children=[];this.attributes={};this.listeners={};this.value='';this.textContent='';}append(...n){this.children.push(...n);}replaceChildren(...n){this.children=n;}setAttribute(k,v){this.attributes[k]=v;}addEventListener(k,f){this.listeners[k]=f;}click(){if(!this.disabled)return this.listeners.click?.();}}
const flatten=e=>[e,...e.children.flatMap(flatten)];
async function render(fail=false){const calls=[],errors=[];const review={item:{summary:'Approved content',status:'needs_review'},revision:'proof-hash',review_version:3,daily_request:'daily:1',actionable:true,history:[],application:{status:'unapplied',approved_summary:'Approved content',approved_reason:'Checked'}};const target={item:{knowledge_id:'knowledge:real',title:'Existing',statement:'Old clause.',version:7}};
 const context=vm.createContext({document:{createElement:t=>new Element(t)},crypto,URLSearchParams,api:async path=>({review:path.includes('source_type=knowledge')?target:review}),workPost:async(path,input)=>{calls.push({path,input});if(fail)throw Error('storage failure');return {knowledge_id:'knowledge:real',request_id:input.request_id,readback:{version:8}};},kvList:()=>new Element('div'),statusLabels:{},loadOverview:async()=>{},loadTasks:async()=>{},currentView:()=> 'tasks',openKnowledge:async()=>{},openEvent:async()=>{},showError:e=>errors.push(e.message),fmtTime:()=>''});vm.runInContext(helper+editor,context);const box=await context.ownerReviewEditor('event','event:approved');const nodes=()=>flatten(box),find=t=>nodes().find(n=>n.textContent===t);return {calls,errors,nodes,find};
}
test('already approved UI binds exact target/version/range without a repeated approval button',async()=>{
 const ui=await render();assert.equal(ui.find('承認'),undefined);const apply=ui.find('承認済み内容を反映する');await apply.click();assert.equal(ui.calls.length,0);
 assert.ok(ui.nodes().some(n=>n.textContent.includes('本人の判断は完了しています。再承認は不要')));
 assert.ok(ui.find('既存情報への反映（任意）：未反映'));
 ui.nodes().find(n=>n.attributes['aria-label']==='反映先のKnowledge実ID').value='knowledge:real';await ui.find('反映先を確認').click();ui.nodes().find(n=>n.attributes['aria-label']==='置換する現在の文字列').value='Old clause.';await apply.click();
 assert.equal(ui.calls.length,1);const {path,input}=ui.calls[0];assert.equal(path,'approved-application');assert.equal(input.approval_event_id,'event:approved');assert.equal(input.expected_approval_revision,'proof-hash');assert.equal(input.expected_daily_request,'daily:1');assert.equal(input.knowledge_id,'knowledge:real');assert.equal(input.expected_version,7);assert.equal(input.replace_text,'Old clause.');assert.equal(input.content_field,'summary');assert.ok(ui.nodes().some(n=>n.textContent.includes('保存版 8')));
});
test('uncertain application response shows receipt identity without success or automatic retry',async()=>{
 const ui=await render(true);ui.nodes().find(n=>n.tag==='input').value='knowledge:real';await ui.find('反映先を確認').click();await ui.find('承認済み内容を反映する').click();assert.equal(ui.calls.length,1);assert.ok(ui.nodes().some(n=>n.textContent.includes('反映済みとは確認できません')&&n.textContent.includes(ui.calls[0].input.request_id)));assert.equal(ui.errors.length,1);
});
