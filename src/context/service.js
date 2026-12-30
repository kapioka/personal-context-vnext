import { temporalRecall } from './temporal-recall.js';
import { recallPlan, fallbackCtes, fallbackOrder } from './recall-fallback.js';
import { DomainError } from '../domain/errors.js';
import { buildMemoryView, MEMORY_VIEWS, REVIEW_TRIGGERS } from './memory-review.js';
import { EVIDENCE_BASES, SENSITIVITIES } from '../domain/constants.js';
import { nowIso, requireEnum, requireStableId, requireText, sha256Hex, stableJson } from '../domain/utils.js';
import { getTask } from '../domain/tasks.js';
import { readTaskCurrent,withResumeNote } from '../domain/task-current.js';

const RANK = { normal: 0, sensitive: 1, restricted: 2 };
const SOURCE = {
  task: { table: 'tasks', id: 'task_id', revision: 'version' },
  knowledge: { table: 'knowledge', id: 'knowledge_id', revision: 'version' },
  event: { table: 'events', id: 'event_id', revision: 'content_hash' }
};
export const PACKET_MAX_BYTES = 8192;
const bytes = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const fail = (message, code = 'validation_error', status = 400) => { throw new DomainError(code, message, status); };

export function contextEnabled(env) { return env.COGNITIVE_SUPPORT_ENABLED === 'true'; }
export function relatedKnowledgeEnabled(env, actor) {
  return env.CONTEXT_RELATED_KNOWLEDGE_ENABLED === 'true' &&
    (actor.startsWith('access:') || actor.startsWith('access-mcp:'));
}
export function scopedRelationEnabled(env, actor) {return env.CONTEXT_SCOPED_RELATION_ENABLED==='true'&&relatedKnowledgeEnabled(env,actor);}
export function requireContextEnabled(env) {
  if (!contextEnabled(env)) fail('Cognitive support is disabled', 'context_disabled', 404);
}
function strings(value, field, max = 8) {
  if (!Array.isArray(value) || value.length > max) fail(`${field} must be a bounded array`);
  return value.map(item => requireText(item, field, { max: 400 }));
}
function target(input) {
  return {
    target_type: requireEnum(input.target_type, 'target_type', ['task', 'project']),
    target_id: input.target_type === 'project'
      ? requireText(input.target_id, 'target_id', { max: 300 })
      : requireStableId(input.target_id, 'target_id')
  };
}
function integer(value, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) fail(`${field} is invalid`);
  return value;
}
function exact(input, keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Expected an object');
  if (Object.keys(input).some(key => !keys.includes(key))) fail('Unsupported input field');
}
async function sourceRow(db, reference) {
  const source = SOURCE[reference.type];
  if (!source) fail('Unknown source type');
  return db.prepare(`SELECT * FROM ${source.table} WHERE ${source.id} = ?1`).bind(reference.id).first();
}
function revision(row, type) { return String(row[SOURCE[type].revision]); }
const PROJECT_SNAPSHOT_SQL = `SELECT json_group_array(json_array(task_id,version,sensitivity)) AS snapshot
  FROM (SELECT task_id,version,sensitivity FROM tasks WHERE project_key = ?1 ORDER BY task_id)`;
async function projectSnapshot(db, id) {
  return (await db.prepare(PROJECT_SNAPSHOT_SQL).bind(id).first()).snapshot;
}
function reference(input) {
  exact(input, ['type', 'id', 'revision']);
  return {
    type: requireEnum(input.type, 'reference type', Object.keys(SOURCE)),
    id: requireStableId(input.id, 'reference id'),
    revision: requireText(input.revision, 'reference revision', { max: 100 })
  };
}
function decisionCheck(input) {
  exact(input, ['knowledge_id', 'version', 'conditions', 'reopen_conditions']);
  if (!Array.isArray(input.conditions) || input.conditions.length > 4) fail('Invalid decision conditions');
  return {
    knowledge_id: requireStableId(input.knowledge_id, 'knowledge_id'),
    version: integer(input.version, 'decision version', 1, Number.MAX_SAFE_INTEGER),
    conditions: input.conditions.map(item => {
      exact(item, ['key', 'value']);
      return { key: requireStableId(item.key, 'condition key'), value: requireText(item.value, 'condition value', { max: 300 }) };
    }),
    reopen_conditions: strings(input.reopen_conditions ?? [], 'reopen_conditions', 4)
  };
}
export async function getResumeCapsule(db, input, version = null, options={}) {
  const t = target(input);
  const row = version === null
    ? await db.prepare('SELECT * FROM resume_capsule_revisions WHERE target_type = ?1 AND target_id = ?2 ORDER BY version DESC LIMIT 1')
      .bind(t.target_type, t.target_id).first()
    : await db.prepare('SELECT * FROM resume_capsule_revisions WHERE target_type = ?1 AND target_id = ?2 AND version = ?3')
      .bind(t.target_type, t.target_id, integer(version, 'version', 1, Number.MAX_SAFE_INTEGER)).first();
  if(!row)return null;
  const capsule=decodeCapsule(row);
  if(version!==null)return capsule; // explicit version reads are immutable history
  const state=await capsuleState(db,capsule);
  if(t.target_type==='task'){
    const base=options.current?.task_id===t.target_id?options.current:await readTaskCurrent(db,await getTask(db,t.target_id));
    const current=withResumeNote(base,capsule,state);
    return {...capsule,current,current_state:current.current_state,next_step:current.next_step,
      unresolved:state.status==='ready'&&current.actionable?capsule.unresolved:[],snapshot_state:state,current_source:'live_d1_task'};
  }
  return {...capsule,current_state:state.status==='ready'?capsule.current_state:null,next_step:state.status==='ready'?capsule.next_step:null,
    unresolved:state.status==='ready'?capsule.unresolved:[],snapshot_state:state,current_source:'live_d1_project_snapshot'};
}
function decodeCapsule(row) {
  return { ...JSON.parse(row.content_json), version: Number(row.version), request_id: row.request_id, updated_at: row.created_at };
}

