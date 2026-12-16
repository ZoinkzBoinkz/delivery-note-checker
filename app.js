import * as pdfjsLib from './lib/pdfjs/pdf.min.mjs';
import { parsePO, parseNote, reconcile, eanValid, poIndexForEan, itemsToText, mergePOs, combineNotes, noteNumberOf } from './core.js';
import { cleanForOcr, looksSideways, rotateImage } from './preprocess.js';
import { buildWorkbook, barcodeSvg, barcodeFormat } from './xlsx.js';
import { t, setLang, getLang, applyStatic } from './i18n.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./lib/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const PDF_OPTS = { wasmUrl: new URL('./lib/pdfjs/wasm/', import.meta.url).href, isEvalSupported: false };

const $ = id => document.getElementById(id);
const state = { noteFiles: [], poFiles: [], po: null, note: null, links: {}, pagesText: [] };
window.__state = state; // handy for debugging in the console

// ------------------------------------------------------------------ file inputs
function wireDrop(zoneId, inputId, onFiles) {
  const zone = $(zoneId), input = $(inputId);
  // clear the input afterwards so the same file can be picked again after removing it
  input.addEventListener('change', () => { onFiles([...input.files]); input.value = ''; });
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('over'); onFiles([...e.dataTransfer.files]); });
}
// files are added to what is already there; each box has its own clear button and a × per file
const fileKey = f => f.name + ':' + f.size + ':' + f.lastModified;
function addTo(list, files) { for (const f of files) if (!list.some(g => fileKey(g) === fileKey(f))) list.push(f); }
wireDrop('dropNote', 'fileNote', files => {
  // a PO dropped onto the note box by mistake: route it
  const pos = files.filter(f => /\bPO\b|order|tellimus/i.test(f.name) && /\.pdf$/i.test(f.name) && files.length > 1);
  if (pos.length) { addPOs(pos); files = files.filter(f => !pos.includes(f)); }
  addTo(state.noteFiles, files); showNames(); updateBtn();
});
wireDrop('dropPO', 'filePO', files => addPOs(files));
function addPOs(files) {
  addTo(state.poFiles, files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf'));
  showNames(); updateBtn();
}
function showNames() {
  const chips = (list, which) => list.map((f, i) => `<span class="chip">${esc(f.name)}<button type="button" class="x" data-which="${which}" data-i="${i}" title="${esc(t('remove'))}">×</button></span>`).join('');
  $('nameNote').innerHTML = state.noteFiles.length ? chips(state.noteFiles, 'note') : esc(t('noteDrop'));
  $('namePO').innerHTML = state.poFiles.length ? chips(state.poFiles, 'po') : esc(t('poDrop'));
  $('clearNote').hidden = !state.noteFiles.length;
  $('clearPO').hidden = !state.poFiles.length;
}
// buttons sit inside the drop box <label>: keep them from opening the file dialog
for (const id of ['dropNote', 'dropPO']) $(id).addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const list = (b.dataset.which || (id === 'dropNote' ? 'note' : 'po')) === 'note' ? state.noteFiles : state.poFiles;
  if (b.classList.contains('x')) list.splice(+b.dataset.i, 1); else list.length = 0;
  showNames(); updateBtn();
});
function updateBtn() { $('btnRun').disabled = !state.noteFiles.length; }
$('btnReset').onclick = () => location.reload();

// ------------------------------------------------------------------ progress
function progress(frac, text) {
  $('progress').hidden = false;
  $('barFill').style.width = Math.round(frac * 100) + '%';
  if (text) { state.statusText = typeof text === 'function' ? text : () => text; $('status').textContent = state.statusText(); }
}

// ------------------------------------------------------------------ language
function switchLang(l) {
  setLang(l); applyStatic(); showNames();
  if (state.statusText && !$('progress').hidden) $('status').textContent = state.statusText();
  if (state.note && !$('results').hidden) render();
}
document.querySelectorAll('[data-lang]').forEach(b => b.addEventListener('click', () => switchLang(b.dataset.lang)));
applyStatic(); showNames();

// ------------------------------------------------------------------ OCR
let workerPromise = null;
function getWorker(onProgress) {
  if (!workerPromise) {
    const base = new URL('./lib/', import.meta.url).href;
    workerPromise = Tesseract.createWorker(['est', 'eng', 'fin', 'deu'], 1, {
      workerPath: base + 'tesseract/worker.min.js',
      corePath: base + 'tesseract/',
      langPath: base + 'lang',
      gzip: true,
      workerBlobURL: false,
      logger: m => onProgress && onProgress(m),
    }).then(async w => {
      await w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
      return w;
    });
  }
  return workerPromise;
}

