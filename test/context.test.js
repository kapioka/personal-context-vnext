import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from 'wrangler';
import workerModule from '../src/index.js';
import { saveResumeCapsule, getContextPacket } from '../src/context/service.js';
import { getRelatedContext } from '../src/daily-review/service.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { DatabaseSync } from 'node:sqlite';
import { readFile, readdir } from 'node:fs/promises';

const server = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });
let worker, env;
before(async () => {
  await server.listen(); worker = server.getWorker();
  await worker.applyD1Migrations('DB'); env = await worker.getEnv();
  for (const [id, project, sensitivity] of [['task:one', 'project-one', 'normal'], ['task:two', 'project-two', 'normal'], ['task:private', 'private-project', 'restricted']]) {
    await env.DB.prepare(`INSERT INTO tasks(task_id,title,status,project_key,sensitivity,content_hash,last_mutation_id,created_at,updated_at)
      VALUES (?1,?1,'in_progress',?2,?3,'fixture','mutation:fixture','2026-10-03T00:00:00Z','2026-10-03T00:00:00Z')`).bind(id, project, sensitivity).run();
  }
});
after(async () => { await server.close(); });

test('additive capsule migration preserves existing domain rows and the core migration version', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const file of (await readdir('migrations')).filter(name => name.endsWith('.sql') && name < '0006').sort()) {
      db.exec(await readFile(`migrations/${file}`, 'utf8'));
    }
    db.exec(`INSERT INTO tasks(task_id,title,status,project_key,sensitivity,content_hash,last_mutation_id,created_at,updated_at)
      VALUES ('task:preserved','Existing task','in_progress','existing','normal','hash','mutation:existing','2026-10-03','2026-10-03')`);
    const row = db.prepare('SELECT * FROM tasks').get();
    const core = db.prepare("SELECT * FROM system_meta WHERE key='schema_version'").get();
    db.exec(await readFile('migrations/0006_context_capsules.sql', 'utf8'));
    db.exec(await readFile('migrations/0007_safe_mcp_review.sql', 'utf8'));
    assert.deepEqual(db.prepare('SELECT * FROM tasks').get(), row);
    assert.deepEqual(db.prepare("SELECT * FROM system_meta WHERE key='schema_version'").get(), core);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM resume_capsule_revisions').get().count, 0);
    assert.equal(db.prepare("SELECT value FROM system_meta WHERE key='context_schema_version'").get().value, 'context-capsules-1');
    assert.equal(db.prepare("SELECT value FROM system_meta WHERE key='mcp_schema_version'").get().value, 'safe-review-1');
  } finally { db.close(); }
});

const capsule = (overrides = {}) => ({
  request_id: 'capsule:first', expected_version: 0, target_type: 'task', target_id: 'task:one',
  goal: 'Finish A', current_state: 'Core done', next_step: 'Implement packet', unresolved: ['Review copy'],
  invalidation_conditions: ['New requirements require review'], references: [], decision_checks: [],
  evidence_basis: 'assistant_proposal', sensitivity: 'normal', ...overrides
});
const packet = (overrides = {}) => getContextPacket(env.DB, { target_type: 'task', target_id: 'task:one', ...overrides });
async function api(path, body) {
  const response = await worker.fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  return { status: response.status, body: await response.json() };
}

test('capsule saves once, rejects changed replay and concurrent updates, retains all versions', async () => {
  const input = capsule();
  const first = await api('/api/v1/context/capsule', input);
  assert.equal(first.status, 200); assert.equal(first.body.capsule.version, 1);
  const replay = await api('/api/v1/context/capsule', input);
  assert.equal(replay.body.duplicate, true);
  assert.equal((await api('/api/v1/context/capsule', { ...input, next_step: 'Different' })).status, 409);
  const results = await Promise.all(['second', 'third'].map(key => api('/api/v1/context/capsule', capsule({ request_id: `capsule:${key}`, expected_version: 1 }))));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM resume_capsule_revisions').first();
  assert.equal(count.count, 2);
  const history = await api('/api/v1/context/capsule?target_type=task&target_id=task:one&version=1');
  assert.equal(history.body.capsule.version, 1);
  assert.equal(history.body.capsule.evidence_basis, 'assistant_proposal');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS count FROM knowledge').first()).count, 0);
});