export async function saveResumeCapsule(db, input, actor = 'owner') {
  exact(input, ['request_id', 'expected_version', 'target_type', 'target_id', 'goal', 'current_state', 'next_step', 'unresolved', 'invalidation_conditions', 'references', 'decision_checks', 'evidence_basis', 'sensitivity']);
  const requestId = requireStableId(input.request_id, 'request_id');
  const expectedVersion = integer(input.expected_version, 'expected_version', 0, Number.MAX_SAFE_INTEGER - 1);
  if (!Array.isArray(input.references ?? []) || (input.references ?? []).length > 8) fail('Invalid references');
  if (!Array.isArray(input.decision_checks ?? []) || (input.decision_checks ?? []).length > 4) fail('Invalid decision_checks');
  const content = {
    ...target(input),
    goal: requireText(input.goal, 'goal', { max: 800 }),
    current_state: requireText(input.current_state, 'current_state', { max: 1000 }),
    next_step: requireText(input.next_step, 'next_step', { max: 600 }),
    unresolved: strings(input.unresolved ?? [], 'unresolved'),
    invalidation_conditions: strings(input.invalidation_conditions ?? [], 'invalidation_conditions'),
    references: (input.references ?? []).map(reference),
    decision_checks: (input.decision_checks ?? []).map(decisionCheck),
    evidence_basis: requireEnum(input.evidence_basis, 'evidence_basis', EVIDENCE_BASES),
    sensitivity: requireEnum(input.sensitivity ?? 'normal', 'sensitivity', SENSITIVITIES)
  };
  if (bytes(content) > 8192) fail('Capsule exceeds 8 KiB', 'payload_too_large', 413);
  const hash = await sha256Hex(stableJson({ content, expected_version: expectedVersion, actor }));
  const existing = await db.prepare('SELECT * FROM resume_capsule_revisions WHERE request_id = ?1').bind(requestId).first();
  if (existing) {
    if (existing.content_hash !== hash) fail('Request ID was used for different content', 'capsule_identity_conflict', 409);
    return { saved: true, duplicate: true, capsule: decodeCapsule(existing) };
  }
  // Pin sources in the INSERT predicate as well as checking them here. A source
  // update between validation and insertion must not make a new capsule look fresh.
  const guards = [];
  const params = [requestId, content.target_type, content.target_id, expectedVersion + 1, stableJson(content), hash, actor, nowIso(), expectedVersion];
  const guardSource = async ref => {
    const row = await sourceRow(db, ref);
    if (!row) fail('Referenced source does not exist', 'capsule_source_missing', 404);
    if (revision(row, ref.type) !== ref.revision) fail('Referenced source changed', 'capsule_source_conflict', 409);
    if (RANK[row.sensitivity] > RANK[content.sensitivity]) fail('Capsule sensitivity cannot be lower than its sources', 'capsule_sensitivity_conflict', 422);
    const spec = SOURCE[ref.type];
    params.push(ref.id, ref.revision, row.sensitivity);
    guards.push(`EXISTS (SELECT 1 FROM ${spec.table} WHERE ${spec.id} = ?${params.length - 2} AND CAST(${spec.revision} AS TEXT) = ?${params.length - 1} AND sensitivity = ?${params.length})`);
    return row;
  };
  if (content.target_type === 'task') {
    const row = await sourceRow(db, { type: 'task', id: content.target_id });
    if (!row) fail('Target task does not exist', 'task_not_found', 404);
    const ref = { type: 'task', id: content.target_id, revision: revision(row, 'task') };
    await guardSource(ref);
    // The target snapshot is stored separately from client evidence references.
    content.target_revision = ref.revision;
    params[4] = stableJson(content);
  } else {
    params.push(content.target_id);
    guards.push(`EXISTS (SELECT 1 FROM tasks WHERE project_key = ?${params.length})`);
    const project = await db.prepare('SELECT COUNT(*) AS total, SUM(version) AS revisions, MAX(CASE sensitivity WHEN \'restricted\' THEN 2 WHEN \'sensitive\' THEN 1 ELSE 0 END) AS sensitivity FROM tasks WHERE project_key = ?1').bind(content.target_id).first();
    if (project.sensitivity === null) fail('Project has no task', 'project_not_found', 404);
    if (Number(project.sensitivity) > RANK[content.sensitivity]) fail('Capsule sensitivity cannot be lower than its project', 'capsule_sensitivity_conflict', 422);
    guards.push(`NOT EXISTS (SELECT 1 FROM tasks WHERE project_key = ?${params.length} AND CASE sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END > ${RANK[content.sensitivity]})`);
    const snapshot = await projectSnapshot(db, content.target_id);
    content.target_revision = await sha256Hex(snapshot);
    params.push(snapshot);
    guards.push(`(${PROJECT_SNAPSHOT_SQL.replace('?1', `?${params.length - 1}`).replace(' AS snapshot', '')}) = ?${params.length}`);
  }
  params[4] = stableJson(content);
  if (bytes(content) > 8192) fail('Capsule exceeds 8 KiB', 'payload_too_large', 413);
  for (const ref of content.references) await guardSource(ref);
  for (const check of content.decision_checks) {
    const row = await guardSource({ type: 'knowledge', id: check.knowledge_id, revision: String(check.version) });
    if (row.kind !== 'decision' || row.status !== 'active') fail('Decision checks require an active Decision', 'decision_not_active', 422);
  }
  let row;
  try {
    row = await db.prepare(`INSERT INTO resume_capsule_revisions
      (request_id,target_type,target_id,version,content_json,content_hash,actor,created_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8
      WHERE COALESCE((SELECT MAX(version) FROM resume_capsule_revisions WHERE target_type = ?2 AND target_id = ?3),0) = ?9
        AND ${guards.join(' AND ')} RETURNING *`).bind(...params).first();
  } catch (error) {
    if (!/UNIQUE constraint/.test(String(error))) throw error;
  }
  if (!row) {
    const replay = await db.prepare('SELECT * FROM resume_capsule_revisions WHERE request_id = ?1').bind(requestId).first();
    if (replay?.content_hash === hash) return { saved: true, duplicate: true, capsule: decodeCapsule(replay) };
    fail('Capsule or source changed; reload before saving', 'capsule_version_conflict', 409);
  }
  return { saved: true, duplicate: false, capsule: decodeCapsule(row) };
}

