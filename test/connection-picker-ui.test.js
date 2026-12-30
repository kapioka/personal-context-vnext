import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createConnectionExplorer} from '../public/connection-graph.js';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const script=source.slice(source.indexOf('function getConnectionExplorer()'),source.indexOf('async function openGraphNode('));
const helper=source.slice(source.indexOf('function el('),source.indexOf('async function api('));
class Element{constructor(tag){this.tag=tag;this.children=[];this.attributes={};this.listeners={};this._text='';this.dataset={};this.style={};}get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}set textContent(t){this._text=t;}append(...n){this.children.push(...n);}replaceChildren(...n){this.children=n;}setAttribute(k,v){this.attributes[k]=v;}removeAttribute(k){delete this.attributes[k];}querySelectorAll(){return flatten(this).filter(n=>n.dataset.connectionKey);}getBoundingClientRect(){return {top:100};}focus(){}addEventListener(k,f){this.listeners[k]=f;}click(){return this.listeners.click?.();}}
const flatten=e=>[e,...e.children.flatMap(flatten)];
function harness(customApi){
 const elements=new Map(),calls=[],errors=[],state={connectionId:null,connectionPickerRequest:0,pickerOffset:0};
 const get=id=>{if(!elements.has(id))elements.set(id,new Element('div'));return elements.get(id);};
 const roots=[{key:'project:Recipe',title:'案件：Recipe',count:1},{key:'project:Context',title:'案件：Context',count:1},{key:'namespace:cooking',title:'料理',count:1},{key:'namespace:hub-demo',title:'Example Hub',count:1}];
 const api=async path=>{calls.push(path);if(customApi)return customApi(path);
  if(path.includes('connection-index')){const q=new URL('https://test.invalid'+path).searchParams;return {index:{roots,root:q.get('root'),kind:q.get('kind'),branches:q.get('root')?[{kind:'fact',count:1}]:[],knowledge:q.get('kind')?[{knowledge_id:'knowledge:cooking:1',title:'Recipe',status:'active'}]:[],page:{offset:0,has_more:false}}};}
  return {graph:{focus:'knowledge/knowledge:cooking:1',nodes:[{key:'knowledge/knowledge:cooking:1',id:'knowledge:cooking:1',type:'knowledge',title:'Recipe',available:true}],edges:[],total_links:0}};
 };
 const createConnectionGraphView=()=>({render({active,message}){
   get('#connections-graph').textContent=active?.graph.nodes[0].title??'';
   get('#connections-summary').textContent=message;
 }});
 const ctx=vm.createContext({document:{activeElement:null,createElement:t=>new Element(t)},window:{scrollBy:()=>{}},URLSearchParams,AbortSignal,state,$:get,api,createConnectionExplorer,createConnectionGraphView,empty:t=>{const e=new Element('p');e.textContent=t;return e;},statusLabels:{fact:'事実',active:'有効'},renderPager:()=>{},showError:e=>errors.push(e.message),openGraphNode:async()=>{}});
 vm.runInContext(helper+script,ctx);return {ctx,state,calls,errors,get,nodes:id=>flatten(get(id))};
}

test('roots only initially; selected root and branch reveal leaves, which select the graph without a dropdown',async()=>{
 const ui=harness();await ui.ctx.loadConnections();
 assert.equal(ui.nodes('#connection-tree').filter(n=>n.dataset.mapParent==='all').length,3);
 let nodes=ui.nodes('#connection-tree');assert.equal(nodes.filter(n=>n.tag==='button').length,3);assert.equal(nodes.some(n=>n.textContent.includes('Recipe')),false);assert.equal(ui.calls.some(p=>p.includes('/connections?')),false);
 nodes.find(n=>n.tag==='button'&&n.textContent==='料理 · 1件').click();await new Promise(r=>setImmediate(r));
 nodes=ui.nodes('#connection-tree');assert.ok(nodes.find(n=>n.tag==='button'&&n.textContent==='事実 · 1件'));assert.equal(nodes.some(n=>n.textContent.includes('Recipe')),false);
 nodes.find(n=>n.tag==='button'&&n.textContent==='事実 · 1件').click();await new Promise(r=>setImmediate(r));
 nodes=ui.nodes('#connection-tree');await nodes.find(n=>n.tag==='button'&&n.textContent==='Recipe · 有効').click();
 assert.ok(ui.nodes('#connection-tree').some(n=>n.tag==='button'&&n.dataset.mapRole==='knowledge'&&n.dataset.mapParent.endsWith(':fact')));assert.equal(ui.state.connectionId,'knowledge:cooking:1');assert.ok(ui.calls.some(p=>p.includes('knowledge_id=knowledge%3Acooking%3A1')));assert.ok(ui.nodes('#connections-graph').some(n=>n.textContent==='Recipe'));
 ui.nodes('#connection-tree').find(n=>n.tag==='button'&&n.textContent==='料理 · 1件').click();await new Promise(r=>setImmediate(r));assert.equal(ui.nodes('#connection-tree').some(n=>n.textContent.includes('Recipe')),false);
 const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');assert.ok(html.indexOf('id="connection-tree"')<html.indexOf('id="connections-graph"'));assert.doesNotMatch(html,/<select id="connection-focus"/);assert.doesNotMatch(source,/#connection-focus/);
});

