/* Shared, content-aware card rendering used by the canvas, floating pins and quick search. */
'use strict';

const CV = (() => {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const LANGS = ['javascript', 'typescript', 'python', 'java', 'c', 'cpp', 'csharp', 'go', 'rust', 'sql', 'bash', 'powershell', 'json', 'xml', 'css', 'php', 'ruby', 'yaml', 'kotlin', 'swift', 'markdown'];
  const LANG_LABEL = { javascript: 'JavaScript', typescript: 'TypeScript', python: 'Python', java: 'Java', c: 'C', cpp: 'C++', csharp: 'C#', go: 'Go', rust: 'Rust', sql: 'SQL', bash: 'Shell', powershell: 'PowerShell', json: 'JSON', xml: 'HTML', css: 'CSS', php: 'PHP', ruby: 'Ruby', yaml: 'YAML', kotlin: 'Kotlin', swift: 'Swift', markdown: 'Markdown' };
  const hlCache = new Map();

  function highlight(code) {
    const key = code.length + ':' + code.slice(0, 200);
    if (hlCache.has(key)) return hlCache.get(key);
    let out = { html: esc(code), language: null };
    try {
      if (window.hljs) {
        const r = window.hljs.highlightAuto(code, LANGS);
        out = { html: r.value, language: r.relevance >= 3 ? r.language : null };
      }
    } catch { /* fall back to plain text */ }
    if (hlCache.size > 400) hlCache.clear();
    hlCache.set(key, out);
    return out;
  }

  function normUrl(u) {
    const t = String(u).trim();
    return /^www\./i.test(t) ? 'https://' + t : t;
  }
  function urlParts(c) {
    try {
      const u = new URL(normUrl(c.content));
      return { host: u.hostname.replace(/^www\./, ''), path: (u.pathname + u.search).replace(/\/$/, '') || '', href: u.toString(), origin: u.origin };
    } catch {
      return { host: c.content.trim().slice(0, 40), path: '', href: null, origin: null };
    }
  }

  function autoTitle(c) {
    if (c.title) return c.title;
    if (c.type === 'url') return urlParts(c).host || 'Link';
    if (c.type === 'image') return 'Image';
    const first = c.content.trim().split(/\r?\n/).find((l) => l.trim()) || '';
    return first.length > 60 ? first.slice(0, 60) + '…' : first;
  }
  const preview = (c) => (c.type === 'image' ? 'Image' : c.content.replace(/\s+/g, ' ').trim().slice(0, 140));
  const imgSrc = (c) => `clipimg://img/${encodeURIComponent(c.content)}`;
  const typeIcon = (t) => ({ text: 'align-left', code: 'code', url: 'link', image: 'image' }[t] || 'file-text');

  function relTime(ts) {
    const s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 60) return 'now';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h';
    if (s < 86400 * 7) return Math.floor(s / 86400) + 'd';
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function favicon(origin, host) {
    const letter = esc((host || '?')[0].toUpperCase());
    if (!origin) return `<span class="fav mono">${letter}</span>`;
    return `<span class="fav" data-letter="${letter}"><img src="${esc(origin)}/favicon.ico" alt=""></span>`;
  }

  /**
   * Render a card's body. opts.full renders everything (viewer); otherwise a
   * bounded preview that fits the card.
   */
  function renderBody(c, el, opts = {}) {
    const limit = opts.full ? Infinity : 4000;
    el.innerHTML = '';
    [...el.classList].filter((k) => k === 'cv' || k === 'full' || k.startsWith('cv-')).forEach((k) => el.classList.remove(k));
    el.classList.add('cv', `cv-${c.type}`);
    if (opts.full) el.classList.add('full');
    if (c.type === 'image') {
      el.innerHTML = `<div class="cv-img"><img src="${imgSrc(c)}" alt="${esc(c.title || 'Clipboard image')}" draggable="false"></div>`;
      el.querySelector('img').onerror = () => { el.innerHTML = '<div class="cv-missing">Image file is missing</div>'; };
    } else if (c.type === 'code') {
      const code = c.content.length > limit ? c.content.slice(0, limit) : c.content;
      const { html, language } = highlight(code);
      el.innerHTML = `<div class="cv-code-head"><span class="lang">${esc(LANG_LABEL[language] || 'Code')}</span><span class="lines">${c.content.split('\n').length} lines</span><button class="cv-copy" data-act="copy" title="Copy code">${icon('copy', 13)}<span>Copy</span></button></div><pre class="cv-pre"><code class="hljs">${html}</code></pre>`;
    } else if (c.type === 'url') {
      const p = urlParts(c);
      el.innerHTML = `<div class="cv-url">${favicon(p.origin, p.host)}<div class="cv-url-text"><div class="host">${esc(p.host)}</div><a class="path" data-act="open" href="#" title="Open ${esc(p.href || '')}">${esc(p.path || p.href || c.content)}</a></div><button class="cv-open" data-act="open" title="Open in browser">${icon('external-link', 14)}</button></div>`;
      const fav = el.querySelector('.fav img');
      if (fav) fav.onerror = () => { const f = fav.parentNode; f.classList.add('mono'); f.textContent = f.dataset.letter; };
    } else {
      const text = c.content.length > limit ? c.content.slice(0, limit) : c.content;
      el.innerHTML = `<div class="cv-text">${esc(text)}</div>`;
    }
    return el;
  }

  return { esc, autoTitle, preview, imgSrc, typeIcon, relTime, renderBody, urlParts, highlight, LANG_LABEL };
})();
window.CV = CV;