const TARGET_W = 2480; // ~300 dpi for A4

async function pdfPagesToCanvases(file) {
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), ...PDF_OPTS }).promise;
  const out = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    // digital PDF with a real text layer? use it directly
    const tc = await page.getTextContent();
    const text = itemsToText(tc.items.map(i => ({ str: i.str, x: i.transform[4], y: i.transform[5] })));
    if (text.replace(/\s/g, '').length > 300) { out.push({ text, label: `${file.name} p${p}` }); continue; }
    const vp1 = page.getViewport({ scale: 1 });
    const scale = TARGET_W / Math.min(vp1.width, vp1.height) * (vp1.width > vp1.height ? vp1.width / vp1.height : 1);
    const vp = page.getViewport({ scale: Math.min(scale, 6) });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp, canvas: c }).promise;
    out.push({ canvas: c, label: `${file.name} p${p}` });
  }
  return out;
}

async function imageToCanvas(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  let s = TARGET_W / Math.min(bmp.width, bmp.height) * (bmp.width > bmp.height ? bmp.width / bmp.height : 1);
  if (bmp.width * s > 4000) s = 4000 / bmp.width;
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  return [{ canvas: c, label: file.name }];
}

function imageDataToCanvas(r) {
  const c = document.createElement('canvas');
  c.width = r.width; c.height = r.height;
  c.getContext('2d', { willReadFrequently: true }).putImageData(new ImageData(r.data, r.width, r.height), 0, 0);
  return c;
}

async function ocrNote(files) {
  progress(0.02, () => t('readingFiles'));
  const pages = [];
  for (const f of files) {
    const isPdf = /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
    const ps = isPdf ? await pdfPagesToCanvases(f) : await imageToCanvas(f);
    ps.forEach(p => { p.file = f.name + ':' + f.size + ':' + f.lastModified; p.pdf = isPdf; });
    pages.push(...ps);
  }
  const texts = [];
  let worker = null;
  for (let i = 0; i < pages.length; i++) {
    const pg = pages[i];
    if (pg.text != null) { texts.push(pg.text); continue; }
    if (!worker) {
      progress(0.05, () => t('loadingOcr'));
      worker = await getWorker();
    }
    progress(0.08 + 0.9 * i / pages.length, () => t('ocrPage', i + 1, pages.length));
    let canvas = pg.canvas;
    let ctx = canvas.getContext('2d', { willReadFrequently: true });
    let img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const orig = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
    cleanForOcr(img);
    if (looksSideways(img).sideways) {
      // page printed sideways: try both quarter turns on a strip and keep the one the OCR reads best
      progress(0.08 + 0.9 * i / pages.length, () => t('ocrTurn', i + 1, pages.length));
      let best = null;
      for (const deg of [90, 270]) {
        const r = rotateImage(orig, deg);
        cleanForOcr(r);   // clean after turning: table rules and barcode digits come out better
        const c = imageDataToCanvas(r);
        const rect = { left: 0, top: Math.round(r.height * 0.3), width: r.width, height: Math.round(r.height * 0.2) };
        const { data } = await worker.recognize(c, { rectangle: rect });
        if (!best || data.confidence > best.conf) best = { conf: data.confidence, r, deg };
      }
      img = best.r; canvas = imageDataToCanvas(img); ctx = canvas.getContext('2d', { willReadFrequently: true });
      pg.rotated = best.deg; pg.label += ` (${best.deg}°)`;
    }
    ctx.putImageData(img instanceof ImageData ? img : new ImageData(img.data, img.width, img.height), 0, 0);
    const { data } = await worker.recognize(canvas);
    texts.push(data.text);
  }
  return { texts, labels: pages.map(p => p.label), pageSrc: pages.map(p => ({ file: p.file, pdf: p.pdf })) };
}

async function readPO(file) {
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), ...PDF_OPTS }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const tc = await (await doc.getPage(p)).getTextContent();
    pages.push({ items: tc.items.map(i => ({ str: i.str, x: i.transform[4], y: i.transform[5] })) });
  }
  return parsePO(pages);
}

