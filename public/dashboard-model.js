export const pageNames = {
  overview: "本日", events: "イベント", knowledge: "知識", connections: "知識のつながり",
  tasks: "対応事項", insights: "気づき・候補", inspection: "点検状況", runs: "実行履歴"
};

export function resolveView(hash) {
  const name = String(hash || "").replace(/^#/, "").split('?')[0].toLowerCase();
  const aliases = { task: "tasks", run: "runs", history: "runs", event: "events", graph: "connections" };
  const resolved = aliases[name] || name;
  return Object.hasOwn(pageNames, resolved) ? resolved : "overview";
}

const routeTypes=new Set(['task','event','knowledge','insight','github_issue']);
export function parseDashboardRoute(hash) {
  const text=String(hash||'').replace(/^#/,''),view=resolveView(text),p=new URLSearchParams(text.split('?')[1]||'');
  const type=p.get('type'),id=p.get('id');
  const mode=p.get('mode')==='unresolved'?'owner':p.get('mode');
  return {view,mode:view==='tasks'&&['owner','history','all','application'].includes(mode)?mode:null,selection:view==='tasks'&&routeTypes.has(type)&&id&&id.length<=200&&/^[A-Za-z0-9._:-]+$/.test(id)?{type,id,number:/^[1-9][0-9]*$/.test(p.get('number')||'')?p.get('number'):null}:null};
}
export function dashboardRoute(type,id,number=null) {
  const p=new URLSearchParams({type,id});if(number)p.set('number',number);
  const route='#tasks?'+p;if(!parseDashboardRoute(route).selection)throw Error('Invalid typed detail route');return route;
}
export function acquisitionState(overview,ready) {
  const repos=overview?.work_items?.coverage?.find(c=>c.source_type==='github_issue')?.repositories??[];
  const complete=repos.length>0&&repos.every(r=>r.status==='complete'&&!r.stale&&!r.error_code&&r.last_success_at);
  const times=repos.map(r=>r.last_success_at).filter(Boolean).sort();
  return {current:complete,at:times[0]??null,label:!repos.length||!times.length?'未取得':!complete?'未取得 / 古い情報':'取得済み'};
}

export function runDuration(run) {
  if (!run.completed_at || !run.started_at) return "—";
  const seconds = Math.round((Date.parse(run.completed_at) - Date.parse(run.started_at)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  return seconds < 60 ? `${seconds}秒` : `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
}

export function runOrigin(run) {
  return run.scheduled_for ? "予定日時あり" : "実行元未記録";
}

export function cronControlRows(controls) {
  const labels={inspection_monitor:'点検の見守り',engineering_sync:'GitHub Issueの取得',cognitive_maintenance:'関連候補の整理'};
  const states={disabled:'停止中',paused:'連続失敗で休止中',running:'実行中',incomplete:'前回の完了を確認できず',ready:'次回の実行待ち',failed:'前回は失敗',not_run:'実行記録なし'};
  if(!controls)return [{label:'自動処理',state:'未取得',help:'停止状態を取得できていません。',attention:true}];
  const rows=[{label:'書き込み',state:controls.emergency_read_only?'緊急停止中（読み取りのみ）':'許可',attention:controls.emergency_read_only},
    {label:'自動処理全体',state:controls.cron_disabled?'停止中':'有効',attention:controls.cron_disabled}];
  if(!controls.jobs_available)return [...rows,{label:'処理ごとの状態',state:'未取得',help:'データベースの状態を確認してください。',attention:true}];
  return [...rows,...controls.jobs.map(job=>({label:labels[job.job]??'自動処理',state:states[job.state]??'未確認',
    failures:job.failures,last_success_at:job.last_success_at,attention:['paused','incomplete','failed'].includes(job.state),
    help:job.state==='paused'?'3回連続失敗したため休止しています。原因を確認し、影響する処理だけを再開してください。データは保持されています。'
      :job.state==='incomplete'?'前回の処理が完了したか確認してください。強制的な重複実行は避けてください。':null}))];
}
