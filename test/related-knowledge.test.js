import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from 'wrangler';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import worker from '../src/index.js';
import { getContextPacket, PACKET_MAX_BYTES } from '../src/context/service.js';

const harness = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });
const stamp = '2026-11-11T00:00:00.000Z';
const enabled = { relatedKnowledgeEnabled: true };
let env;

before(async () => {
  await harness.listen();
  const local = harness.getWorker();
  await local.applyD1Migrations('DB');
  env = await local.getEnv();
  const knowledge = (id, { title = id, statement = id, status = 'active', sensitivity = 'normal', version = 1 } = {}) =>
    env.DB.prepare(`INSERT INTO knowledge
      (knowledge_id,kind,title,statement,status,sensitivity,version,content_hash,last_mutation_id,created_at,updated_at)
      VALUES (?1,'fact',?2,?3,?4,?5,?6,?1,?1,?7,?7)`)
      .bind(id, title, statement, status, sensitivity, version, stamp);
  const relation = (id, source, target, { status = 'confirmed', sensitivity = 'normal', evidence = null, type = 'related', basis = 'inferred', confidence = 'tentative' } = {}) =>
    env.DB.prepare(`INSERT INTO relations
      (relation_id,source_type,source_id,relation_type,target_type,target_id,status,sensitivity,evidence_event_id,
        content_hash,last_mutation_id,created_at,updated_at,basis,confidence)
      VALUES (?1,'knowledge',?2,?8,'knowledge',?3,?4,?5,?6,?1,?1,?7,?7,?9,?10)`)
      .bind(id, source, target, status, sensitivity, evidence, stamp, type, basis, confidence);
  const event = (id, sensitivity) => env.DB.prepare(`INSERT INTO events
    (event_id,source_type,source_key,captured_at,summary,evidence_basis,status,sensitivity,content_hash,created_at,updated_at)
    VALUES (?1,'test',?1,?3,?1,'user_authored','pending',?2,?1,?3,?3)`).bind(id, sensitivity, stamp);
  await env.DB.batch([
    knowledge('k:root', { title: 'Anchor phrase' }),
    knowledge('k:out', { status: 'candidate', version: 2 }),
    knowledge('k:in'), knowledge('k:second-hop'),
    knowledge('k:hidden-endpoint', { sensitivity: 'sensitive' }),
    knowledge('k:hidden-edge'), knowledge('k:hidden-evidence'), knowledge('k:tentative-link'),
    knowledge('k:old', { status: 'superseded' }),
    event('e:visible', 'normal'), event('e:hidden', 'sensitive'),
    env.DB.prepare("INSERT INTO knowledge_sources VALUES ('k:out','e:visible','supports',?1)").bind(stamp),
    relation('r:hidden-endpoint', 'k:root', 'k:hidden-endpoint'),
    relation('r:hidden-edge', 'k:hidden-edge', 'k:root', { sensitivity: 'sensitive' }),
    relation('r:hidden-evidence', 'k:root', 'k:hidden-evidence', { evidence: 'e:hidden' }),
    relation('r:tentative', 'k:root', 'k:tentative-link', { status: 'candidate' }),
    relation('r:historic', 'k:root', 'k:old'),
    relation('r:out', 'k:root', 'k:out'), relation('r:in', 'k:in', 'k:root'),
    relation('r:duplicate', 'k:out', 'k:root'),
    relation('r:second-hop', 'k:out', 'k:second-hop'),
    knowledge('k:focus', { title: 'Focus fixture' }),
    knowledge('k:strong-in'), knowledge('k:strong-out'), knowledge('k:wrong-kind'),
    knowledge('k:weak-focus'), knowledge('k:private-focus', { sensitivity: 'sensitive' }),
    relation('r:strong-out', 'k:focus', 'k:strong-out', { type:'depends_on', basis:'explicit', confidence:'high', evidence:'e:visible' }),
    relation('r:strong-in', 'k:strong-in', 'k:focus', { type:'depends_on', basis:'explicit', confidence:'confirmed', evidence:'e:visible' }),
    relation('r:wrong-kind', 'k:focus', 'k:wrong-kind', { type:'supports', basis:'explicit', confidence:'high', evidence:'e:visible' }),
    relation('r:weak-focus', 'k:focus', 'k:weak-focus', { type:'depends_on', evidence:'e:visible' }),
    relation('r:private-focus', 'k:focus', 'k:private-focus', { type:'depends_on', basis:'explicit', confidence:'high', evidence:'e:visible' }),
    knowledge('k:hub', { statement: '日'.repeat(600) }),
    ...Array.from({ length: 7 }, (_, i) => knowledge(`k:wide:${i}`, { statement: '文'.repeat(600) })),
    ...Array.from({ length: 7 }, (_, i) => relation(`r:wide:${i}`, 'k:hub', `k:wide:${i}`))
  ]);
});
after(() => harness.close());

