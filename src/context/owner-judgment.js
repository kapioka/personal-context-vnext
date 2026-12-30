// Shared by Dashboard presentation and read-only Daily reporting. A Daily
// receipt is not itself evidence that another human judgment is required.
// Internal SELECT projection, with events_with_review_status aliased as e.
// Exact text plus a supporting source proves storage, never owner adoption or
// an authorized replacement scope. Historical/inaccessible targets do not count.
// Anchor correlated lookups on this Event's source index. SQLite otherwise can
// start from all Knowledge matching a status, repeating a corpus scan per Event.
export const exactKnowledgeRecording = `EXISTS(SELECT 1 FROM knowledge_sources ks INDEXED BY idx_knowledge_sources_event
  JOIN knowledge k ON k.knowledge_id=ks.knowledge_id
  WHERE ks.event_id=e.event_id AND ks.relation='supports'
    AND k.statement=e.summary AND k.sensitivity=e.sensitivity
    AND k.status IN ('active','candidate','needs_review')) AS recorded_exactly`;

export const additionalRecordingDiagnostics = `
  EXISTS(SELECT 1 FROM knowledge_sources ks INDEXED BY idx_knowledge_sources_event JOIN knowledge k ON k.knowledge_id=ks.knowledge_id
    WHERE ks.event_id=e.event_id AND ks.relation='supports' AND k.sensitivity=e.sensitivity
    AND length(e.summary)>0 AND instr(k.statement,e.summary)>0
    AND k.status IN ('active','candidate','needs_review')) AS recorded_with_context,
  EXISTS(SELECT 1 FROM knowledge_sources ks INDEXED BY idx_knowledge_sources_event JOIN knowledge k ON k.knowledge_id=ks.knowledge_id
    WHERE ks.event_id=e.event_id AND ks.relation='supports' AND k.sensitivity=e.sensitivity
    AND k.statement=e.summary AND k.status IN ('superseded','archived')) AS recorded_historically,
  EXISTS(SELECT 1 FROM knowledge_sources ks INDEXED BY idx_knowledge_sources_event JOIN knowledge k ON k.knowledge_id=ks.knowledge_id
    WHERE ks.event_id=e.event_id AND ks.relation='supports' AND k.sensitivity=e.sensitivity
    AND k.statement=e.summary AND k.status='active'
    AND NOT EXISTS(SELECT 1 FROM relations r WHERE r.relation_type='contradicts'
      AND r.status IN ('candidate','confirmed')
      AND ((r.source_type='knowledge' AND r.source_id=k.knowledge_id)
        OR (r.target_type='knowledge' AND r.target_id=k.knowledge_id)))) AS recorded_active`;

// This is stored operational evidence, not a newly inferred owner decision.
// Keep the original deferred receipt/status; suppress only a redundant judgment cue.
export function isStoredDeferredEvent(event) {
  return event.status === 'needs_review' && event.evidence_basis === 'tool_verified' &&
    event.sensitivity === 'normal' && !!event.recorded_active &&
    !JSON.parse(event.payload_json ?? '{}').details?.unresolved?.length;
}

export function reviewDiagnostics() {
  return { waiting_by_evidence: {}, waiting_recorded_exactly: 0 };
}

export function countWaitingDiagnostic(diagnostics, event) {
  const basis = event.evidence_basis;
  diagnostics.waiting_by_evidence[basis] = (diagnostics.waiting_by_evidence[basis] ?? 0) + 1;
  if (event.recorded_exactly) diagnostics.waiting_recorded_exactly++;
}

export function ownerJudgmentState(event, actions, applications, knowledge) {
  const approval = actions.find(a => a.evidence_event_id === event.event_id && a.source_id !== event.event_id &&
    ['approve', 'correct'].includes(a.action) && a.actor.startsWith('access:'));
  const details = JSON.parse(event.payload_json ?? '{}').details;
  if (!approval || event.source_type !== 'owner-review' || event.evidence_basis !== 'user_confirmed' ||
      event.source_key !== approval.request_id || details?.original_event_id !== approval.source_id ||
      details.original_revision !== approval.source_revision || JSON.parse(approval.after_json).summary !== event.summary) return null;
  const latest = actions.filter(a => a.source_id === approval.source_id && !JSON.parse(a.after_json).application)
    .sort((a, b) => b.version - a.version)[0];
  const application = applications.find(a => a.approval_event_id === event.event_id);
  const target = application ? knowledge.find(k => k.knowledge_id === application.knowledge_id) : null;
  const application_status = latest?.request_id !== approval.request_id || application && application.approval_revision !== event.content_hash
    ? 'conflict' : application ? target?.version === application.target_version ? 'applied' : 'changed_after_application' : 'unapplied';
  const application_reason = application_status === 'unapplied'
    ? event.recorded_exactly ? 'exact_statement_saved' : event.recorded_with_context ? 'approved_statement_saved'
      : event.recorded_historically ? 'historical_record' : 'target_scope_required'
    : { applied: 'application_receipt', conflict: 'approval_conflict', changed_after_application: 'target_changed' }[application_status];
  return { judgment_complete: true, application_status, application_reason };
}

export async function eventReviewSummary(db, {currentDailyJudgments} = {}) {
  // Record content stays server-side. The optional identity set is supplied by the caller's own receipts.
  const rows = await db.batch([
    db.prepare(`SELECT e.event_id,e.source_type,e.source_key,e.evidence_basis,e.sensitivity,e.content_hash,e.summary,e.status,e.payload_json,
      ${exactKnowledgeRecording},${additionalRecordingDiagnostics} FROM events_with_review_status e
      WHERE e.status='needs_review' OR (e.source_type='owner-review' AND e.evidence_basis='user_confirmed')`),
    db.prepare("SELECT * FROM owner_review_actions WHERE source_type='event'"),
    db.prepare("SELECT result_json FROM work_item_requests WHERE json_extract(result_json,'$.operation')='approved_application'"),
    db.prepare('SELECT knowledge_id,version FROM knowledge')
  ]);
  const actions = rows[1].results ?? [], applications = (rows[2].results ?? []).map(r => JSON.parse(r.result_json));
  const summary = { needs_review_total: 0, judgment_waiting_total: 0, needs_review_judged_total: 0,
    approved_event_total: 0, application_counts: { unapplied: 0, applied: 0, conflict: 0, changed_after_application: 0 },
    application_reason_counts: {}, stored_deferred_total: 0, review_diagnostics: reviewDiagnostics() };
  const currentJudgmentIds = [];
  for (const event of rows[0].results ?? []) {
    const state = ownerJudgmentState(event, actions, applications, rows[3].results ?? []);
    if (state) {
      summary.approved_event_total++; summary.application_counts[state.application_status]++;
      summary.application_reason_counts[state.application_reason] = (summary.application_reason_counts[state.application_reason] ?? 0) + 1;
    }
    if (event.status === 'needs_review') {
      summary.needs_review_total++;
      if (state) summary.needs_review_judged_total++;
      else if (isStoredDeferredEvent(event)) summary.stored_deferred_total++;
      else {
        summary.judgment_waiting_total++;
        countWaitingDiagnostic(summary.review_diagnostics, event);
        if (currentDailyJudgments?.get(event.event_id) === event.content_hash) currentJudgmentIds.push(event.event_id);
      }
    }
  }
  if (currentDailyJudgments) {
    summary.current_judgment_event_ids = currentJudgmentIds.sort();
    summary.other_judgment_waiting_total = summary.judgment_waiting_total - currentJudgmentIds.length;
  }
  return summary;
}
