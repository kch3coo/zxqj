'use strict';

const $ = id => document.getElementById(id);
const data = JSON.parse($('board-data').textContent);
const viewport = $('viewport');
const board = $('board');
const svgLayer = $('edges');
const graphLabelInput = $('graph-label-input');
const cardSize = {width: 216, height: 122};
const margin = 32;
const portLabels = {left: '左侧', right: '右侧', top: '上侧', bottom: '下侧'};
const states = new Map();
const cards = new Map();
const screenshotButtons = new Map();
const pointers = new Map();
let view, state, width, height, zoom = 1;
let selection, linking = false, origin, inspected, inspectedEdge, editingCard;
let activeEdge, activeBend, activePoints, editingLabel, selectedLabel;
let gesture, pinch, guides = [], frame = 0, suppressClick = false;
let storageAvailable = !data.readOnly;
let screenshots = [];

function element(tag, value, className) {
  const item = document.createElement(tag);
  if (value != null) item.textContent = value;
  if (className) item.className = className;
  return item;
}

function svg(tag, attributes) {
  const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) item.setAttribute(key, value);
  return item;
}

function status(message = '') {
  $('status').textContent = message;
}

function storageKey(item) {
  return 'html-model-board:v1:' + data.id + ':' + item.id;
}

function hasFieldRelation(edge) {
  return Boolean(edge.fromFields?.length || edge.toFields?.length);
}

function validEnds(edge, positions) {
  return typeof edge.from === 'string' && typeof edge.to === 'string' &&
    Object.hasOwn(positions, edge.from) && Object.hasOwn(positions, edge.to) &&
    (!edge.custom || edge.from !== edge.to);
}

function edgePorts(edge) {
  return Object.fromEntries(['fromPort', 'toPort'].map(key =>
    [key, typeof edge[key] === 'string' && Object.hasOwn(portLabels, edge[key]) ? edge[key] : null]));
}

function checkedBends(edge, item) {
  if (!Array.isArray(edge.bends)) return null;
  return edge.bends.filter(point => Number.isFinite(point?.x) && Number.isFinite(point.y) &&
    point.x >= 0 && point.y >= 0 && point.x <= item.width && point.y <= item.height)
    .map(({x, y}) => ({x, y}));
}

function validLabelOffset(offset, item) {
  return Number.isFinite(offset?.x) && Number.isFinite(offset.y) &&
    Math.abs(offset.x) <= item.width && Math.abs(offset.y) <= item.height;
}

function initialLayout(item) {
  const positions = Object.fromEntries(item.nodes.map(({id, x, y}) => [id, {x, y}]));
  const layout = {positions, edges: structuredClone(item.edges), nodeEdits: {}, edgeEdits: {}, removedEdges: []};
  if (!storageAvailable) return layout;
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(item)));
    if (!saved || !Array.isArray(saved.edges)) return layout;
    for (const node of item.nodes) {
      const id = node.id;
      const edit = saved.nodeEdits?.[id];
      if (edit) {
        const patch = {};
        if (typeof edit.title === 'string' && edit.title.trim()) patch.title = edit.title;
        for (const key of ['group', 'description']) if (typeof edit[key] === 'string') patch[key] = edit[key];
        if (!node.fields && Array.isArray(edit.rows) && edit.rows.every(row => typeof row === 'string')) patch.rows = edit.rows;
        if (Object.keys(patch).length) layout.nodeEdits[id] = patch;
      }
      const old = saved.positions?.[id];
      if (Number.isFinite(old?.x) && Number.isFinite(old.y) && old.x >= margin && old.y >= margin &&
          old.x <= item.width - cardSize.width - margin && old.y <= item.height - cardSize.height - margin) {
        positions[id] = {x: old.x, y: old.y};
      }
    }
    if (Array.isArray(saved.removedEdges)) {
      layout.removedEdges = layout.edges.filter(edge => edge.custom && saved.removedEdges.includes(edge.id)).map(edge => edge.id);
      layout.edges = layout.edges.filter(edge => !layout.removedEdges.includes(edge.id));
    }
    for (const edge of layout.edges) {
      const edit = saved.edgeEdits?.[edge.id];
      if (edit?.sourceFrom === edge.from && edit.sourceTo === edge.to && validEnds({...edge, ...edit}, positions) &&
          (!hasFieldRelation(edge) || (edit.from === edge.from && edit.to === edge.to))) {
        const patch = {from: edit.from, to: edit.to, ...edgePorts(edit),
          bends: Object.hasOwn(edit, 'bends') ? checkedBends(edit, item) : edge.bends ?? null};
        layout.edgeEdits[edge.id] = {sourceFrom: edge.from, sourceTo: edge.to, ...patch};
        Object.assign(edge, patch);
      }
      const old = saved.edges.find(candidate =>
        candidate?.id === edge.id && candidate.from === edge.from && candidate.to === edge.to);
      if (typeof old?.label === 'string') edge.label = old.label;
      if (validLabelOffset(old?.labelOffset, item)) edge.labelOffset = old.labelOffset;
    }
    const ids = new Set(layout.edges.map(edge => edge.id));
    for (const edge of saved.edges) {
      if (edge?.custom !== true || typeof edge.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/i.test(edge.id) ||
          ids.has(edge.id) || layout.removedEdges.includes(edge.id) || !validEnds(edge, positions)) continue;
      ids.add(edge.id);
      layout.edges.push({id: edge.id, from: edge.from, to: edge.to, label: String(edge.label ?? ''), custom: true, ...edgePorts(edge), bends: checkedBends(edge, item),
        ...(validLabelOffset(edge.labelOffset, item) && {labelOffset: edge.labelOffset})});
    }
  } catch {
    // A malformed saved layout or unavailable storage leaves the embedded model usable.
  }
  return layout;
}

function persist() {
  if (!storageAvailable) return;
  try {
    localStorage.setItem(storageKey(view), JSON.stringify(state.layout));
  } catch {
    storageAvailable = false;
    status('浏览器无法保存布局。可导出 JSON 保留修改。');
  }
}

function historyButtons() {
  $('undo').disabled = state.index === 0;
  $('redo').disabled = state.index === state.history.length - 1;
}

function commit() {
  const snapshot = JSON.stringify(state.layout);
  if (state.history[state.index] === snapshot) return;
  state.history.splice(state.index + 1);
  state.history.push(snapshot);
  if (state.history.length > 61) state.history.shift();
  state.index = state.history.length - 1;
  historyButtons();
  persist();
}

function historyStep(delta) {
  const index = state.index + delta;
  if (data.readOnly || gesture || index < 0 || index >= state.history.length) return false;
  state.index = index;
  state.layout = JSON.parse(state.history[index]);
  resetSelection();
  for (const id of cards.keys()) renderCard(id);
  draw();
  historyButtons();
  persist();
  return true;
}