test('late classification responses cannot overwrite selection; loading and errors retain the last successful tree',async()=>{
 const pending=[];const ui=harness(path=>new Promise((resolve,reject)=>pending.push({resolve,reject,path})));
 ui.state.connectionRoot='namespace:cooking';const old=ui.ctx.loadConnectionIndex();ui.state.connectionRoot='namespace:hub-demo';const fresh=ui.ctx.loadConnectionIndex();
 pending[1].resolve({index:{roots:[{key:'namespace:hub-demo',title:'Example Hub',count:1}],root:'namespace:hub-demo',branches:[],knowledge:[],page:{}}});await fresh;
 pending[0].resolve({index:{roots:[{key:'namespace:cooking',title:'料理',count:1}],root:'namespace:cooking',branches:[],knowledge:[],page:{}}});await old;assert.equal(ui.state.connectionIndex.root,'namespace:hub-demo');
 const retained=ui.get('#connection-tree').children[0];ui.state.connectionRoot='namespace:cooking';const failed=ui.ctx.loadConnectionIndex();
 assert.equal(ui.get('#connection-tree').children[0],retained);assert.equal(ui.get('#connection-tree').attributes['aria-busy'],'true');
 pending[2].reject(Error('offline'));await assert.rejects(failed);assert.equal(ui.state.connectionIndex.root,'namespace:hub-demo');assert.equal(ui.state.connectionRoot,'namespace:hub-demo');assert.equal(ui.get('#connection-tree').children[0],retained);assert.ok(ui.get('#connection-picker-status').textContent.includes('取得できません'));assert.equal(ui.get('#connection-tree').attributes['aria-busy'],undefined);
});

test('projects are one initially collapsed group, then project, kind and exact Knowledge selection',async()=>{
 const ui=harness();await ui.ctx.loadConnections();
 const find=text=>ui.nodes('#connection-tree').find(n=>n.tag==='button'&&n.textContent===text);
 assert.equal(find('案件 · 2案件').attributes['aria-expanded'],'false');assert.equal(find('Recipe · 1件'),undefined);
 find('案件 · 2案件').click();assert.equal(find('案件 · 2案件').attributes['aria-expanded'],'true');assert.ok(find('Recipe · 1件'));assert.ok(find('Context · 1件'));
 find('Recipe · 1件').click();await new Promise(r=>setImmediate(r));assert.ok(ui.calls.at(-1).includes('root=project%3ARecipe'));assert.ok(find('事実 · 1件'));
 find('事実 · 1件').click();await new Promise(r=>setImmediate(r));assert.ok(find('Recipe · 有効'));
 find('案件 · 2案件').click();assert.equal(find('Recipe · 1件'),undefined);assert.ok(find('料理 · 1件'));
 find('案件 · 2案件').click();assert.ok(find('Recipe · 有効'));await ui.ctx.loadConnections();assert.equal(find('Recipe · 1件'),undefined);
});

test('a late graph response cannot replace the new centre; graph failures retain the current graph',async()=>{
 const pending=[];const ui=harness(path=>new Promise((resolve,reject)=>pending.push({resolve,reject,path})));
 const graph=id=>({focus:'knowledge/'+id,nodes:[{key:'knowledge/'+id,id,type:'knowledge',title:id,available:true}],edges:[],total_links:0});
 const old=ui.ctx.selectConnectionKnowledge('knowledge:cooking:old'),fresh=ui.ctx.selectConnectionKnowledge('knowledge:cooking:new');
 pending[1].resolve({graph:graph('knowledge:cooking:new')});await fresh;pending[0].resolve({graph:graph('knowledge:cooking:old')});await old;
 assert.equal(ui.state.connectionId,'knowledge:cooking:new');
 const failed=ui.ctx.selectConnectionKnowledge('knowledge:cooking:failed');pending[2].reject(Error('offline'));await failed;
 assert.equal(ui.state.connectionId,'knowledge:cooking:new');assert.equal(ui.get('#connections-graph').textContent,'knowledge:cooking:new');assert.ok(ui.get('#connections-summary').textContent.includes('取得できません'));
});

test('project pages stay bounded and do not make more reads', async()=>{
 const roots=Array.from({length:39},(_,i)=>({key:'project:'+i,title:'案件：Project '+(i+1),count:1}));
 const ui=harness(async()=>({index:{roots,root:null,kind:null,branches:[],knowledge:[],page:{offset:0,has_more:false}}}));
 await ui.ctx.loadConnections();
 const get=text=>ui.nodes('#connection-tree').find(n=>n.tag==='button'&&n.textContent===text);
 const all=()=>ui.nodes('#connection-tree').filter(n=>n.dataset.mapRole==='project');
 assert.equal(all().length,0);
 get('案件 · 39案件').click();
 assert.equal(all().length,12);assert.ok(get('Project 1 · 1件'));
 get('次の案件').click();
 assert.equal(all().length,12);assert.ok(get('Project 13 · 1件'));
 get('次の案件').click();get('次の案件').click();
 assert.equal(all().length,3);assert.ok(get('Project 39 · 1件'));
 assert.equal(get('次の案件').disabled,true);
 assert.equal(ui.calls.length,1);
});
