import { nowIso } from '../domain/utils.js';
import { DomainError } from '../domain/errors.js';

// Explicit initial scope. Tokens never choose the repositories that can be read.
import {instance} from '../instance-settings.js';
const engineeringRepositoryIds=instance.engineeringRepositoryIds;
export const ENGINEERING_REPOSITORIES = Object.keys(engineeringRepositoryIds);
export const engineeringEnabled = env => env.ENGINEERING_SYNC_ENABLED === 'true';
export const workItemsEnabled = env => env.WORK_ITEMS_ENABLED === 'true';

function failure(code, retryAfter=null) { return Object.assign(new Error(code), {code, retryAfter}); }
async function fetchIssueResponse(env,url,timeout,fetcher) {
  let response;
  try { response=await fetcher(url,{redirect:'manual',signal:AbortSignal.timeout(timeout),
    headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2026-03-10','User-Agent':'personal-context-issue-reader',Authorization:`Bearer ${env.ENGINEERING_GITHUB_TOKEN}`}}); }
  catch {throw failure('timeout_or_network');}
  // Workerd supports manual/follow. Never follow a redirect with this credential.
  if(response.status>=300&&response.status<400)throw failure('github_redirect_rejected');
  if(!response.ok) {
    if(response.status===429 || (response.status===403 && (response.headers.get('x-ratelimit-remaining')==='0'||response.headers.has('retry-after')))) {
      const retry=Number(response.headers.get('retry-after')),reset=Number(response.headers.get('x-ratelimit-reset'))*1000,at=Date.now();
      throw failure('rate_limited',new Date(Math.max(at+60000,Number.isFinite(reset)?reset:0,at+(retry||3600)*1000)).toISOString());
    }
    throw failure([401,403,404].includes(response.status)?`github_${response.status}`:'github_unavailable');
  }
  return response;
}

export async function readEngineeringIssue(env,{number,expected_issue_id=null}, {fetcher=fetch}={}) {
  if(!engineeringEnabled(env))throw new DomainError('engineering_disabled','GitHub取得は無効です。',404);
  if(!env.ENGINEERING_GITHUB_TOKEN)throw new DomainError('credentials_missing','GitHubの最新状態を確認できません。',503);
  if(!/^[1-9][0-9]*$/.test(String(number))||!Number.isSafeInteger(Number(number)))throw new DomainError('validation_error','Invalid Issue number',400);
  if(expected_issue_id!==null&&!/^[1-9][0-9]*$/.test(String(expected_issue_id)))throw new DomainError('validation_error','Invalid Issue identity',400);
  const repository=ENGINEERING_REPOSITORIES[0];
  if(!repository)throw new DomainError('engineering_scope_missing','No engineering repository is configured',503);
  const url=`https://api.github.com/repos/${repository}/issues/${number}`;
  let issue;
  try {issue=await (await fetchIssueResponse(env,url,15000,fetcher)).json();}
  catch(error){throw new DomainError(error.code??'invalid_response','GitHubの最新状態を確認できません。元Issueで確認してください。',503);}
  if(!issue||typeof issue!=='object'||Array.isArray(issue)||issue.pull_request||!Number.isSafeInteger(issue.id)||issue.id<1||issue.number!==Number(number)||!['open','closed'].includes(issue.state)||
    typeof issue.title!=='string'||issue.html_url!==`https://github.com/${repository}/issues/${number}`||!Number.isFinite(Date.parse(issue.updated_at)))throw new DomainError('invalid_issue','Invalid GitHub Issue response',502);
  if(expected_issue_id!==null&&String(issue.id)!==String(expected_issue_id))throw new DomainError('source_identity_conflict','Issueの実IDが一致しません。',409);
  return {issue:{source_type:'github_issue',source_id:String(issue.id),repository,number:issue.number,title:issue.title.slice(0,500),status:issue.state,url:issue.html_url,updated_at:issue.updated_at},
    freshness:{source:'live_github',checked_at:nowIso(),latest_verified:true}};
}
function nextPage(header, repository) {
  const match=/<([^>]+)>;\s*rel="next"/.exec(header??'');
  if(!match)return null;
  const u=new URL(match[1]);
  // GitHub can emit the repository-ID route for a cursor on the slug route.
  const sameRepository=u.pathname===`/repos/${repository}/issues` ||
    u.pathname===`/repositories/${engineeringRepositoryIds[repository]}/issues`;
  if(u.origin!=='https://api.github.com' || u.username || u.password || !sameRepository || u.searchParams.get('state')!=='all')
    throw failure('invalid_pagination');
  return u.href;
}

export async function syncEngineeringIssues(env,{at=nowIso(),trigger='cron',fetcher=fetch}={}) {
  if(!engineeringEnabled(env))return {status:'disabled'};
  const results=[];
  for(const repository of ENGINEERING_REPOSITORIES) {
    const db=env.DB;
    await db.prepare('INSERT OR IGNORE INTO engineering_issue_sync(repository) VALUES(?1)').bind(repository).run();
    if(!env.ENGINEERING_GITHUB_TOKEN) {
      await db.prepare("UPDATE engineering_issue_sync SET status='not_configured',error_code='credentials_missing' WHERE repository=?1").bind(repository).run();
      results.push({repository,status:'not_configured'});continue;
    }
    const lease=crypto.randomUUID(), until=new Date(Date.parse(at)+120000).toISOString();
    const claimed=await db.prepare(`UPDATE engineering_issue_sync SET lease_id=?1,lease_until=?2,last_attempt_at=?3,last_trigger=?4
      WHERE repository=?5 AND (lease_until IS NULL OR lease_until<?3) AND (retry_after IS NULL OR retry_after<=?3) RETURNING *`)
      .bind(lease,until,at,trigger,repository).first();
    if(!claimed){results.push({repository,status:'leased_or_backoff'});continue;}
    let pages=0;
    try {
      const rows=new Map();
      let url=`https://api.github.com/repos/${repository}/issues?state=all&per_page=100&sort=created&direction=asc`;
      const deadline=Date.now()+45000;
      while(url) {
        if(pages>=5)throw failure('partial_page_limit');
        if(Date.now()>=deadline)throw failure('timeout');
        const response=await fetchIssueResponse(env,url,Math.min(15000,deadline-Date.now()),fetcher);
        const data=await response.json();
        if(!Array.isArray(data)||data.length>100)throw failure('invalid_response');
        pages++;
        for(const issue of data) {
          if(issue.pull_request)continue;
          if(!issue||!Number.isSafeInteger(issue.id)||issue.id<1||!Number.isSafeInteger(issue.number)||issue.number<1||!['open','closed'].includes(issue.state)||typeof issue.title!=='string'||!Number.isFinite(Date.parse(issue.updated_at)))throw failure('invalid_issue');
          const expected=`https://github.com/${repository}/issues/${issue.number}`;
          if(issue.html_url!==expected)throw failure('invalid_issue_url');
          rows.set(String(issue.id),{id:String(issue.id),number:issue.number,title:issue.title.slice(0,500),state:issue.state,url:expected,
            labels:JSON.stringify((issue.labels??[]).map(l=>typeof l==='string'?l:l.name).filter(v=>typeof v==='string').map(v=>v.slice(0,100))),milestone:issue.milestone?.title?.slice(0,300)??null,updated:issue.updated_at});
        }
        url=nextPage(response.headers.get('link'),repository);
      }
      if(claimed.generation){
        const {results:cached}=await db.prepare(`SELECT issue_id,number,title,state,url,labels_json,milestone,updated_at
          FROM engineering_issue_cache WHERE repository=?1 AND generation=?2 AND availability='available'`)
          .bind(repository,claimed.generation).all();
        const unchanged=cached.length===rows.size && cached.every(prior=>{
          const next=rows.get(prior.issue_id);
          return next && next.number===prior.number && next.title===prior.title && next.state===prior.state &&
            next.url===prior.url && next.labels===prior.labels_json && next.milestone===prior.milestone && next.updated===prior.updated_at;
        });
        if(unchanged){
          // Freshness belongs to the last complete scan, not the cached row's insertion time.
          const updated=await db.prepare(`UPDATE engineering_issue_sync
            SET last_success_at=?1,status='complete',error_code=NULL,retry_after=NULL,lease_id=NULL,lease_until=NULL,pages=?2
            WHERE repository=?3 AND generation=?4 AND lease_id=?5 AND lease_until>=?6`)
            .bind(at,pages,repository,claimed.generation,lease,nowIso()).run();
          if(updated.meta.changes!==1)throw failure('lease_expired');
          results.push({repository,status:'complete',count:rows.size,pages,generation:claimed.generation});
          continue;
        }
      }
      const generation=crypto.randomUUID();
      const statements=[db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?1,
        CASE WHEN EXISTS(SELECT 1 FROM engineering_issue_sync WHERE repository=?2 AND lease_id=?3 AND lease_until>=?4) THEN 1 ELSE 0 END`)
        .bind(`engineering:${generation}`,repository,lease,nowIso())];
      // One JSON-backed insert also keeps a 500-Issue scan within D1 invocation
      // query/binding budgets, instead of one statement per Issue.
      statements.push(db.prepare(`INSERT INTO engineering_issue_cache
        (repository,generation,issue_id,number,title,state,url,labels_json,milestone,updated_at,fetched_at)
        SELECT ?1,?2,json_extract(value,'$.id'),json_extract(value,'$.number'),json_extract(value,'$.title'),
          json_extract(value,'$.state'),json_extract(value,'$.url'),json_extract(value,'$.labels'),
          json_extract(value,'$.milestone'),json_extract(value,'$.updated'),?3 FROM json_each(?4)`)
        .bind(repository,generation,at,JSON.stringify([...rows.values()])));
      // Missing identities stay visible as unavailable, never silently close/disappear.
      statements.push(db.prepare(`INSERT INTO engineering_issue_cache SELECT repository,?1,issue_id,number,title,state,url,labels_json,milestone,updated_at,fetched_at,'unavailable'
        FROM engineering_issue_cache WHERE repository=?2 AND generation=?3 AND issue_id NOT IN
        (SELECT issue_id FROM engineering_issue_cache WHERE repository=?2 AND generation=?1)`)
        .bind(generation,repository,claimed.generation));
      statements.push(db.prepare(`UPDATE engineering_issue_sync SET generation=?1,last_success_at=?2,status='complete',error_code=NULL,retry_after=NULL,lease_id=NULL,lease_until=NULL,pages=?3 WHERE repository=?4 AND lease_id=?5`)
        .bind(generation,at,pages,repository,lease));
      statements.push(db.prepare('DELETE FROM engineering_issue_cache WHERE repository=?1 AND generation<>?2').bind(repository,generation));
      await db.batch(statements);
      results.push({repository,status:'complete',count:rows.size,pages,generation});
    } catch(error) {
      if (error.code === 'd1_free_limit_exceeded') throw error;
      const code=error.code??'sync_storage_or_validation_failed';
      await db.prepare(`UPDATE engineering_issue_sync SET status=?1,error_code=?2,retry_after=?3,lease_id=NULL,lease_until=NULL,pages=?4 WHERE repository=?5 AND lease_id=?6`)
        .bind(code==='partial_page_limit'?'partial':'failed',code,error.retryAfter??null,pages,repository,lease).run();
      results.push({repository,status:'failed',error_code:code});
    }
  }
  return {sources:results};
}

export async function engineeringCoverage(db,at=nowIso()) {
  const rows=(await db.prepare('SELECT repository,generation,last_attempt_at,last_success_at,last_trigger,status,error_code,retry_after,pages FROM engineering_issue_sync').all()).results??[];
  return ENGINEERING_REPOSITORIES.map(repository=>{
    const row=rows.find(r=>r.repository===repository)??{repository,status:'never_fetched',last_success_at:null};
    const stale=!row.last_success_at||Date.parse(at)-Date.parse(row.last_success_at)>7200000;
    return {...row,coverage:row.generation?'last_complete_generation':'unavailable',stale,latest_verified:row.status==='complete'&&!stale,snapshot:'paginated_scan_not_transaction_snapshot'};
  });
}
