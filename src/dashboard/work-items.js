import { DomainError } from '../domain/errors.js';
import { nowIso } from '../domain/utils.js';
import { getInspectionSummary } from '../inspection/service.js';
import { ENGINEERING_REPOSITORIES, engineeringCoverage } from '../engineering/issues.js';
import { ownerJudgmentState, exactKnowledgeRecording, additionalRecordingDiagnostics, isStoredDeferredEvent, reviewDiagnostics, countWaitingDiagnostic } from '../context/owner-judgment.js';

const unresolved={task:['open','in_progress','blocked','deferred'],github_issue:['open'],event:['pending','needs_review'],knowledge:['candidate','needs_review'],insight:['candidate'],inspection:['open','acknowledged']};
const ownerLanes=['decision','check_evidence','backlog'];
function ownerLane(item){
  if(item.source_type==='knowledge'&&item.needs_judgment&&['decision','preference','policy'].includes(item.knowledge_kind))return 'decision';
  if(item.source_type==='event'&&item.needs_judgment||item.source_type==='knowledge'&&item.unresolved)return 'check_evidence';
  return 'backlog';
}
const ownerActionable=item=>item.needs_judgment||item.unresolved&&(
  item.source_type==='task'||item.source_type==='knowledge'||
  item.source_type==='github_issue'&&item.status==='open'&&item.availability==='available');