function graphPoint(clientX, clientY) {
  const rect = viewport.getBoundingClientRect();
  return {x: (viewport.scrollLeft + clientX - rect.left) / zoom, y: (viewport.scrollTop + clientY - rect.top) / zoom};
}

function setZoom(value) {
  zoom = Math.max(.04, Math.min(2.5, value));
  board.style.transform = 'scale(' + zoom + ')';
  if (data.review) board.style.setProperty('--review-scale-inverse', 1 / zoom);
  $('stage').style.width = width * zoom + 'px';
  $('stage').style.height = height * zoom + 'px';
  $('scale').value = Math.round(zoom * 100) + '%';
  if (editingLabel) positionLabelEditor();
}

function zoomAt(value, point, client) {
  const rect = viewport.getBoundingClientRect();
  const anchor = client ?? {x: rect.left + viewport.clientWidth / 2, y: rect.top + viewport.clientHeight / 2};
  const fixed = point ?? graphPoint(anchor.x, anchor.y);
  setZoom(value);
  viewport.scrollTo(fixed.x * zoom - anchor.x + rect.left, fixed.y * zoom - anchor.y + rect.top);
}

function fit() {
  setZoom(Math.min(1, (viewport.clientWidth - 4) / width, (viewport.clientHeight - 4) / height));
  viewport.scrollTo(0, 0);
}

function anchor(point, side, fraction = .5) {
  const {x, y} = point;
  const {width: w, height: h} = cardSize;
  const options = {
    left: {x, y: y + h * fraction}, right: {x: x + w, y: y + h * fraction},
    top: {x: x + w * fraction, y}, bottom: {x: x + w * fraction, y: y + h}
  };
  return options[side];
}

function routeBetweenPorts(start, end, from, to, offset = 22) {
  const directions = {left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1]};
  const [sx, sy] = directions[from], [ex, ey] = directions[to];
  const a = {x: start.x + sx * offset, y: start.y + sy * offset};
  const b = {x: end.x + ex * offset, y: end.y + ey * offset};
  if (sx && ex) {
    const x = sx === ex ? (sx > 0 ? Math.max(a.x, b.x) : Math.min(a.x, b.x)) : (a.x + b.x) / 2;
    return [start, a, {x, y: a.y}, {x, y: b.y}, b, end];
  }
  if (sy && ey) {
    const y = sy === ey ? (sy > 0 ? Math.max(a.y, b.y) : Math.min(a.y, b.y)) : (a.y + b.y) / 2;
    return [start, a, {x: a.x, y}, {x: b.x, y}, b, end];
  }
  const corner = sx ? {x: b.x, y: a.y} : {x: a.x, y: b.y};
  return [start, a, corner, b, end];
}

function avoidEndpointCards(points, positions) {
  const [start, a] = points;
  const [b, end] = points.slice(-2);
  const boxes = positions.map(({x, y}) => ({left: x, right: x + cardSize.width, top: y, bottom: y + cardSize.height}));
  const intersects = (p, q, box) => p.x === q.x ?
    p.x > box.left && p.x < box.right && Math.max(p.y, q.y) > box.top && Math.min(p.y, q.y) < box.bottom :
    p.y > box.top && p.y < box.bottom && Math.max(p.x, q.x) > box.left && Math.min(p.x, q.x) < box.right;
  const crosses = route => route.slice(1).some((point, index) => boxes.some(box => intersects(route[index], point, box)));
  if (!crosses(points)) return points;
  const tracksX = [Math.min(...boxes.map(box => box.left)) - 22, Math.max(...boxes.map(box => box.right)) + 22];
  const tracksY = [Math.min(...boxes.map(box => box.top)) - 22, Math.max(...boxes.map(box => box.bottom)) + 22];
  const candidates = [
    ...tracksX.map(x => [{x, y: a.y}, {x, y: b.y}]),
    ...tracksY.map(y => [{x: a.x, y}, {x: b.x, y}]),
    ...tracksX.flatMap(x => tracksY.flatMap(y => [
      [{x, y: a.y}, {x, y}, {x: b.x, y}], [{x: a.x, y}, {x, y}, {x, y: b.y}]
    ]))
  ];
  const length = route => route.slice(1).reduce((sum, point, index) =>
    sum + Math.abs(point.x - route[index].x) + Math.abs(point.y - route[index].y), 0);
  return candidates.map(corners => [start, a, ...corners, b, end])
    .filter(route => !crosses(route)).sort((first, second) => length(first) - length(second))[0] ?? points;
}

function pairKey(edge) {
  return [edge.from, edge.to].sort().join(':');
}

function manualGeometry(points, bends, startPort, endPort) {
  const [start, startStub] = points;
  const [endStub, end] = points.slice(-2);
  const horizontalStart = ['left', 'right'].includes(startPort);
  const horizontalEnd = ['left', 'right'].includes(endPort);
  const route = [start, startStub];
  let previous = startStub;
  for (const [index, next] of [...bends, endStub].entries()) {
    if (previous.x !== next.x && previous.y !== next.y) {
      const horizontalFirst = index === 0 ? horizontalStart : index === bends.length ? !horizontalEnd :
        Math.abs(next.x - previous.x) >= Math.abs(next.y - previous.y);
      route.push(horizontalFirst ? {x: next.x, y: previous.y} : {x: previous.x, y: next.y});
    }
    route.push(next);
    previous = next;
  }
  route.push(end);
  return route;
}

