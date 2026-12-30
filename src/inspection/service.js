import { DomainError } from '../domain/errors.js';
import { nowIso, requireStableId, requireText, sha256Hex, stableJson } from '../domain/utils.js';
import { cognitiveFindings } from '../context/maintenance.js';

import {reviewDay, expectedReview} from '../domain/time.js';
export const jstDay = reviewDay; // backwards-compatible internal alias
export const CONNECTION_ELIGIBLE_SQL = "k.status IN ('active','candidate','needs_review') AND k.sensitivity<>'restricted'";
// Three consecutive deferrals of this exact revision, with no source
// appended since the oldest of those reviews. The history itself stays untouched.
const CONNECTION_PARKED_SQL = `(
  SELECT count(*) FROM (
    SELECT r.outcome,r.created_at FROM knowledge_connection_review_history r
    WHERE r.knowledge_id=k.knowledge_id AND r.knowledge_version=k.version
    ORDER BY r.created_at DESC,r.request_id DESC LIMIT 3
  ) recent
  WHERE recent.outcome='deferred' AND NOT EXISTS (
    SELECT 1 FROM knowledge_sources ks WHERE ks.knowledge_id=k.knowledge_id AND ks.created_at>recent.created_at
  )
)=3`;
// This predicate is shared by selection and operational coverage; ?1 is the configured review day.
export const CONNECTION_DUE_SQL = `NOT EXISTS (SELECT 1 FROM knowledge_connection_review_history r WHERE r.knowledge_id=k.knowledge_id AND r.review_day=?1)
  AND NOT EXISTS (SELECT 1 FROM knowledge_connection_review_history r WHERE r.knowledge_id=k.knowledge_id AND r.knowledge_version=k.version
    AND date(r.review_day,CASE WHEN r.outcome='deferred' THEN '+7 days' ELSE '+30 days' END)>?1
    AND NOT EXISTS (SELECT 1 FROM knowledge_sources ks WHERE ks.knowledge_id=k.knowledge_id AND ks.created_at>r.created_at))
  AND NOT (${CONNECTION_PARKED_SQL})`;
