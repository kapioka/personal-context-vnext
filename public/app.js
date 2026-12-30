import {instance} from './instance-settings.js';
import { pageNames, resolveView, runDuration, runOrigin, parseDashboardRoute, dashboardRoute, acquisitionState, cronControlRows } from "./dashboard-model.js";
import { icon, decorateInsightJudgment } from './dashboard-ui.js';
import { classifyToday, readTodayWorkItems, todayTaskCue } from './today-model.js';
import { createConnectionExplorer, classificationMapLayout } from './connection-graph.js';
import { createConnectionGraphView } from './connection-graph-view.js';

const state = {
  overview: null,
  health: null,
  readiness: null,
  offsets: {},
  requests: {},
  pickerOffset: 0,
  connectionId:null,connectionRoot:null,connectionKind:null,connectionIndex:null,connectionPickerRequest:0,
  contextMode: 'normal',
  contextRequest: 0,
  activeView:'overview',routeHash:'',routeToken:0,detailDirty:false,workItems:[],workScroll:0,workFocus:null
};

const PAGE_SIZE = 10;
const statusLabels = {
  pending: "未処理", needs_review: "要確認", processed: "処理済み", archived: "保管", active: "有効", candidate: "候補", superseded: "更新済み",
  open: "未着手", in_progress: "進行中", blocked: "ブロック", deferred: "保留", done: "完了", cancelled: "取消",
  unjudged: '未判断', accepted: '検討を進める', tried: '試した', useful: '役立った', not_useful: '役立たなかった', implemented: '実施済み', dismissed: '今は実施しない', stale: '情報が古い',
  success: "成功", partial: "一部成功", failed: "失敗", running: "実行中", noop: "対象なし", not_run_yet: "記録なし", ok: "正常", confirmed: "確認済み",
  decision: "決定", preference: "好み", policy: "方針", workflow: "手順", state: "状態", fact: "事実", lesson: "学び", requirement: "要件",
  event: "イベント", knowledge: "知識", task: "タスク", insight: "気づき", connection: "つながり", opportunity: "機会", reframe: "捉え直し", anti_loop: "繰り返しの改善",
  user_explicit: "ユーザーの明示", user_confirmed: "ユーザーの確認", user_authored: "ユーザーの記述", tool_verified: "ツール確認", assistant_inference: "AIの推論", assistant_proposal: "AIの提案", external_source: "外部情報",
  supports: "根拠", contradicts: "矛盾", supersedes: "置き換え", context: "背景", related: "関連", related_to: "関連", based_on: "判断の基準", influences: "影響", depends_on: "依存", derived_from: "派生", high: "高", medium: "中", low: "低", tentative: "暫定", unknown: "不明", not_configured: "未設定"
};

function $(selector) {
  return document.querySelector(selector);
}

function el(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = String(options.text);
  if (options.type) node.type = options.type;
  for (const name of ['rows','maxlength','placeholder','aria-label']) if(options[name]!==undefined)node.setAttribute(name,options[name]);
  return node;
}

async function api(path, { signal } = {}) {
  const response = await fetch(path, {
    headers: { accept: "application/json" },
    credentials: "same-origin",
    signal
  });
  let body;
  try {
    body = await response.json();
  } catch {
    if (signal?.aborted) throw signal.reason;
    throw Object.assign(new Error(`Invalid API response (${response.status})`), { status: response.status });
  }
  if (!response.ok || body.ok !== true) {
    throw Object.assign(new Error(body?.error?.message || `Request failed (${response.status})`), { status: response.status, code: body?.error?.code });
  }
  return body;
}

async function systemReadiness() {
  const response = await fetch("/api/v1/system/readiness", {
    headers: { accept: "application/json" },
    credentials: "same-origin"
  });

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`Invalid readiness response (${response.status})`);
  }

  if (
    ![200, 503].includes(response.status) ||
    typeof body.ready !== "boolean"
  ) {
    throw new Error(
      body?.error?.message || `Readiness request failed (${response.status})`
    );
  }

  return body;
}

function showError(error) {
  const banner = $("#error-banner");
  banner.textContent = error instanceof Error ? error.message : String(error);
  banner.hidden = false;
  clearTimeout(showError.timer);
  showError.timer = setTimeout(() => {
    banner.hidden = true;
  }, 8000);
}

function fmtTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ja-JP", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: instance.timeZone
  }).format(date);
}

function tag(text, stateValue = "") {
  const node = el("span", { className: "tag", text: Object.hasOwn(statusLabels, text) ? statusLabels[text] : text });
  if (stateValue) node.dataset.state = stateValue;
  return node;
}

function empty(text = "データはありません") {
  return el("div", { className: "empty", text });
}

function kvList(entries) {
  const dl = el("dl", { className: "stack" });
  for (const [key, value] of entries) {
    const row = el("div", { className: "kv" });
    row.append(el("dt", { text: key }), el("dd", { text: value ?? "—" }));
    dl.append(row);
  }
  return dl;
}

function listButton({ title, body, meta = [], status, onClick }) {
  const button = el("button", { className: "list-item", type: "button" });
  const top = el("div", { className: "item-top" });
  top.append(el("div", { className: "item-title", text: title }));
  if (status) top.append(tag(status, status === "needs_review" || status === "failed" ? "attention" : ""));
  button.append(top);
  if (body) button.append(el("div", { className: "item-body", text: body }));
  if (meta.length) {
    const line = el("div", { className: "item-meta" });
    for (const item of meta.filter(Boolean)) line.append(tag(item));
    button.append(line);
  }
  button.addEventListener("click", onClick);
  return button;
}

