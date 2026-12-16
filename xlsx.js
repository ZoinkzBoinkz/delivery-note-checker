// Builds the barcode workbook (layout modelled on a hand-made reference sheet).
// Needs globals ExcelJS and JsBarcode (vendored in lib/).
import { eanValid } from './core.js';

const PX_PER_EMU = 1 / 9525;

function barcodePng(value, format) {
  const canvas = document.createElement('canvas');
  // EAN-13: ~2 px per module -> about 218 x 105 px like the reference file
  const opts = format === 'EAN13'
    ? { format: 'EAN13', width: 2, height: 80, fontSize: 18, margin: 6, marginLeft: 22, marginRight: 16, flat: true, background: '#ffffff' }
    : { format: 'CODE128', width: 2, height: 100, fontSize: 20, margin: 10, marginLeft: 24, marginRight: 24, background: '#ffffff' };
  window.JsBarcode(canvas, value, opts);
  return canvas.toDataURL('image/png');
}

export function barcodeSvg(value, format) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  window.JsBarcode(svg, value, format === 'EAN13'
    ? { format: 'EAN13', width: 1.6, height: 42, fontSize: 13, margin: 4, flat: true }
    : { format: 'CODE128', width: 1.8, height: 50, fontSize: 14, margin: 6 });
  return svg;
}

export function barcodeFormat(ean) {
  if (/^\d{13}$/.test(ean) && eanValid(ean)) return 'EAN13';
  if (/^\d{8}$/.test(ean) && eanValid(ean)) return 'EAN8';
  return ean ? 'CODE128' : null;
}

const BOLD = { bold: true };
const THIN = { style: 'thin', color: { argb: 'FFBFBFBF' } };
const PAGE = { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } };

// Customer order number(s) as Code128 in row 4 (up to 3 side by side, more go to extra rows)
function orderBarcodes(wb, ws, orderNos, firstRow) {
  const slots = [1, 4, 6];
  let row = firstRow;
  orderNos.forEach((o, i) => {
    if (i && i % slots.length === 0) row += 2;
    const col = slots[i % slots.length];
    ws.getCell(row + 1, col + 1).value = o; ws.getCell(row + 1, col + 1).font = { size: 9, color: { argb: 'FF7F7F7F' } };
    const id = wb.addImage({ base64: barcodePng(o, 'CODE128'), extension: 'png' });
    ws.getRow(row).height = 45;
    ws.addImage(id, { tl: { col, row: row - 1 }, ext: { width: 2476080 * PX_PER_EMU, height: 523440 * PX_PER_EMU }, editAs: 'oneCell' });
  });
  return row + (orderNos.length > 1 ? 2 : 1);
}

function header(ws, rowNo, cols) {
  const hr = ws.getRow(rowNo);
  hr.values = cols.map(c => c.title); hr.height = 21.75;
  hr.eachCell(c => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  });
}

// Writes the comparison block (missing / short / over / not ordered) from row r; returns next free row
function comparisonBlock(ws, r, { po, rec, multiPO, multiNote }) {
  const line = (text, opts = {}) => { const c = ws.getCell(r, 2); c.value = text; c.font = { bold: !!opts.bold, color: opts.color ? { argb: opts.color } : undefined }; r++; return ws.getRow(r - 1); };
  const put = (row, l, qty) => {
    row.getCell(C('ean')).value = l.ean; row.getCell(C('ean')).numFmt = '@'; row.getCell(C('qty')).value = qty; row.getCell(C('unit')).value = l.unit || '';
    row.getCell(C('rea')).value = l.rea; row.getCell(C('ref')).value = multiPO ? l.orderNo : l.code; row.getCell(C('sup')).value = l.supplierCode;
  };
  for (const o of rec.perOrder) {
    line(`VÕRDLUS OSTUTELLIMUSEGA ${o.orderNo}: tellitud ${o.lines} rida / ${o.qty} tk — tarnitud ${o.deliveredLines} rida / ${o.deliveredQty} tk. ${o.matches ? 'KLAPIB' : 'EI KLAPI'}.`, { bold: true, color: o.matches ? 'FF007A33' : 'FFC00000' });
  }
  if (rec.unknownOrders.length) line(`HOIATUS: saatelehel on tellimus(ed) ${rec.unknownOrders.join(', ')}, mille PO-d ei laaditud üles`, { bold: true, color: 'FFC00000' });
  r++;
  const tag = l => multiPO ? `${l.orderNo} / ${l.rea}` : l.rea;
  if (rec.missing.length) {
    line(`Tellitud, kuid EI OLE ${multiNote ? 'nende saatelehtede' : 'selle saatelehe'} peal (${rec.missing.length} rida, ${rec.missingQty} tk):`, BOLD_OPT);
    for (const l of rec.missing) put(line(`    ${tag(l)}  ${l.name}`), l, l.qty);
    r++;
  }
  if (rec.short.length) {
    line(`Osaliselt tarnitud (${rec.short.length} rida, puudu ${rec.shortQty} tk):`, BOLD_OPT);
    for (const l of rec.short) put(line(`    ${tag(l)}  ${l.name}  — tellitud ${l.qty}, tarnitud ${l.delivered}`), l, l.delivered - l.qty);
    r++;
  }
  if (rec.over.length) {
    line(`Tarnitud rohkem kui tellitud (${rec.over.length} rida):`, BOLD_OPT);
    for (const l of rec.over) put(line(`    ${tag(l)}  ${l.name}  — tellitud ${l.qty}, tarnitud ${l.delivered}`), l, l.delivered - l.qty);
    r++;
  }
  const extra = rec.items.filter(i => !i.po);
  if (extra.length) {
    line(`Saatelehel, kuid EI OLE ${multiPO ? 'ühelgi tellimusel' : 'tellimusel'} (${extra.length} rida):`, BOLD_OPT);
    for (const i of extra) {
      const row = line(`    ${multiNote ? `Saateleht ${rec.noteTotals[i.noteIdx].noteNo}, ` : ''}Pos ${i.pos}  ${i.name}`);
      row.getCell(C('ean')).value = i.ean; row.getCell(C('ean')).numFmt = '@'; row.getCell(C('qty')).value = i.qty; row.getCell(C('unit')).value = i.unit || '';
    }
    r++;
  }
  return r;
}
const BOLD_OPT = { bold: true };

