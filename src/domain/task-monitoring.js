// Read-only projection of explicit owner reporting intent. No schedule or new
// runtime state; monitoring never broadens the Daily Event mutation scope.
export async function getTaskMonitoringTargets(db) {
  const cte=`WITH monitored AS (
    SELECT t.task_id,t.title,t.status,t.version,t.sensitivity,r.created_at AS requested_at,
      intent.current_state AS owner_report,intent.next_step AS monitoring_target,
      json_extract(r.result_json,'$.operation') AS operation,
      intent.task_version<>t.version AS report_stale
    FROM tasks t JOIN task_situation_revisions intent ON intent.task_id=t.task_id
    JOIN work_item_requests r ON r.request_id=intent.request_id
    WHERE t.status IN ('open','in_progress','blocked','deferred') AND t.sensitivity IN ('normal','sensitive')
      AND r.actor LIKE 'access:%'
      AND intent.version=(SELECT max(s.version) FROM task_situation_revisions s
        JOIN work_item_requests sr ON sr.request_id=s.request_id WHERE s.task_id=t.task_id
        AND json_extract(sr.result_json,'$.operation') IN ('task_report','monitoring_follow_up'))
      AND (json_extract(r.result_json,'$.operation')='monitoring_follow_up'
        OR json_extract(r.result_json,'$.outcome')='continue')
  )`;
  const [count,rows]=await db.batch([
    db.prepare(cte+' SELECT count(*) AS total FROM monitored'),
    db.prepare(cte+' SELECT task_id,substr(title,1,160) AS title,status,version,sensitivity,requested_at,substr(owner_report,1,240) AS owner_report,length(owner_report)>240 AS report_truncated,monitoring_target,operation,report_stale FROM monitored ORDER BY requested_at,task_id LIMIT 10')
  ]);
  const total=Number(count.results?.[0]?.total??0);
  return {enabled:true,total,has_more:total>10,items:(rows.results??[]).map(({operation,...row})=>({...row,
    monitoring_target:operation==='monitoring_follow_up'?row.monitoring_target:row.title,
    report_stale:!!row.report_stale,report_truncated:!!row.report_truncated,evidence_basis:'user_explicit'}))};
}
