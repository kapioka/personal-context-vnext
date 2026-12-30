import { CONNECTION_LIMITS, CONNECTION_NODE_WIDTH, connectionLayout, connectionMapLayout, connectionNeighborhood, isSymmetricConnection } from './connection-graph.js';

const SVG = 'http://www.w3.org/2000/svg';
const nodeTypes = { knowledge: '知識', event: 'イベント', task: 'タスク', insight: '気づき' };
const bases = { source: '出典', explicit: '明示', inferred: '推論', tool_verified: 'ツール確認' };
const relationStatuses = { recorded: '記録済み', confirmed: '確定', candidate: '候補' };
const nodeTitle = node => node.title || node.id;

function svgElement(name, attrs) {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  return element;
}

function drawConnections(layout, positions, map, picked) {
  const svg = svgElement('svg', { viewBox: `0 0 ${layout.width} ${layout.height}`, 'aria-hidden': 'true' });
  const defs = svgElement('defs', {});
  const arrow = svgElement('marker', { id: 'connection-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto' });
  arrow.append(svgElement('polygon', { points: '0,0 10,5 0,10', fill: 'context-stroke' }));
  defs.append(arrow);
  svg.append(defs);

  const pairs = new Map(), labels = [];
  for (const edge of layout.edges) {
    const key = JSON.stringify([edge.source, edge.target].sort());
    if (!pairs.has(key)) pairs.set(key, []);
    pairs.get(key).push(edge);
  }
  for (const links of pairs.values()) {
    links.forEach((edge, index) => {
      const a = positions.get(edge.source), b = positions.get(edge.target);
      const offset = (index - (links.length - 1) / 2) * Math.min(13, 56 / links.length);
      const side = b.x < a.x ? -1 : 1;
      const sameColumn = a.x === b.x;
      const halfNode = CONNECTION_NODE_WIDTH / 2;
      if (map) {
        const loop = a === b;
        const distance = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const ux = (b.x - a.x) / distance, uy = (b.y - a.y) / distance;
        const sx = loop ? a.x - a.radius * .6 : a.x + ux * (a.radius + 2);
        const sy = loop ? a.y - a.radius * .8 : a.y + uy * (a.radius + 2);
        const tx = loop ? a.x + a.radius * .6 : b.x - ux * (b.radius + 4);
        const ty = loop ? a.y - a.radius * .8 : b.y - uy * (b.radius + 4);
        const mx = (sx + tx) / 2 - uy * offset, my = (sy + ty) / 2 + ux * offset;
        const d = loop
          ? `M${sx} ${sy} C${a.x - 42 - index * 8} ${a.y - 50} ${a.x + 42 + index * 8} ${a.y - 50} ${tx} ${ty}`
          : `M${sx} ${sy} Q${mx} ${my} ${tx} ${ty}`;
        const incident = edge.source === picked || edge.target === picked;
        const path = svgElement('path', { d, 'data-basis': edge.basis, 'data-status': edge.status, 'data-incidence': incident ? 'direct' : picked ? 'other' : 'neutral' });
        if (!isSymmetricConnection(edge)) path.setAttribute('marker-end', 'url(#connection-arrow)');
        svg.append(path);
        return;
      }
      const sx = a.x + side * halfNode;
      const tx = b.x + (sameColumn ? halfNode : -side * halfNode);
      const loop = edge.source === edge.target;
      const sy = a.y + (loop ? -13 : 0), ty = b.y + (loop ? 13 : 0);
      const bend = sameColumn ? sx + 44 + index * Math.min(10, 52 / links.length) : (sx + tx) / 2;
      const d = `M${sx} ${sy} C${bend} ${sy + offset} ${bend} ${ty + offset} ${tx} ${ty}`;
      const path = svgElement('path', { d, 'data-basis': edge.basis, 'data-status': edge.status, 'data-cross': edge.cross });
      if (!isSymmetricConnection(edge)) path.setAttribute('marker-end', 'url(#connection-arrow)');
      svg.append(path);
      const label = svgElement('text', {
        x: (sx + tx + 6 * bend) / 8, y: (sy + ty) / 2 + offset * 0.75 - 4,
        'text-anchor': 'middle'
      });
      label.textContent = edge.basis === 'source' ? `出典 · ${edge.label}` : edge.label;
      labels.push(label);
    });
  }
  svg.append(...labels);
  return svg;
}

