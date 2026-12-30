// Read-only presentation of source-pinned work records. No inferred Task or
// owner decision is persisted. Unknown project/case relationships stay visible.
const compact = (v, max = 360) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
import {instance} from '../instance-settings.js';
const known=instance.projectTargets,aliases=instance.projectAliases;
const target=([id,label])=>({id,label});
const repoName=repo=>repo?.split('/')[1]??'';
const exact=(o,k)=>Object.hasOwn(o,k)?o[k]:null;
const githubKey=(repo,number,type)=>`${repo}:${type}:${number??''}`;
export function targetForProject(project){
  const p=compact(project,180);if(!p)return {id:'unassigned',label:'対象未分類'};
  const name=exact(aliases,p)??p;const t=exact(known,name);
  return t?target(t):{id:'project:'+p,label:p};
}
export function targetForGitHub(repo,number,type){
  const t=exact(instance.githubTargets,githubKey(repo,number,type))??exact(known,repo);
  return t?target(t):{id:'repo:'+repo,label:repo};
}
function fixedCase(repo,number,type){return exact(instance.githubCases,githubKey(repo,number,type));}
function cleanMarkdown(s) {
  return compact(String(s??'')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g,'$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g,'$1')
    .replace(/https?:\/\/\S+/g,'（リンクは出典参照）')
    .replace(/^[\s>*#-]+/,'').replace(/\*\*|\x60/g,'')
    .replace(/^\[[ xX]\]\s*/,'')
    .replace(/<[^>]*>/g,'').replace(/^\s*\|\s*|\s*\|\s*$/g,'').replace(/\s*\|\s*/g,' · '));
}
function parseBody(body) {
  const s=String(body??'').slice(0,26000), sections=[], unchecked=[], textLines=[];
  let current={heading:'',lines:[]}, code=false;
  for (const raw of s.split(/\r?\n/)) {
    if(/^\s*(?:\x60{3,}|~{3,})/.test(raw)){code=!code;continue;}
    if(code||!raw.trim()||/^\s*\|?[\s|:-]+\|?\s*$/.test(raw))continue;
    textLines.push(raw);
    const heading=/^#{1,6}\s+(.+)$/.exec(raw);
    if(heading){sections.push(current);current={heading:cleanMarkdown(heading[1]),lines:[]};continue;}
    const check=/^\s*[-*]\s+\[ \]\s+(.+)$/.exec(raw);
    if(check&&unchecked.length<5)unchecked.push(cleanMarkdown(check[1]));
    const l=cleanMarkdown(raw);if(l&&current.lines.length<15)current.lines.push(l);
  }
  sections.push(current);
  const line=(patterns, count=2)=>sections.filter(s=>patterns.test(s.heading)).flatMap(s=>s.lines).filter(Boolean).slice(0,count);
  const labelled=(patterns)=>textLines.filter(l=>patterns.test(l)).map(l=>cleanMarkdown(l)).filter(Boolean).slice(0,2);
  const goals=line(/目的|ゴール|Goal|Objective|目指す|やりたい/i,1);
  const progressSections=sections.filter(s=>/現段階|現在地|再開地点|現在の状態|実装結果|実施結果|進捗|checkpoint/i.test(s.heading));
  const progress=[...new Set((progressSections.length?progressSections:sections.filter(s=>/現在|現状|完成|確認済み/i.test(s.heading)))
    .flatMap(s=>{
      const table=s.lines.filter(l=>/^\d{2} · /.test(l));
      return (table.length?table.slice(-2):s.lines.filter(l=>!/^次に必要なもの|^次の一手/.test(l)).slice(0,2));
    }))].slice(0,3);
  // Extract the recorded missing/next sentence rather than making a whole
  // historical paragraph or a plan checklist look like current fact.
  const sentences=textLines.flatMap(l=>cleanMarkdown(l).split(/(?<=。)/).map(x=>x.trim()).filter(Boolean));
  const gap=[...line(/不足|未確認|未実施|残課題|残り|未解決|必要条件|判断事項|blocker/i,2),
    ...sentences.filter(l=>/未確認|未実施|未検証|未成立|未試験|受入.{0,8}待ち|受入は待ち/.test(l)).slice(-3)].slice(0,4);
  const explicitNext=[...labelled(/^(?:\s*[-*]\s+)?(?:\*\*)?(?:次に必要なもの|次の一手|次の手|次回(?:Codex)?(?:作業|実行)|再開時の作業)(?:\*\*)?\s*[:：]/i),
    ...line(/次の(?:一手|手順|作業)|次回(?:Codex)?作業|次に必要|再開手順|Next step/i,2),
    ...sentences.filter(l=>/次の確認は|次のセッションでは|次回は|次回の作業は/.test(l)).slice(-1)].filter(Boolean);
  return {goal:goals[0]??null,progress,gaps:[...new Set([...gap,...unchecked])].slice(0,3),
    next:explicitNext[0]??unchecked[0]??null,next_basis:explicitNext.length?'source_next_step':unchecked.length?'unchecked_candidate':null,
    body_truncated:String(body??'').length>s.length};
}
const observation = (title, repo, labels=[]) => instance.observationRepositories.includes(repo)
  || /\[保留\]|\[観察\]|\[停止\]|見直し候補|再評価する条件|再評価する$|退役済み/.test(title)
  || labels.some(l=>/^(hold|deferred|watch|observation|idea|archived)$/i.test(l));
export function githubRecord({repository,id,number,type,title,body,state,updated_at,url,labels=[],draft=null,bot=false,revision=null}) {
  const parsed=parseBody(body), t=targetForGitHub(repository,number,type);
  const idKey=String(id);
  const status=bot?'maintenance':observation(title,repository,labels)?'observation':'unverified';
  return {key:type+':'+idKey,source_type:type,source_id:idKey,target:t,
    case_key:fixedCase(repository,number,type),title:compact(title,240),
    goal:parsed.goal??compact(title,240),goal_basis:parsed.goal?'source_heading':'source_title',
    current:parsed.progress.length?parsed.progress:[type==='github_doc'?'引継ぎ資料あり・現行状態は要照合':type==='github_pr'?'未マージ・作業実行中かは未確認':'未クローズ・作業実行中かは未確認'],
    gaps:parsed.gaps,next_step:parsed.next,next_basis:parsed.next_basis,
    status,source:{type,id:idKey,repository,number,url,revision:revision??updated_at,updated_at,state,draft},body_truncated:parsed.body_truncated};
}
export function taskRecord(task, current, capsule) {
  const c= capsule?.sensitivity==='normal'&&capsule.snapshot_state?.status==='ready'&&String(capsule.target_revision)===String(task.version) ? capsule : null;
  const exact=current?.task_id===task.task_id&&Number(current.task_version)===Number(task.version)&&current.status===task.status;
  const latest=exact?current:null;
  const cue=latest?.next_step_source==='task_situation'&&!latest.situation_stale?latest.next_step: c?.current?.task_id===task.task_id&&Number(c.current.task_version)===Number(task.version)?c.current.next_step:null;
  const progress=latest?.current_state??c?.current_state??c?.current?.resume_note?.current_state??null;
  const status=task.status==='in_progress'?'in_progress':task.status==='blocked'?'blocked':task.status==='deferred'?'observation':'open';
  return {key:'task:'+task.task_id,source_type:'task',source_id:task.task_id,target:targetForProject(task.project_key),case_key:null,
    title:compact(task.title,240),goal:compact(c?.goal??task.description??task.title,360),goal_basis:c?'verified_capsule':'task_record',
    current:progress?[compact(progress)]:[],gaps:(c?.unresolved??[]).map(x=>compact(x)).filter(Boolean).slice(0,3),
    next_step:cue?compact(cue):null,next_basis:cue?(latest?.next_step_source==='task_situation'?'task_situation':'verified_capsule'):null,
    status,due_at:task.due_at??null,source:{type:'task',id:task.task_id,revision:String(task.version),updated_at:task.updated_at,state:task.status,url:'/#tasks?type=task&id='+encodeURIComponent(task.task_id)},
    stale:!!latest?.situation_stale&&!cue};
}
export function knowledgeRecord(k) {
  const t=targetForProject(k.project_key);
  const basis=k.evidence_basis??'unknown';
  const explicit=['user_explicit','user_confirmed','user_authored'].includes(basis);
  return {key:'knowledge:'+k.knowledge_id,source_type:'knowledge',source_id:k.knowledge_id,target:t,
    title:compact(k.title,240),statement:compact(k.statement,600),status:k.status,kind:k.kind,evidence_basis:basis,
    next_step:explicit&&k.status==='active'&&k.next_step?compact(k.next_step):null,
    source:{type:'knowledge',id:k.knowledge_id,revision:String(k.version),updated_at:k.updated_at,url:'/#tasks?type=knowledge&id='+encodeURIComponent(k.knowledge_id),state:k.status,evidence_basis:basis}};
}
const rank={in_progress:0,blocked:1,open:2,unverified:3,observation:4,maintenance:5};
const dueOrder=(a,b)=>String(a.due_at??'9999').localeCompare(String(b.due_at??'9999'));
const isoOrder=(a,b)=>String(b.source.updated_at??'').localeCompare(String(a.source.updated_at??''));
export function groupWorkboard(records, knowledge, links=[]) {
  // Only actual same_case links and declared engineering identity groups may
  // merge objectives. A target can have many different objectives.
  // User-configured, bounded observation filters. Only an active explicit
  // owner decision may suppress a matching historical candidate. No writes.
  const matches=(text,terms)=>terms.some(term=>String(text??'').toLocaleLowerCase().includes(term.toLocaleLowerCase()));
  const stopped=instance.observationRules.filter(rule=>knowledge.some(k=>k.target.id===rule.targetId&&k.status==='active'&&['user_explicit','user_confirmed','user_authored'].includes(k.evidence_basis)&&['decision','state'].includes(k.kind)&&matches(k.title,rule.titleTerms)&&matches(k.title+' '+k.statement,rule.stopTerms)));
  const items=records.filter(r=>r&&r.key).map(r=>r.status==='unverified'&&stopped.some(rule=>r.target.id===rule.targetId&&matches(r.title,rule.titleTerms)&&!matches(r.title,rule.exceptionTerms))?{...r,status:'observation'}:r);
  const parent=new Map(items.map(i=>[i.key,i.key]));
  const root=k=>{while(parent.get(k)!==k)k=parent.get(k);return k;};
  const union=(x,y)=>{if(!parent.has(x)||!parent.has(y))return;const a=root(x),b=root(y);if(a!==b)parent.set(a>b?a:b,a>b?b:a);};
  const fixed=new Map();
  for(const r of items)if(r.case_key){if(fixed.has(r.case_key))union(r.key,fixed.get(r.case_key));else fixed.set(r.case_key,r.key);}
  for(const l of links)if(l.relation==='same_case')union(l.left_type+':'+l.left_id,l.right_type+':'+l.right_id);
  const groups=new Map();
  for(const item of items){const k=root(item.key);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(item);}
  const targets=new Map();
  const add=t=>{if(!targets.has(t.id))targets.set(t.id,{...t,goals:[],observation:[],knowledge:[]});return targets.get(t.id);};
  for(const [id,members] of groups){
    const sorted=[...members].sort((a,b)=>(rank[a.status]??9)-(rank[b.status]??9)||isoOrder(a,b));
    const active=sorted.filter(i=>!['observation','maintenance'].includes(i.status));
    const candidates=active.length?active:sorted;
    const task=candidates.find(i=>i.source_type==='task');
    const newest=[...candidates].sort(isoOrder);
    const primary=task??newest.find(i=>i.source_type==='github_doc')??newest[0];
    const progressSource=task?.current?.length?task:newest.find(i=>i.source_type==='github_doc'&&i.current?.length)??primary;
    const explicit=candidates.find(i=>i.source_type==='task'&&i.next_step)??newest.find(i=>i.source_type==='github_doc'&&i.next_basis==='source_next_step')??newest.find(i=>i.next_step&&i.next_basis==='source_next_step')??newest.find(i=>i.next_step);
    const rootItem=[...candidates].filter(x=>x.goal_basis==='source_heading').sort((a,b)=>(a.source.number??999)-(b.source.number??999))[0];
    const status=sorted[0].status;
    const g={id,title:task?.title??rootItem?.title??primary.title,goal:task?.goal??rootItem?.goal??primary.goal,
      status,due_at:members.map(i=>i.due_at).filter(d=>d&&Number.isFinite(Date.parse(d))).sort()[0]??null,current:progressSource.current,gaps:[...new Set([progressSource,...newest].flatMap(i=>i.gaps??[]))].slice(0,3),
      next_step:explicit?.next_step??null,next_basis:explicit?.next_basis??null,next_source:explicit?.source??null,
      current_source:progressSource.source,goal_source:task?.source??rootItem?.source??primary.source,
      stale:members.some(i=>i.stale||i.body_truncated),
      state_mismatch:members.some(i=>['observation','maintenance'].includes(i.status))&&active.length>0,
      targets:[...new Set(members.map(i=>i.target.label))],sources:sorted.map(i=>({...i.source,title:i.title,status:i.status})),
      items:sorted.map(({target,case_key,...rest})=>rest)};
    const t=add(primary.target);
    (active.length?t.goals:t.observation).push(g);
  }
  for(const k of knowledge){
    // Only scoped, visible evidence enters the target board; candidate
    // observations are context, not another open task.
    if(k.target.id==='unassigned')continue;
    add(k.target).knowledge.push(k);
  }
  for(const t of targets.values()){
    t.goals.sort((a,b)=>(rank[a.status]??9)-(rank[b.status]??9)||dueOrder(a,b)||a.title.localeCompare(b.title,'ja'));
    t.observation.sort((a,b)=>(rank[a.status]??9)-(rank[b.status]??9));
    t.knowledge.sort((a,b)=>isoOrder(a,b));
    // Explicit stop evidence stays prominent next to old engineering plans.
    t.stop_evidence=t.knowledge.filter(k=>k.status==='active'&&['user_explicit','user_confirmed','user_authored'].includes(k.evidence_basis)&&['decision','state','requirement'].includes(k.kind)&&/停止|退役|見送り|中止/.test(k.title+' '+k.statement)).slice(0,4);
    // Do not infer that a newer decision stops every goal on this target.
    for(const g of t.goals)if(t.stop_evidence.length&&g.status==='unverified'){
      g.state_mismatch=true;g.stop_check=true;
    }
    // Explicitly recorded next steps without an unfinished Task remain
    // a separate candidate for state verification, never a confirmed open Task.
    t.knowledge_candidates=t.knowledge.filter(k=>k.next_step).slice(0,5);
  }
  return [...targets.values()].sort((a,b)=>(a.goals.length?0:1)-(b.goals.length?0:1)
    || (rank[a.goals[0]?.status]??9)-(rank[b.goals[0]?.status]??9)||a.label.localeCompare(b.label,'ja'));
}