async function capsuleState(db, capsule) {
  const stale = [];
  const refs = [...capsule.references,...capsule.decision_checks.map(c=>({type:'knowledge',id:c.knowledge_id,revision:String(c.version)}))];
  if (capsule.target_type === 'task') refs.push({ type: 'task', id: capsule.target_id, revision: capsule.target_revision });
  for (const ref of refs) {
    const row = await sourceRow(db, ref);
    if (!row || revision(row, ref.type) !== ref.revision || RANK[row.sensitivity]>RANK[capsule.sensitivity]) stale.push(ref);
  }
  if (capsule.target_type === 'project') {
    if (await sha256Hex(await projectSnapshot(db, capsule.target_id)) !== capsule.target_revision) stale.push({ type: 'project', id: capsule.target_id, revision: capsule.target_revision });
  }
  return { status: stale.length ? 'stale' : 'ready', changed_sources: stale, requires_confirmation: capsule.invalidation_conditions };
}
function facts(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 16) fail('Invalid observed facts');
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [requireStableId(key, 'fact key'), requireText(value, 'fact value', { max: 300 })]));
}
async function decisions(db, capsule, observed) {
  const out = [];
  for (const check of capsule?.decision_checks ?? []) {
    const row = await sourceRow(db, { type: 'knowledge', id: check.knowledge_id });
    let gate = 'unknown';
    if (!row || row.status !== 'active' || row.kind !== 'decision' || Number(row.version) !== check.version) gate = 'review_required';
    else if (check.conditions.some(condition => Object.hasOwn(observed, condition.key) && observed[condition.key] !== condition.value)) gate = 'review_required';
    else if (check.conditions.length && check.conditions.every(condition => observed[condition.key] === condition.value) && check.reopen_conditions.length === 0) gate = 'reuse';
    out.push({ knowledge_id: check.knowledge_id, version: row?.version ?? null, title: row?.title ?? null,
      statement: row?.statement?.slice(0, 600) ?? null, statement_truncated: (row?.statement?.length ?? 0) > 600, gate,
      conditions: check.conditions, reopen_conditions: check.reopen_conditions });
  }
  return out;
}

