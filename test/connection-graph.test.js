import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONNECTION_LIMITS, connectionEdgeKey, connectionLayout, connectionMapLayout, classificationMapLayout, connectionNeighborhood, createConnectionExplorer, isSymmetricConnection, mergeConnectionGraph
} from '../public/connection-graph.js';
import { denseGraphFixture, graphFixture, knowledge, packet, relation } from './fixtures/connection-graph.js';

test('overlapping packets preserve directions, types, provenance, loops and distinct relations', () => {
  const { a, b, c, d, e, missing, packets } = graphFixture();
  const merge = branches => branches.reduce((graph, node) => mergeConnectionGraph(graph, packets[node.id]), null);
  const graph = merge([a, b, c, b]);
  assert.equal(graph.focus, a.key);
  assert.equal(graph.nodes.length, new Set(graph.nodes.map(node => node.key)).size);
  const keys = graph.edges.map(connectionEdgeKey);
  assert.equal(keys.length, new Set(keys).size);
  assert.deepEqual(new Set(keys), new Set(merge([a, c, b]).edges.map(connectionEdgeKey)));
  assert.equal(graph.nodes.find(node => node.key === missing.key).available, false);
  assert.equal(graph.nodes.filter(node => node.id === a.id).length, 2);
  const sources = graph.edges.filter(edge => edge.basis === 'source');
  assert.deepEqual(sources.map(edge => [edge.source, edge.target]), [[e.key, a.key], [e.key, b.key]]);
  const candidate = graph.edges.find(edge => edge.id === 'ca');
  assert.deepEqual(candidate, { id: 'ca', source: c.key, target: a.key, label: 'contradicts', basis: 'inferred', status: 'candidate', confidence: 'low' });
  assert.equal(isSymmetricConnection(candidate), false);
  assert.equal(isSymmetricConnection(graph.edges.find(edge => edge.id === 'ab-symmetric')), true);
  const visible = connectionLayout(graph, false);
  assert.equal(visible.nodes.some(node => node.key === e.key), false);
  assert.equal(visible.edges.length, graph.edges.length - sources.length);
  assert.ok(visible.edges.find(edge => edge.id === 'bc').cross);
  assert.ok(visible.edges.find(edge => edge.id === 'aa').cross);
  assert.ok(visible.nodes.find(node => node.key === d.key).x > visible.nodes.find(node => node.key === b.key).x);
  assert.equal(connectionLayout(graph, true).edges.length, graph.edges.length);
});

test('exploration makes one explicit bounded read per neighbour, caches recenter and restores back', async () => {
  const { a, b, c, d, empty, packets } = graphFixture();
  const reads = [];
  const explorer = createConnectionExplorer(async id => { reads.push(id); return packets[id]; }, () => {});
  await explorer.center(a.id);
  await Promise.all([explorer.expand(b.key), explorer.expand(b.key)]);
  await explorer.expand(c.key);
  await explorer.expand(d.key);
  assert.deepEqual(reads, [a.id, b.id, c.id]);
  const expanded = explorer.snapshot().active.graph;
  await explorer.center(b.id);
  assert.equal(explorer.snapshot().active.id, b.id);
  assert.deepEqual(reads, [a.id, b.id, c.id]);
  explorer.back();
  assert.equal(explorer.snapshot().active.graph, expanded);
  await explorer.center(a.id, { refresh: true });
  assert.equal(explorer.snapshot().active.expanded.size, 0);
  await explorer.expand(b.key);
  assert.deepEqual(reads, [a.id, b.id, c.id, a.id, b.id]);
  await explorer.center(empty.id);
  assert.equal(explorer.snapshot().active.graph.nodes.length, 1);
  assert.equal(explorer.snapshot().active.graph.edges.length, 0);
});

test('a superseded expansion or navigation cannot publish a late neighbourhood', async () => {
  const { a, b, c, packets } = graphFixture();
  const waiting = new Map();
  const explorer = createConnectionExplorer((id, signal) => new Promise(resolve => waiting.set(id, { resolve, signal })), () => {});
  const initial = explorer.center(a.id);
  waiting.get(a.id).resolve(packets[a.id]);
  await initial;
  const expansion = explorer.expand(b.key);
  const next = explorer.center(c.id);
  assert.equal(waiting.get(b.id).signal.aborted, true);
  waiting.get(c.id).resolve(packets[c.id]);
  await next;
  waiting.get(b.id).resolve(packets[b.id]);
  await expansion;
  assert.equal(explorer.snapshot().active.id, c.id);
  explorer.back();
  assert.equal(explorer.snapshot().active.expanded.size, 0);
  assert.equal(explorer.snapshot().active.busy.size, 0);
  const left = explorer.center(b.id);
  explorer.cancel();
  waiting.get(b.id).resolve(packets[b.id]);
  await left;
  assert.equal(explorer.snapshot().active.id, a.id);
});