function geometry(edge, pairs) {
  const a = state.layout.positions[edge.from], b = state.layout.positions[edge.to];
  const dx = b.x - a.x, dy = b.y - a.y;
  const horizontal = Math.abs(dx) / cardSize.width >= Math.abs(dy) / cardSize.height;
  const [from, to] = horizontal ? (dx >= 0 ? ['right', 'left'] : ['left', 'right']) :
    (dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom']);
  const siblings = pairs.get(pairKey(edge));
  const fraction = (siblings.indexOf(edge) + 1) / (siblings.length + 1);
  const loop = edge.from === edge.to;
  const startPort = edge.fromPort ?? (loop ? 'right' : from);
  const endPort = edge.toPort ?? (loop ? 'top' : to);
  const start = anchor(a, startPort, edge.fromPort ? .5 : fraction);
  const end = anchor(b, endPort, edge.toPort ? .5 : fraction);
  const sameAnchor = loop && start.x === end.x && start.y === end.y;
  const points = routeBetweenPorts(start, end, startPort, endPort, sameAnchor ? 16 : loop ? 12 + fraction * 16 : 22);
  const bends = gesture?.type === 'bend' && gesture.moved && gesture.id === edge.id ? gesture.bends : edge.bends;
  if (Array.isArray(bends)) return manualGeometry(points, bends, startPort, endPort);
  if (sameAnchor) {
    const stub = points[1];
    const dx = Math.sign(stub.x - start.x), dy = Math.sign(stub.y - start.y);
    const outer = {x: stub.x + dx * 12, y: stub.y + dy * 12};
    return [start, stub, {x: stub.x - dy * 16, y: stub.y + dx * 16},
      {x: outer.x - dy * 16, y: outer.y + dx * 16}, outer, stub, end];
  }
  return loop || edge.fromPort || edge.toPort ? avoidEndpointCards(points, [a, b]) : points;
}

function routeBends(edge, points) {
  if (Array.isArray(edge.bends)) return edge.bends;
  const distinct = points.filter((point, index) => index === 0 || point.x !== points[index - 1].x || point.y !== points[index - 1].y);
  return distinct.slice(1, -1).filter((point, index) => {
    const previous = distinct[index], next = distinct[index + 2];
    return !(previous.x === point.x && next.x === point.x) && !(previous.y === point.y && next.y === point.y);
  });
}

function drawHandles(edge, points) {
  const layer = $('edge-handles');
  layer.replaceChildren();
  if (data.readOnly || !edge || !points) return;
  const bends = gesture?.type === 'bend' ? gesture.bends : routeBends(edge, points);
  const handles = [['from', points[0]], ...bends.map((point, index) => [String(index), point]), ['to', points.at(-1)]];
  const drag = gesture?.type === 'endpoint' ? gesture : null;
  const radius = Math.min(24, 7 / zoom);
  if (drag?.preview) {
    const fixed = drag.side === 'from' ? points.at(-1) : points[0];
    const preview = drag.target?.point ?? drag.preview;
    layer.append(svg('line', {class: 'edge-drag-guide', x1: fixed.x, y1: fixed.y, x2: preview.x, y2: preview.y}));
  }
  if (drag) {
    for (const port of drag.ports) {
      layer.append(svg('circle', {cx: port.point.x, cy: port.point.y, r: radius,
        'data-port': port.side, 'data-card': port.id,
        class: port === drag.target ? 'drop-port targeted' : 'drop-port'}));
    }
  }
  for (const [key, point] of handles) {
    if (drag?.side === key && drag.preview) continue;
    const endpoint = key === 'from' || key === 'to';
    const selected = !endpoint && Number(key) === activeBend;
    layer.append(svg('circle', {cx: point.x, cy: point.y, r: radius, 'data-handle': key,
      class: ['edge-handle', endpoint && 'endpoint', selected && 'selected'].filter(Boolean).join(' ')}));
  }
  if (drag?.preview && !drag.target) {
    layer.append(svg('circle', {cx: drag.preview.x, cy: drag.preview.y, r: radius, class: 'drop-port moving'}));
  }
}

function placeCard(id) {
  const point = state.layout.positions[id];
  const card = cards.get(id);
  card.style.left = point.x + 'px';
  card.style.top = point.y + 'px';
  card.setAttribute('aria-pressed', String(selection === id || origin === id));
  const screenshot = screenshotButtons.get(id);
  if (screenshot) {
    screenshot.style.left = point.x + cardSize.width - 35 + 'px';
    screenshot.style.top = point.y + cardSize.height - 32 + 'px';
  }
}

function draw() {
  for (const id of cards.keys()) placeCard(id);
  board.classList.toggle('linking', linking);
  $('connect').setAttribute('aria-pressed', String(linking));
  $('edit-card').disabled = !selection || linking;
  const selectedEdge = state.layout.edges.find(edge => edge.id === activeEdge);
  $('edge-toolbar').hidden = data.readOnly || !selectedEdge;
  $('delete-bend').disabled = activeBend == null;
  $('reset-route').disabled = !Array.isArray(selectedEdge?.bends) && !selectedEdge?.fromPort && !selectedEdge?.toPort;
  activePoints = null;
  const focusedEdge = document.activeElement?.dataset.edge;
  const focusedLabel = document.activeElement?.dataset.labelEdge;
  const fragment = document.createDocumentFragment();
  const definitions = svg('defs', {});
  const marker = svg('marker', {id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto'});
  marker.append(svg('path', {d: 'M 0 0 L 10 5 L 0 10 z', fill: '#586e60'}));
  definitions.append(marker);
  fragment.append(definitions);
  let nextFocus;
  const pairs = new Map();
  for (const edge of state.layout.edges) {
    const key = pairKey(edge);
    if (!pairs.has(key)) pairs.set(key, []);
    pairs.get(key).push(edge);
  }
  for (const edge of state.layout.edges) {
    const points = geometry(edge, pairs);
    const d = 'M ' + points.map(({x, y}) => x + ' ' + y).join(' L ');
    const active = edge.id === activeEdge;
    if (active) activePoints = points;
    const dim = activeEdge ? !active : selection && ![edge.from, edge.to].includes(selection);
    const ends = nodeName(edge.from) + ' → ' + nodeName(edge.to);
    const hit = svg('path', {class: 'edge-hit', d, tabindex: 0, role: 'button',
      'aria-label': edge.label ? ends + '，' + edge.label : ends, 'aria-pressed': String(active), 'data-edge': edge.id});
    if (edge.id === focusedEdge) nextFocus = hit;
    fragment.append(hit, svg('path', {class: ['edge', edge.custom && 'custom', dim && 'dim', active && 'active'].filter(Boolean).join(' '),
      d, 'marker-end': 'url(#arrow)', 'aria-hidden': 'true'}));
    if (!edge.label) continue;
    const candidates = points.slice(1).map((point, index) => [points[index], point]);
    const length = ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y);
    const [a, b] = candidates.reduce((best, segment) => length(segment) > length(best) ? segment : best);
    const editable = !data.readOnly && !linking;
    const offset = (gesture?.type === 'label' && gesture.id === edge.id ? gesture.preview : null) ?? edge.labelOffset;
    const selected = selectedLabel === edge.id;
    const label = svg('text', {
      class: ['edge-label', dim && 'dim', editable && 'editable', selected && 'selected',
        editingLabel === edge.id && 'editing'].filter(Boolean).join(' '),
      x: (a.x + b.x) / 2 + (offset?.x ?? 0), y: (a.y + b.y) / 2 - 6 + (offset?.y ?? 0),
      ...(editable ? {tabindex: 0, role: 'button', 'aria-label': '连线标注：' + edge.label,
        'aria-pressed': String(selected), 'data-label-edge': edge.id}
        : {'aria-hidden': 'true'})
    });
    if (edge.id === focusedLabel) nextFocus = label;
    label.textContent = edge.label;
    fragment.append(label);
  }
  for (const line of guides) fragment.append(svg('line', {class: 'guide', ...line}));
  svgLayer.replaceChildren(fragment);
  drawHandles(selectedEdge, activePoints);
  if (editingLabel) positionLabelEditor();
  nextFocus?.focus({preventScroll: true});
}

function scheduleDraw() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    draw();
  });
}