function setView(name) {
  const route=parseDashboardRoute(name),view=route.view,next=route.selection?dashboardRoute(route.selection.type,route.selection.id,route.selection.number):'#'+view+(route.mode?'?mode='+route.mode:'');
  if(state.detailDirty&&state.routeHash!==next&&!window.confirm('未保存の入力があります。保存せず画面を移動しますか？')){history.replaceState(null,'',state.routeHash);return;}
  if(state.activeView==='connections'&&view!=='connections')state.connectionExplorer?.cancel();
  state.detailDirty=false;state.routeHash=next;state.activeView=view;const token=++state.routeToken;
  if (location.hash !== next) history.replaceState(null, "", next);
  document.body.dataset.view=view;
  document.body.dataset.workDetail=String(view==='tasks'&&!!route.selection);
  state.restoreWorkOnLoad=view==='tasks'&&!route.selection;
  if(view==='tasks')$('#tasks-list').setAttribute('aria-busy','true');
  if(view==='tasks'&&route.selection)$('#work-detail').replaceChildren(empty('内容を取得中…'));
  if(view==='tasks'&&!route.selection)$('#work-mode').value=route.mode??'owner';
  const ownerWork=$('#work-mode').value==='owner';
  $('#work-type').querySelector('option[value="inspection"]').hidden=ownerWork;
  if(ownerWork&&$('#work-source').value==='inspection')$('#work-source').value='';
  $('#work-type').value=$('#work-source').value;
  $('#detail-back').hidden=!(view==='tasks'&&route.selection);
  $("#current-page").textContent = pageNames[view];
  $("#current-fragment").textContent = `#${view}`;
  document.title = `${pageNames[view]} · Personal Context`;
  for (const panel of document.querySelectorAll("[data-view-panel]")) {
    panel.hidden = panel.dataset.viewPanel !== view;
  }
  for (const link of document.querySelectorAll(".nav a")) {
    if (link.dataset.view === view&&(!link.dataset.mode||link.dataset.mode===($('#work-mode').value==='history'?'history':'owner'))) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const ready=state.overview||view==='overview'?Promise.resolve():loadOverview();
  ready.then(()=>loadView(view)).then(async()=>{
    if(token!==state.routeToken)return;
    if(view==='tasks'&&route.selection)await openSelectedRoute(route.selection);
    else if(view==='tasks'&&!state.overview.work_items_enabled)restoreWorkPosition();
  }).catch(error=>{if(token===state.routeToken){$('#tasks-list').removeAttribute('aria-busy');showError(error);if(route.selection)$('#work-detail').replaceChildren(empty('内容を取得できません。戻って取得状態を確認するか、再表示してください。'));}});
  $("#app").focus({ preventScroll: true });
  window.scrollTo({ top: 0, behavior: "instant" });
}

function todayDate() {
  return new Intl.DateTimeFormat('ja-JP',{month:'long',day:'numeric',weekday:'long',timeZone:instance.timeZone}).format(new Date());
}

function rememberWorkPosition() {
  state.workScroll=window.scrollY;
  const row=document.activeElement?.closest('.work-row');
  if(row)state.workFocus={type:row.dataset.type,id:row.dataset.id};
  const filters={};
  for(const id of ['work-mode','work-source','work-project','work-sensitivity','work-query','task-status'])filters[id]=$('#'+id).value;
  try {sessionStorage.setItem('dashboard-work-position',JSON.stringify({filters,offset:state.offsets.tasks??0,scroll:state.workScroll,focus:state.workFocus}));} catch {}
}

function restoreWorkPosition() {
  document.body.dataset.workDetail='false';$('#detail-back').hidden=true;
  for(const row of document.querySelectorAll('.work-row'))if(row.dataset.type===state.workFocus?.type&&row.dataset.id===state.workFocus?.id)row.focus({preventScroll:true});
  window.scrollTo({top:state.workScroll,behavior:'instant'});
}

function selectDetailRoute(type,id,number=null) {
  if(currentView()!=='tasks')return false;
  const selected=parseDashboardRoute(location.hash).selection;
  if(selected?.type===type&&selected.id===String(id))return false;
  if(!selected)rememberWorkPosition();
  location.hash=dashboardRoute(type,String(id),number);return true;
}

async function openSelectedRoute(selected) {
  const handlers={task:openTask,event:openEvent,knowledge:openKnowledge,insight:openInsight};
  if(handlers[selected.type])return handlers[selected.type](selected.id);
  const item=state.workItems.find(i=>i.source_type===selected.type&&i.source_id===selected.id);
  if(item)return openWorkItem(item);
  if(!selected.number)throw new Error('Issue番号を含む対応事項のリンクから開き直してください。');
  const repository=instance.engineeringRepositories[0];if(!repository)throw new Error('GitHub取得対象が設定されていません。');
  return openWorkItem({source_type:'github_issue',source_id:selected.id,number:selected.number,repository,detail_ref:{kind:'external',url:'https://github.com/'+repository+'/issues/'+selected.number},related_sources:[]});
}

const ownerWorkLabels={
  decision:'あなたにしか決められないこと',
  check_evidence:'AI側で根拠を確認すること',
  backlog:'参考・進行中の作業'
};
function workRow(item, ownerMode=false) {
  const row=el('button',{type:'button',className:'work-row'});
  row.dataset.type=item.source_type;row.dataset.id=item.source_id;
  const selected=parseDashboardRoute(location.hash).selection;
  row.setAttribute('aria-current',String(selected?.type===item.source_type&&selected.id===item.source_id));
  row.append(icon(item.source_type==='insight'?'bulb':item.source_type==='task'?'task':'document'));
  const content=el('div',{className:'work-row-content'}),meta=el('div',{className:'row-meta'});
  content.append(el('strong',{className:'row-title',text:item.title}));
  const label=item.source_type==='github_issue'?(item.status==='open'?'未クローズ':'クローズ済み'):item.judgment_state||item.status;
  meta.append(tag(statusLabels[item.source_type]|| (item.source_type==='github_issue'?'GitHub Issue':'点検')),tag(label,item.unresolved?'attention':''));
  if(item.judgment_complete)meta.append(tag('本人の判断済み','ok'));
  if(item.review_deferred)meta.append(tag('保存済み・追加整理は保留'));
  if(item.application_status)meta.append(tag(({exact_statement_saved:'承認内容は保存済み（追加操作不要）',approved_statement_saved:'承認内容と補足は保存済み（追加操作不要）',historical_record:'過去の記録として保持'})[item.application_reason]??({unapplied:'既存情報へ未反映（任意）',applied:'既存情報へ反映済み',conflict:'過去の承認・更新済み',changed_after_application:'反映後に情報が更新済み'})[item.application_status]));
  content.append(meta);
  if(ownerMode&&item.owner_lane){
    const next=item.owner_lane==='decision'?'詳細に、選ぶ内容と判断後に変わることを表示します。':
      item.owner_lane==='check_evidence'?(item.check_preview?'AI側の確認点：'+item.check_preview:'元の記録や出典の照合が先です。今は承認しなくて大丈夫です。'):
      '一覧に残っている参考・作業項目です。承認のお願いではありません。';
    content.append(el('p',{className:'work-owner-next',text:next}));
  }
  if(item.preview)content.append(el('p',{className:'row-preview',text:item.preview}));
  content.append(el('span',{className:'row-date',text:fmtTime(item.updated_at)}));
  if(item.freshness?.stale||item.availability==='unavailable')content.append(el('p',{className:'work-warning',text:'未取得 / 古い情報・正本を確認してください'}));
  const arrow=icon('chevron');arrow.classList.add('row-arrow');row.append(content,arrow);
  row.addEventListener('click',()=>{state.workFocus={type:item.source_type,id:item.source_id};openWorkItem(item);});
  return row;
}

function resetToday(status, text) {
  const note=$('#today-load-state');note.dataset.state=status;note.textContent=text;
  for(const id of ['today-actions','today-review','today-resume'])$('#'+id).replaceChildren(empty(status==='loading'?'候補を取得中…':'取得できません。更新と取得の詳細から再取得してください。'));
  $('#today-review-count').textContent='';
}

function todayEntry(entry, cue=null) {
  const item=entry.item,card=el('article',{className:entry.section==='action'?'today-action-item':entry.section==='judgment'?'today-review-item':'today-resume-item'});
  card.dataset.case=entry.case_key;
  const title=el('h3'),titleLink=el('a',{text:item.title});titleLink.href=dashboardRoute(item.source_type,item.source_id);title.append(titleLink);
  card.append(title);
  const reason={overdue:'期限超過',due_today:'本日期限',in_progress:'進行中',resume:'進行中の作業',judgment:'本人の判断待ち'}[entry.reason];
  const judgment=item.application_status?{unapplied:'承認済み・反映待ち',conflict:'承認と現在の状態に相違',changed_after_application:'反映後に内容が変更'}[item.application_status]:item.judgment_state==='deferred'?'判断を保留中':null;
  card.append(el('p',{className:'today-meta',text:[...new Set([reason,judgment||statusLabels[item.status]||item.status,entry.due_day?'期限 '+entry.due_day:item.source_type==='task'?(item.due_at?'期限未判定':'期限未指定'):null].filter(Boolean))].join(' · ')}));
  if(cue)card.append(el('p',{className:cue.status==='ready'?'resume-cue':'today-meta',text:cue.status==='ready'?(cue.source==='resume_capsule'?'次の一手（再開メモ）: ':'次の一手: ')+cue.text:cue.text}));
  const notes=[];
  if(entry.section!=='judgment'&&entry.judgment_count)notes.push('同案件に判断待ち '+entry.judgment_count+'件');
  if(entry.other_tasks)notes.push('同案件に他の作業 '+entry.other_tasks+'件');
  if(entry.paused_tasks)notes.push('停止・保留中の作業あり');
  if(entry.state_mismatch)notes.push('関連する項目の状態に相違あり');
  if(entry.stale_sources)notes.push('古い / 未取得の出典あり');
  if(notes.length)card.append(el('p',{className:'today-supplement',text:notes.join(' · ')}));
  const link=el('a',{className:'text-link',text:entry.section==='judgment'?'内容を見る':'作業の詳細を開く'});link.href=titleLink.href;link.append(icon('arrow'));card.append(link);
  return card;
}

async function renderToday(overview,readiness) {
  const ticket=(state.requests.today??0)+1;state.requests.today=ticket;
  for(const date of document.querySelectorAll('.live-date'))date.textContent=todayDate();
  const acquisition=acquisitionState(overview,readiness),badge=$('#system-badge');
  badge.textContent=(readiness?.ready===false?'閲覧可能・要確認':acquisition.label)+(acquisition.at?' '+new Intl.DateTimeFormat('ja-JP',{hour:'2-digit',minute:'2-digit',timeZone:instance.timeZone}).format(new Date(acquisition.at)):'');
  badge.dataset.state=acquisition.current&&readiness?.ready===true?'ok':'attention';
  $('#today-status-copy').textContent=acquisition.current?'対応事項の取得が完了しました。':acquisition.at?'取得状態に確認が必要です。':'取得状態を確認してください。';
  if(readiness?.ready===false)$('#today-status-copy').textContent+=' 稼働状況に警告があります。';
  $('#today-acquisition').textContent=acquisition.label+' · 最終全件取得 '+fmtTime(acquisition.at);
  const timeline=$('#today-activity');timeline.replaceChildren();
  const activity=overview.recent_activity.slice(0,3);
  if(!activity.length)timeline.append(empty('記録された変化はまだありません。'));
  for(const item of activity){
    const row=el('div',{className:'timeline-item'}),time=el('time',{className:'timeline-time',text:new Intl.DateTimeFormat('ja-JP',{hour:'2-digit',minute:'2-digit',timeZone:instance.timeZone}).format(new Date(item.at))});
    time.dateTime=item.at;
    const track=el('span',{className:'timeline-track'});track.append(el('span',{className:'timeline-dot'}));
    const content=el('div',{className:'timeline-content'}),link=el('a');link.append(el('p',{text:item.title}));
    link.href=['task','event','knowledge','insight'].includes(item.entity_type)?dashboardRoute(item.entity_type,item.entity_id):'#runs';content.append(el('strong',{text:(statusLabels[item.entity_type]||item.entity_type)+'の記録'}),link,el('small',{text:fmtTime(item.at)+' · '+(statusLabels[item.status]||item.status)}));row.append(time,track,content);timeline.append(row);
  }
  resetToday('loading','本日の候補を取得中…');
  if(!overview.work_items_enabled){resetToday('unavailable','対応事項の統合は無効です。');for(const id of ['today-actions','today-review','today-resume'])$('#'+id).replaceChildren(empty('対応事項の画面で現在の状態を確認してください。'));return;}
  const work=await readTodayWorkItems(params=>api('/api/v1/dashboard/work-items?'+new URLSearchParams(params)),{isCurrent:()=>state.requests.today===ticket});
  if(state.requests.today!==ticket)return;
  if(work.status==='error'){resetToday('error','本日の候補を取得できません。更新と取得の詳細から再取得してください。');return;}
  const model=classifyToday(work.items),taskEntries=[...model.action,...model.resume],cues=new Map();
  await Promise.all(taskEntries.map(async entry=>{
    if(state.requests.today!==ticket)return;
    let read=null;try{read=await api('/api/v1/dashboard/tasks/'+encodeURIComponent(entry.item.source_id)+'?mode=normal');}catch{/* The item remains visible; its next step remains unverified. */}
    cues.set(entry.case_key,todayTaskCue(entry.item,read));
  }));
  if(state.requests.today!==ticket)return;
  const changed=taskEntries.some(entry=>cues.get(entry.case_key)?.status==='changed');
  const partial=work.status==='partial'||changed,note=$('#today-load-state');note.dataset.state=partial?'partial':'complete';
  const partialReasons={limit:'取得上限に達しました',fetch_failed:'残りの取得に失敗しました',changed:'取得中に一覧が変わりました',invalid_page:'一覧の取得範囲を確認できませんでした'};
  note.textContent=partial?(changed?'取得中に作業の状態が変わりました。':partialReasons[work.reason]+'。')+'取得分だけの候補です。全候補の優先順は未確認です。再取得してください。'
    :'本人の対応一覧の '+work.items.length+'案件を確認しました。同じ案件は1箇所に表示します。';
  $('#today-review-count').textContent=(partial?'取得分の判断待ち ':'判断待ち ')+model.judgment_count+'件（対応候補に含むものもあります）';
  for(const [id,entries,message] of [['today-actions',model.action,'期限超過・本日期限・進行中の対応候補はありません。'],['today-review',model.judgment,'別枠で表示する判断待ちはありません。'],['today-resume',model.resume,'他の区分に含まれない進行中の作業はありません。']]){
    const box=$('#'+id);box.replaceChildren();
    for(const entry of entries){const cue=cues.get(entry.case_key);if(cue?.status!=='changed')box.append(todayEntry(entry,cue));}
    if(!box.children.length)box.append(empty(partial?'取得分では候補を表示できません。未取得分・変更後の状態は未確認です。':message));
  }
}

async function loadView(view) {
  if (view === "overview") return loadOverview();
  if (view === "events") return loadEvents();
  if (view === "knowledge") return loadKnowledge();
  if (view === "connections") return loadConnections();
  if (view === "tasks") return loadTasks();
  if (view === "insights") return loadInsights();
  if (view === "runs") return loadRuns();
  if (view === "inspection") return loadInspection();
}

async function loadOverview() {
  const ticket=(state.requests.overview??0)+1;state.requests.overview=ticket;
  state.requests.today=(state.requests.today??0)+1;
  resetToday('loading','本日の候補を取得中…');
  $('#view-overview').setAttribute('aria-busy','true');
  let results;
  try {results=await Promise.all([
    api("/api/v1/dashboard/overview"),
    api("/api/v1/system/health").catch(()=>({database:{ok:null},status:'unknown'})),
    systemReadiness().catch(()=>({ready:false,reasons:['稼働状況を取得できず・保存済み情報は閲覧可能']}))
  ]);}catch(error){if(state.requests.overview===ticket){$('#view-overview').removeAttribute('aria-busy');resetToday('error','本日の情報を取得できません。再取得してください。');$('#system-badge').textContent='取得失敗';$('#system-badge').dataset.state='attention';}throw error;}
  if(state.requests.overview!==ticket)return;
  const [{overview},health,readiness]=results;
  state.overview = overview;
  state.health = health;
  state.readiness = readiness;
  renderOverview(overview, health, readiness);
}

function renderOverview(overview, health, readiness) {
  const cards = $("#overview-cards");
  cards.replaceChildren();
  const metrics = [
    ["未処理のイベント", overview.counts.pending_events, "events", "pending"],
    ["本人判断待ち・知識の要確認", (overview.event_review?.judgment_waiting_total ?? overview.counts.needs_review_events) + overview.counts.needs_review_knowledge, "events", "needs_review"],
    ["タスク・対応事項", overview.work_items?.total_groups ?? overview.counts.open_tasks, "tasks"],
    ["気づきの判断待ち（保留を含む）", overview.counts.candidate_insights, "insights"]
  ];
  if(overview.work_items_enabled)metrics.push(['既存情報への反映候補（任意）',overview.work_items?.application_reason_counts?(overview.work_items.application_reason_counts.target_scope_required??0):(overview.work_items?.application_counts?.unapplied??0),'tasks','application']);
  if(overview.work_items_enabled)metrics.push(['気づきの保留（通常表示）',overview.work_items?.insight_judgment_counts?.deferred??0,'insights']);
  for (const [label, value, view, filter] of metrics) {
    const card = el("button", { className: "metric", type: "button" });
    card.append(el("strong", { text: value }), el("span", { text: label }));
    card.addEventListener("click", () => {
      if (filter === "needs_review") {
        const choices = el("div", { className: "list" });
        for (const [destination, count, name] of [["events", overview.counts.needs_review_events, "イベント"], ["knowledge", overview.counts.needs_review_knowledge, "知識"]]) {
          choices.append(listButton({ title: name + " · " + count + "件", onClick: () => {
            $(destination === "events" ? "#event-status" : "#knowledge-status").value = "needs_review";
            state.offsets[destination] = 0;
            $("#detail-dialog").close(); location.hash = destination;
          } }));
        }
        return showDetail({ kicker: "Needs review", title: "要確認の情報", sections: [["確認先", choices]] });
      }
      if (view === "events") $("#event-status").value = filter;
      if (view === 'tasks' && filter === 'application') {state.offsets.tasks=0;location.hash='#tasks?mode=application';return;}
      state.offsets[view] = 0;
      location.hash = view;
    });
    cards.append(card);
  }
  const healthy = readiness.ready === true;
  const badge = $("#system-badge");
  badge.textContent = healthy ? "正常" : "要確認";
  badge.dataset.state = healthy ? "ok" : "attention";
  const components = $("#component-list");
  components.replaceChildren();
  const labels = { d1: "データベース", mcp: "ChatGPT接続", backup: "バックアップ" };
  for (const [name, component] of Object.entries(overview.components)) {
    const row = el("div", { className: "list-item" });
    const top = el("div", { className: "item-top" });
    top.append(el("div", { className: "item-title", text: labels[name] || name }), tag(component.status, component.status === "ok" ? "ok" : "attention"));
    row.append(top);
    components.append(row);
  }
  if (!healthy) components.append(el("p", { className: "view-note", text: readiness.reasons?.join(" / ") || "状態を確認してください" }));
  for(const repo of overview.work_items?.coverage?.find(c=>c.source_type==='github_issue')?.repositories??[]) {
    components.append(el('p',{className:repo.stale||repo.status!=='complete'?'work-warning':'muted',text:repo.repository+' · '+repo.status+' · 最終全件取得 '+fmtTime(repo.last_success_at)+(repo.stale?' · 未取得 / 古い情報':'')+(repo.error_code?' · '+repo.error_code:'')}));
  }
  const run = overview.daily_review;
  $("#daily-review").replaceChildren(kvList([
    ["直近バッチの保存結果", run.status==='success'?'保存済み':statusLabels[run.status] || run.status],
    ["バッチ保存日時（設定タイムゾーン）", fmtTime(run.completed_at)],
    ["整理したEvent", (run.events_seen ?? 0) + "件"],
    ["新規の知識 / Task / 関係 / 気づき", [run.knowledge_created,run.tasks_updated,run.relations_created,run.insights_created].map(n=>(n??0)+"件").join(" / ")],
    ["Eventの本人判断待ち", (overview.event_review?.judgment_waiting_total ?? "—") + "件"],
    ["本人判断済み・日次保留", (overview.event_review?.needs_review_judged_total ?? "—") + "件"],
    ["保存済み・追加整理は保留", (overview.event_review?.stored_deferred_total ?? "—") + "件"],
    ["実行元", runOrigin(run)]
  ]));
  const activity = $("#recent-activity");
  activity.replaceChildren();
  if (!overview.recent_activity.length) activity.append(empty());
  for (const item of overview.recent_activity.slice(0, 3)) {
    activity.append(listButton({ title: item.title, meta: [item.entity_type, fmtTime(item.at)], status: item.status, onClick: () => openActivity(item) }));
  }
  const ticket=state.requests.overview;
  renderToday(overview,readiness).catch(showError).finally(()=>{if(state.requests.overview===ticket)$('#view-overview').removeAttribute('aria-busy');});
}

async function openActivity(item) {
  if (item.entity_type === "event") return openEvent(item.entity_id);
  if (item.entity_type === "knowledge") return openKnowledge(item.entity_id);
  if (item.entity_type === "task") return openTask(item.entity_id);
  if (item.entity_type === "insight") return openInsight(item.entity_id);
  showDetail({
    kicker: item.entity_type,
    title: item.title,
    sections: [["State", kvList([["status", item.status], ["updated", fmtTime(item.at)]])]]
  });
}

async function loadEvents() {
  const params = new URLSearchParams();
  const status = $("#event-status").value;
  const evidence = $("#event-evidence").value;
  if (status) params.set("status", status);
  if (evidence) params.set("evidence_basis", evidence);
  const events = await loadPage("events", params, loadEvents);
  if (!events) return;
  const list = $("#events-list");
  list.replaceChildren();
  if (!events.length) return list.append(empty());
  for (const event of events) {
    list.append(listButton({
      title: event.summary,
      meta: [event.evidence_basis, event.source_type, fmtTime(event.captured_at)],
      status: event.status,
      onClick: () => openEvent(event.event_id)
    }));
  }
}

async function openEvent(id, detailOptions) {
  if(selectDetailRoute('event',id))return;
  const { detail } = await api(`/api/v1/dashboard/events/${encodeURIComponent(id)}`);
  const event = detail.event;
  const sections = [
    ["State", kvList([
      ["ID", event.event_id],
      ["status", event.status],
      ["evidence", event.evidence_basis],
      ["sensitivity", event.sensitivity],
      ["source", `${event.source_type} / ${event.source_key}`],
      ["occurred", fmtTime(event.occurred_at)],
      ["captured", fmtTime(event.captured_at)]
    ])],
    ["Payload", preJson(event.payload)]
  ];
  sections.push(["Knowledge", linkedList(
    detail.downstream.knowledge,
    "title",
    "knowledge_id",
    (item) => openKnowledge(item.knowledge_id)
  )]);
  sections.push(["Tasks", linkedList(
    detail.downstream.tasks,
    "title",
    "task_id",
    (item) => openTask(item.task_id)
  )]);
  sections.push(["Insights", linkedList(
    detail.downstream.insights,
    "title",
    "insight_id",
    (item) => openInsight(item.insight_id)
  )]);
  sections.push(["Relations", linkedList(detail.downstream.relations, "relation_type", "relation_id")]);
  if(state.overview.work_items_enabled)sections.unshift(['内容の確認',await ownerReviewEditor('event',id,event)]);
  showDetail({ kicker: 'イベント · '+(statusLabels[event.status]||event.status), title: event.summary, sections,ref:{type:'event',id},...detailOptions });
}

async function loadKnowledge() {
  const params = new URLSearchParams();
  const kind = $("#knowledge-kind").value;
  const status = $("#knowledge-status").value;
  if (kind) params.set("kind", kind);
  if (status) params.set("status", status);
  const knowledge = await loadPage("knowledge", params, loadKnowledge);
  if (!knowledge) return;
  const list = $("#knowledge-list");
  list.replaceChildren();
  if (!knowledge.length) return list.append(empty());
  for (const item of knowledge) {
    list.append(listButton({
      title: item.title,
      body: item.statement,
      meta: [item.kind, item.confidence, `v${item.version}`, fmtTime(item.updated_at)],
      status: item.status,
      onClick: () => openKnowledge(item.knowledge_id)
    }));
  }
}

async function openKnowledge(id, detailOptions) {
  if(selectDetailRoute('knowledge',id))return;
  const { detail } = await api(`/api/v1/dashboard/knowledge/${encodeURIComponent(id)}`);
  const item = detail.knowledge;
  const sections = [
    ["Current", kvList([
      ["ID", item.knowledge_id],
      ["kind", item.kind],
      ["status", item.status],
      ["confidence", item.confidence],
      ["sensitivity", item.sensitivity],
      ["version", item.version],
      ["valid from", fmtTime(item.valid_from)],
      ["valid to", fmtTime(item.valid_to)]
    ])],
    ["Statement", el("p", { text: item.statement })],
    ["Sources", linkedList(
      item.sources,
      "source_key",
      "event_id",
      (source) => openEvent(source.event_id)
    )],
    ["Revision history", revisionList(detail.revisions)],
    ["Relations", linkedList(detail.relations, "relation_type", "relation_id")],
    ["Superseded history", linkedList(
      detail.superseded_history,
      "title",
      "knowledge_id",
      (prior) => openKnowledge(prior.knowledge_id)
    )]
  ];
  const connections = el("button", { className: "secondary", type: "button", text: "この知識のつながりを見る →" });
  connections.addEventListener("click", () => {
    $("#detail-dialog").close();
    if (currentView() === "connections") selectConnectionKnowledge(id).catch(showError);
    else { state.connectionTarget = id; location.hash = "connections"; }
  });
  sections.unshift(["Connections", connections]);
  if(state.overview.work_items_enabled)sections.unshift(['内容の確認',await ownerReviewEditor('knowledge',id,item)]);
  showDetail({ kicker: '知識 · '+(statusLabels[item.status]||item.status), title: item.title, sections,ref:{type:'knowledge',id},...detailOptions });
}

async function ownerReviewEditor(type,id,displayed) {
  const {review}=await api('/api/v1/dashboard/owner-review?'+new URLSearchParams({source_type:type,source_id:id}));
  const box=el('div',{className:'stack owner-review'});
  const stale=displayed&&(displayed.status!==review.item.status||displayed.sensitivity!==review.item.sensitivity||
    (type==='knowledge'?displayed.version!==review.item.version:displayed.summary!==review.item.summary||JSON.stringify(displayed.payload)!==JSON.stringify(review.item.payload)));
  if(stale){
    const reload=el('button',{type:'button',className:'secondary',text:'最新の内容を再表示'});
    reload.addEventListener('click',()=>{(type==='knowledge'?openKnowledge(id):openEvent(id)).catch(showError);});
    box.append(el('p',{text:'詳細を開く間に内容が更新されました。最新の内容を再表示してから確認してください。'}),reload);return box;
  }
  const recordOnly=type==='knowledge'&&review.review_effect==='record_only';
  const legacyFact=recordOnly&&review.item.confidence==='confirmed'&&review.history.some(entry=>
    ['approve','correct'].includes(entry.action)&&entry.after?.version===review.item.version&&entry.after?.confidence==='confirmed');
  const actionLabels={approve:'承認',correct:'修正して承認',defer:'保留',dismiss:'見送り'};
  const buttonLabels=recordOnly?{...actionLabels,approve:'記録を確認',correct:'文面を直して保存'}:actionLabels;
  const application=type==='event'&&(review.actionable||review.application)?approvedApplicationEditor(review,id):null;
  if(review.application&&application)box.append(application.box);
  if(legacyFact)box.append(el('p',{className:'muted',text:'以前の承認で「確認済み」と記録されています。これは本人が記録を確認した履歴で、仮説や因果関係を検証した証拠ではありません。'}));
  if(review.actionable&&!review.application){
    const brief=el('section',{className:'stack owner-review-history','aria-label':'判断する内容と根拠'});
    const knowledge=type==='knowledge', item=review.item;
    const sourcesBox=el('details',{className:'owner-review-sources'});
    const field=(label,value,section=brief)=>{section.append(el('strong',{text:label}),el('p',{text:value}));};
    const basis={user_explicit:'本人の発言・依頼',user_confirmed:'本人による記録の確認',user_authored:'本人が作成した資料',tool_verified:'ツールで観測した結果',external_source:'外部資料',assistant_inference:'AIの推定',assistant_proposal:'AIの提案'};
    field('何を判断する？',knowledge?item.statement:item.summary);
    field('判断すると何が変わる？',recordOnly?'記録を確認したことだけが残ります。確度は上がりません。本文を直して保存した場合、その内容は未検証として扱います。元の版と履歴は残ります。':
      knowledge?'この方針・好み・決定を、本人が選んだ内容として記録します。外部の事実を検証したことにはなりません。元の版と履歴は残ります。':
      '承認すると判断待ちから外れ、この内容を次の日次整理へ回します。その場では別の知識を書き換えません。元の記録は残ります。');
    field('保留すると？','今回は確定・反映せず、理由を残して確認待ちに戻します。');
    const prior=review.history[0];
    if(prior&&actionLabels[prior.action]){
      const previousLabel=(recordOnly&&prior.action==='approve')?'記録の確認':actionLabels[prior.action];
      field('前回の判断（この項目の履歴）',previousLabel+' · '+fmtTime(prior.created_at)+(prior.reason?'：'+prior.reason:'。理由は記録されていません。'));
    }
    const context=Array.isArray(review.evidence_context)?review.evidence_context:[];
    if(knowledge){
      const sources=(Array.isArray(item.sources)?item.sources:[]).filter(s=>typeof s?.event_id==='string'&&s.event_id);
      field('なぜ判断が必要？',item.status==='candidate'?'候補の段階です。まだ正式な記録として採用していません。':
        prior?.action==='defer'&&prior.reason?'前回保留された項目です。理由は前回の判断を確認してください。':
        '要確認として残っています。判断が必要になった理由は記録されていません。');
      if(context.length){
        const source=context[0];
        const excerpt=typeof source.summary==='string'?[...source.summary].slice(0,180).join(''):'';
        const lead=source.relation==='contradicts'?'食い違う記録：':source.relation==='context'?'関連する記録：':'記録上の根拠：';
        field('根拠を確認',lead+(excerpt||'概要なし')+(source.truncated||(typeof source.summary==='string'&&[...source.summary].length>180)?'…':'')+'（'+(basis[source.evidence_basis]||'根拠の種類は未確認')+' · '+fmtTime(source.captured_at)+'）');
        sourcesBox.append(el('summary',{text:'過去の記録と出典（'+context.length+'件を抜粋）'}));
        for(const [index,source] of context.entries()){
          const label=[source.relation==='contradicts'?'食い違う記録':source.relation==='context'?'関連する記録':'根拠として登録',basis[source.evidence_basis]||'根拠の種類は未確認',fmtTime(source.captured_at)].join(' · ');
          field(label,source.summary+(source.truncated?'…':''),sourcesBox);
          const link=el('button',{type:'button',className:'secondary',text:'出典 '+(index+1)+' を開く'});
          link.addEventListener('click',()=>openEvent(source.event_id).catch(showError));sourcesBox.append(link);
        }
      }else{
        if(sources.length)sourcesBox.append(el('summary',{text:'出典を開く'}));
        field('根拠を確認',sources.length?'ここに表示できる過去の記録がありません。出典を開くと、保存時の根拠を確認できます。':
          '参照できる出典が表示されていません。内容が分からなければ無理に確認せず、保留してください。');
        for(const [index,source] of sources.slice(0,3).entries()){
          const link=el('button',{type:'button',className:'secondary',text:'出典 '+(index+1)+' を開く'});
          link.addEventListener('click',()=>openEvent(source.event_id).catch(showError));sourcesBox.append(link);
        }
      }
      if(sources.length>3)brief.append(el('p',{text:'他の出典は詳細の「Sources」にあります。'}));
    }else{
      const unresolved=item.payload?.details?.unresolved;
      const questions=Array.isArray(unresolved)?unresolved.filter(x=>typeof x==='string'&&x.trim()).slice(0,3):[];
      field('なぜ判断が必要？',questions.length?questions.join(' ／ '):'要確認として残っています。何が未解決かは、この記録に具体的な説明がありません。');
      field('根拠を確認',basis[item.evidence_basis]||'根拠の種類は未確認です。');
    }
    box.append(brief);
    if(sourcesBox.children.length)box.append(sourcesBox);
    const correction=el('details'),summary=el('summary',{text:'内容を修正する'});
    correction.append(summary);
    const title=type==='knowledge'?el('input',{'aria-label':'修正するタイトル',maxlength:500,value:review.item.title}):null;
    if(title)title.value=review.item.title;
    const content=el('textarea',{rows:4,maxlength:type==='knowledge'?12000:4000,'aria-label':type==='knowledge'?'修正する知識の内容':'修正するイベントの内容'});
    content.value=type==='knowledge'?review.item.statement:review.item.summary;
    if(title)correction.append(title);correction.append(content);
    const reason=el('textarea',{rows:2,maxlength:1000,'aria-label':'確認・修正・保留の理由',placeholder:'承認の理由は任意です。修正・保留の場合は理由を入力してください。'});
    const feedback=el('p',{role:'status','aria-live':'polite'}),controls=el('div',{className:'owner-review-controls'});
    feedback.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
    const buttons=[];
    for(const action of ['approve','correct','defer','dismiss']){
      const button=el('button',{type:'button',text:buttonLabels[action],className:action==='approve'?'':'secondary'});buttons.push(button);controls.append(button);
      button.addEventListener('click',async()=>{
        const enteredReason=reason.value.trim();
        const confirms=action==='approve'||action==='correct';
        const binding=confirms?application?.binding():null;
        if(!enteredReason&&(action!=='approve'||binding?.content_field==='reason')){
          feedback.textContent=binding?.content_field==='reason'?'既存情報に反映する理由を入力してください。':'理由を入力してから保存してください。';reason.focus();return;
        }
        if(action==='approve'&&(content.value!==(type==='knowledge'?review.item.statement:review.item.summary)||title&&title.value!==review.item.title)){
          feedback.textContent='修正した内容を保存する場合は「'+buttonLabels.correct+'」を選んでください。';return;
        }
        if(confirms&&application?.pending()){feedback.textContent='入力した反映先を先に確認してください。';return;}
        const request='owner-review:'+crypto.randomUUID(),route=location.hash;
        const open=type==='knowledge'?openKnowledge:openEvent;
        const canShow=()=>box.isConnected&&location.hash===route&&(box.closest('dialog')?.open??true);
        const refreshDetail=()=>canShow()?open(id,{notice:feedback,canShow}):Promise.resolve();
        const offerReload=()=>{
          const reload=el('button',{type:'button',className:'secondary',text:'最新の状態と履歴を再表示'});
          reload.addEventListener('click',()=>open(id).catch(showError));box.append(reload);
        };
        buttons.forEach(b=>{b.disabled=true;});
        let result;
        try{
          result=await workPost('owner-review',{request_id:request,source_type:type,source_id:id,
            expected_revision:review.revision,expected_status:review.item.status,expected_review_version:review.review_version,
            action,...(enteredReason?{reason:enteredReason}:{}),...(action==='correct'?{patch:type==='knowledge'?{title:title.value,statement:content.value}:{summary:content.value}}:{}),...(binding?{application:binding}:{})});
        }catch(error){
          feedback.textContent='保存結果を確認できませんでした。再表示して履歴を確認してください。 確認用ID：'+request;
          offerReload();showError(error);return;
        }
        feedback.textContent=`${buttonLabels[action]}を保存しました。保存結果：${statusLabels[result.readback.item.status]||result.readback.item.status} · 確認用ID：${result.request_id}`;
        if(result.application)feedback.textContent+=` · 既存情報へ反映済み：${result.application.knowledge_id} / 版 ${result.application.target_version}`;
        await Promise.all([
          refreshDetail().catch(error=>{
            feedback.textContent+=' · 履歴の取得に失敗しました。';
            offerReload();showError(error);
          }),
          loadOverview().then(()=>{
            const refresh={tasks:loadTasks,events:loadEvents,knowledge:loadKnowledge}[currentView()];
            return refresh?.();
          }).catch(showError)
        ]);
      });
    }
    box.append(correction,reason,controls,feedback,el('p',{className:'muted',text:'そのままなら「'+buttonLabels.approve+'」。直すなら理由を添えて「'+buttonLabels.correct+'」。決められない場合は保留、採用しない場合は見送りを選べます。元の内容と理由は履歴に残ります。'}));
    if(application)box.append(application.box);
  }else box.append(el('p',{text:review.application?'本人の判断は完了しています。再承認は不要です。既存情報への反映は必要な場合だけ行えます。':'現在は確認待ちではありません。保存済みの確認履歴を下に表示します。'}));
  const priorReviews=el('details',{className:'owner-review-sources'});
  priorReviews.append(el('summary',{text:'以前の判断と修正履歴（'+review.history.length+'件）'}));
  for(const entry of review.history){
    const row=el('div',{className:'owner-review-history'});
    row.append(el('strong',{text:`${actionLabels[entry.action]} · ${fmtTime(entry.created_at)}`}));
    if(entry.reason)row.append(el('p',{text:entry.reason}));
    row.append(kvList([['保存後の状態',statusLabels[entry.after.status]||entry.after.status],['確認用ID',entry.request_id]]));
    if(entry.action==='correct'){
      if(type==='knowledge')row.append(el('p',{text:'修正前のタイトル：'+entry.before.title}),el('p',{text:'修正後のタイトル：'+entry.after.title}));
      row.append(el('p',{text:'修正前：'+(entry.before.statement??entry.before.summary)}),el('p',{text:'修正後：'+(entry.after.statement??entry.after.summary)}));
    }
    if(entry.evidence_event_id){const link=el('button',{type:'button',className:'secondary',text:'本人確認の記録を開く'});link.addEventListener('click',()=>openEvent(entry.evidence_event_id).catch(showError));row.append(link);}
    priorReviews.append(row);
  }
  if(review.history.length)box.append(priorReviews);
  return box;
}

function approvedApplicationEditor(review,id){
  const box=el('details',{className:'stack'}),status=review.application?.status;
  box.append(el('summary',{text:status?'既存情報への反映（任意）：'+({unapplied:'未反映',applied:'反映済み',conflict:'承認が更新済み',changed_after_application:'反映後に情報が更新済み'}[status]||status):'既存情報にも反映する（任意）'}));
  if(status&&status!=='unapplied'){
    box.append(el('p',{text:status==='applied'?'保存済みの版とreceiptを確認できます。':'過去の承認で現在の情報を上書きせず、変更履歴を確認してください。'}));
    if(review.application.receipt){const r=review.application.receipt;box.append(kvList([['反映先',r.knowledge_id],['保存版',r.target_version],['保存ID',r.request_id]]));const open=el('button',{type:'button',text:'反映先と履歴を開く'});open.addEventListener('click',()=>openKnowledge(r.knowledge_id).catch(showError));box.append(open);}
    return {box,binding:()=>null};
  }
  const target=el('input',{'aria-label':'反映先のKnowledge実ID',placeholder:'Knowledge実ID'}),load=el('button',{type:'button',text:'反映先を確認'});
  const range=el('textarea',{rows:3,'aria-label':'置換する現在の文字列',placeholder:'置換する箇所を現在の内容からそのまま貼り付け。空欄なら追記。'});
  const field=el('select',{'aria-label':'反映する承認済み内容'});
  field.append(el('option',{value:'summary',text:'承認した内容'}));
  if(!status||review.application.approved_reason)field.append(el('option',{value:'reason',text:'承認した理由'}));
  field.value='summary';
  const current=el('div'),feedback=el('p',{role:'status'});let bound=null;
  target.addEventListener('input',()=>{bound=null;current.replaceChildren();});
  load.addEventListener('click',async()=>{bound=null;try{const {review:r}=await api('/api/v1/dashboard/owner-review?'+new URLSearchParams({source_type:'knowledge',source_id:target.value.trim()}));bound={knowledge_id:r.item.knowledge_id,expected_version:r.item.version};current.replaceChildren(kvList([['反映先',r.item.title],['版',r.item.version],['現在の内容',r.item.statement]]));feedback.textContent='この版と指定箇所に、承認済み内容だけを反映します。';}catch(e){feedback.textContent='反映先を確認できませんでした。';showError(e);}});
  box.append(el('p',{text:status?'判断は完了しています。既存情報も更新する場合だけ、反映先と箇所を指定してください。':'反映先の実IDと箇所を指定すると、承認と更新を一度に保存します。指定せず承認しても判断は完了し、内容は日次整理へ渡ります。'}),target,load,current,field,range,feedback);
  const binding=()=>bound?{...bound,content_field:field.value,replace_text:range.value||null}:null;
  if(status==='unapplied'){
    box.append(kvList([['承認済み内容',review.application.approved_summary],['承認済み理由',review.application.approved_reason||'—']]));
    const apply=el('button',{type:'button',text:'承認済み内容を反映する'});box.append(apply);
    apply.addEventListener('click',async()=>{if(!bound){feedback.textContent='先に反映先の実IDを確認してください。';return;}const request='approved-application:'+crypto.randomUUID();apply.disabled=true;
      try{const result=await workPost('approved-application',{request_id:request,approval_event_id:id,expected_approval_revision:review.revision,expected_status:review.item.status,expected_review_version:review.review_version,expected_daily_request:review.daily_request,...binding()});feedback.textContent=`反映済み：${result.knowledge_id} · 保存版 ${result.readback.version} · 保存ID ${result.request_id}`;const open=el('button',{type:'button',text:'保存結果と履歴を開く'});open.addEventListener('click',()=>openKnowledge(result.knowledge_id).catch(showError));box.append(open);await loadOverview();if(currentView()==='tasks')await loadTasks();}
      catch(e){feedback.textContent='反映済みとは確認できません。現在の内容と履歴を再表示してください。保存ID：'+request;showError(e);}
    });
  }
  return {box,binding,pending:()=>!!target.value.trim()&&!bound};
}

async function loadTasks() {
  $('#tasks-list').setAttribute('aria-busy','true');
  try {await loadContextOverview();}catch(error){$('#tasks-list').removeAttribute('aria-busy');throw error;}
  if(state.overview.work_items_enabled)return loadWorkItems();
  const params = new URLSearchParams();
  const status = $("#task-status").value;
  if (status) params.set("status", status);
  const tasks = await loadPage("tasks", params, loadTasks);
  if (!tasks) return;
  const list = $("#tasks-list");
  list.replaceChildren();
  if (!tasks.length) return list.append(empty());

  const groups = new Map();
  for (const task of tasks) {
    const key = task.project_key || "Unassigned";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(task);
  }
  for (const [project, items] of groups) {
    const heading = el("div", { className: "eyebrow", text: project });
    list.append(heading);
    for (const task of items) {
      list.append(listButton({
        title: task.title,
        body: task.description,
        meta: [
          task.due_at ? `due ${fmtTime(task.due_at)}` : null,
          task.deferred_until ? `deferred ${fmtTime(task.deferred_until)}` : null
        ],
        status: task.status,
        onClick: () => openTask(task.task_id)
      }));
    }
  }
}

async function loadWorkItems() {
  const ticket=(state.requests.workItems??0)+1;state.requests.workItems=ticket;
  $('#tasks-list').setAttribute('aria-busy','true');
  const params=new URLSearchParams({limit:PAGE_SIZE,offset:state.offsets.tasks??0});
  for(const [name,id] of [['mode','work-mode'],['source_type','work-source'],['status','task-status'],['project_key','work-project'],['q','work-query'],['sensitivity','work-sensitivity']]) {
    const value=$('#'+id).value;if(value)params.set(name,value);
  }
  let work;
  try {work=(await api('/api/v1/dashboard/work-items?'+params)).work_items;}
  finally {if(state.requests.workItems===ticket)$('#tasks-list').removeAttribute('aria-busy');}
  if(state.requests.workItems!==ticket)return;
  state.workItems=work.items.flatMap(g=>g.members);
  const ownerMode=$('#work-mode').value==='owner',laneCounts=work.owner_lane_counts;
  $('#work-count').textContent=ownerMode&&laneCounts?.decision?' '+laneCounts.decision:'';
  for(const tab of document.querySelectorAll('[data-work-mode]'))tab.setAttribute('aria-pressed',String(tab.dataset.workMode===$('#work-mode').value));
  const coverage=$('#work-coverage');coverage.replaceChildren();
  if(ownerMode){
    const summary=el('div',{className:'work-owner-summary'});
    if(laneCounts){
      summary.append(el('strong',{text:laneCounts.decision?'あなたにしか決められないこと：'+laneCounts.decision+'件':'今回の表示範囲に、先に決める方針・選択はありません。'}));
      summary.append(el('p',{text:'AI側で根拠の確認が必要：'+laneCounts.check_evidence+'件 / 参考・作業：'+laneCounts.backlog+'件。この件数は承認依頼ではありません。'}));
    }else summary.append(el('p',{text:'すべてを今日決める必要はありません。'}));
    coverage.append(summary);
  }
  const diagnostics=ownerMode?el('details',{className:'work-coverage-details'}):coverage;
  if(ownerMode){diagnostics.append(el('summary',{text:'集計とGitHubの取得状況'}));coverage.append(diagnostics);}
  if($('#work-mode').value==='application')coverage.append(el('p',{text:'本人の判断は完了しています。既存情報も更新したい場合だけ反映してください。日次整理の状態はイベントで確認できます。'}));
  if($('#work-mode').value==='history')coverage.append(el('p',{text:'判断済み・完了した記録です。承認内容の日次整理や任意の反映が完了したことを意味しません。'}));
  diagnostics.append(el('p',{text:'対象: '+work.scope.join(', ')+' · '+work.total_groups+'案件 / '+work.total_items+'元項目'}));
  diagnostics.append(el('p',{text:Object.entries(work.counts).map(([k,v])=>(statusLabels[k]||k)+': '+v).join(' / ')}));
  for(const repo of work.coverage.find(c=>c.source_type==='github_issue').repositories)diagnostics.append(el('p',{className:repo.stale||repo.status!=='complete'?'work-warning':'muted',
    text:repo.repository+' · '+repo.status+' · 最終全件取得 '+fmtTime(repo.last_success_at)+(!repo.latest_verified?' · 最新状態未確認':' · 一覧は取得時の状態')+(repo.stale?' · 未取得 / 2時間超の古い情報':'')+(repo.error_code?' · '+repo.error_code:'')+' · Issueを開くと正本を直接確認'}));
  const number=el('input',{type:'number',min:1,placeholder:'GitHub Issue番号','aria-label':'GitHub Issue番号'}),direct=el('button',{type:'button',text:'Issueを直接確認'}),directForm=el('form',{className:'filters'});
  directForm.append(number,direct);directForm.addEventListener('submit',e=>e.preventDefault());
  direct.addEventListener('click',()=>{if(!/^[1-9][0-9]*$/.test(number.value))return;openWorkItem({number:number.value,repository:work.scope[0],source_id:null,detail_ref:{kind:'external',url:'https://github.com/'+work.scope[0]+'/issues/'+number.value},related_sources:[]});});diagnostics.append(directForm);
  const list=$('#tasks-list');list.replaceChildren();
  let lastOwnerLane=null;
  for(const group of work.items) {
    if(ownerMode&&group.owner_lane&&group.owner_lane!==lastOwnerLane){
      lastOwnerLane=group.owner_lane;
      list.append(el('h3',{className:'work-owner-lane',text:ownerWorkLabels[lastOwnerLane]+'（'+laneCounts[lastOwnerLane]+'件）'}));
    }
    const box=el('section',{className:'work-group'});
    if(group.members.length>1)box.append(el('strong',{text:'同じ案件 · '+group.members.length+'出典'+(group.state_mismatch?' · 状態不一致':'' )}));
    for(const item of group.members) {
      box.append(workRow(item,ownerMode));
    }
    list.append(box);
  }
  if(!work.items.length)list.append(empty('該当する対応事項はありません。取得状態は上で確認できます。'));
  const pager=$('#work-pager');pager.replaceChildren();
  renderPager(pager,work.page.offset,work.items.length+(work.page.has_more?1:0),PAGE_SIZE,d=>{state.offsets.tasks=Math.max(0,work.page.offset+d*PAGE_SIZE);loadTasks().catch(showError);});
  if(state.restoreWorkOnLoad&&currentView()==='tasks'&&!parseDashboardRoute(location.hash).selection){state.restoreWorkOnLoad=false;restoreWorkPosition();}
  const {notices}=await api('/api/v1/dashboard/notices');
  if(state.requests.workItems!==ticket)return;
  const short=$('#work-notices');short.replaceChildren();
  for(const n of notices)short.append(el('p',{text:'関連の候補: '+n.title+' · '+n.evidence_basis+' · '+fmtTime(n.created_at)}));
}

function openWorkItem(item) {
  if(item.source_type!=='inspection'&&item.source_id&&selectDetailRoute(item.source_type,item.source_id,item.number))return;
  const handlers={tasks:openTask,events:openEvent,knowledge:openKnowledge,insights:openInsight};
  if(handlers[item.detail_ref.kind])return handlers[item.detail_ref.kind](item.source_id).catch(showError);
  if(item.detail_ref.kind==='inspection'){location.hash='#inspection';return;}
  const link=el('a',{text:'GitHubの元Issueを開く'});link.href=item.detail_ref.url;link.target='_blank';link.rel='noopener noreferrer';
  const current=el('div',{className:'stack'});current.append(el('p',{text:'GitHubの正本を確認中…'}));
  showDetail({kicker:'GitHub Issue',title:item.title||'Issue #'+item.number,sections:[['現在の正本',current],['詳細',link],...(item.source_id?[['前回の一覧取得',kvList([['実ID',item.source_id],['取得時の状態',item.status],['最終取得',fmtTime(item.freshness?.last_success_at)]]),],['関連付け',workLinkEditor(item)]]:[])],ref:item.source_id?{type:'github_issue',id:item.source_id}:null});
  const params=new URLSearchParams({number:item.number});if(item.source_id)params.set('expected_issue_id',item.source_id);
  api('/api/v1/dashboard/github-issue?'+params).then(read=>{
    current.replaceChildren(kvList([['実ID',read.issue.source_id],['タイトル',read.issue.title],['状態',read.issue.status==='open'?'未クローズ':'クローズ済み'],['正本の確認時刻',fmtTime(read.freshness.checked_at)]]));
  }).catch(()=>current.replaceChildren(el('p',{className:'work-warning',text:'最新状態未確認。取得できませんでした。元Issueで確認してください。'})));
}

async function workPost(path,input) {
  const response=await fetch('/api/v1/dashboard/'+path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
  const result=await response.json();if(!response.ok||!result.ok)throw new Error(result.error?.message||'保存失敗。自動再送せず再表示してください。');return result;
}

function workLinkEditor(item) {
  const box=el('div',{className:'stack'}),taskId=el('input',{placeholder:'同じ案件のTask ID','aria-label':'関連Task ID'}),basis=el('textarea',{rows:2,maxlength:800,placeholder:'同じ案件と確認した根拠'});
  const save=el('button',{type:'button',text:'同じ案件として関連付け'});
  save.addEventListener('click',async()=>{save.disabled=true;const id='work-link:'+crypto.randomUUID();try {
    await workPost('work-links',{request_id:id,link_id:id,expected_version:0,left_type:'task',left_id:taskId.value.trim(),right_type:item.source_type,right_id:item.source_id,relation:'same_case',active:true,basis:basis.value.trim()});
    await loadOverview();await loadTasks();$('#detail-dialog').close();
  }catch(e){showError(e);box.append(el('p',{text:'保存確認ID: '+id}));}finally{save.disabled=false;}});
  box.append(taskId,basis,save);
  for(const ref of item.related_sources.filter(r=>r.link_id)) {
    const remove=el('button',{type:'button',className:'secondary',text:'関連を解除: '+ref.key});
    remove.addEventListener('click',async()=>{remove.disabled=true;try {
      const [type,...ids]=ref.key.split(':');
      // Endpoint order remains identical to the creation form above.
      await workPost('work-links',{request_id:'unlink:'+crypto.randomUUID(),link_id:ref.link_id,expected_version:ref.version,left_type:type,left_id:ids.join(':'),right_type:item.source_type,right_id:item.source_id,relation:ref.relation,active:false,basis:'本人が関連付けを解除'});
      await loadOverview();await loadTasks();$('#detail-dialog').close();
    }catch(e){showError(e);remove.disabled=false;}});box.append(remove);
  }
  return box;
}

async function taskSituationEditor(task,read) {
  const latest=read.history[0],box=el('div',{className:'stack task-report'});
  box.append(kvList([['現在の状態',statusLabels[read.current.status]||read.current.status],['現在地',read.current.current_state||'現況の記録なし'],['次の1手',read.current.next_step||(read.current.actionable?'次の1手は未記録':'このTaskの次作業なし')]]));
  if(read.task.version!==task.version){box.append(el('p',{text:'Taskが更新されています。詳細を再表示してから保存してください。'}));return box;}
  if(latest?.stale)box.append(el('p',{text:'以前の現況は履歴に残っています。現在のTask版では再確認が必要です。'}));
  const labels={continue:'継続して監視',complete:'完了',complete_and_monitor:'完了して次回も確認'};
  if(latest?.report){
    box.append(el('p',{text:'前回の報告：'+labels[latest.report.outcome]+(latest.report.monitoring_target?' · 次回確認：'+latest.report.monitoring_target:'')}));
    if(latest.report.follow_up_task_id){const link=el('a',{text:'次回確認の項目を開く'});link.href=dashboardRoute('task',latest.report.follow_up_task_id);box.append(link);}
  }
  const editable=['open','in_progress','blocked','deferred','done'].includes(task.status);
  if(editable){
    const reportLabel=el('label',{text:'現状の報告'}),report=el('textarea',{rows:3,maxlength:2000,placeholder:'例：インストールが終わり、起動できることを確認した','aria-label':'現状の報告'});
    report.value=read.current.current_state??'';reportLabel.append(report);
    const choices=el('fieldset'),legend=el('legend',{text:'このあとどうするか'});choices.append(legend);
    const radios=[];
    for(const [value,label] of Object.entries(labels)){
      const row=el('label',{className:'task-report-choice'}),radio=el('input',{type:'radio','aria-label':label});
      radio.name='task-report-'+task.task_id;radio.value=value;radio.checked=value===(task.status==='done'?'complete':'continue');
      radio.disabled=value==='continue'?task.status==='done':!['open','in_progress','done'].includes(task.status);
      row.append(radio,el('span',{text:label}));choices.append(row);radios.push(radio);
    }
    const targetLabel=el('label',{text:'次回も確認する対象'}),target=el('textarea',{rows:2,maxlength:800,placeholder:'例：通常の操作で不具合が出ないか','aria-label':'次回も確認する対象'});
    targetLabel.append(target);targetLabel.hidden=true;
    const guidance=el('p',{className:'muted'}),feedback=el('p');feedback.setAttribute('role','status');
    const selection=()=>radios.find(r=>r.checked).value;
    const update=()=>{const mode=selection();targetLabel.hidden=mode!=='complete_and_monitor';guidance.textContent=mode==='continue'?'この作業を未完了のまま、Daily Intelligenceの定期確認を続けます。':mode==='complete'?(task.status==='done'?'この作業は完了済みです。次回確認の項目は、その項目で完了してください。':'この報告をもって作業の完了を確認し、監視を終えます。'):'この報告をもって作業の完了を確認し、指定した対象をDaily Intelligenceで次回も確認します。';};
    for(const radio of radios)radio.addEventListener('change',update);update();
    if(['blocked','deferred'].includes(task.status))box.append(el('p',{text:'この作業は停止・保留中です。完了する場合は先に作業を再開してください。'}));
    const save=el('button',{type:'button',text:'報告を保存'}),reload=el('button',{type:'button',className:'secondary',text:'保存された状態と履歴を確認'});reload.hidden=true;
    reload.addEventListener('click',()=>openTask(task.task_id).catch(showError));
    save.addEventListener('click',async()=>{
      const outcome=selection();
      if(!report.value.trim()){feedback.textContent='現状を入力してください。';report.focus();return;}
      if(outcome==='complete_and_monitor'&&!target.value.trim()){feedback.textContent='次回も確認する対象を入力してください。';target.focus();return;}
      save.disabled=true;report.disabled=true;target.disabled=true;for(const radio of radios)radio.disabled=true;feedback.textContent='保存しています…';
      let saved=false;
      try{
        await workPost('task-report',{request_id:'report:'+crypto.randomUUID(),task_id:task.task_id,expected_task_version:read.task.version,expected_status:read.task.status,expected_version:latest?.version??0,
          report:report.value,outcome,...(outcome==='complete_and_monitor'?{monitoring_target:target.value.trim()}:{})});
        saved=true;feedback.textContent='報告を保存しました。';
        await loadOverview();await loadTasks();await openTask(task.task_id);
      }catch(e){
        showError(e);feedback.textContent=saved?'報告は保存済みですが、画面を更新できませんでした。保存された状態と履歴を確認してください。':'保存を確認できませんでした。入力はこの画面に残しています。状態と履歴を確認してから操作してください。';
        reload.hidden=false;
      }
    });
    box.append(reportLabel,choices,targetLabel,guidance,save,feedback,reload,el('p',{className:'muted',text:'定期確認では、読み取れる情報で結果を報告します。確認できない場合は未確認とお知らせします。GitHub Issueの状態は別に管理されます。'}));
  }
  if(read.outbox.length)box.append(el('p',{className:'muted',text:'GitHubへの反映待ち・履歴があります。点検から確認できます。'}));
  if(read.history.length){
    const history=el('details'),summary=el('summary',{text:'報告の履歴'});history.append(summary);
    for(const row of read.history)history.append(kvList([['報告日時',fmtTime(row.created_at)],['現状',row.current_state],['報告後の扱い',row.report?labels[row.report.outcome]:'以前の現況記録'],['次回の確認',row.report?.monitoring_target??row.next_step]]));
    box.append(history);
  }
  return box;
}

async function loadInsights() {
  const params = new URLSearchParams();
  const type = $("#insight-type").value;
  const status = $("#insight-status").value;
  if (type) params.set("type", type);
  if (status) params.set("status", status);
  const insights = await loadPage("insights", params, loadInsights);
  if (!insights) return;
  const list = $("#insights-list");
  list.replaceChildren();
  if (!insights.length) return list.append(empty());
  for (const insight of insights) {
    list.append(listButton({
      title: insight.title,
      body: insight.statement,
      meta: [insight.type, insight.confidence, insight.judgment_state?'判断：'+(statusLabels[insight.judgment_state]||insight.judgment_state):null, fmtTime(insight.updated_at)],
      status: insight.status,
      onClick: () => openInsight(insight.insight_id)
    }));
  }
}

async function openTask(id) {
  if(selectDetailRoute('task',id))return;
  const contextRequest = ++state.contextRequest;
  const data = await api(`/api/v1/dashboard/tasks/${encodeURIComponent(id)}?mode=${state.contextMode}`);
  const { detail } = data;
  const task = detail.task;
  const sections = [
    ["State", kvList([
      ["ID", task.task_id],
      ["project", task.project_key || "—"],
      ["status", task.status],
      ["due", fmtTime(task.due_at)],
      ["deferred", fmtTime(task.deferred_until)],
      ["sensitivity", task.sensitivity],
      ["version", task.version],
      ["updated", fmtTime(task.updated_at)]
    ])]
  ];

  if (task.description) sections.push(["作成時の内容・条件", el("p", { text: task.description })]);

  sections.push([
    "Origin event",
    detail.origin_event
      ? linkedList(
          [detail.origin_event],
          "summary",
          "event_id",
          (event) => openEvent(event.event_id)
        )
      : empty()
  ]);
  sections.push(["Relations", linkedList(detail.relations, "relation_type", "relation_id")]);

  const contextSections = await taskContextSections(task,data.packet);
  if(data.situation)contextSections.push(['現状の報告',await taskSituationEditor(task,data.situation)]);
  if (contextRequest !== state.contextRequest) return;
  const visibleSections = state.contextMode === 'low_load' && contextSections.length
    ? [...contextSections, ['必要な状態', kvList([['状態', statusLabels[task.status] || task.status], ['期限', fmtTime(task.due_at)], ['確認待ち期限', fmtTime(task.deferred_until)]])]]
    : [...contextSections, ...sections];
  showDetail({ kicker: 'タスク · '+(statusLabels[task.status]||task.status), title: task.title, sections: visibleSections,ref:{type:'task',id} });
}

function memoryReviewPanel(relatedAvailable) {
  const panel = el('details');
  panel.append(el('summary', { text: '話題メモ・記憶の差分点検' }));
  const form = el('form', { className: 'stack' });
  const option = (value, text) => {
    const node = el('option', {text});
    node.value = value;
    return node;
  };
  const mode = el('select');
  mode.append(option('topic_brief','話題の要点を見る'), option('dreaming_review','記憶の変更を点検する'));
  const input = el('input', { maxlength:200 });
  input.required = true;
  const modeLabel = el('label', { text: '読み取りの種類 ' });
  modeLabel.append(mode);
  const label = el('label', { text: '話題またはKnowledge ID ' });
  label.append(input);
  const trigger = el('select');
  for (const [value, text] of [['revised','改訂'],['explicit_correction','明示的な訂正'],['new_record','新規'],['retrieval_miss','検索の取りこぼし']]) {
    trigger.append(option(value,text));
  }
  const reason = el('label', { text: '点検のきっかけ ' });
  reason.append(trigger);
  reason.hidden = true;
  mode.addEventListener('change', () => { reason.hidden = mode.value !== 'dreaming_review'; });
  const submit = el('button', { type: 'submit', text: '読み取り専用で確認' });
  const result = el('div', { className: 'stack' });
  result.setAttribute('aria-live','polite');
  form.append(modeLabel, label, reason, submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const selected = mode.value;
    const term = input.value.trim();
    if (!term) return;
    const isId = term.startsWith('knowledge:');
    if (selected === 'dreaming_review' && !isId) {
      result.textContent = '差分点検では、対象となるKnowledge IDを入力してください。';
      return;
    }
    const params = new URLSearchParams({target_type:'knowledge', memory_view:selected, mode:'low_load'});
    params.set(isId ? 'target_id' : 'query', term);
    if (selected === 'dreaming_review') {
      params.set('review_trigger', trigger.value);
      if (relatedAvailable) params.set('related', 'one_hop');
    }
    submit.disabled = true;
    result.textContent = '確認中…';
    try {
      const { packet } = await api('/api/v1/context/packet?' + params.toString());
      result.replaceChildren();
      if (packet.review) {
        const review = packet.review;
        const names = { possible_contradiction:'反証の候補',check_stale_interpretation:'古い解釈を要確認',
          review_existing_link:'既存の関係を再確認',compare_search_match:'語句から見つけた比較候補' };
        result.append(el('p', { text: review.state === 'trigger_not_evidenced'
          ? '指定したきっかけを根拠で確認できませんでした。' : '点検の手がかりです。確定や保存はしていません。' }));
        for (const lead of review.candidates) result.append(el('p', {
          text: names[lead.kind] + '：' + (lead.evidence_event_id ?? lead.knowledge_id)
        }));
        if (review.impact) {
          result.append(el('h4', {text:'訂正が波及する可能性のある記録'}));
          result.append(el('p', {text: review.impact.items.length
            ? '根拠つきの依存だけを追いました。誤りが確定したわけではありません。'
            : '確認した範囲では依存先は見つかりませんでした。未記録の依存や範囲外は未確認です。'}));
          const titles = new Map([[review.focal_id,packet.items[0]?.title]]);
          for (const item of review.impact.items) {
            titles.set(item.target_id,item.title);
            const open = el('button',{type:'button',text:item.title + '（原記録）'});
            open.addEventListener('click',()=> (item.target_type === 'task' ? openTask(item.target_id) : openKnowledge(item.target_id)).catch(showError));
            const evidence = el('button',{type:'button',text:'依存の出典：' + item.evidence_event_id});
            evidence.addEventListener('click',()=>openEvent(item.evidence_event_id).catch(showError));
            const impactBox = el('div',{className:'stack'});
            impactBox.append(open,el('p',{text:
              `${item.depth}段目 · 根拠「${titles.get(item.premise_id) ?? item.premise_id}」を見直し、${item.target_type === 'task' ? '対応を変える必要があるか' : '結論が今も成り立つか'}を確認。${item.changed_after_correction ? ' 訂正後の更新あり（対応済みかは未確認）。' : ''}`}),evidence);
            result.append(impactBox);
          }
        }
      }
      for (const item of packet.items) {
        const box = el('div', { className:'stack' });
        const open = el('button',{type:'button',text:item.title + '（原記録）'});
        open.addEventListener('click', () => openKnowledge(item.knowledge_id).catch(showError));
        box.append(open, el('p',{text:item.excerpt + (item.excerpt_truncated ? '…' : '')}),
          el('p',{text:`版 ${item.version} · ${statusLabels[item.status] ?? item.status} · ${item.valid_from ?? '開始不明'} ～ ${item.valid_to ?? '終了未指定'}`}));
        for (const source of item.evidence) {
          const evidence = el('button',{type:'button',text:(source.relation === 'contradicts' ? '反証' : '出典') + '：' + source.event_id});
          evidence.addEventListener('click', () => openEvent(source.event_id).catch(showError));
          box.append(evidence);
        }
        result.append(box);
      }
      if (!packet.items.length || packet.bounds.has_more) result.append(el('p',{text:packet.items.length
        ? '一部のみ表示。必要なら対象を絞ってください。' : '一致する閲覧可能な記録がありません。'}));
    } catch {
      result.textContent = '読み取れませんでした。対象ID、権限、または機能の設定を確認してください。';
    } finally { submit.disabled = false; }
  });
  panel.append(form,result);
  return panel;
}

async function loadContextOverview() {
  if (!state.overview) await loadOverview();
  const panel = $('#context-panel');
  panel.hidden = !state.overview.cognitive_support_enabled;
  if (panel.hidden) return;
  const { expansion } = await api('/api/v1/context/expansion');
  const memory = $('#context-memory-review');
  memory.replaceChildren(...(expansion.memory_review_enabled ? [memoryReviewPanel(expansion.memory_review_related_enabled)] : []));
  $('#context-summary').replaceChildren(kvList([
    ['保存後の整理待ち', `${expansion.backlog.pending}件`],
    ['最も古い整理待ち', fmtTime(expansion.backlog.oldest_pending)],
    ['直近の整理', expansion.last_review ? statusLabels[expansion.last_review.status] || expansion.last_review.status : '記録なし']
  ]));
  $('#context-expansion').replaceChildren(el('p', { text: '現在はWorkers＋D1＋Observability。追加製品は具体的な不足が確認できた時だけ導入します。' }));
  const reasons = {
    Workflows: '途中待ち・再開・再試行が現行方式で不足した時',
    Queues: 'イベント流入や待ち時間が日次処理能力を超えた時',
    Vectorize: '既存検索で類似案件や異分野の接続を拾えない時',
    R2: '画像・音声・PDFなどの本体保存が必要になった時'
  };
  for (const candidate of expansion.candidates) $('#context-expansion').append(el('p', { text: `${candidate.product}：保留 — ${reasons[candidate.product]}` }));
}

async function taskContextSections(task,packet) {
  if (!state.overview?.cognitive_support_enabled) return [];
  const box = el('div', { className: 'stack' });
  if(packet.current)box.append(kvList([['Taskの現在状態',statusLabels[packet.current.status]||packet.current.status],['現在地',packet.current.current_state||'現況の記録なし'],['次の1手',packet.current.next_step||(packet.current.actionable?'次の1手は未記録':'このTaskの次作業なし')]]));
  if(packet.current?.resume_note)box.append(el('p',{text:'保存した再開メモ（'+packet.current.resume_note.evidence_basis+'）: '+packet.current.resume_note.current_state}));
  if (packet.capsule) {
    box.append(kvList([
      ['保存時の目標', packet.capsule.goal], ['再開条件の未解決点', packet.capsule.unresolved.join(' / ') || '記録なし']
    ]));
  } else {
    if (packet.next_step) box.append(kvList([['次の1手', packet.next_step]]));
    box.append(empty(packet.omitted.capsule
      ? '再開情報の詳細は今回の表示範囲から省略しています。必要な内容は元の情報で確認してください。'
      : '現在地は現況欄から保存できます。再開条件の履歴はまだありません。'));
  }
  if (packet.capsule_state.status === 'stale') box.append(el('p', { text: '参照先が更新されています。再開前に変わった箇所を確認してください。' }));
  for (const condition of packet.capsule_state.requires_confirmation) box.append(el('p', { text: `再確認条件：${condition}` }));
  if (packet.wip.exceeded) box.append(el('p', { text: `進行中は${packet.wip.active}件です（目安${packet.wip.limit}件）。今の案件を区切ってから次へ進むことを検討してください。` }));
  for (const decision of packet.decisions) box.append(el('p', { text: `${decision.title || '以前の判断'}：${decision.gate === 'reuse' ? '前提確認済み・再利用可能' : decision.gate === 'review_required' ? '前提の再確認が必要' : '前提未確認'}` }));
  for (const decision of packet.decisions) {
    if (decision.statement) box.append(el('p', { text: `以前の判断：${decision.statement}${decision.statement_truncated ? '（一部省略。全文は元の判断で確認）' : ''}` }));
    for (const condition of decision.conditions) box.append(el('p', { text: `判断の前提：${condition.key} = ${condition.value}` }));
    for (const condition of decision.reopen_conditions) box.append(el('p', { text: `判断の再検討条件：${condition}` }));
  }
  if (Object.values(packet.omitted).some(Boolean) || Object.values(packet.bounds).some(Boolean)) box.append(el('p', { text: '表示量を絞っています。必要な情報は通常モードや元のタスク・イベントで確認できます。' }));
  const toggle = el('button', { type: 'button', className: 'secondary', text: state.contextMode === 'low_load' ? '通常表示に戻す' : '次の1手に絞る' });
  toggle.addEventListener('click', () => {
    state.contextMode = state.contextMode === 'low_load' ? 'normal' : 'low_load';
    $('#context-low-load').checked = state.contextMode === 'low_load';
    openTask(task.task_id).catch(showError);
  });
  box.append(toggle);
  const loopBox = packet.open_loops.length
    ? linkedList(packet.open_loops, 'summary', 'event_id', event => openEvent(event.event_id))
    : empty('この案件の未処理・確認待ちはありません');
  const capsule=packet.capsule;
  return [['再開', box], ['確認待ち', loopBox], ['再開条件を保存', capsuleForm(task, capsule,packet.current)]];
}

function capsuleForm(task, capsule, current) {
  const form = el('form', { className: 'stack' });
  const fields = {};
  for (const [key, label, value, max] of [
    ['goal', '目標', capsule?.goal || task.title, 800],
    ['unresolved', '未解決点（1行に1件）', capsule?.unresolved.join('\n') || '', 3208],
    ['invalidation_conditions', '再確認が必要になる条件（1行に1件）', capsule?.invalidation_conditions.join('\n') || '', 3208]
  ]) {
    const field = el('label', { text: label });
    const input = el('textarea'); input.value = value; input.maxLength = max;
    input.required = ['goal', 'current_state', 'next_step'].includes(key);
    input.rows = 2; field.append(input); form.append(field); fields[key] = input;
  }
  const feedback = el('p'); feedback.setAttribute('role', 'status');
  const save = el('button', { type: 'submit', text: '現在地を保存' });
  form.append(save, feedback);
  let attempt = null;
  form.addEventListener('submit', async event => {
    event.preventDefault(); save.disabled = true;
    const lines = key => fields[key].value.split('\n').map(value => value.trim()).filter(Boolean);
    if (!attempt) attempt = {
      request_id: `capsule:${crypto.randomUUID()}`, expected_version: capsule?.version || 0,
      target_type: 'task', target_id: task.task_id,
      goal: fields.goal.value, current_state: current?.current_state??current?.resume_note?.current_state??'Taskの現況メモなし', next_step: current?.next_step??'Taskの次作業なし',
      unresolved: lines('unresolved'), invalidation_conditions: lines('invalidation_conditions'),
      references: capsule?.references || [], decision_checks: capsule?.decision_checks || [],
      evidence_basis: 'user_authored', sensitivity: capsule?.sensitivity || task.sensitivity
    };
    Object.values(fields).forEach(field => { field.disabled = true; });
    try {
      const response = await fetch('/api/v1/context/capsule', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(attempt) });
      const body = await response.json();
      if (!response.ok || !body.saved) {
        if (response.status >= 400 && response.status < 500) {
          attempt = null; Object.values(fields).forEach(field => { field.disabled = false; });
        }
        throw new Error(response.status === 409 ? '保存情報や参照先が更新されています。タスクを開き直してから保存してください。' : body.error?.message || '保存できませんでした');
      }
      feedback.textContent = '保存しました。履歴を残しているので、安心して別の作業へ移れます。';
      save.textContent = '保存済み';
      await openTask(task.task_id);
    } catch (error) {
      feedback.textContent = `${error.message}。通信結果が不明な時は同じ内容で再試行します。`;
      save.disabled = false;
    }
  });
  return form;
}

