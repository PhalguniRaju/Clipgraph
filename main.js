// ClipGraph — Electron main process.
const { app, BrowserWindow, ipcMain, protocol, net, Menu, globalShortcut, screen, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { Store } = require('./src/db');
const { ClipboardWatcher } = require('./src/clipboard');
const { SemanticEngine, TfIdf } = require('./src/semantic');
const ollama = require('./src/ollama');

protocol.registerSchemesAsPrivileged([
  { scheme: 'clipimg', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let store, watcher, semantic;
let activeWs = null;
const viewCenter = new Map(); // wsId -> {x, y} centre of visible canvas (world coords)
const aiJobs = new Map(); // reqId -> AbortController

const SIZES = { text: [280, 150], code: [380, 220], url: [300, 104], image: [280, 220] };
const GAP = 24;
let quitting = false;
const pinWins = new Map(); // cardId -> BrowserWindow (floating pinned cards)
let quickWin = null;
let quickAccelerator = null;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function toast(message, level = 'info') {
  send('toast', { message, level });
}

// ---------------- Embedding queue ----------------
const embedQueue = new Map(); // id -> text
let embedBusy = false;

function cardText(card) {
  if (card.type === 'image') return card.title ? `${card.title} (image)` : '';
  return `${card.title ? card.title + '\n' : ''}${card.content}`.slice(0, 2000);
}
function enqueueEmbedding(card, { autoLink: link = false } = {}) {
  const text = cardText(card);
  if (!text.trim()) return;
  if (link) {
    // With embeddings available (or loading), link once the vector exists;
    // in TF-IDF fallback mode link straight away.
    if (semantic.status === 'fallback') autoLink(card.id);
    else pendingAutoLink.add(card.id);
  }
  embedQueue.set(card.id, text);
  processEmbeddings();
}

// ---------------- Auto-linking ----------------
const pendingAutoLink = new Set();
const AUTO_LINK_MAX = 2;

/** Connect a newly added card to its most similar cards on the same board. */
function autoLink(cardId) {
  pendingAutoLink.delete(cardId);
  if (!store.getSetting('autoLink', true)) return [];
  const card = store.getCard(cardId);
  if (!card) return [];
  const docs = docsFor(store.listCards(card.workspace_id));
  if (!docs.find((d) => d.id === cardId)) return [];
  const sim = semantic.similarityFn(docs);
  const added = [];
  docs
    .filter((d) => d.id !== cardId)
    .map((d) => ({ id: d.id, ...sim(cardId, d.id) }))
    .filter((r) => r.score >= (r.mode === 'embedding' ? 0.5 : 0.25))
    .sort((a, b) => b.score - a.score)
    .slice(0, AUTO_LINK_MAX)
    .forEach((r) => {
      try { added.push(store.addEdge(card.workspace_id, cardId, r.id)); } catch {}
    });
  if (added.length) send('edges:added', { workspaceId: card.workspace_id, edges: added, auto: true });
  return added;
}
async function processEmbeddings() {
  if (embedBusy || !semantic.hasEmbeddings || !embedQueue.size) return;
  embedBusy = true;
  try {
    while (embedQueue.size) {
      const batch = [...embedQueue.entries()].slice(0, 16);
      batch.forEach(([id]) => embedQueue.delete(id));
      try {
        const vecs = await semantic.embed(batch.map(([, t]) => t));
        batch.forEach(([id], i) => {
          if (!store.getCard(id)) return; // deleted meanwhile
          semantic.setVector(id, vecs[i]);
          store.setEmbedding(id, vecs[i]);
        });
        batch.forEach(([id]) => { if (pendingAutoLink.has(id)) autoLink(id); });
      } catch (e) {
        console.error('[embed] batch failed', e);
      }
    }
    send('semantic:updated', {});
  } finally {
    embedBusy = false;
  }
}

function docsFor(cards) {
  return cards.map((c) => ({ id: c.id, text: cardText(c) })).filter((d) => d.text.trim());
}

// ---------------- Clipboard capture ----------------
const overlaps = (a, b, gap = GAP) =>
  a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;

/** Find the free spot closest to `near` where a w×h card doesn't touch any other card. */
function freeSpot(wsId, w, h, near, exclude = new Set()) {
  const rects = store.listCards(wsId).filter((c) => !exclude.has(c.id));
  const step = 40;
  const ox = Math.round(near.x - w / 2), oy = Math.round(near.y - h / 2);
  for (let ring = 0; ring < 60; ring++) {
    const cands = [];
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        cands.push({ x: ox + dx * step, y: oy + dy * step, d: dx * dx + dy * dy * 1.6 });
      }
    }
    cands.sort((a, b) => a.d - b.d);
    for (const c of cands) {
      const r = { x: c.x, y: c.y, w, h };
      if (!rects.some((o) => overlaps(r, o))) return r;
    }
  }
  return { x: ox, y: oy, w, h };
}

function placeNewCard(wsId, type, size) {
  const center = viewCenter.get(wsId) || { x: 400, y: 300 };
  const [w, h] = size || SIZES[type];
  return freeSpot(wsId, w, h, center);
}

function handleCapture(item) {
  if (!activeWs) return;
  const existing = store.findByHash(activeWs, item.hash);
  if (existing) {
    store.touchCard(existing.id);
    send('card:bumped', { id: existing.id });
    toast('Already on this board — highlighted the existing card');
    return;
  }
  let content = item.content;
  let size;
  if (item.type === 'image') {
    const file = `${item.hash.slice(0, 32)}.png`;
    const p = path.join(store.imageDir, file);
    if (!fs.existsSync(p)) fs.writeFileSync(p, item.png);
    content = file;
    const { width, height } = item.size;
    const w = Math.min(320, Math.max(160, width));
    size = [w, Math.round((w * height) / width) + 34];
  }
  const card = store.insertCard({ workspace_id: activeWs, type: item.type, content, hash: item.hash, ...placeNewCard(activeWs, item.type, size) });
  send('card:added', card);
  enqueueEmbedding(card, { autoLink: true });
}

// ---------------- Window ----------------
function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#EDE5D8',
    title: 'ClipGraph',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#382E28', height: 40 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('closed', () => {
    win = null;
    app.quit(); // closing the workspace quits, even if pinned cards are floating
  });
}

