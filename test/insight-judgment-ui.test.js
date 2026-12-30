import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const helper=source.slice(source.indexOf('function el('),source.indexOf('async function api('));
const editor=source.slice(source.indexOf('async function insightJudgmentEditor('),source.indexOf('async function loadPage('));
class Element{constructor(tag){this.tag=tag;this.children=[];this.attributes={};this.listeners={};this.value='';this.textContent='';}append(...n){this.children.push(...n);}setAttribute(k,v){this.attributes[k]=v;}addEventListener(k,f){this.listeners[k]=f;}click(){if(!this.disabled)return this.listeners.click?.();}}
const flatten=e=>[e,...e.children.flatMap(flatten)];
async function render(mode='success'){
  const calls=[],errors=[];let refreshed=0;
  const review={item:{insight_id:'insight:real',version:4,status:'candidate'},revision:'real-revision',judgment_state:'deferred',history:[{decision:'defer',reason:'Need measurements',created_at:'time',before:{version:3,status:'candidate'},after:{version:4,status:'candidate'},request_id:'old:receipt'}]};
  const context=vm.createContext({document:{createElement:t=>new Element(t)},crypto,URLSearchParams,api:async()=>({review}),workPost:async(path,input)=>{calls.push({path,input});if(mode==='failure')throw Error('uncertain write');return {request_id:input.request_id,readback:{judgment_state:'dismissed',item:{version:5}}};},statusLabels:{deferred:'保留',dismissed:'今は実施しない'},fmtTime:s=>s,loadOverview:async()=>{refreshed++;if(mode==='refresh-failure')throw Error('refresh failure');},loadTasks:async()=>{},loadInsights:async()=>{},currentView:()=> 'insights',openInsight:async()=>{},showError:e=>errors.push(e.message)});
  vm.runInContext(helper+editor,context);const box=await context.insightJudgmentEditor('insight:real',mode==='stale'?{...review.item,version:3}:review.item);return {calls,errors,nodes:()=>flatten(box),refresh:()=>refreshed};
}
test('Insight detail requires explicit judgment/reason and binds actual ID/version/revision with receipt/history',async()=>{
  const ui=await render();const save=ui.nodes().find(n=>n.textContent==='判断を保存');await save.click();assert.equal(ui.calls.length,0);
  ui.nodes().find(n=>n.tag==='select').value='dismiss';ui.nodes().find(n=>n.tag==='textarea').value='No PoC now; reconsider after measurements.';await save.click();
  assert.equal(ui.calls.length,1);assert.equal(ui.calls[0].path,'insight-judgment');assert.equal(ui.calls[0].input.insight_id,'insight:real');assert.equal(ui.calls[0].input.expected_version,4);assert.equal(ui.calls[0].input.expected_revision,'real-revision');assert.equal(ui.calls[0].input.expected_status,'candidate');
  assert.ok(ui.nodes().some(n=>n.textContent.includes('保存済み：今は実施しない')&&n.textContent.includes('版 5')));assert.ok(ui.nodes().some(n=>n.textContent.includes('old:receipt')&&n.textContent.includes('Need measurements')));assert.equal(ui.refresh(),1);await save.click();assert.equal(ui.calls.length,1);
});
test('uncertain storage has no false success or automatic retry; refresh failure retains saved outcome',async()=>{
  for(const mode of ['failure','refresh-failure']){const ui=await render(mode);ui.nodes().find(n=>n.tag==='select').value='dismiss';ui.nodes().find(n=>n.tag==='textarea').value='Owner reason';const save=ui.nodes().find(n=>n.textContent==='判断を保存');await save.click();await save.click();assert.equal(ui.calls.length,1);assert.equal(ui.errors.length,1);assert.ok(ui.nodes().some(n=>n.textContent.includes(mode==='failure'?'保存結果を確認できません':'判断は保存済みですが')&&n.textContent.includes(ui.calls[0].input.request_id)));}
});
test('stale visible Insight cannot judge a newer unseen revision',async()=>{const ui=await render('stale');assert.equal(ui.nodes().some(n=>n.textContent==='判断を保存'),false);assert.ok(ui.nodes().some(n=>n.textContent.includes('表示後に内容または状態が変わりました')));assert.equal(ui.calls.length,0);});
