import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {classifyToday, readTodayWorkItems, todayTaskCue} from '../public/today-model.js';
import {dashboardRoute, acquisitionState} from '../public/dashboard-model.js';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('function resetToday('),source.indexOf('async function loadView('));
class Node {
  constructor(tag='',props={}){Object.assign(this,props);this.tag=tag;this.children=[];this.dataset={};}
  append(...nodes){this.children.push(...nodes);}replaceChildren(...nodes){this.children=nodes;}
  setAttribute(name,value){this[name]=value;}removeAttribute(name){delete this[name];}
}
const text=node=>[node.text,node.textContent,...node.children.map(text)].filter(Boolean).join(' ');
const links=node=>[...(node.href?[node.href]:[]),...node.children.flatMap(links)];
const task=id=>({source_type:'task',source_id:id,key:'task:'+id,status:'in_progress',sensitivity:'normal',version:1,title:'Task '+id,preview:'Description must not become a next step'});
const grouped=items=>items.map(item=>({key:item.key,members:[item]}));
const work=items=>({work_items:{items:grouped(items),total_groups:items.length,judgment_waiting_count:items.filter(i=>i.needs_judgment).length,page:{offset:0,limit:100,has_more:false}}});
const overview={recent_activity:[],work_items_enabled:true};
function harness(api){
  const nodes=new Map(),state={requests:{}};
  const node=id=>{if(!nodes.has(id))nodes.set(id,new Node());return nodes.get(id);};
  const context=vm.createContext({Intl,Date,URLSearchParams,state,document:{querySelectorAll:()=>[]},$:node,
    el:(tag,props={})=>new Node(tag,props),empty:message=>new Node('p',{text:message}),icon:()=>new Node('svg'),
    todayDate:()=> '2026年10月11日',fmtTime:()=> '確認時刻',statusLabels:{in_progress:'進行中',candidate:'候補',needs_review:'要確認'},
    acquisitionState,classifyToday,readTodayWorkItems,todayTaskCue,dashboardRoute,api});
  vm.runInContext(code,context);return {context,node,state};
}

test('Today uses three sections, real typed detail links, multiple resumable Tasks and no duplicate case',async()=>{
  const items=Array.from({length:6},(_,i)=>task('task:'+i));
  items.push({source_type:'knowledge',source_id:'shared:id',key:'knowledge:shared:id',sensitivity:'normal',title:'Review',status:'candidate',needs_judgment:true});
  const calls=[],h=harness(async path=>{calls.push(path);if(path.includes('/work-items?'))return work(items);const item=items.find(i=>path.includes(encodeURIComponent(i.source_id)));return {detail:{task:{task_id:item.source_id,status:item.status,version:1,sensitivity:'normal'}},situation:{current:{source:'live_d1_task',task_id:item.source_id,task_version:1,status:item.status,next_step_source:'task_situation',next_step:'Check evidence',situation_version:1}}};});
  await h.context.renderToday(overview,{ready:true});
  assert.equal(h.node('#today-actions').children.length,3);assert.equal(h.node('#today-resume').children.length,3);assert.equal(h.node('#today-review').children.length,1);
  assert.ok(links(h.node('#today-review')).includes(dashboardRoute('knowledge','shared:id')));
  assert.ok(links(h.node('#today-actions')).includes(dashboardRoute('task','task:0')));
  const cards=['#today-actions','#today-review','#today-resume'].flatMap(id=>h.node(id).children);
  assert.equal(new Set(cards.map(card=>card.dataset.case)).size,7);
  assert.match(text(h.node('#today-actions')),/次の一手: Check evidence/);assert.doesNotMatch(text(h.node('#today-actions')),/Description must/);
  assert.ok(calls.every(path=>path.startsWith('/api/v1/dashboard/work-items?')||path.startsWith('/api/v1/dashboard/tasks/')));
  assert.match(calls[0],/sensitivity=normal/);assert.equal(h.node('#today-load-state').dataset.state,'complete');
});