// Equivalent to the selection predicate above, computed in one read-only
// aggregation rather than repeatedly re-scanning the history UNION ALL view.
// Keep selection/commit predicates unchanged; equivalence has a regression test.
export const coverageSql = `WITH eligible AS MATERIALIZED (
 SELECT k.knowledge_id,k.title,k.version,k.sensitivity,k.created_at,k.updated_at,
   (SELECT max(ks.created_at) FROM knowledge_sources ks WHERE ks.knowledge_id=k.knowledge_id) AS latest_source
 FROM knowledge k WHERE ${CONNECTION_ELIGIBLE_SQL}
), ranked AS MATERIALIZED (
 SELECT h.knowledge_id,h.knowledge_version,h.review_day,h.outcome,h.reason,h.created_at,h.request_id,
    e.version,e.latest_source,
    row_number() OVER (PARTITION BY h.knowledge_id ORDER BY h.created_at DESC,h.request_id DESC) AS pos,
    sum(CASE WHEN h.knowledge_version=e.version THEN 1 ELSE 0 END) OVER (PARTITION BY h.knowledge_id ORDER BY h.created_at DESC,h.request_id DESC ROWS UNBOUNDED PRECEDING) AS ver_pos
 FROM knowledge_connection_review_history h JOIN eligible e ON h.knowledge_id=e.knowledge_id
), rolled AS MATERIALIZED (
 SELECT knowledge_id,
    max(CASE WHEN pos=1 THEN review_day END) AS latest_day,
    max(CASE WHEN pos=1 THEN outcome END) AS latest_outcome,
    max(CASE WHEN pos=1 THEN substr(reason,1,200) END) AS latest_reason,
    max(CASE WHEN pos=1 THEN created_at END) AS latest_reviewed_at,
    max(CASE WHEN pos=1 AND knowledge_version=version AND (latest_source IS NULL OR latest_source<=created_at) THEN 1 ELSE 0 END) AS reviewed,
    max(CASE WHEN review_day=?1 THEN 1 ELSE 0 END) AS reviewed_day,
    max(CASE WHEN knowledge_version=version AND date(review_day,CASE WHEN outcome='deferred' THEN '+7 days' ELSE '+30 days' END)>?1 AND (latest_source IS NULL OR latest_source<=created_at) THEN 1 ELSE 0 END) AS recent_valid,
    sum(CASE WHEN knowledge_version=version AND outcome='deferred' AND ver_pos<=3 AND (latest_source IS NULL OR latest_source<=created_at) THEN 1 ELSE 0 END) AS parked_count,
    sum(CASE WHEN knowledge_version=version AND outcome='deferred' THEN 1 ELSE 0 END) AS deferred_count
 FROM ranked GROUP BY knowledge_id
), coverage AS (
 SELECT e.knowledge_id,e.title,e.version,e.sensitivity,e.created_at,e.updated_at,
    a.latest_day AS review_day,a.latest_outcome AS outcome,a.latest_reason AS reason,a.latest_reviewed_at AS reviewed_at,
    coalesce(a.reviewed,0) AS current_reviewed,
    CASE WHEN coalesce(a.reviewed_day,0)=0 AND coalesce(a.recent_valid,0)=0 AND coalesce(a.parked_count,0)<>3 THEN 1 ELSE 0 END AS due,
    CASE WHEN coalesce(a.parked_count,0)=3 THEN 1 ELSE 0 END AS parked_deferred,
    coalesce(a.deferred_count,0) AS deferred_count
 FROM eligible e LEFT JOIN rolled a ON a.knowledge_id=e.knowledge_id
)`;
const validCode = code => typeof code==='string' && /^[A-Za-z0-9_:-]{1,100}$/.test(code) ? code : 'inspection_tool_failed';

export function successEventStatement(db,{eventId,actor,reviewDay,count,at=nowIso()}) {
  return db.prepare(`INSERT INTO inspection_events VALUES(?1,?2,?3,?4,'success','server_commit',?5,NULL,?6)`)
    .bind(eventId,actor,stableJson({reviewDay,count}),reviewDay,count,at);
}

export async function recordInspectionEvent(db,input,actor,at=nowIso(),noDueCheck) {
  const eventId=requireStableId(input.request_id,'request_id');
  if(!['started','failed','no_due'].includes(input.status))throw new DomainError('validation_error','Invalid inspection event',400);
  if(input.status==='failed' && (!input.failure_code || validCode(input.failure_code)!==input.failure_code))
    throw new DomainError('validation_error','A bounded failure code is required',400);
  if(input.status!=='failed' && input.failure_code)throw new DomainError('validation_error','Unexpected failure code',400);
  const fingerprint=await sha256Hex(stableJson({actor,input}));
  const prior=await db.prepare('SELECT actor,fingerprint FROM inspection_events WHERE event_id=?1').bind(eventId).first();
  if(prior){
    if(prior.actor!==actor || prior.fingerprint!==fingerprint)throw new DomainError('idempotency_conflict','Inspection event identity changed',409);
    return {ok:true,duplicate:true};
  }
  if(input.status==='no_due') {
    if(!noDueCheck || !(await noDueCheck()))throw new DomainError('inspection_work_remaining','Connection review still has focal work',409);
  }
  try {
    await db.prepare('INSERT INTO inspection_events VALUES(?1,?2,?3,?4,?5,?6,0,?7,?8)')
      .bind(eventId,actor,fingerprint,jstDay(at),input.status==='no_due'?'noop':input.status,
        input.status==='no_due'?'server_no_due':'client_report',input.failure_code??null,at).run();
  } catch(error) { throw new DomainError('inspection_event_conflict','Inspection event raced; read before explicit recovery',409); }
  return {ok:true,duplicate:false};
}

