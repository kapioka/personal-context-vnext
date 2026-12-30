export const CONNECTION_LIMITS = { nodes: 35, edges: 50 };
const HISTORY_LIMIT = 10;

export function connectionEdgeKey(edge) {
  // Source IDs in a single neighbourhood omit the receiving Knowledge ID.
  return edge.basis === 'source'
    ? JSON.stringify(['source', edge.source, edge.target, edge.label])
    : JSON.stringify(['relation', edge.id]);
}

export function isSymmetricConnection(edge) {
  return edge.basis !== 'source' && ['related', 'related_to'].includes(edge.label);
}

export function mergeConnectionGraph(graph, packet) {
  const focus = graph?.focus ?? packet.focus;
  const nodes = new Map((graph?.nodes ?? []).map(node => [node.key, node]));
  const edges = new Map((graph?.edges ?? []).map(edge => [connectionEdgeKey(edge), edge]));
  const incoming = new Map(packet.nodes.map(node => [node.key, node]));
  let limited = graph?.limited ?? false;
  if (!nodes.size && incoming.has(focus)) nodes.set(focus, incoming.get(focus));
  for (const [key, node] of incoming) {
    if (nodes.has(key)) nodes.set(key, { ...nodes.get(key), ...node });
  }
  const ordered = [...packet.edges].sort((a, b) => Number(a.basis === 'source') - Number(b.basis === 'source'));
  for (const edge of ordered) {
    const key = connectionEdgeKey(edge);
    const needed = [...new Set([edge.source, edge.target])].filter(id => !nodes.has(id));
    if (needed.some(id => !incoming.has(id))) continue;
    if ((!edges.has(key) && edges.size >= CONNECTION_LIMITS.edges) || nodes.size + needed.length > CONNECTION_LIMITS.nodes) {
      limited = true;
      continue;
    }
    for (const id of needed) nodes.set(id, incoming.get(id));
    edges.set(key, edge);
  }
  return {
    focus, nodes: [...nodes.values()], edges: [...edges.values()],
    truncated: Boolean(graph?.truncated || packet.truncated),
    limited: limited || nodes.size === CONNECTION_LIMITS.nodes || edges.size === CONNECTION_LIMITS.edges
  };
}

function directKnowledge(graph) {
  const adjacent = new Set();
  for (const edge of graph.edges) {
    if (edge.source === graph.focus) adjacent.add(edge.target);
    if (edge.target === graph.focus) adjacent.add(edge.source);
  }
  return new Map(graph.nodes.filter(node => node.key !== graph.focus && adjacent.has(node.key)
    && node.type === 'knowledge' && node.available).map(node => [node.key, node.id]));
}

function failureMessage(error) {
  if (error?.code === 'd1_free_limit_exceeded') return 'D1の無料枠の上限に達しました。枠が回復してから再取得してください。';
  if ([401, 403].includes(error?.status)) return 'アクセス権を確認してから再取得してください。';
  if ([429, 503].includes(error?.status)) return '現在は取得できません。時間をおいて再取得してください。';
  if (error?.name === 'TimeoutError') return '取得がタイムアウトしました。再取得できます。';
  return 'つながりを取得できませんでした。再取得できます。';
}

