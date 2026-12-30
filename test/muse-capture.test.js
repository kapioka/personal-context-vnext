import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createTestHarness } from 'wrangler';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { actorForIdentity, requireAccess, UnauthorizedError } from '../src/auth.js';
import { sha256Hex } from '../src/domain/utils.js';
import worker from '../src/index.js';

const harness = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });
const audiences = {
  ACCESS_POLICY_AUD: 'owner-fixture-audience',
  ACCESS_MCP_POLICY_AUD: 'daily-fixture-audience',
  ACCESS_MUSE_POLICY_AUD: 'muse-fixture-audience'
};
const muse = { email: 'owner@example.invalid', sub: 'owner-subject' };
const daily = { email: 'daily@example.invalid' };
const endpoint = 'https://fixture.invalid/muse/mcp';
const ordinaryEndpoint = new URL('/mcp', endpoint);
const chat = 'a'.repeat(64);
const occurredAt = '2026-11-10T01:23:45.000Z';
const sourceRef = `muse:${chat}:${occurredAt}`;
const proposal = (extra = {}) => ({
  capture_id: `muse:${chat}:${crypto.randomUUID()}`,
  source_ref: sourceRef,
  occurred_at: occurredAt,
  summary: 'Consider retaining a short work status in the local profile.',
  evidence_basis: 'assistant_proposal',
  knowledge: { kind: 'lesson', status: 'candidate' },
  ...extra
});
let env;

before(async () => {
  await harness.listen();
  const fixture = harness.getWorker();
  await fixture.applyD1Migrations('DB');
  env = { ...await fixture.getEnv(), ...audiences, MCP_SAFE_REVIEW_ENABLED: 'true', COGNITIVE_SUPPORT_ENABLED: 'true' };
});
after(() => harness.close());

function dispatch(input, init, overrides = {}, aud = audiences.ACCESS_MUSE_POLICY_AUD, identity = muse) {
  return worker.fetch(new Request(input, init), { ...env, ...overrides }, {
    access: { aud, getIdentity: async () => identity }
  });
}

async function client(t, overrides = {}, aud, identity) {
  const c = new Client({ name: 'muse-capture-fixture', version: '1' }, { versionNegotiation: { mode: 'auto' } });
  const url = aud === undefined || aud === audiences.ACCESS_MUSE_POLICY_AUD ? new URL(endpoint) : ordinaryEndpoint;
  await c.connect(new StreamableHTTPClientTransport(url, {
    fetch: (input, init) => dispatch(input, init, overrides, aud, identity)
  }));
  t.after(() => c.close());
  return c;
}

const call = (c, name, args) => c.callTool({ name, arguments: args });
const capture = (c, input) => call(c, 'capture_context_event', input);
const read = async (c, id) => (await call(c, 'get_context_packet', {
  target_type: 'knowledge', target_id: id
})).structuredContent.packet.knowledge[0];
const listed = async c => (await c.listTools()).tools.map(tool => tool.name).sort();
const errorCode = result => JSON.parse(result.content[0].text).error.code;

test('signed Muse Access selects the narrowest audience and rejects machine assertions and invalid signatures', async () => {
  const team = 'https://fixture.cloudflareaccess.com';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const keyResolver = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const verify = async (claims, aud, signer = privateKey) => {
    const token = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256' }).setIssuer(team)
      .setAudience(aud).setExpirationTime('5m').sign(signer);
    return requireAccess(new Request(endpoint, { headers: { 'cf-access-jwt-assertion': token } }),
      {}, { ...audiences, ACCESS_TEAM_DOMAIN: team }, { keyResolver });
  };
  const allAudiences = [audiences.ACCESS_POLICY_AUD, audiences.ACCESS_MCP_POLICY_AUD, audiences.ACCESS_MUSE_POLICY_AUD];
  const identity = await verify(muse, allAudiences);
  assert.equal(identity.route_scope, 'mcp');
  assert.equal(actorForIdentity(identity), 'access-muse');
  await assert.rejects(verify(daily, allAudiences), UnauthorizedError);
  await assert.rejects(verify({ common_name: 'other-service' }, allAudiences), UnauthorizedError);
  assert.match(actorForIdentity(await verify(muse, audiences.ACCESS_POLICY_AUD)), /^access:/);
  assert.match(actorForIdentity(await verify(muse, audiences.ACCESS_MCP_POLICY_AUD)), /^access-mcp:/);
  const other = await generateKeyPair('RS256');
  await assert.rejects(verify(muse, allAudiences, other.privateKey), UnauthorizedError);
  assert.match(actorForIdentity(await verify(daily, audiences.ACCESS_MCP_POLICY_AUD)), /^access-mcp:/);
});

