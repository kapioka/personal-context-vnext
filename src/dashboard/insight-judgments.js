import { DomainError } from '../domain/errors.js';
import { getInsight } from '../domain/insights.js';
import { nowIso, requireStableId, requireText, sha256Hex, stableJson } from '../domain/utils.js';

export const INSIGHT_DECISIONS = Object.freeze({
  defer: 'candidate', dismiss: 'dismissed', accept: 'accepted',
  try: 'tried', useful: 'useful', not_useful: 'not_useful',
  implement: 'implemented', archive: 'archived', reconsider: 'candidate'
});
const fields = new Set(['request_id', 'insight_id', 'expected_version', 'expected_revision', 'expected_status', 'decision', 'reason']);
const conflict = () => new DomainError('insight_revision_conflict', '状態が更新されています。再表示して判断履歴を確認してください。', 409);

export async function getInsightJudgment(db, id) {
  const item = await getInsight(db, id);
  id = item.insight_id;
  const raw = await db.prepare('SELECT content_hash FROM insights WHERE insight_id=?1').bind(id).first();
  const rows = (await db.prepare(`SELECT request_id,actor,created_at,result_json FROM work_item_requests
    WHERE json_extract(result_json,'$.operation')='insight_judgment'
    AND json_extract(result_json,'$.insight_id')=?1
    ORDER BY CAST(json_extract(result_json,'$.version') AS INTEGER) DESC LIMIT 30`).bind(id).all()).results ?? [];
  const history = rows.map(({result_json, ...r}) => ({...JSON.parse(result_json), ...r}));
  const current = history[0]?.version === item.version ? history[0] : null;
  return {source_type: 'insight', item, revision: raw.content_hash,
    judgment_state: item.status === 'candidate' ? current?.decision === 'defer' ? 'deferred' : 'unjudged' : item.status,
    current_judgment: current, history};
}

// Trusted preparation for the owner's authenticated route or authorized maintenance.
// Maintenance uses its own honest audit actor; never manufacture an Access owner.
export async function prepareInsightJudgment(db, input, actor, at = nowIso()) {
  if (!input || Array.isArray(input) || Object.keys(input).some(k => !fields.has(k))) throw new DomainError('validation_error', 'Unexpected judgment field', 400);
  const request = requireStableId(input.request_id, 'request_id');
  const id = requireStableId(input.insight_id, 'insight_id');
  const fingerprint = await sha256Hex(stableJson({actor, input}));
  const prior = await db.prepare('SELECT * FROM work_item_requests WHERE request_id=?1').bind(request).first();
  if (prior) {
    if (prior.actor !== actor || prior.fingerprint !== fingerprint) throw new DomainError('idempotency_conflict', '判断用IDの内容が変わっています。', 409);
    return {existing: true, result: JSON.parse(prior.result_json)};
  }
  if (!Object.hasOwn(INSIGHT_DECISIONS, input.decision)) throw new DomainError('validation_error', 'Select an explicit judgment', 400);
  const reason = requireText(input.reason, '判断理由', {max: 1000});
  const read = await getInsightJudgment(db, id), item = read.item;
  if (!Number.isInteger(input.expected_version) || input.expected_version !== item.version || input.expected_revision !== read.revision || input.expected_status !== item.status) throw conflict();
  const status = INSIGHT_DECISIONS[input.decision], version = item.version + 1;
  const nextHash = await sha256Hex(stableJson({insight_id: id, type: item.type, title: item.title,
    statement: item.statement, status, confidence: item.confidence, sensitivity: item.sensitivity,
    source_event_ids: item.sources.map(s => s.event_id).sort()}));
  const before = {...item};
  const after = {...item, status, version, updated_at: at};
  const result = {saved: true, operation: 'insight_judgment', request_id: request,
    insight_id: id, source_revision: read.revision, version, status, decision: input.decision,
    reason, before, after};
  const statements = [
    db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?1,CASE WHEN
      EXISTS(SELECT 1 FROM insights WHERE insight_id=?2 AND version=?3 AND content_hash=?4 AND status=?5 AND sensitivity=?6)
      THEN 1 ELSE 0 END`).bind('insight-judgment-guard:' + request, id, item.version, read.revision, item.status, item.sensitivity),
    db.prepare(`UPDATE insights SET status=?1,version=?2,content_hash=?3,last_mutation_id=?4,updated_at=?5
      WHERE insight_id=?6 AND version=?7 AND content_hash=?8`).bind(status, version, nextHash, request, at, id, item.version, read.revision),
    db.prepare('INSERT INTO work_item_requests VALUES(?1,?2,?3,?4,?5)').bind(request, actor, fingerprint, stableJson(result), at)
  ];
  return {statements, result};
}

export async function saveInsightJudgment(db, input, actor, at = nowIso()) {
  if (!actor?.startsWith('access:')) throw new DomainError('owner_required', '本人の判断が必要です。', 403);
  const prepared = await prepareInsightJudgment(db, input, actor, at);
  if (!prepared.existing) try {
    await db.batch(prepared.statements);
  } catch (error) {
    const prior = await db.prepare('SELECT * FROM work_item_requests WHERE request_id=?1').bind(input.request_id).first();
    if (prior?.actor === actor && prior.fingerprint === await sha256Hex(stableJson({actor, input}))) return {...JSON.parse(prior.result_json), duplicate: true, readback: await getInsightJudgment(db, input.insight_id)};
    if (/CHECK constraint|UNIQUE constraint/i.test(String(error))) throw conflict();
    throw error;
  }
  return {...prepared.result, duplicate: !!prepared.existing, readback: await getInsightJudgment(db, input.insight_id)};
}
