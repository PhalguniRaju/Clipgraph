// Records a scripted demo of ClipGraph as frames + a timeline (for the demo video).
// Uses an isolated profile and REAL input events. Writes <out>/frames/*.jpg and <out>/timeline.json.
// Run: npx electron test/demo.js <outDir>      (uses your real clipboard!)
const { app, clipboard, BrowserWindow, ClipboardItem } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'clipgraph-demo'));
const framesDir = path.join(out, 'frames');
fs.rmSync(framesDir, { recursive: true, force: true });
fs.mkdirSync(framesDir, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'clipgraph-demo-profile-')));
require('../main.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  await clipboard.clear();
  await wait(2500);
  const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'));
  win.setContentSize(1440, 900);
  win.center();
  win.focus();
  await wait(600);
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);

  // ---------- recorder ----------
  const timeline = [];
  let recording = false, clock = 0, lastTick = 0, n = 0;
  let mouse = { x: 720, y: 450 }, clickFlash = 0, caption = '';
  const overlays = new Set(); // windows to composite on top of the main window
  async function recorderLoop() {
    while (true) {
      if (!recording) { await wait(50); lastTick = Date.now(); continue; }
      const now = Date.now(); clock += now - lastTick; lastTick = now;
      const t = clock;
      const img = await wc.capturePage();
      const file = `f${String(n++).padStart(5, '0')}.jpg`;
      fs.writeFileSync(path.join(framesDir, file), img.toJPEG(88));
      const cb = win.getContentBounds();
      const ov = [];
      for (const w of overlays) {
        if (w.isDestroyed() || !w.isVisible()) continue;
        const b = w.getBounds();
        const f = `o${String(n).padStart(5, '0')}_${w.id}.png`;
        fs.writeFileSync(path.join(framesDir, f), (await w.webContents.capturePage()).toPNG());
        ov.push({ file: f, x: b.x - cb.x, y: b.y - cb.y, w: b.width, h: b.height });
      }
      timeline.push({ t, file, size: img.getSize(), mouse: { ...mouse }, click: Date.now() - clickFlash < 350, caption, overlays: ov });
      await wait(15);
    }
  }
  recorderLoop();
  const rec = (on) => { recording = on; lastTick = Date.now(); };

  // ---------- real input helpers (with a visible cursor in the video) ----------
  const rectOf = (sel) => js(`(() => { const el = ${sel.startsWith('(') ? sel : `document.querySelector(${JSON.stringify(sel)})`}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
  async function glide(x, y, ms = 450) {
    const sx = mouse.x, sy = mouse.y, steps = Math.max(6, Math.round(ms / 25));
    for (let i = 1; i <= steps; i++) {
      const k = i / steps, e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      mouse = { x: sx + (x - sx) * e, y: sy + (y - sy) * e };
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(mouse.x), y: Math.round(mouse.y) });
      await wait(ms / steps);
    }
  }
  async function clickAt(x, y, after = 400, button = 'left') {
    await glide(x, y);
    clickFlash = Date.now();
    wc.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button, clickCount: 1 });
    await wait(50);
    wc.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button, clickCount: 1 });
    await wait(after);
  }
  async function click(sel, after = 400) {
    const r = await rectOf(sel);
    if (!r) throw new Error('not found: ' + sel);
    await clickAt(r.x, r.y, after);
  }
  async function typeSlow(text, wcx = wc) { for (const ch of text) { wcx.insertText(ch); await wait(55); } }
  const cardSel = (text) => `([...document.querySelectorAll('.card')].find(c => c.textContent.includes(${JSON.stringify(text)})))`;

  try {
    // Let the embedding model load before we start (not recorded).
    for (let i = 0; i < 90; i++) { if ((await js('document.querySelector("#semanticStatus").className')).includes('ready')) break; await wait(1000); }
    await glide(1100, 600, 50);

    // 1. Capture
    caption = 'Copy anything: it becomes a card on the canvas';
    rec(true);
    await wait(700);
    const clips = [
      'https://docs.python.org/3/library/asyncio.html',
      'import asyncio\n\nasync def fetch(url):\n    async with session.get(url) as r:\n        return await r.json()\n\nasyncio.run(main())',
      'Asyncio lets Python run many network requests concurrently using an event loop instead of threads.',
      'Chocolate chip cookies: cream butter and sugar, add eggs, fold in flour and chocolate chips, bake at 180C for 12 minutes.',
      'Banana bread recipe — mash ripe bananas, mix with melted butter, sugar, flour and baking soda. Bake 60 minutes.',
      'const debounce = (fn, ms) => {\n  let t;\n  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };\n};',
    ];
    for (const c of clips) { await clipboard.writeText(c); await wait(850); }
    const png = fs.readFileSync(path.join(__dirname, 'test-image.png'));
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
    await wait(1300);
    await click('#fit', 900);

    // 2. Click to copy back
    caption = 'Click a card to copy it back, then paste anywhere';
    await click(`(${cardSel('Chocolate chip')}.querySelector('.cv-text'))`, 1500);

    // 3. Semantic search
    caption = 'Semantic search finds clips by meaning, not just words';
    await click('#searchInput', 250);
    await typeSlow('baking dessert');
    await wait(1600);
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await wait(300);

    // 4. Organise
    caption = 'Organise groups related clips into collections';
    await click('#organise', 2400);

    // 5. Pin above other apps
    caption = 'Pin a card to float above any other app';
    await click('#fit', 600);
    const pr = await rectOf(cardSel('Asyncio lets'));
    await glide(pr.x, pr.y);
    await wait(300);
    rec(false);
    await click(`(${cardSel('Asyncio lets')}.querySelector('[data-act="pin"]'))`, 0);
    await wait(1200);
    const pinWin = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('pin.html'));
    if (pinWin) {
      const cb = win.getContentBounds();
      pinWin.setBounds({ x: cb.x + cb.width - 420, y: cb.y + 120, width: 360, height: 230 });
      await wait(400);
      overlays.add(pinWin);
    }
    rec(true);
    await wait(2300);
    if (pinWin && !pinWin.isDestroyed()) { overlays.delete(pinWin); rec(false); pinWin.close(); await wait(600); win.focus(); rec(true); }

    // 6. Quick search from any app
    caption = 'Ctrl+Alt+V: search and paste clips from any app';
    const quick = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('quick.html'));
    rec(false);
    const cb = win.getContentBounds();
    quick.setBounds({ x: cb.x + Math.round((cb.width - 640) / 2), y: cb.y + 150, width: 640, height: 460 });
    quick.show(); quick.focus(); quick.webContents.send('quick:open');
    await wait(500);
    quick.setBounds({ x: cb.x + Math.round((cb.width - 640) / 2), y: cb.y + 150, width: 640, height: 460 });
    await wait(150);
    overlays.add(quick);
    rec(true);
    await wait(300);
    await typeSlow('python docs link', quick.webContents);
    await wait(2000);
    overlays.delete(quick);
    quick.hide();
    win.focus();
    await wait(200);

    // 7. Assistant
    caption = 'Local AI assistant summarises your board, fully offline';
    await click('#aiToggle', 600);
    await click('#clearSel', 300);
    rec(false);
    await click('#aiSummarise', 0);
    // wait until text starts streaming (model warm-up is not recorded)
    for (let i = 0; i < 180; i++) { await wait(500); if ((await js('document.querySelector("#aiOutput").innerText.length')) > 40) break; }
    rec(true);
    await wait(4200);
    rec(false);
  } catch (e) {
    console.error('[demo] error', e);
  }
  fs.writeFileSync(path.join(out, 'timeline.json'), JSON.stringify(timeline));
  console.log(`[demo] ${timeline.length} frames, ${(clock / 1000).toFixed(1)}s recorded -> ${out}`);
  app.exit(0);
});
