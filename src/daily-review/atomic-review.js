import { DomainError } from '../domain/errors.js';
import { nowIso, normalizeIso, stableJson, sha256Hex, requireStableId } from '../domain/utils.js';
import { insertRows } from '../domain/insert-rows.js';
import { prepareKnowledgeCreation, knowledgeCreationStatements, prepareKnowledgeSource, knowledgeSourceStatements } from '../domain/knowledge.js';
import { prepareTaskCreation, taskCreationStatements } from '../domain/tasks.js';
import { prepareInsightCreation, insightCreationStatements } from '../domain/insights.js';
import { prepareRelationCreation, relationCreationStatements } from '../domain/relations.js';
import { parse, fingerprint, withTaskCreationEligibility, getSafeReviewBatch, currentScope, contextForScope, validateAdditions, evidenceIds, scheduledRunId } from '../mcp/safe-review.js';
import { dailyReviewSchema, reviewPacketSchema, reviewResultSchema } from '../mcp/safe-schemas.js';
import { recordComponentStatus } from '../resilience/status.js';
import { eventReviewSummary } from '../context/owner-judgment.js';
import { getPendingReviewTotal } from './service.js';

export const ATOMIC_PROTOCOL = 'atomic-daily-review-1';
const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
const tables = { knowledge: ['knowledge','knowledge_id'], task: ['tasks','task_id'], insight: ['insights','insight_id'], relation: ['relations','relation_id'] };

export async function getDailyReviewPacket(db, raw, actor, options = {}) {
  const input = parse(reviewPacketSchema, raw);
  const batch = await getSafeReviewBatch(db, { limit: input.limit }, { includeReporting: input.include_reporting !== false });
  const scope = await currentScope(db, batch);
  const context = await contextForScope(db, scope, input.context_limit, actor, options);
  const {additions_request_id,outcomes_request_id,...review_identity}=batch.review_identity;
  const saved = await db.prepare(`SELECT event_id,knowledge_id,status,version FROM (
    SELECT s.event_id,k.knowledge_id,k.status,k.version,
    row_number() OVER (PARTITION BY s.event_id ORDER BY k.updated_at DESC,k.knowledge_id) AS position
    FROM knowledge_sources s JOIN knowledge k ON k.knowledge_id=s.knowledge_id
    WHERE k.sensitivity<>'restricted' AND s.event_id IN (SELECT value FROM json_each(?1))) WHERE position<=5`).bind(stableJson(batch.events.map(e=>e.event_id))).all();
  const response = { ...batch, events:batch.events.map(event=>({...event,
    saved_knowledge:saved.results.filter(row=>row.event_id===event.event_id).slice(0,5).map(({event_id,...row})=>row)})),
    review_identity, context: {...context.context,source_events:context.context.source_events.map(withTaskCreationEligibility)}, context_snapshot_id: context.context_snapshot_id,
    protocol: ATOMIC_PROTOCOL };
  if (new TextEncoder().encode(JSON.stringify(response)).length > 64 * 1024)
    fail('context_budget_exceeded','Reduce batch/context limits before reviewing',413);
  return response;
}

function replay(row, hash, actor) {
  if (row.actor !== actor || row.fingerprint !== hash) fail('idempotency_conflict','Request identity has different content or principal');
  if (JSON.parse(row.payload_json).protocol !== ATOMIC_PROTOCOL) fail('review_protocol_conflict','Request belongs to the legacy protocol');
  if (!row.result_json) fail('review_protocol_conflict','Atomic request has no final result');
  const result = JSON.parse(row.result_json);
  return { ...result, duplicate: true, applied_count: 0, results: result.results.map(item => ({...item,status:'duplicate'})) };
}

