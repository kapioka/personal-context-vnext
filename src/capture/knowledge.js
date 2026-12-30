import { INDEPENDENT_EVIDENCE_BASES, USER_EVIDENCE_BASES } from '../domain/constants.js';
import { DomainError } from '../domain/errors.js';
import { prepareKnowledgeCreation, knowledgeCreationStatements, prepareKnowledgeUpdate } from '../domain/knowledge.js';
import { nowIso, sha256Hex, stableJson } from '../domain/utils.js';

const userKinds = new Set(['decision','preference','policy']);
const kinds = new Set(['decision','preference','policy','workflow','state','fact','lesson','requirement']);
const mapped = { state_change:'state', resolution:'lesson', failure:'lesson' };
const rank = { normal:0, sensitive:1, restricted:2 };

export async function readCapturedKnowledge(db, eventId) {
  const row = await db.prepare(`SELECT k.knowledge_id,k.status,k.version FROM knowledge_sources s
    JOIN knowledge k ON k.knowledge_id=s.knowledge_id WHERE s.event_id=?1
    ORDER BY k.updated_at DESC,k.knowledge_id LIMIT 1`).bind(eventId).first();
  return row ? { ...row, action:'existing' } : null;
}

// Reuse domain validation/history and commit evidence plus Knowledge in ONE D1
// transaction. Event pending means daily enrichment, never a saving approval gate.
export async function saveCapturedKnowledge(db, prepared, classification, actor) {
  const event = prepared.event, payload = event.payload, details = payload.details;
  let statements = [], expected = null, result = null, newMeaning = null;
  if (event.sensitivity !== 'restricted') {
    const kind = classification.kind ?? payload.signal_types.map(s => mapped[s] ?? s).find(s => kinds.has(s)) ?? 'fact';
    const independent = INDEPENDENT_EVIDENCE_BASES.has(event.evidence_basis);
    const canActivate = independent && (!userKinds.has(kind) || USER_EVIDENCE_BASES.has(event.evidence_basis));
    const tentative = !canActivate || Boolean(details.unresolved?.length);
    const status = classification.conflicts_with || classification.status === 'needs_review'
      ? 'needs_review' : tentative ? 'candidate' : classification.status ?? 'active';
    const title = typeof details.title === 'string' ? details.title.slice(0,500) : event.summary.slice(0, 100);
    const scope = details.project ? { project: details.project } : {};
    const knowledge = { kind, title, statement:event.summary, scope, status,
      confidence:status === 'active' ? 'high' : 'tentative', sensitivity:event.sensitivity,
      source_event_ids:[event.event_id] };
    if (classification.status === 'active' && !canActivate) {
      throw new DomainError('insufficient_evidence', 'This source cannot activate this kind of Knowledge', 422);
    }
    if (classification.replaces) {
      if (!USER_EVIDENCE_BASES.has(event.evidence_basis) || tentative || status !== 'active') {
        throw new DomainError('explicit_evidence_required', 'Corrections require explicit, resolved user evidence', 422);
      }
      const { knowledge_id, expected_version } = classification.replaces;
      expected = await db.prepare('SELECT knowledge_id,version,content_hash,sensitivity FROM knowledge WHERE knowledge_id=?1').bind(knowledge_id).first();
      if (!expected) throw new DomainError('knowledge_not_found', 'Correction target is unknown', 404);
      if (expected.sensitivity === 'restricted' || rank[event.sensitivity] > rank[expected.sensitivity]) {
        throw new DomainError('sensitivity_conflict', 'Correction cannot weaken source or target sensitivity', 422);
      }
      const plan = await prepareKnowledgeUpdate(db, knowledge_id, {
        expected_version, statement:event.summary, status:'active',
        ...(classification.kind ? {kind} : {}), reason:'explicit conversation correction'
      }, actor, { sourceEventId:event.event_id, preparedSourceEvent:event,
        mutationId:`mutation:capture:${await sha256Hex(event.source_key)}` });
      statements = plan.statements;
      result = { knowledge_id, status:'active', version:plan.version, action:'updated' };
    } else {
      if (classification.conflicts_with) {
        expected = await db.prepare('SELECT knowledge_id,version,content_hash,sensitivity FROM knowledge WHERE knowledge_id=?1')
          .bind(classification.conflicts_with).first();
        if (!expected) throw new DomainError('knowledge_not_found', 'Conflict target is unknown', 404);
        if (rank[expected.sensitivity] > rank[event.sensitivity]) throw new DomainError('sensitivity_conflict', 'Conflict cannot disclose a more sensitive target', 422);
      }
      // Exact equality only; semantic equivalence and contradictions belong to
      // the conversation client, never a lexical server heuristic.
      const same = await db.prepare(`SELECT knowledge_id,version,content_hash,sensitivity FROM knowledge
        WHERE kind=?1 AND statement=?2 AND scope_json=?3 AND status=?4 AND sensitivity=?5
        ORDER BY knowledge_id LIMIT 1`).bind(kind,event.summary,stableJson(scope),status,event.sensitivity).first();
      if (same) {
        expected = same;
        statements = [db.prepare(`INSERT INTO knowledge_sources(knowledge_id,event_id,relation,created_at)
          VALUES(?1,?2,'supports',?3)`).bind(same.knowledge_id,event.event_id,nowIso())];
        result = { knowledge_id:same.knowledge_id, status, version:same.version, action:'source_added' };
      } else {
        const knowledge_id = `knowledge:capture:${await sha256Hex(event.source_key)}`;
        newMeaning = stableJson({kind,statement:event.summary,scope_json:stableJson(scope),status,sensitivity:event.sensitivity});
        const plan = await prepareKnowledgeCreation(db, { ...knowledge, knowledge_id }, actor,
          {events:new Map([[event.event_id,event]])});
        statements = knowledgeCreationStatements(db, [plan]);
        result = { knowledge_id, status, version:1, action:'created' };
      }
    }
  } else if (classification.replaces || classification.conflicts_with) {
    throw new DomainError('restricted_review', 'Restricted capture cannot change or reference Knowledge', 422);
  }
  const assertionId = `capture-assertion:${crypto.randomUUID()}`;
  const guard = db.prepare(`INSERT INTO mcp_scope_assertions(assertion_id,valid) SELECT ?1,CASE WHEN
    NOT EXISTS(SELECT 1 FROM events WHERE source_type=?2 AND source_key=?3)
    AND (?4 IS NULL OR EXISTS(SELECT 1 FROM knowledge WHERE knowledge_id=?4 AND version=?5 AND content_hash=?6 AND sensitivity=?7))
    AND (?8 IS NULL OR NOT EXISTS(SELECT 1 FROM knowledge WHERE kind=json_extract(?8,'$.kind')
      AND statement=json_extract(?8,'$.statement') AND scope_json=json_extract(?8,'$.scope_json')
      AND status=json_extract(?8,'$.status') AND sensitivity=json_extract(?8,'$.sensitivity')))
    THEN 1 ELSE 0 END`).bind(assertionId,event.source_type,event.source_key,expected?.knowledge_id ?? null,
      expected?.version ?? null,expected?.content_hash ?? null,expected?.sensitivity ?? null,newMeaning);
  try {
    await db.batch([guard, prepared.statement, ...statements,
      db.prepare('DELETE FROM mcp_scope_assertions WHERE assertion_id=?1').bind(assertionId)]);
  } catch (error) {
    if (/CHECK constraint failed/.test(String(error))) throw new DomainError('scope_revision_conflict', 'Capture or Knowledge changed before saving', 409);
    throw error;
  }
  return result;
}
