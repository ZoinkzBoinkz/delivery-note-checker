// Tutorial page: describes the boxes and buttons of the checker in the chosen language.
import { t, setLang, applyStatic } from './i18n.js';

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function render() {
  applyStatic();
  document.title = `${t('title')} · ${t('helpTitle')}`;
  document.getElementById('help').innerHTML = t('help').map(([h, p]) => `<section class="helpitem"><h2>${esc(h)}</h2><p>${esc(p)}</p></section>`).join('');
}
document.querySelectorAll('[data-lang]').forEach(b => b.addEventListener('click', () => { setLang(b.dataset.lang); render(); }));
// keep in step when the language is switched in the checker tab
window.addEventListener('storage', e => { if (e.key === 'dnc-lang' && e.newValue) { setLang(e.newValue); render(); } });
render();