test('source changes are detected and cannot create false fresh capsules or sensitivity downgrades', async () => {
  await assert.rejects(saveResumeCapsule(env.DB, capsule({ request_id: 'capsule:badref', expected_version: 2,
    references: [{ type: 'task', id: 'task:one', revision: '999' }] })), error => error.code === 'capsule_source_conflict');
  await assert.rejects(saveResumeCapsule(env.DB, capsule({ request_id: 'capsule:private', target_id: 'task:private' })), error => error.code === 'capsule_sensitivity_conflict');
  await env.DB.prepare("UPDATE tasks SET version = version + 1 WHERE task_id = 'task:one'").run();
  const p = await packet(); assert.equal(p.capsule_state.status, 'stale');
  assert.equal(p.capsule_state.requires_confirmation.length, 1);
  assert.equal((await api('/api/v1/context/packet?target_type=task&target_id=task:private')).status, 404);
  assert.equal((await api('/api/v1/context/capsule', capsule({ request_id: 'capsule:raw', full_conversation: 'forbidden' }))).status, 400);
});

test('feature disabled and unauthenticated requests fail before reading or saving context', async () => {
  const noauth = await workerModule.fetch(new Request('https://test.invalid/api/v1/context/packet?target_type=task&target_id=task:one'), { APP_ENV: 'production' }, {});
  assert.equal(noauth.status, 401);
  const disabled = await workerModule.fetch(new Request('https://test.invalid/api/v1/context/packet?target_type=task&target_id=task:one'),
    { ...env, COGNITIVE_SUPPORT_ENABLED: 'false' }, { access: { getIdentity: async () => ({ email: 'owner@test.invalid' }) } });
  assert.equal(disabled.status, 404);
  const delegated = await workerModule.fetch(new Request('https://test.invalid/api/v1/context/capsule'),
    { ...env, ACCESS_POLICY_AUD: 'owner-audience', ACCESS_MCP_POLICY_AUD: 'mcp-audience' },
    { access: { aud: 'mcp-audience', getIdentity: async () => ({ email: 'owner@test.invalid' }) } });
  assert.equal(delegated.status, 403);
  assert.equal((await delegated.json()).error.code, 'delegated_route_forbidden');
  const result = await api('/api/v1/context/expansion');
  assert.equal(result.body.expansion.candidates.every(candidate => candidate.status === 'deferred'), true);
});

test('switching A -> B -> A resumes one next step; WIP remains advisory and explicit low-load is reversible', async () => {
  await saveResumeCapsule(env.DB, capsule({ request_id: 'capsule:b-first', target_id: 'task:two', goal: 'Finish B', next_step: 'One B step' }));
  const b = await packet({ target_id: 'task:two', mode: 'low_load' });
  assert.equal(b.next_step, 'One B step'); assert.equal(b.mode, 'low_load');
  const a = await getContextPacket(env.DB, { target_type: 'task', target_id: 'task:one', mode: 'low_load' }, { wipLimit: 1 });
  assert.equal(a.next_step, null); assert.equal(a.capsule_state.status, 'stale'); assert.equal(a.wip.exceeded, true);
  assert.equal(a.wip.mode, 'advisory'); assert.equal((await packet()).mode, 'normal');
  assert.equal((await env.DB.prepare("SELECT status FROM tasks WHERE task_id='task:one'").first()).status, 'in_progress');
});

