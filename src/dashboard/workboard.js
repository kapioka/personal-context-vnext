import { projectTaskCurrent } from '../domain/task-current.js';
import { githubRecord, taskRecord, knowledgeRecord, groupWorkboard } from './workboard-model.js';

const MAX_REPOS=20, MAX_PAGES=2, PAGE_SIZE=100, MAX_BODY=2*1024*1024, MAX_RECORDS=500;
const REPO=/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const activeTasks=['open','in_progress','blocked','deferred'];
const deadline=()=>Date.now()+30000;
import {instance} from '../instance-settings.js';
const docScope=instance.checkpoints;
const fail=(code)=>Object.assign(new Error(code),{code});
const safeFailure=e=>['rate_limited','github_401','github_403','github_404','github_unavailable','redirect_rejected','timeout_or_network','response_limit','invalid_response','invalid_page','time_budget','d1_free_limit_exceeded'].includes(e?.code)?e.code:'read_failed';

export function workboardRepositories(env){
  const values=String(env.WORKBOARD_GITHUB_REPOSITORIES??instance.workboardRepositories.join(',')).split(',').map(s=>s.trim()).filter(Boolean);
  const repos=[...new Set(values)];
  if(repos.length>MAX_REPOS||repos.some(r=>!REPO.test(r)||['.','..'].includes(r.split('/')[1])||!instance.workboardRepositories.includes(r)))throw fail('invalid_repository_scope');
  return repos;
}
async function jsonBounded(response,limit){
  const len=Number(response.headers.get('content-length'));
  if(Number.isFinite(len)&&len>limit)throw fail('response_limit');
  if(!response.body)throw fail('invalid_response');
  const reader=response.body.getReader(),chunks=[];let size=0;
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit)throw fail('response_limit');chunks.push(value);}
  }finally{try{await reader.cancel();}catch{}reader.releaseLock();}
  const bytes=new Uint8Array(size);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.byteLength;}
  try{return JSON.parse(new TextDecoder().decode(bytes));}catch{throw fail('invalid_response');}
}
async function githubGet(env,url,until,fetcher){
  let u;try{u=new URL(url)}catch{throw fail('invalid_response')}
  const match=/^\/repos\/([^/]+\/[^/]+)\/(?:issues|contents\/.+)$/.exec(u.pathname);
  if(u.origin!=='https://api.github.com'||u.username||u.password||!match||!workboardRepositories(env).includes(match[1]))throw fail('invalid_response');
  const remaining=until-Date.now();if(remaining<=0)throw fail('time_budget');
  let response;
  try{response=await fetcher(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(Math.min(7000,remaining)),headers:{
    Accept:'application/vnd.github+json','User-Agent':'personal-context-workboard','X-GitHub-Api-Version':'2026-03-10',
    Authorization:'Bearer '+env.ENGINEERING_GITHUB_TOKEN}});}
  catch{throw fail('timeout_or_network');}
  if(response.status>=300&&response.status<400)throw fail('redirect_rejected');
  if(!response.ok){
    if(response.status===429||(response.status===403&&(response.headers.get('x-ratelimit-remaining')==='0'||response.headers.has('retry-after'))))throw fail('rate_limited');
    throw fail([401,403,404].includes(response.status)?'github_'+response.status:'github_unavailable');
  }
  return {data:await jsonBounded(response,MAX_BODY),link:response.headers.get('link')};
}
function asIssue(repository,row){
  if(!row||!Number.isSafeInteger(row.id)||row.id<1||!Number.isSafeInteger(row.number)||row.number<1||row.state!=='open'
    ||typeof row.title!=='string'||!Number.isFinite(Date.parse(row.updated_at)))throw fail('invalid_response');
  const isPr=!!row.pull_request,type=isPr?'github_pr':'github_issue';
  const url='https://github.com/'+repository+'/'+(isPr?'pull':'issues')+'/'+row.number;
  if(row.html_url!==url)throw fail('invalid_response');
  const labels=Array.isArray(row.labels)?row.labels.map(x=>typeof x==='string'?x:x?.name).filter(x=>typeof x==='string').slice(0,20):[];
  return githubRecord({repository,id:row.id,number:row.number,type,title:row.title,body:typeof row.body==='string'?row.body:'',
    state:row.state,updated_at:row.updated_at,url,labels,draft:isPr&&typeof row.draft==='boolean'?row.draft:null,
    bot:row.user?.type==='Bot'||/\[bot\]$/.test(row.user?.login??'')});
}
function nextPage(link,repository,current){
  const found=/<([^>]+)>;\s*rel="next"/.exec(link??'');if(!found)return false;
  let url;try{url=new URL(found[1]);}catch{throw fail('invalid_page');}
  // Accept slug and the numeric-repository pagination route only as a hint:
  // the next request is always rebuilt using the already-allowed slug.
  if(url.origin!=='https://api.github.com'||url.username||url.password
    ||!(url.pathname==='/repos/'+repository+'/issues'||/^\/repositories\/[0-9]+\/issues$/.test(url.pathname))
    ||url.searchParams.get('state')!=='open'||url.searchParams.get('page')!==String(current+1))throw fail('invalid_page');
  return true;
}
async function listRepository(env,repository,until,fetcher){
  const items=[],ids=new Set();let pages=0,more=false;
  try{
    for(let page=1;page<=MAX_PAGES;page++){
      const {data,link}=await githubGet(env,'https://api.github.com/repos/'+repository+'/issues?state=open&per_page='+PAGE_SIZE+'&sort=updated&direction=desc&page='+page,until,fetcher);
      if(!Array.isArray(data)||data.length>PAGE_SIZE)throw fail('invalid_response');
      // Validate all rows in a page before publishing the page.
      const rows=data.map(r=>asIssue(repository,r));
      const seen=new Set();for(const row of rows){if(ids.has(row.key)||seen.has(row.key))throw fail('invalid_page');seen.add(row.key);}
      for(const row of rows){ids.add(row.key);items.push(row);}
      pages++;more=nextPage(link,repository,page);if(!more)break;
    }
    return {items,coverage:{repository,status:more?'partial':'complete',count:items.length,pages,error_code:more?'page_limit':null}};
  }catch(error){return {items,coverage:{repository,status:items.length?'partial':'unavailable',count:items.length,pages,error_code:safeFailure(error)}};}
}
function checkpointBody(doc,body){
  if(!doc.sections?.length)return body;
  // Keep only owner-selected exact section headings; do not interpret commands.
  let keep=false;const lines=[];
  for(const line of body.split(/\r?\n/)){
    const heading=/^#{1,6}\s+(.+)$/.exec(line);
    if(heading)keep=doc.sections.includes(heading[1].trim());
    if(keep)lines.push(line);
  }
  return lines.join('\n');
}
async function readDocument(env,doc,until,fetcher){
  const {repository,ref,path,title}=doc;
  const encodedPath=path.split('/').map(encodeURIComponent).join('/');
  const url='https://api.github.com/repos/'+repository+'/contents/'+encodedPath+'?ref='+encodeURIComponent(ref);
  try{
    const {data}=await githubGet(env,url,until,fetcher);
    if(data?.type!=='file'||data.path!==path||data.encoding!=='base64'||typeof data.content!=='string'||data.content.length>55000
      ||!Number.isSafeInteger(data.size)||data.size<0||data.size>40000||!/^[a-f0-9]{40}$/.test(data.sha??''))throw fail('invalid_response');
    let bytes;try{bytes=Uint8Array.from(atob(data.content.replace(/\s/g,'')),c=>c.charCodeAt(0));}catch{throw fail('invalid_response');}
    if(bytes.length!==data.size)throw fail('invalid_response');
    const sourceUrl='https://github.com/'+repository+'/blob/'+ref+'/'+encodedPath;
    return {item:githubRecord({repository,id:repository+':'+path,number:null,type:'github_doc',title,body:checkpointBody(doc,new TextDecoder().decode(bytes)),
      state:'checkpoint',updated_at:null,revision:data.sha,url:sourceUrl}),coverage:{repository,path,status:'complete',revision:data.sha}};
  }catch(error){return {item:null,coverage:{repository,path,status:'unavailable',error_code:safeFailure(error)}};}
}
export async function readWorkboardGitHub(env,{fetcher=fetch}={}){
  let repos;try{repos=workboardRepositories(env);}catch(error){return {items:[],coverage:[],documents:[],status:'invalid_scope'};}
  const unavailable=code=>({items:[],coverage:repos.map(repository=>({repository,status:'unavailable',error_code:code,count:0})),documents:[],status:code});
  if(env.ENGINEERING_SYNC_ENABLED!=='true')return unavailable('engineering_disabled');
  if(!env.ENGINEERING_GITHUB_TOKEN)return unavailable('credentials_missing');
  if(!repos.length)return unavailable('no_repositories');
  const until=deadline(),items=[],coverage=[],documents=[];
  let rateLimited=false;
  // Fixed bounds, four concurrent reads, no retry. Neither the browser nor the
  // remote issue body can choose a repository, host, credential or next URL.
  for(let offset=0;offset<repos.length;offset+=4){
    if(rateLimited||Date.now()>=until||items.length>=MAX_RECORDS){for(const repository of repos.slice(offset))coverage.push({repository,status:'unavailable',error_code:rateLimited?'rate_limited':items.length>=MAX_RECORDS?'record_limit':'time_budget',count:0});break;}
    const results=await Promise.all(repos.slice(offset,offset+4).map(repo=>listRepository(env,repo,until,fetcher)));
    for(const r of results){
      const retained=r.items.slice(0,Math.max(0,MAX_RECORDS-items.length));items.push(...retained);
      coverage.push(retained.length<r.items.length?{...r.coverage,status:'partial',count:retained.length,error_code:'record_limit'}:r.coverage);
      if(r.coverage.error_code==='rate_limited')rateLimited=true;
    }
  }
  for(const doc of docScope.filter(d=>repos.includes(d.repository))){
    if(rateLimited||!coverage.some(c=>c.repository===doc.repository&&['complete','partial'].includes(c.status))||Date.now()>=until){
      documents.push({repository:doc.repository,path:doc.path,status:'unavailable',error_code:'checkpoint_not_read'});continue;
    }
    const d=await readDocument(env,doc,until,fetcher);documents.push(d.coverage);if(d.item)items.push(d.item);
  }
  return {items,coverage,documents,status:[...coverage,...documents].every(c=>c.status==='complete')?'complete':items.length?'partial':'unavailable'};
}