const ids = packet => packet.knowledge.map(row => row.knowledge_id);
const input = { target_type: 'knowledge', target_id: 'k:root', related: 'one_hop' };
const read = (args = input, options = enabled) => getContextPacket(env.DB, args, options);

test('opt-in expansion preserves current provenance, direction, status and sensitivity in both directions', async () => {
  for (const args of [input, { target_type: 'knowledge', query: 'Anchor phrase', related: 'one_hop' }]) {
    const packet = await read(args);
    assert.deepEqual(ids(packet), ['k:root', 'k:in', 'k:out']);
    assert.equal(packet.bounds.related_scan_limited, false);
    assert.equal(packet.bounds.has_more, false);
    assert.deepEqual(packet.knowledge[1].via_relation, {
      relation_id: 'r:in', type: 'related', status: 'confirmed', basis: 'inferred', confidence: 'tentative',
      direction: 'incoming', source_id: 'k:in', target_id: 'k:root'
    });
    assert.equal(packet.knowledge[2].status, 'candidate');
    assert.equal(packet.knowledge[2].version, 2);
    assert.equal(packet.knowledge[2].sources[0].event_id, 'e:visible');
    assert.doesNotMatch(JSON.stringify(packet), /hidden|tentative-link|second-hop|k:old/);
  }
  assert.equal((await read({ ...input, sensitivity: 'sensitive' })).bounds.has_more, true);
  assert.deepEqual(ids(await read({ ...input, target_id: 'k:old' })), ['k:old']);
  assert.deepEqual(ids(await read({ target_type: 'knowledge', query: 'No seed', related: 'one_hop' })), []);
  await assert.rejects(read({ ...input, target_id: 'k:hidden-endpoint' }), { code: 'context_target_not_found' });
});

test('caps traversal and packet size, keeping the direct hit first', async () => {
  const packet = await read({ ...input, target_id: 'k:hub' });
  assert.equal(packet.bounds.related_hops, 1);
  assert.equal(packet.bounds.related_scan_limited, true);
  assert.equal(packet.bounds.has_more, true);
  assert.equal(ids(packet)[0], 'k:hub');
  assert.ok(packet.knowledge.length <= 4);
  assert.ok(Buffer.byteLength(JSON.stringify(packet)) <= PACKET_MAX_BYTES);
  const lowLoad = await read({ ...input, target_id: 'k:hub', mode: 'low_load' });
  assert.ok(lowLoad.knowledge.length <= 3);
});

test('REST and MCP only expose expansion with the flag and applicable Access identity', async () => {
  const url = new URL('https://fixture.invalid/api/v1/context/packet');
  url.search = new URLSearchParams(input);
  const ctx = { access: { getIdentity: async () => ({ email: 'owner@test.invalid', sub: 'owner-fixture' }) } };
  const active = { ...env, CONTEXT_RELATED_KNOWLEDGE_ENABLED: 'true' };
  const disabled = await worker.fetch(new Request(url), env, ctx);
  assert.equal(disabled.status, 404);
  assert.equal((await disabled.json()).error.code, 'context_related_disabled');
  const rest = await worker.fetch(new Request(url), active, ctx);
  assert.equal(rest.status, 200);
  assert.deepEqual(ids((await rest.json()).packet), ['k:root', 'k:in', 'k:out']);

  for (const [name, config, endpoint, access, exposed] of [
    ['enabled owner', active, '/mcp', ctx.access, true],
    ['delegated user', { ...active, ACCESS_MCP_POLICY_AUD: 'mcp-audience' }, '/mcp',
      { ...ctx.access, aud: 'mcp-audience' }, true],
    ['disabled owner', env, '/mcp', ctx.access, false],
    ['Muse', { ...active, ACCESS_MUSE_POLICY_AUD: 'muse-audience' }, '/muse/mcp',
      { ...ctx.access, aud: 'muse-audience' }, false]
  ]) {
    const client = new Client({ name: 'related-knowledge-fixture', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint, url), {
        fetch: (address, init) => worker.fetch(new Request(address, init), config, { access })
      }));
      const tool = (await client.listTools()).tools.find(tool => tool.name === 'get_context_packet');
      assert.equal(Object.hasOwn(tool.inputSchema.properties, 'related'), exposed, name);
      assert.equal(Object.hasOwn(tool.inputSchema.properties, 'relation_type'), exposed, name);
      const focus = await client.callTool({ name: tool.name, arguments: {target_type:'knowledge',target_id:'k:focus',related:'one_hop',relation_type:'depends_on'} });
      if(exposed){
        const fp=focus.structuredContent.packet;
        assert.deepEqual(ids(fp),['k:focus','k:strong-in','k:strong-out']);
        assert.equal(fp.bounds.coverage,'selected_type_and_evidence_only');
        assert.equal(fp.bounds.relation_type,'depends_on');
        assert.deepEqual(fp.knowledge.slice(1).map(k=>k.via_relation.direction),['incoming','outgoing']);
      }else assert.equal(focus.isError,true,name);
      const optIn = await client.callTool({ name: tool.name, arguments: input });
      if (exposed) assert.deepEqual(ids(optIn.structuredContent.packet), ['k:root', 'k:in', 'k:out']);
      else assert.equal(optIn.isError, true, name);
      const { related, ...ordinary } = input;
      const legacy = await client.callTool({ name: tool.name, arguments: ordinary });
      assert.deepEqual(ids(legacy.structuredContent.packet), ['k:root']);
      assert.equal(Object.hasOwn(legacy.structuredContent.packet.bounds, 'related_hops'), false);
    } finally {
      await client.close();
    }
  }
});