// ------------------------------------------------------------------ run
$('btnRun').onclick = async () => {
  $('btnRun').disabled = true; $('results').hidden = true;
  try {
    state.po = null; state.links = {};
    const warn = [];
    if (state.poFiles.length) {
      const pos = [];
      for (const [i, f] of state.poFiles.entries()) {
        progress(0.01, () => t('readingPO', i + 1, state.poFiles.length));
        const po = await readPO(f);
        if (po.lines.length) pos.push(po); else warn.push(() => t('noPOLines', f.name));
      }
      state.po = mergePOs(pos);
    }
    const { texts, labels, pageSrc } = await ocrNote(state.noteFiles);
    state.pagesText = texts; state.labels = labels; state.pageSrc = pageSrc;
    // Split the pages into delivery notes: a page printing a new note number starts a new note;
    // pages without a number belong to the note before them.
    // A new PDF file starts a new note (unless it repeats the same number); a photo without a
    // readable number is taken as the next page of the note before it.
    const groups = [];
    texts.forEach((t, i) => {
      const no = noteNumberOf(t);
      const last = groups[groups.length - 1];
      const src = state.pageSrc[i], newFile = i > 0 && src.file !== state.pageSrc[i - 1].file;
      const startsNew = !last || (no && last.no && no !== last.no) || (newFile && src.pdf && !(no && no === last.no));
      if (startsNew) groups.push({ no, pages: [i] });
      else { last.pages.push(i); if (!last.no) last.no = no; }
    });
    state.groups = groups;
    const parsed = groups.map(g => parseNote(g.pages.map(i => texts[i]), state.po));
    // pages left out (invoice pages next to a packing list, second copies), numbered as in the upload
    const skipped = [];
    parsed.forEach((n, gi) => (n.meta.skipped || []).forEach(sk => {
      const pg = sk.pages.map(p => groups[gi].pages[p - 1] + 1);
      skipped.push(() => t(sk.reason === 'invoice' ? 'skippedInvoice' : 'skippedCopy', pg.length, pageList(pg)));
    }));
    state.skipped = skipped;
    const turned = state.labels.filter(l => /\(\d+°\)$/.test(l)).length;
    if (turned) skipped.push(() => t('turned', turned));
    state.note = combineNotes(parsed);
    const nLines = state.note.items.length, nPages = texts.length, nNotes = groups.length, nOrders = state.po ? state.po.orderNos.length : null;
    progress(1, () => [t('done', nLines, nPages, nNotes, nOrders), ...skipped.map(f => f()), ...warn.map(f => f())].join(' '));
    render();
  } catch (e) {
    console.error(e);
    progress(0, t('error') + (e && e.message || e));
  } finally { $('btnRun').disabled = false; }
};
function pageList(pg) {
  // 1,2,3,5 -> "1–3, 5"
  const out = []; let a = pg[0], b = pg[0];
  for (const p of [...pg.slice(1), null]) { if (p === b + 1) { b = p; continue; } out.push(a === b ? `${a}` : `${a}–${b}`); a = b = p; }
  return t('pageAbbr') + ' ' + out.join(', ');
}
function alertBox(msg) { $('status').textContent = msg; }

// ------------------------------------------------------------------ render
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
let rec = null;