const secureWeb = () => ({ preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true });

// ---------------- Floating pinned cards ----------------
const savePinBounds = (id, w) => {
  const all = store.getSetting('pinBounds', {});
  all[id] = w.getBounds();
  store.setSetting('pinBounds', all);
};
function openPin(id) {
  const card = store.getCard(id);
  if (!card) throw new Error('Card not found');
  if (pinWins.has(id)) {
    const w = pinWins.get(id);
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    return true;
  }
  const saved = store.getSetting('pinBounds', {})[id];
  const cursor = screen.getCursorScreenPoint();
  const width = Math.round(Math.min(460, Math.max(260, card.w + 20)));
  const height = Math.round(Math.min(520, Math.max(150, card.h + 50)));
  const pw = new BrowserWindow({
    ...(saved && screen.getDisplayMatching(saved) ? saved : { width, height, x: cursor.x - width / 2, y: cursor.y - 40 }),
    minWidth: 220, minHeight: 120,
    frame: false, alwaysOnTop: true, resizable: true, minimizable: true, maximizable: false, fullscreenable: false,
    backgroundColor: '#FFFCF7', title: card.title || 'ClipGraph pin', show: false,
    webPreferences: secureWeb(),
  });
  pw.setAlwaysOnTop(true, 'floating');
  pw.loadFile(path.join(__dirname, 'renderer', 'pin.html'), { query: { id: String(id) } });
  pw.once('ready-to-show', () => pw.showInactive());
  pw.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  pw.webContents.on('will-navigate', (e) => e.preventDefault());
  let t;
  const remember = () => { clearTimeout(t); t = setTimeout(() => !pw.isDestroyed() && savePinBounds(id, pw), 300); };
  pw.on('moved', remember);
  pw.on('resized', remember);
  pw.on('closed', () => {
    pinWins.delete(id);
    if (!quitting && store.getCard(id)) {
      store.updateCard(id, { pinned: 0 });
      send('pin:state', { id, pinned: false });
    }
  });
  pinWins.set(id, pw);
  store.updateCard(id, { pinned: 1 });
  send('pin:state', { id, pinned: true });
  return true;
}
function closePin(id) {
  const w = pinWins.get(id);
  if (w && !w.isDestroyed()) w.close();
}

