import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyToday, jstDay, readTodayWorkItems, todayTaskCue} from '../public/today-model.js';

const at='2026-10-10T15:00:00Z';
const item=(id,fields={})=>({key:'task:'+id,source_type:'task',source_id:id,title:'Same title',status:'open',version:1,sensitivity:'normal',needs_judgment:false,due_at:null,...fields});
const group=(...members)=>({key:members.map(item=>item.key).sort()[0],members});
const classify=groups=>classifyToday(groups,{at});

test('JST midnight and deadline days drive advice, never the browser timezone or a today decision',()=>{
  assert.equal(jstDay('2026-10-10T14:59:59Z'),'2026-10-10');
  assert.equal(jstDay('2026-10-10T15:00:00Z'),'2026-10-11');
  const groups=[group(item('before',{due_at:'2026-10-10T14:59:59Z'})),group(item('today',{due_at:'2026-10-10T15:00:00Z'})),group(item('tomorrow',{due_at:'2026-10-11T15:00:00Z'}))];
  assert.deepEqual(classify(groups).action.map(entry=>[entry.item.source_id,entry.reason]),[['before','overdue'],['today','due_today']]);
  assert.equal(classifyToday(groups,{at:'2026-10-10T14:59:59Z'}).action[0].reason,'due_today');
  assert.equal(jstDay(null),null);assert.equal(jstDay('not a date'),null);
  assert.equal(jstDay('2026-02-30'),null);assert.equal(jstDay('2026-10-11T00:00:00'),null);
});

test('only open/in-progress due Tasks or available in-progress Tasks qualify; paused/terminal/hidden states do not',()=>{
  const statuses=['open','in_progress','blocked','deferred','done','cancelled','unknown'];
  const groups=statuses.map(status=>group(item(status,{status,due_at:'2026-10-01T00:00:00Z'})));
  groups.push(group(item('private',{status:'in_progress',sensitivity:'sensitive'})),group(item('restricted',{status:'in_progress',sensitivity:'restricted'})),
    group(item('stale',{status:'in_progress',freshness:{stale:true}})),group(item('unavailable',{status:'in_progress',availability:'unavailable'})),group(item('no-date')),group(item('bad-date',{due_at:'invalid'})));
  assert.deepEqual(classify(groups).action.map(entry=>entry.item.source_id),['in_progress','open']);
  assert.deepEqual(classify(groups).resume,[]);
});

test('same-case groups occupy one section, preserve auxiliary judgments, and identical titles do not merge identities',()=>{
  const due=item('due',{due_at:'2026-10-10'}),review=item('review',{source_type:'knowledge',needs_judgment:true,status:'candidate'}),paused=item('pause',{status:'blocked'});
  const same=group(due,review,paused,item('issue',{source_type:'github_issue',freshness:{stale:true}}));same.state_mismatch=true;
  const model=classify([same,group(item('a',{status:'in_progress'})),group(item('b',{status:'in_progress'})),group(item('c',{status:'in_progress'})),group(item('d',{status:'in_progress'}))]);
  const selected=[...model.action,...model.judgment,...model.resume];
  assert.equal(new Set(selected.map(entry=>entry.case_key)).size,selected.length);
  assert.equal(model.action[0].judgment_count,1);assert.equal(model.action[0].paused_tasks,1);assert.equal(model.action[0].stale_sources,true);
  assert.equal(model.action[0].state_mismatch,true);assert.equal(model.judgment_count,1);
  assert.equal(model.judgment.length,0);assert.equal(model.resume.length,2);
  assert.equal(selected.filter(entry=>entry.item.title==='Same title').length,5);
});

test('pending Events do not become judgment waiting; retained deferrals and application exceptions reuse projection flags',()=>{
  const model=classify([group(item('pending',{source_type:'event',status:'pending'})),
    group(item('candidate',{source_type:'insight',status:'candidate',judgment_state:'deferred',needs_judgment:true})),
    group(item('review',{source_type:'event',status:'needs_review',needs_judgment:true})),
    group(item('applied',{source_type:'event',status:'processed',needs_judgment:true,application_status:'conflict'}))]);
  assert.deepEqual(model.judgment.map(entry=>entry.item.source_id),['applied','review','candidate']);
  assert.equal(model.judgment_count,3);assert.deepEqual(model.action,[]);
});

test('representative choice, ordering and section caps are deterministic under group/member permutations',()=>{
  const groups=[group(item('z',{due_at:'2026-10-11'}),item('a',{due_at:'2026-10-01'})),
    ...['b','c','d','e','f','g','h'].map(id=>group(item(id,{status:'in_progress'})))];
  const first=classify(groups),second=classify([...groups].reverse().map(g=>({...g,members:[...g.members].reverse()})));
  assert.deepEqual(first,second);assert.deepEqual(first.action.map(entry=>entry.item.source_id),['a','b','c']);
  assert.deepEqual(first.resume.map(entry=>entry.item.source_id),['d','e','f']);assert.equal(first.remaining.resume,2);
});