test('an ID expansion stops reading after the eligible edge window in a dense graph', async t => {
  const args = { ...input, target_id: 'k:hub' };
  async function measure() {
    let reads = 0, writes = 0;
    const measured = {
      prepare: sql => ({ bind: (...bindings) => ({ all: async () => {
        const result = await env.DB.prepare(sql).bind(...bindings).all();
        reads += result.meta.rows_read;
        writes += result.meta.rows_written;
        return result;
      } }) })
    };
    const packet = await getContextPacket(measured, args, enabled);
    assert.equal(writes, 0);
    assert.equal(packet.bounds.related_scan_limited, true);
    return { reads, ids: ids(packet) };
  }
  const initial = await measure();
  await env.DB.batch([
    env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<400)
      INSERT INTO knowledge(knowledge_id,kind,title,statement,status,content_hash,last_mutation_id,created_at,updated_at)
      SELECT 'k:dense:'||i,'fact','Synthetic','Synthetic','active','dense:'||i,'fixture',?1,?1 FROM n`).bind(stamp),
    env.DB.prepare(`INSERT INTO relations
      (relation_id,source_type,source_id,relation_type,target_type,target_id,status,content_hash,last_mutation_id,created_at,updated_at)
      SELECT 'r:'||knowledge_id,'knowledge','k:hub','related','knowledge',knowledge_id,'confirmed',knowledge_id,'fixture',?1,?1
      FROM knowledge WHERE knowledge_id GLOB 'k:dense:*'`).bind(stamp)
  ]);
  const dense = await measure();
  t.diagnostic(`Eligible edges 7 → 407: ${initial.reads} → ${dense.reads} rows read`);
  assert.deepEqual(dense.ids, initial.ids);
  assert.equal(dense.reads, initial.reads);
});

test('focused Relation uses a bounded D1 edge window despite 500 other-type links', async t => {
  const args={target_type:'knowledge',target_id:'k:focus',related:'one_hop',relation_type:'depends_on'};
  async function measure(){
    let reads=0,writes=0,queries=0;
    const measured={prepare:sql=>({bind:(...bindings)=>({all:async()=>{
      const result=await env.DB.prepare(sql).bind(...bindings).all();
      queries++;reads+=result.meta.rows_read;writes+=result.meta.rows_written;return result;
    }})})};
    const result=await getContextPacket(measured,args,enabled);
    return {reads,writes,queries,ids:ids(result)};
  }
  const initial=await measure();
  await env.DB.batch([
    env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500)
      INSERT INTO knowledge(knowledge_id,kind,title,statement,status,content_hash,last_mutation_id,created_at,updated_at)
      SELECT 'k:focus-noise:'||i,'fact','Synthetic','Synthetic','active','focusnoise:'||i,'fixture',?1,?1 FROM n`).bind(stamp),
    env.DB.prepare(`INSERT INTO relations(relation_id,source_type,source_id,relation_type,target_type,target_id,status,basis,confidence,evidence_event_id,content_hash,last_mutation_id,created_at,updated_at)
      SELECT 'r:'||knowledge_id,'knowledge','k:focus','related_to','knowledge',knowledge_id,'confirmed','explicit','high','e:visible',knowledge_id,'fixture',?1,?1 FROM knowledge WHERE knowledge_id GLOB 'k:focus-noise:*'`).bind(stamp)
  ]);
  const after=await measure();
  assert.deepEqual(after.ids,initial.ids);
  assert.deepEqual(initial.ids,['k:focus','k:strong-in','k:strong-out']);
  assert.equal(initial.queries,1);assert.equal(after.queries,1);
  assert.equal(initial.writes,0);assert.equal(after.writes,0);
  assert.equal(after.reads,initial.reads);
  t.diagnostic(`Other-type links 0 → 500: ${initial.reads} → ${after.reads} D1 rows read (local harness)`);
});