function nodeById(id) {
  return {...state.nodes.get(id), ...state.layout.nodeEdits[id]};
}

function nodeName(id) {
  const node = nodeById(id);
  return node.name && node.name !== node.title ? node.title + ' · ' + node.name : node.title;
}

function fieldText(field) {
  return [field.keys?.join('/'), field.name, field.type].filter(Boolean).join(' ');
}

function renderDetail(node) {
  inspected = node.id;
  const detail = $('detail');
  detail.replaceChildren(element('h3', nodeName(node.id)));
  if (!data.readOnly) {
    const edit = element('button', '编辑卡片');
    edit.id = 'detail-edit';
    edit.addEventListener('click', () => openCardEditor(node.id));
    detail.append(edit);
  }
  if (node.screenshots?.length) {
    const button = element('button', '查看页面截图');
    button.addEventListener('click', () => openScreenshots(node.id));
    detail.append(button);
  }
  if (node.description) detail.append(element('p', node.description));
  const rows = node.fields?.map(field => [fieldText(field), field.note].filter(Boolean).join(' · ')) ?? node.rows ?? [];
  if (rows.length) {
    const list = element('ul');
    for (const row of rows) list.append(element('li', row));
    detail.append(list);
  }
  const relations = state.layout.edges.filter(edge => edge.from === node.id || edge.to === node.id);
  if (!relations.length) return;
  const list = element('ul');
  for (const edge of relations) {
    const outgoing = edge.from === node.id;
    const target = outgoing ? edge.to : edge.from;
    const item = element('li');
    const button = element('button', (outgoing ? '→ ' : '← ') + nodeName(target));
    button.addEventListener('click', () => {
      if ($('search').value) $('search').value = '';
      renderResults(target);
      Array.from($('results').children).find(candidate => candidate.dataset.node === target)?.focus();
    });
    item.append(button);
    if (edge.label) item.append(' ' + edge.label);
    list.append(item);
  }
  detail.append(element('h3', '相关卡片'), list);
}

function renderResults(preferred) {
  const query = $('search').value.trim().toLowerCase();
  const matches = view.nodes.map(node => nodeById(node.id)).filter(node =>
    [node.id, node.title, node.name, node.group, node.description, ...(node.rows ?? []),
      ...(node.fields ?? []).map(field => [fieldText(field), field.note].join(' '))].join(' ').toLowerCase().includes(query));
  const results = $('results');
  results.replaceChildren();
  for (const node of matches) {
    const button = element('button', nodeName(node.id));
    button.dataset.node = node.id;
    button.addEventListener('click', () => {
      renderDetail(node);
      for (const result of results.children) result.setAttribute('aria-pressed', String(result === button));
    });
    results.append(button);
  }
  const active = matches.find(node => node.id === preferred) ?? matches[0];
  if (!active) {
    inspected = null;
    $('detail').textContent = '没有找到匹配的卡片。';
    return;
  }
  renderDetail(active);
  for (const result of results.children) result.setAttribute('aria-pressed', String(result.dataset.node === active.id));
}

function openDetails(id) {
  $('search').value = '';
  renderResults(id);
  $('details').showModal();
}

function openCardEditor(id) {
  if (data.readOnly || !id || gesture) return;
  editingCard = id;
  const node = nodeById(id);
  const point = state.layout.positions[id];
  const form = $('card-form');
  for (const key of ['title', 'group', 'description']) form.elements[key].value = node[key] ?? '';
  form.elements.title.setCustomValidity('');
  form.elements.rows.value = (node.rows ?? []).join('\n');
  $('card-rows-label').hidden = Boolean(node.fields);
  for (const [axis, bound] of [['x', width - cardSize.width], ['y', height - cardSize.height]]) {
    const input = form.elements[axis];
    input.min = margin;
    input.max = bound - margin;
    input.value = point[axis];
  }
  $('card-editor').showModal();
}

function selectOptions(id, options, value, disabled = false) {
  const select = $(id);
  select.replaceChildren(...options.map(([key, label]) => new Option(label, key)));
  select.value = value;
  select.disabled = disabled;
}

function openEdge(id) {
  const edge = state.layout.edges.find(item => item.id === id);
  inspectedEdge = id;
  const end = (node, fields) => nodeName(node) + (fields?.length ? '（' + fields.join('，') + '）' : '');
  $('relation-ends').textContent = [end(edge.from, edge.fromFields), end(edge.to, edge.toFields)].join(' → ');
  $('edge-label').value = edge.label ?? '';
  if (data.readOnly && edge.label) $('relation-ends').append(' · ' + edge.label);
  const nodes = view.nodes.map(node => [node.id, nodeName(node.id)]);
  const ports = [['', '自动'], ...Object.entries(portLabels)];
  const fixed = hasFieldRelation(edge);
  $('edge-to').setCustomValidity('');
  selectOptions('edge-from', nodes, edge.from, fixed);
  selectOptions('edge-to', nodes, edge.to, fixed);
  selectOptions('edge-from-port', ports, edge.fromPort ?? '');
  selectOptions('edge-to-port', ports, edge.toPort ?? '');
  $('remove-edge').hidden = !edge.custom;
  $('relation').showModal();
}

function applyEdgePatch(edge, patch) {
  Object.assign(edge, patch);
  const source = view.edges.find(item => item.id === edge.id);
  if (source) {
    state.layout.edgeEdits[edge.id] = {sourceFrom: source.from, sourceTo: source.to, from: edge.from,
      to: edge.to, ...edgePorts(edge), bends: edge.bends ?? null};
  }
  commit();
}

function selectEdge(id) {
  if (data.readOnly) {
    openEdge(id);
    return;
  }
  resetSelection();
  activeEdge = id;
  const edge = state.layout.edges.find(item => item.id === id);
  $('inline-edge-label').value = edge.label ?? '';
  draw();
}

function labelNode(id) {
  return svgLayer.querySelector('[data-label-edge="' + CSS.escape(id) + '"]');
}

function selectGraphLabel(id) {
  if (selectedLabel === id) return;
  if (selectedLabel) {
    const previous = labelNode(selectedLabel);
    previous?.classList.remove('selected');
    previous?.setAttribute('aria-pressed', 'false');
  }
  selectedLabel = id;
  if (!id) return;
  const label = labelNode(id);
  label?.classList.add('selected');
  label?.setAttribute('aria-pressed', 'true');
}

