import test from 'node:test';
import assert from 'node:assert/strict';
import { auditKnowledgeConnections } from '../tools/maintenance/knowledge_connection_audit.mjs';
import { normalizeGithubFile } from '../src/migration/normalizers.js';

function fixture() {
  const documents = ['a', 'b'].map(id => ({ path: `${id}.md`, blob_sha: `blob-${id}`,
    content: `---\nid: legacy.${id}\nsource: user-reported\nrelations:\n  - type: related\n    target: legacy.${id === 'a' ? 'b' : 'a'}\n---\n# ${id}\n` }));
  return { documents, snapshot: {
    knowledge: ['a', 'b'].map(id => ({ knowledge_id: `knowledge:${id}`, status: 'active', sensitivity: id === 'b' ? 'sensitive' : 'normal' })),
    events: ['a', 'b'].map(id => ({ event_id: `event:${id}`, source_type: 'legacy_github_knowledge', source_key: `${id}.md`,
      evidence_basis: 'user_explicit', payload_json: JSON.stringify({ legacy_id: `legacy.${id}`, blob_sha: `blob-${id}` }) })),
    sources: ['a', 'b'].map(id => ({ knowledge_id: `knowledge:${id}`, event_id: `event:${id}`, relation: 'supports' })), relations: []
  } };
}

test('connection repair restores pinned source links once, preserves sensitivity and never resurrects rejected links', () => {
  const { snapshot, documents } = fixture();
  const plan = auditKnowledgeConnections(snapshot, documents);
  assert.equal(plan.additions.length, 1); // Reverse related links are one connection.
  assert.equal(plan.additions[0].input.basis, 'explicit');
  assert.equal(plan.additions[0].input.sensitivity, 'sensitive');
  assert.equal(plan.unconnected.length, 0);
  for (const status of ['confirmed', 'rejected', 'archived']) {
    snapshot.relations = [{ ...plan.additions[0].input, status }];
    assert.equal(auditKnowledgeConnections(snapshot, documents).additions.length, 0);
  }
  snapshot.relations = [];
  documents[0].blob_sha = 'changed';
  assert.equal(auditKnowledgeConnections(snapshot, documents).additions.length, 0);
  assert.ok(auditKnowledgeConnections(snapshot, documents).unresolved.length > 0);
  documents[0].blob_sha = 'blob-a';
  snapshot.knowledge.push({ ...snapshot.knowledge[1], knowledge_id: 'knowledge:duplicate' });
  snapshot.sources.push({ ...snapshot.sources[1], knowledge_id: 'knowledge:duplicate' });
  assert.ok(auditKnowledgeConnections(snapshot, documents).unresolved.some(row => row.reason === 'unmapped_or_ambiguous_legacy_link'));
});

test('reviewed interpretation remains candidate; unconnected knowledge is not linked by title or ID similarity', () => {
  const { snapshot } = fixture();
  snapshot.events.forEach(row => { row.source_type = 'conversation'; });
  assert.equal(auditKnowledgeConnections(snapshot).additions.length, 0);
  const candidate = { source_id: 'knowledge:a', target_id: 'knowledge:b', relation_type: 'depends_on', evidence_event_id: 'event:a', reason: 'Reviewed shared context' };
  const plan = auditKnowledgeConnections(snapshot, [], [candidate]);
  assert.equal(plan.additions[0].input.basis, 'inferred');
  assert.equal(plan.additions[0].input.status, 'candidate');
  assert.throws(() => auditKnowledgeConnections(snapshot, [], [{ ...candidate, evidence_event_id: 'missing' }]));
  assert.throws(() => auditKnowledgeConnections(snapshot, [], [{ ...candidate, reason: '' }]));
});

test('new legacy imports retain relation metadata as evidence without creating confirmed Knowledge relations', async () => {
  const { documents } = fixture();
  for (const newline of ['\n', '\r\n']) {
    const entry = await normalizeGithubFile({ path: 'a.md', blobSha: 'blob-a', sourceCommit: 'pinned', content: documents[0].content.replaceAll('\n', newline) });
    assert.equal(entry.operations.length, 1);
    assert.equal(entry.operations[0].type, 'event');
    assert.deepEqual(entry.operations[0].input.payload.legacy_relations, [{ type: 'related', target: 'legacy.b' }]);
  }
});