// Retains only a code, principal and time, never tool payloads, transcripts or error text.
export async function recordInspectionFailure(db,code,actor,at=nowIso()) {
  await recordInspectionEvent(db,{request_id:`inspection-failure:${crypto.randomUUID()}`,status:'failed',failure_code:validCode(code)},actor,at);
}

async function readInspection(db, at, details = []) {
  const day=jstDay(at);
  const result=await db.batch([
    db.prepare(`${coverageSql} SELECT count(*) AS total,coalesce(sum(current_reviewed),0) AS reviewed,
      coalesce(sum(due),0) AS due,coalesce(sum(parked_deferred),0) AS parked_deferred,coalesce(sum(CASE WHEN outcome='deferred' THEN 1 ELSE 0 END),0) AS deferred,
      coalesce(sum(CASE WHEN due=1 AND current_reviewed=0 AND julianday(?2)-julianday(updated_at)>30 THEN 1 ELSE 0 END),0) AS long_unreviewed,
      coalesce(sum(CASE WHEN outcome='deferred' AND deferred_count>=3 THEN 1 ELSE 0 END),0) AS repeated_deferred,
      min(CASE WHEN current_reviewed=1 THEN reviewed_at END) AS oldest_current_review
      FROM coverage`).bind(day,at),
    db.prepare(`WITH latest AS (
      SELECT created_at,review_day FROM inspection_events
      WHERE status IN ('success','noop') AND created_at<=?1
      ORDER BY created_at DESC LIMIT 1
    )
    SELECT 'success' AS kind,created_at,review_day,NULL AS event_id,NULL AS failure_code FROM latest
    UNION ALL
    SELECT 'failed',created_at,NULL,event_id,failure_code FROM (
      SELECT created_at,event_id,failure_code FROM inspection_events
      WHERE status='failed' AND created_at>coalesce((SELECT created_at FROM latest),'')
      ORDER BY created_at DESC,event_id DESC LIMIT 1)
    UNION ALL
    SELECT 'started',created_at,NULL,NULL,NULL FROM (
      SELECT created_at FROM inspection_events
      WHERE status='started' AND created_at>coalesce((SELECT created_at FROM latest),'')
      ORDER BY created_at DESC,event_id DESC LIMIT 1)`).bind(at),
    db.prepare('SELECT * FROM inspection_monitor WHERE singleton=1'),
    db.prepare('SELECT count(*) AS n FROM knowledge_connection_reviews WHERE review_day=?1').bind(day),
    db.prepare('SELECT count(*) n FROM knowledge_maintenance_reviews WHERE review_day=?1').bind(day),
    ...details
  ]);
  const [[counts],latest,[monitor],[reviewedToday],[maintenanceToday],...detailRows]=
    result.map(row=>row.results??[]);
  const latestSuccess=latest.find(row=>row.kind==='success');
  const lastSuccess=latestSuccess?.created_at??null;
  const findings=[];
  const add=(code,title,detail={})=>findings.push({issue_id:`inspection:${code}`,code,title,detail});
  // The configured schedule sets a two-hour grace deadline. Without a
  // configured schedule, missed runs cannot be determined.
  const expected=expectedReview(at);
  if(expected && monitor.enabled_at<expected.at && (!latestSuccess || latestSuccess.review_day<expected.day))
    add('daily_missing','日次のつながり点検が未完了',{expected_at:expected.at,last_success_at:lastSuccess});
  const latestFailure=latest.find(row=>row.kind==='failed');
  if(latestFailure)
    add('connection_failed','つながり点検が失敗',{event_id:latestFailure.event_id,failure_code:latestFailure.failure_code});
  const started=latest.find(row=>row.kind==='started');
  if(started && Date.parse(at)-Date.parse(started.created_at)>2*3600000)
    add('connection_stalled','開始後2時間以上、完了記録なし',{started_at:started.created_at});
  if(counts.long_unreviewed)add('long_unreviewed','30日以上、現行版が未点検',{count:counts.long_unreviewed});
  if(counts.repeated_deferred)add('repeated_deferred','同じ版で3回以上の判断保留',{count:counts.repeated_deferred});
  findings.push(...await cognitiveFindings(db,at));
  const summary={checked_at:at,review_day:day,counts:{...counts,unreviewed:counts.total-counts.reviewed,reviewed_today:reviewedToday?.n??0,maintenance_reviewed_today:maintenanceToday?.n??0},
    coverage_complete:counts.total>0 && counts.reviewed===counts.total,
    last_success_at:lastSuccess,monitor:{...monitor,fresh:Date.parse(at)-Date.parse(monitor.last_checked_at??monitor.enabled_at)<=2*3600000},findings,
    scope:'Eligible non-restricted active/candidate/needs_review Knowledge, current revision and sources. Reviewed means examined, not semantically correct or all pairs compared. Client failures are reported; server commits/no-due are observed. Coverage is current, not a historical round certificate.'};
  return {summary,detailRows};
}

