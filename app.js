import * as pdfjsLib from './lib/pdfjs/pdf.min.mjs';
import { parsePO, parseNote, reconcile, eanValid, poIndexForEan, itemsToText, mergePOs, combineNotes, noteNumberOf, parseInvoice, invoiceOverview, DOC_STATUS_BAD, parseGoodsReceipt, mergeGoodsReceipts, receiptOverview, RECEIPT_STATUS_BAD } from './core.js';
import { cleanForOcr, looksSideways, rotateImage } from './preprocess.js';
import { buildWorkbook, barcodeSvg, barcodeFormat } from './xlsx.js';
import { t, setLang, getLang, applyStatic } from './i18n.js';
import { saveCheck, listChecks, loadCheck, deleteCheck, deleteAllChecks, backupAll, restoreBackup, renameCheck } from './store.js';
import { buildSearchablePdf } from './pdfout.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./lib/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const PDF_OPTS = { wasmUrl: new URL('./lib/pdfjs/wasm/', import.meta.url).href, isEvalSupported: false };

const $ = id => document.getElementById(id);
const state = { noteFiles: [], poFiles: [], invFiles: [], invoices: [], grFiles: [], gr: null, po: null, note: null, links: {}, pagesText: [], pageInfo: [], checked: new Map(), hasNote: false, savedId: null };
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
wireDrop('dropInv', 'fileInv', files => { addTo(state.invFiles, files); showNames(); updateBtn(); });
wireDrop('dropGR', 'fileGR', files => { addTo(state.grFiles, files.filter(f => /\.(xlsx|csv|txt)$/i.test(f.name))); showNames(); updateBtn(); });
function addPOs(files) {
  addTo(state.poFiles, files.filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf'));
  showNames(); updateBtn();
}
function showNames() {
  const chips = (list, which) => list.map((f, i) => `<span class="chip">${esc(f.name)}<button type="button" class="x" data-which="${which}" data-i="${i}" title="${esc(t('remove'))}">×</button></span>`).join('');
  $('nameNote').innerHTML = state.noteFiles.length ? chips(state.noteFiles, 'note') : esc(t('noteDrop'));
  $('namePO').innerHTML = state.poFiles.length ? chips(state.poFiles, 'po') : esc(t('poDrop'));
  $('nameInv').innerHTML = state.invFiles.length ? chips(state.invFiles, 'inv') : esc(t('invDrop'));
  $('clearInv').hidden = !state.invFiles.length;
  $('nameGR').innerHTML = state.grFiles.length ? chips(state.grFiles, 'gr') : esc(t('grDrop'));
  $('clearGR').hidden = !state.grFiles.length;
  $('clearNote').hidden = !state.noteFiles.length;
  $('clearPO').hidden = !state.poFiles.length;
}
// buttons sit inside the drop box <label>: keep them from opening the file dialog
const BOX = { dropNote: 'note', dropPO: 'po', dropInv: 'inv', dropGR: 'gr' };
for (const id of Object.keys(BOX)) $(id).addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const list = { note: state.noteFiles, po: state.poFiles, inv: state.invFiles, gr: state.grFiles }[b.dataset.which || BOX[id]];
  if (b.classList.contains('x')) list.splice(+b.dataset.i, 1); else list.length = 0;
  showNames(); updateBtn();
});
function updateBtn() { $('btnRun').disabled = !state.noteFiles.length && !state.invFiles.length && !state.grFiles.length; }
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
  if ($('helpDlg').open) renderHelp();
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

async function ocrNote(files, keepImages = false) {
  progress(0.02, () => t('readingFiles'));
  const pages = [];
  for (const f of files) {
    const isPdf = /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
    const ps = isPdf ? await pdfPagesToCanvases(f) : await imageToCanvas(f);
    ps.forEach(p => { p.file = f.name + ':' + f.size + ':' + f.lastModified; p.pdf = isPdf; });
    pages.push(...ps);
  }
  const texts = [], info = [];
  let worker = null;
  for (let i = 0; i < pages.length; i++) {
    const pg = pages[i];
    if (pg.text != null) { texts.push(pg.text); info.push({ img: null, lines: [] }); continue; }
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
    // the page as it looks (turned if needed, not cleaned), kept small for the scan view and the searchable PDF
    const view = keepImages ? await pageJpeg(pg.rotated ? rotateImage(orig, pg.rotated) : orig) : null;
    ctx.putImageData(img instanceof ImageData ? img : new ImageData(img.data, img.width, img.height), 0, 0);
    const { data } = await worker.recognize(canvas, {}, { text: true, blocks: true });
    texts.push(data.text);
    const lines = (data.blocks || []).flatMap(b => b.paragraphs.flatMap(p => p.lines.map(l => ({
      t: l.text.trim(), b: [l.bbox.x0, l.bbox.y0, l.bbox.x1, l.bbox.y1],
      w: l.words.map(w => [w.text, w.bbox.x0, w.bbox.y0, w.bbox.x1, w.bbox.y1]),
    }))));
    info.push({ img: view, w: canvas.width, h: canvas.height, lines });
  }
  return { texts, labels: pages.map(p => p.label), pageSrc: pages.map(p => ({ file: p.file, pdf: p.pdf })), info };
}

