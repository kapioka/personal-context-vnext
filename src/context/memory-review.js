import { findDuplicateCandidates } from './duplicate-review.js';
import { DomainError } from '../domain/errors.js';
import { buildCorrectionImpact } from './correction-impact.js';

export const REVIEW_TRIGGERS = ['new_record', 'revised', 'explicit_correction', 'retrieval_miss'];
export const MEMORY_VIEWS = ['topic_brief', 'dreaming_review'];
const MAX_BYTES = 8192;
const MAX_ITEMS = 4;
const MAX_EVIDENCE = 3;

/** Owner-only optional projections. No model calls, writes, or derived store. */
export function memoryReviewEnabled(env, actor) {
  return env.CONTEXT_MEMORY_REVIEW_ENABLED === 'true' && typeof actor === 'string' && actor.startsWith('access:');
}

function project(row) {
  const evidence = row.sources.slice(0, MAX_EVIDENCE).map(source => ({
    event_id: source.event_id, relation: source.relation, evidence_basis: source.evidence_basis,
    ...(source.statement_change_evidence ? { statement_change_evidence: true } : {})
  }));
  const contradicts = row.sources.filter(source => source.relation === 'contradicts');
  // Do not count or name an unavailable source. Unknown evidence remains unknown.
  const short = Array.from(row.statement).slice(0, 150).join('');
  return {
    knowledge_id: row.knowledge_id, version: row.version, title: Array.from(row.title).slice(0, 72).join(''),
    excerpt: short, excerpt_truncated: row.statement_truncated || short !== row.statement,
    status: row.status, confidence: row.confidence,
    valid_from: row.valid_from ?? null, valid_to: row.valid_to ?? null,
    evidence, counterevidence: contradicts.slice(0, 2).map(source => source.event_id),
    evidence_coverage: evidence.length ? (row.source_count > evidence.length ? 'partial' : 'visible') : 'unavailable',
    ...(row.via_relation ? { via: { id: row.via_relation.relation_id, type: row.via_relation.type } } : {})
  };
}

async function currentRevision(db, focal) {
  // By ID and version only. Never return historical text or source references
  // from snapshots: a record can now have a lower sensitivity than it once did.
  return db.prepare(`SELECT k.version,k.status,k.sensitivity,k.created_at,k.updated_at,
    r.created_at AS revision_at,
    CASE WHEN json_extract(r.before_json,'$.statement') IS NOT NULL
      AND json_extract(r.before_json,'$.statement') IS NOT json_extract(r.after_json,'$.statement')
      THEN 1 ELSE 0 END AS statement_changed
    FROM knowledge k LEFT JOIN knowledge_revisions r
      ON r.knowledge_id=k.knowledge_id AND r.revision_no=k.version
    WHERE k.knowledge_id=?1 AND k.version=?2 AND k.status=?3 AND k.sensitivity=?4`)
    .bind(focal.knowledge_id, focal.version, focal.status, focal.sensitivity).first();
}

export async function buildMemoryView(db, input, packet, discover = null) {
  const cap = input.mode === 'low_load' ? 3 : MAX_ITEMS;
  const items = packet.knowledge.slice(0, cap).map(project);
  if (input.memory_view === 'topic_brief') {
    return bounded({
      ...base(packet, input, items),
      guidance: 'Derived excerpts only. Open the original by Knowledge ID and compare version and validity; visible counterevidence is not a complete conflict check.'
    });
  }
  const focal = packet.knowledge[0];
  if (!focal || focal.knowledge_id !== input.target_id) {
    throw new DomainError('No accessible Knowledge', 'context_target_not_found', 404);
  }
  const revision = await currentRevision(db, focal);
  if (!revision) throw new DomainError('Knowledge changed; re-read the current record', 'context_review_stale', 409);
  const supported = input.review_trigger === 'retrieval_miss'
    || (input.review_trigger === 'new_record' && revision.version === 1)
    || (input.review_trigger === 'revised' && revision.version > 1 && revision.revision_at)
    || (input.review_trigger === 'explicit_correction' && !!revision.statement_changed &&
      focal.sources.some(s => s.statement_change_evidence && s.evidence_basis === 'user_explicit'));
  const out = base(packet, input, items);
  out.review = {
    trigger: input.review_trigger, state: supported ? 'candidate_only' : 'trigger_not_evidenced',
    focal_id: focal.knowledge_id, focal_version: focal.version, updated_at: revision.updated_at,
    interpretation_changed: !!(supported && input.review_trigger === 'explicit_correction'),
    candidates: []
  };
  if (supported) {
    for (const id of items[0].counterevidence) out.review.candidates.push({ kind: 'possible_contradiction', evidence_event_id: id });
    if (out.review.interpretation_changed) out.review.candidates.push({ kind: 'check_stale_interpretation', knowledge_id: focal.knowledge_id, version: focal.version });
    for (const item of items.slice(1)) {
      if (item.via) out.review.candidates.push({ kind: 'review_existing_link', knowledge_id: item.knowledge_id, version: item.version, relation_id: item.via.id });
    }
    if (out.review.interpretation_changed && revision.revision_at) {
      out.review.impact = await buildCorrectionImpact(db, {
        id: focal.knowledge_id, correctionAt: revision.revision_at, normal: input.mode !== 'low_load', sensitivity: input.sensitivity
      });
    }
    if (input.review_duplicates===true) out.review.duplicate_candidates=await findDuplicateCandidates(db,focal);
    if (discover && out.items.length < cap) {
      const matches = await discover();
      const seen = new Set(out.items.map(item => item.knowledge_id));
      const match = matches.knowledge.find(item => !seen.has(item.knowledge_id));
      if (match) {
        out.items.push(project(match));
        out.review.candidates.push({ kind: 'compare_search_match', knowledge_id: match.knowledge_id,
          version: match.version, basis: 'keyword_match_not_relationship' });
      }
      out.bounds.has_more ||= matches.bounds.has_more || matches.knowledge.filter(item => !seen.has(item.knowledge_id)).length > 1;
    }
  } else {
    out.items.splice(1);
  }
  out.guidance = 'Only review this focal and shown evidence. These are leads, not new or confirmed relations, decisions, or corrections. If meanings conflict, report candidate and visible evidence to the owner; do not mutate or call a write tool. A missing candidate does not prove consistency.';
  return bounded(out);
}

function base(packet, input, items) {
  return {
    target_type: 'knowledge', mode: packet.mode, memory_view: input.memory_view, items,
    bounds: { related_hops: packet.bounds.related_hops ?? 0, has_more: packet.bounds.has_more || packet.knowledge.length > items.length },
    retrieved_at: packet.retrieved_at
  };
}

function bounded(out) {
  const size = () => new TextEncoder().encode(JSON.stringify(out)).length;
  while(size()>MAX_BYTES&&out.review?.duplicate_candidates?.items.length){out.review.duplicate_candidates.items.pop();out.review.duplicate_candidates.has_more=true;out.bounds.has_more=true;}
  while (size() > MAX_BYTES && out.items.length > 1) {
    const removed = out.items.pop();
    if (out.review) out.review.candidates = out.review.candidates.filter(c => c.knowledge_id !== removed.knowledge_id);
    out.bounds.has_more = true;
  }
  while (size() > MAX_BYTES && out.review?.impact?.items.length) {
    out.review.impact.items.pop(); // breadth-first: retained dependents never lose their shown antecedent
    out.bounds.has_more = true;
  }
  if (size() <= MAX_BYTES) return out;
  throw new DomainError('Memory view exceeds the context budget; narrow the request', 'context_budget_exceeded', 413);
}