async function openInsight(id) {
  if(selectDetailRoute('insight',id))return;
  const { detail } = await api(`/api/v1/dashboard/insights/${encodeURIComponent(id)}`);
  const insight = detail.insight;
  const sections = [
    ["State", kvList([
      ["ID", insight.insight_id],
      ["type", insight.type],
      ["status", insight.status],
      ["confidence", insight.confidence],
      ["sensitivity", insight.sensitivity],
      ["version", insight.version],
      ["updated", fmtTime(insight.updated_at)]
    ])],
    ["Statement", el("p", { text: insight.statement })],
    ["Sources", linkedList(
      detail.sources,
      "summary",
      "event_id",
      (event) => openEvent(event.event_id)
    )],
    ["Relations", linkedList(detail.relations, "relation_type", "relation_id")]
  ];

  if(state.overview?.work_items_enabled)sections.push(['本人の判断',await insightJudgmentEditor(id,insight)]);
  showDetail({ kicker: '気づき · '+(statusLabels[insight.status]||insight.status), title: insight.title, sections,ref:{type:'insight',id} });
}

async function insightJudgmentEditor(id,shown=null) {
  const {review}=await api('/api/v1/dashboard/owner-review?'+new URLSearchParams({source_type:'insight',source_id:id}));
  const box=el('div',{className:'stack owner-review'});
  if(shown&&['insight_id','version','status','title','statement'].some(k=>shown[k]!==review.item[k])){
    box.append(el('p',{text:'表示後に内容または状態が変わりました。最新の詳細と履歴を再表示してから判断してください。'}));
    const reload=el('button',{type:'button',className:'secondary',text:'最新の判断と履歴を再表示'});reload.addEventListener('click',()=>openInsight(id).catch(showError));box.append(reload);return box;
  }
  box.append(el('p',{text:'現在の判断：'+(statusLabels[review.judgment_state]||review.judgment_state)}),
    el('p',{text:'未判断と保留は判断待ちに残ります。「今は実施しない」は履歴を残して候補から外します。「検討を進める」は内容の確定や技術採用を意味しません。'}));
  const choices={defer:'保留',dismiss:'今は実施しない',accept:'検討を進める',try:'試した',useful:'役立った',not_useful:'役立たなかった',implement:'実施済み',archive:'保管',reconsider:'未判断に戻す'};
  const decision=el('select',{'aria-label':'気づきの判断'});
  for(const [value,label] of [['','判断を選択'],...Object.entries(choices)]){const option=el('option',{text:label});option.value=value;decision.append(option);}decision.value='';
  const reason=el('textarea',{rows:3,maxlength:1000,'aria-label':'判断理由',placeholder:'判断の理由。再検討の条件があれば併記してください。'});
  const feedback=el('p',{role:'status','aria-live':'polite'}),save=el('button',{type:'button',text:'判断を保存'});
  feedback.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
  const reopen=()=>{const button=el('button',{type:'button',className:'secondary',text:'最新の判断と履歴を再表示'});button.addEventListener('click',()=>openInsight(id).catch(showError));box.append(button);};
  save.addEventListener('click',async()=>{
    if(!decision.value||!reason.value.trim()){feedback.textContent='判断と理由を入力してください。';return;}
    const request='insight-judgment:'+crypto.randomUUID();save.disabled=true;let saved=false;
    try{
      const result=await workPost('insight-judgment',{request_id:request,insight_id:id,expected_version:review.item.version,expected_revision:review.revision,expected_status:review.item.status,decision:decision.value,reason:reason.value.trim()});
      saved=true;feedback.textContent=`保存済み：${statusLabels[result.readback.judgment_state]||result.readback.judgment_state} · 版 ${result.readback.item.version} · 確認用ID：${result.request_id}`;reopen();
      await loadOverview();const refresh={tasks:loadTasks,insights:loadInsights}[currentView()];if(refresh)await refresh();await openInsight(id);
    }catch(error){feedback.textContent=(saved?'判断は保存済みですが、一覧を更新できませんでした。':'保存結果を確認できません。再表示して履歴を確認してください。')+' 確認用ID：'+request;if(!saved)reopen();showError(error);}
  });
  box.append(decision,reason,el('p',{className:'muted',text:'「試した」「役立った」「実施済み」は、本人が実際の結果を確認した場合に選んでください。自動で実施・採用する操作はありません。'}),save,feedback);
  for(const entry of review.history)box.append(el('div',{className:'owner-review-history',text:`${choices[entry.decision]||entry.decision} · ${fmtTime(entry.created_at)} · ${entry.reason} · 版 ${entry.before.version} → ${entry.after.version} · ${entry.before.status} → ${entry.after.status} · 確認用ID：${entry.request_id}`}));
  return box;
}