export async function getContextPacket(db, input, options = {}) {
  exact(input, ['target_type', 'target_id', 'mode', 'query', 'observed_facts', 'sensitivity', 'related', 'memory_view', 'review_trigger', 'review_query', 'relation_type','as_of','known_at','review_duplicates']);
  if ('as_of' in input || 'known_at' in input) {
    if (!options.temporalRecallEnabled) fail('Temporal recall is disabled','context_temporal_disabled',404);
    if (!input.as_of || input.target_type!=='knowledge' || ['related','relation_type','memory_view','review_trigger','review_query','observed_facts','review_duplicates'].some(key=>Object.hasOwn(input,key))) fail('Temporal recall requires an explicit instant and Knowledge ID or query without another view');
    return temporalRecall(db,input);
  }
  if ('review_duplicates' in input) {
    if(input.review_duplicates!==true||input.memory_view!=='dreaming_review')fail('Duplicate review requires explicit dreaming_review');
    if(!options.duplicateReviewEnabled||!options.memoryReviewEnabled)fail('Duplicate review is disabled','context_duplicate_disabled',404);
  }
  const expand = Object.hasOwn(input, 'related');
  if (input.related==='two_hop') {
    if (!options.scopedRelationEnabled || !options.relatedKnowledgeEnabled) fail('Scoped Relation is disabled','context_scoped_relation_disabled',404);
    if (input.target_type!=='knowledge' || !input.target_id || !input.relation_type || ['query','observed_facts','memory_view','review_trigger','review_query'].some(key=>Object.hasOwn(input,key))) fail('Scoped Relation requires one explicit Knowledge ID and relation type');
    requireEnum(input.relation_type,'relation_type',FOCUSED_RELATION_TYPES);
    return scopedRelationPacket(db,input);
  }
  if (expand) {
    requireEnum(input.related, 'related', ['one_hop']);
    if (input.target_type !== 'knowledge' || (!input.target_id && !input.query)) {
      fail('Related Knowledge requires a Knowledge ID or query');
    }
    if (!options.relatedKnowledgeEnabled) fail('Related Knowledge is disabled', 'context_related_disabled', 404);
  }
  if ('relation_type' in input) {
    requireEnum(input.relation_type, 'relation_type', FOCUSED_RELATION_TYPES);
    if (!expand || input.target_type !== 'knowledge' || !input.target_id || 'query' in input || 'memory_view' in input) {
      fail('Focused Relation requires related=one_hop and one explicit Knowledge ID, without a query or memory view');
    }
  }
  if ('memory_view' in input) {
    const view = requireEnum(input.memory_view, 'memory_view', MEMORY_VIEWS);
    if (!options.memoryReviewEnabled) fail('Memory review is disabled', 'context_memory_review_disabled', 404);
    if (input.target_type !== 'knowledge' || (!input.target_id && !input.query) || 'observed_facts' in input) {
      fail('Memory view requires an explicit Knowledge ID or query');
    }
    if (view === 'dreaming_review') {
      if (!input.target_id || 'query' in input) fail('Dreaming review requires one explicit Knowledge ID');
      requireEnum(input.review_trigger, 'review_trigger', REVIEW_TRIGGERS);
      if ('review_query' in input) requireText(input.review_query, 'review_query', { max: 100 });
    } else if ('review_trigger' in input || 'review_query' in input) {
      fail('Review trigger and query are only for dreaming_review');
    }
    const packet = await getKnowledgePacket(db, input, expand);
    return buildMemoryView(db, input, packet, input.review_query ? () => getKnowledgePacket(db, {
      target_type: 'knowledge', query: input.review_query, mode: 'low_load', sensitivity: input.sensitivity
    }, false) : null);
  }
  if ('review_trigger' in input || 'review_query' in input) fail('A memory view is required');
  if (input.target_type === 'knowledge') {
    const exactPacket = await getKnowledgePacket(db, input, expand);
    // Pilot only; preserve exact matches, direct IDs, explicit Relation and
    // Dreaming paths unchanged. At most one extra read, with no mutations.
    if (!options.lexicalRecallEnabled || expand || input.target_id || !input.query || exactPacket.knowledge.length || exactPacket.bounds.has_more) return exactPacket;
    const plan = recallPlan(input.query);
    if (!plan) return exactPacket;
    return getKnowledgePacket(db, input, false, plan);
  }
  const t = target(input);
  const mode = requireEnum(input.mode ?? 'normal', 'mode', ['normal', 'low_load']);
  const permitted = requireEnum(input.sensitivity ?? 'normal', 'sensitivity', SENSITIVITIES);
  const observed = facts(input.observed_facts);
  const query = input.query ? requireText(input.query, 'query', { max: 200 }) : null;
  const wipLimit = integer(Number(options.wipLimit ?? 3), 'wip_limit', 1, 20);
  const capsule = await getResumeCapsule(db, t,null,options);
  const taskRows = options.task?.task_id===t.target_id&&t.target_type==='task'?{results:[options.task]}:await db.prepare(t.target_type === 'task'
    ? 'SELECT task_id,title,status,project_key,version,sensitivity,origin_event_id FROM tasks WHERE task_id = ?1'
    : 'SELECT task_id,title,status,project_key,version,sensitivity,origin_event_id FROM tasks WHERE project_key = ?1 ORDER BY updated_at DESC,task_id LIMIT 21')
    .bind(t.target_id).all();
  const tasks = (taskRows.results ?? []).filter(row => RANK[row.sensitivity] <= RANK[permitted]);
  if (!tasks.length) fail('No accessible target task', 'context_target_not_found', 404);
  let visibleCapsule = capsule && RANK[capsule.sensitivity] <= RANK[permitted] ? capsule : null;
  if (visibleCapsule) {
    if (t.target_type === 'project') {
      const rank = await db.prepare("SELECT MAX(CASE sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END) AS sensitivity FROM tasks WHERE project_key=?1").bind(t.target_id).first();
      if (Number(rank.sensitivity) > RANK[permitted]) visibleCapsule = null;
    }
  }
  if (visibleCapsule) {
    for (const ref of [...visibleCapsule.references, ...visibleCapsule.decision_checks.map(c => ({ type: 'knowledge', id: c.knowledge_id }))]) {
      const row = await sourceRow(db, ref);
      if (row && RANK[row.sensitivity] > RANK[permitted]) visibleCapsule = null;
    }
  }
  const progress = await db.prepare("SELECT COUNT(*) AS active FROM tasks WHERE status = 'in_progress' AND CASE sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END <= ?1").bind(RANK[permitted]).first();
  const eventResults = await db.prepare(`SELECT e.event_id,e.summary,e.status,e.evidence_basis,e.sensitivity,e.captured_at
    FROM events_with_review_status e WHERE e.status IN ('pending','needs_review') AND (
      e.event_id IN (SELECT origin_event_id FROM tasks WHERE ${t.target_type === 'task' ? 'task_id' : 'project_key'} = ?1)
      OR (?2 <> '' AND CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json,'$.details.project') END = ?2)
    ) ORDER BY e.captured_at,e.event_id LIMIT 21`).bind(t.target_id, t.target_type === 'project' ? t.target_id : tasks[0].project_key ?? '').all();
  const loops = (eventResults.results ?? []).filter(row => RANK[row.sensitivity] <= RANK[permitted]);
  const limit = mode === 'low_load' ? 3 : 8;
  const decisionRows = await decisions(db, visibleCapsule, observed);
  const packet = {
    ...t, mode, capsule: visibleCapsule, capsule_state: visibleCapsule ? visibleCapsule.snapshot_state : { status: 'unavailable', changed_sources: [], requires_confirmation: [] },
    current:t.target_type==='task'?(visibleCapsule?.current??(options.current?.task_id===t.target_id?options.current:await readTaskCurrent(db,tasks[0]))):null,
    next_step: t.target_type==='task'?null:visibleCapsule?.next_step ?? null,
    tasks: tasks.slice(0, limit), decisions: decisionRows,
    open_loops: loops.slice(0, limit),
    bounds: { task_scan_limited: taskRows.results.length === 21, event_scan_limited: eventResults.results.length === 21 },
    wip: { active: Number(progress.active), limit: wipLimit, exceeded: Number(progress.active) > wipLimit, mode: 'advisory' },
    guidance: mode === 'low_load'
      ? 'Show one next step. Reuse verified decisions; keep safety conditions and unknowns. Do not infer fatigue or create permanent preferences.'
      : 'Use this bounded packet first. Expand only missing or changed sources.',
    retrieved_at: nowIso(), omitted: { tasks: Math.max(0, tasks.length - limit), open_loops: Math.max(0, loops.length - limit), capsule: capsule && !visibleCapsule ? 1 : 0, search: 0, unresolved: Math.max(0, (visibleCapsule?.unresolved.length ?? 0) - (mode === 'low_load' ? 3 : 8)) }
  };
  if(packet.current?.next_step_source==='resume_capsule'&&!visibleCapsule)packet.current={...packet.current,next_step:null,next_step_source:null,resume_note:null};
  if(packet.current)packet.next_step=packet.current.next_step;
  if (query) {
    // Explicit, bounded scoped keyword search; no global full-history scan.
    const ids = tasks.map(row => row.task_id);
    const rows = await db.prepare(`SELECT k.knowledge_id,k.title,k.statement,k.kind,k.status,k.version,k.sensitivity
      FROM knowledge k WHERE ((?${ids.length + 2} <> '' AND json_extract(k.scope_json,'$.project') = ?${ids.length + 2})
        OR EXISTS (SELECT 1 FROM relations r WHERE r.source_type='task' AND r.target_type='knowledge' AND r.target_id=k.knowledge_id
          AND r.status='confirmed' AND CASE r.sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END <= ${RANK[permitted]}
          AND r.source_id IN (${ids.map((_, i) => `?${i + 1}`).join(',')})))
        AND (instr(lower(k.title),lower(?${ids.length + 1})) > 0 OR instr(lower(k.statement),lower(?${ids.length + 1})) > 0)
        AND k.status = 'active' ORDER BY k.updated_at DESC LIMIT 9`).bind(...ids, query, t.target_type === 'project' ? t.target_id : tasks[0].project_key ?? '').all();
    const matches = (rows.results ?? []).filter(row => RANK[row.sensitivity] <= RANK[permitted]).map(row => ({ ...row, statement: row.statement.slice(0, 600), statement_truncated: row.statement.length > 600 }));
    packet.search = matches.slice(0, limit);
    packet.bounds.search_scan_limited = rows.results.length === 9;
    packet.omitted.search = Math.max(0, matches.length - limit);
  }
  // A full capsule remains available from its versioned endpoint. The packet is
  // bounded without dropping stale/decision warnings to make it fit.
  if (packet.capsule) packet.capsule = {
    target_type: visibleCapsule.target_type, target_id: visibleCapsule.target_id,
    goal: visibleCapsule.goal, current_state:packet.current?.current_state??visibleCapsule.current_state, next_step:packet.next_step,
    unresolved: visibleCapsule.unresolved.slice(0, mode === 'low_load' ? 3 : 8),
    evidence_basis: visibleCapsule.evidence_basis, sensitivity: visibleCapsule.sensitivity,
    references: visibleCapsule.references, version: visibleCapsule.version, updated_at: visibleCapsule.updated_at,
    ...(options.includeResumeMetadata?{invalidation_conditions:visibleCapsule.invalidation_conditions,decision_checks:visibleCapsule.decision_checks}: {})
  };
  for (const key of ['search', 'open_loops', 'tasks']) {
    while (bytes(packet) > PACKET_MAX_BYTES && packet[key]?.length) { packet[key].pop(); packet.omitted[key]++; }
  }
  if (bytes(packet) > PACKET_MAX_BYTES) {
    packet.capsule = null;
    packet.omitted.capsule = 1;
  }
  if (bytes(packet) > PACKET_MAX_BYTES) fail('Decision safety context exceeds packet budget; use a narrower capsule', 'context_budget_exceeded', 413);
  console.log(JSON.stringify({ event: 'context_packet', mode, bytes: bytes(packet), stale: packet.capsule_state.status === 'stale', wip_exceeded: packet.wip.exceeded }));
  return packet;
}

