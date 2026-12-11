/* ClipGraph — main window: spatial canvas, collections, sidebar, toolbar and assistant. */
'use strict';

const api = window.clip;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const { esc, autoTitle, preview, typeIcon, relTime } = CV;

const CARD_COLORS = ['slate', 'sage', 'terracotta', 'ochre', 'plum', 'slateblue', 'moss', 'clay', 'rose'];
// Colours used by earlier versions map onto the warm palette.
const LEGACY = { violet: 'plum', teal: 'sage', amber: 'ochre', sky: 'slateblue', lime: 'moss', orange: 'clay', pink: 'rose' };
const COLL_COLORS = ['sage', 'terracotta', 'sand', 'moss', 'clay', 'stone'];
const GAP = 24;

const S = {
  wsId: null,
  workspaces: [],
  cards: new Map(),
  edges: [],
  collections: new Map(),
  suggestions: [],
  showSuggest: false,
  selected: new Set(),
  view: { x: 0, y: 0, zoom: 1 },
  scope: 'board',
  zTop: 10,
  capturePaused: false,
  aiModel: null,
  pinned: new Map(), // id -> card
  linkFrom: null, // link mode source card id
  historyOpen: true,
};
const cardEls = new Map();
const collEls = new Map();
const freshEdges = new Set();
let ai = { reqId: null, mode: null, text: '', sources: [], el: null, ok: false };

const stage = $('#stage');
const canvas = $('#canvas');
const world = $('#world');
const cardsLayer = $('#cards');
const collLayer = $('#collections');
const edgeLayer = $('#edgeLayer');
const suggestLayer = $('#suggestLayer');
const tempEdge = $('#tempEdge');

// Fill static icon placeholders
function hydrateIcons(root = document) {
  $$('[data-icon]', root).forEach((el) => {
    if (el.dataset.iconDone) return;
    el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon, el.classList.contains('chev') ? 14 : 16));
    el.dataset.iconDone = '1';
  });
}
hydrateIcons();

// ---------------------------------------------------------------- utilities
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const colorOf = (c) => LEGACY[c] || (CARD_COLORS.includes(c) ? c : 'slate');

function toast(message, level = 'info', ms = 2600) {
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => el.classList.add('out'), ms - 250);
  setTimeout(() => el.remove(), ms);
}
async function safe(fn) {
  try {
    return await fn();
  } catch (e) {
    toast(e.message || String(e), 'error', 4200);
    return undefined;
  }
}

// ---------------------------------------------------------------- viewport
function screenToWorld(px, py) {
  const r = canvas.getBoundingClientRect();
  return { x: (px - r.left - S.view.x) / S.view.zoom, y: (py - r.top - S.view.y) / S.view.zoom };
}
const persistView = debounce(() => {
  const r = canvas.getBoundingClientRect();
  const c = screenToWorld(r.left + r.width / 2, r.top + r.height / 2);
  if (S.wsId) api.ws.viewport(S.wsId, { ...S.view, cx: c.x, cy: c.y }).catch(() => {});
}, 250);