async function loadPage(kind, params, reload) {
  const offset = state.offsets[kind] || 0;
  const ticket = (state.requests[kind] || 0) + 1;
  state.requests[kind] = ticket;
  params.set("limit", PAGE_SIZE + 1);
  params.set("offset", offset);
  const list = $("#" + kind + "-list");
  list.setAttribute("aria-busy", "true");
  let rows;
  try { rows = (await api("/api/v1/dashboard/" + kind + "?" + params))[kind]; }
  finally { if (state.requests[kind] === ticket) list.removeAttribute("aria-busy"); }
  if (state.requests[kind] !== ticket) return null;
  let pager = $("#" + kind + "-pager");
  if (!pager) { pager = el("div"); pager.id = kind + "-pager"; list.after(pager); }
  renderPager(pager, offset, rows.length, PAGE_SIZE, direction => {
    state.offsets[kind] = Math.max(0, offset + direction * PAGE_SIZE);
    reload().catch(showError);
  });
  return rows.slice(0, PAGE_SIZE);
}

function renderPager(container, offset, count, size, change) {
  const line = el("div", { className: "pager" });
  const previous = el("button", { className: "secondary", type: "button", text: "← 前へ" });
  previous.disabled = offset === 0;
  const next = el("button", { className: "secondary", type: "button", text: "次へ →" });
  next.disabled = count <= size;
  previous.addEventListener("click", () => { previous.disabled = true; next.disabled = true; change(-1); });
  next.addEventListener("click", () => { previous.disabled = true; next.disabled = true; change(1); });
  line.append(previous, el("span", { text: count ? (offset + 1) + "–" + (offset + Math.min(size, count)) + "件" : "0件" }), next);
  container.replaceChildren(line);
}