function render() {
  const { po, note } = state;
  rec = reconcile(note, po, state.links);
  state.rec = rec;
  $('results').hidden = false;
  const multiNote = rec.noteTotals.length > 1;
  const multiPO = po && po.orderNos.length > 1;
  const tick = v => v ? '✓' : v === false ? '✗' : '';

  // summary cards
  const cards = [];
  // delivery notes
  cards.push(`<div class="card ${rec.noteTotals.some(t => t.linesOk === false || t.qtyOk === false) ? 'bad' : rec.noteTotals.every(t => t.noteLines != null) ? 'ok' : 'warn'}">
    <h3>${t(multiNote ? 'notesCardMulti' : 'notesCard')}</h3>
    ${rec.noteTotals.map(nt => `<div><b>${esc(nt.noteNo || t('noNumber'))}</b> ${esc(nt.date || '')}: ${t('linesPcs', nt.lines, nt.qty)}
      ${nt.noteLines != null || nt.noteQty != null ? ` · ${t('printed')} ${nt.noteLines ?? '?'} ${tick(nt.linesOk)} / ${nt.noteQty ?? '?'} ${tick(nt.qtyOk)}` : ' · ' + t('noTotals')}</div>`).join('')}
    ${multiNote ? `<div class="big">${t('total')} ${t('linesPcs', rec.totals.lines, rec.totals.qty)}</div>` : ''}
    ${(state.skipped || []).map(f => `<div class="muted">${esc(f())}</div>`).join('')}</div>`);
  // orders + barcodes
  const orderNos = po ? po.orderNos : rec.ordersOnNotes;
  cards.push(`<div class="card ${!orderNos.length ? 'warn' : rec.orderOk ? 'ok' : 'bad'}"><h3>${t('orderCard')}</h3>
    ${orderNos.length ? orderNos.map((o, i) => `<div class="big">${esc(o)}</div><div class="orderbc" id="orderBc${i}"></div>`).join('') : `<div class="big">${t('notFound')}</div>`}
    ${rec.unknownOrders.length ? `<div>${esc(t('unknownOrders', rec.unknownOrders.join(', ')))}</div>` : ''}
    ${rec.misreadOrders?.length ? `<div class="muted">${esc(t('misreadOrders', rec.misreadOrders.join(', ')))}</div>` : ''}</div>`);
  const badEan = rec.items.filter(i => i.ean && !eanValid(i.ean)).length;
  const noEan = rec.items.filter(i => !i.ean).length;
  cards.push(`<div class="card ${badEan ? 'bad' : noEan ? 'warn' : 'ok'}"><h3>${t('eanCard')}</h3><div class="big">${badEan ? t('invalid', badEan) : t('allValid')}</div>${noEan ? t('noEan', noEan) : ''}</div>`);
  if (po) {
    for (const o of rec.perOrder) {
      cards.push(`<div class="card ${o.matches ? 'ok' : 'bad'}"><h3>${esc(t('compared', o.orderNo))}</h3>
        <div class="big">${t(o.matches ? 'matches' : 'noMatch')}</div>
        ${t('orderStats', o)}</div>`);
    }
    const extra = rec.items.filter(i => !i.po).length;
    if (extra) cards.push(`<div class="card bad"><h3>${t('notOnAny')}</h3><div class="big">${t('nLines', extra)}</div>${t('seeBelow')}</div>`);
  } else {
    cards.push(`<div class="card warn"><h3>${t('orderTitle')}</h3><div class="big">${t('noPO')}</div>${t('addPO')}</div>`);
  }
  if (rec.unitDiff) {
    const pairs = [...new Set(rec.items.filter(i => i.unitDiff).map(i => `${i.unit} vs ${i.po.unit}`))].join(', ');
    cards.push(`<div class="card warn"><h3>${t('unitsCard')}</h3><div class="big">${t('nLines', rec.unitDiff)}</div>${esc(t('unitsText', pairs))}</div>`);
  }
  const nCheck = rec.items.filter(i => i.check).length;
  cards.push(`<div class="card ${nCheck ? 'warn' : 'ok'}"><h3>${t('checkCard')}</h3><div class="big">${t('nLines', nCheck)}</div>${t(nCheck ? 'yellowBelow' : 'nothingFlagged')}</div>`);
  $('summary').innerHTML = cards.join('');
  orderNos.forEach((o, i) => $('orderBc' + i).appendChild(barcodeSvg(o, 'CODE128')));

  // items table
  const C = t('col');
  const poOpts = po ? po.lines.map((l, i) => `<option value="${i}">${multiPO ? esc(l.orderNo) + ' · ' : ''}${esc(l.rea)} · ${esc(l.name.slice(0, 40))}</option>`).join('') : '';
  const rows = rec.items.map((it, k) => `
    <tr class="${it.check ? 'check' : ''}" data-k="${k}">
      ${multiNote ? `<td>${esc(rec.noteTotals[it.noteIdx].noteNo)}</td>` : ''}
      <td class="num">${it.pos}</td>
      <td>${esc(it.name || it.po?.name)}${it.po && it.name && it.matchBy !== 'EAN' ? `<br><small>${esc(it.po.name)}</small>` : ''}</td>
      <td><input class="ean" value="${esc(it.ean)}" data-f="ean"></td>
      <td><input class="qty" value="${isNaN(it.qty) ? '' : it.qty}" data-f="qty"></td>
      <td><input class="unit" value="${esc(it.unit || '')}" data-f="unit"></td>
      <td class="bc"></td>
      ${po ? `<td><select data-f="po"><option value="-1">${t('notOnOrder')}</option>${poOpts}</select></td>${multiPO ? `<td>${esc(it.po?.orderNo)}</td>` : ''}<td class="num">${it.po ? `${it.po.qty} ${esc(it.po.unit || '')}` : ''}</td><td>${esc(it.po?.code)}</td>` : ''}
      <td>${esc(it.supplierCode || it.po?.supplierCode)}</td>
      <td class="notes">${esc(it.notes.join('; '))}</td>
    </tr>`).join('');
  $('tblItems').innerHTML = `<thead><tr>${multiNote ? `<th>${C.note}</th>` : ''}<th>${C.pos}</th><th>${C.name}</th><th>${C.ean}</th><th>${C.qty}</th><th>${C.unit}</th><th>${C.bc}</th>${po ? `<th>${C.rea}</th>${multiPO ? `<th>${C.order}</th>` : ''}<th>${C.ordered}</th><th>${C.our}</th>` : ''}<th>${C.sup}</th><th>${C.notes}</th></tr></thead><tbody>${rows}</tbody>`;
  [...$('tblItems').querySelectorAll('tbody tr')].forEach(tr => {
    const it = rec.items[+tr.dataset.k];
    const sel = tr.querySelector('select'); if (sel) sel.value = String(it.poIdx ?? -1);
    const fmt = barcodeFormat(it.ean);
    if (fmt) { try { tr.querySelector('.bc').appendChild(barcodeSvg(it.ean, fmt)); } catch { /* invalid */ } }
  });

  // lists
  const L = [];
  const oc = multiPO ? [l => l.orderNo] : [];
  const oh = multiPO ? [C.order] : [];
  const row = (l, q) => [...oc.map(f => f(l)), l.rea, l.name, l.ean, `${q} ${l.unit || ''}`.trim(), l.code, l.supplierCode];
  const head = q => [...oh, C.rea, C.name, C.ean, q, C.our, C.sup];
  if (po && rec.missing.length) L.push(listTable(t('missingList', multiNote, rec.missing.length, rec.missingQty), rec.missing.map(l => row(l, l.qty)), head(C.ordered)));
  if (po && rec.short.length) L.push(listTable(t('shortList', rec.short.length, rec.shortQty), rec.short.map(l => row(l, `${l.qty} → ${l.delivered}`)), head(C.orderedDelivered)));
  if (po && rec.over.length) L.push(listTable(t('overList', rec.over.length), rec.over.map(l => row(l, `${l.qty} → ${l.delivered}`)), head(C.orderedDelivered)));
  const extra = rec.items.filter(i => !i.po);
  if (po && extra.length) L.push(listTable(t('extraList', multiPO, extra.length), extra.map(i => [...(multiNote ? [rec.noteTotals[i.noteIdx].noteNo] : []), i.pos, i.name, i.ean, `${i.qty} ${i.unit || ''}`.trim(), i.supplierCode]), [...(multiNote ? [C.note] : []), C.pos, C.name, C.ean, C.qty, C.sup]));
  $('lists').innerHTML = L.join('');

  $('raw').innerHTML = state.pagesText.map((tx, i) => `<h4>${esc(state.labels?.[i] || t('page') + ' ' + (i + 1))}</h4><pre>${esc(tx)}</pre>`).join('');
}