export async function getInspectionSummary(db,{at=nowIso()}={}) {
  return (await readInspection(db,at)).summary;
}

export async function getInspectionStatus(db,{at=nowIso(),limit=20,offset=0,history_offset=0}={}) {
  limit=Math.max(1,Math.min(50,Number(limit)||20));offset=Math.max(0,Math.min(100000,Number(offset)||0));
  history_offset=Math.max(0,Math.min(100000,Number(history_offset)||0));
  const {summary,detailRows:[todo,events,issues,actions]}=await readInspection(db,at,[
    db.prepare(`${coverageSql} SELECT * FROM coverage WHERE current_reviewed=0 OR due=1 OR outcome='deferred'
      ORDER BY current_reviewed ASC,coalesce(review_day,'') ASC,created_at ASC,knowledge_id ASC LIMIT ?2 OFFSET ?3`).bind(jstDay(at),limit+1,offset),
    db.prepare('SELECT * FROM inspection_events ORDER BY created_at DESC,event_id DESC LIMIT 31 OFFSET ?1').bind(history_offset),
    db.prepare("SELECT * FROM inspection_issues ORDER BY (state='resolved') ASC,last_detected_at DESC LIMIT 50"),
    db.prepare('SELECT request_id,issue_id,actor,action,note,created_at FROM inspection_actions ORDER BY created_at DESC,request_id DESC LIMIT 31 OFFSET ?1').bind(history_offset)
  ]);
  return {...summary,issues:issues.map(r=>({...r,detail:JSON.parse(r.detail_json)})),
    actions:actions.slice(0,30),events:events.slice(0,30).map(e=>({...e,...(e.status==='noop'?{empty_reason:e.provenance==='server_no_due'?'no_due':'daily_limit_reached'}:{})})),
    knowledge:todo.slice(0,limit),page:{limit,offset,has_more:todo.length>limit},
    history_page:{offset:history_offset,limit:30,has_more:events.length>30||actions.length>30}};
}