async function loadRuns() {
  const [runs, health, overviewPayload, readiness] = await Promise.all([
    loadPage("runs", new URLSearchParams(), loadRuns),
    api("/api/v1/system/health"), api("/api/v1/dashboard/overview"), systemReadiness()
  ]);
  if (!runs) return;
  state.health = health;
  state.overview = overviewPayload.overview;
  state.readiness = readiness;
  const latest = state.overview.daily_review;
  const summary = $("#runs-summary");
  summary.replaceChildren();
  for (const [label, value] of [
    ["直近の記録（設定タイムゾーン）", fmtTime(latest.completed_at)],
    ["直近バッチの結果", statusLabels[latest.status] || latest.status],
    ["定期の予定日時", latest.scheduled_for ? fmtTime(latest.scheduled_for) : "未記録"]
  ]) {
    const item = el("div"); item.append(el("span", { text: label }), el("strong", { text: value })); summary.append(item);
  }
  const badge = $("#system-badge");
  badge.textContent = readiness.ready ? "正常" : "要確認";
  badge.dataset.state = readiness.ready ? "ok" : "attention";
  $("#health-detail").replaceChildren(kvList([
    ["サービスの稼働判定", readiness.ready ? "正常" : "要確認"],
    ["確認事項", readiness.reasons?.join(" / ") || "なし"],
    ["データベース", health.database?.ok ? "正常" : "エラー"],
    ["応答時間", health.database?.latency_ms !== undefined ? health.database.latency_ms + "ms" : "—"],
    ["Schema", health.schema_version],
    ["接続点検の一日上限", health.connection_policy?.daily_limit ? health.connection_policy.daily_limit+"件" : "未取得"],
    ["ChatGPT接続", statusLabels[state.overview.components.mcp.status] || state.overview.components.mcp.status],
    ["バックアップ", statusLabels[state.overview.components.backup.status] || state.overview.components.backup.status],
    ["直近バッチ記録の鮮度", readiness.daily_review?.fresh ? "有効" : "要確認"],
    ["記録の経過", Number.isFinite(readiness.daily_review?.age_hours) ? readiness.daily_review.age_hours.toFixed(1) + "時間" : "—"]
  ]));
  const controls=$("#cron-control-detail");controls.replaceChildren();
  for(const row of cronControlRows(health.runtime_controls)){
    const item=el('div',{className:'inspection-row'});
    item.append(el('strong',{text:row.label}),tag(row.state,row.attention?'attention':''));
    if(row.failures!==undefined)item.append(el('p',{className:'muted',text:`連続失敗：${row.failures}回 / 最後の成功：${fmtTime(row.last_success_at)}`}));
    if(row.help)item.append(el('p',{className:'view-note',text:row.help}));
    controls.append(item);
  }
  const list = $("#runs-list"); list.replaceChildren();
  if (!runs.length) return list.append(empty("実行記録はまだありません"));
  for (const run of runs) {
    const row = el("button", { className: "list-item run-row", type: "button" });
    const time = el("div");
    time.append(el("div", { className: "item-title", text: fmtTime(run.started_at) }), el("small", { text: runOrigin(run) }));
    const result = el("div", { className: "run-result" });
    result.append(tag(run.status, ["failed", "partial", "deferred"].includes(run.status) ? "attention" : run.status === "success" || run.status === "noop" ? "ok" : ""));
    if (run.failure_code) result.append(el("small", { text: run.failure_code }));
    const count = el("div");
    count.append(el("div", { text: run.events_seen + "件" }), el("small", { text: "知識 " + (run.knowledge_created + run.knowledge_updated) + " / タスク " + run.tasks_updated }));
    row.append(time, result, count);
    row.addEventListener("click", () => showDetail({
      kicker: "Daily Intelligence · 設定タイムゾーン", title: fmtTime(run.started_at),
      sections: [["実行の詳細", kvList([
        ["保存結果", run.status==='success'?'保存完了':statusLabels[run.status] || run.status], ["実行元", runOrigin(run)],
        ["予定日時（申告）", fmtTime(run.scheduled_for)], ["保存開始", fmtTime(run.started_at)], ["保存完了", fmtTime(run.completed_at)],
        ["保存処理の時間", runDuration(run)], ["モデル（申告）", run.model || "—"],
        ["対象イベント", run.events_seen], ["知識の新規 / 更新", run.knowledge_created + " / " + run.knowledge_updated],
        ["タスク / 関係 / 気づき", run.tasks_updated + " / " + run.relations_created + " / " + run.insights_created],
        ["要確認", run.needs_review_count], ["エラー", run.failure_code || "なし"], ["Run ID", run.run_id]
      ])]]
    }));
    list.append(row);
  }
}

