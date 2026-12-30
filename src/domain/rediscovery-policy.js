// Local/shadow-only policy proposal. NOT a registered MCP/HTTP endpoint.
// The caller must construct trusted facts, policy, history and scope from authorized
// current records. Never accept "trusted" from JSON supplied by a model/client.
// No mutation, network, state retention or operational authorization.
const isId = v => typeof v === 'string' && v.length > 0 && v.length <= 240 && !/[\s\x00-\x1f]/.test(v);
const isVersion = v => Number.isSafeInteger(v) && v >= 1;
const result = (decision, reason, evidence = []) => ({ decision, reason, evidence });
const rank = {normal:0,sensitive:1,restricted:2};
const exists = (o,k) => Object.prototype.hasOwnProperty.call(o??{},k);
export function evaluateProposal(candidate, trusted) {
  // Do not expose existence, identities or reasons specific to inaccessible records.
  if (trusted?.authorized !== true || !exists(rank,trusted?.sensitivity))
    return result('deny','not_allowed');
  if (!candidate || !trusted.scope || !isId(candidate.scopeId) ||
      !isId(candidate.purposeId) || !isId(trusted.scope.id) ||
      candidate.scopeId !== trusted.scope.id || candidate.purposeId !== trusted.scope.purposeId)
    return result('hold','scope_unresolved');
  const p = trusted.policy;
  // Denial is effective only after current scope has been resolved. Unknown policy holds.
  if (p?.current === true && p.scopeId === trusted.scope.id &&
      (p.state === 'blocked' || p.state === 'closed' || p.state === 'request_only'))
    return result('deny','not_allowed');
  if (trusted.enabled !== true || trusted.channel !== 'daily' ||
      !Number.isInteger(trusted.readsUsed) || trusted.readsUsed < 0 || trusted.readsUsed > 2 ||
      !Number.isInteger(trusted.suggestedTotal) || trusted.suggestedTotal < 0 || trusted.suggestedTotal >= 2 ||
      !Number.isInteger(trusted.rediscoveredTotal) || trusted.rediscoveredTotal !== 0)
    return result('hold','disabled_or_budget');
  if (!p || p.current !== true || p.scopeId !== candidate.scopeId ||
      !isVersion(p.version) || !['open','conditional'].includes(p.state) ||
      candidate.expectedPolicyVersion !== p.version)
    return result('hold','policy_unresolved');
  const h = trusted.history;
  if (!h || h.complete !== true || h.current !== true || h.scopeId !== candidate.scopeId ||
      !Array.isArray(h.entries) || h.entries.length > 100)
    return result('hold','history_unresolved');
  if (!Array.isArray(candidate.evidence) || !candidate.evidence.length || candidate.evidence.length > 3)
    return result('hold','evidence_unresolved');
  const facts = [];
  const ids = new Set();
  for (const ref of candidate.evidence) {
    if (!ref || !isId(ref.id) || !isVersion(ref.version) || ids.has(ref.id))
      return result('hold','evidence_unresolved');
    ids.add(ref.id);
    const f = exists(trusted.facts,ref.id) ? trusted.facts[ref.id] : null;
    if (!f || f.visible !== true || !exists(rank,f.sensitivity) || rank[f.sensitivity] > rank[trusted.sensitivity])
      return result('deny','not_allowed');
    if (f.current !== true || f.version !== ref.version || !isId(f.substantiveKey) ||
        f.truncated !== false || f.deleted !== false || f.conflicting !== false || f.relevant !== true)
      return result('hold','evidence_unresolved');
    facts.push(f);
  }
  const knownKeys = new Set();
  for (const e of h.entries) {
    if (!e || !isId(e.purposeId) || !Array.isArray(e.substantiveKeys) ||
        !e.substantiveKeys.length || e.substantiveKeys.length > 3 || e.substantiveKeys.some(k=>!isId(k)) ||
        !['delivered','accepted','rejected','unknown','failed'].includes(e.delivery))
      return result('hold','history_unresolved');
    if (e.purposeId !== candidate.purposeId) continue;
    if (e.delivery === 'unknown' || e.delivery === 'failed')
      return result('hold','delivery_unresolved');
    for (const key of e.substantiveKeys) knownKeys.add(key);
  }
  if (facts.every(f=>knownKeys.has(f.substantiveKey)))
    return result('suppress','same_substantive_evidence');
  // Model semantic assessments may only restrict a proposal; they do not alter
  // policy, identity, history, facts, permissions, or operation authorization.
  if (candidate.substantiveChange !== true || candidate.benefit !== true)
    return result('hold','benefit_or_change_unverified');
  if (candidate.route === 'resume') {
    if (p.state !== 'conditional' || !Array.isArray(p.conditions) || !p.conditions.length ||
        p.conditions.length > 8 || new Set(p.conditions).size !== p.conditions.length ||
        p.conditions.some(id=>!isId(id)))
      return result('hold','conditions_unresolved');
    if (p.conditions.some(id=>!facts.some(f=>Array.isArray(f.satisfies) && f.satisfies.includes(id))))
      return result('hold','conditions_unresolved');
  } else if (candidate.route === 'reuse') {
    // Scope is a concrete target-purpose pair, not a similarity/alias label.
    if (p.state !== 'open' || candidate.independentPurpose !== true || candidate.fit !== true)
      return result('hold','reuse_fit_unverified');
  } else return result('hold','route_unresolved');
  return result('suggest','evidence_and_scope_checked',candidate.evidence.map(({id,version})=>({id,version})));
}