function positionLabelEditor() {
  const label = labelNode(editingLabel);
  if (!label) return;
  graphLabelInput.style.left = label.getAttribute('x') + 'px';
  graphLabelInput.style.top = Number(label.getAttribute('y')) - 4 + 'px';
  const textWidth = Array.from(graphLabelInput.value).reduce((sum, character) =>
    sum + (character.codePointAt(0) > 255 ? 12 : 7), 0);
  graphLabelInput.style.setProperty('--label-editor-width', textWidth + 10 + 'px');
}

function startLabelEdit(id) {
  if (data.readOnly || linking || gesture || editingLabel === id) return;
  if (editingLabel) finishLabelEdit(true);
  const edge = state.layout.edges.find(item => item.id === id);
  const label = labelNode(id);
  if (!edge || !label) return;
  selectGraphLabel(id);
  editingLabel = id;
  graphLabelInput.value = edge.label;
  graphLabelInput.hidden = false;
  label.classList.add('editing');
  positionLabelEditor();
  graphLabelInput.focus({preventScroll: true});
  graphLabelInput.select();
}

function finishLabelEdit(save, returnFocus = false) {
  const id = editingLabel;
  if (!id) return;
  editingLabel = null;
  const edge = state.layout.edges.find(item => item.id === id);
  const value = graphLabelInput.value.trim();
  graphLabelInput.hidden = true;
  if (!edge) return;
  if (save && value !== edge.label) applyEdgePatch(edge, {label: value});
  if (activeEdge === id) $('inline-edge-label').value = edge.label ?? '';
  const label = labelNode(id);
  if (label) {
    label.classList.remove('editing');
    label.textContent = edge.label;
    label.setAttribute('aria-label', '连线标注：' + edge.label);
    if (!edge.label) label.setAttribute('hidden', '');
  }
  const hit = svgLayer.querySelector('[data-edge="' + CSS.escape(id) + '"]');
  if (hit) {
    const ends = nodeName(edge.from) + ' → ' + nodeName(edge.to);
    hit.setAttribute('aria-label', edge.label ? ends + '，' + edge.label : ends);
  }
  if (returnFocus) (edge.label && label ? label : hit)?.focus({preventScroll: true});
}

function resetSelection() {
  selection = origin = activeEdge = activeBend = selectedLabel = null;
  linking = false;
  status();
}

function activate(id, details) {
  if (!linking) {
    activeEdge = activeBend = selectedLabel = null;
    selection = selection === id && !details ? null : id;
    status(selection && !data.readOnly ? '已选中「' + nodeName(id) + '」。可拖动卡片，或点「编辑卡片」。' : '');
    draw();
    if (details) openDetails(id);
    return;
  }
  if (!origin || origin === id) {
    origin = origin === id ? null : id;
    status(origin ? '起点：' + nodeName(id) + '。请选择终点。' : '请选择起点。');
    draw();
    return;
  }
  let edge = state.layout.edges.find(item => item.from === origin && item.to === id);
  if (!edge) {
    const prefix = 'custom-' + origin + '-' + id;
    let edgeId = prefix, suffix = 1;
    while (state.layout.edges.some(item => item.id === edgeId)) edgeId = prefix + '-' + suffix++;
    edge = {id: edgeId, from: origin, to: id, label: '', custom: true};
    state.layout.edges.push(edge);
    commit();
  }
  selectEdge(edge.id);
  $('inline-edge-label').focus();
}

function makeCard(node) {
  const card = element('button', null, 'card');
  card.type = 'button';
  card.dataset.node = node.id;
  card.style.cursor = data.readOnly ? 'pointer' : 'grab';
  card.addEventListener('click', event => {
    if (!suppressClick || event.detail === 0) {
      activate(node.id, event.detail === 0 || event.pointerType === 'touch');
    }
  });
  card.addEventListener('dblclick', () => {
    if (!suppressClick && !linking && !$('relation').open) openDetails(node.id);
  });
  return card;
}

function renderCard(id) {
  const node = nodeById(id);
  const card = cards.get(id);
  card.setAttribute('aria-label', nodeName(node.id));
  card.classList.toggle('has-shots', Boolean(node.screenshots?.length));
  screenshotButtons.get(id)?.setAttribute('aria-label', '查看' + node.title + '的页面截图');
  card.replaceChildren(element('span', node.title, 'card-title'));
  const context = [node.name, node.group].filter(Boolean).join(' · ');
  if (context) card.append(element('span', context, 'card-context'));
  const rows = node.fields?.map(fieldText) ?? node.rows ?? [];
  for (const row of rows.slice(0, 3)) card.append(element('span', row, 'card-row'));
}

function setScreenshotZoom(zoomed) {
  const view = $('screenshot-view');
  const enlarged = Math.max(1050, $('screenshot-image').naturalWidth, view.clientWidth * 1.45);
  $('screenshot-figure').style.width = zoomed ? Math.ceil(enlarged) + 'px' : '';
  view.classList.toggle('zoomed', zoomed);
  view.scrollTo(0, 0);
  $('screenshot-zoom').textContent = zoomed ? '适应屏幕' : '放大截图';
  $('screenshot-zoom').setAttribute('aria-pressed', String(zoomed));
  $('screenshot-image-button').setAttribute('aria-label', zoomed ? '适应屏幕' : '放大截图');
}

function showScreenshot(index) {
  const shot = screenshots[index];
  const image = $('screenshot-image');
  setScreenshotZoom(false);
  $('screenshot-caption').hidden = !shot.caption;
  $('screenshot-caption').textContent = shot.caption ?? '';
  $('screenshot-error').hidden = true;
  $('screenshot-image-button').hidden = false;
  $('screenshot-zoom').disabled = $('screenshot-image-button').disabled = true;
  image.alt = shot.caption || '页面截图 ' + (index + 1);
  image.src = shot.src;
  if (image.complete && image.naturalWidth) {
    $('screenshot-zoom').disabled = $('screenshot-image-button').disabled = false;
  }
}

function openScreenshots(id) {
  const node = nodeById(id);
  screenshots = node.screenshots;
  $('screenshot-title').textContent = node.title;
  $('screenshot-group').hidden = !node.group;
  $('screenshot-group').textContent = node.group ?? '';
  $('screenshot-picker').hidden = screenshots.length === 1;
  selectOptions('screenshot-select', screenshots.map((shot, index) =>
    [String(index), shot.caption || '截图 ' + (index + 1)]), '0');
  showScreenshot(0);
  $('screenshot-dialog').showModal();
}