function pageData(groups,offset,total=groups.length,hasMore=offset+100<total){return {work_items:{items:groups.slice(offset,offset+100),total_groups:total,judgment_waiting_count:0,page:{offset,limit:100,has_more:hasMore}}};}

test('existing pagination includes a deadline past group 100 and keeps every normal-scope request read-only',async()=>{
  const groups=Array.from({length:101},(_,n)=>group(item('item'+n,n===100?{due_at:'2026-10-01'}:{}))),calls=[];
  const read=await readTodayWorkItems(async params=>{calls.push(params);return pageData(groups,params.offset);});
  assert.equal(read.status,'complete');assert.equal(read.items.length,101);assert.equal(classify(read.items).action[0].item.source_id,'item100');
  assert.deepEqual(calls.map(call=>call.offset),[0,100]);assert.ok(calls.every(call=>call.sensitivity==='normal'&&call.mode==='owner'&&call.limit===100));
});

test('empty success, first failure, later failure, bound and changing pagination are distinct',async()=>{
  assert.equal((await readTodayWorkItems(async()=>pageData([],0))).status,'complete');
  assert.equal((await readTodayWorkItems(async()=>{throw Error('network');})).status,'error');
  const groups=Array.from({length:201},(_,n)=>group(item('item'+n)));
  const failed=await readTodayWorkItems(async({offset})=>{if(offset)throw Error('network');return pageData(groups,offset);});
  assert.equal(failed.status,'partial');assert.equal(failed.reason,'fetch_failed');assert.equal(failed.items.length,100);
  const capped=await readTodayWorkItems(async({offset})=>pageData(groups,offset),{maxPages:2});
  assert.equal(capped.status,'partial');assert.equal(capped.reason,'limit');assert.equal(capped.items.length,200);
  const changed=await readTodayWorkItems(async({offset})=>pageData(groups,offset,offset?202:201));
  assert.equal(changed.status,'partial');assert.equal(changed.reason,'changed');
  const overlap=await readTodayWorkItems(async({offset})=>offset?{...pageData(groups,offset),work_items:{...pageData(groups,offset).work_items,items:[groups[0]]}}:pageData(groups,offset));
  assert.equal(overlap.reason,'changed');
  const invalid=await readTodayWorkItems(async()=>({work_items:{items:[]}}));assert.equal(invalid.status,'error');assert.equal(invalid.reason,'invalid_page');
  const duplicate=await readTodayWorkItems(async()=>pageData([group(item('same'),item('same'))],0));assert.equal(duplicate.status,'error');assert.equal(duplicate.reason,'invalid_page');
});

test('invalidated loads stop reading pages and cannot represent complete or empty success',async()=>{
  let current=true;
  const read=await readTodayWorkItems(async()=>{current=false;return pageData([],0);},{isCurrent:()=>current});
  assert.equal(read.status,'cancelled');assert.equal(read.items.length,0);
});

const task=item('current',{status:'in_progress'});
function detail(current={}){return {detail:{task:{task_id:task.source_id,status:task.status,version:1,sensitivity:'normal'}},situation:{current:{source:'live_d1_task',task_id:task.source_id,status:task.status,task_version:1,...current}}};}
test('next step uses exact-version current situation or fresh capsule only, never description or stale historical text',()=>{
  assert.equal(todayTaskCue(task,detail({next_step:'Read evidence',next_step_source:'task_situation',situation_version:1})).text,'Read evidence');
  const capsule=detail();capsule.packet={current:{...capsule.situation.current,next_step:'Resume note',next_step_source:'resume_capsule'},capsule_state:{status:'ready'}};
  assert.equal(todayTaskCue(task,capsule).source,'resume_capsule');capsule.packet.capsule_state.status='stale';
  assert.equal(todayTaskCue(task,capsule).status,'stale');assert.notEqual(todayTaskCue(task,capsule).text,'Resume note');
  const old=detail({situation_stale:true,next_step:'Old',next_step_source:'task_situation'});assert.equal(todayTaskCue(task,old).status,'stale');
  assert.equal(todayTaskCue(task,detail()).status,'missing');assert.equal(todayTaskCue(task,null).status,'failed');
  for(const change of [{status:'done'},{status:'blocked'},{version:2},{sensitivity:'restricted'},{task_id:'other'}]){
    const read=detail();Object.assign(read.detail.task,change);assert.equal(todayTaskCue(task,read).status,'changed');
  }
});