const EDGES_PER_DIRECTION = 4;
// Scope-filtered mode may skip many irrelevant edges; bound the input scan.
const SCOPED_SCAN_CAP=1000;
// Canonical relation kinds used by the safe additive review contract.
export const FOCUSED_RELATION_TYPES = ['related_to','supports','contradicts','depends_on','supports_task','implements','derived_from'];
const FOCUSED_EVIDENCE = "r.basis IN ('explicit','tool_verified') AND r.confidence IN ('confirmed','high') AND r.evidence_event_id IS NOT NULL";

function scopedEdgeInput(anchor,neighbor) {
  return `SELECT r.*,r.rowid AS edge_order FROM relations r INDEXED BY idx_relations_focus_${anchor}
    WHERE r.${anchor}_type='knowledge' AND r.${anchor}_id=(SELECT knowledge_id FROM anchor)
      AND r.status='confirmed' AND r.${neighbor}_type='knowledge'
      AND r.relation_type=?6 AND ${FOCUSED_EVIDENCE}
      AND CASE r.sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END<=?1
    ORDER BY r.rowid LIMIT ${SCOPED_SCAN_CAP+1}`;
}
function relatedEdges(direction, anchor, neighbor, focused = false, scoped=false) {
  // With type, ID and status fixed, the existing endpoint index supplies rowid order.
  return `SELECT r.relation_id, r.relation_type, r.basis, r.confidence, r.status,
      r.source_id, r.target_id, k.knowledge_id, ${scoped?'r.edge_order':'r.rowid'} AS edge_order, '${direction}' AS direction
    FROM ${scoped?`(SELECT * FROM raw_${direction} ORDER BY edge_order LIMIT ${SCOPED_SCAN_CAP}) r`:`relations r INDEXED BY ${focused ? 'idx_relations_focus_' : 'idx_relations_'}${anchor}`}
    JOIN knowledge k ON k.knowledge_id=r.${neighbor}_id
    WHERE r.${anchor}_type='knowledge' AND r.${anchor}_id=(SELECT knowledge_id FROM anchor)
      AND r.status='confirmed' AND r.${neighbor}_type='knowledge'
      ${focused ? `AND r.relation_type=?6 AND ${FOCUSED_EVIDENCE}` : ''}
      AND CASE r.sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END<=?1
      AND CASE k.sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END<=?1
      AND k.status IN ('active','candidate','needs_review')
      ${scoped?`AND k.status='active' AND k.scope_json=(SELECT scope_json FROM anchor)
        AND (k.valid_from IS NULL OR julianday(k.valid_from)<=julianday('now'))
        AND (k.valid_to IS NULL OR julianday(k.valid_to)>julianday('now'))`:''}
      AND k.knowledge_id NOT IN (SELECT knowledge_id FROM seeds)
      AND (r.evidence_event_id IS NULL OR EXISTS (
        SELECT 1 FROM events e WHERE e.event_id=r.evidence_event_id
          AND CASE e.sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END<=?1
          ${scoped?"AND e.status<>'archived'":''}
      ))
    ORDER BY ${scoped?'r.edge_order':'r.rowid'} LIMIT ${EDGES_PER_DIRECTION + 1}`;
}

