import * as pdfjsLib from './lib/pdfjs/pdf.min.mjs';
import { parsePO, parseNote, reconcile, eanValid, poIndexForEan, itemsToText } from './core.js';
import { cleanForOcr } from './preprocess.js';
import { buildWorkbook, barcodeSvg, barcodeFormat } from './xlsx.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./lib/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const PDF_OPTS = { wasmUrl: new URL('./lib/pdfjs/wasm/', import.meta.url).href, isEvalSupported: false };

const $ = id => document.getElementById(id);
const state = { noteFiles: [], poFile: null, po: null, note: null, links: {}, pagesText: [] };
window.__state = state; // handy for debugging in the console

// ------------------------------------------------------------------ file inputs
function wireDrop(zoneId, inputId, onFiles) {
  const zone = $(zoneId), input = $(inputId);
  input.addEventListener('change', () => onFiles([...input.files]));
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('over'); onFiles([...e.dataTransfer.files]); });
}
wireDrop('dropNote', 'fileNote', files => {
  // a PO dropped onto the note box by mistake: route it
  const po = files.find(f => /\bPO\b|order|tellimus/i.test(f.name) && /\.pdf$/i.test(f.name) && files.length > 1);
  if (po) { setPO(po); files = files.filter(f => f !== po); }
  state.noteFiles = files; $('nameNote').textContent = files.map(f => f.name).join(', ') || 'Click or drop files here'; updateBtn();
});
wireDrop('dropPO', 'filePO', files => setPO(files[0]));
function setPO(f) { state.poFile = f || null; $('namePO').textContent = f ? f.name : 'Click or drop file here'; updateBtn(); }
function updateBtn() { $('btnRun').disabled = !state.noteFiles.length; }
$('btnReset').onclick = () => location.reload();

// ------------------------------------------------------------------ progress
function progress(frac, text) {
  $('progress').hidden = false;
  $('barFill').style.width = Math.round(frac * 100) + '%';
  if (text) $('status').textContent = text;
}

