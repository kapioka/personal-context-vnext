// Isolated evaluation only. Do not call from Work, MCP, HTTP, cron or delivery.
// The assessment context must be constructed independently by a trusted read
// adapter. No such production adapter is available yet. Never parse it from
// model-supplied JSON. This module is exercised only with synthetic fixtures.
import { evaluateProposal } from '../../src/domain/rediscovery-policy.js';
import { selectDiscoveries } from './select.mjs';

export function evaluateDiscoveryShadow({ ordinary = [], excluded = [], proposal = null } = {}, trusted = null) {
  const baseline = selectDiscoveries({ candidates: ordinary, excluded });
  // Ordinary Discovery remains first, including when it already fills the budget.
  if (!proposal || baseline.length >= 2 || trusted?.suggestedTotal !== baseline.length) return { ordinary: baseline, rediscovery: null, decision: 'hold' };
  const assessment = evaluateProposal(proposal.assessment, trusted);
  if (assessment.decision !== 'suggest') return { ordinary: baseline, rediscovery: null, decision: assessment.decision };

  // References and facts must come from the independent evidence reader,
  // never from proposal.presentation.sources. No writes, delivery or task creation.
  const sources = assessment.evidence.map(({id}) => trusted.facts[id].source);
  const allExcluded = [...excluded, ...baseline.map(x => x.key)];
  if (allExcluded.length > 200) return { ordinary: baseline, rediscovery: null, decision: 'hold' };
  const [item] = selectDiscoveries({
    candidates: [{ ...proposal.presentation, sources }],
    excluded: allExcluded
  });
  if (!item || item.sources.length !== assessment.evidence.length) return { ordinary: baseline, rediscovery: null, decision: 'hold' };
  return { ordinary: baseline, rediscovery: item, decision: 'suggest' };
}