const relatedMatches = (focused,scoped=false) => `, anchor AS MATERIALIZED (
    SELECT knowledge_id,scope_json FROM seeds
    WHERE (SELECT count(*) FROM seeds) < ?5 AND status IN ('active','candidate','needs_review')
    ${scoped?`AND status='active' AND json_type(scope_json)='object'
      AND EXISTS(SELECT 1 FROM json_each(scope_json))
      AND NOT EXISTS(SELECT 1 FROM json_each(scope_json) WHERE type<>'text' OR trim(value)='')
      AND (valid_from IS NULL OR julianday(valid_from)<=julianday('now'))
      AND (valid_to IS NULL OR julianday(valid_to)>julianday('now'))`:''}
    ORDER BY updated_at DESC, knowledge_id LIMIT 1
  )${scoped?`, raw_outgoing AS MATERIALIZED (${scopedEdgeInput('source','target')}), raw_incoming AS MATERIALIZED (${scopedEdgeInput('target','source')})`:''}, outgoing AS MATERIALIZED (${relatedEdges('outgoing', 'source', 'target', focused,scoped)}),
  incoming AS MATERIALIZED (${relatedEdges('incoming', 'target', 'source', focused,scoped)}),
  neighbors AS (
    SELECT *, row_number() OVER (PARTITION BY knowledge_id ORDER BY relation_id) AS preference
    FROM (
      SELECT * FROM (SELECT * FROM outgoing ORDER BY edge_order LIMIT ${EDGES_PER_DIRECTION})
      UNION ALL
      SELECT * FROM (SELECT * FROM incoming ORDER BY edge_order LIMIT ${EDGES_PER_DIRECTION})
    )
  ), matches AS MATERIALIZED (
    SELECT seeds.*, 0 AS related_order, NULL AS via_relation FROM seeds
    UNION ALL
    SELECT k.*, 1 AS related_order, json_object(
      'relation_id', n.relation_id, 'type', n.relation_type, 'status', n.status,
      'basis', n.basis, 'confidence', n.confidence, 'direction', n.direction,
      'source_id', n.source_id, 'target_id', n.target_id
    ) AS via_relation
    FROM neighbors n JOIN knowledge k ON k.knowledge_id=n.knowledge_id
    WHERE n.preference=1
    ORDER BY related_order, updated_at DESC, knowledge_id LIMIT ?4
  )`;