// ---------------- Quick search overlay (global shortcut) ----------------
function createQuickWindow() {
  quickWin = new BrowserWindow({
    width: 640, height: 460, show: false, frame: false, resizable: false, movable: true,
    alwaysOnTop: true, skipTaskbar: true, fullscreenable: false, transparent: true,
    backgroundColor: '#00000000', webPreferences: secureWeb(),
  });
  quickWin.setAlwaysOnTop(true, 'pop-up-menu');
  quickWin.loadFile(path.join(__dirname, 'renderer', 'quick.html'));
  quickWin.on('blur', () => quickWin && !quickWin.isDestroyed() && quickWin.hide());
  quickWin.webContents.on('will-navigate', (e) => e.preventDefault());
}
function toggleQuick() {
  if (!quickWin || quickWin.isDestroyed()) createQuickWindow();
  if (quickWin.isVisible()) return quickWin.hide();
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  quickWin.setBounds({ x: Math.round(workArea.x + (workArea.width - 640) / 2), y: Math.round(workArea.y + workArea.height * 0.18), width: 640, height: 460 });
  quickWin.show();
  quickWin.focus();
  quickWin.webContents.send('quick:open');
}
function registerShortcut() {
  for (const acc of ['CommandOrControl+Alt+V', 'CommandOrControl+Shift+Space']) {
    try {
      if (globalShortcut.register(acc, toggleQuick)) { quickAccelerator = acc; return; }
    } catch (e) { console.error('[shortcut]', e); }
  }
  console.warn('[shortcut] could not register a global shortcut');
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const dataDir = app.getPath('userData');
  store = new Store(dataDir);
  await store.init();

  protocol.handle('clipimg', (req) => {
    const name = path.basename(decodeURIComponent(new URL(req.url).pathname));
    const file = path.join(store.imageDir, name);
    if (!fs.existsSync(file)) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });

  activeWs = store.getSetting('activeWorkspace', null);
  if (!activeWs || !store.get('SELECT id FROM workspaces WHERE id = ?', [activeWs])) {
    activeWs = store.listWorkspaces()[0].id;
  }

  semantic = new SemanticEngine({
    cacheDir: path.join(dataDir, 'models'),
    onStatus: (s) => send('semantic:status', s),
  });
  for (const { id, vec } of store.allEmbeddings()) semantic.setVector(id, vec);

  watcher = new ClipboardWatcher({
    onCapture: handleCapture,
    onError: (e) => {
      console.error('[clipboard]', e);
      toast(e.message || 'Clipboard capture failed', 'error');
    },
  });
  watcher.paused = store.getSetting('capturePaused', false);
  watcher.start();

  registerIpc();
  createWindow();
  createQuickWindow();
  registerShortcut();
  win.once('ready-to-show', () => {
    for (const c of store.pinnedCards()) { try { openPin(c.id); } catch (e) { console.error('[pin restore]', e); } }
  });

  // Load the embedding model in the background, then embed anything missing.
  semantic.load().then(() => {
    if (!semantic.hasEmbeddings) { [...pendingAutoLink].forEach(autoLink); return; }
    for (const c of store.allCards()) if (!semantic.index.has(c.id)) enqueueEmbedding(c);
  });
});

app.on('window-all-closed', () => {
  watcher?.stop();
  store?.saveNow();
  app.quit();
});
app.on('before-quit', () => { quitting = true; store?.saveNow(); });
app.on('will-quit', () => globalShortcut.unregisterAll());

// ---------------- IPC ----------------
function wsPayload(id) {
  return {
    workspace: store.get('SELECT * FROM workspaces WHERE id = ?', [id]),
    cards: store.listCards(id),
    edges: store.listEdges(id),
    collections: store.listCollections(id),
  };
}

// Variant of handle() that also receives the calling window.
function handleWin(channel, fn) {
  ipcMain.handle(channel, async (e, ...args) => {
    try {
      return { ok: true, data: await fn(BrowserWindow.fromWebContents(e.sender), ...args) };
    } catch (err) {
      console.error(`[ipc ${channel}]`, err);
      return { ok: false, error: err.message || String(err) };
    }
  });
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      console.error(`[ipc ${channel}]`, e);
      return { ok: false, error: e.message || String(e) };
    }
  });
}