export const workKey=(type,id)=>`${type}:${id}`;
export async function readWorkItems(db,{at=nowIso(),sensitivity='normal'}={}) {
  if(!['normal','sensitive','restricted'].includes(sensitivity))throw new DomainError('validation_error','Invalid sensitivity',400);
  const permitted=sensitivity==='restricted'?['normal','sensitive','restricted']:sensitivity==='sensitive'?['normal','sensitive']:['normal'];
  const result=await db.batch([
    db.prepare('SELECT task_id AS id,title,description AS preview,status,project_key,due_at,updated_at,sensitivity,origin_event_id,version FROM tasks'),
    db.prepare(`SELECT e.event_id AS id,e.source_type AS capture_source_type,e.source_key,e.evidence_basis,e.content_hash,
      e.summary AS title,e.status,e.captured_at AS updated_at,e.sensitivity,e.payload_json,${exactKnowledgeRecording},${additionalRecordingDiagnostics}
      FROM events_with_review_status e`),
    db.prepare('SELECT knowledge_id AS id,title,statement AS preview,status,updated_at,sensitivity,version,kind FROM knowledge'),
    db.prepare('SELECT insight_id AS id,title,statement AS preview,status,updated_at,sensitivity,version FROM insights'),
    db.prepare(`SELECT c.* FROM engineering_issue_cache c JOIN engineering_issue_sync s ON c.repository=s.repository AND c.generation=s.generation`),
    db.prepare('SELECT * FROM work_item_links WHERE active=1'),
    // Full history, independent of the inspection screen's display cap.
    db.prepare('SELECT * FROM inspection_issues'),
    db.prepare("SELECT * FROM owner_review_actions WHERE source_type='event'"),
    db.prepare("SELECT result_json FROM work_item_requests WHERE json_extract(result_json,'$.operation')='approved_application'"),
    db.prepare("SELECT result_json FROM work_item_requests WHERE json_extract(result_json,'$.operation')='insight_judgment'")
  ]);
  const items=[];
  const applications=(result[8].results??[]).map(r=>JSON.parse(r.result_json));
  const ownerActions=result[7].results??[];
  const knowledgeReferences=(result[2].results??[]).map(k=>({knowledge_id:k.id,version:k.version}));
  const judgments=(result[9].results??[]).map(r=>JSON.parse(r.result_json));
  for(const [i,type,view] of [[0,'task','tasks'],[1,'event','events'],[2,'knowledge','knowledge'],[3,'insight','insights']]) {
    for(const r of result[i].results??[])if(permitted.includes(r.sensitivity)) {
      let project=r.project_key??null;
      if(type==='event') {const p=JSON.parse(r.payload_json??'{}');project=p.project??p.details?.project??null;
        const unresolved=p.details?.unresolved;
        const first=Array.isArray(unresolved)?unresolved.find(x=>typeof x==='string'&&x.trim()):null;
        if(first)r.check_preview=Array.from(first.trim()).slice(0,120).join('');
      }
      items.push({key:workKey(type,r.id),source_type:type,source_id:r.id,title:r.title,preview:r.preview??'',status:r.status,project_key:project,
        due_at:r.due_at??null,updated_at:r.updated_at,version:r.version??null,sensitivity:r.sensitivity,
        detail_ref:{kind:view,id:r.id},related_sources:r.origin_event_id?[{source_type:'event',source_id:r.origin_event_id,relation:'origin'}]:[],freshness:{source:'live_d1',checked_at:at}});
      if(type==='knowledge')items.at(-1).knowledge_kind=r.kind;
      if(type==='insight')items.at(-1).judgment_state=r.status==='candidate'?(judgments.some(j=>j.insight_id===r.id&&j.version===r.version&&j.decision==='defer')?'deferred':'unjudged'):r.status;
      if(type==='event'){
        // Metadata only; no target identity/content is added to this projection.
        items.at(-1).evidence_basis=r.evidence_basis;
        if(r.check_preview)items.at(-1).check_preview=r.check_preview;
        items.at(-1).recorded_exactly=!!r.recorded_exactly;
        items.at(-1).review_deferred=isStoredDeferredEvent(r);
        const judged=ownerJudgmentState({...r,event_id:r.id,source_type:r.capture_source_type,summary:r.title},ownerActions,applications,
          knowledgeReferences);
        if(judged)Object.assign(items.at(-1),judged);
      }
    }
  }
  const coverage=await engineeringCoverage(db,at);
  for(const r of result[4].results??[])if(ENGINEERING_REPOSITORIES.includes(r.repository))items.push({key:workKey('github_issue',r.issue_id),source_type:'github_issue',source_id:r.issue_id,
    repository:r.repository,number:r.number,title:r.title,status:r.state,availability:r.availability,project_key:r.repository,due_at:null,updated_at:r.updated_at,
    labels:JSON.parse(r.labels_json),milestone:r.milestone,detail_ref:{kind:'external',url:r.url},related_sources:[],freshness:coverage.find(c=>c.repository===r.repository)});
  const inspection=await getInspectionSummary(db,{at});
  const findings=new Map(inspection.findings.map(f=>[f.issue_id,f]));
  const stored=new Map((result[6].results??[]).map(r=>[r.issue_id,r]));
  for(const id of new Set([...stored.keys(),...findings.keys()])) {
    const r=stored.get(id),f=findings.get(id);
    items.push({key:workKey('inspection',id),source_type:'inspection',source_id:id,title:f?.title??r.code,status:f?(r?.state==='acknowledged'?'acknowledged':'open'):r.state,
      persisted_status:r?.state??null,current_finding:!!f,project_key:null,due_at:null,updated_at:f?at:r.last_detected_at,detail_ref:{kind:'inspection',id},related_sources:[],freshness:{source:'live_d1',checked_at:at}});
  }
  for(const item of items) {
    // An authenticated approval proof records a completed owner judgment. Its
    // Daily processing and optional Knowledge application have separate lifecycles.
    item.unresolved=!item.judgment_complete&&unresolved[item.source_type].includes(item.status)||item.availability==='unavailable';
    item.category=item.source_type==='inspection'?'inspection':['event','knowledge','insight'].includes(item.source_type)?'review':item.status==='blocked'?'blocked':item.status==='in_progress'?'progress':'other';
    item.needs_judgment=(item.source_type==='event'&&!item.judgment_complete&&!item.review_deferred&&item.status==='needs_review')||(item.source_type==='knowledge'&&item.status==='needs_review')||(item.source_type==='insight'&&item.status==='candidate');
  }
  const visible=new Map(items.map(i=>[i.key,i]));
  const links=(result[5].results??[]).filter(l=>visible.has(workKey(l.left_type,l.left_id))&&visible.has(workKey(l.right_type,l.right_id)));
  for(const l of links)for(const [a,b] of [[workKey(l.left_type,l.left_id),workKey(l.right_type,l.right_id)],[workKey(l.right_type,l.right_id),workKey(l.left_type,l.left_id)]])visible.get(a).related_sources.push({key:b,relation:l.relation,link_id:l.link_id,version:l.version});
  return {items,links,coverage:[{source_type:'d1',coverage:'live',checked_at:at},{source_type:'github_issue',repositories:coverage}],at};
}

