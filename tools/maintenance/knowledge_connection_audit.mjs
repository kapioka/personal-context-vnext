import { createHash } from 'node:crypto';
import { legacyLinks } from '../../src/migration/legacy-links.js';

const visible = row => !['archived', 'superseded'].includes(row.status);
const explicitBases = new Set(['user_explicit', 'user_confirmed', 'user_authored', 'external_source']);
const supportedTypes = new Set(['related', 'related_to', 'based_on', 'influences', 'depends_on', 'supports', 'derived_from']);
const digest = text => createHash('sha256').update(text).digest('hex');

function signature(source, type, target) {
  if (['related', 'related_to'].includes(type)) return [...[source, target].sort(), 'related_to'].join('|');
  return [source, type, target].join('|');
}

// No writes: snapshot is current D1; documents must be pinned by the retained
// Event blob SHA. Human-reviewed interpretations remain inferred candidates.
export function auditKnowledgeConnections(snapshot, documents = [], reviewedCandidates = []) {
  const knowledge = new Map(snapshot.knowledge.filter(visible).map(row => [row.knowledge_id, row]));
  const events = new Map(snapshot.events.map(row => [row.event_id, row]));
  const docs = new Map(documents.map(row => [row.path, row]));
  const legacy = new Map();
  const origins = [];
  const unresolved = [];
  for (const source of snapshot.sources) {
    if (!knowledge.has(source.knowledge_id) || !['supports', 'context'].includes(source.relation)) continue;
    const event = events.get(source.event_id);
    if (event?.source_type !== 'legacy_github_knowledge') continue;
    const payload = JSON.parse(event.payload_json);
    const doc = docs.get(event.source_key);
    if (!doc || !payload.blob_sha || doc.blob_sha !== payload.blob_sha) {
      unresolved.push({ source_id: source.knowledge_id, path: event.source_key, reason: 'pinned_document_unavailable' });
      continue;
    }
    const parsed = legacyLinks(doc.content);
    if (!parsed.id && !parsed.relations.length) continue;
    if (!parsed.id || (payload.legacy_id && payload.legacy_id !== parsed.id)) {
      unresolved.push({ source_id: source.knowledge_id, path: event.source_key, reason: 'legacy_identity_mismatch' });
      continue;
    }
    if (!legacy.has(parsed.id)) legacy.set(parsed.id, new Set());
    legacy.get(parsed.id).add(source.knowledge_id);
    origins.push({ source, event, parsed });
  }
  const seen = new Set(snapshot.relations.filter(row => row.source_type === 'knowledge' && row.target_type === 'knowledge')
    .map(row => signature(row.source_id, row.relation_type, row.target_id)));
  const additions = [];
  function add(sourceId, type, targetId, eventId, basis, reason) {
    if (!knowledge.has(sourceId) || !knowledge.has(targetId) || sourceId === targetId || !supportedTypes.has(type)) return;
    const key = signature(sourceId, type, targetId);
    if (seen.has(key)) return; // Preserve rejected/archived decisions too.
    seen.add(key);
    const normalizedType = type === 'related' ? 'related_to' : type;
    const sensitivities = ['normal', 'sensitive', 'restricted'];
    const sensitivity = sensitivities[Math.max(...[knowledge.get(sourceId), knowledge.get(targetId), events.get(eventId)]
      .filter(Boolean).map(row => Math.max(0, sensitivities.indexOf(row.sensitivity))))];
    additions.push({ reason, input: {
      relation_id: `relation:connection-repair:${digest(key).slice(0, 24)}`,
      source_type: 'knowledge', source_id: sourceId, relation_type: normalizedType,
      target_type: 'knowledge', target_id: targetId,
      basis, confidence: basis === 'explicit' ? 'confirmed' : 'tentative',
      status: basis === 'explicit' ? 'confirmed' : 'candidate',
      evidence_event_id: eventId, sensitivity
    } });
  }
  for (const { source, event, parsed } of origins) {
    for (const link of parsed.relations) {
      if (link.type === 'parent' || link.target.startsWith('project.')) continue; // Navigation hubs were intentionally not Knowledge records.
      const targets = legacy.get(link.target);
      if (targets?.size !== 1 || !supportedTypes.has(link.type)) {
        unresolved.push({ source_id: source.knowledge_id, target_legacy_id: link.target, reason: 'unmapped_or_ambiguous_legacy_link' });
        continue;
      }
      const explicit = explicitBases.has(event.evidence_basis);
      add(source.knowledge_id, link.type, [...targets][0], event.event_id, explicit ? 'explicit' : 'inferred', 'restored_pinned_legacy_link');
    }
  }
  for (const candidate of reviewedCandidates) {
    if (!candidate.reason?.trim() || !events.has(candidate.evidence_event_id) ||
        !snapshot.sources.some(source => source.event_id === candidate.evidence_event_id &&
          [candidate.source_id, candidate.target_id].includes(source.knowledge_id) && ['supports', 'context'].includes(source.relation))) {
      throw new Error('Reviewed connection requires a reason and an endpoint source Event');
    }
    if (!knowledge.has(candidate.source_id) || !knowledge.has(candidate.target_id) || !supportedTypes.has(candidate.relation_type)) {
      throw new Error('Reviewed connection endpoint or type is unavailable');
    }
    add(candidate.source_id, candidate.relation_type, candidate.target_id, candidate.evidence_event_id, 'inferred', candidate.reason);
  }
  const connected = new Set();
  for (const row of [...snapshot.relations.filter(row => ['candidate', 'confirmed'].includes(row.status)), ...additions.map(row => row.input)]) {
    if (row.source_type !== 'knowledge' || row.target_type !== 'knowledge' || !knowledge.has(row.source_id) || !knowledge.has(row.target_id)) continue;
    connected.add(row.source_id); connected.add(row.target_id);
  }
  return { additions, unresolved, unconnected: [...knowledge.keys()].filter(id => !connected.has(id)),
    counts: { knowledge: knowledge.size, restored: additions.filter(row => row.input.basis === 'explicit').length,
      candidates: additions.filter(row => row.input.basis === 'inferred').length, connected: connected.size } };
}