const inspectionIssueLabels={daily_missing:'日次のつながり点検が未完了',connection_failed:'つながり点検が失敗',connection_stalled:'開始後2時間以上、完了記録なし',long_unreviewed:'30日以上、現行版が未点検',repeated_deferred:'同じ版で3回以上の判断保留'};
const inspectionStateLabels={open:'未確認',acknowledged:'確認済み・未解消',resolved:'解消済み'};
let inspectionOffset=0,inspectionHistoryOffset=0,inspectionTicket=0;

async function loadInspection(){
  const ticket=++inspectionTicket;
  const {inspection:s}=await api('/api/v1/dashboard/inspection?offset='+inspectionOffset+'&history_offset='+inspectionHistoryOffset);
  if(ticket!==inspectionTicket)return;
  const summary=$('#inspection-summary');summary.replaceChildren();
  for(const [label,value] of [['現行版の点検済み',`${s.counts.reviewed} / ${s.counts.total}件`],['未点検',s.counts.unreviewed+'件'],['今日の日次点検',s.counts.reviewed_today+'件'],['今日の一時整理',(s.counts.maintenance_reviewed_today??0)+'件'],['再点検の対象',s.counts.due+'件'],['判断保留',s.counts.deferred+'件'],['通常枠外（版・出典の更新待ち）',(s.counts.parked_deferred??0)+'件'],['最終成功 / 対象なし',fmtTime(s.last_success_at)]]){
    const item=el('div');item.append(el('span',{text:label}),el('strong',{text:value}));summary.append(item);
  }
  $('#inspection-monitor').textContent=`毎朝6時の日次点検を、毎時の監視で確認します。監視の最終確認：${fmtTime(s.monitor.last_checked_at)}。`;
  if(!s.monitor.fresh)$('#inspection-monitor').textContent+=' 監視の記録が2時間以上更新されていません。';
  const issueList=$('#inspection-issues');issueList.replaceChildren();
  const findings=new Map(s.findings.map(f=>[f.issue_id,f]));
  const ids=new Set(s.issues.map(i=>i.issue_id));
  for(const finding of s.findings)if(!ids.has(finding.issue_id)){
    const row=el('div',{className:'inspection-row'});row.append(el('strong',{text:finding.title}),el('p',{className:'muted',text:'現在の状態から検知しました。次の監視で対応履歴に記録されます。'}));issueList.append(row);
  }
  for(const issue of s.issues){
    const row=el('div',{className:'inspection-row'});
    row.append(el('strong',{text:inspectionIssueLabels[issue.code]||issue.code}),el('p',{className:'muted',text:`${inspectionStateLabels[issue.state]} · 検知 ${fmtTime(issue.first_detected_at)}${issue.resolved_at?' · 解消 '+fmtTime(issue.resolved_at):''}`}));
    const detail=issue.detail;
    if(detail.failure_code)row.append(el('p',{text:detail.failure_code}));
    if(detail.count)row.append(el('p',{text:detail.count+'件が対象'}));
    if(detail.expected_at)row.append(el('p',{text:'予定 '+fmtTime(detail.expected_at)+'（未開始または接続前の失敗を含む）'}));
    if(issue.state!=='resolved'){
      if(!findings.has(issue.issue_id))row.append(el('p',{className:'muted',text:'現在の検知条件は消えています。次の監視で解消を記録します。'}));
      const controls=el('div',{className:'inspection-controls'});
      const note=el('textarea',{rows:'2',maxlength:'800','aria-label':'確認・対応メモ',placeholder:'対応内容や次の確認事項を記録'});
      const ack=el('button',{type:'button',className:'secondary',text:'確認済みにする'});
      const save=el('button',{type:'button',className:'secondary',text:'メモを保存'});
      const submit=async(action)=>{
        if(action==='note' && !note.value.trim())return;
        ack.disabled=true;save.disabled=true;
        const attempt={request_id:'inspection-action:'+crypto.randomUUID(),issue_id:issue.issue_id,expected_version:issue.version,action,note:note.value.trim()||'確認しました'};
        try{
          const response=await fetch('/api/v1/dashboard/inspection/actions',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(attempt)});
          const payload=await response.json();if(!response.ok||!payload.ok)throw new Error(payload.error?.message||'保存に失敗しました');
          await loadInspection();
        }catch(error){showError(error);note.insertAdjacentElement('afterend',el('p',{className:'muted',text:'自動再送はしません。更新して履歴を確認してください。確認用ID：'+attempt.request_id}));}
      };
      ack.addEventListener('click',()=>submit('acknowledge'));save.addEventListener('click',()=>submit('note'));
      controls.append(note,ack,save);row.append(controls);
    }
    issueList.append(row);
  }
  if(!s.issues.length&&!s.findings.length)issueList.append(empty('検知中の異常はありません'));
  const knowledge=$('#inspection-knowledge');knowledge.replaceChildren();
  for(const k of s.knowledge)knowledge.append(listButton({title:k.title,body:k.reason||'',meta:[k.current_reviewed?'現行版は点検済み':'現行版は未点検',k.parked_deferred?'通常枠外・根拠の更新待ち':k.outcome==='deferred'?(k.due?'判断保留・再点検対象':'判断保留'):k.due?'再点検対象':'',k.review_day?'最終点検 '+k.review_day:'点検履歴なし'],onClick:()=>openKnowledge(k.knowledge_id)}));
  if(!s.knowledge.length)knowledge.append(empty('未点検・再点検・判断保留の対象はありません'));
  const pager=$('#inspection-pager');pager.replaceChildren();
  renderPager(pager,inspectionOffset,s.knowledge.length+(s.page.has_more?1:0),20,direction=>{inspectionOffset=Math.max(0,inspectionOffset+direction*20);loadInspection().catch(showError);});
  const events=$('#inspection-events');events.replaceChildren();
  for(const event of s.events){const row=el('div',{className:'inspection-row'});row.append(el('strong',{text:fmtTime(event.created_at)+' · '+({started:'開始',success:'点検結果を保存',noop:event.empty_reason==='daily_limit_reached'?'本日の点検枠を消化':'今日の追加点検対象なし',failed:'失敗'}[event.status]||event.status)}),el('p',{className:'muted',text:(event.provenance==='client_report'?'実行元の申告':'サーバーで確認')+' · '+event.reviewed_count+'件'+(event.failure_code?' · '+event.failure_code:'')}));events.append(row);}
  if(!s.events.length)events.append(empty('つながり点検の実行記録はまだありません'));
  const actions=$('#inspection-actions');actions.replaceChildren();
  for(const action of s.actions){const row=el('div',{className:'inspection-row'});row.append(el('strong',{text:fmtTime(action.created_at)+' · '+({detected:'検知',acknowledge:'確認',note:'対応メモ',resolved:'解消',reopened:'再発'}[action.action]||action.action)}),el('p',{text:action.note}),el('small',{className:'muted',text:(inspectionIssueLabels[action.issue_id.replace('inspection:','')]||action.issue_id)+' · '+action.actor}));actions.append(row);}
  if(!s.actions.length)actions.append(empty('確認・対応履歴はまだありません'));
  const historyPager=$('#inspection-history-pager');historyPager.replaceChildren();
  renderPager(historyPager,inspectionHistoryOffset,Math.max(s.events.length,s.actions.length)+(s.history_page.has_more?1:0),30,direction=>{inspectionHistoryOffset=Math.max(0,inspectionHistoryOffset+direction*30);loadInspection().catch(showError);});
}

