import {instance} from './instance-settings.js';
// Read-only presentation of the existing normal-sensitivity work-items projection.
// A candidate is advice; it is never a persisted decision to do something today.
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const identity = item => `${item.source_type}:${item.source_id}`;
const activeTask = item => item.source_type === 'task' && item.sensitivity === 'normal'
  && ['open', 'in_progress'].includes(item.status) && !item.freshness?.stale && item.availability !== 'unavailable';
const visible = item => ['task', 'event', 'knowledge', 'insight'].includes(item.source_type) && item.sensitivity === 'normal';
const dayFormatter = new Intl.DateTimeFormat('en', {
  timeZone: instance.timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
});

export function jstDay(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    // An unqualified time has no authoritative timezone. Invalid calendar dates
    // must not gain priority merely because Date normalizes them into another day.
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:T.*(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
    if (!match) return null;
    const calendar = new Date(Date.UTC(Number(match[1]), Number(match[2])-1, Number(match[3])));
    if (calendar.getUTCFullYear() !== Number(match[1]) || calendar.getUTCMonth()+1 !== Number(match[2]) || calendar.getUTCDate() !== Number(match[3])) return null;
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = Object.fromEntries(dayFormatter.formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function classifyToday(groups, {at = new Date().toISOString(), limit = 3} = {}) {
  const day = jstDay(at);
  if (!day || !Number.isSafeInteger(limit) || limit < 1 || limit > 3) throw Error('Invalid Today presentation bounds');
  const cases = groups.map(group => ({...group,
    stale_sources: group.members.some(item => (visible(item) || item.source_type === 'github_issue') && (item.freshness?.stale || item.availability === 'unavailable')),
    members: group.members.filter(visible)})).filter(group => group.members.length);
  const dueDays = new Map(cases.flatMap(group => group.members.map(item => [identity(item), jstDay(item.due_at)])));
  const dueDay = item => dueDays.get(identity(item));
  const taskRank = item => {
    const due = dueDay(item);
    return due && due < day ? 0 : due === day ? 1 : 2;
  };
  const taskOrder = (a, b) => taskRank(a) - taskRank(b)
    || compare(dueDay(a) ?? '9999', dueDay(b) ?? '9999') || compare(identity(a), identity(b));
  const taskCandidate = item => activeTask(item) && (item.status === 'in_progress' || (dueDay(item) && dueDay(item) <= day));
  const judgmentRank = item => ['conflict', 'changed_after_application'].includes(item.application_status) ? 0
    : item.application_status === 'unapplied' ? 1 : {event: 2, knowledge: 3, insight: 4}[item.source_type] ?? 5;
  const judgmentOrder = (a, b) => judgmentRank(a) - judgmentRank(b)
    || compare(a.updated_at ?? '', b.updated_at ?? '') || compare(identity(a), identity(b));
  const entry = (group, item, section) => ({case_key: group.key, item, section,
    due_day: dueDay(item), reason: section === 'action' ? ['overdue', 'due_today', 'in_progress'][taskRank(item)] : section,
    judgment_count: group.members.filter(member => member.needs_judgment === true).length,
    other_tasks: group.members.filter(member => member.source_type === 'task' && identity(member) !== identity(item)).length,
    paused_tasks: group.members.filter(member => member.source_type === 'task' && ['blocked', 'deferred'].includes(member.status)).length,
    state_mismatch: group.state_mismatch === true,
    stale_sources: group.stale_sources});
  const choose = (predicate, order, used) => cases.filter(group => !used.has(group.key))
    .map(group => ({group, item: group.members.filter(predicate).sort(order)[0]})).filter(candidate => candidate.item)
    .sort((a, b) => order(a.item, b.item) || compare(a.group.key, b.group.key));
  const used = new Set();
  const take = (candidates, section) => candidates.slice(0, limit).map(({group, item}) => {used.add(group.key); return entry(group, item, section);});
  const actionCandidates = choose(taskCandidate, taskOrder, used);
  const action = take(actionCandidates, 'action');
  const judgmentCandidates = choose(item => item.needs_judgment === true, judgmentOrder, used);
  const judgment = take(judgmentCandidates, 'judgment');
  const resumeCandidates = choose(item => activeTask(item) && item.status === 'in_progress', (a, b) => compare(identity(a), identity(b)), used);
  const resume = take(resumeCandidates, 'resume');
  return {day, action, judgment, resume, judgment_count: cases.reduce((sum, group) => sum + group.members.filter(item => item.needs_judgment === true).length, 0),
    remaining: {action: Math.max(0, actionCandidates.length - action.length), judgment: Math.max(0, judgmentCandidates.length - judgment.length), resume: Math.max(0, resumeCandidates.length - resume.length)}};
}

// Follow existing group pagination, including groups beyond the former first-100 cap.
// A bound, changed pagination, or a later page failure produces an explicit partial read.
export async function readTodayWorkItems(fetchPage, {maxPages = 20, isCurrent = () => true} = {}) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw Error('Invalid page bound');
  const items = [], keys = new Set(), memberKeys = new Set();
  let total = null, waiting = null;
  const result = (status, reason = null) => ({items, status, reason, total_groups: total, judgment_waiting_count: waiting});
  for (let page = 0, offset = 0; page < maxPages; page++) {
    if (!isCurrent()) return result('cancelled');
    let work;
    try {work = (await fetchPage({offset, limit: 100, mode: 'owner', sensitivity: 'normal'})).work_items;}
    catch {return result(items.length ? 'partial' : 'error', 'fetch_failed');}
    if (!isCurrent()) return result('cancelled');
    if (!work || !Array.isArray(work.items) || !Number.isSafeInteger(work.total_groups) || work.total_groups < 0
      || work.page?.offset !== offset || work.page?.limit !== 100 || typeof work.page?.has_more !== 'boolean'
      || work.items.length > 100 || work.items.some(group => typeof group.key !== 'string' || !Array.isArray(group.members)
        || group.members.some(item => !item || typeof item.source_type !== 'string' || typeof item.source_id !== 'string')
        || new Set(group.members.map(identity)).size !== group.members.length)) {
      return result(items.length ? 'partial' : 'error', 'invalid_page');
    }
    if (total !== null && (total !== work.total_groups || waiting !== work.judgment_waiting_count)) return result('partial', 'changed');
    total = work.total_groups; waiting = work.judgment_waiting_count;
    for (const group of work.items) {
      if (keys.has(group.key) || group.members.some(item => memberKeys.has(identity(item)))) return result('partial', 'changed');
      keys.add(group.key); for (const item of group.members) memberKeys.add(identity(item)); items.push(group);
    }
    if (!work.page.has_more) return items.length === total ? result('complete') : result('partial', 'changed');
    if (work.items.length !== 100) return result('partial', 'invalid_page');
    offset += 100;
  }
  return result('partial', 'limit');
}

export function todayTaskCue(item, read) {
  if (!activeTask(item)) return {status: 'changed', text: 'この作業は実行候補ではありません。詳細で状態を確認してください。'};
  if (!read) return {status: 'failed', text: '次の一手を取得できません。詳細で再取得してください。'};
  const task = read.detail?.task;
  if (!task || task.task_id !== item.source_id || task.sensitivity !== 'normal' || task.status !== item.status || Number(task.version) !== Number(item.version)) {
    return {status: 'changed', text: '取得中に作業の状態が変わりました。再取得してください。'};
  }
  const exact = current => current?.source === 'live_d1_task' && current.task_id === item.source_id
    && Number(current.task_version) === Number(item.version) && current.status === item.status;
  const situation = read.situation?.current, packet = read.packet?.current;
  const current = exact(situation) && situation.next_step_source === 'task_situation' && !situation.situation_stale ? situation : exact(packet) ? packet : null;
  if (current?.next_step && ((current.next_step_source === 'task_situation' && !current.situation_stale)
    || (current.next_step_source === 'resume_capsule' && read.packet.capsule_state?.status === 'ready'))) {
    return {status: 'ready', text: current.next_step, source: current.next_step_source};
  }
  if (situation?.situation_stale || read.packet?.capsule_state?.status === 'stale') return {status: 'stale', text: '次の一手は未確認です。以前の記録が古いため、詳細で確認してください。'};
  return {status: 'missing', text: '次の一手は未記録です。'};
}
