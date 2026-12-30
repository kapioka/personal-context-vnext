import {reviewDay as configuredReviewDay} from '../domain/time.js';
import { DomainError } from '../domain/errors.js';
import { nowIso, normalizeIso, sha256Hex, stableJson } from '../domain/utils.js';
import { USER_EVIDENCE_BASES } from '../domain/constants.js';
import { getDailyReviewBatch, getRelatedContext, commitReviewBundle, getReviewRun } from '../daily-review/service.js';
import { updateKnowledge, validateKnowledgeEvidence, validateKnowledgeSourceEvidence } from '../domain/knowledge.js';
import { validateRelationEvidence } from '../domain/relations.js';
import { transitionTask } from '../domain/tasks.js';
import { recordComponentStatus } from '../resilience/status.js';
import { eventReviewSummary } from '../context/owner-judgment.js';
import { additionsSchema, outcomesSchema, scopedContextSchema, reviseSchema, transitionSchema } from './safe-schemas.js';

const rank = { normal: 0, sensitive: 1, restricted: 2 };
const TABLES = { knowledge: ['knowledge','knowledge_id'], task: ['tasks','task_id'], insight: ['insights','insight_id'] };
const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
// Evidence eligibility only: the client must still verify an actual unfinished
// user request. Reads and writes use the same gate; this is not authorization.
function taskCreationEligibility(event) {
  if (event.sensitivity === 'restricted') return { allowed: false, reason_code: 'restricted_review' };
  if (!USER_EVIDENCE_BASES.has(event.evidence_basis)) return { allowed: false, reason_code: 'task_evidence_required' };
  return { allowed: true, reason_code: null };
}
export const withTaskCreationEligibility = event => ({ ...event, task_creation: taskCreationEligibility(event) });
export function parse(schema, input) {
  // Defensive argument check; the HTTP boundary also counts JSON-RPC metadata.
  if (new TextEncoder().encode(JSON.stringify(input)).length > 64 * 1024) fail('payload_too_large', 'Tool arguments alone exceed the 64 KiB HTTP body budget', 413);
  const result = schema.safeParse(input);
  if (!result.success) fail('validation_error', 'Input does not match the bounded tool schema', 400);
  return result.data;
}
export const fingerprint = async (actor, payload) => sha256Hex(stableJson({ actor, payload }));
function replay(row, hash, actor) {
  if (row.fingerprint !== hash || row.actor !== actor) fail('idempotency_conflict', 'Request identity has different content or principal');
  if (!row.result_json) return null;
  const result = JSON.parse(row.result_json);
  return { ...result, duplicate: true, applied_count: 0, results: result.results.map(item => ({ ...item, status: 'duplicate' })) };
}
export async function getSafeReviewBatch(db, query = {}, { includeReporting = true } = {}) {
  const batch = await getDailyReviewBatch(db, { limit: query.limit ?? 5 }, { includePendingTotal: includeReporting });
  if (batch.event_count > 5) fail('validation_error', 'Safe review batch is limited to five Events', 400);
  const reviewDay = configuredReviewDay(Date.now());
  const runId = await scheduledRunId(batch.batch_id, reviewDay);
  const summary = includeReporting ? await eventReviewSummary(db) : {};
  return { ...batch, events: batch.events.map(withTaskCreationEligibility), batch_version: `v2:${batch.event_count}:${batch.batch_id}`, event_ids: batch.events.map(e => e.event_id),
    ...summary,
    review_identity: { review_day: reviewDay, run_id: runId, additions_request_id: `${runId}:additions`, outcomes_request_id: `${runId}:outcomes`, commit_request_id: `${runId}:commit` } };
}
export async function scheduledRunId(batchId, day) {
  return `review:${day}:${(await sha256Hex(batchId)).slice(0, 16)}`;
}
async function validateScheduledIdentity(input) {
  // Preserve non-scheduled programmatic IDs and already-persisted legacy requests.
  // The YYYY-MM-DD namespace belongs to the scheduled client contract.
  if (!/^review:\d{4}-/.test(input.run_id)) return;
  const match = /^review:(\d{4}-\d{2}-\d{2}):([a-f0-9]{16})$/.exec(input.run_id);
  if (!match || !Number.isFinite(Date.parse(`${match[1]}T00:00:00Z`)) ||
      new Date(`${match[1]}T00:00:00Z`).toISOString().slice(0, 10) !== match[1] ||
      input.run_id !== await scheduledRunId(input.batch_id, match[1])) {
    fail('run_identity_mismatch', 'Scheduled run ID must match SHA-256 of the exact batch_id', 409);
  }
  if (input.request_id !== `${input.run_id}:additions`) fail('run_identity_mismatch', 'Use the additions request ID returned in review_identity', 409);
}
export async function currentScope(db, input) {
  const match = /^v2:([0-5]):(review-batch:[a-f0-9]{64})$/.exec(input.batch_version);
  if (!match || input.batch_id !== match[2]) fail('review_batch_conflict', 'Invalid batch snapshot identity');
  const count = Number(match[1]);
  // Scope checks need the pending prefix, not the reporting aggregates.
  const batch = await getDailyReviewBatch(db, { limit: Math.max(1, count) }, { includePendingTotal: false });
  if (batch.batch_id !== input.batch_id || batch.event_count !== count) fail('review_batch_conflict', 'Batch is stale or was not the exact oldest pending prefix');
  const sources = batch.event_count ? (await db.prepare(`SELECT event_id,content_hash,sensitivity,evidence_basis FROM events
    WHERE event_id IN (SELECT value FROM json_each(?1)) ORDER BY event_id`).bind(stableJson(batch.events.map(e=>e.event_id))).all()).results : [];
  return { batch_id: input.batch_id, batch_version: input.batch_version, sources, targets: [] };
}
export async function contextForScope(db, scope, limit, actor, options) {
  const context = scope.sources.length
    ? await getRelatedContext(db, { event_ids: scope.sources.map(e => e.event_id), limit }, options)
    : { source_events: [], directly_related: {}, recent_context: {} };
  const found = new Map();
  for (const section of [context.directly_related, context.recent_context]) {
    for (const rows of Object.values(section)) for (const row of rows) {
      for (const [type, [, key]] of Object.entries(TABLES)) if (row[key]) found.set(`${type}:${row[key]}`, {
        type, id: row[key], version: Number(row.version), sensitivity: row.sensitivity
      });
    }
  }
  const entities = [...found.values()].sort((a,b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`, 'en'));
  const hash = await fingerprint(actor, { batch_id: scope.batch_id, batch_version: scope.batch_version, sources: scope.sources, entities });
  if (new TextEncoder().encode(JSON.stringify(context)).length > 64 * 1024) fail('context_budget_exceeded', 'Reduce context limit before reviewing', 413);
  return { context, entities, context_snapshot_id: `review-context:${limit}:${hash}` };
}
export async function getSafeRelatedContext(db, raw, actor, options = {}) {
  const input = parse(scopedContextSchema, raw);
  const scope = await currentScope(db, input);
  const result = await contextForScope(db, scope, input.limit, actor, options);
  const response = { ...result.context, source_events: result.context.source_events.map(withTaskCreationEligibility),
    batch_id: scope.batch_id, batch_version: scope.batch_version,
    context_snapshot_id: result.context_snapshot_id };
  if(new TextEncoder().encode(JSON.stringify(response)).length>64*1024)fail('context_budget_exceeded','Reduce context limit before reviewing',413);
  return response;
}

export function evidenceIds(item) {
  if (item.type === 'knowledge_add_source') return [item.event_id];
  if (item.type === 'task_create') return [item.origin_event_id];
  if (item.type === 'relation_create') return [item.evidence_event_id];
  return item.source_event_ids;
}
function createdEntity(item) {
  return { knowledge_create: ['knowledge',item.knowledge_id], task_create: ['task',item.task_id],
    relation_create: ['relation',item.relation_id], insight_create: ['insight',item.insight_id] }[item.type];
}
export async function validateAdditions(db, input, scope, entities, knowledgeRows) {
  const ids = new Set(), created = new Map(), targets = new Map();
  const existing = new Map(entities.map(e => [`${e.type}:${e.id}`,e]));
  const sources = new Map(scope.sources.map(e => [e.event_id,e]));
  const reference = (type, id) => {
    if (type === 'event') {
      if (!sources.has(id)) fail('cross_batch_event', 'Event is outside the exact batch');
      return sources.get(id);
    }
    const key = `${type}:${id}`;
    const entity = created.get(key) ?? existing.get(key);
    if (!entity) fail('context_target_forbidden', 'Target is outside the reviewed context or prior creations');
    if (!created.has(key)) targets.set(key, entity);
    return entity;
  };
  const operations = [];
  for (const item of input.additions) {
    if (ids.has(item.operation_id)) fail('validation_error', 'Operation IDs must be unique', 400);
    ids.add(item.operation_id);
    const events = evidenceIds(item).map(id => {
      if (!sources.has(id)) fail('cross_batch_event', 'Evidence is outside the exact batch');
      const event = sources.get(id);
      if (event.sensitivity === 'restricted') fail('restricted_review', 'Restricted Events require separate review', 422);
      return event;
    });
    let floor = Math.max(...events.map(e => rank[e.sensitivity]));
    if (item.type === 'knowledge_add_source') {
      const entity = reference('knowledge', item.target_id);
      if (entity.sensitivity === 'restricted' || floor > rank[entity.sensitivity]) fail('sensitivity_conflict', 'Provenance cannot weaken sensitivity', 422);
      const knowledge = created.get(`knowledge:${item.target_id}`) ?? (knowledgeRows ? knowledgeRows.get(item.target_id) : await db.prepare('SELECT kind,status FROM knowledge WHERE knowledge_id=?1').bind(item.target_id).first());
      validateKnowledgeSourceEvidence(knowledge, item.relation, events[0]);
    }
    if (item.type === 'relation_create') {
      floor = Math.max(floor, rank[reference(item.source_type,item.source_id).sensitivity], rank[reference(item.target_type,item.target_id).sensitivity]);
      if (item.source_type === item.target_type && item.source_id === item.target_id) fail('validation_error', 'Relation cannot target itself', 400);
      validateRelationEvidence(item, events[0]);
    }
    if (floor > rank[item.sensitivity]) fail('sensitivity_conflict', 'Record sensitivity is below its sources', 422);
    if (item.type === 'task_create' && !events.every(e => taskCreationEligibility(e).allowed)) fail('task_evidence_required', 'New Tasks require explicit user evidence', 422);
    if (item.type === 'knowledge_create') validateKnowledgeEvidence(item.kind, item.status, events);
    if (item.type === 'task_create' && item.due_at !== undefined) normalizeIso(item.due_at, 'due_at');
    const { operation_id, type, ...value } = item;
    let target_id = item.target_id;
    let domainInput = value;
    if (type === 'knowledge_add_source') domainInput = { event_id: item.event_id, relation: item.relation };
    if (type === 'task_create') domainInput = { ...value, status: 'open' };
    if (type === 'insight_create') {
      const { insight_type, ...rest } = value;
      domainInput = { ...rest, type: insight_type, status: 'candidate' };
    }
    const entity = createdEntity(item);
    if (entity) {
      const [entityType, entityId] = entity;
      const key = `${entityType}:${entityId}`;
      if (created.has(key)) fail('validation_error', 'Creation identities must be unique', 400);
      created.set(key, { type: entityType, id: entityId, version: 1, sensitivity: item.sensitivity,
        ...(entityType === 'knowledge' ? { kind: item.kind, status: item.status } : {}) });
      target_id = entityId;
    }
    operations.push({ operation_id, type, target_id, input: domainInput });
  }
  return { operations, targets: [...targets.values()] };
}

// Checks are inside the SAME transaction as each domain mutation. A failed
// assertion rolls back that mutation; no model input can provide SQL or guards.
const GUARDS = `NOT EXISTS (
  SELECT 1 FROM json_each(?1,'$.sources') s LEFT JOIN events_with_review_status e ON e.event_id=json_extract(s.value,'$.event_id')
  LEFT JOIN daily_review_claims c ON c.event_id=e.event_id
  WHERE e.event_id IS NULL OR e.content_hash<>json_extract(s.value,'$.content_hash')
    OR e.sensitivity<>json_extract(s.value,'$.sensitivity') OR e.evidence_basis<>json_extract(s.value,'$.evidence_basis')
    OR e.status<>'pending' OR c.run_id IS NULL OR c.run_id<>?2
) AND ${Object.entries(TABLES).map(([type,[table,key]]) => `NOT EXISTS (
  SELECT 1 FROM json_each(?1,'$.targets') t LEFT JOIN ${table} e ON e.${key}=json_extract(t.value,'$.id')
  WHERE json_extract(t.value,'$.type')='${type}' AND (e.${key} IS NULL OR e.version<>json_extract(t.value,'$.version')
    OR e.sensitivity<>json_extract(t.value,'$.sensitivity'))
)`).join(' AND ')}`;
function assertion(db, scope, runId) {
  return db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?3,CASE WHEN ${GUARDS} THEN 1 ELSE 0 END`)
    .bind(stableJson(scope),runId,`assertion:${crypto.randomUUID()}`);
}
function scopedDb(db, scope, runId, guard = () => assertion(db,scope,runId)) {
  const isDomain = sql => /^\s*(INSERT INTO|UPDATE)\s+(knowledge\b|knowledge_sources\b|knowledge_revisions\b|tasks\b|relations\b|insights\b|insight_sources\b)/i.test(sql);
  const wrap = (stmt, guarded) => ({
    bind(...args) { return wrap(stmt.bind(...args),guarded); },
    all: () => stmt.all(),
    async first(column) {
      if (!guarded) return stmt.first(column);
      const result = (await db.batch([guard(),stmt]))[1].results?.[0] ?? null;
      return column && result ? result[column] : result;
    },
    async run() { return guarded ? (await db.batch([guard(),stmt]))[1] : stmt.run(); },
    _stmt: stmt, _guarded: guarded
  });
  return {
    prepare(sql) { return wrap(db.prepare(sql),isDomain(sql)); },
    async batch(statements) {
      const guarded = statements.some(s => s._guarded);
      const result = await db.batch([...(guarded ? [guard()] : []),...statements.map(s => s._stmt ?? s)]);
      return guarded ? result.slice(1) : result;
    }
  };
}

export async function commitDailyReviewAdditions(db, raw, actor, options = {}) {
  const input = parse(additionsSchema, raw), hash = await fingerprint(actor,input);
  let row = await db.prepare('SELECT * FROM mcp_review_requests WHERE request_id=?1').bind(input.request_id).first();
  let scope, payload;
  if (row) {
    if (JSON.parse(row.payload_json).protocol) fail('review_protocol_conflict','Atomic requests cannot be resumed through the legacy API');
    const duplicate = replay(row,hash,actor);
    if (duplicate) return duplicate;
    scope = JSON.parse(row.scope_json); payload = JSON.parse(row.payload_json);
  } else {
    await validateScheduledIdentity(input);
    scope = await currentScope(db, input);
    const match = /^review-context:([1-9]|10):[a-f0-9]{64}$/.exec(input.context_snapshot_id);
    if (!match) fail('context_snapshot_conflict', 'Missing reviewed context identity');
    const context = await contextForScope(db, scope, Number(match[1]), actor, options);
    if (context.context_snapshot_id !== input.context_snapshot_id) fail('context_snapshot_conflict', 'Context is stale or belongs to another principal');
    const normalized = await validateAdditions(db, input, scope, context.entities);
    if (!scope.sources.length && input.additions.length) fail('validation_error', 'Empty batches cannot create records', 400);
    scope.targets = normalized.targets;
    payload = { run_id: input.run_id, batch_id: input.batch_id, source_event_ids: scope.sources.map(e => e.event_id),
      mode: scope.sources.length ? 'normal' : 'noop', model: input.model ?? 'client:model-undisclosed', scheduled_for: input.scheduled_for,
      operations: normalized.operations, outcomes: scope.sources.map(e => ({ event_id: e.event_id, status: 'processed' })) };
    try {
      await db.prepare('INSERT INTO mcp_review_requests(request_id,run_id,actor,fingerprint,scope_json,payload_json,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)')
        .bind(input.request_id,input.run_id,actor,hash,stableJson(scope),stableJson(payload),nowIso()).run();
    } catch (error) {
      if (!/UNIQUE constraint/.test(String(error))) throw error;
      row = await db.prepare('SELECT * FROM mcp_review_requests WHERE request_id=?1').bind(input.request_id).first();
      if (!row) fail('run_identity_conflict','Run ID belongs to a different additions request');
      if (JSON.parse(row.payload_json).protocol) fail('review_protocol_conflict','Atomic requests cannot be resumed through the legacy API');
      const duplicate = replay(row,hash,actor); if (duplicate) return duplicate;
      scope=JSON.parse(row.scope_json); payload=JSON.parse(row.payload_json);
    }
  }
  try {
    await commitReviewBundle(scopedDb(db,scope,input.run_id),payload,actor,{ additionsOnly:true, keepClaims:true });
  } catch (error) {
    if (/CHECK constraint failed/.test(String(error))) fail('scope_revision_conflict','Sources or context changed during the write');
    throw error;
  }
  const result = { ok:true, duplicate:false, request_id:input.request_id, run_id:input.run_id, batch_id:input.batch_id,
    status:payload.mode==='noop' ? 'noop' : 'additions_ready', applied_count:payload.operations.length,
    results:payload.operations.map(op => ({ operation_id:op.operation_id, status:'applied', entity_id:op.target_id })) };
  await db.prepare('UPDATE mcp_review_requests SET result_json=?1 WHERE request_id=?2').bind(stableJson(result),input.request_id).run();
  return result;
}

export async function recordDailyReviewOutcomes(db, raw, actor) {
  const input=parse(outcomesSchema,raw), hash=await fingerprint(actor,input);
  const atomic=await db.prepare("SELECT 1 FROM mcp_review_requests WHERE run_id=?1 AND json_extract(payload_json,'$.protocol') IS NOT NULL").bind(input.run_id).first();
  if (atomic) fail('review_protocol_conflict','Atomic outcomes cannot use the legacy API');
  const previous=await db.prepare('SELECT * FROM daily_review_receipt_requests WHERE request_id=?1').bind(input.request_id).first();
  if (previous) return replay(previous,hash,actor);
  const addition=await db.prepare('SELECT * FROM mcp_review_requests WHERE run_id=?1').bind(input.run_id).first();
  if (!addition || addition.actor!==actor) fail('review_additions_missing','Run has no additions request for this principal');
  const scope=JSON.parse(addition.scope_json), payload=JSON.parse(addition.payload_json);
  if (payload.protocol) fail('review_protocol_conflict','Atomic outcomes are already immutable; legacy writes are forbidden');
  if (/^review:\d{4}-/.test(input.run_id) && addition.request_id === `${input.run_id}:additions` && input.request_id !== `${input.run_id}:outcomes`) {
    fail('run_identity_mismatch', 'Use the outcomes request ID returned in review_identity', 409);
  }
  if (scope.batch_id!==input.batch_id || scope.batch_version!==input.batch_version) fail('review_batch_conflict','Outcome batch differs from the additions scope');
  const ids=input.outcomes.map(o=>o.event_id);
  if (new Set(ids).size!==ids.length || ids.length!==scope.sources.length || scope.sources.some(e=>!ids.includes(e.event_id))) fail('cross_batch_event','Outcomes must cover exactly the batch once');
  const run=await getReviewRun(db,input.run_id);
  const complete=new Set(run.operations.filter(o=>o.status==='completed').map(o=>o.operation_id));
  for (const outcome of input.outcomes) {
    const related=payload.operations.filter(op=>evidenceIds({ type:op.type,...op.input }).includes(outcome.event_id));
    if (outcome.status==='processed') {
      if (!addition.result_json || run.operations.some(op=>op.status!=='completed')) fail('required_additions_incomplete','Required additions have not succeeded');
      if (outcome.resolution==='deferred') fail('validation_error','Processed cannot be deferred',400);
      if (outcome.resolution==='applied' && (!related.length || related.some(op=>!complete.has(op.operation_id)))) fail('required_additions_missing','No completed addition resolves this Event');
    } else if (outcome.resolution==='applied') fail('validation_error','Only processed outcomes may claim applied additions',400);
    if (outcome.status==='archived' && related.length) fail('validation_error','Events with additions cannot be archived as unnecessary',400);
  }
  const status=scope.sources.length ? (run.operations.every(o=>o.status==='completed') ? 'success':'partial') : 'noop';
  const result={ ok:true, duplicate:false, request_id:input.request_id, run_id:input.run_id, batch_id:input.batch_id,
    status, applied_count:0, results:[], event_outcomes: {
      total: input.outcomes.length,
      processed: input.outcomes.filter(o => o.status === 'processed').length,
      needs_review: input.outcomes.filter(o => o.status === 'needs_review').length,
      archived: input.outcomes.filter(o => o.status === 'archived').length,
      applied_events: input.outcomes.filter(o => o.resolution === 'applied').length
    } };
  const at=nowIso();
  const statements=[db.prepare('INSERT INTO daily_review_receipt_requests(request_id,run_id,actor,fingerprint,result_json,created_at) VALUES(?1,?2,?3,?4,?5,?6)')
    .bind(input.request_id,input.run_id,actor,hash,stableJson(result),at)];
  if (scope.sources.length) statements.push(assertion(db,{...scope,targets:[]},input.run_id));
  for (const outcome of input.outcomes) {
    const source=scope.sources.find(e=>e.event_id===outcome.event_id);
    statements.push(db.prepare('INSERT INTO daily_review_receipts(request_id,run_id,batch_id,event_id,event_revision,status,resolution,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)')
      .bind(input.request_id,input.run_id,input.batch_id,outcome.event_id,source.content_hash,outcome.status,outcome.resolution,at),
      db.prepare('UPDATE daily_review_sources SET target_status=?1,applied_at=?2 WHERE run_id=?3 AND event_id=?4').bind(outcome.status,at,input.run_id,outcome.event_id));
  }
  const count=type=>run.operations.filter(o=>o.status==='completed' && o.operation_type===type).length;
  statements.push(db.prepare(`UPDATE review_runs SET status=?1,completed_at=?2,updated_at=?2,
    knowledge_created=?3,knowledge_updated=0,tasks_updated=?4,relations_created=?5,insights_created=?6,
    needs_review_count=?7,failure_code=?8 WHERE run_id=?9`).bind(status,at,count('knowledge_create'),count('task_create'),count('relation_create'),count('insight_create'),input.outcomes.filter(o=>o.status==='needs_review').length,status==='partial'?'additions_incomplete':null,input.run_id),
    db.prepare('UPDATE daily_review_commits SET status=?1,updated_at=?2,failure_code=?3 WHERE run_id=?4').bind(status,at,status==='partial'?'additions_incomplete':null,input.run_id),
    db.prepare('DELETE FROM daily_review_claims WHERE run_id=?1').bind(input.run_id));
  try { await db.batch(statements); }
  catch(error) {
    const recorded=await db.prepare('SELECT * FROM daily_review_receipt_requests WHERE request_id=?1').bind(input.request_id).first();
    if (recorded) return replay(recorded,hash,actor);
    if (/constraint/i.test(String(error))) fail('receipt_conflict','Outcome revision or run identity changed; no receipts were committed');
    throw error;
  }
  try {
    await recordComponentStatus(db,{ component:'daily_review',status:status==='partial'?'degraded':'ok',
      failure_code:status==='partial'?'additions_incomplete':null,detail:{run_id:input.run_id,mode:payload.mode,model:payload.model},updated_at:at });
  } catch { console.error(JSON.stringify({event:'daily_review_health_record_failed',run_id:input.run_id})); }
  return result;
}

export async function explicitMutation(db, raw, actor, kind) {
  if (!actor.startsWith('access:')) fail('owner_mutation_required','Existing-state changes require the owner route',403);
  const input=parse(kind==='knowledge'?reviseSchema:transitionSchema,raw), hash=await fingerprint(actor,{kind,input});
  const prior=await db.prepare('SELECT * FROM mcp_explicit_requests WHERE request_id=?1').bind(input.request_id).first();
  if (prior) { const result=replay(prior,hash,actor); if(result) return result; }
  const targetId=kind==='knowledge'?input.target_id:input.task_id;
  const [table,key]=TABLES[kind];
  const target=await db.prepare(`SELECT * FROM ${table} WHERE ${key}=?1`).bind(targetId).first();
  const event=await db.prepare('SELECT * FROM events WHERE event_id=?1').bind(input.evidence_event_id).first();
  if (!target || !event) fail('target_not_found','Target or evidence is unknown in this workspace',404);
  if (target.sensitivity==='restricted' || event.sensitivity==='restricted' || !USER_EVIDENCE_BASES.has(event.evidence_basis)) fail('explicit_evidence_required','Owner changes require non-restricted explicit user evidence',422);
  if (rank[event.sensitivity]>rank[target.sensitivity]) fail('sensitivity_conflict','Evidence cannot weaken target sensitivity',422);
  const mutationId=`mutation:${await fingerprint(actor,{request_id:input.request_id,hash})}`;
  const already=kind==='knowledge'
    ? await db.prepare('SELECT revision_no FROM knowledge_revisions WHERE mutation_id=?1 AND knowledge_id=?2').bind(mutationId,targetId).first()
    : target.last_mutation_id===mutationId;
  if (!already && Number(target.version)!==input.expected_revision) fail('revision_conflict','Expected revision is stale');
  if (!prior) {
    try { await db.prepare('INSERT INTO mcp_explicit_requests(request_id,actor,fingerprint,created_at) VALUES(?1,?2,?3,?4)').bind(input.request_id,actor,hash,nowIso()).run(); }
    catch(error) {
      const row=await db.prepare('SELECT * FROM mcp_explicit_requests WHERE request_id=?1').bind(input.request_id).first();
      if(!row) throw error; const result=replay(row,hash,actor); if(result) return result;
    }
  }
  if (!already) {
    const guard=()=>db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid)
      SELECT ?1,CASE WHEN EXISTS (SELECT 1 FROM events WHERE event_id=?2 AND content_hash=?3 AND sensitivity=?4 AND evidence_basis=?5)
      AND EXISTS (SELECT 1 FROM ${table} WHERE ${key}=?6 AND version=?7 AND sensitivity=?8) THEN 1 ELSE 0 END`)
      .bind(`assertion:${crypto.randomUUID()}`,event.event_id,event.content_hash,event.sensitivity,event.evidence_basis,targetId,input.expected_revision,target.sensitivity);
    const guardedDb=scopedDb(db,null,null,guard);
    try {
      if(kind==='knowledge') await updateKnowledge(guardedDb,targetId,{...input.patch,expected_version:input.expected_revision,reason:input.reason},actor,{mutationId,sourceEventId:input.evidence_event_id});
      else await transitionTask(guardedDb,targetId,{expected_status:input.expected_status,status:input.new_status,deferred_until:input.deferred_until,reason:input.reason},{mutationId,expectedVersion:input.expected_revision});
    } catch(error) {
      if (/CHECK constraint failed/.test(String(error))) fail('scope_revision_conflict','Explicit evidence or target changed during the write');
      throw error;
    }
  }
  const result={ok:true,duplicate:Boolean(already),request_id:input.request_id,status:'applied',applied_count:already?0:1,
    revision:input.expected_revision+1,results:[{operation_id:input.request_id,status:already?'duplicate':'applied',entity_id:targetId}]};
  await db.prepare('UPDATE mcp_explicit_requests SET result_json=?1 WHERE request_id=?2').bind(stableJson(result),input.request_id).run();
  return result;
}