async function readDailyReporting(db, runIds) {
  const {results:receipts} = await db.prepare(`SELECT r.event_id,r.event_revision,r.status,r.resolution,
    CASE WHEN r.status='processed' AND r.resolution='no_entity_required' THEN EXISTS(
      SELECT 1 FROM knowledge_sources s INDEXED BY idx_knowledge_sources_event
      JOIN knowledge k ON k.knowledge_id=s.knowledge_id
      WHERE s.event_id=r.event_id AND s.relation='supports' AND s.created_at<r.created_at
      AND k.status IN ('active','candidate','needs_review') AND k.sensitivity<>'restricted'
    ) ELSE 0 END AS prior_knowledge_source
    FROM daily_review_receipts r WHERE r.run_id IN (SELECT value FROM json_each(?1))`)
    .bind(stableJson(runIds)).all();
  const currentDailyJudgments = new Map(receipts.filter(row=>row.status==='needs_review').map(row=>[row.event_id,row.event_revision]));
  const withoutAdditions = receipts.filter(row=>row.status==='processed' && row.resolution==='no_entity_required');
  return {
    pending_total: await getPendingReviewTotal(db),
    ...await eventReviewSummary(db,{currentDailyJudgments}),
    no_entity_required: {
      processed: withoutAdditions.length,
      with_prior_knowledge_source: withoutAdditions.filter(row=>row.prior_knowledge_source).length
    }
  };
}

// Read-only uncertainty recovery. Never returns input payload, scopes or content.
export async function getDailyReviewResult(db, query, actor) {
  query = parse(reviewResultSchema, query);
  if (query.request_ids) {
    const ids = [...new Set(query.request_ids)];
    const {results:rows} = await db.prepare(`SELECT request_id,result_json FROM mcp_review_requests
      WHERE actor=?1 AND request_id IN (SELECT value FROM json_each(?2))
      AND json_extract(payload_json,'$.protocol')=?3 AND result_json IS NOT NULL`)
      .bind(actor,stableJson(ids),ATOMIC_PROTOCOL).all();
    const found = new Set(rows.map(row=>row.request_id));
    const missing = ids.filter(id=>!found.has(id));
    // Sum persisted originals, never zero-count replay responses. One read and
    // no payload content or writes; an incomplete selection has no total.
    const runs = new Map(rows.map(row=>{const result=JSON.parse(row.result_json);return [result.run_id,result];}));
    const summary = {batch_count:runs.size,noop_count:0,applied_count:0,
      event_outcomes:{total:0,processed:0,needs_review:0,archived:0,applied_events:0}};
    for (const result of runs.values()) {
      if (result.status === 'noop') summary.noop_count++;
      summary.applied_count += result.applied_count;
      for (const key of Object.keys(summary.event_outcomes)) summary.event_outcomes[key] += result.event_outcomes[key];
    }
    const result = {found:missing.length===0,request_ids:ids,missing_request_ids:missing,summary:missing.length?null:summary};
    if (result.found && query.include_reporting) {
      result.reporting = await readDailyReporting(db,[...runs.keys()]);
    }
    return result;
  }
  const requestId = requireStableId(query.request_id,'request_id');
  const runId = query.run_id ? requireStableId(query.run_id,'run_id') : null;
  const row = await db.prepare('SELECT * FROM mcp_review_requests WHERE request_id=?1').bind(requestId).first();
  if (!row || row.actor !== actor || runId && row.run_id !== runId) return { found: false, request_id: requestId };
  if (JSON.parse(row.payload_json).protocol !== ATOMIC_PROTOCOL) return { found:false,request_id:requestId };
  return { found:true, result:JSON.parse(row.result_json) };
}

async function loadCreationState(db, input, entities) {
  const ids = [...new Set(input.additions.flatMap(item => [item.knowledge_id,item.task_id,item.insight_id,item.relation_id,item.target_id]).filter(Boolean)
    .concat(entities.map(e => e.id)))];
  const rows = await db.batch([
    ...Object.values(tables).map(([table,key]) => db.prepare(`SELECT * FROM ${table} WHERE ${key} IN (SELECT value FROM json_each(?1))`).bind(stableJson(ids))),
    db.prepare('SELECT knowledge_id,event_id,relation FROM knowledge_sources WHERE knowledge_id IN (SELECT value FROM json_each(?1))').bind(stableJson(ids))
  ]);
  return { ...Object.fromEntries(Object.entries(tables).map(([type,[,key]],i) => [type,new Map(rows[i].results.map(row => [row[key],row]))])),
    sources: new Set(rows[4].results.map(row => stableJson([row.knowledge_id,row.event_id,row.relation]))) };
}