function listTable(title, rows, head) {
  return `<div class="list"><h3>${esc(title)}</h3><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

// edits on the review table
$('tblItems').addEventListener('change', e => {
  const el = e.target; const tr = el.closest('tr'); if (!tr) return;
  const k = +tr.dataset.k; const item = state.note.items[k];
  if (el.dataset.f === 'qty') {
    const v = parseFloat(String(el.value).replace(',', '.'));
    item.qty = isNaN(v) ? NaN : v; item.qtyManual = true; item.qtyRaw = 'käsitsi';
  } else if (el.dataset.f === 'unit') {
    item.unit = el.value.trim();
  } else if (el.dataset.f === 'ean') {
    item.ean = el.value.replace(/\D/g, ''); item.eanFixedFrom = '';
    const pi = poIndexForEan(item.ean, state.po, state.note.notes[item.noteIdx || 0]?.orderNosOnNote || []);
    if (pi >= 0) state.links[k] = pi;
  } else if (el.dataset.f === 'po') {
    state.links[k] = +el.value;
  }
  render();
});

// ------------------------------------------------------------------ export
$('btnXlsx').onclick = async () => {
  const btn = $('btnXlsx'); btn.disabled = true; const old = btn.textContent; btn.textContent = t('building');
  try {
    const buf = await buildWorkbook({ po: state.po, note: state.note, rec: state.rec });
    const nos = state.rec.noteTotals.map(t => t.noteNo).filter(Boolean);
    const name = `saateleht_${nos.length ? nos.join('_') : 'tundmatu'}${state.po ? '_' + state.po.orderNos.join('_') : ''}.xlsx`.slice(0, 150);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { console.error(e); alertBox(t('xlsxFailed') + e.message); }
  finally { btn.disabled = false; btn.textContent = t('xlsx'); }
};
$('btnPrint').onclick = () => window.print();