function applyView() {
  const { x, y, zoom } = S.view;
  world.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${zoom})`;
  const g = 32 * zoom;
  canvas.style.backgroundSize = `${g}px ${g}px`;
  canvas.style.backgroundPosition = `${x}px ${y}px`;
  canvas.classList.toggle('far', zoom < 0.45);
  $('#zoomLabel').textContent = Math.round(zoom * 100) + '%';
  persistView();
}
const clampZoom = (z) => Math.min(2.5, Math.max(0.1, z));
function zoomAt(px, py, factor) {
  const r = canvas.getBoundingClientRect();
  const z = clampZoom(S.view.zoom * factor);
  const k = z / S.view.zoom;
  const ox = px - r.left, oy = py - r.top;
  S.view.x = ox - (ox - S.view.x) * k;
  S.view.y = oy - (oy - S.view.y) * k;
  S.view.zoom = z;
  applyView();
}
function zoomCenter(factor) {
  const r = canvas.getBoundingClientRect();
  const z = clampZoom(S.view.zoom * factor);
  const k = z / S.view.zoom;
  const cx = r.width / 2, cy = r.height / 2;
  animateView({ zoom: z, x: cx - (cx - S.view.x) * k, y: cy - (cy - S.view.y) * k }, 180);
}

let viewAnim = 0;
function animateView(target, ms = 300) {
  const from = { ...S.view };
  const t0 = performance.now();
  const id = ++viewAnim;
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const step = (now) => {
    if (id !== viewAnim) return;
    const t = Math.min(1, (now - t0) / ms), e = ease(t);
    S.view.x = from.x + (target.x - from.x) * e;
    S.view.y = from.y + (target.y - from.y) * e;
    S.view.zoom = from.zoom + (target.zoom - from.zoom) * e;
    applyView();
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function contentBounds(ids) {
  const rects = ids ? ids.map((id) => S.cards.get(id)).filter(Boolean) : [...S.cards.values(), ...S.collections.values()];
  if (!rects.length) return null;
  return {
    minX: Math.min(...rects.map((c) => c.x)), minY: Math.min(...rects.map((c) => c.y)),
    maxX: Math.max(...rects.map((c) => c.x + c.w)), maxY: Math.max(...rects.map((c) => c.y + c.h)),
  };
}
function fitTo(b, maxZoom = 1) {
  const r = canvas.getBoundingClientRect();
  if (!b) return animateView({ x: r.width / 2, y: r.height / 2, zoom: 1 });
  const padX = 72, padTop = 92, padBottom = 64; // leave room for the floating toolbar
  const zoom = clampZoom(Math.min(maxZoom, (r.width - padX * 2) / (b.maxX - b.minX), (r.height - padTop - padBottom) / (b.maxY - b.minY)));
  animateView({
    zoom,
    x: r.width / 2 - ((b.minX + b.maxX) / 2) * zoom,
    y: padTop + (r.height - padTop - padBottom) / 2 - ((b.minY + b.maxY) / 2) * zoom,
  });
}
const fitAll = () => fitTo(contentBounds());

function centerOn(card) {
  const r = canvas.getBoundingClientRect();
  const zoom = Math.max(S.view.zoom, 0.85);
  animateView({ zoom, x: r.width / 2 - (card.x + card.w / 2) * zoom, y: r.height / 2 + 20 - (card.y + card.h / 2) * zoom });
}
function isVisible(card) {
  const r = canvas.getBoundingClientRect();
  const a = screenToWorld(r.left, r.top + 70), b = screenToWorld(r.right, r.bottom);
  return card.x + card.w > a.x && card.x < b.x && card.y + card.h > a.y && card.y < b.y;
}

// ---------------------------------------------------------------- collision helpers
const overlaps = (a, b, gap = GAP) => a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;

/** Nearest position to (x,y) where `card` doesn't overlap other cards. */
function nearestFree(card, x, y, ignore) {
  const others = [...S.cards.values()].filter((c) => c.id !== card.id && !ignore.has(c.id));
  const fits = (px, py) => !others.some((o) => overlaps({ x: px, y: py, w: card.w, h: card.h }, o, 12));
  if (fits(x, y)) return { x, y };
  const step = 24;
  for (let ring = 1; ring < 50; ring++) {
    const cands = [];
    for (let dx = -ring; dx <= ring; dx++) for (let dy = -ring; dy <= ring; dy++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) === ring) cands.push([dx, dy, dx * dx + dy * dy]);
    }
    cands.sort((a, b) => a[2] - b[2]);
    for (const [dx, dy] of cands) if (fits(x + dx * step, y + dy * step)) return { x: x + dx * step, y: y + dy * step };
  }
  return { x, y };
}

// ---------------------------------------------------------------- cards
const ACTIONS = [
  ['copy', 'copy', 'Copy (Ctrl C)'],
  ['connect', 'link-2', 'Connect (drag or click, L)'],
  ['pin', 'pin', 'Pin above other apps (P)'],
  ['move', 'folder-input', 'Move to workspace (M)'],
  ['expand', 'maximize-2', 'Expand (Space)'],
  ['delete', 'trash-2', 'Delete (Del)'],
];

function createCardEl(c) {
  const el = document.createElement('div');
  el.className = `card type-${c.type}`;
  el.dataset.id = c.id;
  el.innerHTML = `
    <div class="card-head">
      <span class="type-ic">${icon(typeIcon(c.type), 13)}</span>
      <span class="card-title"></span>
      <span class="pin-mark" title="Floating on desktop">${icon('pin', 12)}</span>
    </div>
    <div class="card-body"></div>
    <div class="card-actions">${ACTIONS.map(([a, ic, t]) => `<button data-act="${a}" title="${t}">${icon(ic, 14)}</button>`).join('')}</div>
    <div class="resize-handle" title="Resize"></div>`;
  CV.renderBody(c, el.querySelector('.card-body'));
  cardsLayer.appendChild(el);
  cardEls.set(c.id, el);
  updateCardEl(c);
  return el;
}

function updateCardEl(c) {
  const el = cardEls.get(c.id);
  if (!el) return;
  el.style.left = c.x + 'px';
  el.style.top = c.y + 'px';
  el.style.width = c.w + 'px';
  el.style.height = c.h + 'px';
  el.dataset.color = colorOf(c.color);
  el.classList.toggle('selected', S.selected.has(c.id));
  el.classList.toggle('pinned', S.pinned.has(c.id));
  const t = el.querySelector('.card-title');
  if (!t.classList.contains('editing')) {
    // Untitled text cards would just repeat their first line, so show a quiet label instead.
    t.textContent = c.title || (c.type === 'text' ? `Text · ${relTime(c.created_at)}` : autoTitle(c));
    t.classList.toggle('untitled', !c.title && c.type === 'text');
  }
  requestAnimationFrame(() => {
    const b = el.querySelector('.card-body');
    el.classList.toggle('overflow', c.type === 'text' && b.scrollHeight > b.clientHeight + 2);
  });
}

function bringToFront(id) {
  const el = cardEls.get(id);
  if (el) el.style.zIndex = ++S.zTop;
}
function flashCard(id) {
  const el = cardEls.get(id);
  if (!el) return;
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
  bringToFront(id);
}
function showCopied(id) {
  const el = cardEls.get(id);
  if (!el) return;
  el.querySelector('.copied-tag')?.remove();
  const tag = document.createElement('div');
  tag.className = 'copied-tag';
  tag.innerHTML = `${icon('check', 12)} Copied`;
  el.appendChild(tag);
  setTimeout(() => tag.remove(), 1300);
}

function renderAll() {
  cardsLayer.innerHTML = '';
  cardEls.clear();
  [...S.cards.values()].sort((a, b) => a.updated_at - b.updated_at).forEach(createCardEl);
  renderCollections();
  renderEdges();
  updateEmpty();
}
function updateEmpty() {
  $('#emptyState').hidden = S.cards.size > 0 || S.collections.size > 0;
}

function setSelection(ids) {
  S.selected = new Set([...ids].filter((id) => S.cards.has(id)));
  cardEls.forEach((el, id) => el.classList.toggle('selected', S.selected.has(id)));
  renderSelectionPanel();
}
function toggleSelect(id) {
  const s = new Set(S.selected);
  s.has(id) ? s.delete(id) : s.add(id);
  setSelection(s);
}
const selectedOr = (id) => (S.selected.has(id) && S.selected.size > 1 ? [...S.selected] : [id]);

async function copyCard(id) {
  const ok = await safe(() => api.card.copy(id));
  if (ok) {
    showCopied(id);
    const c = S.cards.get(id);
    if (c) { c.updated_at = Date.now(); renderHistory(); }
  }
}

async function deleteCards(ids) {
  ids = [...ids];
  if (!ids.length) return;
  if (ids.length > 3 && !confirm(`Delete ${ids.length} cards? This cannot be undone.`)) return;
  const ok = await safe(() => api.card.remove(ids));
  if (!ok) return;
  ids.forEach((id) => {
    S.cards.delete(id);
    S.pinned.delete(id);
    cardEls.get(id)?.remove();
    cardEls.delete(id);
    S.selected.delete(id);
  });
  S.edges = S.edges.filter((e) => !ids.includes(e.source) && !ids.includes(e.target));
  S.suggestions = S.suggestions.filter((e) => !ids.includes(e.source) && !ids.includes(e.target));
  adjustWsCount(-ids.length);
  renderEdges();
  renderSelectionPanel();
  renderPinned();
  renderHistory();
  updateEmpty();
  toast(ids.length > 1 ? `Deleted ${ids.length} cards` : 'Card deleted');
}

async function pinCard(id) {
  const ok = await safe(() => api.pin.open(id));
  if (ok) toast('Pinned — the card now floats above your other apps');
}

function startTitleEdit(id) {
  const el = cardEls.get(id);
  const c = S.cards.get(id);
  if (!el || !c) return;
  const t = el.querySelector('.card-title');
  t.classList.add('editing');
  t.contentEditable = 'plaintext-only';
  t.textContent = c.title;
  t.dataset.placeholder = autoTitle({ ...c, title: '' });
  t.focus();
  document.getSelection().selectAllChildren(t);
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    t.contentEditable = 'false';
    t.classList.remove('editing');
    if (save) {
      const title = t.textContent.trim();
      if (title !== c.title) {
        const updated = await safe(() => api.card.update(id, { title }));
        if (updated) Object.assign(c, updated);
      }
    }
    updateCardEl(c);
    renderHistory();
  };
  t.onblur = () => finish(true);
  t.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); t.blur(); }
    if (e.key === 'Escape') finish(false);
  };
}

function openLink(c) {
  safe(() => api.link.open(c.content));
}

// ---------------------------------------------------------------- viewer
let viewerCard = null;
function openViewer(id) {
  const c = S.cards.get(id);
  if (!c) return;
  viewerCard = c;
  $('#viewerTitle').textContent = autoTitle(c);
  CV.renderBody(c, $('#viewerBody'), { full: true });
  $('#viewer').hidden = false;
}
$('#viewerClose').onclick = () => { $('#viewer').hidden = true; };
$('#viewerCopy').onclick = () => { if (viewerCard) copyCard(viewerCard.id).then(() => toast('Copied — paste anywhere with Ctrl V', 'ok')); };
$('#viewer').addEventListener('pointerdown', (e) => { if (e.target.id === 'viewer') $('#viewer').hidden = true; });
$('#viewerBody').addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!viewerCard) return;
  if (act === 'open') { e.preventDefault(); openLink(viewerCard); }
  if (act === 'copy') copyCard(viewerCard.id);
});

// ---------------------------------------------------------------- popover menus
const popover = $('#popover');
function closePopover() { popover.hidden = true; popover.innerHTML = ''; }
function placePopover(x, y) {
  popover.hidden = false;
  const r = popover.getBoundingClientRect();
  popover.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + 'px';
  popover.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + 'px';
}
/** items: {label, icon, kbd, danger, run, sep, disabled} */
function openMenu(items, x, y) {
  popover.className = 'popover menu';
  popover.innerHTML = items.map((it, i) => it.sep ? '<div class="menu-sep"></div>'
    : `<button class="menu-item ${it.danger ? 'danger' : ''}" data-i="${i}" ${it.disabled ? 'disabled' : ''}>${it.icon ? icon(it.icon, 15) : '<span class="ic-pad"></span>'}<span class="mi-label">${esc(it.label)}</span>${it.kbd ? `<kbd>${esc(it.kbd)}</kbd>` : ''}</button>`).join('');
  popover.onclick = (e) => {
    const b = e.target.closest('.menu-item');
    if (!b || b.disabled) return;
    const it = items[b.dataset.i];
    closePopover();
    it.run();
  };
  placePopover(x, y);
}
function openColorMenu(ids, x, y) {
  const cur = colorOf(S.cards.get(ids[0])?.color);
  popover.className = 'popover';
  popover.innerHTML = `<div class="swatches">${CARD_COLORS.map((k) => `<button data-color="${k}" class="sw ${k === cur ? 'cur' : ''}" title="${k}"></button>`).join('')}</div>`;
  popover.onclick = async (e) => {
    const color = e.target.dataset.color;
    if (!color) return;
    closePopover();
    await safe(() => api.card.updateMany(ids.map((id) => ({ id, color }))));
    ids.forEach((id) => { const c = S.cards.get(id); if (c) { c.color = color; updateCardEl(c); } });
  };
  placePopover(x, y);
}
function openMoveMenu(ids, x, y) {
  const others = S.workspaces.filter((w) => w.id !== S.wsId);
  const items = others.map((w) => ({ label: w.name, icon: 'layers', run: () => moveCards(ids, w.id) }));
  items.push({ sep: true }, { label: 'New workspace…', icon: 'plus', run: async () => {
    const name = await askText('Move to a new workspace');
    if (!name) return;
    const ws = await safe(() => api.ws.create(name));
    if (ws) { S.workspaces.push({ ...ws, card_count: 0 }); moveCards(ids, ws.id); }
  } });
  openMenu(items, x, y);
}
async function moveCards(ids, wsId) {
  const list = await safe(() => api.card.move(ids, wsId));
  if (!list) return;
  S.workspaces = list;
  ids.forEach((id) => { S.cards.delete(id); cardEls.get(id)?.remove(); cardEls.delete(id); S.selected.delete(id); });
  S.edges = S.edges.filter((e) => !ids.includes(e.source) && !ids.includes(e.target));
  renderEdges(); renderWorkspaces(); renderHistory(); renderSelectionPanel(); updateEmpty();
  toast(`Moved ${ids.length > 1 ? ids.length + ' cards' : 'card'} to ${list.find((w) => w.id === wsId)?.name}`, 'ok');
}
document.addEventListener('pointerdown', (e) => { if (!popover.contains(e.target)) closePopover(); }, true);

function cardMenu(id, x, y) {
  const c = S.cards.get(id);
  const ids = selectedOr(id);
  const multi = ids.length > 1;
  openMenu([
    { label: 'Copy', icon: 'copy', kbd: 'Ctrl C', run: () => copyCard(id) },
    ...(c.type === 'url' ? [{ label: 'Open link', icon: 'external-link', run: () => openLink(c) }] : []),
    { label: 'Expand', icon: 'maximize-2', kbd: 'Space', run: () => openViewer(id) },
    { label: S.pinned.has(id) ? 'Bring pinned window forward' : 'Pin above other apps', icon: 'pin', kbd: 'P', run: () => pinCard(id) },
    { sep: true },
    { label: 'Rename', icon: 'pencil', kbd: 'R', run: () => startTitleEdit(id) },
    { label: 'Colour', icon: 'palette', run: () => openColorMenu(ids, x, y) },
    { label: 'Connect to…', icon: 'link-2', kbd: 'L', run: () => startLinkMode(id) },
    { label: multi ? `Group ${ids.length} cards into a collection` : 'Add to new collection', icon: 'square-dashed', kbd: 'G', run: () => groupIntoCollection(ids) },
    { label: 'Move to workspace', icon: 'folder-input', kbd: 'M', run: () => openMoveMenu(ids, x, y) },
    { sep: true },
    { label: 'Find related', icon: 'waypoints', run: () => { setSelection([id]); openAi(); findRelated(); } },
    { label: multi ? `Summarise ${ids.length} cards` : 'Summarise', icon: 'sparkles', run: () => { setSelection(ids); openAi(); runAi('summarize'); } },
    { sep: true },
    { label: multi ? `Delete ${ids.length} cards` : 'Delete', icon: 'trash-2', kbd: 'Del', danger: true, run: () => deleteCards(ids) },
  ], x, y);
}

// ---------------------------------------------------------------- edges
function anchor(c, toward) {
  const cx = c.x + c.w / 2, cy = c.y + c.h / 2;
  const dx = toward.x - cx, dy = toward.y - cy;
  if (Math.abs(dx) / c.w > Math.abs(dy) / c.h) return { x: dx > 0 ? c.x + c.w : c.x, y: cy, dir: [Math.sign(dx), 0] };
  return { x: cx, y: dy > 0 ? c.y + c.h : c.y, dir: [0, Math.sign(dy)] };
}
function edgePath(a, b) {
  const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const p = anchor(a, cb), q = anchor(b, ca);
  const d = Math.max(30, Math.hypot(q.x - p.x, q.y - p.y) * 0.32);
  return { d: `M${p.x},${p.y} C${p.x + p.dir[0] * d},${p.y + p.dir[1] * d} ${q.x + q.dir[0] * d},${q.y + q.dir[1] * d} ${q.x},${q.y}`, mid: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 } };
}
const SVGNS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs) {
  const el = document.createElementNS(SVGNS, tag);
  Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
  return el;
}

function renderEdges() {
  edgeLayer.innerHTML = '';
  suggestLayer.innerHTML = '';
  for (const e of S.edges) {
    const a = S.cards.get(e.source), b = S.cards.get(e.target);
    if (!a || !b) continue;
    const { d } = edgePath(a, b);
    const g = svg('g', { class: 'edge-group' });
    const title = svg('title', {});
    title.textContent = 'Click to remove connection';
    g.append(title, svg('path', { d, class: 'edge-hit' }), svg('path', { d, class: 'edge' + (freshEdges.has(e.id) ? ' fresh' : '') }));
    g.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (await safe(() => api.edge.remove(e.id))) {
        S.edges = S.edges.filter((x) => x.id !== e.id);
        renderEdges();
        toast('Connection removed');
      }
    });
    edgeLayer.appendChild(g);
  }
  if (!S.showSuggest) return;
  for (const s of S.suggestions) {
    const a = S.cards.get(s.source), b = S.cards.get(s.target);
    if (!a || !b) continue;
    const { d, mid } = edgePath(a, b);
    const g = svg('g', { class: 'suggest-group' });
    const title = svg('title', {});
    title.textContent = `${Math.round(s.score * 100)}% similar — click to connect`;
    const label = svg('text', { x: mid.x, y: mid.y - 6, 'text-anchor': 'middle' });
    label.textContent = Math.round(s.score * 100) + '%';
    g.append(title, svg('path', { d, class: 'edge-hit' }), svg('path', { d, class: 'suggest' }), label);
    g.addEventListener('click', (ev) => { ev.stopPropagation(); connect(s.source, s.target); });
    suggestLayer.appendChild(g);
  }
}

function addEdgesLocal(edges) {
  let n = 0;
  for (const edge of edges) {
    if (S.edges.find((e) => e.id === edge.id)) continue;
    S.edges.push(edge);
    freshEdges.add(edge.id);
    setTimeout(() => freshEdges.delete(edge.id), 1200);
    S.suggestions = S.suggestions.filter((x) => !(x.source === edge.source && x.target === edge.target));
    n++;
  }
  renderEdges();
  return n;
}
async function connect(a, b) {
  const edge = await safe(() => api.edge.add(a, b));
  if (!edge) return;
  addEdgesLocal([edge]);
  flashCard(a);
  flashCard(b);
}
async function refreshSuggestions() {
  if (!S.showSuggest) return;
  const res = await safe(() => api.semantic.suggest(S.wsId));
  if (res) { S.suggestions = res; renderEdges(); }
}

function startLinkMode(id) {
  S.linkFrom = id;
  canvas.classList.add('linking');
  $('#linkModeBar').hidden = false;
  cardEls.get(id)?.classList.add('link-source');
}
function endLinkMode() {
  if (S.linkFrom) cardEls.get(S.linkFrom)?.classList.remove('link-source');
  S.linkFrom = null;
  canvas.classList.remove('linking');
  $('#linkModeBar').hidden = true;
  tempEdge.setAttribute('d', '');
}
$('#cancelLink').onclick = endLinkMode;

// ---------------------------------------------------------------- collections
function renderCollections() {
  collLayer.innerHTML = '';
  collEls.clear();
  for (const col of S.collections.values()) {
    const el = document.createElement('div');
    el.className = 'collection';
    el.dataset.id = col.id;
    el.dataset.color = COLL_COLORS.includes(col.color) ? col.color : 'sage';
    el.innerHTML = `<div class="coll-head"><span class="coll-name"></span><span class="coll-count"></span><button class="coll-more" title="Collection options">${icon('ellipsis', 15)}</button></div><div class="coll-resize" title="Resize"></div>`;
    collLayer.appendChild(el);
    collEls.set(col.id, el);
    updateCollEl(col);
  }
}
function updateCollEl(col) {
  const el = collEls.get(col.id);
  if (!el) return;
  Object.assign(el.style, { left: col.x + 'px', top: col.y + 'px', width: col.w + 'px', height: col.h + 'px' });
  el.querySelector('.coll-name').textContent = col.name;
  el.querySelector('.coll-count').textContent = membersOf(col).length || '';
}
const centerIn = (c, col) => { const x = c.x + c.w / 2, y = c.y + c.h / 2; return x > col.x && x < col.x + col.w && y > col.y && y < col.y + col.h; };
function membersOf(col) {
  return [...S.cards.values()].filter((c) => centerIn(c, col)).map((c) => c.id);
}
function collectionAt(card) {
  let best = null;
  for (const col of S.collections.values()) if (centerIn(card, col) && (!best || col.w * col.h < best.w * best.h)) best = col;
  return best;
}
/** Grow a collection so it fully contains the given card. */
function growToFit(col, card) {
  const pad = 24, head = 48;
  const x = Math.min(col.x, card.x - pad), y = Math.min(col.y, card.y - head);
  const r = Math.max(col.x + col.w, card.x + card.w + pad), b = Math.max(col.y + col.h, card.y + card.h + pad);
  if (x === col.x && y === col.y && r === col.x + col.w && b === col.y + col.h) return false;
  Object.assign(col, { x, y, w: r - x, h: b - y });
  updateCollEl(col);
  return true;
}

async function createCollectionAtView() {
  const name = await askText('Name this collection');
  if (!name) return;
  const r = canvas.getBoundingClientRect();
  const c = screenToWorld(r.left + r.width / 2, r.top + r.height / 2);
  const col = await safe(() => api.collection.create({ name, x: Math.round(c.x - 320), y: Math.round(c.y - 210), w: 640, h: 420 }));
  if (col) { S.collections.set(col.id, col); renderCollections(); updateEmpty(); toast('Drag cards into the collection to group them'); }
}
async function groupIntoCollection(ids) {
  if (!ids.length) return createCollectionAtView();
  const name = await askText('Name this collection');
  if (!name) return;
  const col = await safe(() => api.collection.create({ name, cardIds: ids }));
  if (col) { S.collections.set(col.id, col); renderCollections(); toast(`Collection “${name}” created`, 'ok'); }
}
function collectionMenu(col, x, y) {
  openMenu([
    { label: 'Rename', icon: 'pencil', run: async () => {
      const name = await askText('Rename collection', col.name);
      if (!name) return;
      const u = await safe(() => api.collection.update(col.id, { name }));
      if (u) { Object.assign(col, u); updateCollEl(col); }
    } },
    { label: 'Select cards inside', icon: 'square-dashed', run: () => setSelection(membersOf(col)) },
    { label: 'Fit to view', icon: 'scan', run: () => fitTo({ minX: col.x, minY: col.y, maxX: col.x + col.w, maxY: col.y + col.h }, 1.2) },
    { label: 'Colour', icon: 'palette', run: () => {
      popover.className = 'popover';
      popover.innerHTML = `<div class="swatches">${COLL_COLORS.map((k) => `<button data-color="${k}" class="sw coll ${k === col.color ? 'cur' : ''}" title="${k}"></button>`).join('')}</div>`;
      popover.onclick = async (e) => {
        const color = e.target.dataset.color;
        if (!color) return;
        closePopover();
        const u = await safe(() => api.collection.update(col.id, { color }));
        if (u) { Object.assign(col, u); renderCollections(); }
      };
      placePopover(x, y);
    } },
    { sep: true },
    { label: 'Remove collection (keep cards)', icon: 'trash-2', danger: true, run: async () => {
      if (await safe(() => api.collection.remove(col.id))) { S.collections.delete(col.id); renderCollections(); updateEmpty(); }
    } },
  ], x, y);
}

// ---------------------------------------------------------------- pointer interactions
let gesture = null;
let spaceDown = false;

canvas.addEventListener('pointerdown', (e) => {
  if (e.button === 2) return;
  canvas.focus({ preventScroll: true });
  const cardEl = e.target.closest('.card');
  const collHead = e.target.closest('.coll-head');
  const collResize = e.target.closest('.coll-resize');

  // Pan: middle button, space+drag, or empty canvas
  if (e.button === 1 || spaceDown || (!cardEl && !collHead && !collResize && !e.shiftKey)) {
    if (S.linkFrom && !cardEl && e.button === 0) { endLinkMode(); return; }
    gesture = { type: 'pan', sx: e.clientX, sy: e.clientY, vx: S.view.x, vy: S.view.y, moved: false };
    canvas.classList.add('panning');
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }
  if (!cardEl && !collHead && !collResize && e.shiftKey) {
    const p = screenToWorld(e.clientX, e.clientY);
    gesture = { type: 'marquee', sx: e.clientX, sy: e.clientY, wx: p.x, wy: p.y, base: new Set(S.selected) };
    canvas.setPointerCapture(e.pointerId);
    return;
  }
  if (collResize) {
    const col = S.collections.get(Number(collResize.parentNode.dataset.id));
    gesture = { type: 'coll-resize', col, sx: e.clientX, sy: e.clientY, w: col.w, h: col.h };
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }
  if (collHead) {
    if (e.target.closest('.coll-more')) return;
    const col = S.collections.get(Number(collHead.parentNode.dataset.id));
    const members = membersOf(col);
    gesture = { type: 'coll', col, sx: e.clientX, sy: e.clientY, cx: col.x, cy: col.y, moved: false,
      starts: members.map((id) => ({ id, x: S.cards.get(id).x, y: S.cards.get(id).y })) };
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }

  const id = Number(cardEl.dataset.id);
  const card = S.cards.get(id);
  const actBtn = e.target.closest('[data-act]');
  if (e.target.closest('.card-title.editing')) return;
  bringToFront(id);

  if (S.linkFrom) {
    if (id !== S.linkFrom) connect(S.linkFrom, id);
    endLinkMode();
    e.preventDefault();
    return;
  }
  if (actBtn?.dataset.act === 'connect') {
    gesture = { type: 'link', from: id, sx: e.clientX, sy: e.clientY, moved: false };
  } else if (actBtn) {
    gesture = { type: 'action', act: actBtn.dataset.act, id };
  } else if (e.target.classList.contains('resize-handle')) {
    gesture = { type: 'resize', id, sx: e.clientX, sy: e.clientY, w: card.w, h: card.h };
  } else {
    const group = S.selected.has(id) && !e.shiftKey && !e.ctrlKey ? [...S.selected] : [id];
    gesture = {
      type: 'card', id, sx: e.clientX, sy: e.clientY, moved: false,
      shift: e.shiftKey || e.ctrlKey || e.metaKey,
      starts: group.map((gid) => ({ id: gid, x: S.cards.get(gid).x, y: S.cards.get(gid).y })),
    };
  }
  canvas.setPointerCapture(e.pointerId);
  e.preventDefault();
});

let rafPending = false;
function scheduleEdges() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; renderEdges(); });
}
let dropTarget = null;
function setDropTarget(col) {
  if (dropTarget === col) return;
  if (dropTarget) collEls.get(dropTarget.id)?.classList.remove('drop');
  dropTarget = col;
  if (col) collEls.get(col.id)?.classList.add('drop');
}

canvas.addEventListener('pointermove', (e) => {
  if (S.linkFrom && !gesture) {
    const a = S.cards.get(S.linkFrom);
    if (a) { const p = screenToWorld(e.clientX, e.clientY); const s0 = anchor(a, p); tempEdge.setAttribute('d', `M${s0.x},${s0.y} L${p.x},${p.y}`); }
  }
  if (!gesture) return;
  const z = S.view.zoom;
  const moved = Math.hypot(e.clientX - gesture.sx, e.clientY - gesture.sy) > 4;
  if (gesture.type === 'pan') {
    if (moved) gesture.moved = true;
    S.view.x = gesture.vx + (e.clientX - gesture.sx);
    S.view.y = gesture.vy + (e.clientY - gesture.sy);
    applyView();
  } else if (gesture.type === 'marquee') {
    const p = screenToWorld(e.clientX, e.clientY);
    const box = { x: Math.min(p.x, gesture.wx), y: Math.min(p.y, gesture.wy), w: Math.abs(p.x - gesture.wx), h: Math.abs(p.y - gesture.wy) };
    const r = canvas.getBoundingClientRect();
    Object.assign($('#marquee').style, { left: Math.min(e.clientX, gesture.sx) - r.left + 'px', top: Math.min(e.clientY, gesture.sy) - r.top + 'px', width: Math.abs(e.clientX - gesture.sx) + 'px', height: Math.abs(e.clientY - gesture.sy) + 'px' });
    $('#marquee').hidden = false;
    const hit = [...S.cards.values()].filter((c) => overlaps(c, box, 0)).map((c) => c.id);
    setSelection([...gesture.base, ...hit]);
  } else if (gesture.type === 'card') {
    if (!gesture.moved && !moved) return;
    if (!gesture.moved) gesture.starts.forEach((s) => cardEls.get(s.id)?.classList.add('dragging'));
    gesture.moved = true;
    const dx = (e.clientX - gesture.sx) / z, dy = (e.clientY - gesture.sy) / z;
    gesture.starts.forEach((s) => {
      const c = S.cards.get(s.id);
      c.x = Math.round(s.x + dx);
      c.y = Math.round(s.y + dy);
      const el = cardEls.get(s.id);
      el.style.left = c.x + 'px';
      el.style.top = c.y + 'px';
    });
    setDropTarget(collectionAt(S.cards.get(gesture.id)));
    scheduleEdges();
  } else if (gesture.type === 'coll') {
    if (!gesture.moved && !moved) return;
    gesture.moved = true;
    const dx = Math.round((e.clientX - gesture.sx) / z), dy = Math.round((e.clientY - gesture.sy) / z);
    gesture.col.x = gesture.cx + dx;
    gesture.col.y = gesture.cy + dy;
    updateCollEl(gesture.col);
    gesture.starts.forEach((s) => { const c = S.cards.get(s.id); c.x = s.x + dx; c.y = s.y + dy; updateCardEl(c); });
    scheduleEdges();
  } else if (gesture.type === 'coll-resize') {
    gesture.col.w = Math.round(Math.max(220, gesture.w + (e.clientX - gesture.sx) / z));
    gesture.col.h = Math.round(Math.max(140, gesture.h + (e.clientY - gesture.sy) / z));
    updateCollEl(gesture.col);
  } else if (gesture.type === 'resize') {
    const c = S.cards.get(gesture.id);
    c.w = Math.round(Math.max(180, gesture.w + (e.clientX - gesture.sx) / z));
    c.h = Math.round(Math.max(88, gesture.h + (e.clientY - gesture.sy) / z));
    updateCardEl(c);
    scheduleEdges();
  } else if (gesture.type === 'link') {
    if (moved) gesture.moved = true;
    const a = S.cards.get(gesture.from);
    const p = screenToWorld(e.clientX, e.clientY);
    const s0 = anchor(a, p);
    tempEdge.setAttribute('d', `M${s0.x},${s0.y} L${p.x},${p.y}`);
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.card');
    cardEls.forEach((el) => el.classList.toggle('link-target', el === over && Number(el.dataset.id) !== gesture.from));
  }
});

async function endGesture(e) {
  const g = gesture;
  gesture = null;
  canvas.classList.remove('panning');
  $('#marquee').hidden = true;
  if (!g) return;
  if (g.type === 'pan') {
    if (!g.moved && e.button === 0) setSelection([]);
  } else if (g.type === 'action') {
    runCardAction(g.act, g.id, e);
  } else if (g.type === 'card') {
    g.starts.forEach((s) => cardEls.get(s.id)?.classList.remove('dragging'));
    const target = dropTarget;
    setDropTarget(null);
    if (g.moved) {
      const moving = new Set(g.starts.map((s) => s.id));
      // Collision-aware drop: nudge the dragged cards out of any overlap.
      const lead = S.cards.get(g.id);
      const free = nearestFree(lead, lead.x, lead.y, moving);
      const ndx = free.x - lead.x, ndy = free.y - lead.y;
      if (ndx || ndy) g.starts.forEach((s) => { const c = S.cards.get(s.id); c.x += ndx; c.y += ndy; animateCard(c); });
      const patches = g.starts.map((s) => ({ id: s.id, x: S.cards.get(s.id).x, y: S.cards.get(s.id).y }));
      await safe(() => api.card.updateMany(patches));
      if (target) {
        let grew = false;
        g.starts.forEach((s) => { grew = growToFit(target, S.cards.get(s.id)) || grew; });
        if (grew) await safe(() => api.collection.update(target.id, { x: target.x, y: target.y, w: target.w, h: target.h }));
      }
      S.collections.forEach(updateCollEl);
      scheduleEdges();
    } else if (g.shift) {
      toggleSelect(g.id);
    } else {
      setSelection([g.id]);
      const c = S.cards.get(g.id);
      if (c.type === 'url' && e.target.closest('[data-act="open"]')) openLink(c);
      else if (e.target.closest('[data-act="copy"]')) copyCard(g.id);
      else copyCard(g.id);
    }
  } else if (g.type === 'coll') {
    if (g.moved) {
      await safe(() => api.collection.update(g.col.id, { x: g.col.x, y: g.col.y }));
      if (g.starts.length) await safe(() => api.card.updateMany(g.starts.map((s) => ({ id: s.id, x: S.cards.get(s.id).x, y: S.cards.get(s.id).y }))));
    } else {
      setSelection(membersOf(g.col));
    }
  } else if (g.type === 'coll-resize') {
    await safe(() => api.collection.update(g.col.id, { w: g.col.w, h: g.col.h }));
    S.collections.forEach(updateCollEl);
  } else if (g.type === 'resize') {
    const c = S.cards.get(g.id);
    await safe(() => api.card.update(c.id, { w: c.w, h: c.h }));
  } else if (g.type === 'link') {
    tempEdge.setAttribute('d', '');
    cardEls.forEach((el) => el.classList.remove('link-target'));
    if (!g.moved) { startLinkMode(g.from); return; }
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.card');
    const to = over ? Number(over.dataset.id) : null;
    if (to && to !== g.from) connect(g.from, to);
  }
}
canvas.addEventListener('pointerup', endGesture);
canvas.addEventListener('pointercancel', () => { gesture = null; canvas.classList.remove('panning'); $('#marquee').hidden = true; });

function animateCard(c) {
  const el = cardEls.get(c.id);
  if (!el) return;
  el.classList.add('settling');
  updateCardEl(c);
  setTimeout(() => el.classList.remove('settling'), 260);
}

function runCardAction(act, id, e) {
  const ids = selectedOr(id);
  const r = e?.target?.getBoundingClientRect?.() || { left: e.clientX, bottom: e.clientY };
  if (act === 'copy') copyCard(id);
  else if (act === 'pin') pinCard(id);
  else if (act === 'move') openMoveMenu(ids, r.left, r.bottom + 6);
  else if (act === 'expand') openViewer(id);
  else if (act === 'delete') deleteCards(ids);
  else if (act === 'open') openLink(S.cards.get(id));
}

canvas.addEventListener('dblclick', (e) => {
  const cardEl = e.target.closest('.card');
  if (cardEl && e.target.closest('.card-title')) { startTitleEdit(Number(cardEl.dataset.id)); return; }
  if (cardEl && !e.target.closest('.card-actions')) { openViewer(Number(cardEl.dataset.id)); return; }
  const collName = e.target.closest('.coll-name');
  if (collName) collectionMenu(S.collections.get(Number(collName.closest('.collection').dataset.id)), e.clientX, e.clientY);
});

canvas.addEventListener('click', (e) => {
  const more = e.target.closest('.coll-more');
  if (more) {
    const r = more.getBoundingClientRect();
    collectionMenu(S.collections.get(Number(more.closest('.collection').dataset.id)), r.left, r.bottom + 4);
  }
});

canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const cardEl = e.target.closest('.card');
  if (cardEl) {
    const id = Number(cardEl.dataset.id);
    if (!S.selected.has(id)) setSelection([id]);
    cardMenu(id, e.clientX, e.clientY);
    return;
  }
  const coll = e.target.closest('.collection');
  if (coll) return collectionMenu(S.collections.get(Number(coll.dataset.id)), e.clientX, e.clientY);
  const p = screenToWorld(e.clientX, e.clientY);
  openMenu([
    { label: 'New note here', icon: 'pen-line', kbd: 'N', run: openNote },
    { label: 'New collection here', icon: 'square-dashed', run: async () => {
      const name = await askText('Name this collection');
      if (!name) return;
      const col = await safe(() => api.collection.create({ name, x: Math.round(p.x), y: Math.round(p.y), w: 600, h: 400 }));
      if (col) { S.collections.set(col.id, col); renderCollections(); updateEmpty(); }
    } },
    { sep: true },
    { label: 'Fit everything', icon: 'scan', kbd: 'Ctrl 0', run: fitAll },
    { label: 'Select all', icon: 'square-dashed', kbd: 'Ctrl A', run: () => setSelection([...S.cards.keys()]) },
  ], e.clientX, e.clientY);
});

// Scroll pans; Ctrl/pinch zooms (like Figma and Milanote).
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) {
    zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0045));
  } else {
    const k = e.deltaMode === 1 ? 32 : 1;
    S.view.x -= (e.shiftKey ? e.deltaY : e.deltaX) * k;
    S.view.y -= (e.shiftKey ? 0 : e.deltaY) * k;
    applyView();
  }
}, { passive: false });

// ---------------------------------------------------------------- keyboard
document.addEventListener('keydown', (e) => {
  const typing = e.target.closest('input, textarea, select, [contenteditable="plaintext-only"], [contenteditable="true"]');
  if (e.key === 'Escape') {
    closePopover();
    if (!$('#viewer').hidden) { $('#viewer').hidden = true; return; }
    closeModals();
    if (S.linkFrom) return endLinkMode();
    if (!typing) setSelection([]);
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#searchInput').focus(); $('#searchInput').select(); return; }
  if (typing || !$('#noteDialog').hidden || !$('#promptDialog').hidden) return;
  if (e.key === ' ' && !e.repeat) {
    if (S.selected.size === 1) { e.preventDefault(); openViewer([...S.selected][0]); return; }
    spaceDown = true; canvas.classList.add('space'); e.preventDefault(); return;
  }
  const one = S.selected.size === 1 ? [...S.selected][0] : null;
  const k = e.key.toLowerCase();
  if (e.key === 'Delete' || e.key === 'Backspace') deleteCards(S.selected);
  else if (e.ctrlKey && k === 'a') { e.preventDefault(); setSelection([...S.cards.keys()]); }
  else if (e.ctrlKey && e.key === '0') { e.preventDefault(); fitAll(); }
  else if (e.ctrlKey && (e.key === '=' || e.key === '+')) { e.preventDefault(); zoomCenter(1.2); }
  else if (e.ctrlKey && e.key === '-') { e.preventDefault(); zoomCenter(1 / 1.2); }
  else if (e.ctrlKey && k === 'c' && one) { e.preventDefault(); copyCard(one); }
  else if (e.ctrlKey) return;
  else if (k === 'n') { e.preventDefault(); openNote(); }
  else if (k === 'p' && one) pinCard(one);
  else if (k === 'r' && one) { e.preventDefault(); startTitleEdit(one); }
  else if (k === 'e' && one) openViewer(one);
  else if (k === 'g') groupIntoCollection([...S.selected]);
  else if (k === 'm' && S.selected.size) { const el = cardEls.get([...S.selected][0]); const r = el.getBoundingClientRect(); openMoveMenu([...S.selected], r.left, r.top); }
  else if (k === 'l') {
    if (S.selected.size === 2) { const [a, b] = [...S.selected]; connect(a, b); }
    else if (one) startLinkMode(one);
  }
});
document.addEventListener('keyup', (e) => { if (e.key === ' ') { spaceDown = false; canvas.classList.remove('space'); } });

// ---------------------------------------------------------------- modals
function closeModals() {
  $('#noteDialog').hidden = true;
  $('#promptDialog').hidden = true;
}
function openNote() {
  $('#noteDialog').hidden = false;
  $('#noteText').value = '';
  setTimeout(() => $('#noteText').focus(), 20);
}
$('#newNote').onclick = openNote;
$('#noteCancel').onclick = closeModals;
$('#noteSave').onclick = async () => {
  const card = await safe(() => api.card.createNote($('#noteText').value));
  if (!card) return;
  closeModals();
  if (S.cards.has(card.id)) { flashCard(card.id); toast('That note is already on this board'); return; }
  addCardLocal(card);
  addEdgesLocal(card.edges || []);
};
$('#noteText').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) $('#noteSave').click(); });

function askText(title, initial = '') {
  return new Promise((resolve) => {
    const dlg = $('#promptDialog'), input = $('#promptInput');
    $('#promptTitle').textContent = title;
    input.value = initial;
    dlg.hidden = false;
    setTimeout(() => { input.focus(); input.select(); }, 20);
    const done = (v) => {
      dlg.hidden = true;
      $('#promptOk').onclick = $('#promptCancel').onclick = input.onkeydown = null;
      resolve(v);
    };
    $('#promptOk').onclick = () => done(input.value.trim() || null);
    $('#promptCancel').onclick = () => done(null);
    input.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') done(input.value.trim() || null); if (e.key === 'Escape') done(null); };
  });
}

// ---------------------------------------------------------------- workspaces
function renderWorkspaces() {
  const cur = S.workspaces.find((w) => w.id === S.wsId);
  $('#wsName').textContent = cur ? cur.name : 'Workspace';
  const list = $('#wsList');
  list.innerHTML = '';
  S.workspaces.forEach((w) => {
    const row = document.createElement('button');
    row.className = 'row ws-row' + (w.id === S.wsId ? ' active' : '');
    row.innerHTML = `${icon(w.id === S.wsId ? 'layers' : 'layers', 15)}<span class="row-title">${esc(w.name)}</span><span class="row-meta">${w.card_count}</span>`;
    row.title = 'Double-click to rename · Right-click for options';
    row.onclick = () => switchWorkspace(w.id);
    row.ondblclick = () => renameWorkspace(w);
    row.oncontextmenu = (e) => { e.preventDefault(); wsMenu(w, e.clientX, e.clientY); };
    list.appendChild(row);
  });
}
function wsMenu(w, x, y) {
  openMenu([
    { label: 'Open', icon: 'layers', run: () => switchWorkspace(w.id) },
    { label: 'Rename', icon: 'pencil', run: () => renameWorkspace(w) },
    { sep: true },
    { label: 'Delete workspace', icon: 'trash-2', danger: true, disabled: S.workspaces.length <= 1, run: () => deleteWorkspace(w) },
  ], x, y);
}
function adjustWsCount(delta, wsId = S.wsId) {
  const w = S.workspaces.find((x) => x.id === wsId);
  if (w) { w.card_count = Math.max(0, w.card_count + delta); renderWorkspaces(); }
}
async function renameWorkspace(w) {
  const name = await askText('Rename workspace', w.name);
  if (!name) return;
  const list = await safe(() => api.ws.rename(w.id, name));
  if (list) { S.workspaces = list; renderWorkspaces(); }
}
async function deleteWorkspace(w) {
  if (!confirm(`Delete “${w.name}” and its ${w.card_count} cards? This cannot be undone.`)) return;
  const res = await safe(() => api.ws.remove(w.id));
  if (!res) return;
  S.workspaces = res.workspaces;
  if (w.id === S.wsId || res.activeWorkspaceId !== S.wsId) await switchWorkspace(res.activeWorkspaceId, true);
  else renderWorkspaces();
}
async function newWorkspace() {
  const name = await askText('New workspace');
  if (!name) return;
  const ws = await safe(() => api.ws.create(name));
  if (!ws) return;
  S.workspaces.push({ ...ws, card_count: 0 });
  switchWorkspace(ws.id);
}
$('#addWs').onclick = newWorkspace;
$('#addWsSide').onclick = newWorkspace;
$('#wsSwitch').onclick = () => {
  const r = $('#wsSwitch').getBoundingClientRect();
  openMenu([
    ...S.workspaces.map((w) => ({ label: `${w.name}  ·  ${w.card_count}`, icon: w.id === S.wsId ? 'check' : 'layers', run: () => switchWorkspace(w.id) })),
    { sep: true },
    { label: 'New workspace…', icon: 'plus', run: newWorkspace },
  ], r.left, r.bottom + 6);
};

function loadWorkspace(payload) {
  endLinkMode();
  S.wsId = payload.workspace.id;
  S.cards = new Map(payload.cards.map((c) => [c.id, c]));
  S.edges = payload.edges;
  S.collections = new Map((payload.collections || []).map((c) => [c.id, c]));
  S.suggestions = [];
  S.selected = new Set();
  const w = payload.workspace;
  if (w.view_zoom && (w.view_x || w.view_y)) S.view = { x: w.view_x, y: w.view_y, zoom: w.view_zoom };
  else { S.view = { x: 0, y: 0, zoom: 1 }; requestAnimationFrame(fitAll); }
  applyView();
  renderAll();
  renderWorkspaces();
  renderSelectionPanel();
  renderHistory();
  refreshSearch();
  refreshSuggestions();
}
async function switchWorkspace(id, force = false) {
  if (id === S.wsId && !force) return;
  const payload = await safe(() => api.ws.select(id));
  if (payload) loadWorkspace(payload);
}

// ---------------------------------------------------------------- capture & live events
function addCardLocal(card) {
  S.cards.set(card.id, card);
  createCardEl(card);
  bringToFront(card.id);
  flashCard(card.id);
  adjustWsCount(1);
  updateEmpty();
  renderHistory();
  if (!isVisible(card)) centerOn(card);
  debouncedSuggest();
}
const debouncedSuggest = debounce(refreshSuggestions, 1200);

api.on.cardAdded((card) => {
  if (card.workspace_id !== S.wsId || S.cards.has(card.id)) return;
  addCardLocal(card);
});
api.on.cardBumped(({ id }) => {
  const c = S.cards.get(id);
  if (!c) return;
  c.updated_at = Date.now();
  if (!isVisible(c)) centerOn(c);
  flashCard(id);
  renderHistory();
});
api.on.cardFocus(({ id, workspaceId }) => focusCard(id, workspaceId));
api.on.pinState(async ({ id, pinned }) => {
  if (pinned) {
    const c = S.cards.get(id) || await api.card.get(id).catch(() => null);
    if (c) S.pinned.set(id, c);
  } else S.pinned.delete(id);
  const c = S.cards.get(id);
  if (c) updateCardEl(c);
  renderPinned();
});
api.on.toast(({ message, level }) => toast(message, level));
api.on.edgesAdded(({ workspaceId, edges, auto }) => {
  if (workspaceId !== S.wsId) return;
  const n = addEdgesLocal(edges);
  if (n && auto) toast(`Linked to ${n} related card${n > 1 ? 's' : ''}`, 'ok');
});
api.on.semanticStatus(setSemanticStatus);
api.on.semanticUpdated(() => { debouncedSuggest(); if ($('#searchInput').value.trim()) runSearch(); });

function setSemanticStatus({ status, detail }) {
  const el = $('#semanticStatus');
  el.className = 'status ' + status;
  el.querySelector('.txt').textContent = status === 'ready' ? 'Semantic search ready' : status === 'loading' ? 'Loading language model…' : status === 'fallback' ? 'Keyword search (model unavailable)' : 'Starting…';
  el.title = detail;
}

const captureBtn = $('#captureToggle');
function renderCapture() {
  captureBtn.classList.toggle('paused', S.capturePaused);
  captureBtn.querySelector('.lbl').textContent = S.capturePaused ? 'Paused' : 'Capturing';
}
captureBtn.onclick = async () => {
  const p = await safe(() => api.capture.setPaused(!S.capturePaused));
  if (p !== undefined) { S.capturePaused = p; renderCapture(); toast(p ? 'Clipboard capture paused' : 'Clipboard capture resumed'); }
};

$('#fit').onclick = fitAll;
$('#zoomIn').onclick = () => zoomCenter(1.2);
$('#zoomOut').onclick = () => zoomCenter(1 / 1.2);
$('#zoomLabel').onclick = () => zoomCenter(1 / S.view.zoom);
$('#newCollection').onclick = () => groupIntoCollection([...S.selected]);
$('#suggestToggle').onclick = async () => {
  S.showSuggest = !S.showSuggest;
  $('#suggestToggle').classList.toggle('on', S.showSuggest);
  if (S.showSuggest) {
    await refreshSuggestions();
    toast(S.suggestions.length ? `${S.suggestions.length} suggested connection${S.suggestions.length > 1 ? 's' : ''} — click a dashed line to keep it` : 'No strong similarities to suggest right now');
  } else renderEdges();
};

// ---------------------------------------------------------------- organise (K-Means → collections)
$('#organise').onclick = async () => {
  const btn = $('#organise');
  btn.disabled = true;
  const res = await safe(() => api.semantic.cluster(S.wsId));
  btn.disabled = false;
  if (!res) return;
  cardEls.forEach((el) => el.classList.add('settling-slow'));
  res.cards.forEach((c) => { S.cards.set(c.id, c); updateCardEl(c); });
  S.collections = new Map(res.collections.map((c) => [c.id, c]));
  renderCollections();
  const t0 = performance.now();
  const tick = () => { renderEdges(); if (performance.now() - t0 < 520) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  setTimeout(() => { cardEls.forEach((el) => el.classList.remove('settling-slow')); fitAll(); }, 520);
  toast(`Organised into ${res.groups} collections by similarity`, 'ok');
};

// ---------------------------------------------------------------- sidebar: rows, pinned, history, search
function rowHtml(c, meta = '') {
  return `<span class="row-ic">${icon(typeIcon(c.type), 14)}</span><span class="row-title">${esc(autoTitle(c))}</span><span class="row-meta">${meta}</span>`;
}
function renderPinned() {
  const list = $('#pinList');
  list.innerHTML = '';
  if (!S.pinned.size) { list.innerHTML = '<div class="row-empty">Pin a card (P) to float it above other apps.</div>'; return; }
  for (const c of S.pinned.values()) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = rowHtml(c) + `<button class="row-btn" title="Close floating window">${icon('pin-off', 13)}</button>`;
    row.onclick = (e) => {
      if (e.target.closest('.row-btn')) return safe(() => api.pin.close(c.id));
      safe(() => api.pin.open(c.id));
    };
    list.appendChild(row);
  }
}
function renderHistory() {
  const list = $('#historyList');
  const cards = [...S.cards.values()].sort((a, b) => b.updated_at - a.updated_at);
  $('#historyCount').textContent = cards.length || '';
  list.innerHTML = '';
  if (!cards.length) { list.innerHTML = '<div class="row-empty">Nothing copied to this board yet.</div>'; return; }
  cards.slice(0, 80).forEach((c) => {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = rowHtml(c, relTime(c.updated_at)) + `<button class="row-btn" title="Copy">${icon('copy', 13)}</button>`;
    row.title = CV.preview(c);
    row.onclick = (e) => { if (e.target.closest('.row-btn')) return copyCard(c.id); focusCard(c.id); };
    row.ondblclick = () => copyCard(c.id);
    list.appendChild(row);
  });
}
$('#historyToggle').onclick = () => {
  S.historyOpen = !S.historyOpen;
  $('#secHistory').classList.toggle('closed', !S.historyOpen);
};

$$('#scope button').forEach((b) => {
  b.onclick = () => {
    $$('#scope button').forEach((x) => x.classList.toggle('active', x === b));
    S.scope = b.dataset.scope;
    refreshSearch();
  };
});
$('#searchInput').addEventListener('input', debounce(() => refreshSearch(), 200));
$('#searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('#resultList .row')?.click();
  if (e.key === 'Escape') { e.target.value = ''; refreshSearch(); e.target.blur(); }
});
function refreshSearch() {
  const q = $('#searchInput').value.trim();
  $('#scope').classList.toggle('show', !!q);
  $('#secResults').hidden = !q;
  ['#secWorkspaces', '#secPinned', '#secHistory'].forEach((s) => { $(s).hidden = !!q; });
  if (q) runSearch();
}
let searchSeq = 0;
async function runSearch() {
  const q = $('#searchInput').value.trim();
  if (!q) return;
  const seq = ++searchSeq;
  const results = await safe(() => api.semantic.search(q, S.scope));
  if (seq !== searchSeq || !results) return;
  $('#resultsLabel').textContent = `${results.length} result${results.length === 1 ? '' : 's'}`;
  const list = $('#resultList');
  list.innerHTML = results.length ? '' : '<div class="row-empty">No matches. Search understands meaning, so try describing what you copied.</div>';
  results.forEach((r) => {
    const row = document.createElement('div');
    row.className = 'row result';
    const meta = S.scope === 'all' ? esc(r.workspaceName) : r.literal ? 'match' : r.sem !== null ? 'similar' : '';
    row.innerHTML = rowHtml(r.card, meta) + `<button class="row-btn" title="Copy">${icon('copy', 13)}</button>`;
    row.title = CV.preview(r.card);
    row.onclick = (e) => { if (e.target.closest('.row-btn')) return copyCard(r.card.id); focusCard(r.card.id, r.card.workspace_id); };
    list.appendChild(row);
  });
}

async function focusCard(id, wsId) {
  if (wsId && wsId !== S.wsId) await switchWorkspace(wsId);
  const c = S.cards.get(id);
  if (!c) return;
  centerOn(c);
  setSelection([id]);
  setTimeout(() => flashCard(id), 260);
}

// ---------------------------------------------------------------- assistant
const aiPanel = $('#aiPanel');
function openAi() {
  if (!aiPanel.hidden) return;
  aiPanel.hidden = false;
  $('#aiToggle').classList.add('on');
  loadModels();
}
$('#aiToggle').onclick = () => {
  if (aiPanel.hidden) openAi();
  else { aiPanel.hidden = true; $('#aiToggle').classList.remove('on'); }
};

async function loadModels() {
  const res = await safe(() => api.ai.models());
  const sel = $('#modelSelect');
  sel.innerHTML = '';
  if (!res || !res.available) {
    $('#aiStatus').textContent = (res && res.error) || 'Ollama unavailable';
    sel.innerHTML = '<option>offline</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  $('#aiStatus').textContent = res.models.length ? '' : 'No local models found. Run: ollama pull llama3.2';
  res.models.forEach((m) => { const o = document.createElement('option'); o.value = o.textContent = m; sel.appendChild(o); });
  if (S.aiModel && res.models.includes(S.aiModel)) sel.value = S.aiModel;
  else if (res.models.length) S.aiModel = res.models[0];
}
$('#modelSelect').onchange = (e) => { S.aiModel = e.target.value; api.ai.setModel(S.aiModel).catch(() => {}); };

function renderSelectionPanel() {
  const ids = [...S.selected].filter((id) => S.cards.has(id));
  $('#selCount').textContent = ids.length ? `${ids.length} card${ids.length > 1 ? 's' : ''} selected` : 'Nothing selected — using the whole board';
  const chips = $('#selChips');
  chips.innerHTML = '';
  ids.slice(0, 24).forEach((id) => {
    const c = S.cards.get(id);
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.innerHTML = `${icon(typeIcon(c.type), 12)}<span>${esc(autoTitle(c))}</span>`;
    chip.onclick = () => focusCard(id);
    chips.appendChild(chip);
  });
  $('#aiSummarise').textContent = ids.length ? `Summarise ${ids.length > 1 ? ids.length + ' cards' : 'card'}` : 'Summarise board';
  $('#aiSummarise').disabled = !!ai.reqId || !S.cards.size;
  $('#aiRelated').disabled = !!ai.reqId || ids.length !== 1;
}
$('#clearSel').onclick = () => setSelection([]);

function citeHtml(text) {
  return esc(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\[#(\d+)\]/g, (m, n) => `<span class="cite" data-n="${n}">${n}</span>`);
}
function renderAiText(streaming) {
  if (!ai.el) return;
  ai.el.innerHTML = citeHtml(ai.text) + (streaming ? '<span class="cursor"></span>' : '');
}
function renderSources() {
  const box = $('#aiSources');
  box.innerHTML = ai.sources.length ? '<div class="src-head">Sources</div>' : '';
  ai.sources.forEach((s, i) => {
    const d = document.createElement('button');
    d.className = 'src';
    d.innerHTML = `<b>${i + 1}</b>${icon(typeIcon(s.type), 13)}<span>${esc(s.title || s.preview || 'Image')}</span>`;
    d.onclick = () => focusCard(s.id, s.workspace_id);
    box.appendChild(d);
  });
}
$('#aiOutput').addEventListener('click', (e) => {
  const cite = e.target.closest('.cite');
  if (cite) { const s = ai.sources[Number(cite.dataset.n) - 1]; if (s) focusCard(s.id, s.workspace_id); }
});

function setBusy(busy) {
  const b = $('#askBtn');
  b.innerHTML = icon(busy ? 'square' : 'arrow-up', 16);
  b.title = busy ? 'Stop' : 'Ask (Enter)';
  renderSelectionPanel();
}

async function runAi(mode) {
  if (ai.reqId) return;
  const reqId = 'r' + Date.now();
  ai = { reqId, mode, text: '', sources: [], el: null, ok: false };
  $('#aiFooter').hidden = true;
  const out = $('#aiOutput');
  out.innerHTML = '';
  $('#aiSources').innerHTML = '';
  ai.el = document.createElement('div');
  ai.el.className = 'answer';
  out.appendChild(ai.el);
  renderAiText(true);
  setBusy(true);
  await safe(() => api.ai.run({ reqId, mode, model: S.aiModel, cardIds: [...S.selected], question: $('#askInput').value }));
  if (ai.reqId === reqId) { ai.reqId = null; renderAiText(false); setBusy(false); }
}

api.on.aiEvent((ev) => {
  if (ev.reqId !== ai.reqId) return;
  if (ev.type === 'sources') { ai.sources = ev.cards; renderSources(); }
  else if (ev.type === 'model') {
    const tag = document.createElement('div');
    tag.className = 'model-tag';
    tag.textContent = ev.model + ' · on this device';
    $('#aiOutput').prepend(tag);
  } else if (ev.type === 'token') { ai.text += ev.text; renderAiText(true); $('#aiOutput').scrollTop = 1e9; }
  else if (ev.type === 'error') { ai.text += `\n\n${ev.message}`; renderAiText(false); ai.el.classList.add('err'); }
  else if (ev.type === 'done') {
    if (ev.cancelled) ai.text += ' — stopped';
    if (!ai.text) ai.text = '(no response)';
    ai.ok = !ev.cancelled && !ev.fallback && !!ai.text.trim();
    if (ai.ok && ai.mode === 'summarize') $('#aiFooter').hidden = false;
    ai.reqId = null;
    renderAiText(false);
    setBusy(false);
  }
});

$('#pinSummary').onclick = async () => {
  const sourceIds = ai.sources.map((x) => x.id).filter((id) => S.cards.has(id));
  const text = ai.text.replace(/\s*\[#\d+(?:\s*(?:,|and)\s*#?\d+)*\]/g, '').replace(/\*\*/g, '').replace(/[ \t]+\n/g, '\n').trim();
  const card = await safe(() => api.card.createNote(text, sourceIds));
  if (!card) return;
  $('#aiFooter').hidden = true;
  if (S.cards.has(card.id)) { flashCard(card.id); return; }
  const u = await safe(() => api.card.update(card.id, { title: 'Summary', color: 'sage' }));
  if (u) Object.assign(card, u);
  addCardLocal(card);
  addEdgesLocal(card.edges || []);
  toast(`Summary saved and linked to ${sourceIds.length} card${sourceIds.length === 1 ? '' : 's'}`, 'ok');
};
$('#aiLinkAll').onclick = async () => {
  const btn = $('#aiLinkAll');
  btn.disabled = true;
  const edges = await safe(() => api.semantic.linkAll(S.wsId));
  btn.disabled = false;
  if (!edges) return;
  const n = addEdgesLocal(edges);
  toast(n ? `Linked ${n} related pair${n > 1 ? 's' : ''}` : 'No new strongly related cards to link', n ? 'ok' : 'info');
};
$('#autoLinkToggle').onchange = async (e) => {
  const on = await safe(() => api.settings.setAutoLink(e.target.checked));
  if (on === undefined) { e.target.checked = !e.target.checked; return; }
  toast(on ? 'New clips will be linked to related cards automatically' : 'Auto-link turned off');
};
$('#aiSummarise').onclick = () => runAi('summarize');
$('#askForm').onsubmit = (e) => {
  e.preventDefault();
  if (ai.reqId) { api.ai.cancel(ai.reqId); return; }
  if (!$('#askInput').value.trim()) return toast('Type a question first');
  runAi('ask');
};
$('#askInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#askForm').requestSubmit(); } });

async function findRelated() {
  const id = [...S.selected][0];
  if (!id) return;
  const res = await safe(() => api.semantic.related(id));
  const out = $('#aiOutput');
  $('#aiSources').innerHTML = '';
  $('#aiFooter').hidden = true;
  if (!res) return;
  out.innerHTML = `<div class="model-tag">Related to “${esc(autoTitle(S.cards.get(id)))}”</div>`;
  if (!res.length) { out.innerHTML += '<p class="placeholder">Nothing related on this board yet.</p>'; return; }
  res.forEach((r) => {
    const c = S.cards.get(r.id);
    if (!c) return;
    const linked = S.edges.some((e) => e.source === Math.min(id, r.id) && e.target === Math.max(id, r.id));
    const row = document.createElement('div');
    row.className = 'related-item';
    row.innerHTML = `<span class="pct">${Math.round(r.score * 100)}%</span>${icon(typeIcon(c.type), 13)}<span class="txt">${esc(autoTitle(c))}</span>${linked ? '<span class="tag">Linked</span>' : '<button class="btn small connect">Connect</button>'}`;
    row.onclick = (e) => {
      if (e.target.classList.contains('connect')) { connect(id, r.id); e.target.outerHTML = '<span class="tag">Linked</span>'; }
      else focusCard(r.id);
    };
    out.appendChild(row);
    cardEls.get(r.id)?.classList.add('related');
  });
  setTimeout(() => cardEls.forEach((el) => el.classList.remove('related')), 3500);
}
$('#aiRelated').onclick = findRelated;

// ---------------------------------------------------------------- boot
window.addEventListener('resize', debounce(applyView, 100));

(async function boot() {
  try {
    const st = await api.init();
    S.workspaces = st.workspaces;
    S.capturePaused = st.capturePaused;
    S.aiModel = st.aiModel;
    (st.pinned || []).forEach((c) => S.pinned.set(c.id, c));
    $('#autoLinkToggle').checked = st.autoLink !== false;
    $('#quickHint').innerHTML = st.quickShortcut ? `${icon('command', 12)} <kbd>${esc(st.quickShortcut.replace('CommandOrControl', 'Ctrl'))}</kbd> quick search anywhere` : '';
    renderCapture();
    renderPinned();
    setSemanticStatus(st.semantic);
    loadWorkspace({ workspace: st.workspaces.find((w) => w.id === st.activeWorkspaceId), cards: st.cards, edges: st.edges, collections: st.collections });
  } catch (e) {
    toast('Failed to start: ' + e.message, 'error', 10000);
  }
})();