// Bound all source queries. Only normal-sensitivity Tasks and Knowledge, and
// normal-sensitivity evidence, are selected. No data is written or duplicated.
export async function readWorkboardRuntime(db,{at=new Date().toISOString(),getCapsule=null}={}){
  const taskLimit=100,knowledgeLimit=250,linkLimit=1500;
  const [taskResult,knowledgeResult,linksResult]=await db.batch([
    db.prepare(`SELECT t.task_id,t.title,t.description,t.status,t.project_key,t.due_at,t.deferred_until,t.version,t.updated_at,
       s.version AS situation_version,s.task_version,s.current_state,s.next_step
       FROM tasks t LEFT JOIN task_situation_revisions s
         ON s.task_id=t.task_id AND s.version=(SELECT MAX(s2.version) FROM task_situation_revisions s2 WHERE s2.task_id=t.task_id)
       WHERE t.sensitivity='normal' AND t.status IN ('open','in_progress','blocked','deferred')
       ORDER BY CASE t.status WHEN 'in_progress' THEN 0 WHEN 'blocked' THEN 1 WHEN 'open' THEN 2 ELSE 3 END,t.updated_at DESC,t.task_id LIMIT ?1`).bind(taskLimit+1),
    db.prepare(`WITH scoped AS (
       SELECT k.knowledge_id,k.kind,k.title,k.statement,k.status,k.version,k.updated_at,json_extract(k.scope_json,'$.project') AS project_key
       FROM knowledge k WHERE k.sensitivity='normal' AND k.status IN ('active','candidate','needs_review')
       AND k.kind IN ('decision','requirement','state','workflow','fact')
       AND json_type(k.scope_json,'$.project')='text' AND length(json_extract(k.scope_json,'$.project'))>0
       AND (k.valid_from IS NULL OR julianday(k.valid_from)<=julianday(?1))
       AND (k.valid_to IS NULL OR julianday(k.valid_to)>=julianday(?1))
       ORDER BY k.updated_at DESC,k.knowledge_id LIMIT ?2
     )
     SELECT k.*,e.evidence_basis,CASE WHEN e.sensitivity='normal' THEN json_extract(e.payload_json,'$.details.next_step') END AS next_step
     FROM scoped k LEFT JOIN events e ON e.event_id=(
       SELECT s.event_id FROM knowledge_sources s JOIN events e2 ON e2.event_id=s.event_id
       WHERE s.knowledge_id=k.knowledge_id AND s.relation='supports' AND e2.sensitivity='normal'
       ORDER BY e2.captured_at DESC,s.event_id LIMIT 1)
     ORDER BY k.updated_at DESC,k.knowledge_id`).bind(at,knowledgeLimit+1),
    db.prepare(`SELECT left_type,left_id,right_type,right_id,relation FROM work_item_links WHERE active=1 AND relation='same_case'
      ORDER BY link_id LIMIT ?1`).bind(linkLimit+1)
  ]);
  const rawTasks=taskResult.results??[],rawKnowledge=knowledgeResult.results??[],rawLinks=linksResult.results??[];
  const tasks=rawTasks.slice(0,taskLimit),kn=rawKnowledge.slice(0,knowledgeLimit),links=rawLinks.slice(0,linkLimit);
  const records=[],capsuleCoverage={checked:0,limit:3,omitted:0,failed:0};
  let skipCapsules=false;
  for(const row of tasks){
    const current=projectTaskCurrent(row,row.situation_version===null||row.situation_version===undefined?null:{version:row.situation_version,task_version:row.task_version,current_state:row.current_state,next_step:row.next_step});
    let capsule=null;
    if(getCapsule&&activeTasks.includes(row.status)&&row.status!=='deferred'){
      if(!skipCapsules&&capsuleCoverage.checked<capsuleCoverage.limit){
        capsuleCoverage.checked++;
        try{capsule=await getCapsule(db,{target_type:'task',target_id:row.task_id},null,{current});}
        catch(error){capsuleCoverage.failed++;if(error?.code==='d1_free_limit_exceeded')skipCapsules=true;}
      }else capsuleCoverage.omitted++;
    }
    records.push(taskRecord(row,current,capsule));
  }
  const partial=rawTasks.length>taskLimit||rawKnowledge.length>knowledgeLimit||rawLinks.length>linkLimit||capsuleCoverage.omitted>0||capsuleCoverage.failed>0;
  return {items:records,knowledge:kn.map(knowledgeRecord),links,coverage:{status:partial?'partial':'complete',sensitivity:'normal',tasks:tasks.length,knowledge:kn.length,
    links:links.length,task_limit:taskLimit,knowledge_limit:knowledgeLimit,capsules:capsuleCoverage}};
}

