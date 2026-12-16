import * as pdfjsLib from './lib/pdfjs/pdf.min.mjs';
import { parsePO, parseNote, reconcile, eanValid, poIndexForEan, itemsToText, mergePOs, combineNotes, noteNumberOf } from './core.js';
import { cleanForOcr } from './preprocess.js';
import { buildWorkbook, barcodeSvg, barcodeFormat } from './xlsx.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./lib/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const PDF_OPTS = { wasmUrl: new URL('./lib/pdfjs/wasm/', import.meta.url).href, isEvalSupported: false };

const $ = id => document.getElementById(id);
const state = { noteFiles: [], poFiles: [], po: null, note: null, links: {}, pagesText: [] };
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
  const pos = files.filter(f => /\bPO\b|order|tellimus/i.test(f.name) && /\.pdf$/i.test(f.name) && files.length > 1);
  if (pos.length) { addPOs(pos); files = files.filter(f => !pos.includes(f)); }
  state.noteFiles = files; $('nameNote').textContent = files.map(f => f.name).join(', ') || 'Click or drop files here'; updateBtn();
});
wireDrop('dropPO', 'filePO', files => { state.poFiles = []; addPOs(files); });
function addPOs(files) {
  state.poFiles.push(...files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf'));
  $('namePO').textContent = state.poFiles.map(f => f.name).join(', ') || 'Click or drop file(s) here'; updateBtn();
}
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

async function ocrNote(files) {
  progress(0.02, 'Reading files…');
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
        progress(0.01, `Reading order PDF ${i + 1} of ${state.poFiles.length}…`);
        const po = await readPO(f);
        if (po.lines.length) pos.push(po); else warn.push(`No order lines found in ${f.name}, skipped.`);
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
    state.note = combineNotes(groups.map(g => parseNote(g.pages.map(i => texts[i]), state.po)));
    progress(1, `Done: ${state.note.items.length} lines read from ${texts.length} page(s), ${groups.length} delivery note(s)${state.po ? `, ${state.po.orderNos.length} order(s)` : ''}. ${warn.join(' ')}`);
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
  const multiNote = rec.noteTotals.length > 1;
  const multiPO = po && po.orderNos.length > 1;
  const tick = v => v ? '✓' : v === false ? '✗' : '';

  // summary cards
  const cards = [];
  // delivery notes
  cards.push(`<div class="card ${rec.noteTotals.some(t => t.linesOk === false || t.qtyOk === false) ? 'bad' : rec.noteTotals.every(t => t.noteLines != null) ? 'ok' : 'warn'}">
    <h3>${multiNote ? "Delivery notes and their own totals" : "Delivery note and its own totals"}</h3>
    ${rec.noteTotals.map(t => `<div><b>${esc(t.noteNo || '(no number)')}</b> ${esc(t.date || '')}: ${t.lines} lines / ${t.qty} pcs
      ${t.noteLines != null || t.noteQty != null ? ` · printed ${t.noteLines ?? '?'} ${tick(t.linesOk)} / ${t.noteQty ?? '?'} ${tick(t.qtyOk)}` : ' · no totals printed'}</div>`).join('')}
    ${multiNote ? `<div class="big">Total ${rec.totals.lines} lines / ${rec.totals.qty} pcs</div>` : ''}</div>`);
  // orders + barcodes
  const orderNos = po ? po.orderNos : rec.ordersOnNotes;
  cards.push(`<div class="card ${!orderNos.length ? 'warn' : rec.orderOk ? 'ok' : 'bad'}"><h3>Kliendi tellimuse nr</h3>
    ${orderNos.length ? orderNos.map((o, i) => `<div class="big">${esc(o)}</div><div class="orderbc" id="orderBc${i}"></div>`).join('') : '<div class="big">not found</div>'}
    ${rec.unknownOrders.length ? `<div>Note mentions order ${esc(rec.unknownOrders.join(', '))}, but no PO for it was uploaded.</div>` : ''}</div>`);
  const badEan = rec.items.filter(i => i.ean && !eanValid(i.ean)).length;
  const noEan = rec.items.filter(i => !i.ean).length;
  cards.push(`<div class="card ${badEan ? 'bad' : noEan ? 'warn' : 'ok'}"><h3>EAN check digits</h3><div class="big">${badEan ? badEan + ' invalid' : 'All valid'}</div>${noEan ? noEan + ' line(s) without EAN' : ''}</div>`);
  if (po) {
    for (const o of rec.perOrder) {
      cards.push(`<div class="card ${o.matches ? 'ok' : 'bad'}"><h3>Compared with order ${esc(o.orderNo)}</h3>
        <div class="big">${o.matches ? 'Matches the order' : 'Does not match'}</div>
        Ordered ${o.lines} lines / ${o.qty} pcs · delivered ${o.deliveredLines} / ${o.deliveredQty} · missing ${o.missing} lines (${o.missingQty} pcs) · short ${o.short} lines (${o.shortQty} pcs)${o.over ? ` · over ${o.over}` : ''}</div>`);
    }
    const extra = rec.items.filter(i => !i.po).length;
    if (extra) cards.push(`<div class="card bad"><h3>Not on any order</h3><div class="big">${extra} line(s)</div>See the list below</div>`);
  } else {
    cards.push(`<div class="card warn"><h3>Order</h3><div class="big">No PO uploaded</div>Add the order PDF(s) to compare.</div>`);
  }
  if (rec.unitDiff) {
    const pairs = [...new Set(rec.items.filter(i => i.unitDiff).map(i => `${i.unit} vs ${i.po.unit}`))].join(', ');
    cards.push(`<div class="card warn"><h3>Units differ from the order</h3><div class="big">${rec.unitDiff} line(s)</div>Note vs order: ${esc(pairs)}. Quantities are compared as written; check pack sizes.</div>`);
  }
  const nCheck = rec.items.filter(i => i.check).length;
  cards.push(`<div class="card ${nCheck ? 'warn' : 'ok'}"><h3>Needs a look</h3><div class="big">${nCheck} line(s)</div>${nCheck ? 'Highlighted yellow below' : 'Nothing flagged'}</div>`);
  $('summary').innerHTML = cards.join('');
  orderNos.forEach((o, i) => $('orderBc' + i).appendChild(barcodeSvg(o, 'CODE128')));

  // items table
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
      ${po ? `<td><select data-f="po"><option value="-1">— not on order —</option>${poOpts}</select></td>${multiPO ? `<td>${esc(it.po?.orderNo)}</td>` : ''}<td class="num">${it.po ? `${it.po.qty} ${esc(it.po.unit || '')}` : ''}</td><td>${esc(it.po?.code)}</td>` : ''}
      <td>${esc(it.supplierCode || it.po?.supplierCode)}</td>
      <td class="notes">${esc(it.notes.join('; '))}</td>
    </tr>`).join('');
  $('tblItems').innerHTML = `<thead><tr>${multiNote ? '<th>Saateleht</th>' : ''}<th>Pos</th><th>Nimetus</th><th>EAN</th><th>Kogus</th><th>Ühik</th><th>Triipkood</th>${po ? `<th>PO rida</th>${multiPO ? '<th>Tellimus</th>' : ''}<th>Tellitud</th><th>Meie kood</th>` : ''}<th>Tarnija kood</th><th>Märkused</th></tr></thead><tbody>${rows}</tbody>`;
  [...$('tblItems').querySelectorAll('tbody tr')].forEach(tr => {
    const it = rec.items[+tr.dataset.k];
    const sel = tr.querySelector('select'); if (sel) sel.value = String(it.poIdx ?? -1);
    const fmt = barcodeFormat(it.ean);
    if (fmt) { try { tr.querySelector('.bc').appendChild(barcodeSvg(it.ean, fmt)); } catch { /* invalid */ } }
  });

  // lists
  const L = [];
  const oc = multiPO ? [l => l.orderNo] : [];
  const oh = multiPO ? ['Tellimus'] : [];
  const row = (l, q) => [...oc.map(f => f(l)), l.rea, l.name, l.ean, `${q} ${l.unit || ''}`.trim(), l.code, l.supplierCode];
  const head = q => [...oh, 'PO rida', 'Nimetus', 'EAN', q, 'Meie kood', 'Tarnija kood'];
  if (po && rec.missing.length) L.push(listTable(`Ordered but NOT on ${multiNote ? 'these delivery notes' : 'this delivery note'} (${rec.missing.length} lines, ${rec.missingQty} pcs)`, rec.missing.map(l => row(l, l.qty)), head('Tellitud')));
  if (po && rec.short.length) L.push(listTable(`Short-shipped (${rec.short.length} lines, ${rec.shortQty} pcs missing)`, rec.short.map(l => row(l, `${l.qty} → ${l.delivered}`)), head('Tellitud → tarnitud')));
  if (po && rec.over.length) L.push(listTable(`Delivered more than ordered (${rec.over.length} lines)`, rec.over.map(l => row(l, `${l.qty} → ${l.delivered}`)), head('Tellitud → tarnitud')));
  const extra = rec.items.filter(i => !i.po);
  if (po && extra.length) L.push(listTable(`On the note but NOT on ${multiPO ? 'any order' : 'the order'} (${extra.length} lines)`, extra.map(i => [...(multiNote ? [rec.noteTotals[i.noteIdx].noteNo] : []), i.pos, i.name, i.ean, `${i.qty} ${i.unit || ''}`.trim(), i.supplierCode]), [...(multiNote ? ['Saateleht'] : []), 'Pos', 'Nimetus', 'EAN', 'Kogus', 'Tarnija kood']));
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
  const btn = $('btnXlsx'); btn.disabled = true; const old = btn.textContent; btn.textContent = 'Building…';
  try {
    const buf = await buildWorkbook({ po: state.po, note: state.note, rec: state.rec });
    const nos = state.rec.noteTotals.map(t => t.noteNo).filter(Boolean);
    const name = `saateleht_${nos.length ? nos.join('_') : 'tundmatu'}${state.po ? '_' + state.po.orderNos.join('_') : ''}.xlsx`.slice(0, 150);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { console.error(e); alertBox('Excel export failed: ' + e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
};
$('btnPrint').onclick = () => window.print();