test('empty successful read differs from failed, partial and disabled reads; previous candidates are cleared',async()=>{
  for(const [mode,api] of [['empty',async()=>work([])],['failed',async()=>{throw Error('offline');}],['disabled',async()=>{throw Error('must not request');}]]){
    const h=harness(api);h.node('#today-actions').append(new Node('p',{text:'Old candidate'}));
    await h.context.renderToday({...overview,work_items_enabled:mode!=='disabled'},{ready:true});
    assert.equal(h.node('#today-load-state').dataset.state,{empty:'complete',failed:'error',disabled:'unavailable'}[mode]);
    assert.doesNotMatch(text(h.node('#today-actions')),/Old candidate/);
    assert.match(text(h.node('#today-actions')),mode==='empty'?/候補はありません/:mode==='failed'?/取得できません/:/現在の状態を確認/);
  }
  const groups=grouped(Array.from({length:100},(_,i)=>({...task('t'+i),status:'open'})));
  const h=harness(async path=>{if(path.includes('offset=100'))throw Error('offline');return {work_items:{items:groups,total_groups:101,judgment_waiting_count:0,page:{offset:0,limit:100,has_more:true}}};});
  await h.context.renderToday(overview,{ready:true});
  assert.equal(h.node('#today-load-state').dataset.state,'partial');assert.match(text(h.node('#today-load-state')),/全候補の優先順は未確認/);
  assert.match(text(h.node('#today-actions')),/未取得分/);assert.doesNotMatch(text(h.node('#today-actions')),/候補はありません/);
});

test('changed/hidden/terminal Task detail is suppressed; failed current read stays unverified without a preview fallback',async()=>{
  for(const change of [{status:'done'},{sensitivity:'restricted'},{version:2},null]){
    const item=task('current'),h=harness(async path=>{if(path.includes('/work-items?'))return work([item]);if(change===null)throw Error('read failed');return {detail:{task:{task_id:item.source_id,status:item.status,version:1,sensitivity:'normal',...change}}};});
    await h.context.renderToday(overview,{ready:true});
    assert.doesNotMatch(text(h.node('#today-actions')),/Description must/);
    if(change){assert.equal(links(h.node('#today-actions')).length,0);assert.match(text(h.node('#today-load-state')),/状態が変わりました/);}
    else {assert.ok(links(h.node('#today-actions')).length);assert.match(text(h.node('#today-actions')),/次の一手を取得できません/);}
  }
});

test('late older reads cannot replace newer empty state, and overview failures clear old action cards',async()=>{
  let release,first=true;
  const h=harness(async()=>{if(first){first=false;return new Promise(resolve=>{release=()=>resolve(work([task('old')]));});}return work([]);});
  const older=h.context.renderToday(overview,{ready:true});await h.context.renderToday(overview,{ready:true});release();await older;
  assert.doesNotMatch(text(h.node('#today-actions')),/Task old/);assert.equal(h.node('#today-load-state').dataset.state,'complete');
  h.context.api=async()=>{throw Error('overview offline');};h.context.systemReadiness=async()=>({ready:true});
  h.context.renderOverview=()=>{};
  vm.runInContext(source.slice(source.indexOf('async function loadOverview('),source.indexOf('function renderOverview(')),h.context);
  h.node('#today-actions').append(new Node('p',{text:'Cached task'}));
  await assert.rejects(h.context.loadOverview(),/overview offline/);
  assert.equal(h.node('#today-load-state').dataset.state,'error');assert.doesNotMatch(text(h.node('#today-actions')),/Cached task/);
  assert.equal(h.node('#system-badge').textContent,'取得失敗');
});

test('saved overview remains readable when health or readiness is unavailable and retains the warning',async()=>{
  const h=harness(async path=>{if(path.endsWith('/overview'))return {overview};throw Error('diagnostics offline');});
  h.context.systemReadiness=async()=>{throw Error('readiness offline');};
  let rendered=false;
  h.context.renderOverview=(value,health,ready)=>{
    rendered=true;assert.equal(value,overview);assert.equal(health.status,'unknown');assert.equal(ready.ready,false);
    assert.match(ready.reasons[0],/取得できず/);
  };
  vm.runInContext(source.slice(source.indexOf('async function loadOverview('),source.indexOf('function renderOverview(')),h.context);
  await h.context.loadOverview();assert.equal(rendered,true);assert.equal(h.state.overview,overview);
});

test('document puts action candidates before judgments/resume and activity; semantic navigation and health remain available',()=>{
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8'),css=readFileSync(new URL('../public/dashboard.css',import.meta.url),'utf8');
  const positions=['id="today-actions"','id="today-review"','id="today-resume"','id="today-activity"','class="today-health"'].map(marker=>html.indexOf(marker));
  assert.ok(positions.every((position,index)=>position>=0&&(!index||position>positions[index-1])));
  assert.match(html,/今日実施するかは、ご自身で判断/);assert.match(html,/role="status" aria-live="polite"/);
  assert.match(html,/href="#tasks\?mode=history"/);assert.match(html,/id="refresh-overview"/);
  assert.match(css,/\.today-action-item h3.*overflow-wrap:anywhere/);assert.match(css,/min-height:44px/);
});