test('transient, Access, Free-limit and timeout errors preserve the graph and allow deliberate retry', async () => {
  const { a, b, packets } = graphFixture();
  const failures = [
    [Object.assign(new Error(), { status: 403 }), /アクセス権/],
    [Object.assign(new Error(), { status: 429 }), /時間をおいて/],
    [Object.assign(new Error(), { status: 503 }), /時間をおいて/],
    [Object.assign(new Error(), { status: 503, code: 'd1_free_limit_exceeded' }), /D1の無料枠/],
    [new DOMException('', 'TimeoutError'), /タイムアウト/]
  ];
  let attempts = 0;
  const explorer = createConnectionExplorer(async id => {
    if (id === b.id && attempts < failures.length) throw failures[attempts++][0];
    return packets[id];
  }, () => {});
  await explorer.center(a.id);
  const original = explorer.snapshot().active.graph;
  for (const [, message] of failures) {
    await explorer.expand(b.key);
    assert.equal(explorer.snapshot().active.graph, original);
    assert.match(explorer.snapshot().active.errors.get(b.key), message);
  }
  assert.equal(attempts, failures.length);
  await explorer.expand(b.key);
  assert.equal(explorer.snapshot().active.errors.size, 0);
  assert.equal(explorer.snapshot().active.expanded.has(b.key), true);
});

test('dense graphs keep endpoints within bounds, surface partial packets and stop issuing reads at the cap', async () => {
  const { root, branches, packets } = denseGraphFixture();
  const reads = [];
  const explorer = createConnectionExplorer(async id => { reads.push(id); return packets[id]; }, () => {});
  await explorer.center(root.id);
  for (const branch of branches) await explorer.expand(branch.key);
  const { graph } = explorer.snapshot().active;
  assert.equal(graph.nodes.length, CONNECTION_LIMITS.nodes);
  assert.equal(graph.edges.length, CONNECTION_LIMITS.edges);
  assert.equal(graph.truncated, true);
  assert.equal(graph.limited, true);
  assert.deepEqual(reads, [root.id, ...branches.slice(0, 4).map(node => node.id)]);
  const layout = connectionLayout(graph, true);
  assert.equal(layout.nodes.length, graph.nodes.length);
  for (const edge of layout.edges) {
    assert.ok(layout.nodes.some(node => node.key === edge.source));
    assert.ok(layout.nodes.some(node => node.key === edge.target));
  }

  const crowd = Array.from({ length: 40 }, (_, n) => knowledge(`example:${n}`));
  const star = mergeConnectionGraph(null, packet(root, crowd, crowd.map((node, n) => relation(`edge:${n}`, root, node))));
  assert.equal(star.nodes.length, CONNECTION_LIMITS.nodes);
  assert.equal(star.edges.length, CONNECTION_LIMITS.nodes - 1);
});

test('point map places centre at midpoint and only preserves recorded links', () => {
  const {a,b,c,d,e,packets}=graphFixture();
  const graph=mergeConnectionGraph(mergeConnectionGraph(null,packets[a.id]),packets[b.id]);
  const layout=connectionMapLayout(graph,false);
  assert.deepEqual(layout.edges.map(connectionEdgeKey), connectionLayout(graph,false).edges.map(connectionEdgeKey));
  const at=id=>layout.nodes.find(n=>n.key===id);
  assert.deepEqual([at(a.key).x,at(a.key).y],[layout.width/2,layout.height/2]);
  assert.equal(at(b.key).depth,1);
  assert.equal(at(d.key).depth,2);
  assert.equal(at(e.key),undefined);
  assert.ok(connectionMapLayout(graph,true).nodes.some(n=>n.key===e.key));
  const selected=connectionNeighborhood(layout.edges,c.key);
  assert.ok(selected.has(a.key)&&selected.has(b.key)&&!selected.has(d.key));
});

test('dense layout has distinct locations and does not depend on the order of input nodes',()=>{
  const root=knowledge('map:root'), crowd=Array.from({length:34},(_,i)=>knowledge('map:node'+i));
  const graph=mergeConnectionGraph(null,packet(root,crowd,crowd.map((node,i)=>relation('map:'+i,root,node))));
  const map=connectionMapLayout(graph,true);
  const positions=l=>Object.fromEntries(l.nodes.map(n=>[n.key,[n.x,n.y]]));
  assert.deepEqual(positions(map),positions(connectionMapLayout({...graph,nodes:[...graph.nodes].reverse()},true)));
  assert.equal(new Set(map.nodes.map(n=>n.x+','+n.y)).size,35);
  for(const a of map.nodes){
    assert.ok(a.x>=24&&a.x<=map.width-24&&a.y>=24&&a.y<=map.height-24);
    for(const b of map.nodes)if(a!==b)assert.ok(Math.hypot(a.x-b.x,a.y-b.y)>72);
  }
  assert.deepEqual(connectionMapLayout(mergeConnectionGraph(null,packet(root,[],[])),false).nodes.map(n=>n.key),[root.key]);
});

test('classification visuals radiate from the centre without adding relationships or changing order',()=>{
 const root={key:'all'},items=Array.from({length:12},(_,i)=>({key:'domain'+i,parent:'all'}));
 const children=[{key:'kind',parent:'domain0'},{key:'record',parent:'kind'}];
 const input=[root,...items,...children], snapshot=JSON.stringify(input);
 const m=classificationMapLayout(input);
 const [centre,...others]=m.positions;
 assert.deepEqual([centre.x,centre.y],[m.width/2,m.height/2]);
 assert.deepEqual(others.map(x=>[x.key,x.parent]),input.slice(1).map(x=>[x.key,x.parent]));
 assert.equal(new Set(others.map(x=>[x.x,x.y].join(','))).size,others.length);
 assert.ok(others.some(x=>x.x<centre.x)&&others.some(x=>x.x>centre.x));
 assert.ok(others.every(x=>x.x>=70&&x.y>=50&&x.x<=m.width-70&&x.y<=m.height-50));
 assert.deepEqual(classificationMapLayout(input),m);
 assert.equal(JSON.stringify(input),snapshot);
});