export function createConnectionExplorer(fetchGraph, onChange) {
  let active = null, pendingId = null, message = '';
  let generation = new AbortController();
  const history = [], cache = new Map();

  const snapshot = () => ({ active, pendingId, message, canBack: history.length > 0 });

  function cancel() {
    generation.abort();
    generation = new AbortController();
    pendingId = null;
    message = '';
    active?.busy.clear();
  }

  async function read(id, signal, refresh) {
    if (!refresh && cache.has(id)) return cache.get(id);
    const graph = await fetchGraph(id, signal);
    if (signal.aborted) return null;
    if (refresh) cache.clear();
    cache.delete(id);
    cache.set(id, graph);
    if (cache.size > CONNECTION_LIMITS.nodes) cache.delete(cache.keys().next().value);
    return graph;
  }

  async function center(id, { refresh = false } = {}) {
    if (!refresh && (id === pendingId || (id === active?.id && !pendingId))) return;
    cancel();
    if (!refresh && id === active?.id) {
      onChange();
      return;
    }
    const { signal } = generation;
    pendingId = id;
    onChange();
    try {
      const packet = await read(id, signal, refresh);
      if (signal.aborted) return;
      const graph = mergeConnectionGraph(null, packet);
      if (active && active.id !== id) {
        history.push(active);
        if (history.length > HISTORY_LIMIT) history.shift();
      }
      active = { id, graph, direct: directKnowledge(graph), expanded: new Set(), busy: new Set(), errors: new Map() };
    } catch (error) {
      if (!signal.aborted) message = failureMessage(error);
    } finally {
      if (!signal.aborted) {
        pendingId = null;
        onChange();
      }
    }
  }

  async function expand(key) {
    const view = active;
    const id = view?.direct.get(key);
    if (!id || pendingId || view.graph.limited || view.expanded.has(key) || view.busy.has(key)) return;
    const { signal } = generation;
    view.errors.delete(key);
    view.busy.add(key);
    onChange();
    try {
      const packet = await read(id, signal);
      if (signal.aborted) return;
      view.graph = mergeConnectionGraph(view.graph, packet);
      view.expanded.add(key);
    } catch (error) {
      if (!signal.aborted) view.errors.set(key, failureMessage(error));
    } finally {
      if (!signal.aborted) {
        view.busy.delete(key);
        onChange();
      }
    }
  }

  function back() {
    if (!history.length) return;
    cancel();
    active = history.pop();
    onChange();
  }

  return { snapshot, center, expand, back, cancel };
}

export const CONNECTION_NODE_WIDTH = 174;
const COLUMN_START = 112, COLUMN_STEP = 310;

export function connectionLayout(graph, showSources) {
  const edges = graph.edges.filter(edge => showSources || edge.basis !== 'source');
  const adjacency = new Map(graph.nodes.map(node => [node.key, []]));
  for (const edge of edges) {
    adjacency.get(edge.source).push([edge.target, edge]);
    adjacency.get(edge.target).push([edge.source, edge]);
  }
  const queue = [graph.focus], depths = new Map([[graph.focus, 0]]);
  const tree = new Set(), rows = [];
  for (const key of queue) {
    for (const [next, edge] of adjacency.get(key) ?? []) {
      if (depths.has(next)) continue;
      depths.set(next, depths.get(key) + 1);
      queue.push(next);
      tree.add(connectionEdgeKey(edge));
    }
  }
  const nodes = graph.nodes.filter(node => depths.has(node.key)).map(node => {
    const depth = depths.get(node.key);
    const row = rows[depth] ?? 0;
    rows[depth] = row + 1;
    return { ...node, x: COLUMN_START + COLUMN_STEP * depth, y: 52 + 86 * row };
  });
  return {
    nodes, edges: edges.map(edge => ({ ...edge, cross: !tree.has(connectionEdgeKey(edge)) })),
    width: 305 + COLUMN_STEP * Math.max(0, rows.length - 1),
    height: 32 + 86 * Math.max(1, ...rows)
  };
}