// a page image as a JPEG of at most 1700 px across
const VIEW_W = 1700;
async function pageJpeg(imgData) {
  const src = imageDataToCanvas(imgData);
  const k = Math.min(1, VIEW_W / src.width);
  const c = document.createElement('canvas');
  c.width = Math.round(src.width * k); c.height = Math.round(src.height * k);
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.drawImage(src, 0, 0, c.width, c.height);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.72));
  return { blob, w: c.width, h: c.height };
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
    state.po = null; state.links = {}; state.onlyProblems = null; $('search').value = '';
    state.checked = new Map(); state.savedId = null; state.savedCreated = null; state.customName = ''; state.hasNote = state.noteFiles.length > 0;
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
    // invoices: one file = one invoice (digital PDFs use their text, scans go through OCR)
    state.invoices = [];
    for (const [i, f] of state.invFiles.entries()) {
      progress(0.02, () => t('readingInv', i + 1, state.invFiles.length));
      const r = await ocrNote([f]);
      const inv = parseInvoice(r.texts, state.po);
      if (!inv.meta.docNo) inv.meta.docNo = f.name.replace(/\.[^.]+$/, '');
      inv.file = f.name;
      if (inv.lines.length) state.invoices.push(inv); else warn.push(() => t('noInvLines', f.name));
    }
    // goods receipt exports: all files are added together (postings in two files count once)
    state.gr = null;
    const grs = [];
    for (const f of state.grFiles) {
      progress(0.03, () => t('readingGR', f.name));
      const g = parseGoodsReceipt(await readSheet(f));
      if (g) grs.push(g); else warn.push(() => t('grUnreadable', f.name));
    }
    if (grs.length) state.gr = mergeGoodsReceipts(grs);
    if (state.gr) { const g = state.gr; warn.unshift(() => t('grFound', g.files, g.byCode.size, g.lines, g.reversed) + (g.duplicates ? ' ' + t('grDup', g.duplicates) : '')); }
    const nInv = state.invoices.length, nInvLines = state.invoices.reduce((a, v) => a + v.lines.length, 0);
    if (state.invFiles.length) warn.unshift(() => t('invFound', nInv, nInvLines));
    const { texts, labels, pageSrc, info } = state.noteFiles.length ? await ocrNote(state.noteFiles, true) : { texts: [], labels: [], pageSrc: [], info: [] };
    state.pagesText = texts; state.labels = labels; state.pageSrc = pageSrc; state.pageInfo = info;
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
    progress(1, () => [...(state.noteFiles.length ? [t('done', nLines, nPages, nNotes, nOrders)] : [t('doneInv')]), ...skipped.map(f => f()), ...warn.map(f => f())].join(' '));
    state.fileNames = { note: state.noteFiles.map(f => f.name), po: state.poFiles.map(f => f.name), inv: state.invFiles.map(f => f.name), gr: state.grFiles.map(f => f.name) };
    render();
    state.savedId = 'c' + Date.now();
    saveNow(true);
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
  rec.items.forEach((it, k) => { it.ck = 'L:' + k; });
  $('results').hidden = false;
  const multiNote = rec.noteTotals.length > 1;
  const multiPO = po && po.orderNos.length > 1;
  // several orders involved: every line shows which order it belongs to
  const multiOrder = multiPO || rec.ordersOnNotes.filter(o => !(rec.misreadOrders || []).includes(o)).length > 1;
  const orderOf = it => it.po?.orderNo || it.orderHint || '';
  const tick = v => v ? '✓' : v === false ? '✗' : '';

  const hasNote = state.hasNote && rec.noteTotals.length > 0;
  // "only problems" is on by default after a run, unless nothing needs a look
  if (state.onlyProblems == null) {
    const docRows = state.invoices.length ? invoiceOverview(state.invoices, hasNote ? rec : null, po) : [];
    const grRows = state.gr ? receiptOverview(state.gr, hasNote ? rec : null, po, docCodes()) : [];
    state.onlyProblems = (hasNote && rec.items.some(itemProblem)) || docRows.some(docProblem) || grRows.some(grProblem)
      || (hasNote && po && (rec.missing.length + rec.short.length + rec.over.length) > 0);
  }
  $('onlyProblems').checked = state.onlyProblems;
  // summary cards
  const cards = [];
  // delivery notes
  if (hasNote) cards.push(`<div data-go="lines" class="card ${rec.noteTotals.some(t => t.linesOk === false || t.qtyOk === false) ? 'bad' : rec.noteTotals.every(t => t.noteLines != null) ? 'ok' : 'warn'}">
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
  if (hasNote) cards.push(`<div data-go="lines" class="card ${badEan ? 'bad' : noEan ? 'warn' : 'ok'}"><h3>${t('eanCard')}</h3><div class="big">${badEan ? t('invalid', badEan) : t('allValid')}</div>${noEan ? t('noEan', noEan) : ''}</div>`);
  if (po && hasNote) {
    for (const o of rec.perOrder) {
      cards.push(`<div data-go="list-missing list-short list-over" class="card ${o.matches ? 'ok' : 'bad'}"><h3>${esc(t('compared', o.orderNo))}</h3>
        <div class="big">${t(o.matches ? 'matches' : 'noMatch')}</div>
        ${t('orderStats', o)}</div>`);
    }
    const extra = rec.items.filter(i => !i.po).length;
    if (extra) cards.push(`<div data-go="list-extra" class="card bad"><h3>${t('notOnAny')}</h3><div class="big">${t('nLines', extra)}</div>${t('seeBelow')}</div>`);
  } else if (!po) {
    cards.push(`<div class="card warn"><h3>${t('orderTitle')}</h3><div class="big">${t('noPO')}</div>${t('addPO')}</div>`);
  }
  if (rec.unitDiff) {
    const pairs = [...new Set(rec.items.filter(i => i.unitDiff).map(i => `${i.unit} vs ${i.po.unit}`))].join(', ');
    cards.push(`<div data-go="lines" class="card warn"><h3>${t('unitsCard')}</h3><div class="big">${t('nLines', rec.unitDiff)}</div>${esc(t('unitsText', pairs))}</div>`);
  }
  const nCheck = rec.items.filter(i => i.check).length;
  if (hasNote) cards.push(`<div data-go="lines" class="card ${nCheck ? 'warn' : 'ok'}"><h3>${t('checkCard')}</h3><div class="big">${t('nLines', nCheck)}</div>${t(nCheck ? 'yellowBelow' : 'nothingFlagged')}</div>`);
  $('summary').innerHTML = cards.join('');
  orderNos.forEach((o, i) => $('orderBc' + i).appendChild(barcodeSvg(o, 'CODE128')));
  renderInvoices(hasNote);
  renderReceipt(hasNote);
  // "only products in the documents" filter
  const only = state.onlyRel && state.invRows?.length;
  const relItems = new Set((state.invRows || []).flatMap(r => r.noteItems));
  const relPO = new Set((state.invRows || []).filter(r => r.poLine).map(r => r.poLine.orderNo + '/' + r.poLine.rea));
  const keepItem = it => (!only || relItems.has(it)) && (!state.onlyProblems || itemProblem(it));
  const keepLine = l => !only || relPO.has(l.orderNo + '/' + l.rea);
  $('relToggle').hidden = !state.invRows?.length || !hasNote;
  $('onlyRel').checked = !!state.onlyRel;
  $('linesBox').hidden = !hasNote;

  // items table
  const C = t('col');
  const poOpts = po ? po.lines.map((l, i) => `<option value="${i}">${multiPO ? esc(l.orderNo) + ' · ' : ''}${esc(l.rea)} · ${esc(l.name.slice(0, 40))}</option>`).join('') : '';
  const rows = rec.items.map((it, k) => !keepItem(it) ? '' : `
    <tr class="${it.check ? 'check' : ''}${ckClass(it.ck)}" data-k="${k}">
      ${ckCell(it.ck, itemIssue(it))}
      ${multiNote ? `<td>${esc(rec.noteTotals[it.noteIdx].noteNo)}</td>` : ''}
      <td class="num">${it.pos}${scanOf(it) ? ` <button type="button" class="peek" title="${esc(t('showScan'))}">🔍</button>` : ''}</td>
      <td>${esc(it.name || it.po?.name)}${it.po && it.name && it.matchBy !== 'EAN' ? `<br><small>${esc(it.po.name)}</small>` : ''}</td>
      <td><input class="ean" value="${esc(it.ean)}" data-f="ean"></td>
      <td><input class="qty" value="${isNaN(it.qty) ? '' : it.qty}" data-f="qty"></td>
      <td><input class="unit" value="${esc(it.unit || '')}" data-f="unit"></td>
      <td class="bc"></td>
      ${multiOrder ? `<td>${esc(orderOf(it))}</td>` : ''}
      ${po ? `<td><select data-f="po"><option value="-1">${t('notOnOrder')}</option>${poOpts}</select></td><td class="num">${it.po ? `${it.po.qty} ${esc(it.po.unit || '')}` : ''}</td><td>${esc(it.po?.code)}</td>` : ''}
      <td>${esc(it.supplierCode || it.po?.supplierCode)}</td>
      <td class="notes">${esc(it.notes.join('; '))}</td>
    </tr>`).join('');
  $('tblItems').innerHTML = `<thead><tr><th class="ck" title="${esc(t('markChecked'))}">✓</th>${multiNote ? `<th>${C.note}</th>` : ''}<th>${C.pos}</th><th>${C.name}</th><th>${C.ean}</th><th>${C.qty}</th><th>${C.unit}</th><th class="bc">${C.bc}</th>${multiOrder ? `<th>${C.order}</th>` : ''}${po ? `<th>${C.rea}</th><th>${C.ordered}</th><th>${C.our}</th>` : ''}<th>${C.sup}</th><th>${C.notes}</th></tr></thead><tbody>${rows}</tbody>`;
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
  const missing = rec.missing.filter(keepLine), short = rec.short.filter(keepLine), over = rec.over.filter(keepLine);
  const sum = (a, f) => a.reduce((x, l) => x + f(l), 0);
  if (po && missing.length) L.push(listTable(t('missingList', multiNote, missing.length, only ? sum(missing, l => l.qty) : rec.missingQty), missing.map(l => row(l, l.qty)), head(C.ordered), 'missing'));
  if (po && short.length) L.push(listTable(t('shortList', short.length, only ? sum(short, l => l.qty - l.delivered) : rec.shortQty), short.map(l => row(l, `${l.qty} → ${l.delivered}`)), head(C.orderedDelivered), 'short'));
  if (po && over.length) L.push(listTable(t('overList', over.length), over.map(l => row(l, `${l.qty} → ${l.delivered}`)), head(C.orderedDelivered), 'over'));
  const extra = rec.items.filter(i => !i.po && keepItem(i));
  if (po && extra.length) L.push(listTable(t('extraList', multiPO, extra.length), extra.map(i => [...(multiNote ? [rec.noteTotals[i.noteIdx].noteNo] : []), ...(multiOrder ? [orderOf(i)] : []), i.pos, i.name, i.ean, `${i.qty} ${i.unit || ''}`.trim(), i.supplierCode]), [...(multiNote ? [C.note] : []), ...(multiOrder ? [C.order] : []), C.pos, C.name, C.ean, C.qty, C.sup], 'extra'));
  $('lists').innerHTML = hasNote ? L.join('') : '';

  $('raw').innerHTML = state.pagesText.map((tx, i) => `<h4>${esc(state.labels?.[i] || t('page') + ' ' + (i + 1))}</h4><pre>${esc(tx)}</pre>`).join('');
  // section headers show how many rows they hold
  const cnt = (shownN, total) => shownN === total ? `(${total})` : `(${t('shownOf', shownN, total)})`;
  $('cntLines').textContent = cnt($('tblItems').querySelectorAll('tbody tr').length, rec.items.length);
  if (state.invRows?.length) $('cntInv').textContent = cnt($('tblInv').querySelectorAll('tbody tr').length, state.invRows.length);
  if (state.grRows?.length) $('cntGR').textContent = cnt($('tblGR').querySelectorAll('tbody tr').length, state.grRows.length);
  applySearch();
  restoreSections();
  updatePdfBtn();
}

// documents overview (invoices, complaints, damage reports): one row per product named in a document
function renderInvoices(hasNote) {
  const box = $('invoiceBox');
  if (!state.invoices.length) { box.hidden = true; state.invRows = []; return; }
  const rows = invoiceOverview(state.invoices, hasNote ? rec : null, state.po);
  state.invRows = rows;
  const shown = state.onlyProblems ? rows.filter(docProblem) : rows;
  const C = t('icol'), S = t('ist'), K = t('dkind');
  const multiDoc = state.invoices.length > 1;
  const num = v => v == null || Number.isNaN(v) ? '' : String(v);
  const says = r => {
    const u = r.unit ? ' ' + r.unit : '';
    if (r.kind === 'complaint') return [r.over ? t('dsOver', r.over + u) : '', r.under ? t('dsUnder', r.under + u) : ''].filter(Boolean).join(', ');
    if (r.kind === 'damaged') return t('dsDamaged', num(r.damaged) + u);
    return t('dsInvoiced', num(r.invoiced) + u) + (r.invoiceSaysDelivered != null ? ' · ' + t('dsDelivered', r.invoiceSaysDelivered) : '');
  };
  const body = shown.map(r => {
    const bad = r.status.some(x => DOC_STATUS_BAD.includes(x));
    const warn = !bad && r.status.some(x => !['ok', 'claimConfirmed', 'noNote'].includes(x));
    return `<tr class="${bad ? 'bad' : warn ? 'warn' : ''}${ckClass(docKey(r))}">
      ${ckCell(docKey(r), docIssue(r))}
      ${multiDoc ? `<td>${esc(r.doc)}<br><small>${esc(K[r.kind])}</small></td>` : ''}
      <td>${esc(r.name)}</td><td>${esc(r.ean)}</td><td>${esc(r.ourCode)}</td><td>${esc(r.supplierCode)}</td>
      ${state.po ? `<td>${esc(r.orderNo)}${r.rea ? ' / ' + esc(r.rea) : ''}</td><td class="num">${r.ordered != null ? `${r.ordered} ${esc(r.orderUnit)}` : ''}</td>` : ''}
      ${hasNote ? `<td>${r.noteLines.map(n => esc((n.noteNo ? n.noteNo + ' · ' : '') + t('col').pos + ' ' + n.pos)).join('<br>') || '—'}</td><td class="num">${r.noteLines.map(n => esc(`${num(n.qty)} ${n.unit || ''}`.trim())).join('<br>')}</td>` : ''}
      <td>${esc(says(r))}</td>
      <td class="st">${r.status.map(x => esc(S[x] || x)).join('<br>')}</td></tr>`;
  }).join('');
  $('tblInv').innerHTML = `<thead><tr><th class="ck" title="${esc(t('markChecked'))}">✓</th>${multiDoc ? `<th>${C.doc}</th>` : ''}<th>${C.name}</th><th>${C.ean}</th><th>${C.our}</th><th>${C.sup}</th>
    ${state.po ? `<th>${C.order}</th><th>${C.ordered}</th>` : ''}${hasNote ? `<th>${C.noteLine}</th><th>${C.delivered}</th>` : ''}
    <th>${C.says}</th><th>${C.status}</th></tr></thead><tbody>${body}</tbody>`;
  box.hidden = false;
  const ok = rows.filter(r => r.status.every(x => x === 'ok' || x === 'claimConfirmed' || x === 'noNote')).length;
  $('summary').insertAdjacentHTML('beforeend', `<div data-go="docs" class="card ${ok === rows.length ? 'ok' : 'bad'}"><h3>${t('invCard')}</h3>
    <div>${state.invoices.map(v => `<b>${esc(v.meta.docNo)}</b> ${esc(K[v.meta.kind])} ${esc(v.meta.date)}${v.meta.orderNos.length ? ' · ' + esc(v.meta.orderNos.join(', ')) : ''}`).join('<br>')}</div>
    <div class="big">${t(hasNote ? 'invCardLine' : 'invCardLineNoNote', ok, rows.length)}</div></div>`);
}
// goods receipt overview: ordered, on the delivery note, received
function renderReceipt(hasNote) {
  const box = $('grBox');
  if (!state.gr) { box.hidden = true; state.grRows = []; return; }
  // our code for products the order doesn't know, taken from uploaded documents (EAN -> our code)
  const rows = receiptOverview(state.gr, hasNote ? rec : null, state.po, docCodes());
  state.grRows = rows;
  const shown = state.onlyProblems ? rows.filter(grProblem) : rows;
  const C = t('gcol'), S = t('gst');
  const num = v => v == null || Number.isNaN(v) ? '' : String(v);
  const body = shown.map(r => {
    const bad = r.status.some(x => RECEIPT_STATUS_BAD.includes(x));
    const warn = !bad && r.status.some(x => ['receivedMoreThanOrdered', 'notOnOrder', 'partly'].includes(x));
    const info = !bad && !warn && r.status.some(x => ['receivedNotOnNote', 'notDelivered'].includes(x));
    return `<tr class="${bad ? 'bad' : warn ? 'warn' : info ? 'info' : ''}${ckClass(grKey(r))}">
      ${ckCell(grKey(r), grIssue(r))}
      ${state.po ? `<td>${esc(r.orderNo)}${r.rea ? ' / ' + esc(r.rea) : ''}</td>` : ''}<td>${esc(r.code)}</td><td>${esc(r.name)}</td><td>${esc(r.ean)}</td>
      ${state.po ? `<td class="num">${r.ordered != null ? `${r.ordered} ${esc(r.orderUnit)}` : ''}</td>` : ''}
      ${hasNote ? `<td>${r.noteLines.map(n => esc((n.noteNo ? n.noteNo + ' · ' : '') + t('col').pos + ' ' + n.pos)).join('<br>') || '—'}</td><td class="num">${num(r.onNote)}</td>` : ''}
      <td class="num"><b>${num(r.received)}</b></td>
      <td class="num">${r.postings}${r.reversedPostings ? ` <small>(${esc(t('reversedN', r.reversedPostings))}, ${esc(t('countedN', r.countedPostings))})</small>` : ''}</td>
      <td class="st">${r.status.map(x => esc(S[x] || x)).join('<br>')}</td></tr>`;
  }).join('');
  $('tblGR').innerHTML = `<thead><tr><th class="ck" title="${esc(t('markChecked'))}">✓</th>${state.po ? `<th>${C.order}</th>` : ''}<th>${C.our}</th><th>${C.name}</th><th>${C.ean}</th>${state.po ? `<th>${C.ordered}</th>` : ''}
    ${hasNote ? `<th>${C.noteLine}</th><th>${C.onNote}</th>` : ''}<th>${C.received}</th><th>${C.postings}</th><th>${C.status}</th></tr></thead><tbody>${body}</tbody>`;
  box.hidden = false;
  const g = state.gr, net = [...g.byCode.values()].reduce((a, e) => a + e.qty, 0);
  const onNoteRows = rows.filter(r => r.onNote != null);
  const ok = onNoteRows.filter(r => r.received === r.onNote).length;
  $('summary').insertAdjacentHTML('beforeend', `<div data-go="gr" class="card ${!hasNote ? 'warn' : ok === onNoteRows.length ? 'ok' : 'bad'}"><h3>${t('grCard')}</h3>
    <div>${esc(t('grCardLine', g.docs.length, g.lines, g.reversed, net))}</div>
    ${hasNote ? `<div class="big">${t('grAgree', ok, onNoteRows.length)}</div>` : ''}</div>`);
}

// a spreadsheet (xlsx) or text export (csv / tab separated) as a 2-D array
async function readSheet(file) {
  if (/\.xlsx$/i.test(file.name)) {
    const wb = new window.ExcelJS.Workbook();
    await wb.xlsx.load(await file.arrayBuffer());
    const ws = wb.worksheets[0];
    const rows = [];
    ws.eachRow({ includeEmpty: true }, (row, n) => {
      rows[n - 1] = row.values.slice(1).map(v => (v && typeof v === 'object') ? (v.result ?? v.text ?? (v.richText ? v.richText.map(x => x.text).join('') : String(v))) : v);
    });
    return rows;
  }
  const text = await file.text();
  const first = text.split(/\r?\n/)[0];
  const sep = first.includes('\t') ? '\t' : first.split(';').length > first.split(',').length ? ';' : ',';
  return text.split(/\r?\n/).map(l => l.split(sep).map(c => c.replace(/^"|"$/g, '').trim())).map(r => r.map(c => /^-?\d+(?:[.,]\d+)?$/.test(c) ? parseFloat(c.replace(',', '.')) : c));
}

// Result sections are collapsed by default; the ones opened stay open when the page is redrawn
const openSecs = new Set();
document.addEventListener('toggle', e => {
  const d = e.target; if (!(d instanceof HTMLDetailsElement) || !d.dataset.sec || printing || searching || $('search').value.trim()) return;
  if (d.open) openSecs.add(d.dataset.sec); else openSecs.delete(d.dataset.sec);
}, true);
function restoreSections() { document.querySelectorAll('details.sec').forEach(d => { d.open = openSecs.has(d.dataset.sec); }); }
// printing shows everything
let printing = false;
window.addEventListener('beforeprint', () => { printing = true; document.querySelectorAll('details.sec').forEach(d => { d.open = true; }); });
window.addEventListener('afterprint', () => { restoreSections(); printing = false; });

// what counts as a problem (shown when "only problems" is on)
// (a line ticked as checked is no longer a problem)
function itemIssue(it) {
  const po = state.po;
  return !!it.check || Number.isNaN(it.qty) || (it.ean && !eanValid(it.ean)) || (po && !it.po) || (it.po && it.qty !== it.po.qty);
}
const docIssue = r => r.status.some(x => !['ok', 'claimConfirmed', 'noNote'].includes(x));
const grIssue = r => r.status.some(x => !['ok', 'receivedNotOnNote', 'notDelivered'].includes(x));
const docKey = r => 'D:' + [r.doc, r.ean || r.ourCode || r.supplierCode || r.name].join('|');
const grKey = r => 'G:' + r.code;
const itemProblem = it => itemIssue(it) && !state.checked.has(it.ck);
const docProblem = r => docIssue(r) && !state.checked.has(docKey(r));
const grProblem = r => grIssue(r) && !state.checked.has(grKey(r));
// first cell of a row: tick as checked + a short note
function ckCell(key, issue) {
  const on = state.checked.has(key);
  if (!issue && !on) return '<td class="ck"></td>';
  return `<td class="ck"><input type="checkbox" class="ckbox" data-ck="${esc(key)}" ${on ? 'checked' : ''} title="${esc(t('markChecked'))}">
    <input class="cknote" data-ckn="${esc(key)}" value="${esc(state.checked.get(key) || '')}" placeholder="${esc(t('ckNotePh'))}" ${on ? '' : 'hidden'}></td>`;
}
const ckClass = key => state.checked.has(key) ? ' done' : '';
// EAN -> our code, from uploaded documents (for products the order doesn't know)
function docCodes() {
  const m = new Map();
  for (const d of state.invoices) for (const l of d.lines) if (l.ean && l.ourCode) m.set(l.ean, l.ourCode);
  return m;
}
const applyBc = () => { document.body.classList.toggle('nobc', !$('showBc').checked); localStorage.setItem('dnc-bc', $('showBc').checked ? '1' : '0'); };
$('showBc').checked = localStorage.getItem('dnc-bc') === '1';
applyBc();
$('showBc').addEventListener('change', applyBc);
$('onlyProblems').addEventListener('change', e => { state.onlyProblems = e.target.checked; render(); scheduleSave(); });

// clicking a summary card opens its section and scrolls to it
$('summary').addEventListener('click', e => {
  const card = e.target.closest('.card[data-go]'); if (!card) return;
  const d = card.dataset.go.split(' ').map(k => document.querySelector(`details.sec[data-sec="${k}"]:not([hidden])`)).find(Boolean);
  if (!d) return;
  d.open = true;
  d.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

// search: filters the rows of every table; sections with hits open while searching
let searching = false;
function applySearch() {
  const q = $('search').value.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const textOf = tr => (tr.textContent + ' ' + [...tr.querySelectorAll('input')].map(i => i.value).join(' ')).toLowerCase();
  let hits = 0;
  searching = true;
  document.querySelectorAll('#results details.sec').forEach(d => {
    if (d.id === 'rawBox') return;
    let n = 0;
    d.querySelectorAll('tbody tr').forEach(tr => { const ok = !words.length || words.every(w => textOf(tr).includes(w)); tr.hidden = !ok; if (ok) n++; });
    hits += n;
    if (words.length) d.open = n > 0; else d.open = openSecs.has(d.dataset.sec);
  });
  searching = false;
  $('searchInfo').textContent = words.length ? t('searchHits', hits) : '';
}
$('search').addEventListener('input', applySearch);

$('onlyRel').addEventListener('change', e => { state.onlyRel = e.target.checked; render(); scheduleSave(); });

function listTable(title, rows, head, key) {
  return `<details class="list sec" data-sec="list-${esc(key || title.replace(/\W+/g, '').slice(0, 20))}"><summary><h3>${esc(title)}</h3></summary><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></details>`;
}

// edits on the review table
$('tblItems').addEventListener('change', e => {
  const el = e.target; const tr = el.closest('tr'); if (!tr || !el.dataset.f) return;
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
  scheduleSave();
});

// ------------------------------------------------------------------ export
$('btnXlsx').onclick = async () => {
  const btn = $('btnXlsx'); btn.disabled = true; const old = btn.textContent; btn.textContent = t('building');
  try {
    state.rec.items.forEach(it => { it.checked = state.checked.get(it.ck); });
    (state.invRows || []).forEach(r => { r.checked = state.checked.get(docKey(r)); });
    (state.grRows || []).forEach(r => { r.checked = state.checked.get(grKey(r)); });
    const buf = await buildWorkbook({ po: state.po, note: state.note, rec: state.rec, grRows: state.grRows, gr: state.gr, invRows: state.invRows, invoices: state.invoices, hasNote: state.hasNote });
    const nos = state.rec.noteTotals.map(t => t.noteNo).filter(Boolean);
    const name = `${state.hasNote ? 'saateleht_' + (nos.length ? nos.join('_') : 'tundmatu') : state.invoices.length ? 'dokumendid_' + state.invoices.map(v => v.meta.docNo).join('_') : 'vastuvott'}${state.po ? '_' + state.po.orderNos.join('_') : ''}.xlsx`.slice(0, 150);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { console.error(e); alertBox(t('xlsxFailed') + e.message); }
  finally { btn.disabled = false; btn.textContent = t('xlsx'); }
};
$('btnPrint').onclick = () => window.print();

// ------------------------------------------------------------------ mark as checked
$('results').addEventListener('change', e => {
  const el = e.target;
  if (el.matches('input.ckbox')) {
    const key = el.dataset.ck, tr = el.closest('tr'), note = tr.querySelector('input.cknote');
    if (el.checked) state.checked.set(key, note.value.trim()); else state.checked.delete(key);
    // the row stays in view until the page is redrawn, so a note can still be typed
    tr.classList.toggle('done', el.checked);
    note.hidden = !el.checked;
    if (el.checked) note.focus();
    scheduleSave();
  } else if (el.matches('input.cknote')) {
    if (state.checked.has(el.dataset.ckn)) { state.checked.set(el.dataset.ckn, el.value.trim()); scheduleSave(); }
  }
});

// ------------------------------------------------------------------ the scan next to a line
// page of the upload that a delivery note line was read from
function scanOf(it) {
  const gp = state.groups?.[it.noteIdx || 0]?.pages?.[it.page];
  const pg = gp == null ? null : state.pageInfo?.[gp];
  return pg?.img ? { pg, gp } : null;
}
// OCR lines on that page that make up the item (an item can be two lines: "name qty / code EAN")
function linesOf(pg, raw) {
  const norm = s => String(s).replace(/\s+/g, ' ').trim();
  const out = [];
  for (const part of String(raw || '').split(' / ').map(norm).filter(Boolean)) {
    const want = new Set(part.split(' ').filter(x => x.length > 1));
    let best = null, bs = 0;
    for (const l of pg.lines) {
      const lt = norm(l.t);
      if (lt === part) { best = l; bs = 9; break; }
      let hit = 0; for (const x of lt.split(' ')) if (want.has(x)) hit++;
      const sc = hit / Math.max(want.size, 1);
      if (sc > bs) { bs = sc; best = l; }
    }
    if (best && bs >= 0.4 && !out.includes(best)) out.push(best);
  }
  return out;
}
const bitmaps = new Map();
async function bitmapOf(gp) {
  if (!bitmaps.has(gp)) bitmaps.set(gp, createImageBitmap(state.pageInfo[gp].img.blob));
  return bitmaps.get(gp);
}
let scanCtx = null;
async function drawScan() {
  const { it, s, whole } = scanCtx;
  const { pg, gp } = s;
  const bmp = await bitmapOf(gp);
  const k = bmp.width / pg.w;
  const hits = linesOf(pg, it.raw);
  let y0 = 0, y1 = pg.h;
  if (!whole && hits.length) {
    const lh = Math.max(...hits.map(l => l.b[3] - l.b[1]), 20) * 1.5;
    y0 = Math.max(0, Math.min(...hits.map(l => l.b[1])) - lh * 4);
    y1 = Math.min(pg.h, Math.max(...hits.map(l => l.b[3])) + lh * 4);
  }
  const c = $('scanCanvas');
  c.width = bmp.width; c.height = Math.round((y1 - y0) * k);
  const x = c.getContext('2d');
  x.drawImage(bmp, 0, y0 * k, bmp.width, (y1 - y0) * k, 0, 0, c.width, c.height);
  for (const l of hits) {
    const [a, b, cc, d] = l.b.map(v => v * k);
    x.fillStyle = 'rgba(255, 196, 0, 0.28)'; x.strokeStyle = '#e07b00'; x.lineWidth = 3;
    x.fillRect(a - 6, b - y0 * k - 4, cc - a + 12, d - b + 8);
    x.strokeRect(a - 6, b - y0 * k - 4, cc - a + 12, d - b + 8);
  }
  $('scanMsg').textContent = hits.length ? '' : t('scanNotFound');
  $('scanWhole').textContent = t(whole ? 'scanLine' : 'scanPage');
  if (whole && hits.length) {
    // scroll the marked line into view
    const box = $('scanBox');
    box.scrollTop = Math.max(0, hits[0].b[1] * k * (c.clientWidth / c.width) - box.clientHeight / 3);
  } else $('scanBox').scrollTop = 0;
}
async function showScan(it) {
  const s = scanOf(it); if (!s) return;
  scanCtx = { it, s, whole: false };
  $('scanTitle').textContent = `${t('col').pos} ${it.pos} · ${it.name || it.po?.name || ''} · ${isNaN(it.qty) ? '?' : it.qty} ${it.unit || ''}`;
  $('scanPageLabel').textContent = state.labels?.[s.gp] || '';
  $('scanDlg').showModal();
  await drawScan();
}
$('tblItems').addEventListener('click', e => {
  if (e.target.closest('input, select, label') && !e.target.closest('.peek')) return;
  const tr = e.target.closest('tbody tr'); if (!tr) return;
  const it = state.rec.items[+tr.dataset.k];
  if (it && scanOf(it)) showScan(it);
});
$('scanWhole').onclick = () => { scanCtx.whole = !scanCtx.whole; drawScan(); };
$('scanClose').onclick = () => $('scanDlg').close();
$('scanDlg').addEventListener('click', e => { if (e.target === $('scanDlg')) $('scanDlg').close(); });

// ------------------------------------------------------------------ searchable PDF of the scans
$('btnPdf').onclick = async () => {
  const btn = $('btnPdf'); btn.disabled = true; btn.textContent = t('building');
  try {
    const pages = [];
    for (const pg of state.pageInfo) {
      if (!pg.img) continue;
      pages.push({ jpeg: new Uint8Array(await pg.img.blob.arrayBuffer()), imgW: pg.img.w, imgH: pg.img.h, w: pg.w, h: pg.h, lines: pg.lines });
    }
    const nos = (state.rec?.noteTotals || []).map(x => x.noteNo).filter(Boolean);
    const name = `saateleht_${nos.length ? nos.join('_') : 'skaneering'}_otsitav.pdf`.slice(0, 150);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([buildSearchablePdf(pages, name.replace(/\.pdf$/, ''))], { type: 'application/pdf' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { console.error(e); alertBox(t('pdfFailed') + e.message); }
  finally { btn.disabled = false; btn.textContent = t('pdf'); }
};
function updatePdfBtn() { $('btnPdf').hidden = !state.pageInfo?.some(p => p.img); }

// ------------------------------------------------------------------ saved checks (this computer only)
function checkName() {
  const nos = state.hasNote ? (state.rec?.noteTotals || []).map(x => x.noteNo).filter(Boolean) : [];
  const docs = state.invoices.map(v => v.meta.docNo).filter(Boolean);
  const parts = [];
  if (nos.length) parts.push(nos.join(', '));
  else if (docs.length) parts.push(docs.join(', '));
  if (state.po?.orderNos?.length) parts.push(state.po.orderNos.join(', '));
  return parts.join(' · ') || (state.fileNames?.note?.[0] || state.fileNames?.inv?.[0] || state.fileNames?.gr?.[0] || '?');
}
let saveTimer = null;
function scheduleSave() { if (!state.savedId) return; clearTimeout(saveTimer); saveTimer = setTimeout(() => saveNow(false), 800); }
async function saveNow(withPages) {
  if (!state.savedId) return;
  const pages = withPages ? state.pageInfo : null;
  const imgBytes = state.pageInfo.reduce((a, p) => a + (p.img?.blob.size || 0), 0);
  const data = {
    note: state.note, po: state.po, invoices: state.invoices, gr: state.gr, links: state.links, checked: state.checked,
    pagesText: state.pagesText, labels: state.labels, pageSrc: state.pageSrc, groups: state.groups,
    hasNote: state.hasNote, onlyProblems: state.onlyProblems, onlyRel: !!state.onlyRel, fileNames: state.fileNames,
    status: $('status').textContent,
  };
  const rec = {
    id: state.savedId, name: state.customName || checkName(), autoName: checkName(), customName: state.customName || '', savedAt: Date.now(), created: state.savedCreated || (state.savedCreated = Date.now()),
    lines: state.hasNote ? state.rec?.items.length || 0 : 0, pages: state.pageInfo.length, checkedN: state.checked.size,
    size: imgBytes + JSON.stringify(state.pagesText).length * 2, data,
  };
  try {
    try { navigator.storage?.persist?.(); } catch { /* not supported */ }
    // the page images are stored once, without their line boxes copied twice
    await saveCheck(rec, pages);
    $('saveInfo').textContent = t('savedAt', new Date().toLocaleTimeString(getLang() === 'et' ? 'et-EE' : 'en-GB', { hour: '2-digit', minute: '2-digit' }));
  } catch (e) {
    console.error(e);
    $('saveInfo').textContent = t('saveFailed');
  }
}

async function openCheck(id) {
  const r = await loadCheck(id); if (!r) return;
  const d = r.data;
  Object.assign(state, {
    note: d.note, po: d.po, invoices: d.invoices || [], gr: d.gr, links: d.links || {}, checked: d.checked || new Map(),
    pagesText: d.pagesText || [], labels: d.labels || [], pageSrc: d.pageSrc || [], groups: d.groups || [],
    hasNote: d.hasNote, onlyProblems: d.onlyProblems, onlyRel: d.onlyRel, fileNames: d.fileNames,
    pageInfo: r.pages.length ? r.pages : (d.pagesText || []).map(() => ({ img: null, lines: [] })),
    savedId: r.id, savedCreated: r.created, customName: r.customName || '',
    noteFiles: [], poFiles: [], invFiles: [], grFiles: [],
  });
  bitmaps.clear();
  openSecs.clear();
  $('search').value = '';
  showNames(); updateBtn();
  const when = new Date(r.savedAt).toLocaleString(getLang() === 'et' ? 'et-EE' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' });
  progress(1, () => t('openedCheck', r.name, when) + ' ' + d.status);
  render();
  $('saveInfo').textContent = '';
  $('savedDlg').close();
  window.scrollTo(0, $('results').offsetTop - 10);
}

function fmtSize(b) { return b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' kB'; }
async function showSaved() {
  const list = await listChecks().catch(() => []);
  const loc = getLang() === 'et' ? 'et-EE' : 'en-GB';
  $('savedList').innerHTML = list.length ? `<table><thead><tr><th>${esc(t('svName'))}</th><th>${esc(t('svSaved'))}</th><th>${esc(t('svLines'))}</th><th>${esc(t('svSize'))}</th><th></th></tr></thead><tbody>${
    list.map(c => `<tr data-id="${esc(c.id)}"${c.id === state.savedId ? ' class="current"' : ''}>
      <td class="svname"><b>${esc(c.name)}</b> <button type="button" class="linkbtn sv-ren" title="${esc(t('svRename'))}">✎</button>${c.customName && c.autoName ? `<br><small>${esc(c.autoName)}</small>` : ''}${c.checkedN ? `<br><small>${esc(t('svChecked', c.checkedN))}</small>` : ''}</td>
      <td>${esc(new Date(c.savedAt).toLocaleString(loc, { dateStyle: 'short', timeStyle: 'short' }))}</td>
      <td class="num">${c.lines || '—'}</td><td class="num">${fmtSize(c.size || 0)}</td>
      <td class="svbtns"><button type="button" class="sv-open">${esc(t('svOpen'))}</button> <button type="button" class="ghost sv-del">${esc(t('svDelete'))}</button></td></tr>`).join('')
  }</tbody></table>` : `<p>${esc(t('svEmpty'))}</p>`;
  $('svDelAll').disabled = !list.length;
  $('svBackup').disabled = !list.length;
  if (!$('savedDlg').open) $('savedDlg').showModal();
}
// a yes/no box in the page's language
function confirmBox(msg, yesLabel) {
  return new Promise(res => {
    $('confirmMsg').textContent = msg;
    $('confirmYes').textContent = yesLabel || t('svDelete');
    $('confirmYes').classList.toggle('danger', !yesLabel);
    const dlg = $('confirmDlg');
    dlg.returnValue = '';
    dlg.onclose = () => res(dlg.returnValue === 'yes');
    dlg.showModal();
  });
}
// ------------------------------------------------------------------ check for a newer version
// The app's own files are fingerprinted as this page loaded them; the button fetches them again past the
// browser cache and, if anything changed, refreshes the cache and reloads (like Ctrl+F5).
const APP_FILES = ['index.html', 'app.js', 'core.js', 'preprocess.js', 'xlsx.js', 'i18n.js', 'store.js', 'pdfout.js', 'style.css'];
async function fingerprint(cache) {
  const parts = await Promise.all(APP_FILES.map(f => fetch(new URL(f, location.href), { cache }).then(r => { if (!r.ok) throw new Error(f + ' ' + r.status); return r.text(); })));
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('\u0000')));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const loadedPrint = fingerprint('force-cache').catch(() => null);
let toastTimer = null;
function toast(msg, ms = 4000) {
  const el = $('toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}
$('btnUpdate').onclick = async () => {
  const btn = $('btnUpdate'); if (btn.classList.contains('spin')) return;
  btn.classList.add('spin'); toast(t('updChecking'), 60000);
  try {
    const [was, now] = await Promise.all([loadedPrint, fingerprint('no-store')]);
    if (was && was === now) { toast(t('updNone')); return; }
    const pending = state.noteFiles.length + state.poFiles.length + state.invFiles.length + state.grFiles.length;
    const unsavedRun = pending && !state.savedId;
    if (unsavedRun && !(await confirmBox(t('updConfirm'), t('updReload')))) { toast(t('updLater')); return; }
    toast(t('updLoading'), 60000);
    if (state.savedId) await saveNow(false);
    await Promise.all(APP_FILES.map(f => fetch(new URL(f, location.href), { cache: 'reload' })));
    location.reload();
  } catch (e) {
    console.error(e); toast(t('updFailed'));
  } finally { btn.classList.remove('spin'); }
};

// how-to popup, in the chosen language
function renderHelp() { $('helpBody').innerHTML = t('help').map(([h, p]) => `<section class="helpitem"><h3>${esc(h)}</h3><p>${esc(p)}</p></section>`).join(''); }
$('btnHelp').onclick = () => { renderHelp(); $('helpDlg').showModal(); $('helpBody').scrollTop = 0; };
$('helpClose').onclick = () => $('helpDlg').close();
$('helpDlg').addEventListener('click', e => { if (e.target === $('helpDlg')) $('helpDlg').close(); });
$('btnSaved').onclick = () => { $('svMsg').textContent = ''; showSaved(); };
// backup file of all saved checks, and loading one back (on this or another computer)
$('svBackup').onclick = async () => {
  const btn = $('svBackup'); btn.disabled = true; $('svMsg').textContent = t('building');
  try {
    if (state.savedId) await saveNow(false);
    const blob = await backupAll();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `kontrollid_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    $('svMsg').textContent = t('svBackedUp', fmtSize(blob.size));
  } catch (e) { console.error(e); $('svMsg').textContent = t('svBackupFailed') + e.message; }
  finally { btn.disabled = false; }
};
$('svRestore').onclick = () => $('svFile').click();
$('svFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  $('svMsg').textContent = t('svRestoring');
  try {
    const r = await restoreBackup(await f.text());
    await showSaved();
    $('svMsg').textContent = t('svRestored', r.added, r.replaced);
  } catch (err) { console.error(err); $('svMsg').textContent = t('svRestoreFailed', f.name); }
};
$('svClose').onclick = () => $('savedDlg').close();
$('savedDlg').addEventListener('click', e => { if (e.target === $('savedDlg')) $('savedDlg').close(); });
$('savedList').addEventListener('click', async e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr) return;
  const id = tr.dataset.id, name = tr.querySelector('b').textContent;
  if (e.target.closest('.sv-ren')) {
    // rename in place: Enter or leaving the box saves, Esc cancels, an empty name goes back to the automatic one
    const cell = tr.querySelector('.svname');
    cell.innerHTML = `<input class="svinput" maxlength="120" value="${esc(name)}" placeholder="${esc(t('svRenamePh'))}">`;
    const inp = cell.querySelector('input'); inp.focus(); inp.select();
    let done = false;
    const finish = async ok => {
      if (done) return; done = true;
      if (ok) {
        const v = inp.value.trim();
        await renameCheck(id, v);
        if (id === state.savedId) state.customName = v;
      }
      showSaved();
    };
    inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); finish(true); } else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); } });
    inp.addEventListener('blur', () => finish(true));
    return;
  }
  if (e.target.closest('.sv-open')) openCheck(id);
  else if (e.target.closest('.sv-del') && await confirmBox(t('svConfirmDel', name))) {
    await deleteCheck(id);
    if (id === state.savedId) state.savedId = null;
    showSaved();
  }
});
$('svDelAll').onclick = async () => {
  if (!(await confirmBox(t('svConfirmAll')))) return;
  await deleteAllChecks();
  state.savedId = null;
  showSaved();
};

