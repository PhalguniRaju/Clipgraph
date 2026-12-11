/* Floating pinned card: an always-on-top window for one clipboard card. */
'use strict';
const api = window.clip;
const id = Number(new URLSearchParams(location.search).get('id'));
let card = null;

const ICONS = { copy: 'copy', minimize: 'minus', unpin: 'pin-off', close: 'x' };
document.querySelectorAll('.pin-actions button').forEach((b) => { b.innerHTML = icon(ICONS[b.dataset.act], 14); });

function flash(msg) {
  const t = document.getElementById('pinToast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { t.hidden = true; }, 1200);
}
async function act(a) {
  try {
    if (a === 'copy') { await api.card.copy(id); flash('Copied — paste with Ctrl V'); }
    else if (a === 'minimize') await api.pin.minimize();
    else if (a === 'unpin') await api.pin.unpin(id);
    else if (a === 'close') await api.pin.close(id);
    else if (a === 'open' && card) await api.link.open(card.content);
  } catch (e) { flash(e.message); }
}
document.querySelector('.pin-actions').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) act(b.dataset.act);
});
document.getElementById('pinBody').addEventListener('click', (e) => {
  const a = e.target.closest('[data-act]')?.dataset.act;
  if (a) { e.preventDefault(); act(a); return; }
  act('copy'); // clicking the content copies it, same as on the canvas
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') act('close');
  if (e.ctrlKey && e.key.toLowerCase() === 'c' && !window.getSelection().toString()) act('copy');
});

(async () => {
  try {
    card = await api.card.get(id);
    if (!card) throw new Error('This card no longer exists');
    document.title = CV.autoTitle(card);
    document.getElementById('pinTitle').textContent = CV.autoTitle(card);
    document.getElementById('pinIcon').innerHTML = icon(CV.typeIcon(card.type), 13);
    CV.renderBody(card, document.getElementById('pinBody'), { full: true });
  } catch (e) {
    document.getElementById('pinBody').textContent = e.message;
  }
})();
