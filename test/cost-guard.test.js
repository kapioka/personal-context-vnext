import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from 'wrangler';
import { guardedDatabase, isD1FreeLimit } from '../src/runtime/cost-guard.js';
import { runGuardedCron } from '../src/runtime/cron-guard.js';
import { cronControls } from '../src/runtime/cron-status.js';
import workerModule from '../src/index.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const harness = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });
let env;
before(async () => { await harness.listen(); await harness.getWorker().applyD1Migrations('DB'); env = await harness.getWorker().getEnv(); });
after(() => harness.close());
beforeEach(async () => { await env.DB.prepare('DELETE FROM cron_job_state').run(); });

test('emergency stop is D1-independent; owner API and MCP writes are blocked, reads and resume work', async () => {
  const context = { access: { getIdentity: async () => ({ email: 'owner@test.invalid' }) } };
  const stop = { ...env, EMERGENCY_READ_ONLY: 'true' };
  const response = await workerModule.fetch(new Request('https://test.invalid/api/v1/system/write-probe', { method: 'POST' }), stop, context);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'emergency_read_only');
  assert.equal((await workerModule.fetch(new Request('https://test.invalid/health'), stop, context)).status, 200);
  const client = new Client({ name: 'stop-test', version: '1' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://test.invalid/mcp'), {
    fetch: (input, init) => workerModule.fetch(new Request(input, init), stop, context)
  }));
  try {
    assert.equal((await client.callTool({ name: 'get_daily_review_packet', arguments: { limit: 1 } })).isError, undefined);
    const result = await client.callTool({ name: 'capture_context_event', arguments: {
      capture_id: 'capture:stop', summary: 'Do not save', evidence_basis: 'user_explicit'
    } });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.code, 'emergency_read_only');
    assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM events WHERE source_key='capture:stop'").first()).n, 0);
  } finally { await client.close(); }
  assert.equal((await workerModule.fetch(new Request('https://test.invalid/api/v1/system/write-probe', { method: 'POST' }), env, context)).status, 200);
  for (const flag of ['EMERGENCY_READ_ONLY', 'CRON_DISABLED']) {
    const bad = { prepare() { throw new Error('D1 must not be touched'); } };
    assert.equal((await runGuardedCron({ DB: bad, [flag]: 'true' }, new Date().toISOString())).status, 'disabled');
  }
});

test('read-only database denies writes via first, batches and exec including CTE mutations', async () => {
  const db = guardedDatabase(env.DB, { readOnly: true });
  assert.equal((await db.prepare('SELECT 1 AS n').first()).n, 1);
  for (const action of [
    () => db.prepare("UPDATE system_meta SET value='bad' RETURNING key").first(),
    () => db.batch([db.prepare('SELECT 1'), db.prepare('DELETE FROM system_meta')]),
    () => db.exec('WITH x AS (SELECT 1) DELETE FROM system_meta')
  ]) await assert.rejects(action, error => error.code === 'emergency_read_only');
});

test('free limit errors latch; failure bookkeeping never queries the exhausted database', async () => {
  let calls = 0;
  const raw = { prepare: () => ({ bind() { return this; }, async first() { calls++; throw new Error("D1_ERROR", { cause: new Error("Your account has exceeded D1's free tier daily row read limit.") }); } }) };
  const db = guardedDatabase(raw);
  for (let i = 0; i < 3; i++) await assert.rejects(db.prepare('SELECT 1').first(), error => error.code === 'd1_free_limit_exceeded');
  assert.equal(calls, 1);
  assert.equal(isD1FreeLimit(new Error("Your account has exceeded D1's free tier daily row write limit.")), true);
  assert.equal(isD1FreeLimit(new Error('UNIQUE constraint failed')), false);
});

test('Cron pauses each failing job after three slots, keeps other jobs running, deduplicates concurrency and resumes explicitly', async () => {
  let failures = 0, successes = 0;
  const jobs = [ ['bad', async () => { failures++; throw new Error('expected'); }], ['good', async () => { successes++; }] ];
  const hour = i => `2026-10-14T${String(i).padStart(2, '0')}:15:00.000Z`;
  for (let i = 0; i < 5; i++) await runGuardedCron(env, hour(i), jobs);
  assert.equal(failures, 3); assert.equal(successes, 5);
  await runGuardedCron(env, hour(4), jobs);
  assert.equal(successes, 5);
  await Promise.all([runGuardedCron(env, hour(5), jobs), runGuardedCron(env, hour(5), jobs)]);
  assert.equal(successes, 6);
  await env.DB.prepare("UPDATE cron_job_state SET failures=0 WHERE job='bad'").run();
  await runGuardedCron(env, hour(6), jobs); assert.equal(failures, 4);
  assert.equal((await env.DB.prepare("SELECT failures FROM cron_job_state WHERE job='bad'").first()).failures, 1);
});

test('paused Cron is visible in health/readiness; flags do not erase history and missing storage is unavailable',async()=>{
  await env.DB.prepare("INSERT INTO cron_job_state(job,failures,last_success_at,failure_code) VALUES('engineering_sync',3,'2026-10-13T00:15:00Z','cron_job_failed')").run();
  const live={...env,ENGINEERING_SYNC_ENABLED:'true'},context={access:{getIdentity:async()=>({email:'owner@test.invalid'})}};
  const response=await workerModule.fetch(new Request('https://test.invalid/health'),live,context);
  const controls=(await response.json()).runtime_controls;
  assert.equal(controls.jobs_available,true);assert.equal(controls.jobs.find(j=>j.job==='engineering_sync').state,'paused');
  const readiness=await workerModule.fetch(new Request('https://test.invalid/ready'),live,context);
  assert.ok((await readiness.json()).reasons.includes('cron:engineering_sync:paused'));
  const stopped=await cronControls({...live,CRON_DISABLED:'true'});
  assert.equal(stopped.jobs.find(j=>j.job==='engineering_sync').state,'disabled');
  assert.equal(stopped.jobs.find(j=>j.job==='engineering_sync').failures,3);
  await env.DB.prepare("UPDATE cron_job_state SET failures=1 WHERE job='engineering_sync'").run();
  const failed=await cronControls(live);
  assert.equal(failed.jobs.find(j=>j.job==='engineering_sync').state,'failed');
  assert.equal(failed.jobs.find(j=>j.job==='engineering_sync').last_success_at,'2026-10-13T00:15:00Z');
  const missing=await cronControls({DB:{prepare(){throw Error('storage unavailable');}},EMERGENCY_READ_ONLY:'true'});
  assert.equal(missing.jobs_available,false);assert.equal(missing.emergency_read_only,true);assert.deepEqual(missing.jobs,[]);
});