export function createConnectionGraphView({ el, statusLabels, explorer, openDetail, reportError }) {
  const get = id => document.getElementById(id);
  const viewport = get('connections-graph'), summary = get('connections-summary');
  const controls = get('connections-controls'), links = get('connections-links');
  const selection = get('connection-selection'), actionStatus = get('connection-action-status');
  const sources = get('connections-sources');
  let current, focus = null, selected = null, scale = 1, stage, canvas, layout, drag, mode = 'map';
  const layoutToggle = get('connection-mode');

  function applyScale() {
    stage.style.width = `${layout.width * scale}px`;
    stage.style.height = `${layout.height * scale}px`;
    canvas.style.transform = `scale(${scale})`;
  }

  function zoom(factor) {
    if (!stage) return;
    const x = viewport.clientWidth / 2, y = viewport.clientHeight / 2;
    const left = (viewport.scrollLeft + x) / scale, top = (viewport.scrollTop + y) / scale;
    scale = Math.min(2, Math.max(0.08, scale * factor));
    applyScale();
    viewport.scrollLeft = left * scale - x;
    viewport.scrollTop = top * scale - y;
  }

  function reset(fit) {
    if (!stage) return;
    if (mode === 'map') {
      const { clientWidth:w, clientHeight:h } = viewport;
      if (!w || !h) return;
      scale = Math.min(1, Math.max(.08, Math.min(w / layout.width, h / layout.height)));
      if (!fit) scale = Math.max(.64, scale);
      applyScale();
      viewport.scrollLeft = (layout.width * scale - w) / 2;
      viewport.scrollTop = (layout.height * scale - h) / 2;
      return;
    }
    scale = fit ? Math.min(1, viewport.clientWidth / layout.width, viewport.clientHeight / layout.height) : 1;
    applyScale();
    viewport.scrollLeft = 0;
    viewport.scrollTop = 0;
  }

  layoutToggle.addEventListener('click', () => {
    mode = mode === 'map' ? 'columns' : 'map';
    layoutToggle.setAttribute('aria-pressed', String(mode === 'columns'));
    render(current, true);
  });
  get('connection-back').addEventListener('click', explorer.back);
  get('connection-refresh').addEventListener('click', () => {
    if (current.active) explorer.center(current.active.id, { refresh: true });
  });
  get('connection-zoom-in').addEventListener('click', () => zoom(1.25));
  get('connection-zoom-out').addEventListener('click', () => zoom(0.8));
  get('connection-fit').addEventListener('click', () => reset(true));
  get('connection-reset').addEventListener('click', () => reset(false));
  sources.addEventListener('change', () => render(current));
  viewport.addEventListener('wheel', event => {
    if (!stage || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15);
  }, { passive: false });
  viewport.addEventListener('pointerdown', event => {
    if (!stage || event.pointerType !== 'mouse' || event.button !== 0 || event.target.closest('button')) return;
    drag = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
    viewport.setPointerCapture(event.pointerId);
  });
  viewport.addEventListener('pointermove', event => {
    if (!drag) return;
    viewport.scrollLeft = drag.left + drag.x - event.clientX;
    viewport.scrollTop = drag.top + drag.y - event.clientY;
  });
  viewport.addEventListener('lostpointercapture', () => { drag = null; });

  function button(text, key, onClick, disabled = false) {
    const control = el('button', { type: 'button', className: 'secondary', text });
    control.dataset.graphFocus = key;
    control.disabled = disabled;
    control.addEventListener('click', onClick);
    return control;
  }

  function select(key) {
    selected = key;
    render(current);
    selection.querySelector('button')?.focus();
  }

  function render(snapshot, resetView = false) {
    current = snapshot;
    const { active, pendingId, message, canBack } = snapshot;
    const focusKey = document.activeElement?.dataset.graphFocus;
    const sameCenter = active?.graph.focus === focus;
    const left = sameCenter ? viewport.scrollLeft : 0, top = sameCenter ? viewport.scrollTop : 0;
    if (!sameCenter) {
      focus = active?.graph.focus;
      selected = focus;
      scale = 1;
    }
    viewport.replaceChildren();
    selection.replaceChildren();
    links.replaceChildren();
    controls.hidden = !active;
    selection.hidden = !active;
    get('connections-relations').hidden = !active;
    get('connection-back').disabled = !canBack;
    get('connection-refresh').disabled = Boolean(pendingId);
    viewport.dataset.ready = String(Boolean(active));
    const status = pendingId ? '中心のつながりを取得中…' : message;
    if (!active) {
      stage = null;
      summary.textContent = status;
      actionStatus.textContent = '';
      viewport.append(el('p', { className: 'connection-map-note', text: '上の分野・案件から知識を選ぶと、ここにつながりが表示されます。' }));
      return;
    }

    const { graph, busy, errors, expanded, direct } = active;
    const map = mode === 'map';
    layout = map ? connectionMapLayout(graph, sources.checked) : connectionLayout(graph, sources.checked);
    viewport.dataset.graphMode = mode;
    const picked = selected !== graph.focus ? selected : null;
    const neighbors = connectionNeighborhood(layout.edges, picked);
    const positions = new Map(layout.nodes.map(node => [node.key, node]));
    if (!positions.has(selected)) selected = graph.focus;
    const center = positions.get(graph.focus);
    const node = positions.get(selected);
    const hiddenSources = graph.edges.length - layout.edges.length;
    summary.textContent = [
      `中心 ${nodeTitle(center)} · 表示中 ${layout.nodes.length}ノード / ${layout.edges.length}リンク`,
      hiddenSources ? `出典${hiddenSources}件を非表示` : '',
      graph.truncated ? '取得対象の一部のみ（各知識につき出典・関係それぞれ最大12件）' : '',
      graph.limited ? `表示上限（${CONNECTION_LIMITS.nodes}ノード / ${CONNECTION_LIMITS.edges}リンク）。中心を変えて探索できます。` : '',
      status
    ].filter(Boolean).join(' · ');

    stage = el('div', { className: 'connection-stage' });
    canvas = el('div', { className: 'connection-canvas' });
    canvas.style.width = `${layout.width}px`;
    canvas.style.height = `${layout.height}px`;
    canvas.append(drawConnections(layout, positions, map, picked));
    for (const item of layout.nodes) {
      const control = button('', 'node:' + item.key, () => select(item.key), !item.available);
      control.className = map ? 'connection-node connection-dot-node' : 'connection-node';
      if (map) {
        control.dataset.nodeType = item.type;
        control.dataset.neighborhood = !picked ? 'all' : neighbors.has(item.key) ? 'near' : 'far';
        control.dataset.label = String(layout.nodes.length <= 13 || item.key === selected || item.key === graph.focus);
        control.style.setProperty('--dot-size', `${item.radius * 2}px`);
      }
      control.style.left = `${item.x}px`;
      control.style.top = `${item.y}px`;
      control.dataset.focus = String(item.key === graph.focus);
      control.setAttribute('aria-pressed', String(item.key === selected));
      control.title = nodeTitle(item);
      const state = busy.has(item.key) ? '取得中' : errors.has(item.key) ? '取得失敗' : statusLabels[item.status] ?? item.status;
      const description = [nodeTypes[item.type] ?? item.type, item.key === focus ? '中心' : '', item.available ? state : '参照先なし'].filter(Boolean).join(' · ');
      if (map) {
        control.setAttribute('aria-label', `${nodeTitle(item)}（${description}）`);
        control.append(el('span', { className: 'connection-dot' }), el('span', { className: 'connection-dot-label', text: nodeTitle(item) }));
      } else {
        control.append(el('span', { className: 'eyebrow', text: description }), el('span', { className: 'item-title', text: nodeTitle(item) }));
      }
      canvas.append(control);
    }
    stage.append(canvas);
    viewport.append(stage);
    applyScale();
    if (resetView || !sameCenter) reset(false);
    else {
      viewport.scrollLeft = left;
      viewport.scrollTop = top;
    }

    const actions = el('div', { className: 'connection-actions' });
    actions.append(button('詳細', 'detail', () => openDetail(node).catch(reportError)));
    if (node.type === 'knowledge' && node.key !== graph.focus) {
      if (direct.has(node.key)) {
        actions.append(button(errors.has(node.key) ? '周囲を再取得' : '周囲を展開', 'expand', () => explorer.expand(node.key),
          Boolean(pendingId) || graph.limited || expanded.has(node.key) || busy.has(node.key)));
      }
      actions.append(button('中心にする', 'center', () => explorer.center(node.id), Boolean(pendingId)));
    }
    selection.append(el('strong', { text: nodeTitle(node) }), actions);
    actionStatus.textContent = busy.has(node.key) ? 'この知識の周囲を取得中…'
      : errors.get(node.key) ?? (expanded.has(node.key) ? '周囲を展開済み' : '');

    if (!layout.edges.length) {
      links.append(el('li', { text: graph.edges.length ? '出典を表示すると、保存されたリンクを確認できます。' : 'この知識には出典・関係がまだ登録されていません。' }));
    }
    for (const edge of layout.edges) {
      const a = positions.get(edge.source), b = positions.get(edge.target);
      const row = el('li', { className: 'connection-link' });
      const ends = el('div', { className: 'connection-ends' });
      for (const [index, item] of [a, b].entries()) {
        if (index) ends.append(el('span', { text: isSymmetricConnection(edge) ? '↔' : '→' }));
        ends.append(item.available
          ? button(nodeTitle(item), `edge:${edge.source}:${edge.target}:${edge.id}:${index}`, () => select(item.key))
          : el('span', { text: `${nodeTitle(item)}（参照先なし）` }));
      }
      const meta = [edge.label, bases[edge.basis] ?? edge.basis, relationStatuses[edge.status] ?? edge.status,
        edge.confidence ? `確度 ${statusLabels[edge.confidence] ?? edge.confidence}` : ''].filter(Boolean);
      row.append(ends, el('small', { text: meta.join(' · ') }));
      links.append(row);
    }
    if (focusKey) {
      const next = [...document.querySelectorAll('[data-graph-focus]')].find(element => element.dataset.graphFocus === focusKey && !element.disabled);
      const fallback = [...canvas.querySelectorAll('button')].find(element => element.dataset.graphFocus === 'node:' + selected);
      (next ?? fallback)?.focus({ preventScroll: true });
    }
  }

  return { render };
}
