import {instance} from './instance-settings.js';
const $=id=>document.getElementById(id);
const labels={in_progress:'進行中',blocked:'条件待ち',open:'未着手',unverified:'状態確認が必要',observation:'保留・観察',maintenance:'依存更新'};
const srcLabels={task:'vNext Task',knowledge:'vNext Knowledge',github_issue:'GitHub Issue',github_pr:'GitHub PR',github_doc:'GitHub 引継ぎ'};
const coverageLabels={complete:'取得済み',partial:'一部取得',unavailable:'未取得',credentials_missing:'資格情報未設定',engineering_disabled:'GitHub取得無効',invalid_scope:'取得対象の設定不正',no_repositories:'取得対象なし'};
const nextLabels={task_situation:'版一致の作業状況',verified_capsule:'版一致の再開記録',source_next_step:'元資料に書かれた手順（実行前に照合）',unchecked_candidate:'元資料の未チェック項目（完了状況は要確認）'};
const time=v=>{try{return v?new Intl.DateTimeFormat('ja-JP',{dateStyle:'short',timeStyle:'short',timeZone:instance.timeZone}).format(new Date(v)):'更新時刻未確認';}catch{return '更新時刻未確認';}};
const node=(tag,text='',cls='')=>{const v=document.createElement(tag);if(text)v.textContent=text;if(cls)v.className=cls;return v;};
function safeLink(value){
  if(typeof value!=='string')return null;
  if(value.startsWith('/#tasks?'))return value;
  try{const u=new URL(value);if(u.origin==='https://github.com'&&!u.username&&!u.password&&[...instance.workboardRepositories,...instance.engineeringRepositories].some(repo=>u.pathname.startsWith('/'+repo+'/')))return u.href;}catch{}
  return null;
}
function sourceName(s){return (srcLabels[s?.type]??'出典')+(s?.repository?' · '+s.repository+(s.number?' #'+s.number:''):'');}
function sourceLine(s,text){
  const url=safeLink(s?.url);
  const v=url?node('a',text??sourceName(s)):node('span',text??sourceName(s));
  if(url){v.href=url;if(url.startsWith('https:')){v.target='_blank';v.rel='noopener noreferrer';}}
  return v;
}
function field(name,values,kind='',caption=''){
  const dl=node('dl','','wb-field'+(kind?' '+kind:''));dl.append(node('dt',name));
  const dd=node('dd',Array.isArray(values)?values.join('\n'):values??'');dl.append(dd);
  if(caption)dl.append(node('div',caption,'wb-small'));return dl;
}
function goalCard(g){
  const a=node('article','','wb-goal'),h=node('div','','wb-goal-head');
  h.append(node('h4',g.title),node('span',labels[g.status]??'状態未確認','tag'));a.append(h);
  if(g.due_at)a.append(node('div','登録期限：'+time(g.due_at),'wb-small'));
  const fields=node('div','','wb-fields');
  fields.append(field('やりたいこと',g.goal||'目的未記録','',g.goal_source?sourceName(g.goal_source):''),
    field('不足しているもの',g.gaps?.length?g.gaps:'未記録・不足なしとは限りません'),
    field('今どこまで進んでいるか',g.current?.length?g.current:'再開地点が未記録です','',g.current_source?sourceName(g.current_source):''),
    field('次の一手',g.next_step||'具体的な次の手は未記録。出典で確認する。','next',nextLabels[g.next_basis]??'AIによる完了・再開の確定ではありません'));
  a.append(fields);
  if(g.stop_check)a.append(node('div','この対象には停止・退役・見送りの記録もあります。古い計画をそのまま再開せず下の方針を確認してください。','wb-warning'));
  else if(g.state_mismatch)a.append(node('div','出典間の状態が異なります。実際の状態を確認してください。','wb-warning'));
  if(g.stale)a.append(node('div','古い再開記録または取得上限で省略された記録があります。','wb-warning'));
  const d=node('details','','wb-source-details');d.append(node('summary','根拠・再開地点（'+(g.sources?.length??0)+'件）'));
  if(g.next_source){const p=node('p','次の手の出典：');p.append(sourceLine(g.next_source));d.append(p);}
  const list=node('ul');
  for(const s of g.sources??[]){const li=node('li');li.append(sourceLine(s,s.title??sourceName(s)),node('div',sourceName(s)+' · '+time(s.updated_at)+(s.draft===true?' · Draft':'')+(s.revision?' · 版 '+String(s.revision).slice(0,20):''),'wb-small'));list.append(li);}
  d.append(list);
  // Each source's own fields remain available for disagreements or separate
  // implementation stages; no automatic execution or mutation buttons.
  for(const i of g.items??[]){const p=node('details');p.append(node('summary',i.title));if(i.current?.length)p.append(node('p','状態：'+i.current.join(' / ')));if(i.gaps?.length)p.append(node('p','不足候補：'+i.gaps.join(' / ')));if(i.next_step)p.append(node('p','次の手（出典上）：'+i.next_step));d.append(p);}
  a.append(d);return a;
}
function evidence(k){
  const li=node('li');li.append(sourceLine(k.source,k.title),node('div',k.statement),node('div',(k.status==='active'?'保存済み':'未確定')+' · '+k.evidence_basis+' · '+time(k.source?.updated_at),'wb-small'));
  if(k.next_step)li.append(node('div','記録上の次の手（未消化か要確認）：'+k.next_step));return li;
}
function targetCard(t,goals,observation=false){
  const a=node('article','','wb-target'),header=node('header');
  header.append(node('h3',t.label),node('span',goals.length+'目的','tag'));a.append(header);
  for(const g of goals)a.append(goalCard(g));
  if(!observation&&t.stop_evidence?.length){const s=node('section','','wb-evidence');s.append(node('h4','停止・見送りに関する保存済み方針'));const ul=node('ul');for(const k of t.stop_evidence)ul.append(evidence(k));s.append(ul);a.append(s);}
  if(!goals.length&&t.knowledge_candidates?.length){
    const s=node('section','','wb-evidence');s.append(node('h4','記録上の次の手（未消化か要確認）'));
    const ul=node('ul');for(const k of t.knowledge_candidates.slice(0,2)){const li=node('li',k.next_step);li.append(node('div','出典：'),sourceLine(k.source,k.title));ul.append(li);}s.append(ul);a.append(s);
  }
  if(t.knowledge?.length){
    const d=node('details','','wb-evidence');d.append(node('summary','vNextの関連する方針・状態（'+t.knowledge.length+'件）'));
    const ul=node('ul');for(const k of t.knowledge)ul.append(evidence(k));d.append(ul);a.append(d);
  }
  return a;
}
let current=null,previous=null,serial=0;
function render(){
  if(!current)return;
  const q=$('wb-search').value.trim().toLocaleLowerCase(),state=$('wb-filter').value;
  const matches=(t,g)=>!q||[t.label,g?.title,g?.goal,g?.next_step,...(g?.current??[]),...(g?.gaps??[])].join(' ').toLocaleLowerCase().includes(q);
  const targetList=$('wb-targets'),otherList=$('wb-other');targetList.replaceChildren();otherList.replaceChildren();
  let count=0,others=0;
  for(const t of current.targets??[]){
    const goals=(t.goals??[]).filter(g=>(!state||g.status===state)&&matches(t,g));
    const obs=(t.observation??[]).filter(g=>matches(t,g));
    if(goals.length){targetList.append(targetCard(t,goals));count++;}
    if(obs.length||(!t.goals?.length&&t.knowledge?.length&&(!q||matches(t,null)||t.knowledge.some(k=>(k.title+' '+k.statement).toLocaleLowerCase().includes(q))))){
      otherList.append(targetCard(t,obs,true));others++;
    }
  }
  if(!count)targetList.append(node('p',current.status==='complete'?'取得範囲に該当する作業はありません。':'取得できた範囲に該当する作業はありません。未取得範囲は確認が必要です。','wb-empty'));
  if(!others)otherList.append(node('p','取得範囲に該当する保留・観察記録はありません。','wb-empty'));
  $('wb-target-count').textContent=String((current.targets??[]).filter(t=>t.goals?.length).length);
  $('wb-goal-count').textContent=String(current.counts?.active_goals??0);
  $('wb-hold-count').textContent=String(current.counts?.observations??0);
  $('wb-other-count').textContent=others+'対象';
}
function renderCoverage(data){
  const area=$('wb-source-coverage');area.replaceChildren();
  const d=data.coverage?.runtime??{},g=data.coverage?.github??{};
  area.append(node('p','vNext：'+(coverageLabels[d.status]??d.status??'未取得')+' · 通常の機密区分のみ · Task '+(d.tasks??'—')+'件・対象付き知識 '+(d.knowledge??'—')+'件'));
  if(d.capsules)area.append(node('p','再開記録：'+d.capsules.checked+'件照合'+(d.capsules.omitted?'・'+d.capsules.omitted+'件は詳細で照合':'')+(d.capsules.failed?'・取得失敗 '+d.capsules.failed+'件':''),'wb-small'));
  area.append(node('p','GitHub：'+(coverageLabels[g.status]??g.status??'未取得')+' · 設定済みリポジトリのみ（新規repoは設定追加が必要）。未取得は0件ではありません。'));
  const ul=node('ul','','wb-coverage-list');
  for(const r of g.repositories??[])ul.append(node('li',r.repository+' · '+(coverageLabels[r.status]??r.status)+(r.status==='complete'?' '+r.count+'件':r.count?'（取得分 '+r.count+'件）':'')+(r.error_code?' · '+r.error_code:'')));
  for(const r of g.documents??[])ul.append(node('li',r.repository+' / '+r.path+' · '+(coverageLabels[r.status]??r.status)+(r.error_code?' · '+r.error_code:'')));
  area.append(ul);
  if(previous&&data.status!=='complete'){
    const details=node('details');details.append(node('summary','前回の表示（古い記録・今回未取得の確認用）'));
    details.append(node('p','前回取得：'+time(previous.checked_at)+'。現在の状態ではありません。','wb-warning'));
    for(const t of previous.targets??[])if(t.goals?.length)details.append(targetCard(t,t.goals));area.append(details);
  }
}
async function load(){
  const ticket=++serial;const b=$('wb-refresh'),status=$('wb-status'),list=$('wb-targets');
  b.disabled=true;list.setAttribute('aria-busy','true');status.dataset.state='loading';status.textContent='vNext・GitHubを読み取り中…';
  try{
    const resp=await fetch('/api/v1/dashboard/workboard',{cache:'no-store',credentials:'same-origin'});
    if(!resp.ok)throw Error('http_'+resp.status);
    const data=(await resp.json()).workboard;
    if(ticket!==serial)return;
    if(!data||!Array.isArray(data.targets)||!data.coverage)throw Error('invalid_response');
    if(current?.status==='complete')previous=current;current=data;
    status.dataset.state=data.status;
    status.textContent=(coverageLabels[data.status]??'未確認')+' · 最終取得 '+time(data.checked_at)+(data.status==='complete'?' · 設定された範囲':' · 未取得の対象は取得範囲を確認');
    render();renderCoverage(data);
    if(data.status!=='complete')$('wb-coverage').open=true;
  }catch(error){
    if(ticket!==serial)return;
    status.dataset.state='unavailable';status.textContent='現在の取得に失敗しました。'+(current?'前回の表示（'+time(current.checked_at)+'）を保持しています。古い情報です。':'取得件数は未確認です。時間をおいて再取得してください。');
    if(!current)list.replaceChildren(node('p','データを取得できませんでした。','wb-empty'));
  }finally{if(ticket===serial){b.disabled=false;list.removeAttribute('aria-busy');}}
}
$('wb-refresh').addEventListener('click',load);
$('wb-search').addEventListener('input',render);
$('wb-filter').addEventListener('change',render);
load();
