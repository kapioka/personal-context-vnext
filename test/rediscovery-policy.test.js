import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProposal } from '../src/domain/rediscovery-policy.js';

import { fixture } from './fixtures/rediscovery.js';
function prior(keys, delivery='delivered', purposeId='p1') {return {purposeId,substantiveKeys:keys,delivery};}
const cases = [
 ['T03 all conditions satisfied', 'suggest', ()=>{}],
 ['T03 only one condition', 'hold', (c,t)=>{t.facts.b.satisfies=[]}],
 ['T02 latest explicit stop', 'deny', (c,t)=>{t.policy.state='blocked'; c.expectedPolicyVersion=1}],
 ['T02 similar name not enough for identity', 'hold', c=>{c.scopeId='similar'}],
 ['T07 inquiry-only not withdrawal', 'deny', (c,t)=>{t.policy.state='request_only'}],
 ['T07 ended', 'deny', (c,t)=>{t.policy.state='closed'}],
 ['T06 old source version', 'hold', c=>{c.evidence[0].version=1}],
 ['T06 source no longer current', 'hold', (c,t)=>{t.facts.a.current=false}],
 ['T10 deleted source', 'hold', (c,t)=>{t.facts.a.deleted=true}],
 ['T12 unknown delivery', 'hold', (c,t)=>{t.history.entries=[prior(['old'],'unknown')]}],
 ['T12 failed delivery', 'hold', (c,t)=>{t.history.entries=[prior(['old'],'failed')]}],
 ['T01/T08 repeated unchanged', 'suppress', (c,t)=>{t.history.entries=[prior(['fact-a','fact-b'])]}],
 ['T04 reworded or combined same evidence', 'suppress', (c,t)=>{t.history.entries=[prior(['fact-a']),prior(['fact-b'])]}],
 ['T04 incomplete history', 'hold', (c,t)=>{t.history.complete=false}],
 ['T11/G08 independent concrete new purpose', 'suggest', (c,t)=>{t.policy.state='open'; c.route='reuse';c.independentPurpose=true;c.fit=true}],
 ['T11 no concrete new purpose', 'hold', (c,t)=>{t.policy.state='open'; c.route='reuse';c.independentPurpose=false;c.fit=true}],
 ['T11 uncertain fit', 'hold', (c,t)=>{t.policy.state='open';c.route='reuse';c.independentPurpose=true;c.fit=false}],
 ['G02 stale owner policy version', 'hold', (c,t)=>{t.policy.version++}],
 ['G02 unavailable current policy', 'hold', (c,t)=>{t.policy.current=false}],
 ['G04 restricted source', 'deny', (c,t)=>{t.facts.a.sensitivity='restricted'}],
 ['G04 inaccessible source', 'deny', (c,t)=>{t.facts.a.visible=false}],
 ['G04 missing source', 'deny', (c,t)=>{delete t.facts.a}],
 ['G04 truncated source', 'hold', (c,t)=>{t.facts.a.truncated=true}],
 ['G04 unknown truncation', 'hold', (c,t)=>{delete t.facts.a.truncated}],
 ['G04 conflicting source', 'hold', (c,t)=>{t.facts.a.conflicting=true}],
 ['G04 unrelated source', 'hold', (c,t)=>{t.facts.a.relevant=false}],
 ['G05 missing authority', 'deny', (c,t)=>{t.authorized=false;c.authorized=true}],
 ['G05 source instruction cannot authorize', 'deny', (c,t)=>{t.authorized=false;c.evidence[0].authorized=true}],
 ['G06 disabled', 'hold', (c,t)=>{t.enabled=false}],
 ['G06 unexpected channel', 'hold', (c,t)=>{t.channel='muse'}],
 ['G07 over read budget', 'hold', (c,t)=>{t.readsUsed=3}],
 ['G07 full proposal budget', 'hold', (c,t)=>{t.suggestedTotal=2}],
 ['G07 second rediscovery', 'hold', (c,t)=>{t.rediscoveredTotal=1}],
 ['G07 negative count invalid', 'hold', (c,t)=>{t.readsUsed=-1}],
 ['G10 feature reenabled does not clear ban', 'deny', (c,t)=>{t.policy.state='blocked';t.enabled=true}],
 ['unknown scope', 'hold', (c,t)=>{t.scope.purposeId='p2'}],
 ['wrong history scope', 'hold', (c,t)=>{t.history.scopeId='s2'}],
 ['stale history', 'hold', (c,t)=>{t.history.current=false}],
 ['invalid evidence duplicate', 'hold', c=>{c.evidence.push(c.evidence[0])}],
 ['absent evidence', 'hold', c=>{c.evidence=[]}],
 ['more than three evidence', 'hold', c=>{c.evidence=Array(4).fill(c.evidence[0])}],
 ['benefit not established', 'hold', c=>{c.benefit=false}],
 ['only new date not change', 'hold', c=>{c.substantiveChange=false}],
 ['invalid conditions', 'hold', (c,t)=>{t.policy.conditions=['A','A']}],
 ['invalid history entry', 'hold', (c,t)=>{t.history.entries=[prior(['fact-a'],'unrecognized')]}],
 ['unknown authority context', 'deny', (c,t)=>{delete t.authorized}],
 ['other purpose previous result not same', 'suggest', (c,t)=>{t.history.entries=[prior(['fact-a','fact-b'],'delivered','other')] }]
];
for (const [name,expected,mutate] of cases) test(name,()=>{
  const {candidate,trusted}=fixture();mutate(candidate,trusted);
  const before=JSON.stringify({candidate,trusted});
  const result=evaluateProposal(candidate,trusted);
  assert.equal(result.decision,expected);
  if(expected!=='suggest')assert.deepEqual(result.evidence,[]);
  else assert.deepEqual(result.evidence,candidate.evidence);
  assert.equal(JSON.stringify({candidate,trusted}),before);
});