function switchView(next) {
  if (view === next) return;
  if (editingLabel) finishLabelEdit(true);
  if (gesture?.type === 'card') state.layout.positions[gesture.id] = gesture.start;
  gesture = pinch = null;
  guides = [];
  viewport.classList.remove('panning');
  pointers.clear();
  for (const dialog of [$('screenshot-dialog'), $('card-editor'), $('details'), $('relation')]) if (dialog.open) dialog.close();
  view = next;
  width = view.width;
  height = view.height;
  if (!states.has(view.id)) {
    const layout = initialLayout(view);
    states.set(view.id, {layout, history: [JSON.stringify(layout)], index: 0,
      nodes: new Map(view.nodes.map(node => [node.id, node]))});
  }
  state = states.get(view.id);
  board.style.width = width + 'px';
  board.style.height = height + 'px';
  for (const layer of [svgLayer, $('edge-handles')]) layer.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  viewport.setAttribute('aria-label', view.title);
  cards.clear();
  screenshotButtons.clear();
  for (const node of view.nodes) {
    cards.set(node.id, makeCard(node));
    if (node.screenshots?.length) {
      const button = element('button', null, 'card-shot');
      button.type = 'button';
      button.title = '查看截图';
      const icon = svg('svg', {viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        'stroke-width': '1.7', 'aria-hidden': 'true'});
      icon.append(svg('rect', {x: 3, y: 4, width: 18, height: 16, rx: 2}),
        svg('circle', {cx: 9, cy: 9, r: 1.5}), svg('path', {d: 'm4 17 5-4 4 3 3-4 4 5'}));
      button.append(icon);
      button.addEventListener('click', () => openScreenshots(node.id));
      screenshotButtons.set(node.id, button);
    }
    renderCard(node.id);
  }
  $('cards').replaceChildren(...cards.values());
  $('card-shots').replaceChildren(...screenshotButtons.values());
  resetSelection();
  draw();
  fit();
  historyButtons();
  for (const button of $('views').children) button.setAttribute('aria-pressed', String(button.dataset.view === view.id));
}

function selectView() {
  switchView(data.views.find(item => '#' + item.id === location.hash) ?? data.views[0]);
}

function snap(id, point) {
  const bounds = {x: width - cardSize.width - margin, y: height - cardSize.height - margin};
  guides = [];
  for (const axis of ['x', 'y']) {
    point[axis] = Math.max(margin, Math.min(bounds[axis], point[axis]));
    let nearest = Math.min(18, 9 / zoom), match;
    for (const [other, candidate] of Object.entries(state.layout.positions)) {
      const distance = Math.abs(candidate[axis] - point[axis]);
      if (other === id || distance >= nearest) continue;
      nearest = distance;
      match = candidate[axis];
    }
    if (match == null) continue;
    point[axis] = match;
    guides.push(axis === 'x' ? {x1: match, x2: match, y1: 0, y2: height} :
      {x1: 0, x2: width, y1: match, y2: match});
  }
  return point;
}

function midpoint() {
  const [a, b] = pointers.values();
  return {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y)};
}

function cancelCardDrag() {
  if (gesture?.type !== 'card') return;
  state.layout.positions[gesture.id] = gesture.start;
  guides = [];
  scheduleDraw();
}

viewport.addEventListener('pointerdown', event => {
  if (event.button !== 0 && event.button !== 1) return;
  if (!pointers.size) suppressClick = false;
  if (event.target === graphLabelInput || event.target.closest('.card-shot')) return;
  if (event.pointerType === 'touch') {
    pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
    if (pointers.size > 1) {
      if (pointers.size === 2) {
        const center = midpoint();
        pinch = {zoom, distance: Math.max(center.distance, 1), point: graphPoint(center.x, center.y)};
        cancelCardDrag();
        gesture = null;
        viewport.classList.remove('panning');
        for (const id of pointers.keys()) viewport.setPointerCapture(id);
        suppressClick = true;
      }
      return;
    }
  }
  if (gesture || event.target.closest('.edge-hit')) return;
  const label = event.target.closest('[data-label-edge]');
  if (label && event.button === 0 && !event.shiftKey) {
    const id = label.dataset.labelEdge;
    selectGraphLabel(id);
    const edge = state.layout.edges.find(item => item.id === id);
    const point = {x: Number(label.getAttribute('x')), y: Number(label.getAttribute('y'))};
    gesture = {type: 'label', id, point, offset: edge.labelOffset ?? {x: 0, y: 0},
      pointer: event.pointerId, x: event.clientX, y: event.clientY, moved: false};
    return;
  }
  const handle = event.target.closest('[data-handle]')?.dataset.handle;
  if (handle != null && event.button === 0 && activeEdge) {
    const edge = state.layout.edges.find(item => item.id === activeEdge);
    const endpoint = handle === 'from' || handle === 'to';
    activeBend = endpoint ? null : Number(handle);
    gesture = endpoint ? {type: 'endpoint', id: edge.id, side: handle, ports: candidatePorts(edge, handle)} :
      {type: 'bend', id: edge.id, bends: [...routeBends(edge, activePoints)]};
    Object.assign(gesture, {pointer: event.pointerId, x: event.clientX, y: event.clientY, moved: false});
    viewport.setPointerCapture(event.pointerId);
    viewport.focus({preventScroll: true});
    draw();
    return;
  }
  if (event.target === viewport && event.pointerType === 'mouse') {
    const rect = viewport.getBoundingClientRect();
    if (event.clientX - rect.left >= viewport.clientWidth || event.clientY - rect.top >= viewport.clientHeight) return;
  }
  const card = event.target.closest('.card');
  if (event.button === 1) event.preventDefault();
  if (card && event.button === 0 && !event.shiftKey && !data.readOnly && !linking) {
    const id = card.dataset.node;
    gesture = {type: 'card', id, start: {...state.layout.positions[id]}};
    card.setPointerCapture(event.pointerId);
  } else if (!card || event.button === 1 || event.shiftKey) {
    gesture = {type: 'pan', start: {x: viewport.scrollLeft, y: viewport.scrollTop}};
    viewport.setPointerCapture(event.pointerId);
    viewport.focus({preventScroll: true});
  }
  if (gesture) Object.assign(gesture, {pointer: event.pointerId, x: event.clientX, y: event.clientY, moved: false});
});