function getConnectionExplorer() {
  if (state.connectionExplorer) return state.connectionExplorer;
  const explorer = createConnectionExplorer(async (id, signal) => {
    const { graph } = await api('/api/v1/dashboard/connections?' + new URLSearchParams({ knowledge_id: id }),
      { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
    return graph;
  }, () => {
    const snapshot = explorer.snapshot();
    state.connectionView.render(snapshot);
    const id = snapshot.active?.id ?? null;
    if (state.connectionId !== id) {
      state.connectionId = id;
      if (state.connectionIndex) renderConnectionPicker();
    }
  });
  state.connectionView = createConnectionGraphView({ el, statusLabels, explorer, openDetail: openGraphNode, reportError: showError });
  state.connectionExplorer = explorer;
  return explorer;
}

async function loadConnections({ refresh = false } = {}) {
  state.connectionRoot=null;state.connectionKind=null;state.pickerOffset=0;state.connectionProjectsExpanded=false;state.connectionProjectPage=0;
  const explorer = getConnectionExplorer();
  const snapshot = explorer.snapshot();
  const target = state.connectionTarget ?? snapshot.active?.id;
  state.connectionTarget = null;
  state.connectionView.render(snapshot);
  await Promise.all([loadConnectionIndex(), ...(target ? [explorer.center(target, { refresh })] : [])]);
}

async function loadConnectionIndex(anchor=null){
  const ticket=++state.connectionPickerRequest,tree=$('#connection-tree'),status=$('#connection-picker-status');
  const params=new URLSearchParams({offset:state.pickerOffset,limit:20});
  if(state.connectionRoot)params.set('root',state.connectionRoot);
  if(state.connectionKind)params.set('kind',state.connectionKind);
  // Keep the current list height and controls while awaiting the next branch.
  tree.setAttribute('aria-busy','true');status.hidden=false;status.textContent='分類を取得中…';
  try{const {index}=await api('/api/v1/dashboard/connection-index?'+params);
    if(ticket!==state.connectionPickerRequest)return;
    state.connectionIndex=index;renderConnectionPicker(anchor);status.hidden=true;
  }catch(error){if(ticket===state.connectionPickerRequest){const previous=state.connectionIndex;state.connectionRoot=previous?.root??null;state.connectionKind=previous?.kind??null;state.pickerOffset=previous?.page.offset??0;status.hidden=false;status.textContent='分類を取得できません。表示中の項目を選び直すか、更新してください。';}throw error;}
  finally{if(ticket===state.connectionPickerRequest)tree.removeAttribute('aria-busy');}
}

function renderConnectionPicker(anchor=document.activeElement){
  const index=state.connectionIndex,tree=$('#connection-tree'),pager=$('#connection-picker-pager');
  const key=anchor?.dataset.connectionKey;
  const findAnchor=()=>[...tree.querySelectorAll('[data-connection-key]')].find(node=>node.dataset.connectionKey===key);
  const before=key?findAnchor():null,top=before?.getBoundingClientRect().top,restoreFocus=before===document.activeElement;
  const roots=el('ul',{className:'connection-tree'});
  const scroller=el('div',{className:'connection-picker-scroller'});
  scroller.setAttribute('tabindex','0');
  scroller.setAttribute('role','group');
  scroller.setAttribute('aria-label','分野のグラフ。広い場合はスクロールできます');
  const map=el('div',{className:'connection-picker-map'});
  const hub=el('span',{className:'connection-picker-hub'});
  hub.dataset.mapId='all';
  hub.append(el('span',{className:'connection-picker-dot'}),el('strong',{text:'知識全体'}));
  map.append(hub,roots);scroller.append(map);
  let projectPager=null;
  function point(label, key, role, id, parent, picked) {
    const button=el('button',{type:'button',className:'connection-picker-node'});
    button.dataset.connectionKey=key;
    button.dataset.mapId=id;
    button.dataset.mapParent=parent;
    button.dataset.mapRole=role;
    if(picked)button.dataset.mapPicked='true';
    button.title=label;
    button.append(el('span',{className:'connection-picker-dot'}),el('span',{className:'connection-picker-label',text:label}));
    return button;
  }
  function appendRoot(root,parent,isProject=false){
    const id='root:'+root.key,expanded=index.root===root.key;
    const row=el('li');
    const button=point((isProject?root.title.replace(/^案件：/,''):root.title)+' · '+root.count+'件',root.key,isProject?'project':'domain',id,isProject?'projects':'all',expanded);
    button.setAttribute('aria-expanded',String(expanded));row.append(button);parent.append(row);
    button.addEventListener('click',()=>{state.connectionRoot=expanded?null:root.key;state.connectionKind=null;state.pickerOffset=0;loadConnectionIndex(button).catch(showError);});
    if(!expanded)return;
    const branches=el('ul',{className:'connection-picker-branches'});row.append(branches);
    for(const branch of index.branches){
      const leafGroup=el('li'),kindId=id+':'+branch.kind,open=index.kind===branch.kind;
      const select=point((statusLabels[branch.kind]||branch.kind)+' · '+branch.count+'件',root.key+'/'+branch.kind,'kind',kindId,id,open);
      select.setAttribute('aria-expanded',String(open));leafGroup.append(select);branches.append(leafGroup);
      select.addEventListener('click',()=>{state.connectionKind=open?null:branch.kind;state.pickerOffset=0;loadConnectionIndex(select).catch(showError);});
      if(!open)continue;
      const leaves=el('ul',{className:'connection-picker-branches'});leafGroup.append(leaves);
      for(const knowledge of index.knowledge){
        const leaf=el('li'),selected=knowledge.knowledge_id===state.connectionId;
        const choose=point(knowledge.title+' · '+(statusLabels[knowledge.status]||knowledge.status),knowledge.knowledge_id,'knowledge','knowledge:'+knowledge.knowledge_id,kindId,selected);
        choose.setAttribute('aria-pressed',String(selected));
        choose.addEventListener('click',async()=>{
          try{
            await selectConnectionKnowledge(knowledge.knowledge_id);
            if(state.connectionId===knowledge.knowledge_id){
              const graph=$('#connections-graph');
              graph.focus?.({preventScroll:true});graph.scrollIntoView?.({block:'start'});
            }
          }catch(error){showError(error);}
        });leaf.append(choose);leaves.append(leaf);
      }
    }
  }
  const projects=index?.roots.filter(root=>root.key.startsWith('project:'))??[];
  if(projects.length){
    const group=el('li');
    const button=point('案件 · '+projects.length+'案件','projects','domain','projects','all',state.connectionProjectsExpanded);
    button.setAttribute('aria-expanded',String(!!state.connectionProjectsExpanded));group.append(button);roots.append(group);
    button.addEventListener('click',()=>{state.connectionProjectsExpanded=!state.connectionProjectsExpanded;renderConnectionPicker(button);});
    if(state.connectionProjectsExpanded){
      const pageSize=12;
      const page=Math.min(state.connectionProjectPage??0,Math.floor((projects.length-1)/pageSize));
      const start=page*pageSize;
      const children=el('ul',{className:'connection-picker-branches'});group.append(children);
      for(const project of projects.slice(start,start+pageSize))appendRoot(project,children,true);
      if(projects.length>pageSize){
        const nav=el('div',{className:'connection-project-pager'});
        const previous=el('button',{type:'button',className:'secondary',text:'前の案件'});
        const next=el('button',{type:'button',className:'secondary',text:'次の案件'});
        previous.disabled=page===0;next.disabled=start+pageSize>=projects.length;
        const turn=delta=>{
          state.connectionProjectPage=page+delta;
          // Project names are already in the index; turning pages never issues a read.
          renderConnectionPicker(button);
          document.querySelector?.('#connection-tree .connection-project-pager button:not([disabled])')?.focus({preventScroll:true});
        };
        previous.addEventListener('click',()=>turn(-1));
        next.addEventListener('click',()=>turn(1));
        nav.append(previous,el('span',{text:`${start+1}〜${Math.min(projects.length,start+pageSize)} / ${projects.length}件`}),next);
        projectPager=nav;
      }
    }
  }
  for(const root of index?.roots??[])if(!root.key.startsWith('project:'))appendRoot(root,roots);
  const oldScroll=tree.querySelector?.('.connection-picker-scroller');
  const oldWidth=oldScroll?.scrollWidth, oldLeft=oldScroll?.scrollLeft;
  tree.replaceChildren(index?.roots.length?scroller:empty('知識が登録されると、分野・案件から選べます。'));pager.replaceChildren();
  if(projectPager)tree.append(projectPager);
  if(index?.roots.length && typeof document.createElementNS==='function'){
    drawConnectionPickerStems(map);
    scroller.scrollLeft=oldWidth===scroller.scrollWidth
      ?oldLeft:Math.max(0,(scroller.scrollWidth-scroller.clientWidth)/2);
  }

  if(index?.kind&&(!index.root.startsWith('project:')||(state.connectionProjectsExpanded&&projects.slice((state.connectionProjectPage??0)*12,((state.connectionProjectPage??0)+1)*12).some(project=>project.key===index.root))))renderPager(pager,index.page.offset,index.knowledge.length+(index.page.has_more?1:0),20,d=>{state.pickerOffset=Math.max(0,index.page.offset+d*20);loadConnectionIndex().catch(showError);});
  const after=key?findAnchor():null;
  if(after){
    if(restoreFocus)after.focus({preventScroll:true});
    const firstChild=after.getAttribute?.('aria-expanded')==='true'
      ? [...map.querySelectorAll('[data-map-parent]')].find(node=>node.dataset.mapParent===after.dataset.mapId)
      : null;
    if(firstChild){
      firstChild.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
    }else if(top!==undefined)window.scrollBy({top:after.getBoundingClientRect().top-top,behavior:'instant'});
  }
}


function drawConnectionPickerStems(map){
  const points=[...map.querySelectorAll('[data-map-id]')];
  const model=classificationMapLayout(points.map(point=>({key:point.dataset.mapId,parent:point.dataset.mapParent})));
  map.style.width=`${model.width}px`;
  map.style.height=`${model.height}px`;
  const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg');
  svg.setAttribute('class','connection-picker-stems');
  svg.setAttribute('aria-hidden','true');
  svg.setAttribute('viewBox',`0 0 ${model.width} ${model.height}`);
  const locations=new Map(model.positions.map(node=>[node.key,node]));
  for(const button of points){
    const n=locations.get(button.dataset.mapId);
    if(!n)continue;
    button.style.left=`${n.x}px`;button.style.top=`${n.y}px`;
    const parent=locations.get(n.parent);
    if(!parent)continue;
    const path=document.createElementNS(ns,'path');
    path.setAttribute('d',`M${parent.x} ${parent.y} L${n.x} ${n.y}`);
    if(button.dataset.mapPicked==='true')path.setAttribute('data-selected','true');
    svg.append(path);
  }
  map.prepend(svg);
}


function selectConnectionKnowledge(id) {
  return getConnectionExplorer().center(id);
}

async function openGraphNode(node) {
  if (node.type === "knowledge") return openKnowledge(node.id);
  if (node.type === "event") return openEvent(node.id);
  if (node.type === "task") return openTask(node.id);
  if (node.type === "insight") return openInsight(node.id);
}

function linkedList(items, titleKey, idKey, onClick = null) {
  const box = el("div", { className: "list" });
  if (!items?.length) {
    box.append(empty());
    return box;
  }
  for (const item of items) {
    const row = onClick
      ? el("button", { className: "list-item", type: "button" })
      : el("div", { className: "list-item" });
    row.append(el("div", { className: "item-title", text: item[titleKey] || item[idKey] }));
    const meta = el("div", { className: "item-meta" });
    meta.append(tag(item[idKey]));
    if (item.status) meta.append(tag(item.status));
    if (item.kind) meta.append(tag(item.kind));
    if (item.type) meta.append(tag(item.type));
    if (item.relation) meta.append(tag(item.relation));
    row.append(meta);
    if (onClick) row.addEventListener("click", () => onClick(item));
    box.append(row);
  }
  return box;
}

function revisionList(revisions) {
  const box = el("div", { className: "list" });
  if (!revisions?.length) return box.append(empty()), box;
  for (const revision of [...revisions].reverse()) {
    const row = el("div", { className: "list-item" });
    row.append(el("div", { className: "item-title", text: `Revision ${revision.revision_no}` }));
    row.append(el("div", { className: "item-meta", text: `${revision.reason} · ${fmtTime(revision.created_at)}` }));
    row.append(el("div", { className: "item-body", text: revision.after?.statement || "—" }));
    box.append(row);
  }
  return box;
}

function preJson(value) {
  return el("pre", { text: JSON.stringify(value ?? {}, null, 2) });
}

function showDetail({ kicker, title, sections,ref=null,notice,canShow }) {
  if(canShow&&!canShow())return;
  const embedded=currentView()==='tasks',selected=parseDashboardRoute(location.hash).selection;
  if(embedded&&ref&&(!selected||ref.type!==selected.type||ref.id!==selected.id))return;
  $("#detail-kicker").textContent = kicker;
  $("#detail-title").textContent = title;
  const pane=$('#work-detail'),body=embedded?el('div',{className:'detail-body'}):$("#detail-body");
  body.replaceChildren();
  const compactReview=embedded&&sections.some(([heading])=>heading==='内容の確認');
  const supplemental=compactReview?el('details',{className:'detail-section review-supplemental'}):null;
  if(supplemental)supplemental.append(el('summary',{text:'元のデータ・つながり・変更履歴'}));
  for (const [heading, content] of notice?[['保存結果',notice],...sections]:sections) {
    const labels = { State: "状態", Current: "現在の状態", Statement: "内容", Sources: "出典", "Origin event": "元のイベント", "Revision history": "変更履歴", Relations: "保存された関係", "Superseded history": "以前の知識", Payload: "元のデータ", Description: "説明", Knowledge: "知識", Tasks: "タスク", Insights: "気づき", Connections: "つながり" };
    const folded = ["Payload", "Revision history", "Relations", "Superseded history"].includes(heading)||embedded&&['State','Current','Connections','関連付け'].includes(heading);
    const section = el(folded ? "details" : "section", { className: "detail-section" });
    section.append(el(folded ? "summary" : "h3", { text: labels[heading] || heading }));
    if(embedded&&heading==='Sources'){
      const sources=el('details',{className:'source-disclosure'}),summary=el('summary',{text:'出典を見る（'+content.querySelectorAll('button').length+'件）'});sources.append(summary,content);section.append(sources);
    }else section.append(content);
    section.dataset.section=heading;
    if(embedded&&heading==='本人の判断')decorateInsightJudgment(content);
    (supplemental&&!['保存結果','内容の確認'].includes(heading)?supplemental:body).append(section);
  }
  if(supplemental)body.append(supplemental);
  if(embedded){
    const header=el('header',{className:'work-detail-head'});header.append(el('p',{className:'live-date',text:todayDate()}),tag(kicker),el('h2',{text:title}));
    pane.replaceChildren(header,body);state.detailDirty=false;
    pane.oninput=pane.onchange=()=>{state.detailDirty=true;};
    document.body.dataset.workDetail='true';$('#detail-back').hidden=false;
    for(const row of document.querySelectorAll('.work-row'))row.setAttribute('aria-current',String(row.dataset.type===selected?.type&&row.dataset.id===selected?.id));
    header.querySelector('h2').tabIndex=-1;header.querySelector('h2').focus({preventScroll:true});
    if(window.matchMedia('(max-width:760px)').matches)window.scrollTo({top:0,behavior:'instant'});
    return;
  }
  const dialog = $("#detail-dialog");
  if (!dialog.open) dialog.showModal();
  else dialog.scrollTop = 0;
}

function bindFilters() {
  const refreshWork=()=>{state.offsets.tasks=0;state.restoreWorkOnLoad=false;rememberWorkPosition();loadTasks().catch(showError);};
  for(const id of ['work-mode','work-source','work-project','work-sensitivity'])$('#'+id).addEventListener('change',refreshWork);
  $('#work-type').addEventListener('change',()=>{$('#work-source').value=$('#work-type').value;refreshWork();});
  for(const tab of document.querySelectorAll('[data-work-mode]'))tab.addEventListener('click',()=>{rememberWorkPosition();location.hash='#tasks?mode='+tab.dataset.workMode;state.offsets.tasks=0;});
  $('#work-query').addEventListener('input',()=>{clearTimeout(loadWorkItems.searchTimer);loadWorkItems.searchTimer=setTimeout(refreshWork,250);});
  $('#context-low-load').addEventListener('change', () => { state.contextMode = $('#context-low-load').checked ? 'low_load' : 'normal'; });
  for (const id of ["event-status", "event-evidence"]) {
    $(`#${id}`).addEventListener("change", () => { state.offsets.events = 0; loadEvents().catch(showError); });
  }
  for (const id of ["knowledge-kind", "knowledge-status"]) {
    $(`#${id}`).addEventListener("change", () => { state.offsets.knowledge = 0; loadKnowledge().catch(showError); });
  }
  $("#task-status").addEventListener("change", () => { state.offsets.tasks = 0; loadTasks().catch(showError); });
  for (const id of ["insight-type", "insight-status"]) {
    $(`#${id}`).addEventListener("change", () => { state.offsets.insights = 0; loadInsights().catch(showError); });
  }
}

function currentView() {
  return resolveView(location.hash);
}

window.addEventListener("hashchange", () => setView(location.hash));
window.addEventListener('beforeunload',event=>{if(state.detailDirty){event.preventDefault();event.returnValue='';}});

window.addEventListener("DOMContentLoaded", () => {
  bindFilters();
  $('.skip-link').addEventListener('click',event=>{event.preventDefault();$('#app').focus({preventScroll:true});});
  for(const link of document.querySelectorAll('.more-nav a'))link.addEventListener('click',()=>{$('.more-nav').open=false;});
  try {const saved=JSON.parse(sessionStorage.getItem('dashboard-work-position'));if(saved){for(const [id,value] of Object.entries(saved.filters??{})){const field=$('#'+id);if(field)field.value=value;}state.offsets.tasks=saved.offset??0;state.workScroll=saved.scroll??0;state.workFocus=saved.focus??null;}}catch {}
  for(const slot of document.querySelectorAll('[data-icon]'))slot.append(icon(slot.dataset.icon));
  $('#detail-back').prepend(icon('back'));
  for(const date of document.querySelectorAll('.live-date'))date.textContent=todayDate();
  for (const option of document.querySelectorAll("select option")) {
    if (statusLabels[option.value]) option.textContent = statusLabels[option.value];
  }
  for (const link of document.querySelectorAll(".nav a")) {
    link.addEventListener("click", event => {
      if (link.hash === location.hash) { event.preventDefault(); setView(location.hash); }
    });
  }
  $("#refresh-overview").addEventListener("click", () => loadOverview().catch(showError));
  $("#refresh-runs").addEventListener("click", () => loadRuns().catch(showError));
  $("#refresh-inspection").addEventListener("click", () => loadInspection().catch(showError));
  $("#refresh-connections").addEventListener("click", () => loadConnections({ refresh: true }).catch(showError));
  $("#detail-close").addEventListener("click", () => $("#detail-dialog").close());
  $("#detail-dialog").addEventListener("click", (event) => {
    if (event.target === $("#detail-dialog")) $("#detail-dialog").close();
  });
  setView(location.hash);
});

const hubLink=document.querySelector('.app-hub-link');if(hubLink&&instance.appHubUrl){hubLink.href=instance.appHubUrl;hubLink.hidden=false;}
