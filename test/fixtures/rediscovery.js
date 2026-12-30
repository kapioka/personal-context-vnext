export function fixture() {
  const candidate = { scopeId:'s1', purposeId:'p1', expectedPolicyVersion:2, route:'resume',
    evidence:[{id:'a',version:2},{id:'b',version:1}], benefit:true, substantiveChange:true };
  const fact = (v,k,s) => ({visible:true,sensitivity:'normal',current:true,version:v,substantiveKey:k,
    truncated:false,deleted:false,conflicting:false,relevant:true,satisfies:s,
    source:{reference:'vnext:'+k, checked_at:'2026-12-27T00:00:00Z',fact:'fictional evidence'}});
  const trusted = { authorized:true,sensitivity:'normal',scope:{id:'s1',purposeId:'p1'},enabled:true,channel:'daily',
    readsUsed:2,suggestedTotal:1,rediscoveredTotal:0,
    policy:{scopeId:'s1',version:2,state:'conditional',current:true,conditions:['A','B']},
    history:{scopeId:'s1',current:true,complete:true,entries:[]},
    facts:{a:fact(2,'fact-a',['A']),b:fact(1,'fact-b',['B'])} };
  return {candidate,trusted};
}