viewport.addEventListener('pointermove', event => {
  if (pointers.has(event.pointerId)) pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
  if (pinch && pointers.size >= 2) {
    const center = midpoint();
    zoomAt(pinch.zoom * center.distance / pinch.distance, pinch.point, center);
    return;
  }
  if (gesture?.pointer !== event.pointerId) return;
  const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
  if (!gesture.moved && Math.hypot(dx, dy) < 4) return;
  if (!gesture.moved && gesture.type === 'label') viewport.setPointerCapture(event.pointerId);
  gesture.moved = suppressClick = true;
  if (gesture.type === 'pan') {
    viewport.classList.add('panning');
    viewport.scrollTo(gesture.start.x - dx, gesture.start.y - dy);
  } else if (gesture.type === 'label') {
    const {point, offset} = gesture;
    const x = offset.x + Math.min(width - 12, Math.max(12, point.x + dx / zoom)) - point.x;
    const y = offset.y + Math.min(height - 12, Math.max(12, point.y + dy / zoom)) - point.y;
    gesture.preview = {x: Math.round(x), y: Math.round(y)};
    scheduleDraw();
  } else if (gesture.type === 'bend' || gesture.type === 'endpoint') {
    const point = graphPoint(event.clientX, event.clientY);
    point.x = Math.min(width, Math.max(0, Math.round(point.x)));
    point.y = Math.min(height, Math.max(0, Math.round(point.y)));
    if (gesture.type === 'bend') gesture.bends[activeBend] = point;
    else {
      gesture.preview = point;
      gesture.target = nearestDropPort(gesture.ports, point);
    }
    scheduleDraw();
  } else {
    state.layout.positions[gesture.id] = snap(gesture.id, {x: gesture.start.x + dx / zoom, y: gesture.start.y + dy / zoom});
    scheduleDraw();
  }
});

function candidatePorts(edge, side) {
  const candidates = hasFieldRelation(edge) ? [edge[side]] : [...cards.keys()];
  return candidates.filter(id => validEnds({...edge, [side]: id}, state.layout.positions))
    .flatMap(id => Object.keys(portLabels).map(port => ({
      id, side: port, point: anchor(state.layout.positions[id], port)
    })));
}

function nearestDropPort(ports, point) {
  let closest, best = Math.min(56, 26 / zoom);
  for (const port of ports) {
    const distance = Math.hypot(point.x - port.point.x, point.y - port.point.y);
    if (distance >= best) continue;
    closest = port;
    best = distance;
  }
  return closest;
}

function endPointer(event) {
  if (pointers.delete(event.pointerId) && pointers.size < 2) pinch = null;
  if (gesture?.pointer !== event.pointerId) return;
  if (gesture.type === 'label' && !gesture.moved) {
    gesture = null;
    return;
  }
  if (gesture.type === 'card' && gesture.moved) {
    if (event.type === 'pointercancel') cancelCardDrag();
    else commit();
  } else if (event.type === 'pointerup' && gesture.moved) {
    const edge = state.layout.edges.find(item => item.id === gesture.id);
    if (gesture.type === 'label') applyEdgePatch(edge, {labelOffset: gesture.preview});
    if (gesture.type === 'bend') applyEdgePatch(edge, {bends: gesture.bends});
    if (gesture.type === 'endpoint') {
      const target = nearestDropPort(gesture.ports, graphPoint(event.clientX, event.clientY));
      if (target) applyEdgePatch(edge, {[gesture.side]: target.id, [gesture.side + 'Port']: target.side});
    }
  }
  if (gesture.type === 'bend' || gesture.type === 'endpoint') suppressClick = true;
  gesture = null;
  guides = [];
  viewport.classList.remove('panning');
  scheduleDraw();
}
window.addEventListener('pointerup', endPointer);
window.addEventListener('pointercancel', endPointer);

viewport.addEventListener('click', event => {
  if (suppressClick && event.detail !== 0) return;
  if (event.target === graphLabelInput || event.target.closest('[data-label-edge], .card-shot')) return;
  const hit = event.target.closest('.edge-hit');
  if (hit && !linking) selectEdge(hit.dataset.edge);
  else if (!event.target.closest('.card') && !linking) {
    resetSelection();
    draw();
  }
});

viewport.addEventListener('dblclick', event => {
  const label = event.target.closest('[data-label-edge]');
  if (!label || suppressClick || event.button !== 0 || event.detail !== 2) return;
  event.preventDefault();
  startLabelEdit(label.dataset.labelEdge);
});

viewport.addEventListener('wheel', event => {
  event.preventDefault();
  if (gesture) return;
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
  zoomAt(zoom * Math.exp(-delta * .0015), null, {x: event.clientX, y: event.clientY});
}, {passive: false});

$('workspace').addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.target.closest('input, textarea, select, [contenteditable]') ||
      $('card-editor').open || $('details').open || $('relation').open || $('screenshot-dialog').open) return;
  const key = event.key.toLowerCase();
  if (event.metaKey || event.ctrlKey) {
    if (!event.altKey && ['z', 'y'].includes(key) && historyStep(key === 'y' || event.shiftKey ? 1 : -1)) event.preventDefault();
    return;
  }
  if (event.altKey) return;
  if (key === 'escape') {
    if (gesture) suppressClick = true;
    cancelCardDrag();
    gesture = pinch = null;
    viewport.classList.remove('panning');
    resetSelection();
    draw();
  }
  const label = event.target.closest('[data-label-edge]');
  if (label && ['enter', ' '].includes(key) && !linking) {
    event.preventDefault();
    if (key === 'enter') startLabelEdit(label.dataset.labelEdge);
    else selectGraphLabel(label.dataset.labelEdge);
    return;
  }
  const hit = event.target.closest('.edge-hit');
  if (hit && ['enter', ' '].includes(key) && !linking) {
    event.preventDefault();
    selectEdge(hit.dataset.edge);
  }
  if (activeEdge && activeBend != null && ['delete', 'backspace'].includes(key)) {
    event.preventDefault();
    $('delete-bend').click();
  }
  if (event.target !== viewport) return;
  const movement = {arrowleft: [-90, 0], arrowright: [90, 0], arrowup: [0, -90], arrowdown: [0, 90]}[key];
  if (movement) {
    event.preventDefault();
    viewport.scrollBy(...movement);
  } else if (['+', '=', '-', '0', 'f'].includes(key)) {
    event.preventDefault();
    if (key === 'f') fit();
    else zoomAt(key === '0' ? 1 : zoom + (key === '-' ? -.15 : .15));
  }
});