function validateOutcomes(input, scope) {
  const seen = new Set();
  if (input.outcomes.length !== scope.sources.length) fail('cross_batch_event','Outcomes must cover exactly the batch once');
  for (const outcome of input.outcomes) {
    if (seen.has(outcome.event_id) || !scope.sources.some(e => e.event_id === outcome.event_id)) fail('cross_batch_event','Outcomes must cover exactly the batch once');
    seen.add(outcome.event_id);
    const related = input.additions.filter(item => evidenceIds(item).includes(outcome.event_id));
    if (outcome.status === 'processed' && outcome.resolution === 'deferred' || outcome.status !== 'processed' && outcome.resolution === 'applied' ||
      outcome.resolution === 'applied' && !related.length || outcome.status === 'archived' && related.length)
      fail('validation_error','Outcome resolution does not match the explicit additions',400);
  }
}

// This assertion is the first statement of the SAME batch as every domain row,
// revision, receipt and final result. No lease exists during semantic reasoning.
function scopeAssertion(db, scope, expected, sourceExpectations) {
  const entityChecks = Object.entries(tables).map(([type,[table,key]]) => `NOT EXISTS (
    SELECT 1 FROM json_each(?1,'$.expected') j LEFT JOIN ${table} e ON e.${key}=json_extract(j.value,'$.id')
    WHERE json_extract(j.value,'$.type')='${type}' AND
      ((json_extract(j.value,'$.absent')=1 AND e.${key} IS NOT NULL) OR
       (json_extract(j.value,'$.absent')=0 AND (e.${key} IS NULL OR e.version<>json_extract(j.value,'$.version')
        OR e.content_hash<>json_extract(j.value,'$.content_hash') OR e.sensitivity<>json_extract(j.value,'$.sensitivity')))))`).join(' AND ');
  return db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?2,CASE WHEN
    NOT EXISTS (SELECT 1 FROM json_each(?1,'$.sources') j LEFT JOIN events_with_review_status e ON e.event_id=json_extract(j.value,'$.event_id')
      WHERE e.event_id IS NULL OR e.content_hash<>json_extract(j.value,'$.content_hash') OR e.sensitivity<>json_extract(j.value,'$.sensitivity')
        OR e.evidence_basis<>json_extract(j.value,'$.evidence_basis') OR e.status<>'pending'
        OR EXISTS (SELECT 1 FROM daily_review_receipts r WHERE r.event_id=e.event_id AND r.event_revision=e.content_hash)
        OR EXISTS (SELECT 1 FROM daily_review_claims c WHERE c.event_id=e.event_id)
        OR EXISTS (SELECT 1 FROM mcp_review_requests r,json_each(r.scope_json,'$.sources') s
          WHERE json_extract(r.payload_json,'$.protocol') IS NULL AND json_extract(s.value,'$.event_id')=e.event_id
            AND NOT EXISTS (SELECT 1 FROM daily_review_receipt_requests f WHERE f.run_id=r.run_id))
        OR EXISTS (SELECT 1 FROM daily_review_sources s JOIN daily_review_commits c ON c.run_id=s.run_id
          WHERE s.event_id=e.event_id AND c.status IN ('running','partial')))
    AND ${entityChecks}
    AND NOT EXISTS (SELECT 1 FROM json_each(?1,'$.source_expectations') j
      WHERE EXISTS (SELECT 1 FROM knowledge_sources s WHERE s.knowledge_id=json_extract(j.value,'$[0]')
        AND s.event_id=json_extract(j.value,'$[1]') AND s.relation=json_extract(j.value,'$[2]')) <> json_extract(j.value,'$[3]'))
    THEN 1 ELSE 0 END`).bind(stableJson({...scope,expected,source_expectations:sourceExpectations}),`atomic-assertion:${crypto.randomUUID()}`);
}

export async function commitDailyReview(db, raw, actor, options = {}) {
  const input=parse(dailyReviewSchema,raw), hash=await fingerprint(actor,input);
  try { return await commitDailyReviewAttempt(db,input,hash,actor,options); }
  catch(error) {
    if (['d1_free_limit_exceeded','emergency_read_only'].includes(error?.code)) throw error;
    const saved=await db.prepare('SELECT * FROM mcp_review_requests WHERE request_id=?1').bind(input.request_id).first();
    if(saved) return replay(saved,hash,actor);
    throw error;
  }
}

async function commitDailyReviewAttempt(db, input, hash, actor, options) {
  const previous = await db.prepare('SELECT * FROM mcp_review_requests WHERE request_id=?1').bind(input.request_id).first();
  if (previous) return replay(previous,hash,actor);
  if (/^review:\d{4}-/.test(input.run_id)) {
    const match = /^review:(\d{4}-\d{2}-\d{2}):[a-f0-9]{16}$/.exec(input.run_id);
    if (!match || !Number.isFinite(Date.parse(`${match[1]}T00:00:00Z`)) ||
      new Date(`${match[1]}T00:00:00Z`).toISOString().slice(0,10) !== match[1] ||
      input.run_id !== await scheduledRunId(input.batch_id,match[1]) || input.request_id !== `${input.run_id}:commit`)
      fail('run_identity_mismatch','Copy the packet review_identity unchanged');
  }
  const scope = await currentScope(db,input);
  const match = /^review-context:([1-9]|10):[a-f0-9]{64}$/.exec(input.context_snapshot_id);
  if (!match) fail('context_snapshot_conflict','Missing reviewed context identity');
  const context = await contextForScope(db,scope,Number(match[1]),actor,options);
  if (context.context_snapshot_id !== input.context_snapshot_id) fail('context_snapshot_conflict','Context changed or belongs to another principal');
  const state = await loadCreationState(db,input,context.entities);
  const normalized = await validateAdditions(db,input,scope,context.entities,state.knowledge);
  validateOutcomes(input,scope);
  scope.targets=normalized.targets;
  const at = nowIso(), events = new Map(scope.sources.map(e => [e.event_id,e]));
  const entities = new Set([...context.entities.map(e => `${e.type}:${e.id}`),...scope.sources.map(e => `event:${e.event_id}`)]);
  const plans = { knowledge:[],task:[],insight:[],relation:[] }, links = [], sourceExpectations = [], results = [], expected = new Map();
  for (const target of normalized.targets) {
    const row = state[target.type].get(target.id);
    if (!row || row.version !== target.version || row.sensitivity !== target.sensitivity) fail('scope_revision_conflict','Reviewed target changed');
    expected.set(`${target.type}:${target.id}`,{...target,absent:0,content_hash:row.content_hash});
  }
  for (const op of normalized.operations) {
    let plan, type = op.type.replace('_create','');
    if (op.type === 'knowledge_add_source') {
      const key = stableJson([op.target_id,op.input.event_id,op.input.relation]);
      plan = await prepareKnowledgeSource(db,op.target_id,op.input,{knowledge:state.knowledge.get(op.target_id),event:events.get(op.input.event_id),existing:state.sources.has(key),at});
      if (!sourceExpectations.some(e => stableJson(e.slice(0,3)) === key))
        sourceExpectations.push([op.target_id,op.input.event_id,op.input.relation,state.sources.has(key)?1:0]);
      if (!plan.existing) links.push(plan.row);
      state.sources.add(key);
    } else {
      const existing = state[type].get(op.target_id) ?? null, opts = {events,entities,existing,at};
      if (type === 'knowledge') plan = await prepareKnowledgeCreation(db,op.input,actor,opts);
      if (type === 'task') plan = await prepareTaskCreation(db,op.input,opts);
      if (type === 'insight') plan = await prepareInsightCreation(db,op.input,opts);
      if (type === 'relation') plan = await prepareRelationCreation(db,op.input,opts);
      plans[type].push(plan);
      expected.set(`${type}:${plan.id}`,existing ? {type,id:plan.id,absent:0,version:existing.version,content_hash:existing.content_hash,sensitivity:existing.sensitivity} : {type,id:plan.id,absent:1});
      entities.add(`${type}:${plan.id}`);
      if (type === 'knowledge') {
        state.knowledge.set(plan.id,existing ?? plan.normalized);
        for (const id of plan.normalized.source_event_ids) state.sources.add(stableJson([plan.id,id,'supports']));
      }
    }
    results.push({operation_id:op.operation_id,status:plan.existing?'duplicate':'applied',entity_id:op.target_id});
  }
  // Sources created earlier in this same request must be checked against their
  // initial DB state, never against our planned inserts.
  for (const row of sourceExpectations) if (expected.get(`knowledge:${row[0]}`)?.absent) row[3]=0;
  const count = type => plans[type].filter(p => !p.existing).length;
  const result = {ok:true,duplicate:false,request_id:input.request_id,run_id:input.run_id,batch_id:input.batch_id,
    status:scope.sources.length?'success':'noop',applied_count:results.filter(r=>r.status==='applied').length,results,
    event_outcomes:{total:input.outcomes.length,processed:input.outcomes.filter(o=>o.status==='processed').length,
      needs_review:input.outcomes.filter(o=>o.status==='needs_review').length,archived:input.outcomes.filter(o=>o.status==='archived').length,
      applied_events:input.outcomes.filter(o=>o.resolution==='applied').length}};
  const operations = await Promise.all(normalized.operations.map(async(op,position)=>[input.run_id,op.operation_id,position,op.type,op.target_id,
    await sha256Hex(stableJson(op)),'completed',null,at,at]));
  const statements = [scopeAssertion(db,scope,[...expected.values()],sourceExpectations),
    ...insertRows(db,'review_runs',['run_id','scheduled_for','started_at','completed_at','status','model','events_seen','knowledge_created','knowledge_updated',
      'tasks_updated','relations_created','insights_created','needs_review_count','failure_code','created_at','updated_at'],
      [[input.run_id,input.scheduled_for?normalizeIso(input.scheduled_for,'scheduled_for'):null,at,at,result.status,input.model??'client:model-undisclosed',
        scope.sources.length,count('knowledge'),0,count('task'),count('relation'),count('insight'),result.event_outcomes.needs_review,null,at,at]]),
    ...insertRows(db,'daily_review_commits',['run_id','batch_id','bundle_hash','mode','model','source_event_ids_json','source_count','operation_count','status','failure_code','created_at','updated_at'],
      [[input.run_id,input.batch_id,`${ATOMIC_PROTOCOL}:${hash}`,scope.sources.length?'normal':'noop',input.model??'client:model-undisclosed',
        stableJson(scope.sources.map(e=>e.event_id)),scope.sources.length,operations.length,result.status,null,at,at]]),
    ...knowledgeCreationStatements(db,plans.knowledge),...knowledgeSourceStatements(db,links),...taskCreationStatements(db,plans.task),
    ...insightCreationStatements(db,plans.insight),...relationCreationStatements(db,plans.relation),
    ...insertRows(db,'daily_review_sources',['run_id','event_id','position','target_status','applied_at'],
      scope.sources.map((e,i)=>[input.run_id,e.event_id,i,input.outcomes.find(o=>o.event_id===e.event_id).status,at])),
    ...insertRows(db,'daily_review_operations',['run_id','operation_id','position','operation_type','target_id','content_hash','status','error_code','created_at','updated_at'],operations),
    ...insertRows(db,'daily_review_receipt_requests',['request_id','run_id','actor','fingerprint','result_json','created_at'],[[input.request_id,input.run_id,actor,hash,stableJson(result),at]]),
    ...insertRows(db,'daily_review_receipts',['request_id','run_id','batch_id','event_id','event_revision','status','resolution','created_at'],
      input.outcomes.map(o=>[input.request_id,input.run_id,input.batch_id,o.event_id,events.get(o.event_id).content_hash,o.status,o.resolution,at])),
    ...insertRows(db,'mcp_review_requests',['request_id','run_id','actor','fingerprint','scope_json','payload_json','result_json','created_at'],
      [[input.request_id,input.run_id,actor,hash,stableJson(scope),stableJson({protocol:ATOMIC_PROTOCOL,input}),stableJson(result),at]])];
  try { await db.batch(statements); }
  catch (error) {
    const saved = await db.prepare('SELECT * FROM mcp_review_requests WHERE request_id=?1').bind(input.request_id).first();
    if (saved) return replay(saved,hash,actor);
    if (/constraint/i.test(String(error))) fail('scope_revision_conflict','Sources, legacy claims or identity changed; no records were committed');
    throw error;
  }
  try { await recordComponentStatus(db,{component:'daily_review',status:'ok',detail:{run_id:input.run_id,mode:result.status==='noop'?'noop':'normal',model:input.model??'client:model-undisclosed'},updated_at:at}); }
  catch { console.error(JSON.stringify({event:'daily_review_health_record_failed',run_id:input.run_id})); }
  return result;
}
