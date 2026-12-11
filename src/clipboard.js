// Clipboard watcher (Electron 45+ async clipboard API): polls the system clipboard, classifies new content and
// emits it. Writes made by ClipGraph itself are ignored so re-copying a card
// does not create a duplicate.
const crypto = require('crypto');
const fs = require('fs');
const { clipboard, nativeImage, ClipboardItem } = require('electron');

const URL_RE = /^(https?:\/\/|www\.)[^\s]+$/i;
const MAX_TEXT = 200_000; // ignore absurdly large clipboard payloads

function sha(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Heuristic code detector: looks for syntax density typical of source code.
function looksLikeCode(text) {
  const lines = text.split(/\r?\n/);
  if (text.length < 12) return false;
  let score = 0;
  const kw = /\b(function|const|let|var|return|import|export|class|def|elif|lambda|public|private|static|void|int|struct|fn|impl|package|#include|SELECT|FROM|WHERE|INSERT|async|await|=>|console\.log|print\()/;
  if (kw.test(text)) score += 2;
  if (/[{};]\s*$/m.test(text)) score += 1;
  if (/^\s{2,}\S/m.test(text) && lines.length > 1) score += 1;
  if (/[=!<>]==?|\(\)|\[\]|::|->|&&|\|\|/.test(text)) score += 1;
  if (/^\s*(\/\/|#|\/\*|<!--|--)/m.test(text)) score += 1;
  if (/^\s*<\/?[a-z][\w-]*[^>]*>/im.test(text)) score += 1;
  const symbolRatio = (text.match(/[{}()[\];=<>]/g) || []).length / text.length;
  if (symbolRatio > 0.04) score += 1;
  // Prose penalty: long sentences with many plain words
  if (/[a-z]{3,}[,.] [A-Za-z]/.test(text) && symbolRatio < 0.02) score -= 2;
  return score >= 3;
}

function classifyText(text) {
  const t = text.trim();
  if (URL_RE.test(t)) return 'url';
  if (looksLikeCode(text)) return 'code';
  return 'text';
}

class ClipboardWatcher {
  constructor({ onCapture, onError, interval = 700 }) {
    this.onCapture = onCapture;
    this.onError = onError || ((e) => console.error('[clipboard]', e));
    this.interval = interval;
    this.timer = null;
    this.paused = false;
    this.lastSig = null;
    this.busy = false;
    this.lastImageCheck = 0;
    this.lastErrorAt = 0;
  }

  async start() {
    // Prime with current clipboard so content copied before launch isn't captured.
    try { this.lastSig = (await this.snapshot(true)).sig; } catch {}
    this.timer = setInterval(() => this.poll(), this.interval);
  }
  stop() {
    clearInterval(this.timer);
  }
  async setPaused(p) {
    this.paused = p;
    if (!p) {
      try { this.lastSig = (await this.snapshot(true)).sig; } catch {}
    }
  }

  // Electron 45+ exposes an async, W3C-style clipboard API.
  async snapshot(forceImage = false) {
    const text = await clipboard.readText();
    if (text && text.trim()) return { sig: 'txt:' + sha(text), kind: 'text', text };
    // Re-encoding a large image every tick is costly: when the clipboard still
    // holds the image we last saw, only re-check it every few seconds.
    const now = Date.now();
    if (!forceImage && this.lastSig?.startsWith('img:') && now - this.lastImageCheck < 2500) {
      return { sig: this.lastSig, kind: 'same' };
    }
    this.lastImageCheck = now;
    if (await clipboard.has('image/png')) {
      const items = await clipboard.read();
      const item = items.find((i) => i.types.includes('image/png'));
      if (item) {
        const png = Buffer.from(await (await item.getType('image/png')).arrayBuffer());
        if (png.length) return { sig: 'img:' + sha(png), kind: 'image', png };
      }
    }
    return { sig: 'empty', kind: 'empty' };
  }

  async poll() {
    if (this.paused || this.busy) return;
    this.busy = true;
    try {
      const s = await this.snapshot();
      if (s.sig === this.lastSig) return;
      this.lastSig = s.sig;
      if (s.kind === 'text') {
        if (s.text.length > MAX_TEXT) throw new Error('Clipboard text too large, skipped');
        this.onCapture({ type: classifyText(s.text), content: s.text, hash: sha(s.text) });
      } else if (s.kind === 'image') {
        const img = nativeImage.createFromBuffer(s.png);
        if (img.isEmpty()) throw new Error('Unsupported clipboard image');
        this.onCapture({ type: 'image', png: s.png, hash: s.sig.slice(4), size: img.getSize() });
      }
    } catch (e) {
      // Avoid flooding the UI if the clipboard is temporarily locked by another app.
      if (Date.now() - this.lastErrorAt > 5000) this.onError(e);
      this.lastErrorAt = Date.now();
    } finally {
      this.busy = false;
    }
  }

  // Write a card back to the system clipboard without re-capturing it.
  async write(card, imagePath) {
    if (card.type === 'image') {
      const png = fs.readFileSync(imagePath);
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
      this.lastSig = 'img:' + sha(png);
      this.lastImageCheck = Date.now();
    } else {
      await clipboard.writeText(card.content);
      this.lastSig = 'txt:' + sha(card.content);
    }
  }
}

module.exports = { ClipboardWatcher, classifyText, looksLikeCode };