test('decision reuse requires known unchanged conditions; unknown, changed and updated Decisions stay distinct', async () => {
  await env.DB.prepare(`INSERT INTO knowledge(knowledge_id,kind,title,statement,status,confidence,sensitivity,content_hash,last_mutation_id,created_at,updated_at)
    VALUES ('knowledge:decision','decision','Use one source','D1 owns runtime','active','confirmed','normal','fixture','mutation:decision','2026-10-03','2026-10-03')`).run();
  await saveResumeCapsule(env.DB, capsule({ request_id: 'capsule:b-decision', expected_version: 1, target_id: 'task:two',
    decision_checks: [{ knowledge_id: 'knowledge:decision', version: 1, conditions: [{ key: 'runtime:backend', value: 'D1' }], reopen_conditions: [] }] }));
  assert.equal((await packet({ target_id: 'task:two' })).decisions[0].gate, 'unknown');
  assert.equal((await packet({ target_id: 'task:two', observed_facts: { 'runtime:backend': 'D1' } })).decisions[0].gate, 'reuse');
  assert.equal((await packet({ target_id: 'task:two', observed_facts: { 'runtime:backend': 'other' } })).decisions[0].gate, 'review_required');
  await env.DB.prepare("UPDATE knowledge SET version=2 WHERE knowledge_id='knowledge:decision'").run();
  assert.equal((await packet({ target_id: 'task:two', observed_facts: { 'runtime:backend': 'D1' } })).decisions[0].gate, 'review_required');
  await env.DB.prepare("UPDATE knowledge SET sensitivity='restricted' WHERE knowledge_id='knowledge:decision'").run();
  const hidden = await packet({ target_id: 'task:two' });
  assert.equal(hidden.capsule, null); assert.deepEqual(hidden.decisions, []);
  assert.equal(JSON.stringify(hidden).includes('D1 owns runtime'), false);
});