async function getKnowledgePacket(db, input, expand, fallback = null, scoped=false) {
  const mode = requireEnum(input.mode ?? 'normal','mode',['normal','low_load']);
  const permitted = requireEnum(input.sensitivity ?? 'normal','sensitivity',SENSITIVITIES);
  const id = input.target_id ? requireStableId(input.target_id,'target_id') : null;
  const query = input.query ? requireText(input.query,'query',{max:200}) : null;
  const limit = scoped ? (mode==='low_load'?2:3) : mode === 'low_load' ? 3 : expand ? 4 : 8;
  const focused = expand && Boolean(input.relation_type);
  const selection = id ? 'knowledge_id=?2' : "?2 IS NULL AND status IN ('active','candidate','needs_review')";
  // Source IDs added by the last statement change outrank historical links.
  // A later edit to metadata alone should keep the statement's evidence.
  const rows = await db.prepare(`WITH ${fallback ? fallbackCtes() : `${expand ? 'seeds' : 'matches'} AS MATERIALIZED (
    SELECT * FROM knowledge
    WHERE CASE sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END<=?1
      AND ${selection}
      AND (?3 IS NULL OR instr(lower(title),lower(?3))>0 OR instr(lower(statement),lower(?3))>0)
    ORDER BY updated_at DESC,knowledge_id LIMIT ?4
  )${expand ? relatedMatches(focused,scoped) : ''}`}, evidence AS MATERIALIZED (
    SELECT k.knowledge_id, (
      SELECT json_group_array(value) FROM (
        SELECT value FROM json_each(r.after_json,'$.source_event_ids')
        EXCEPT SELECT value FROM json_each(r.before_json,'$.source_event_ids')
      )
    ) AS event_ids
    FROM matches k
    JOIN knowledge_revisions r ON r.knowledge_id=k.knowledge_id AND r.revision_no=(
      SELECT revision_no FROM knowledge_revisions
      WHERE knowledge_id=k.knowledge_id AND revision_no BETWEEN 2 AND k.version
        AND json_extract(before_json,'$.statement') IS NOT json_extract(after_json,'$.statement')
      ORDER BY revision_no DESC LIMIT 1
    )
  )
  SELECT k.knowledge_id,k.title,substr(k.statement,1,600) AS statement,
    length(k.statement)>600 AS statement_truncated,k.kind,k.status,k.confidence,k.scope_json,k.version,k.sensitivity,
    k.valid_from,k.valid_to,
    ${expand ? `k.via_relation, (
      (SELECT count(*) FROM outgoing)>${EDGES_PER_DIRECTION} OR
      (SELECT count(*) FROM incoming)>${EDGES_PER_DIRECTION}
      ${scoped?`OR (SELECT count(*) FROM raw_outgoing)>${SCOPED_SCAN_CAP} OR (SELECT count(*) FROM raw_incoming)>${SCOPED_SCAN_CAP}`:''}
    ) AS related_scan_limited,` : ''}
    CASE WHEN json_extract(origin.after_json,'$.title')=k.title
      AND origin_event.source_type='chatgpt_conversation'
      AND json_type(origin_event.payload_json,'$.details.title') IS NULL
      THEN json_extract(origin.after_json,'$.statement') END AS original_auto_statement,
    (SELECT json_group_array(json_patch(json_patch(
      json_object('event_id',event_id,'evidence_basis',evidence_basis,'relation',relation,'conflicts_with',conflicts_with),
      CASE WHEN statement_evidence THEN '{"statement_change_evidence":true}' ELSE '{}' END),
      CASE WHEN muse_source_ref IS NOT NULL THEN json_object('source_ref',muse_source_ref) ELSE '{}' END))
      FROM (
        SELECT s.event_id,e.evidence_basis,s.relation,json_extract(e.payload_json,'$.knowledge.conflicts_with') AS conflicts_with,
          CASE WHEN e.source_type='chatgpt_conversation' AND e.source_key GLOB 'muse:*'
            AND length(e.source_key)=106
            AND json_extract(e.payload_json,'$.source_ref')=substr(e.source_key,1,70)||e.occurred_at
            THEN json_extract(e.payload_json,'$.source_ref') END AS muse_source_ref,
          s.relation='supports' AND s.event_id IN (SELECT value FROM json_each(evidence.event_ids)) AS statement_evidence
        FROM knowledge_sources s JOIN events e ON e.event_id=s.event_id
        WHERE s.knowledge_id=k.knowledge_id
          AND CASE e.sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END<=?1
        ORDER BY statement_evidence DESC,s.event_id,s.relation LIMIT 5
      )) AS sources_json,
    (SELECT count(*) FROM knowledge_sources s JOIN events e ON e.event_id=s.event_id
      WHERE s.knowledge_id=k.knowledge_id
        AND CASE e.sensitivity WHEN 'restricted' THEN 2 WHEN 'sensitive' THEN 1 ELSE 0 END<=?1) AS source_count
    FROM matches k
    LEFT JOIN evidence ON evidence.knowledge_id=k.knowledge_id
    LEFT JOIN knowledge_revisions origin ON k.version>1 AND k.knowledge_id GLOB 'knowledge:capture:*'
      AND origin.knowledge_id=k.knowledge_id AND origin.revision_no=1
    LEFT JOIN events origin_event ON origin_event.event_id=json_extract(origin.after_json,'$.source_event_ids[0]')
    ORDER BY ${fallback ? fallbackOrder : expand ? 'k.related_order,' : ''}k.updated_at DESC,k.knowledge_id`)
    .bind(RANK[permitted], id, query, limit + 1, ...(fallback ? [JSON.stringify(fallback)] : []), ...(expand ? [limit] : []), ...(focused ? [input.relation_type] : [])).all();
  if (id && !rows.results.length) fail('No accessible Knowledge','context_target_not_found',404);
  const scanLimited = Boolean(rows.results[0]?.related_scan_limited);
  const packet = {target_type:'knowledge',mode,knowledge:rows.results.slice(0,limit).map(({scope_json,sources_json,original_auto_statement,valid_from,valid_to,via_relation,related_scan_limited,...row})=>({
    ...row,
    title:original_auto_statement?.slice(0,100).trim()===row.title ? row.statement.slice(0,100).trim() : row.title,
    ...(valid_from ? {valid_from} : {}),...(valid_to ? {valid_to} : {}),
    scope:JSON.parse(scope_json),sources:JSON.parse(sources_json),statement_truncated:Boolean(row.statement_truncated),
    ...(via_relation ? {via_relation:JSON.parse(via_relation)} : {})
  })),bounds:{limit,has_more:rows.results.length>limit || scanLimited,
    ...(expand ? {related_hops:1,related_scan_limited:scanLimited} : {}),
    ...(focused ? {relation_type:input.relation_type,relation_filter:'confirmed_strong_evidence_only',coverage:'selected_type_and_evidence_only'} : {})},omitted:{knowledge:0},retrieved_at:nowIso(),
    guidance:'statement_change_evidence marks supporting Events added by the last statement change; other links may be historical. Check scope and validity dates before applying a statement. Candidate/needs_review is uncertain; archived/superseded is historical. Search matches are candidates, not proof.'};
  if (expand) packet.guidance += ' via_relation identifies a stored link; it is a lead, not supporting evidence for either statement.';
  if (focused) packet.guidance += ' Focused Relation is a partial view of confirmed high/confirmed-confidence explicit or tool-verified links with visible evidence, of the requested type only. It does not prove no other links exist. If a needed target is not returned, narrow to its name or ID; do not expand all links automatically.';
  if (fallback) packet.guidance += ' Bounded lexical fallback candidates only (not semantic matches). A weak or unrelated query may yield no result. Fallback skips expired/future records and is limited to a corpus of 2000 eligible Knowledge. No result is not proof of absence.';
  while (bytes(packet)>PACKET_MAX_BYTES && packet.knowledge.length) {packet.knowledge.pop();packet.omitted.knowledge++;packet.bounds.has_more=true;}
  return packet;
}