test('the Muse profile defaults to read-only and direct calls cannot bypass its registered tool set', async t => {
  const readOnly = await client(t);
  assert.deepEqual(await listed(readOnly), ['get_context_packet', 'get_system_health']);
  await assert.rejects(capture(readOnly, proposal()), { code: -32602 });
  const writer = await client(t, { MUSE_CAPTURE_ENABLED: 'true' });
  assert.deepEqual(await listed(writer), ['capture_context_event', 'get_context_packet', 'get_system_health']);
  for (const name of ['commit_daily_review', 'commit_knowledge_connection_review',
    'save_resume_capsule', 'record_inspection_event', 'revise_knowledge_record', 'commit_review_bundle']) {
    await assert.rejects(call(writer, name, {}), { code: -32602 }, name);
  }
  for (const path of ['/api/v1/events', '/api/v1/system/write-probe', '/api/v1/dashboard/owner-review', '/mcp', '/muse/mcp/']) {
    const response = await dispatch(new URL(path, endpoint), { method: 'POST', body: '{}' }, { MUSE_CAPTURE_ENABLED: 'true' });
    assert.equal(response.status, 403, path);
  }
  const wrongIdentity = await dispatch(endpoint, {}, {}, audiences.ACCESS_MUSE_POLICY_AUD, daily);
  assert.equal(wrongIdentity.status, 401);
  const wrongAudience = await dispatch(endpoint, {}, {}, audiences.ACCESS_MCP_POLICY_AUD);
  assert.equal(wrongAudience.status, 403);
  for (const [aud, identity] of [[audiences.ACCESS_MCP_POLICY_AUD, daily],
    [audiences.ACCESS_POLICY_AUD, { email: 'owner@example.invalid' }],
    [audiences.ACCESS_POLICY_AUD, { common_name: 'old-machine' }]]) {
    const response = await dispatch(endpoint, { method: 'POST', body: '{}' }, {}, aud, identity);
    assert.equal(response.status, 403);
  }
  const health = await call(writer, 'get_system_health', {});
  assert.equal(health.structuredContent.health.ok, true);
  const legacy = await client(t, { MUSE_CAPTURE_ENABLED: 'true', MCP_SAFE_REVIEW_ENABLED: 'false' });
  assert.deepEqual(await listed(legacy), await listed(readOnly));
});

test('Muse rejects missing classification, activation, replacement, source forgery and unsafe payloads before writing', async t => {
  const c = await client(t, { MUSE_CAPTURE_ENABLED: 'true' });
  const count = async () => (await env.DB.prepare('SELECT count(*) AS n FROM events').first()).n;
  const before = await count();
  for (const change of [
    { knowledge: undefined },
    { knowledge: { kind: 'lesson' } },
    { knowledge: { kind: 'lesson', status: 'active' } },
    { knowledge: { kind: 'lesson', status: 'candidate', replaces: null } },
    { knowledge: { kind: 'lesson', status: 'candidate', replaces: { knowledge_id: 'knowledge:existing', expected_version: 1 } } },
    { knowledge: { kind: 'lesson', status: 'candidate', conflicts_with: 'knowledge:existing' } },
    { knowledge: { kind: 'lesson', status: 'needs_review' } },
    ...['user_explicit', 'user_confirmed', 'user_authored', 'tool_verified', 'external_source'].map(evidence_basis => ({ evidence_basis })),
    { source_ref: sourceRef.replace(chat, 'b'.repeat(64)) },
    { source_ref: sourceRef.replace('01:23', '01:24') },
    { occurred_at: '2026-02-30T01:23:45.000Z' },
    { capture_id: 'capture:other-client' },
    { sensitivity: 'restricted' },
    { details: { full_conversation: 'Transcript fixture' } },
    { summary: 'User: fixture\nAssistant: fixture' },
    { summary: '<think>private reasoning</think>' },
    { summary: ['password', '=', 'sample-credential'].join('') },
    { summary: 'x'.repeat(601) }
  ]) {
    assert.equal((await capture(c, proposal(change))).isError, true, JSON.stringify(change));
  }
  assert.equal(await count(), before);
});