$('connect').addEventListener('click', () => {
  const start = !linking;
  resetSelection();
  linking = start;
  if (linking) status('请选择起点，再选择终点。按 Esc 取消。');
  draw();
});
$('undo').addEventListener('click', () => historyStep(-1));
$('redo').addEventListener('click', () => historyStep(1));
$('minus').addEventListener('click', () => zoomAt(zoom - .15));
$('plus').addEventListener('click', () => zoomAt(zoom + .15));
$('actual').addEventListener('click', () => zoomAt(1));
$('fit').addEventListener('click', fit);
$('directory').addEventListener('click', () => openDetails(selection));
$('search').addEventListener('input', () => renderResults(inspected));
$('edit-card').addEventListener('click', () => openCardEditor(selection));
$('card-title-input').addEventListener('input', event => event.target.setCustomValidity(''));
$('card-form').addEventListener('submit', event => {
  event.preventDefault();
  if (data.readOnly) return;
  const fields = event.currentTarget.elements;
  const title = fields.title.value.trim();
  if (!title) {
    fields.title.setCustomValidity('请输入卡片标题。');
    fields.title.reportValidity();
    return;
  }
  const patch = {title, group: fields.group.value.trim(), description: fields.description.value.trim()};
  if (!nodeById(editingCard).fields) patch.rows = fields.rows.value.split('\n').map(row => row.trim()).filter(Boolean);
  state.layout.nodeEdits[editingCard] = patch;
  state.layout.positions[editingCard] = {x: fields.x.valueAsNumber, y: fields.y.valueAsNumber};
  selection = editingCard;
  renderCard(editingCard);
  commit();
  $('card-editor').close();
  if ($('details').open) {
    $('search').value = '';
    renderResults(editingCard);
    $('detail-edit').focus();
  } else {
    cards.get(editingCard).scrollIntoView({block: 'nearest', inline: 'nearest'});
    cards.get(editingCard).focus({preventScroll: true});
  }
  draw();
  status('已保存「' + title + '」。');
});
for (const id of ['edge-from', 'edge-to']) {
  $(id).addEventListener('change', () => $('edge-to').setCustomValidity(''));
}
$('relation-tools').addEventListener('submit', event => {
  event.preventDefault();
  if (data.readOnly) return;
  const edge = state.layout.edges.find(item => item.id === inspectedEdge);
  const patch = {from: $('edge-from').value, to: $('edge-to').value,
    fromPort: $('edge-from-port').value || null, toPort: $('edge-to-port').value || null};
  if (!validEnds({...edge, ...patch}, state.layout.positions)) {
    $('edge-to').setCustomValidity('自定义连线需要选择两个不同的卡片。');
    $('edge-to').reportValidity();
    return;
  }
  applyEdgePatch(edge, {...patch, label: $('edge-label').value.trim()});
  $('inline-edge-label').value = edge.label;
  $('relation').close();
  draw();
});
$('remove-edge').addEventListener('click', () => {
  const edge = state.layout.edges.find(item => item.id === inspectedEdge);
  if (data.readOnly || !edge?.custom) return;
  if (view.edges.some(item => item.id === edge.id)) state.layout.removedEdges.push(edge.id);
  delete state.layout.edgeEdits[edge.id];
  state.layout.edges = state.layout.edges.filter(item => item.id !== edge.id);
  resetSelection();
  commit();
  $('relation').close();
  draw();
  viewport.focus({preventScroll: true});
});
function selectedRelation() {
  return state.layout.edges.find(edge => edge.id === activeEdge);
}

graphLabelInput.addEventListener('input', positionLabelEditor);
graphLabelInput.addEventListener('blur', () => finishLabelEdit(true));
graphLabelInput.addEventListener('keydown', event => {
  if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
  event.preventDefault();
  finishLabelEdit(event.key === 'Enter', true);
});

$('inline-save-label').addEventListener('click', () => {
  const edge = selectedRelation();
  if (!edge || gesture) return;
  applyEdgePatch(edge, {label: $('inline-edge-label').value.trim()});
  draw();
});
$('inline-edge-label').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) $('inline-save-label').click();
});
$('edge-details').addEventListener('click', () => openEdge(activeEdge));
$('add-bend').addEventListener('click', () => {
  const edge = selectedRelation();
  if (!edge || gesture) return;
  const points = activePoints;
  const length = index => Math.abs(points[index].x - points[index + 1].x) + Math.abs(points[index].y - points[index + 1].y);
  const index = points.slice(0, -1).reduce((best, _, i) => length(i) > length(best) ? i : best, 0);
  const first = points[index], last = points[index + 1];
  const bends = [...routeBends(edge, points)];
  activeBend = bends.filter(point => points.indexOf(point) <= index).length;
  bends.splice(activeBend, 0, {x: (first.x + last.x) / 2, y: (first.y + last.y) / 2});
  applyEdgePatch(edge, {bends});
  draw();
});
$('delete-bend').addEventListener('click', () => {
  const edge = selectedRelation();
  if (!edge || activeBend == null || gesture) return;
  const bends = [...routeBends(edge, activePoints)];
  bends.splice(activeBend, 1);
  activeBend = null;
  applyEdgePatch(edge, {bends});
  draw();
  viewport.focus({preventScroll: true});
});
$('reset-route').addEventListener('click', () => {
  const edge = selectedRelation();
  if (!edge || gesture) return;
  activeBend = null;
  applyEdgePatch(edge, {bends: null, fromPort: null, toPort: null});
  draw();
  viewport.focus({preventScroll: true});
});
$('export').addEventListener('click', () => {
  const exported = {...data, views: data.views.map(item => {
    const layout = states.get(item.id)?.layout ?? initialLayout(item);
    return {...item, nodes: item.nodes.map(node => ({...node, ...layout.nodeEdits[node.id], ...layout.positions[node.id]})),
      edges: layout.edges};
  })};
  const url = URL.createObjectURL(new Blob([JSON.stringify(exported, null, 2) + '\n'], {type: 'application/json'}));
  const link = element('a');
  link.href = url;
  link.download = data.id + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('screenshot-select').addEventListener('change', event => showScreenshot(Number(event.target.value)));
$('screenshot-image').addEventListener('load', () => {
  $('screenshot-zoom').disabled = $('screenshot-image-button').disabled = false;
});
$('screenshot-image').addEventListener('error', () => {
  $('screenshot-zoom').disabled = $('screenshot-image-button').disabled = true;
  $('screenshot-image-button').hidden = true;
  $('screenshot-error').hidden = false;
});
for (const id of ['screenshot-zoom', 'screenshot-image-button']) {
  $(id).addEventListener('click', () => setScreenshotZoom(!$('screenshot-view').classList.contains('zoomed')));
}

document.title = $('title').textContent = data.title;
if (data.views.length > 1) {
  for (const item of data.views) {
    const button = element('button', item.title);
    button.dataset.view = item.id;
    button.addEventListener('click', () => {
      if (location.hash !== '#' + item.id) location.hash = item.id;
    });
    $('views').append(button);
  }
}
if (data.readOnly) for (const item of document.querySelectorAll('[data-edit]')) item.hidden = true;
$('shortcuts').append(' · 双击或轻点卡片查看详情');
if (!data.readOnly) $('shortcuts').append(' · Ctrl/⌘+Z 撤销');
window.addEventListener('hashchange', selectView);
selectView();
