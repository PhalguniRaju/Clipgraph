// End-to-end check with REAL input events (webContents.sendInputEvent), so
// hit-testing, pointer capture and hover behave exactly as for a user.
// Boots the app with an isolated profile and writes screenshots.
// Run: npx electron test/e2e.js <outDir>      (uses your real clipboard!)
const { app, clipboard, BrowserWindow, ClipboardItem, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'clipgraph-e2e'));
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'clipgraph-profile-')));
require('../main.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[e2e]', ...a);

app.whenReady().then(async () => {
  await clipboard.clear(); // start from an empty clipboard so leftovers from earlier runs aren't treated as seen
  await wait(2500);
  const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'));
  win.setSize(1440, 900);
  win.focus();
  await wait(500);
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const shot = async (name) => fs.writeFileSync(path.join(out, name), (await wc.capturePage()).toPNG());
  const count = () => js('document.querySelectorAll(".card").length');
  const edgeCount = () => js('document.querySelectorAll(".edge-group").length');
  let failures = 0;
  const check = (cond, msg) => { log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failures++; };

  // --- real input helpers ---
  const rectOf = (sel) => js(`(() => { const el = ${sel.startsWith('(') ? sel : `document.querySelector(${JSON.stringify(sel)})`}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
  const move = async (x, y) => { wc.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) }); await wait(30); };
  const down = (x, y, button = 'left', mods = []) => wc.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button, clickCount: 1, modifiers: mods });
  const up = (x, y, button = 'left', mods = []) => wc.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button, clickCount: 1, modifiers: mods });
  async function clickAt(x, y, opts = {}) {
    await move(x, y);
    down(x, y, opts.button || 'left', opts.mods || []);
    await wait(40);
    up(x, y, opts.button || 'left', opts.mods || []);
    await wait(opts.after ?? 350);
  }
  async function click(sel, opts = {}) {
    const r = await rectOf(sel);
    if (!r) throw new Error('not found: ' + sel);
    await clickAt(r.x + (opts.dx || 0), r.y + (opts.dy || 0), opts);
  }
  async function drag(x1, y1, x2, y2, mods = []) {
    await move(x1, y1);
    down(x1, y1, 'left', mods);
    for (let i = 1; i <= 12; i++) await move(x1 + ((x2 - x1) * i) / 12, y1 + ((y2 - y1) * i) / 12);
    up(x2, y2, 'left', mods);
    await wait(500);
  }
  const type = async (text) => { wc.insertText(text); await wait(100); };
  const key = async (keyCode, mods = []) => { wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: mods }); wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: mods }); await wait(250); };
  const cardSel = (text) => `([...document.querySelectorAll('.card')].find(c => c.textContent.includes(${JSON.stringify(text)})))`;

  try {
    // ---------- capture ----------
    const clips = [
      'https://docs.python.org/3/library/asyncio.html',
      'import asyncio\n\nasync def fetch(url):\n    async with session.get(url) as r:\n        return await r.json()\n\nasyncio.run(main())',
      'Asyncio lets Python run many network requests concurrently using an event loop instead of threads.',
      'Chocolate chip cookies: cream butter and sugar, add eggs, fold in flour and chocolate chips, bake at 180C for 12 minutes.',
      'Banana bread recipe — mash ripe bananas, mix with melted butter, sugar, flour and baking soda. Bake 60 minutes.',
      'const debounce = (fn, ms) => {\n  let t;\n  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };\n};',
    ];
    for (const c of clips) { await clipboard.writeText(c); await wait(1000); }
    await wait(800);
    check((await count()) === clips.length, `captured ${clips.length} clips`);
    const types = await js('[...document.querySelectorAll(".card")].map(c => c.className.match(/type-(\\w+)/)[1]).join(",")');
    check(types === 'url,code,text,text,text,code', 'detected types: ' + types);
    const lang = await js('document.querySelector(".card.type-code .lang").textContent');
    check(lang === 'Python', 'code card language detected: ' + lang);
    check(await js('!!document.querySelector(".card.type-code .hljs-keyword")'), 'code syntax highlighted');

    const png = fs.readFileSync(path.join(__dirname, 'test-image.png'));
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
    await wait(1300);
    check((await count()) === clips.length + 1, 'captured image');
    await clipboard.writeText(clips[2]);
    await wait(1200);
    check((await count()) === clips.length + 1, 'duplicate not re-added');

    const noOverlap = await js(`(() => { const cs = [...document.querySelectorAll('.card')].map(e => e.getBoundingClientRect());
      for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) { const a = cs[i], b = cs[j];
        if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) return false; } return true; })()`);
    check(noOverlap, 'new cards are placed without overlapping');

    // ---------- real click on a card copies it ----------
    await clipboard.writeText('unrelated text from another app');
    await wait(1100);
    const total0 = await count();
    await click(`(${cardSel('Chocolate chip')}.querySelector('.cv-text'))`);
    await wait(500);
    check((await clipboard.readText()).startsWith('Chocolate chip'), 'real click on card copies it to clipboard');
    check((await count()) === total0, 'copy-back not re-captured');

    await shot('00-cards.png');

    // ---------- every toolbar button with real clicks ----------
    await click('#captureToggle');
    check((await js('document.querySelector("#captureToggle .lbl").textContent')) === 'Paused', 'toolbar: capture toggle pauses');
    await click('#captureToggle');
    check((await js('document.querySelector("#captureToggle .lbl").textContent')) === 'Capturing', 'toolbar: capture toggle resumes');

    const z0 = await js('document.querySelector("#zoomLabel").textContent');
    await click('#zoomIn'); await wait(250);
    const z1 = await js('document.querySelector("#zoomLabel").textContent');
    check(parseInt(z1) > parseInt(z0), `toolbar: zoom in ${z0} → ${z1}`);
    await click('#zoomOut'); await wait(250);
    const z2 = await js('document.querySelector("#zoomLabel").textContent');
    check(parseInt(z2) < parseInt(z1), `toolbar: zoom out ${z1} → ${z2}`);
    await click('#fit'); await wait(400);
    const allVisible = await js(`(() => { const r = document.querySelector('#canvas').getBoundingClientRect();
      return [...document.querySelectorAll('.card')].every(e => { const b = e.getBoundingClientRect(); return b.left >= r.left - 1 && b.right <= r.right + 1 && b.top >= r.top && b.bottom <= r.bottom + 1; }); })()`);
    check(allVisible, 'toolbar: fit shows every card');

    await click('#newNote');
    check(!(await js('document.querySelector("#noteDialog").hidden')), 'toolbar: Note opens the note dialog');
    await type('Remember: bananas must be very ripe for banana bread');
    await click('#noteSave', { after: 900 });
    check((await count()) === total0 + 1, 'note saved as a card');

    await click('#suggestToggle', { after: 1200 });
    check(await js('document.querySelector("#suggestToggle").classList.contains("on")'), 'toolbar: Suggest links toggles on');
    await click('#suggestToggle');

    await click('#wsSwitch');
    const wsMenu = await js('[...document.querySelectorAll("#popover .menu-item")].map(b => b.textContent.trim())');
    check(wsMenu.some((t) => t.includes('Inbox')) && wsMenu.some((t) => t.includes('New workspace')), 'toolbar: workspace switcher menu: ' + wsMenu.join(' | '));
    await key('Escape');

    await click('#aiToggle', { after: 800 });
    check(!(await js('document.querySelector("#aiPanel").hidden')), 'toolbar: Assistant opens the panel');

    // ---------- semantic search by typing ----------
    for (let i = 0; i < 60; i++) { if ((await js('document.querySelector("#semanticStatus").className')).includes('ready')) break; await wait(1000); }
    await wait(1500);
    await click('#searchInput');
    await type('baking dessert');
    await wait(1200);
    const top = await js('document.querySelector("#resultList .row .row-title")?.textContent || ""');
    check(/cookies|Banana|bananas/i.test(top), 'semantic search top result: ' + top.slice(0, 50));
    await key('Escape');

    // ---------- auto-link ----------
    const auto = await edgeCount();
    check(auto > 0, `auto-linked related clips (${auto} connections)`);

    // ---------- organise (K-Means → collections) ----------
    await click('#organise', { after: 2200 });
    const colls = await js('[...document.querySelectorAll(".collection .coll-name")].map(e => e.textContent)');
    check(colls.length >= 2, 'toolbar: Organise created collections: ' + colls.join(' / '));
    const noOverlap2 = await js(`(() => { const cs = [...document.querySelectorAll('.card')].map(e => e.getBoundingClientRect());
      for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) { const a = cs[i], b = cs[j];
        if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) return false; } return true; })()`);
    check(noOverlap2, 'organised layout has no overlapping cards');
    await shot('01-organised.png');

    // ---------- drag a card into another collection ----------
    const noteRect = await rectOf(`(${cardSel('very ripe')}.querySelector('.card-head'))`);
    const targetColl = await js(`(() => { const note = ${cardSel('very ripe')}.getBoundingClientRect(); const cx = note.left + note.width / 2, cy = note.top + note.height / 2;
      const cs = [...document.querySelectorAll('.collection')].map(e => ({ id: e.dataset.id, r: e.getBoundingClientRect() }));
      const other = cs.find(c => !(cx > c.r.left && cx < c.r.right && cy > c.r.top && cy < c.r.bottom));
      return other ? { id: other.id, x: other.r.left + other.r.width / 2, y: other.r.bottom - 30 } : null; })()`);
    if (targetColl) {
      await drag(noteRect.x, noteRect.y, targetColl.x, targetColl.y);
      const inside = await js(`(() => { const n = ${cardSel('very ripe')}.getBoundingClientRect(); const c = document.querySelector('.collection[data-id="${targetColl.id}"]').getBoundingClientRect();
        return n.left >= c.left && n.right <= c.right && n.top >= c.top && n.bottom <= c.bottom; })()`);
      check(inside, 'dragging a card into a collection moves it there (collection grows to fit)');
    } else check(false, 'found a second collection to drag into');

    // ---------- hover actions: delete via the hover toolbar ----------
    await click('#fit'); await wait(400);
    const before = await count();
    const del = await rectOf(cardSel('unrelated text'));
    await move(del.x, del.y);
    await wait(450);
    check(await js(`parseFloat(getComputedStyle(${cardSel('unrelated text')}.querySelector('.card-actions')).opacity) > 0.9`), 'actions appear on hover');
    check(await js(`getComputedStyle(${cardSel('Banana bread')}.querySelector('.card-actions')).opacity === '0'`), 'actions hidden when not hovered');
    await click(`(${cardSel('unrelated text')}.querySelector('[data-act="delete"]'))`, { after: 600 });
    check((await count()) === before - 1, 'hover action: delete removes the card');

    // ---------- right-click context menu ----------
    const ctxR = await rectOf(cardSel('const debounce'));
    await clickAt(ctxR.x, ctxR.y + 20, { button: 'right' });
    const menu = await js('[...document.querySelectorAll("#popover .menu-item .mi-label")].map(b => b.textContent)');
    check(menu.includes('Pin above other apps') && menu.includes('Delete') && menu.includes('Move to workspace'), 'context menu: ' + menu.join(', '));
    await key('Escape');

    // ---------- floating pin window ----------
    const pinR = await rectOf(cardSel('Asyncio lets'));
    await move(pinR.x, pinR.y);
    await click(`(${cardSel('Asyncio lets')}.querySelector('[data-act="pin"]'))`, { after: 1500 });
    const pinWin = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('pin.html'));
    check(!!pinWin && pinWin.isAlwaysOnTop(), 'pin opens an always-on-top floating window');
    check((await js('document.querySelectorAll("#pinList .row").length')) === 1, 'sidebar lists the pinned card');
    if (pinWin) {
      await clipboard.writeText('x');
      await wait(900);
      const pr = await pinWin.webContents.executeJavaScript('(() => { const r = document.querySelector(\'[data-act="copy"]\').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
      pinWin.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(pr.x), y: Math.round(pr.y), button: 'left', clickCount: 1 });
      pinWin.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(pr.x), y: Math.round(pr.y), button: 'left', clickCount: 1 });
      await wait(600);
      check((await clipboard.readText()).startsWith('Asyncio lets'), 'pin window copy button copies the card');
      fs.writeFileSync(path.join(out, '03-pin.png'), (await pinWin.webContents.capturePage()).toPNG());
      const ur = await pinWin.webContents.executeJavaScript('(() => { const r = document.querySelector(\'[data-act="unpin"]\').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()');
      pinWin.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(ur.x), y: Math.round(ur.y), button: 'left', clickCount: 1 });
      pinWin.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(ur.x), y: Math.round(ur.y), button: 'left', clickCount: 1 });
      await wait(900);
      check(pinWin.isDestroyed() && (await js('document.querySelectorAll("#pinList .row").length')) === 0, 'unpin closes the window and clears the sidebar');
    }

    // ---------- quick search overlay ----------
    check(globalShortcut.isRegistered('CommandOrControl+Alt+V') || globalShortcut.isRegistered('CommandOrControl+Shift+Space'), 'global quick-search shortcut registered');
    const quick = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('quick.html'));
    quick.show(); quick.focus(); quick.webContents.send('quick:open');
    await wait(500);
    quick.webContents.insertText('python docs link');
    await wait(1200);
    const qTop = await quick.webContents.executeJavaScript('document.querySelector(".quick-row.active .q-title")?.textContent');
    check(qTop === 'docs.python.org', 'quick search finds the link: ' + qTop);
    fs.writeFileSync(path.join(out, '04-quick.png'), (await quick.webContents.capturePage()).toPNG());
    quick.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    await wait(700);
    check((await clipboard.readText()) === clips[0] && !quick.isVisible(), 'Enter copies the result and hides the overlay');

    // ---------- assistant: board summary + save ----------
    win.focus();
    await clickAt(700, 860); // empty canvas → clears selection
    await click('#aiSummarise');
    for (let i = 0; i < 240; i++) { await wait(1000); if (i > 1 && (await js('document.querySelector("#askBtn").title === "Ask (Enter)" && !document.querySelector(".cursor")'))) break; }
    const summary = await js('document.querySelector("#aiOutput").innerText');
    log('summary:', summary.slice(0, 160).replace(/\s+/g, ' '));
    check(summary.length > 60, 'assistant summarised the board');
    const c0 = await count(), e0 = await edgeCount();
    await click('#pinSummary', { after: 1200 });
    check((await count()) === c0 + 1 && (await edgeCount()) > e0, 'summary saved as a card linked to its sources');
    await shot('02-assistant.png');

    // ---------- workspaces via sidebar ----------
    await click('#addWs');
    await type('Research');
    await key('Return');
    await wait(900);
    check((await js('document.querySelector("#wsName").textContent')) === 'Research' && (await count()) === 0, 'new workspace via toolbar +');
    await click('(document.querySelector("#wsList .row"))', { after: 900 });
    const total = await count();
    check(total === c0 + 1, 'sidebar workspace row switches back');
    wc.reload();
    await new Promise((r) => wc.once('did-finish-load', r));
    await wait(1800);
    check((await count()) === total && (await js('document.querySelectorAll(".collection").length')) >= 2, 'cards and collections persist after reload');
  } catch (e) {
    console.error('[e2e] error', e);
    failures++;
  }
  log(failures ? `${failures} FAILURE(S)` : 'ALL CHECKS PASSED', '-> screenshots in', out);
  app.exit(failures ? 1 : 0);
});