function registerIpc() {
  handle('app:init', () => ({
    workspaces: store.listWorkspaces(),
    activeWorkspaceId: activeWs,
    capturePaused: watcher.paused,
    semantic: { status: semantic.status, detail: semantic.statusDetail },
    aiModel: store.getSetting('aiModel', null),
    autoLink: store.getSetting('autoLink', true),
    quickShortcut: quickAccelerator,
    pinned: store.pinnedCards(),
    ...wsPayload(activeWs),
  }));

  // Workspaces
  handle('ws:list', () => store.listWorkspaces());
  handle('ws:create', (name) => {
    const clean = String(name || '').trim().slice(0, 60);
    if (!clean) throw new Error('Workspace name is required');
    return store.createWorkspace(clean);
  });
  handle('ws:rename', (id, name) => {
    const clean = String(name || '').trim().slice(0, 60);
    if (!clean) throw new Error('Workspace name is required');
    store.renameWorkspace(id, clean);
    return store.listWorkspaces();
  });
  handle('ws:delete', (id) => {
    if (store.listWorkspaces().length <= 1) throw new Error('You need at least one workspace');
    store.listCards(id).forEach((c) => semantic.removeVector(c.id));
    store.deleteWorkspace(id);
    if (activeWs === id) {
      activeWs = store.listWorkspaces()[0].id;
      store.setSetting('activeWorkspace', activeWs);
    }
    return { workspaces: store.listWorkspaces(), activeWorkspaceId: activeWs };
  });
  handle('ws:select', (id) => {
    if (!store.get('SELECT id FROM workspaces WHERE id = ?', [id])) throw new Error('Workspace not found');
    activeWs = id;
    store.setSetting('activeWorkspace', id);
    return wsPayload(id);
  });
  handle('ws:viewport', (id, v) => {
    viewCenter.set(id, { x: v.cx, y: v.cy });
    store.saveViewport(id, v.x, v.y, v.zoom);
  });

  // Cards
  handle('card:update', (id, patch) => {
    const before = store.getCard(id);
    if (!before) throw new Error('Card not found');
    if (patch.title !== undefined) patch.title = String(patch.title).slice(0, 120);
    const card = store.updateCard(id, patch);
    if (patch.title !== undefined && patch.title !== before.title) enqueueEmbedding(card);
    return card;
  });
  handle('card:updateMany', (patches) => {
    patches.forEach(({ id, ...p }) => store.updateCard(id, p));
    return true;
  });
  handle('card:get', (id) => store.getCard(id));
  handle('card:move', (ids, wsId) => {
    if (!store.get('SELECT id FROM workspaces WHERE id = ?', [wsId])) throw new Error('Workspace not found');
    const center = viewCenter.get(wsId) || { x: 400, y: 300 };
    for (const id of ids) {
      const c = store.getCard(id);
      if (!c || c.workspace_id === wsId) continue;
      if (store.findByHash(wsId, c.hash)) { store.deleteCard(id); semantic.removeVector(id); continue; } // already there
      store.moveCards([id], wsId);
      const spot = freeSpot(wsId, c.w, c.h, center, new Set([id]));
      store.updateCard(id, { x: spot.x, y: spot.y });
    }
    return store.listWorkspaces();
  });
  handle('card:delete', (ids) => {
    ids.forEach((id) => {
      closePin(id);
      store.deleteCard(id);
      semantic.removeVector(id);
      embedQueue.delete(id);
    });
    return true;
  });
  handle('card:copy', async (id) => {
    const card = store.getCard(id);
    if (!card) throw new Error('Card not found');
    await watcher.write(card, card.type === 'image' ? path.join(store.imageDir, card.content) : null);
    store.touchCard(id);
    return true;
  });
  handle('card:createNote', (text, linkTo = []) => {
    const t = String(text || '');
    if (!t.trim()) throw new Error('Note is empty');
    const { classifyText } = require('./src/clipboard');
    const hash = require('crypto').createHash('sha256').update(t).digest('hex');
    const existing = store.findByHash(activeWs, hash);
    if (existing) return existing;
    const type = classifyText(t);
    const card = store.insertCard({ workspace_id: activeWs, type, content: t, hash, ...placeNewCard(activeWs, type) });
    const edges = [];
    for (const id of linkTo) {
      const other = store.getCard(id);
      if (other && other.workspace_id === activeWs) edges.push(store.addEdge(activeWs, card.id, id));
    }
    enqueueEmbedding(card, { autoLink: !linkTo.length });
    return { ...card, edges };
  });

  handle('link:open', (url) => {
    let u = String(url || '').trim();
    if (/^www\./i.test(u)) u = 'https://' + u;
    const parsed = new URL(u);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only web links can be opened');
    return shell.openExternal(parsed.toString());
  });

  // Collections
  handle('collection:create', (data) => {
    const name = String(data.name || '').trim().slice(0, 60) || 'Collection';
    let rect = { x: data.x, y: data.y, w: data.w || 640, h: data.h || 420 };
    if (data.cardIds?.length) {
      const cs = data.cardIds.map((id) => store.getCard(id)).filter(Boolean);
      const minX = Math.min(...cs.map((c) => c.x)), minY = Math.min(...cs.map((c) => c.y));
      const maxX = Math.max(...cs.map((c) => c.x + c.w)), maxY = Math.max(...cs.map((c) => c.y + c.h));
      rect = { x: minX - 28, y: minY - 56, w: maxX - minX + 56, h: maxY - minY + 84 };
    }
    return store.createCollection({ workspace_id: activeWs, name, color: data.color, ...rect });
  });
  handle('collection:update', (id, patch) => store.updateCollection(id, patch));
  handle('collection:delete', (id) => { store.deleteCollection(id); return true; });

  // Pins & quick overlay
  handle('pin:open', (id) => openPin(id));
  handle('pin:close', (id) => { closePin(id); return true; });
  handleWin('pin:minimize', (w) => { w?.minimize(); return true; });
  handle('pin:unpin', (id) => {
    closePin(id);
    const c = store.getCard(id);
    if (win && c) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      send('card:focus', { id, workspaceId: c.workspace_id });
    }
    return true;
  });
  handle('quick:hide', () => { quickWin?.hide(); return true; });
  handle('quick:recent', () => {
    const names = new Map(store.listWorkspaces().map((w) => [w.id, w.name]));
    return store.all('SELECT id, workspace_id, type, content, title, updated_at FROM cards ORDER BY updated_at DESC LIMIT 40')
      .map((c) => ({ card: c, workspaceName: names.get(c.workspace_id) }));
  });
  handle('quick:copy', async (id) => {
    const card = store.getCard(id);
    if (!card) throw new Error('Card not found');
    await watcher.write(card, card.type === 'image' ? path.join(store.imageDir, card.content) : null);
    store.touchCard(id);
    quickWin?.hide();
    return true;
  });
  handle('quick:openMain', () => {
    quickWin?.hide();
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    return true;
  });

  handle('capture:setPaused', async (p) => {
    await watcher.setPaused(!!p);
    store.setSetting('capturePaused', !!p);
    return watcher.paused;
  });

  // Edges
  handle('edge:add', (a, b) => store.addEdge(activeWs, a, b));
  handle('edge:delete', (id) => { store.deleteEdge(id); return true; });
  handle('settings:setAutoLink', (on) => { store.setSetting('autoLink', !!on); return !!on; });
  // Connect every strongly related pair on the board in one go.
  handle('semantic:linkAll', (wsId) => {
    const pairs = semantic.suggestEdges(docsFor(store.listCards(wsId)), store.listEdges(wsId), 3);
    return pairs.map((p) => store.addEdge(wsId, p.source, p.target));
  });

  // Semantic
  handle('semantic:suggest', (wsId) => {
    const cards = store.listCards(wsId);
    return semantic.suggestEdges(docsFor(cards), store.listEdges(wsId));
  });
  handle('semantic:related', (cardId) => {
    const card = store.getCard(cardId);
    if (!card) throw new Error('Card not found');
    const docs = docsFor(store.listCards(card.workspace_id));
    if (!docs.find((d) => d.id === cardId)) throw new Error('Add a title to this image so it can be compared');
    return semantic.related(cardId, docs);
  });
  handle('semantic:search', async (query, scope) => {
    const cards = scope === 'all' ? store.allCards() : store.listCards(activeWs);
    const byId = new Map(cards.map((c) => [c.id, c]));
    const wsNames = new Map(store.listWorkspaces().map((w) => [w.id, w.name]));
    const results = await semantic.search(String(query || ''), docsFor(cards), 30);
    return results.map((r) => ({ ...r, card: byId.get(r.id), workspaceName: wsNames.get(byId.get(r.id).workspace_id) }));
  });
  handle('semantic:cluster', (wsId) => {
    const cards = store.listCards(wsId);
    const docs = docsFor(cards);
    if (docs.length < 3) throw new Error('Need at least 3 text cards to organise');
    const groups = semantic.cluster(docs);
    const byId = new Map(cards.map((c) => [c.id, c]));
    // Cards without text (untitled images) go in their own group so nothing overlaps.
    const grouped = new Set(groups.flatMap((g) => g.ids));
    const rest = cards.filter((c) => !grouped.has(c.id)).map((c) => c.id);
    if (rest.length) groups.push({ ids: rest, keywords: ['images'] });

    const palette = ['sage', 'terracotta', 'sand', 'moss', 'clay', 'stone'];
    const PAD = 28, HEAD = 52, GROUP_GAP = 96, WRAP = 2600;
    const center = viewCenter.get(wsId) || { x: 400, y: 300 };
    store.deleteAutoCollections(wsId);
    let cx = 0, cy = 0, rowH = 0;
    const layouts = groups.map((g, gi) => {
      const items = g.ids.map((id) => byId.get(id));
      const cols = Math.min(3, Math.ceil(Math.sqrt(items.length)));
      const colW = Math.max(...items.map((c) => c.w));
      const rows = [];
      items.forEach((c, i) => { (rows[Math.floor(i / cols)] ||= []).push(c); });
      let y = HEAD, w = 0;
      const pos = [];
      rows.forEach((row) => {
        const rh = Math.max(...row.map((c) => c.h));
        row.forEach((c, i) => pos.push({ id: c.id, x: PAD + i * (colW + GAP), y }));
        w = Math.max(w, PAD * 2 + row.length * colW + (row.length - 1) * GAP);
        y += rh + GAP;
      });
      const box = { w, h: y - GAP + PAD };
      if (cx > 0 && cx + box.w > WRAP) { cx = 0; cy += rowH + GROUP_GAP; rowH = 0; }
      const origin = { x: cx, y: cy };
      cx += box.w + GROUP_GAP;
      rowH = Math.max(rowH, box.h);
      return { g, gi, pos, box, origin };
    });
    const totalW = Math.max(...layouts.map((l) => l.origin.x + l.box.w));
    const totalH = Math.max(...layouts.map((l) => l.origin.y + l.box.h));
    const ox = Math.round(center.x - totalW / 2), oy = Math.round(center.y - totalH / 2);
    const collections = layouts.map(({ g, gi, pos, box, origin }) => {
      pos.forEach((p) => store.updateCard(p.id, { x: ox + origin.x + p.x, y: oy + origin.y + p.y }));
      const name = g.keywords.length ? g.keywords.map((k) => k[0].toUpperCase() + k.slice(1)).join(', ') : 'Group ' + (gi + 1);
      return store.createCollection({ workspace_id: wsId, name, x: ox + origin.x, y: oy + origin.y, w: box.w, h: box.h, color: palette[gi % palette.length], auto: 1 });
    });
    return { groups: collections.length, ...wsPayload(wsId) };
  });

  // AI assistant (Ollama)
  handle('ai:models', async () => {
    try {
      return { available: true, models: await ollama.listModels() };
    } catch (e) {
      return { available: false, models: [], error: `Ollama not reachable at ${ollama.BASE}. Start it with "ollama serve".` };
    }
  });
  handle('ai:setModel', (m) => store.setSetting('aiModel', m));
  handle('ai:cancel', (reqId) => aiJobs.get(reqId)?.abort());
  handle('ai:run', (req) => runAi(req));
}