// Column layout. C(key) -> 1-based column number. Pos, Nimetus, EAN, Kogus stay in A-D like the reference sheet.
const COL_KEYS = ['pos', 'name', 'ean', 'qty', 'unit', 'bc', 'rea', 'ref', 'sup', 'ord', 'ordUnit', 'notes'];
const C = k => COL_KEYS.indexOf(k) + 1;
function COLS(po, multiPO) {
  return [
    { title: 'Pos', width: 7 },
    { title: 'Nimetus', width: 44 },
    { title: 'EAN', width: 16 },
    { title: 'Kogus', width: 7 },
    { title: 'Ühik', width: 6 },
    { title: 'Triipkood', width: 30 },
    { title: po ? 'PO rida' : '', width: 8, hide: !po },
    { title: po ? (multiPO ? 'Tellimus' : 'Meie kood') : '', width: multiPO ? 12 : 10, hide: !po },
    { title: 'Tarnija kood', width: 13 },
    { title: po ? 'Tellitud' : '', width: 8, hide: !po },
    { title: po ? 'Tell. ühik' : '', width: 7, hide: !po },
    { title: 'Märkused', width: 36 },
  ];
}

export async function buildWorkbook({ po, note, rec }) {
  const ExcelJS = window.ExcelJS;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Saatelehe kontroll';
  const multiNote = rec.noteTotals.length > 1;
  const multiPO = !!po && (po.orderNos || []).length > 1;

  const cols = COLS(po, multiPO);
  const setCols = ws => { ws.columns = cols.map(c => ({ width: c.width })); cols.forEach((c, i) => { if (c.hide) ws.getColumn(i + 1).hidden = true; }); };

  // Batch comparison sheet first, when several delivery notes are in one go
  if (multiNote && po) {
    const ws = wb.addWorksheet('Võrdlus', { pageSetup: PAGE });
    setCols(ws);
    ws.getCell('A1').value = `Tarnija: ${po.supplier || ''}`; ws.getCell('A1').font = BOLD;
    ws.getCell('A2').value = `Saatelehed: ${rec.noteTotals.map(t => t.noteNo || '?').join(', ')}`; ws.getCell('A2').font = BOLD;
    ws.getCell('A3').value = `Kliendi tellimuse nr: ${po.orderNos.join(', ')}`; ws.getCell('A3').font = { bold: true, size: 12 };
    let r = orderBarcodes(wb, ws, po.orderNos, 4) + 1;
    for (const t of rec.noteTotals) {
      ws.getCell(r, 2).value = `Saateleht ${t.noteNo || '?'}: ${t.lines} rida / ${t.qty} tk` +
        (t.noteLines != null || t.noteQty != null ? ` — saatelehel ${t.noteLines ?? '?'} rida / ${t.noteQty ?? '?'} tk, ${t.linesOk !== false && t.qtyOk !== false ? 'klapib' : 'EI KLAPI'}` : ' — kokkuvõtet pole');
      if (t.linesOk === false || t.qtyOk === false) ws.getCell(r, 2).font = { bold: true, color: { argb: 'FFC00000' } };
      r++;
    }
    r++;
    comparisonBlock(ws, r, { po, rec, multiPO, multiNote });
  }

  rec.noteTotals.forEach((t, ni) => {
    const items = rec.items.filter(i => i.noteIdx === ni);
    let name = ('Saateleht ' + (t.noteNo || ni + 1)).slice(0, 31);
    if (wb.getWorksheet(name)) name = (name.slice(0, 27) + ' (' + (ni + 1) + ')');
    const ws = wb.addWorksheet(name, { pageSetup: PAGE });
    setCols(ws);
    const orders = [...new Set([...items.filter(i => i.po).map(i => i.po.orderNo), ...(t.orderNos || [])])]
      .filter(o => !po || po.orderNos.includes(o) || (t.orderNos || []).includes(o));
    const meta = (note.notes || [note.meta])[ni] || {};
    ws.getCell('A1').value = `Tarnija: ${po?.supplier || ''}`;
    ws.getCell('A2').value = `Saateleht: ${t.noteNo || '?'}${t.date ? `   (${t.date})` : ''}`;
    ws.getCell('A3').value = `Kliendi tellimuse nr: ${orders.join(', ') || meta.customerOrderNo || ''}`;
    ['A1', 'A2'].forEach(a => { ws.getCell(a).font = BOLD; });
    ws.getCell('A3').font = { bold: true, size: 12 };
    let hdr = orderBarcodes(wb, ws, orders, 4) + 1;
    ws.getRow(hdr - 1).height = 7.5;
    header(ws, hdr, cols);
    let r = hdr + 1;
    for (const it of items) {
      const row = ws.getRow(r);
      row.values = [
        it.pos, it.name || it.po?.name || '', it.ean || '', isNaN(it.qty) ? null : it.qty, it.unit || '', null,
        it.po?.rea || '', multiPO ? (it.po?.orderNo || '') : (it.po?.code || ''), it.supplierCode || it.po?.supplierCode || '',
        it.po ? it.po.qty : null, it.po?.unit || '', it.notes.join('; '),
      ];
      row.height = 30;
      row.eachCell({ includeEmpty: true }, (c, col) => {
        c.alignment = { vertical: 'middle', wrapText: col === C('name') || col === C('notes'), horizontal: [C('pos'), C('qty'), C('unit'), C('rea'), C('ord'), C('ordUnit')].includes(col) ? 'center' : undefined };
        c.border = { bottom: THIN };
        if (it.check) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
      });
      ws.getCell(r, C('ean')).numFmt = '@';
      const fmt = barcodeFormat(it.ean);
      if (fmt) {
        const id = wb.addImage({ base64: barcodePng(it.ean, fmt), extension: 'png' });
        ws.addImage(id, { tl: { col: C('bc') - 1, row: r - 1 }, ext: { width: 1714320 * PX_PER_EMU, height: 333000 * PX_PER_EMU }, editAs: 'oneCell' });
      }
      r++;
    }
    const first = hdr + 1, last = r - 1;
    const tot = ws.getRow(r);
    tot.getCell(2).value = `KOKKU (${items.length} rida)`;
    tot.getCell(4).value = { formula: `SUM(D${first}:D${Math.max(first, last)})`, result: t.qty };
    tot.font = BOLD; tot.getCell(4).alignment = { horizontal: 'center' };
    r += 2;
    const parts = [];
    if (t.noteLines != null) parts.push(`Artikleid kokku ${t.noteLines} — ${t.linesOk ? 'klapib' : `EI KLAPI (loetud ${t.lines})`}`);
    if (t.noteQty != null) parts.push(`Kogus kokku ${t.noteQty} — ${t.qtyOk ? 'klapib' : `EI KLAPI (loetud ${t.qty})`}`);
    const c = ws.getCell(r, 2);
    c.value = 'Kontroll saatelehe kokkuvõttega: ' + (parts.length ? parts.join('; ') : 'saatelehel kokkuvõtet ei leitud');
    c.font = { bold: true, color: (t.linesOk === false || t.qtyOk === false) ? { argb: 'FFC00000' } : undefined };
    r += 2;
    if (po && !multiNote) r = comparisonBlock(ws, r, { po, rec, multiPO, multiNote });
    else if (po) { ws.getCell(r, 2).value = 'Võrdlus tellimus(t)ega: vaata lehte "Võrdlus".'; r += 2; }
    ws.getCell(r, 2).value = 'Kollased read: OCR-i või sobitamise tõttu kontrollida käsitsi.';
    ws.getCell(r, 2).font = { color: { argb: 'FF7F6000' } };
    ws.views = [{ state: 'frozen', ySplit: hdr }];
    ws.pageSetup.printTitlesRow = `${hdr}:${hdr}`;
  });
  return wb.xlsx.writeBuffer();
}