// Bounded, deterministic overview: one or more concentric rings per stored-link
// distance. Nothing runs after the layout is computed or invents a relation.
export function connectionMapLayout(graph, showSources) {
  const base = connectionLayout(graph, showSources);
  const byDepth = new Map();
  const degree = new Map();
  for (const edge of base.edges) {
    // Multiple relations share one visual node; size still reflects all saved links.
    for (const key of new Set([edge.source, edge.target])) {
      degree.set(key, (degree.get(key) ?? 0) + 1);
    }
  }
  const nodes = base.nodes.map(node => {
    const depth = Math.round((node.x - COLUMN_START) / COLUMN_STEP);
    const item = { ...node, depth, radius: node.key === graph.focus ? 16 : Math.min(13, 7 + Math.sqrt(degree.get(node.key) ?? 0)) };
    if (!byDepth.has(depth)) byDepth.set(depth, []);
    byDepth.get(depth).push(item);
    return item;
  });
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const parents = new Map();
  for (const edge of base.edges) {
    const a = byKey.get(edge.source), b = byKey.get(edge.target);
    if (!a || !b || a.depth === b.depth) continue;
    const [parent, child] = a.depth < b.depth ? [a,b] : [b,a];
    if (!parents.has(child.key) || parent.key < parents.get(child.key).key) parents.set(child.key, parent);
  }
  let ring = 0;
  for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
    const items = byDepth.get(depth).sort((a,b) => a.key === b.key ? 0 : a.key < b.key ? -1 : 1);
    if (!depth) { for (const item of items) Object.assign(item, { x:0, y:0 }); continue; }
    for (let start = 0; start < items.length;) {
      ring++;
      const radius = 96 + 82 * (ring - 1);
      const capacity = Math.max(5, Math.floor(2 * Math.PI * radius / 96));
      const count = Math.min(items.length - start, capacity);
      const parent = parents.get(items[start].key);
      const startAngle = parent?.depth > 0
        ? Math.atan2(parent.y, parent.x)
        : 2 * Math.PI * (ring % 2 ? -0.25 : -0.18);
      for (let i = 0; i < count; i++) {
        const angle = startAngle + 2 * Math.PI * i / count;
        Object.assign(items[start + i], { x: radius * Math.cos(angle), y: radius * Math.sin(angle) });
      }
      start += count;
    }
  }
  const extent = Math.max(96, 96 + 82 * (ring - 1));
  const centerX = extent + 72, centerY = extent + 56;
  return {
    edges: base.edges,
    nodes: nodes.map(node => ({ ...node, x: Math.round(node.x + centerX), y: Math.round(node.y + centerY) })),
    width: 2 * centerX, height: 2 * centerY
  };
}

export function connectionNeighborhood(edges, key) {
  const nodes = new Set([key]);
  for (const edge of edges) {
    if (edge.source === key) nodes.add(edge.target);
    if (edge.target === key) nodes.add(edge.source);
  }
  return nodes;
}

// Navigation is positional only: these IDs/edges describe the open picker,
// not stored Knowledge relations. Draw once per render, without a physics loop.
export function classificationMapLayout(points) {
  const byId=new Map(), levels=new Map();
  for(const item of points){
    if(byId.has(item.key))continue;
    const parent=byId.get(item.parent);
    if(item.parent&&!parent)continue;
    const depth=parent?parent.depth+1:0;
    const node={...item,depth,x:0,y:0};
    byId.set(node.key,node);
    if(!levels.has(depth))levels.set(depth,[]);
    levels.get(depth).push(node);
  }
  let ring=0, rx=0,ry=0;
  for(const [depth,items] of levels){
    if(!depth)continue;
    for(let start=0;start<items.length;){
      ring++;
      rx=148+93*(ring-1);
      ry=100+65*(ring-1);
      const capacity=ring===1?12:Math.floor(2*Math.PI*ry/69);
      const count=Math.min(items.length-start,capacity);
      const ancestor=byId.get(items[start].parent);
      const anchor=depth>1&&ancestor?Math.atan2(ancestor.y,ancestor.x):-Math.PI/2+0.22*(ring-1);
      for(let i=0;i<count;i++){
        const angle=anchor+2*Math.PI*i/count;
        items[start+i].x=rx*Math.cos(angle);
        items[start+i].y=ry*Math.sin(angle);
      }
      start+=count;
    }
  }
  const cx=Math.max(160,rx+70),cy=Math.max(96,ry+50);
  return {width:cx*2,height:cy*2,positions:[...byId.values()].map(node=>({
    ...node,x:Math.round(cx+node.x),y:Math.round(cy+node.y)
  }))};
}
