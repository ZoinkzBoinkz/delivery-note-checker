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

export async function buildWorkbook({ po, note, rec }) {
  const ExcelJS = window.ExcelJS;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Saatelehe kontroll';
  const noteNo = note.meta.noteNo || '';
  const ws = wb.addWorksheet(('Saateleht ' + noteNo).trim().slice(0, 31), {
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } },
  });
  ws.columns = [
    { key: 'pos', width: 7 },
    { key: 'name', width: 44 },
    { key: 'ean', width: 16 },
    { key: 'qty', width: 7 },
    { key: 'bc', width: 30 },
    { key: 'rea', width: 8 },
    { key: 'code', width: 10 },
    { key: 'sup', width: 13 },
    { key: 'ord', width: 8 },
    { key: 'notes', width: 36 },
  ];
  const orderNo = note.meta.customerOrderNo || po?.orderNo || '';
  const bold = { bold: true };
  // labels and values in one cell each, so the text is not clipped by the narrow Pos column
  ws.getCell('A1').value = `Tarnija: ${po?.supplier || ''}`;
  ws.getCell('A2').value = `Saateleht: ${noteNo || '?'}${note.meta.date ? `   (${note.meta.date})` : ''}`;
  ws.getCell('A3').value = `Kliendi tellimuse nr: ${orderNo}`;
  ['A1', 'A2'].forEach(a => { ws.getCell(a).font = bold; });
  ws.getCell('A3').font = { bold: true, size: 12 };
  ws.getRow(4).height = 45;
  ws.getRow(5).height = 7.5;
  if (orderNo) {
    const id = wb.addImage({ base64: barcodePng(orderNo, 'CODE128'), extension: 'png' });
    ws.addImage(id, { tl: { col: 1, row: 3 }, ext: { width: 2476080 * PX_PER_EMU, height: 523440 * PX_PER_EMU }, editAs: 'oneCell' });
  }
  const header = ['Pos', 'Nimetus', 'EAN', 'Kogus', 'Triipkood', 'PO rida', 'Meie kood', 'Tarnija kood', 'Tellitud', 'Märkused'];
  if (!po) { header[5] = header[6] = header[8] = ''; ws.getColumn(6).hidden = true; ws.getColumn(7).hidden = true; ws.getColumn(9).hidden = true; }
  const hr = ws.getRow(6);
  hr.values = header; hr.height = 21.75;
  hr.eachCell(c => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  const thin = { style: 'thin', color: { argb: 'FFBFBFBF' } };
  let r = 7;
  for (const it of rec.items) {
    const row = ws.getRow(r);
    row.values = [
      it.pos, it.name || it.po?.name || '', it.ean || '', isNaN(it.qty) ? null : it.qty, null,
      it.po?.rea || '', it.po?.code || '', it.supplierCode || it.po?.supplierCode || '',
      it.po ? it.po.qty : null, it.notes.join('; '),
    ];
    row.height = 30;
    row.eachCell({ includeEmpty: true }, (c, col) => {
      c.alignment = { vertical: 'middle', wrapText: col === 2 || col === 10, horizontal: [1, 4, 6, 9].includes(col) ? 'center' : undefined };
      c.border = { bottom: thin };
      if (it.check) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
    });
    ws.getCell(r, 3).numFmt = '@';
    const fmt = barcodeFormat(it.ean);
    if (fmt) {
      const id = wb.addImage({ base64: barcodePng(it.ean, fmt), extension: 'png' });
      ws.addImage(id, { tl: { col: 4, row: r - 1 }, ext: { width: 1714320 * PX_PER_EMU, height: 333000 * PX_PER_EMU }, editAs: 'oneCell' });
    }
    r++;
  }
  const first = 7, last = r - 1;
  const tot = ws.getRow(r);
  tot.getCell(2).value = `KOKKU (${rec.items.length} rida)`;
  tot.getCell(4).value = { formula: `SUM(D${first}:D${last})`, result: rec.totals.qty };
  tot.font = bold; tot.getCell(4).alignment = { horizontal: 'center' };
  r += 2;
  const line = (text, opts = {}) => { const c = ws.getCell(r, 2); c.value = text; if (opts.bold) c.font = bold; if (opts.color) c.font = { bold: !!opts.bold, color: { argb: opts.color } }; r++; return ws.getRow(r - 1); };

  const t = rec.totals;
  const parts = [];
  if (t.noteLines != null) parts.push(`Artikleid kokku ${t.noteLines} — ${t.linesOk ? 'klapib' : `EI KLAPI (loetud ${t.lines})`}`);
  if (t.noteQty != null) parts.push(`Kogus kokku ${t.noteQty} — ${t.qtyOk ? 'klapib' : `EI KLAPI (loetud ${t.qty})`}`);
  line('Kontroll saatelehe kokkuvõttega: ' + (parts.length ? parts.join('; ') : 'saatelehel kokkuvõtet ei leitud'), { bold: true, color: (t.linesOk === false || t.qtyOk === false) ? 'FFC00000' : undefined });
  r++;
  if (po) {
    const status = rec.matches ? 'KLAPIB' : 'EI KLAPI';
    line(`VÕRDLUS OSTUTELLIMUSEGA ${po.orderNo}: tellitud ${rec.poTotals.lines} rida / ${rec.poTotals.qty} tk — tarnitud ${t.lines} rida / ${t.qty} tk. ${status}.`, { bold: true, color: rec.matches ? 'FF007A33' : 'FFC00000' });
    if (!rec.orderOk) line(`HOIATUS: saatelehel on tellimuse nr ${note.meta.orderNosOnNote.join(', ')}, mitte ${po.orderNo}`, { bold: true, color: 'FFC00000' });
    if (rec.missing.length) {
      line(`Tellitud, kuid EI OLE selle saatelehe peal (${rec.missing.length} rida, ${rec.missingQty} tk):`, { bold: true });
      for (const l of rec.missing) {
        const row = line(`    ${l.rea}  ${l.name}`);
        row.getCell(3).value = l.ean; row.getCell(3).numFmt = '@'; row.getCell(4).value = l.qty;
        row.getCell(7).value = l.code; row.getCell(8).value = l.supplierCode;
      }
      r++;
    }
    if (rec.short.length) {
      line(`Osaliselt tarnitud (${rec.short.length} rida, puudu ${rec.shortQty} tk):`, { bold: true });
      for (const l of rec.short) {
        const row = line(`    ${l.rea}  ${l.name}  — tellitud ${l.qty}, tarnitud ${l.delivered}`);
        row.getCell(3).value = l.ean; row.getCell(3).numFmt = '@'; row.getCell(4).value = l.delivered - l.qty;
        row.getCell(7).value = l.code; row.getCell(8).value = l.supplierCode;
      }
      r++;
    }
    if (rec.over.length) {
      line(`Tarnitud rohkem kui tellitud (${rec.over.length} rida):`, { bold: true });
      for (const l of rec.over) {
        const row = line(`    ${l.rea}  ${l.name}  — tellitud ${l.qty}, tarnitud ${l.delivered}`);
        row.getCell(3).value = l.ean; row.getCell(3).numFmt = '@'; row.getCell(4).value = l.delivered - l.qty;
      }
      r++;
    }
    const extra = rec.items.filter(i => !i.po);
    if (extra.length) {
      line(`Saatelehel, kuid EI OLE tellimusel (${extra.length} rida):`, { bold: true });
      for (const i of extra) {
        const row = line(`    Pos ${i.pos}  ${i.name}`);
        row.getCell(3).value = i.ean; row.getCell(3).numFmt = '@'; row.getCell(4).value = i.qty;
      }
      r++;
    }
  }
  line('Kollased read: OCR-i või sobitamise tõttu kontrollida käsitsi.', { color: 'FF7F6000' });
  ws.views = [{ state: 'frozen', ySplit: 6 }];
  ws.pageSetup.printTitlesRow = '6:6';
  return wb.xlsx.writeBuffer();
}
