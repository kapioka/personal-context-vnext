export const knowledge = (id, title = id, extra = {}) => ({
  key: `knowledge/${id}`, id, type: 'knowledge', title, available: true, status: 'active', ...extra
});

export const relation = (id, a, b, extra = {}) => ({
  id, source: a.key, target: b.key, label: 'supports', basis: 'explicit', status: 'confirmed', confidence: 'high', ...extra
});

export const sourceLink = (event, target) => relation(`source/${event.id}/supports`, event, target, {
  basis: 'source', status: 'recorded', confidence: undefined
});

export const packet = (focus, nodes, edges, extra = {}) => ({
  focus: focus.key, nodes: [focus, ...nodes], edges, total_links: edges.length, truncated: false, ...extra
});

export function graphFixture() {
  const a = knowledge('example:a', '架空の検証用データ');
  const b = knowledge('example:b', '手順の確認');
  const c = knowledge('example:c', '検証用の長い日本語タイトル'.repeat(13), { status: 'superseded' });
  const d = knowledge('example:d', '二段目の知識');
  const empty = knowledge('example:empty', '関連のない知識');
  const missing = knowledge('example:missing', 'example:missing', { available: false });
  const e = { ...knowledge(a.id, '合成出典イベント'), key: `event/${a.id}`, type: 'event', status: 'processed' };
  const t = { ...knowledge('example:task', '合成タスク'), key: 'task/example:task', type: 'task', status: 'open' };
  const i = { ...knowledge('example:insight', '合成の気づき'), key: 'insight/example:insight', type: 'insight', status: 'candidate' };
  const ab = relation('ab', a, b);
  const abRelated = relation('ab-symmetric', a, b, { label: 'related_to' });
  const ca = relation('ca', c, a, { label: 'contradicts', status: 'candidate', basis: 'inferred', confidence: 'low' });
  const bc = relation('bc', b, c, { label: 'depends_on', basis: 'tool_verified' });
  const bd = relation('bd', b, d, { label: 'derived_from', status: 'candidate', basis: 'inferred', confidence: 'medium' });
  const cd = relation('cd', c, d);
  const packets = {
    [a.id]: packet(a, [b, c, e, missing, t, i], [
      ab, abRelated, ca, relation('at', a, t), relation('ia', i, a), relation('am', a, missing),
      relation('aa', a, a, { label: 'related' }), sourceLink(e, a)
    ]),
    [b.id]: packet(b, [a, c, d, e], [ab, abRelated, bc, bd, sourceLink(e, b)]),
    [c.id]: packet(c, [a, b, d], [ca, bc, cd]),
    [d.id]: packet(d, [b, c], [bd, cd]),
    [empty.id]: packet(empty, [], [])
  };
  return { a, b, c, d, empty, missing, e, packets };
}

export function denseGraphFixture() {
  const root = knowledge('dense:root', '上限テスト');
  const branches = Array.from({ length: 12 }, (_, n) => knowledge(`dense:branch:${n}`));
  const links = branches.map((branch, n) => relation(`root:${n}`, root, branch));
  const packets = { [root.id]: packet(root, branches, links, { total_links: 13, truncated: true }) };
  branches.forEach((branch, n) => {
    const children = Array.from({ length: 6 }, (_, i) => knowledge(`dense:child:${n}:${i}`));
    const edges = children.flatMap((child, i) => [
      relation(`child:${n}:${i}:supports`, branch, child),
      relation(`child:${n}:${i}:related`, branch, child, { label: 'related_to' })
    ]);
    const ordered = n === 3 ? [...edges.filter(edge => edge.label === 'supports'), ...edges.filter(edge => edge.label === 'related_to')] : edges;
    packets[branch.id] = packet(branch, [root, ...children], [links[n], ...ordered.slice(0, 11)], { total_links: 13, truncated: true });
  });
  return { root, branches, packets };
}