// Optional explicit two-hop view. Strict scope and current validity are applied
// inside the existing edge SQL (before its bounded LIMIT). A path is a set of
// existing links, not a claim of a new transitive relation. Never expand all.
const knownScope = scope=>scope && typeof scope==='object' && !Array.isArray(scope) && Object.values(scope).length>0 && Object.values(scope).every(x=>typeof x==='string'&&x.trim()!== '');
const applicable=row=>row?.status==='active' && (!row.valid_from || Number.isFinite(Date.parse(row.valid_from))&&Date.parse(row.valid_from)<=Date.now()) && (!row.valid_to || Number.isFinite(Date.parse(row.valid_to))&&Date.parse(row.valid_to)>Date.now());
async function scopedRelationPacket(db,input) {
 const q={...input,related:'one_hop'};
 const first=await getKnowledgePacket(db,q,true,null,true),root=first.knowledge[0];
 if (!applicable(root)) {first.knowledge.splice(1);first.bounds.related_hops=0;first.guidance+=' Historical or unverified root; no additional expansion.';return first;}
 if (!knownScope(root.scope)) {const base=await getKnowledgePacket(db,q,true);base.guidance+=' Root scope is unknown; preserved ordinary one-hop results only. No additional automatic expansion.';return base;}
 const totalLimit=first.mode==='low_load'?3:6, seeds=first.knowledge.slice(1,first.mode==='low_load'?2:3),seen=new Set(first.knowledge.map(k=>k.knowledge_id));
 const sameScope=k=>knownScope(k.scope)&&stableJson(k.scope)===stableJson(root.scope)&&applicable(k);
 for(const intermediate of seeds){if(first.knowledge.length>=totalLimit) {first.bounds.has_more=true;break;}
   let p;try{p=await getKnowledgePacket(db,{...q,target_id:intermediate.knowledge_id},true,null,true);}catch(e){if(e instanceof DomainError&&e.code==='context_target_not_found'){first.bounds.has_more=true;continue;}throw e;}const current=p.knowledge[0];
   if (current?.knowledge_id!==intermediate.knowledge_id||current.version!==intermediate.version||!sameScope(current)||!intermediate.via_relation) {first.bounds.has_more=true;continue;}
   first.bounds.has_more ||= p.bounds.has_more;
   for(const row of p.knowledge.slice(1)){if(seen.has(row.knowledge_id)||!sameScope(row)||!row.via_relation)continue;
     if(first.knowledge.length>=totalLimit){first.bounds.has_more=true;break;}
     first.knowledge.push({...row,relation_path:[intermediate.via_relation,row.via_relation]});seen.add(row.knowledge_id);
   }
 }
 first.bounds.limit=totalLimit;first.bounds.related_hops=first.knowledge.some(x=>x.relation_path)?2:1;first.bounds.max_allowed_hops=2;first.bounds.coverage='bounded_same_scope_current_strong_evidence_paths';
 first.bounds.edge_scan_cap_per_direction=SCOPED_SCAN_CAP;
 first.bounds.first_hop_expansion_cap=first.mode==='low_load'?1:2;
 first.guidance+=' Scope is the root stored scope; active and currently valid nodes only. relation_path lists two independent stored links, NOT a new or transitive confirmed relation. At most two intermediate nodes; absence is not proof.';
 while(bytes(first)>PACKET_MAX_BYTES&&first.knowledge.length){first.knowledge.pop();first.omitted.knowledge++;first.bounds.has_more=true;}
 return first;
}

export async function getExpansionReadiness(db) {
  const results = await db.batch([
    db.prepare("SELECT COUNT(*) AS pending, MIN(captured_at) AS oldest_pending FROM events_with_review_status WHERE status = 'pending'"),
    db.prepare('SELECT run_id,status,failure_code,events_seen,completed_at FROM review_runs ORDER BY started_at DESC LIMIT 1')
  ]);
  return { baseline: ['Workers', 'D1', 'Observability'], backlog: results[0].results[0], last_review: results[1].results[0] ?? null,
    candidates: [
      { product: 'Workflows', status: 'deferred', trigger: 'Measured need for durable pause/retry or external-result wait; host auth/approval failure is not that evidence.' },
      { product: 'Queues', status: 'deferred', trigger: 'Measured arrival/backlog or 429 exceeds D1 bounded batch processing capacity.' },
      { product: 'Vectorize', status: 'deferred', trigger: 'Demonstrated retrieval misses with an authorized embedding path and cost boundary.' },
      { product: 'R2', status: 'deferred', trigger: 'Actual requirement for private binary or large artifacts beyond existing export/backup.' }
    ], held: ['Durable Objects', 'KV', 'Workers AI', 'AI Gateway'] };
}