// ---------------- AI ----------------
function cardForPrompt(c, i) {
  const label = c.type === 'image' ? `[image] ${c.title || '(untitled image)'}` : c.content;
  return `[#${i + 1}] (${c.type}${c.title ? `, "${c.title}"` : ''})\n${label.slice(0, 1800)}`;
}

function extractiveSummary(cards) {
  const sentences = [];
  cards.forEach((c) => {
    if (c.type === 'image') return;
    (c.content.match(/[^.!?\n]+[.!?]?/g) || []).forEach((s) => {
      const t = s.trim();
      if (t.split(/\s+/).length >= 4) sentences.push(t);
    });
  });
  if (!sentences.length) return 'Nothing to summarise.';
  const tf = new TfIdf(sentences.map((t, i) => ({ id: i, text: t })));
  const all = tf.queryVec(sentences.join(' '));
  const top = sentences
    .map((t, i) => ({ t, i, s: TfIdf.sim(all, tf.vecs.get(i)) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, 5)
    .sort((a, b) => a.i - b.i);
  return top.map((x) => '• ' + x.t).join('\n');
}

async function runAi({ reqId, mode, cardIds = [], question = '', model }) {
  const emit = (type, data) => send('ai:event', { reqId, type, ...data });
  let cards = cardIds.map((id) => store.getCard(id)).filter(Boolean);
  let system, user;

  if (mode === 'summarize') {
    if (!cards.length) {
      cards = store.listCards(activeWs).filter((c) => c.type !== 'image' || c.title)
        .sort((a, b) => b.updated_at - a.updated_at).slice(0, 25);
      if (!cards.length) throw new Error('This board has nothing to summarise yet');
    }
    system = 'You are ClipGraph, a concise assistant that summarises clipboard snippets. Use short bullet points. Mention which snippet numbers support each point like [#1].';
    user = `Summarise these ${cards.length} clipboard items and point out how they relate:\n\n${cards.map(cardForPrompt).join('\n\n')}`;
  } else if (mode === 'ask') {
    if (!question.trim()) throw new Error('Type a question first');
    if (!cards.length) {
      // Retrieve the most relevant cards from all stored content
      const all = store.allCards();
      const res = await semantic.search(question, docsFor(all), 6);
      const byId = new Map(all.map((c) => [c.id, c]));
      cards = res.map((r) => byId.get(r.id));
    }
    if (!cards.length) {
      emit('sources', { cards: [] });
      emit('token', { text: 'I could not find anything in your saved clipboard items that relates to that question.' });
      emit('done', {});
      return true;
    }
    system = 'You are ClipGraph, an assistant that answers questions ONLY from the user\'s saved clipboard snippets provided below. Cite snippets like [#2]. If the snippets do not contain the answer, say so plainly. Be concise.';
    user = `Clipboard snippets:\n\n${cards.map(cardForPrompt).join('\n\n')}\n\nQuestion: ${question}`;
  } else {
    throw new Error('Unknown AI mode');
  }

  emit('sources', { cards: cards.map((c) => ({ id: c.id, type: c.type, title: c.title, preview: c.type === 'image' ? '' : c.content.slice(0, 140), workspace_id: c.workspace_id })) });

  let useModel = model;
  try {
    const models = await ollama.listModels();
    if (!models.length) throw new Error('No Ollama models installed. Run "ollama pull llama3.2".');
    if (!useModel || !models.includes(useModel)) useModel = models[0];
  } catch (e) {
    const msg = e.name === 'AbortError' || /fetch failed|ECONNREFUSED/.test(e.message) ? `Ollama is not running (${ollama.BASE}).` : e.message;
    if (mode === 'summarize') {
      emit('token', { text: `⚠ ${msg} Showing an offline extractive summary instead:\n\n${extractiveSummary(cards)}` });
    } else {
      emit('token', { text: `⚠ ${msg} Here are the most relevant saved items for your question — see sources below.` });
    }
    emit('done', { fallback: true });
    return true;
  }

  const ctrl = new AbortController();
  aiJobs.set(reqId, ctrl);
  emit('model', { model: useModel });
  try {
    await ollama.chat({
      model: useModel,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      onToken: (text) => emit('token', { text }),
      signal: ctrl.signal,
    });
    emit('done', {});
  } catch (e) {
    if (e.name === 'AbortError') emit('done', { cancelled: true });
    else emit('error', { message: e.message });
  } finally {
    aiJobs.delete(reqId);
  }
  return true;
}