test('capture and independent readback retain provenance, replay identity and conflict without replacing an existing record', async t => {
  const c = await client(t, { MUSE_CAPTURE_ENABLED: 'true' });
  const owner = await client(t, {}, audiences.ACCESS_POLICY_AUD, { email: 'owner@example.invalid' });
  const input = proposal();
  assert.equal((await capture(owner, input)).isError, true);
  const saved = (await capture(c, input)).structuredContent;
  assert.equal(saved.duplicate, false);
  assert.equal(saved.event.status, 'pending');
  assert.equal(saved.knowledge.status, 'candidate');
  const row = await read(c, saved.knowledge.knowledge_id);
  assert.equal(row.status, 'candidate');
  assert.equal(row.statement, input.summary);
  assert.deepEqual(row.sources[0], {
    event_id: saved.event.event_id, evidence_basis: 'assistant_proposal',
    relation: 'supports', conflicts_with: null, source_ref: sourceRef
  });
  const stored = await env.DB.prepare('SELECT source_type,source_key FROM events WHERE event_id=?')
    .bind(saved.event.event_id).first();
  assert.deepEqual(stored, { source_type: 'chatgpt_conversation', source_key: input.capture_id });
  const replay = (await capture(c, input)).structuredContent;
  assert.equal(replay.duplicate, true);
  assert.equal(replay.knowledge.knowledge_id, saved.knowledge.knowledge_id);
  assert.equal(errorCode(await capture(c, { ...input, summary: 'Changed summary.' })), 'source_identity_conflict');
  const sameMeaning = (await capture(c, proposal())).structuredContent;
  assert.equal(sameMeaning.knowledge.action, 'source_added');
  assert.equal(sameMeaning.knowledge.knowledge_id, saved.knowledge.knowledge_id);

  const active = (await capture(owner, { capture_id: 'capture:owner-fixture',
    summary: 'Keep detailed working state locally.', evidence_basis: 'user_explicit',
    knowledge: { kind: 'preference' }
  })).structuredContent;
  assert.equal(active.knowledge.status, 'active');
  const conflict = proposal({ summary: 'Consider keeping a compact local record instead.', evidence_basis: 'assistant_inference',
    knowledge: { kind: 'preference', status: 'needs_review', conflicts_with: active.knowledge.knowledge_id } });
  const conflicted = (await capture(c, conflict)).structuredContent;
  const pending = await read(owner, conflicted.knowledge.knowledge_id);
  assert.equal(pending.status, 'needs_review');
  assert.equal(pending.sources[0].conflicts_with, active.knowledge.knowledge_id);
  assert.equal(pending.sources[0].source_ref, sourceRef);
  const unchanged = await read(c, active.knowledge.knowledge_id);
  assert.equal(unchanged.version, active.knowledge.version);
  assert.equal(unchanged.status, 'active');
  assert.equal(unchanged.sources[0].source_ref, undefined);
  assert.equal(errorCode(await capture(c, proposal({ knowledge: { ...conflict.knowledge,
    conflicts_with: 'knowledge:absent' } }))), 'knowledge_not_found');
});

test('a failing transaction never retries under another ID and an emergency stop blocks capture', async t => {
  const c = await client(t, { MUSE_CAPTURE_ENABLED: 'true' });
  const readonly = await client(t, { MUSE_CAPTURE_ENABLED: 'true', EMERGENCY_READ_ONLY: 'true' });
  const input = proposal({ summary: 'Simulate a rejected Knowledge insertion.' });
  const id = `knowledge:capture:${await sha256Hex(input.capture_id)}`;
  const count = async () => (await env.DB.prepare('SELECT count(*) AS n FROM events').first()).n;
  const before = await count();
  await env.DB.prepare(`CREATE TRIGGER reject_muse_test BEFORE INSERT ON knowledge
    WHEN NEW.knowledge_id='${id}'
    BEGIN SELECT RAISE(ABORT,'test rejection'); END`).run();
  try {
    assert.equal((await capture(c, input)).isError, true);
    assert.equal(await count(), before);
    assert.equal(errorCode(await capture(readonly, proposal())), 'emergency_read_only');
    assert.equal(await count(), before);
  } finally {
    await env.DB.prepare('DROP TRIGGER reject_muse_test').run();
  }
});

test('the existing Daily packet and receipt organize Muse captures without activating them', async t => {
  const museClient = await client(t, { MUSE_CAPTURE_ENABLED: 'true' });
  const saved = (await capture(museClient, proposal({ summary: 'A distinct Daily acceptance fixture.' }))).structuredContent;
  const c = await client(t, {}, audiences.ACCESS_MCP_POLICY_AUD, daily);
  const { packet } = (await call(c, 'get_daily_review_packet', { include_reporting: false })).structuredContent;
  const candidates = packet.events.flatMap(event => event.saved_knowledge)
    .filter(knowledge => knowledge.status === 'candidate');
  assert.ok(candidates.some(knowledge => knowledge.knowledge_id === saved.knowledge.knowledge_id));
  const review = await call(c, 'commit_daily_review', {
    request_id: packet.review_identity.commit_request_id,
    run_id: packet.review_identity.run_id,
    batch_id: packet.batch_id,
    batch_version: packet.batch_version,
    context_snapshot_id: packet.context_snapshot_id,
    additions: [],
    outcomes: packet.events.map(event => ({
      event_id: event.event_id,
      ...(event.saved_knowledge.some(knowledge => knowledge.status === 'needs_review')
        ? { status: 'needs_review', resolution: 'deferred' }
        : { status: 'processed', resolution: 'no_entity_required' })
    }))
  });
  assert.equal(review.isError, undefined);
  for (const candidate of candidates) assert.equal((await read(c, candidate.knowledge_id)).status, 'candidate');
});