// ------------------------------------------------------------------ OCR
let workerPromise = null;
function getWorker(onProgress) {
  if (!workerPromise) {
    const base = new URL('./lib/', import.meta.url).href;
    workerPromise = Tesseract.createWorker(['est', 'eng'], 1, {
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

async function ocrNote(files) {
  progress(0.02, 'Reading files…');
  const pages = [];
  for (const f of files) {
    if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') pages.push(...await pdfPagesToCanvases(f));
    else pages.push(...await imageToCanvas(f));
  }
  const texts = [];
  let worker = null;
  for (let i = 0; i < pages.length; i++) {
    const pg = pages[i];
    if (pg.text != null) { texts.push(pg.text); continue; }
    if (!worker) {
      progress(0.05, 'Loading OCR engine (first time can take a little while)…');
      worker = await getWorker();
    }
    progress(0.08 + 0.9 * i / pages.length, `OCR page ${i + 1} of ${pages.length}…`);
    const ctx = pg.canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, pg.canvas.width, pg.canvas.height);
    cleanForOcr(img);
    ctx.putImageData(img, 0, 0);
    const { data } = await worker.recognize(pg.canvas);
    texts.push(data.text);
  }
  return { texts, labels: pages.map(p => p.label) };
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
    if (state.poFile) {
      progress(0.01, 'Reading order PDF…');
      state.po = await readPO(state.poFile);
      if (!state.po.lines.length) alertBox('Could not find order lines in the PO PDF. Is it the usual order printout? Continuing without it.');
      if (!state.po.lines.length) state.po = null;
    }
    const { texts, labels } = await ocrNote(state.noteFiles);
    state.pagesText = texts; state.labels = labels;
    state.note = parseNote(texts, state.po);
    progress(1, `Done: ${state.note.items.length} lines read from ${texts.length} page(s).`);
    render();
  } catch (e) {
    console.error(e);
    progress(0, 'Error: ' + (e && e.message || e));
  } finally { $('btnRun').disabled = false; }
};
function alertBox(msg) { $('status').textContent = msg; }

// ------------------------------------------------------------------ render
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
let rec = null;

function render() {
  const { po, note } = state;
  rec = reconcile(note, po, state.links);
  state.rec = rec;
  $('results').hidden = false;

  // summary cards
  const t = rec.totals;
  const cards = [];
  const orderNo = note.meta.customerOrderNo || po?.orderNo || '';
  cards.push(`<div class="card"><h3>Saateleht</h3><div class="big">${esc(note.meta.noteNo || '—')}</div>${esc(note.meta.date)}${po ? ` · ${esc(po.supplier)}` : ''}</div>`);
  cards.push(`<div class="card ${orderNo ? (rec.orderOk ? 'ok' : 'bad') : 'warn'}"><h3>Kliendi tellimuse nr</h3><div class="big">${esc(orderNo || 'not found')}</div>
    ${!rec.orderOk ? `<div>Note mentions ${esc(note.meta.orderNosOnNote.join(', '))}, PO is ${esc(po.orderNo)}</div>` : ''}<div class="orderbc" id="orderBc"></div></div>`);
  const totKnown = t.noteLines != null || t.noteQty != null;
  const totOk = t.linesOk !== false && t.qtyOk !== false;
  cards.push(`<div class="card ${totKnown ? (totOk ? 'ok' : 'bad') : 'warn'}"><h3>Note's own totals</h3>
    <div class="big">${t.lines} lines / ${t.qty} pcs</div>
    ${totKnown ? `Printed: ${t.noteLines ?? '?'} lines ${t.linesOk ? '✓' : t.linesOk === false ? '✗' : ''} / ${t.noteQty ?? '?'} pcs ${t.qtyOk ? '✓' : t.qtyOk === false ? '✗' : ''}` : 'No totals printed on this note'}</div>`);
  const badEan = rec.items.filter(i => i.ean && !eanValid(i.ean)).length;
  const noEan = rec.items.filter(i => !i.ean).length;
  cards.push(`<div class="card ${badEan ? 'bad' : noEan ? 'warn' : 'ok'}"><h3>EAN check digits</h3><div class="big">${badEan ? badEan + ' invalid' : 'All valid'}</div>${noEan ? noEan + ' line(s) without EAN' : ''}</div>`);
  if (po) {
    cards.push(`<div class="card ${rec.matches ? 'ok' : 'bad'}"><h3>Compared with order ${esc(po.orderNo)}</h3>
      <div class="big">${rec.matches ? 'Matches the order' : 'Does not match'}</div>
      Ordered ${rec.poTotals.lines} lines / ${rec.poTotals.qty} pcs · missing ${rec.missing.length} lines (${rec.missingQty} pcs) · short ${rec.short.length} lines (${rec.shortQty} pcs)${rec.over.length ? ` · over ${rec.over.length}` : ''}${rec.items.filter(i => !i.po).length ? ` · not on order ${rec.items.filter(i => !i.po).length}` : ''}</div>`);
  } else {
    cards.push(`<div class="card warn"><h3>Order</h3><div class="big">No PO uploaded</div>Add the order PDF to compare.</div>`);
  }
  const nCheck = rec.items.filter(i => i.check).length;
  cards.push(`<div class="card ${nCheck ? 'warn' : 'ok'}"><h3>Needs a look</h3><div class="big">${nCheck} line(s)</div>${nCheck ? 'Highlighted yellow below' : 'Nothing flagged'}</div>`);
  $('summary').innerHTML = cards.join('');
  if (orderNo) $('orderBc').appendChild(barcodeSvg(orderNo, 'CODE128'));

  // items table
  const poOpts = po ? po.lines.map((l, i) => `<option value="${i}">${esc(l.rea)} · ${esc(l.name.slice(0, 40))}</option>`).join('') : '';
  const rows = rec.items.map((it, k) => `
    <tr class="${it.check ? 'check' : ''}" data-k="${k}">
      <td class="num">${it.pos}</td>
      <td>${esc(it.name || it.po?.name)}${it.po && it.name && it.matchBy !== 'EAN' ? `<br><small>${esc(it.po.name)}</small>` : ''}</td>
      <td><input class="ean" value="${esc(it.ean)}" data-f="ean"></td>
      <td><input class="qty" value="${isNaN(it.qty) ? '' : it.qty}" data-f="qty"></td>
      <td class="bc"></td>
      ${po ? `<td><select data-f="po"><option value="-1">— not on order —</option>${poOpts}</select></td><td class="num">${it.po ? it.po.qty : ''}</td><td>${esc(it.po?.code)}</td>` : ''}
      <td>${esc(it.supplierCode || it.po?.supplierCode)}</td>
      <td class="notes">${esc(it.notes.join('; '))}</td>
    </tr>`).join('');
  $('tblItems').innerHTML = `<thead><tr><th>Pos</th><th>Nimetus</th><th>EAN</th><th>Kogus</th><th>Triipkood</th>${po ? '<th>PO rida</th><th>Tellitud</th><th>Meie kood</th>' : ''}<th>Tarnija kood</th><th>Märkused</th></tr></thead><tbody>${rows}</tbody>`;
  [...$('tblItems').querySelectorAll('tbody tr')].forEach(tr => {
    const it = rec.items[+tr.dataset.k];
    const sel = tr.querySelector('select'); if (sel) sel.value = String(it.poIdx ?? -1);
    const fmt = barcodeFormat(it.ean);
    if (fmt) { try { tr.querySelector('.bc').appendChild(barcodeSvg(it.ean, fmt)); } catch { /* invalid */ } }
  });

  // lists
  const L = [];
  if (po && rec.missing.length) L.push(listTable(`Ordered but NOT on this delivery note (${rec.missing.length} lines, ${rec.missingQty} pcs)`, rec.missing.map(l => [l.rea, l.name, l.ean, l.qty, l.code, l.supplierCode]), ['PO rida', 'Nimetus', 'EAN', 'Tellitud', 'Meie kood', 'Tarnija kood']));
  if (po && rec.short.length) L.push(listTable(`Short-shipped (${rec.short.length} lines, ${rec.shortQty} pcs missing)`, rec.short.map(l => [l.rea, l.name, l.ean, `${l.qty} → ${l.delivered}`, l.code, l.supplierCode]), ['PO rida', 'Nimetus', 'EAN', 'Tellitud → tarnitud', 'Meie kood', 'Tarnija kood']));
  if (po && rec.over.length) L.push(listTable(`Delivered more than ordered (${rec.over.length} lines)`, rec.over.map(l => [l.rea, l.name, l.ean, `${l.qty} → ${l.delivered}`, l.code, l.supplierCode]), ['PO rida', 'Nimetus', 'EAN', 'Tellitud → tarnitud', 'Meie kood', 'Tarnija kood']));
  const extra = rec.items.filter(i => !i.po);
  if (po && extra.length) L.push(listTable(`On the note but NOT on the order (${extra.length} lines)`, extra.map(i => [i.pos, i.name, i.ean, i.qty, '', i.supplierCode]), ['Pos', 'Nimetus', 'EAN', 'Kogus', '', 'Tarnija kood']));
  $('lists').innerHTML = L.join('');

  $('raw').innerHTML = state.pagesText.map((t, i) => `<h4>${esc(state.labels?.[i] || 'Page ' + (i + 1))}</h4><pre>${esc(t)}</pre>`).join('');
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
  } else if (el.dataset.f === 'ean') {
    item.ean = el.value.replace(/\D/g, ''); item.eanFixedFrom = '';
    const pi = poIndexForEan(item.ean, state.po);
    if (pi >= 0) state.links[k] = pi;
  } else if (el.dataset.f === 'po') {
    state.links[k] = +el.value;
  }
  render();
});

// ------------------------------------------------------------------ export
$('btnXlsx').onclick = async () => {
  const btn = $('btnXlsx'); btn.disabled = true; const old = btn.textContent; btn.textContent = 'Building…';
  try {
    const buf = await buildWorkbook({ po: state.po, note: state.note, rec: state.rec });
    const name = `saateleht_${state.note.meta.noteNo || 'tundmatu'}${state.po ? '_' + state.po.orderNo : ''}.xlsx`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { console.error(e); alertBox('Excel export failed: ' + e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
};
$('btnPrint').onclick = () => window.print();
