// SQLite persistence via sql.js (WASM SQLite — no native compilation required).
// The database lives in memory and is flushed atomically to disk after changes.
const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  view_x REAL DEFAULT 0, view_y REAL DEFAULT 0, view_zoom REAL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL,
  type TEXT NOT NULL,            -- text | url | code | image
  content TEXT NOT NULL,         -- raw text, or image file name for images
  title TEXT DEFAULT '',
  hash TEXT NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
  color TEXT DEFAULT 'slate',
  embedding BLOB,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_ws ON cards(workspace_id);
CREATE INDEX IF NOT EXISTS idx_cards_hash ON cards(workspace_id, hash);
CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL,
  source INTEGER NOT NULL,
  target INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(source, target)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
  color TEXT DEFAULT 'sage',
  auto INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);
`;

// Additive migrations for databases created by earlier versions.
const MIGRATIONS = [
  { table: 'cards', column: 'pinned', sql: 'ALTER TABLE cards ADD COLUMN pinned INTEGER DEFAULT 0' },
];

const CARD_COLS = 'id, workspace_id, type, content, title, hash, x, y, w, h, color, pinned, created_at, updated_at';

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'clipgraph.sqlite');
    this.imageDir = path.join(dir, 'images');
    this.db = null;
    this._saveTimer = null;
  }

  async init() {
    fs.mkdirSync(this.imageDir, { recursive: true });
    const SQL = await initSqlJs({
      locateFile: (f) => path.join(path.dirname(require.resolve('sql.js')), f),
    });
    let data = null;
    if (fs.existsSync(this.file)) {
      try {
        data = fs.readFileSync(this.file);
      } catch (e) {
        console.error('[db] read failed', e);
      }
    }
    try {
      this.db = data ? new SQL.Database(data) : new SQL.Database();
      this.db.exec('SELECT 1');
    } catch (e) {
      // Corrupt file: keep a backup and start fresh rather than crash.
      console.error('[db] corrupt database, backing up and recreating', e);
      try { fs.copyFileSync(this.file, this.file + '.corrupt-' + Date.now()); } catch {}
      this.db = new SQL.Database();
    }
    this.db.exec(SCHEMA);
    for (const m of MIGRATIONS) {
      const cols = this.all(`PRAGMA table_info(${m.table})`).map((c) => c.name);
      if (!cols.includes(m.column)) this.db.exec(m.sql);
    }
    if (!this.get('SELECT id FROM workspaces LIMIT 1')) {
      this.run('INSERT INTO workspaces (name, created_at) VALUES (?, ?)', ['Inbox', Date.now()]);
      this.saveNow();
    }
  }

  // ---- low-level helpers ----
  run(sql, params = []) {
    this.db.run(sql, params);
    this.scheduleSave();
  }
  all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }
  get(sql, params = []) {
    return this.all(sql, params)[0] || null;
  }
  lastId() {
    return this.get('SELECT last_insert_rowid() AS id').id;
  }
  scheduleSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 400);
  }
  saveNow() {
    clearTimeout(this._saveTimer);
    if (!this.db) return;
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, Buffer.from(this.db.export()));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('[db] save failed', e);
    }
  }

  // ---- settings ----
  getSetting(key, fallback = null) {
    const r = this.get('SELECT value FROM settings WHERE key = ?', [key]);
    return r ? JSON.parse(r.value) : fallback;
  }
  setSetting(key, value) {
    this.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, JSON.stringify(value)]);
  }

  // ---- workspaces ----
  listWorkspaces() {
    return this.all(
      `SELECT w.*, (SELECT COUNT(*) FROM cards c WHERE c.workspace_id = w.id) AS card_count
       FROM workspaces w ORDER BY w.id`
    );
  }
  createWorkspace(name) {
    this.run('INSERT INTO workspaces (name, created_at) VALUES (?, ?)', [name, Date.now()]);
    return this.get('SELECT * FROM workspaces WHERE id = ?', [this.lastId()]);
  }
  renameWorkspace(id, name) {
    this.run('UPDATE workspaces SET name = ? WHERE id = ?', [name, id]);
  }
  deleteWorkspace(id) {
    const images = this.all("SELECT content FROM cards WHERE workspace_id = ? AND type = 'image'", [id]);
    this.run('DELETE FROM edges WHERE workspace_id = ?', [id]);
    this.run('DELETE FROM cards WHERE workspace_id = ?', [id]);
    this.run('DELETE FROM collections WHERE workspace_id = ?', [id]);
    this.run('DELETE FROM workspaces WHERE id = ?', [id]);
    images.forEach((r) => this.removeImageIfUnused(r.content));
  }
  saveViewport(id, x, y, zoom) {
    this.run('UPDATE workspaces SET view_x = ?, view_y = ?, view_zoom = ? WHERE id = ?', [x, y, zoom, id]);
  }

  // ---- cards ----
  listCards(workspaceId) {
    return this.all(`SELECT ${CARD_COLS} FROM cards WHERE workspace_id = ? ORDER BY id`, [workspaceId]);
  }
  allCards() {
    return this.all(`SELECT ${CARD_COLS} FROM cards ORDER BY id`);
  }
  getCard(id) {
    return this.get(`SELECT ${CARD_COLS} FROM cards WHERE id = ?`, [id]);
  }
  findByHash(workspaceId, hash) {
    return this.get(`SELECT ${CARD_COLS} FROM cards WHERE workspace_id = ? AND hash = ?`, [workspaceId, hash]);
  }
  insertCard(c) {
    const now = Date.now();
    this.run(
      `INSERT INTO cards (workspace_id, type, content, title, hash, x, y, w, h, color, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.workspace_id, c.type, c.content, c.title || '', c.hash, c.x, c.y, c.w, c.h, c.color || 'slate', now, now]
    );
    return this.getCard(this.lastId());
  }
  updateCard(id, patch) {
    const allowed = ['title', 'x', 'y', 'w', 'h', 'color', 'pinned', 'updated_at'];
    const keys = Object.keys(patch).filter((k) => allowed.includes(k));
    if (!keys.length) return this.getCard(id);
    this.run(
      `UPDATE cards SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
      [...keys.map((k) => patch[k]), id]
    );
    return this.getCard(id);
  }
  touchCard(id) {
    this.run('UPDATE cards SET updated_at = ? WHERE id = ?', [Date.now(), id]);
  }
  deleteCard(id) {
    const card = this.getCard(id);
    if (!card) return;
    this.run('DELETE FROM edges WHERE source = ? OR target = ?', [id, id]);
    this.run('DELETE FROM cards WHERE id = ?', [id]);
    if (card.type === 'image') this.removeImageIfUnused(card.content);
  }
  moveCards(ids, workspaceId) {
    for (const id of ids) {
      this.run('DELETE FROM edges WHERE source = ? OR target = ?', [id, id]);
      this.run('UPDATE cards SET workspace_id = ? WHERE id = ?', [workspaceId, id]);
    }
  }
  pinnedCards() {
    return this.all(`SELECT ${CARD_COLS} FROM cards WHERE pinned = 1`);
  }

  // ---- collections (named regions on the canvas) ----
  listCollections(workspaceId) {
    return this.all('SELECT * FROM collections WHERE workspace_id = ? ORDER BY id', [workspaceId]);
  }
  createCollection(c) {
    this.run('INSERT INTO collections (workspace_id, name, x, y, w, h, color, auto, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      c.workspace_id, c.name, c.x, c.y, c.w, c.h, c.color || 'sage', c.auto ? 1 : 0, Date.now(),
    ]);
    return this.get('SELECT * FROM collections WHERE id = ?', [this.lastId()]);
  }
  updateCollection(id, patch) {
    const keys = Object.keys(patch).filter((k) => ['name', 'x', 'y', 'w', 'h', 'color'].includes(k));
    if (keys.length) this.run(`UPDATE collections SET ${keys.map((k) => `${k} = ?`).join(', ')}, auto = 0 WHERE id = ?`, [...keys.map((k) => patch[k]), id]);
    return this.get('SELECT * FROM collections WHERE id = ?', [id]);
  }
  deleteCollection(id) {
    this.run('DELETE FROM collections WHERE id = ?', [id]);
  }
  deleteAutoCollections(workspaceId) {
    this.run('DELETE FROM collections WHERE workspace_id = ? AND auto = 1', [workspaceId]);
  }

  setEmbedding(id, vec) {
    this.run('UPDATE cards SET embedding = ? WHERE id = ?', [new Uint8Array(vec.buffer.slice(0)), id]);
  }
  allEmbeddings() {
    return this.all('SELECT id, embedding FROM cards WHERE embedding IS NOT NULL').map((r) => ({
      id: r.id,
      vec: new Float32Array(r.embedding.buffer.slice(r.embedding.byteOffset, r.embedding.byteOffset + r.embedding.byteLength)),
    }));
  }
  clearEmbeddings() {
    this.run('UPDATE cards SET embedding = NULL');
  }

  removeImageIfUnused(file) {
    const still = this.get("SELECT id FROM cards WHERE type = 'image' AND content = ?", [file]);
    if (!still) {
      try { fs.unlinkSync(path.join(this.imageDir, file)); } catch {}
    }
  }

  // ---- edges ----
  listEdges(workspaceId) {
    return this.all('SELECT * FROM edges WHERE workspace_id = ?', [workspaceId]);
  }
  addEdge(workspaceId, a, b) {
    if (a === b) throw new Error('Cannot connect a card to itself');
    const [source, target] = a < b ? [a, b] : [b, a];
    const existing = this.get('SELECT * FROM edges WHERE source = ? AND target = ?', [source, target]);
    if (existing) return existing;
    this.run('INSERT INTO edges (workspace_id, source, target, created_at) VALUES (?, ?, ?, ?)', [
      workspaceId, source, target, Date.now(),
    ]);
    return this.get('SELECT * FROM edges WHERE id = ?', [this.lastId()]);
  }
  deleteEdge(id) {
    this.run('DELETE FROM edges WHERE id = ?', [id]);
  }
}

module.exports = { Store };
