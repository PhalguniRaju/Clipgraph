/* Quick clipboard retrieval overlay, opened with a global shortcut. */
'use strict';
const api = window.clip;
const input = document.getElementById('qInput');
const list = document.getElementById('qList');
let items = [];
let index = 0;
let seq = 0;
document.getElementById('qIcon').innerHTML = icon('search', 18);

function render() {
  list.innerHTML = '';
  if (!items.length) {
    list.innerHTML = `<div class="quick-empty">${input.value.trim() ? 'No matching clips' : 'Nothing saved yet'}</div>`;
  }
  items.forEach((it, i) => {
    const c = it.card;
    const row = document.createElement('div');
    row.className = 'quick-row' + (i === index ? ' active' : '');
    const thumb = c.type === 'image' ? `<img class="q-thumb" src="${CV.imgSrc(c)}" alt="">` : `<span class="q-ic">${icon(CV.typeIcon(c.type), 15)}</span>`;
    row.innerHTML = `${thumb}<div class="q-text"><div class="q-title">${CV.esc(CV.autoTitle(c))}</div><div class="q-prev">${CV.esc(c.type === 'image' ? 'Image' : CV.preview(c))}</div></div><span class="q-meta">${CV.esc(it.workspaceName || '')} · ${CV.relTime(c.updated_at)}</span>`;
    row.onmousemove = () => { if (index !== i) { index = i; highlight(); } };
    row.onclick = () => choose(i);
    list.appendChild(row);
  });
  document.getElementById('qCount').textContent = items.length ? `${items.length} clip${items.length > 1 ? 's' : ''}` : '';
}
function highlight() {
  [...list.children].forEach((r, i) => r.classList.toggle('active', i === index));
  list.children[index]?.scrollIntoView({ block: 'nearest' });
}
async function load() {
  const q = input.value.trim();
  const s = ++seq;
  try {
    const res = q ? await api.semantic.search(q, 'all') : await api.quick.recent();
    if (s !== seq) return;
    items = res;
    index = 0;
    render();
  } catch (e) {
    list.innerHTML = `<div class="quick-empty">${CV.esc(e.message)}</div>`;
  }
}
async function choose(i) {
  const it = items[i];
  if (!it) return;
  try { await api.quick.copy(it.card.id); } catch (e) { list.insertAdjacentHTML('afterbegin', `<div class="quick-empty">${CV.esc(e.message)}</div>`); }
}
let t;
input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 120); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { api.quick.hide(); return; }
  if (e.key === 'ArrowDown') { e.preventDefault(); index = Math.min(items.length - 1, index + 1); highlight(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); index = Math.max(0, index - 1); highlight(); }
  if (e.key === 'Enter') { e.preventDefault(); if (e.ctrlKey) api.quick.openMain(); else choose(index); }
});
api.on.quickOpen(() => {
  input.value = '';
  input.focus();
  load();
});
load();