export async function runInspectionMonitor(db,at=nowIso()) {
  const {summary,detailRows:[issues]}=await readInspection(db,at,[
    db.prepare("SELECT issue_id,state,version FROM inspection_issues ORDER BY (state='resolved') ASC,last_detected_at DESC LIMIT 50")
  ]);
  const existing=new Map(issues.map(issue=>[issue.issue_id,issue]));
  const statements=[];
  for(const finding of summary.findings){
    const prior=existing.get(finding.issue_id),reopen=prior?.state==='resolved';
    if(!prior || reopen){
      const version=(prior?.version??0)+1;
      statements.push(db.prepare(`INSERT INTO inspection_issues VALUES(?1,?2,'open',?3,?4,?4,NULL,?5)
        ON CONFLICT(issue_id) DO UPDATE SET state='open',detail_json=excluded.detail_json,
        last_detected_at=excluded.last_detected_at,resolved_at=NULL,version=excluded.version`)
        .bind(finding.issue_id,finding.code,stableJson(finding.detail),at,version));
      statements.push(db.prepare("INSERT OR IGNORE INTO inspection_actions VALUES(?1,?2,'server:watchdog',?3,?4,?5,?6)")
        .bind(`${finding.issue_id}:${version}`,finding.issue_id,stableJson(finding.detail),reopen?'reopened':'detected',finding.title,at));
    } else statements.push(db.prepare('UPDATE inspection_issues SET detail_json=?1,last_detected_at=?2 WHERE issue_id=?3 AND state<>\'resolved\'')
      .bind(stableJson(finding.detail),at,finding.issue_id));
    existing.delete(finding.issue_id);
  }
  for(const prior of existing.values())if(prior.state!=='resolved'){
    statements.push(db.prepare("UPDATE inspection_issues SET state='resolved',resolved_at=?1,version=version+1 WHERE issue_id=?2 AND state<>'resolved'")
      .bind(at,prior.issue_id));
    statements.push(db.prepare("INSERT OR IGNORE INTO inspection_actions VALUES(?1,?2,'server:watchdog','resolved','resolved',?3,?4)")
      .bind(`${prior.issue_id}:resolved:${prior.version+1}`,prior.issue_id,'監視条件が解消したことを確認',at));
  }
  statements.push(db.prepare('UPDATE inspection_monitor SET last_checked_at=?1 WHERE singleton=1').bind(at));
  await db.batch(statements);
  return {findings:summary.findings.length,checked_at:at};
}

export async function recordInspectionAction(db,input,actor,at=nowIso()) {
  if(!actor.startsWith('access:'))throw new DomainError('owner_required','Only the owner can acknowledge inspection issues',403);
  const requestId=requireStableId(input.request_id,'request_id'),issueId=requireStableId(input.issue_id,'issue_id');
  if(!['acknowledge','note'].includes(input.action) || !Number.isInteger(input.expected_version) || input.expected_version<1)
    throw new DomainError('validation_error','Invalid inspection action',400);
  const note=requireText(input.note??'確認しました','note',{max:800});
  const fingerprint=await sha256Hex(stableJson({actor,input}));
  const prior=await db.prepare('SELECT actor,fingerprint FROM inspection_actions WHERE request_id=?1').bind(requestId).first();
  if(prior){if(prior.actor!==actor || prior.fingerprint!==fingerprint)throw new DomainError('idempotency_conflict','Action identity changed',409);return {ok:true,duplicate:true};}
  const issue=await db.prepare('SELECT * FROM inspection_issues WHERE issue_id=?1').bind(issueId).first();
  if(!issue || issue.version!==input.expected_version || issue.state==='resolved')
    throw new DomainError('inspection_issue_conflict','Reload the current unresolved issue',409);
  // A CHECK constraint makes concurrent action+ledger writes atomic.
  const guard=db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?1,
    CASE WHEN EXISTS(SELECT 1 FROM inspection_issues WHERE issue_id=?2 AND version=?3 AND state<>'resolved') THEN 1 ELSE 0 END`)
    .bind(`inspection-guard:${crypto.randomUUID()}`,issueId,input.expected_version);
  try{await db.batch([guard,
    db.prepare('INSERT INTO inspection_actions VALUES(?1,?2,?3,?4,?5,?6,?7)').bind(requestId,issueId,actor,fingerprint,input.action,note,at),
    db.prepare('UPDATE inspection_issues SET state=?1,version=version+1 WHERE issue_id=?2')
      .bind(input.action==='acknowledge'?'acknowledged':issue.state,issueId)]);
  }catch(error){throw new DomainError('inspection_issue_conflict','Action raced; read before explicit recovery',409);}
  return {ok:true,duplicate:false};
}