export async function listWorkItems(db,query={}) {
  const at=query.at??nowIso();
  const raw=await readWorkItems(db,{at,sensitivity:query.sensitivity??'normal'});
  const mode=query.mode??'unresolved';
  if(!['owner','unresolved','all','history','application'].includes(mode))throw new DomainError('validation_error','Invalid mode',400);
  const limit=Math.min(100,Math.max(1,Number(query.limit)||20)),offset=Number(query.offset)||0;
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit))throw new DomainError('validation_error','Invalid page',400);
  const parent=new Map(raw.items.map(i=>[i.key,i.key]));
  const root=k=>{while(parent.get(k)!==k)k=parent.get(k);return k;};
  for(const l of raw.links)if(l.relation==='same_case') {
    const a=root(workKey(l.left_type,l.left_id)),b=root(workKey(l.right_type,l.right_id));
    parent.set(a>b?a:b,a>b?b:a);
  }
  const groups=new Map();
  for(const item of raw.items){const key=root(item.key);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(item);}
  const matches=item=>(!query.source_type||item.source_type===query.source_type)&&(!query.status||item.status===query.status)
    &&(!query.project_key||item.project_key===query.project_key)&&(!query.q||(item.title+' '+(item.preview??'')).toLocaleLowerCase().includes(query.q.toLocaleLowerCase()));
  const isSelected=members=>mode==='application'?members.some(i=>i.application_status==='unapplied'&&i.application_reason==='target_scope_required'&&matches(i)):
    (mode==='owner'||mode==='all'||mode==='unresolved'&&members.some(i=>i.unresolved)||mode==='history'&&members.every(i=>!i.unresolved))&&members.some(matches);
  const counts={},groupItems=[],owner_lane_counts={decision:0,check_evidence:0,backlog:0};
  for(const [key,group] of groups) {
    const members=mode==='owner'?group.filter(ownerActionable):group;
    if(!isSelected(members))continue;
    for(const item of members)counts[item.source_type]=(counts[item.source_type]??0)+1;
    const laneRank=i=>mode==='owner'?ownerLanes.indexOf(ownerLane(i)):0;
    const rank=i=>!i.unresolved?5:i.category==='inspection'?0:i.status==='blocked'||i.due_at&&i.due_at<at?1:i.category==='review'?2:i.status==='in_progress'?3:4;
    members.sort((a,b)=>laneRank(a)-laneRank(b)||rank(a)-rank(b)||a.key.localeCompare(b.key));
    if(mode==='owner')for(const item of members)item.owner_lane=ownerLane(item);
    const owner_lane=members[0].owner_lane;
    if(owner_lane)owner_lane_counts[owner_lane]++;
    groupItems.push({key,title:members[0].title,members,state_mismatch:members.some(i=>i.unresolved)&&members.some(i=>!i.unresolved),rank:rank(members[0]),...(owner_lane?{owner_lane}:{})});
  }
  groupItems.sort((a,b)=>(mode==='owner'?ownerLanes.indexOf(a.owner_lane)-ownerLanes.indexOf(b.owner_lane):0)||a.rank-b.rank||a.key.localeCompare(b.key));
  // Optional application counts remain discoverable from Overview even when
  // completed judgments no longer appear in its default unresolved projection.
  const applicationCounts={};for(const item of raw.items)if(item.application_status&&matches(item))applicationCounts[item.application_status]=(applicationCounts[item.application_status]??0)+1;
  const applicationReasons={},diagnostics=reviewDiagnostics();
  for(const item of raw.items)if(matches(item)){
    if(item.application_reason)applicationReasons[item.application_reason]=(applicationReasons[item.application_reason]??0)+1;
    if(item.source_type==='event'&&item.needs_judgment)countWaitingDiagnostic(diagnostics,item);
  }
  const insightCounts={};for(const item of raw.items)if(item.source_type==='insight')insightCounts[item.judgment_state]=(insightCounts[item.judgment_state]??0)+1;
  return {items:groupItems.slice(offset,offset+limit),counts,...(mode==='owner'?{owner_lane_counts}:{}),total_items:Object.values(counts).reduce((a,b)=>a+b,0),total_groups:groupItems.length,
    judgment_waiting_count:groupItems.reduce((n,g)=>n+g.members.filter(i=>i.needs_judgment).length,0),application_counts:applicationCounts,
    application_reason_counts:applicationReasons,review_diagnostics:diagnostics,insight_judgment_counts:insightCounts,page:{offset,limit,has_more:offset+limit<groupItems.length},coverage:raw.coverage,checked_at:at,scope:ENGINEERING_REPOSITORIES};
}
