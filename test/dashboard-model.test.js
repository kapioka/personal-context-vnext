import test from "node:test";
import assert from "node:assert/strict";
import { resolveView, runDuration, runOrigin,parseDashboardRoute,dashboardRoute,acquisitionState,cronControlRows } from "../public/dashboard-model.js";

test("navigation resolves every destination, singular links and safe fallback", () => {
  for (const page of ["overview", "events", "knowledge", "connections", "tasks", "insights", "inspection", "runs"]) assert.equal(resolveView(`#${page}`), page);
  for (const [hash, expected] of [["#task", "tasks"], ["#run", "runs"], ["#history", "runs"], ["#graph", "connections"], ["#event", "events"], ["", "overview"], ["#unknown", "overview"], ["#toString", "overview"]]) assert.equal(resolveView(hash), expected);
});

test('Cron display exposes paused jobs/recovery, keeps missing state unknown and does not confuse a past success with current execution',()=>{
 assert.equal(cronControlRows(null)[0].state,'未取得');
 const rows=cronControlRows({emergency_read_only:false,cron_disabled:false,jobs_available:true,jobs:[
  {job:'engineering_sync',state:'paused',failures:3,last_success_at:'2026-10-13T00:15:00Z'},
  {job:'inspection_monitor',state:'ready',failures:0,last_success_at:'2026-10-14T00:15:00Z'}]});
 assert.equal(rows[2].label,'GitHub Issueの取得');assert.equal(rows[2].state,'連続失敗で休止中');assert.ok(rows[2].help.includes('再開'));
 assert.equal(rows[3].state,'次回の実行待ち');
 assert.equal(cronControlRows({emergency_read_only:true,cron_disabled:true,jobs_available:false})[0].state,'緊急停止中（読み取りのみ）');
 assert.equal(cronControlRows({emergency_read_only:false,cron_disabled:false,jobs_available:false}).at(-1).state,'未取得');
});

test('typed detail links survive reload without conflating matching IDs or accepting malformed routes',()=>{
  for(const type of ['task','event','knowledge','insight','github_issue'])assert.deepEqual(parseDashboardRoute(dashboardRoute(type,'shared:id',type==='github_issue'?52:null)).selection,{type,id:'shared:id',number:type==='github_issue'?'52':null});
  assert.equal(parseDashboardRoute('#tasks?mode=history').mode,'history');
  assert.equal(parseDashboardRoute('#tasks?mode=application').mode,'application');
  assert.equal(parseDashboardRoute('#tasks?mode=owner').mode,'owner');
  assert.equal(parseDashboardRoute('#tasks?mode=unresolved').mode,'owner');
  for(const hash of ['#events?type=task&id=a','#tasks?type=unknown&id=a','#tasks?type=task&id=../../secret','#tasks?type=task&id=',' #tasks?type=task&id=a'])assert.equal(parseDashboardRoute(hash).selection,null);
  assert.throws(()=>dashboardRoute('task','/bad'));
});

test('acquisition badge distinguishes absent, stale, failed, incomplete and keeps cache freshness independent from readiness warnings',()=>{
  const overview=repositories=>({work_items:{coverage:[{source_type:'github_issue',repositories}]}});
  const good={status:'complete',stale:false,last_success_at:'2026-10-10T00:15:00Z'};
  assert.equal(acquisitionState({}, {ready:true}).label,'未取得');
  assert.equal(acquisitionState(overview([good]),{ready:true}).current,true);
  for(const repo of [{...good,stale:true},{...good,status:'failed'},{...good,status:'partial'}])assert.equal(acquisitionState(overview([repo]),{ready:true}).current,false);
  assert.equal(acquisitionState(overview([good]),{ready:false}).label,'取得済み');
  assert.equal(acquisitionState(overview([good,{...good,last_success_at:'2026-10-09T23:15:00Z'}]),{ready:true}).at,'2026-10-09T23:15:00Z');
});

test("run presentation never claims unattended execution from missing or client-supplied schedule metadata", () => {
  assert.equal(runOrigin({}), "実行元未記録");
  assert.equal(runOrigin({ scheduled_for: "2026-10-03T09:00:00+09:00" }), "予定日時あり");
  assert.equal(runDuration({ started_at: "2026-10-03T00:00:00Z", completed_at: "2026-10-03T00:01:05Z" }), "1分5秒");
  assert.equal(runDuration({ started_at: "invalid", completed_at: "invalid" }), "—");
  assert.equal(runDuration({ started_at: "2026-10-03T00:01:00Z", completed_at: "2026-10-03T00:00:00Z" }), "—");
  assert.equal(runDuration({ status: "running" }), "—");
});