export async function getWorkboard(env,{at=new Date().toISOString(),fetcher=fetch,getCapsule=null}={}){
  const [d1,github]=await Promise.allSettled([readWorkboardRuntime(env.DB,{at,getCapsule}),readWorkboardGitHub(env,{fetcher})]);
  const runtime=d1.status==='fulfilled'?d1.value:{items:[],knowledge:[],links:[],coverage:{status:'unavailable',error_code:safeFailure(d1.reason),sensitivity:'normal'}};
  const external=github.status==='fulfilled'?github.value:{items:[],coverage:[],documents:[],status:'unavailable'};
  const targets=groupWorkboard([...runtime.items,...external.items],runtime.knowledge,runtime.links);
  return {checked_at:new Date().toISOString(),status:runtime.coverage.status==='complete'&&external.status==='complete'?'complete':runtime.coverage.status==='unavailable'&&external.status==='unavailable'?'unavailable':'partial',
    targets,coverage:{runtime:runtime.coverage,github:{status:external.status,repositories:external.coverage,documents:external.documents}},
    counts:{targets:targets.length,active_goals:targets.reduce((n,t)=>n+t.goals.length,0),observations:targets.reduce((n,t)=>n+t.observation.length,0),
      task_records:runtime.items.length,github_records:external.items.length}};
}