test('open loops are immediately discoverable before Daily Review; source capture retry stays duplicate safe', async () => {
  const input = { capture_id: 'capture:loop', summary: 'Check this later', evidence_basis: 'user_explicit', details: { project: 'project-one' }, signal_types: ['task'] };
  const client = new Client({ name: 'context-test', version: '1' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'), { fetch: (request, init) => worker.fetch(request, init) }));
  try {
    const first = await client.callTool({ name: 'capture_context_event', arguments: input });
    const replay = await client.callTool({ name: 'capture_context_event', arguments: input });
    assert.equal(replay.structuredContent.duplicate, true);
    const result = await client.callTool({ name: 'get_context_packet', arguments: { target_type: 'task', target_id: 'task:one', mode: 'low_load' } });
    assert.equal(result.structuredContent.packet.open_loops[0].event_id, first.structuredContent.event.event_id);
    assert.equal(result.structuredContent.packet.open_loops[0].status, 'pending');
    const saved = await client.callTool({ name: 'save_resume_capsule', arguments: capsule({ request_id: 'capsule:mcp-save', target_id: 'task:one', expected_version: 2 }) });
    assert.equal(saved.structuredContent.saved, true);
    assert.equal(saved.structuredContent.capsule.evidence_basis, 'assistant_proposal');
    const invalid = await client.callTool({ name: 'save_resume_capsule', arguments: { ...capsule(), full_conversation: 'not allowed' } });
    assert.equal(invalid.isError, true);
  } finally { await client.close(); }
});

test('project snapshots become stale when membership changes; failure cannot acknowledge a save', async () => {
  await saveResumeCapsule(env.DB, capsule({ request_id: 'capsule:project', target_type: 'project', target_id: 'project-one' }));
  assert.equal((await packet({ target_type: 'project', target_id: 'project-one' })).capsule_state.status, 'ready');
  await env.DB.prepare("UPDATE tasks SET project_key='project-one',version=version+1 WHERE task_id='task:two'").run();
  assert.equal((await packet({ target_type: 'project', target_id: 'project-one' })).capsule_state.status, 'stale');
  await saveResumeCapsule(env.DB, capsule({ request_id: 'capsule:project-second', expected_version: 1, target_type: 'project', target_id: 'project-one' }));
  // Equal task counts/version totals must not hide a membership replacement.
  await env.DB.prepare("UPDATE tasks SET project_key='other' WHERE task_id='task:two'").run();
  await env.DB.prepare(`INSERT INTO tasks(task_id,title,status,project_key,version,sensitivity,content_hash,last_mutation_id,created_at,updated_at)
    SELECT 'task:replacement','Replacement',status,'project-one',version,sensitivity,content_hash,last_mutation_id,created_at,updated_at FROM tasks WHERE task_id='task:two'`).run();
  assert.equal((await packet({ target_type: 'project', target_id: 'project-one' })).capsule_state.status, 'stale');
  await env.DB.prepare("UPDATE tasks SET sensitivity='restricted' WHERE task_id='task:replacement'").run();
  assert.equal((await packet({ target_type: 'project', target_id: 'project-one' })).capsule, null);
  await env.DB.prepare("UPDATE tasks SET sensitivity='normal' WHERE task_id='task:replacement'").run();
  const failingDb = { prepare(sql) {
    if (sql.startsWith('INSERT INTO resume_capsule_revisions')) throw new Error('injected storage failure');
    return env.DB.prepare(sql);
  } };
  await assert.rejects(saveResumeCapsule(failingDb, capsule({ request_id: 'capsule:failed-save', expected_version: 3 })), /injected storage failure/);
  assert.equal(await env.DB.prepare("SELECT request_id FROM resume_capsule_revisions WHERE request_id='capsule:failed-save'").first(), null);
  const racingDb = { prepare(sql) {
    if (sql.startsWith('INSERT INTO resume_capsule_revisions')) {
      return { bind(...args) { return { async first() {
        await env.DB.prepare("UPDATE tasks SET version=version+1 WHERE task_id='task:one'").run();
        return env.DB.prepare(sql).bind(...args).first();
      } }; } };
    }
    return env.DB.prepare(sql);
  } };
  await assert.rejects(saveResumeCapsule(racingDb, capsule({ request_id: 'capsule:source-race', expected_version: 3 })), error => error.code === 'capsule_version_conflict');
});

test('bounded packets preserve confirmation warnings and scoped keyword retrieval', async () => {
  await env.DB.prepare("UPDATE knowledge SET sensitivity='normal',scope_json='{\"project\":\"project-one\"}' WHERE knowledge_id='knowledge:decision'").run();
  const retrieved = await packet({ query: 'one source' });
  assert.equal(retrieved.search[0].knowledge_id, 'knowledge:decision');
  for (let i = 0; i < 8; i++) {
    await api('/api/v1/events', { event_id: `event:budget:${i}`, source_type: 'test', source_key: `budget:${i}`,
      summary: 'あ'.repeat(1000), payload: { details: { project: 'project-one' } }, evidence_basis: 'user_explicit' });
  }
  const p = await packet({ query: 'one source' });
  assert.equal(p.search.length + p.omitted.search, 1);
  assert.equal(new TextEncoder().encode(JSON.stringify(p)).byteLength <= 8192, true);
  assert.equal(p.omitted.open_loops > 0, true);
  assert.equal(p.capsule_state.requires_confirmation.length, 1);
  const low = await packet({ mode: 'low_load' });
  assert.equal(low.open_loops.length <= 3, true);
});

test('Daily Review receives only bounded directly-related capsules when support is enabled', async () => {
  const event = (await env.DB.prepare("SELECT event_id FROM events WHERE source_key='capture:loop'").first()).event_id;
  await env.DB.prepare("UPDATE tasks SET origin_event_id=?1 WHERE task_id='task:one'").bind(event).run();
  const disabled = await getRelatedContext(env.DB, { event_ids: [event], limit: 1 });
  assert.equal('resume_context' in disabled, false);
  const enabled = await getRelatedContext(env.DB, { event_ids: [event], limit: 1 }, { contextSupport: true });
  assert.equal(enabled.resume_context.length, 1);
  assert.equal(enabled.resume_context[0].evidence_basis, 'assistant_proposal');
  assert.equal(enabled.source_events[0].status, 'pending');
});
