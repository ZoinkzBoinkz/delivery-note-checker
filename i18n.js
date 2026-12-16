// Interface texts in English and Estonian. The Excel file and the line notes stay in Estonian.
const T = {
  en: {
    title: 'Delivery note check',
    sub: 'Delivery note → searchable, checked against the order, with scannable barcodes. Everything runs in this browser; no file is uploaded anywhere.',
    noteTitle: '1. Delivery note scan(s)',
    noteHelp: 'One or more delivery notes: PDFs or photos. Notes are told apart by their number.',
    noteDrop: 'Click or drop files here (more can be added later)',
    poTitle: '2. Order(s) (PO PDF)',
    poHelp: 'Optional, one or more. Leave empty to just read the note(s), check totals and make barcodes',
    poDrop: 'Click or drop file(s) here (more can be added later)',
    run: 'Process', clear: 'Clear all', clearBox: 'Clear', remove: 'Remove', xlsx: 'Download Excel with barcodes', print: 'Print / save as PDF', building: 'Building…',
    linesTitle: 'Delivery note lines',
    linesHint: '(edit quantity, EAN or order line if OCR got it wrong; yellow = please check)',
    rawTitle: 'OCR text per page (for searching and spot checks)',
    footer: 'Runs offline in the browser · OCR: Tesseract (Estonian, English, Finnish, German)',
    readingFiles: 'Reading files…',
    loadingOcr: 'Loading OCR engine (first time can take a little while)…',
    ocrPage: (i, n) => `OCR page ${i} of ${n}…`,
    ocrTurn: (i, n) => `OCR page ${i} of ${n} (turning sideways page)…`,
    readingPO: (i, n) => `Reading order PDF ${i} of ${n}…`,
    noPOLines: f => `No order lines found in ${f}, skipped.`,
    skippedInvoice: (n, p) => `Skipped ${n} invoice page(s) (${p}): the packing list is used instead.`,
    skippedCopy: (n, p) => `Skipped ${n} page(s) (${p}) that repeat earlier pages.`,
    turned: n => `Turned ${n} sideways page(s).`,
    done: (lines, pages, notes, orders) => `Done: ${lines} lines read from ${pages} page(s), ${notes} delivery note(s)${orders != null ? `, ${orders} order(s)` : ''}.`,
    error: 'Error: ', xlsxFailed: 'Excel export failed: ',
    pageAbbr: 'p.', page: 'Page',
    notesCardMulti: 'Delivery notes and their own totals', notesCard: 'Delivery note and its own totals',
    noNumber: '(no number)', linesPcs: (l, q) => `${l} lines / ${q} pcs`, printed: 'printed', noTotals: 'no totals printed',
    total: 'Total',
    orderCard: 'Customer order no.', notFound: 'not found',
    unknownOrders: o => `Note mentions order ${o}, but no PO for it was uploaded.`,
    misreadOrders: o => `Also read a few times: ${o} (most likely misread order numbers).`,
    eanCard: 'EAN check digits', invalid: n => `${n} invalid`, allValid: 'All valid', noEan: n => `${n} line(s) without EAN`,
    compared: o => `Compared with order ${o}`, matches: 'Matches the order', noMatch: 'Does not match',
    orderStats: o => `Ordered ${o.lines} lines / ${o.qty} pcs · delivered ${o.deliveredLines} / ${o.deliveredQty} · missing ${o.missing} lines (${o.missingQty} pcs) · short ${o.short} lines (${o.shortQty} pcs)${o.over ? ` · over ${o.over}` : ''}`,
    notOnAny: 'Not on any order', nLines: n => `${n} line(s)`, seeBelow: 'See the list below',
    orderTitle: 'Order', noPO: 'No PO uploaded', addPO: 'Add the order PDF(s) to compare.',
    unitsCard: 'Units differ from the order', unitsText: p => `Note vs order: ${p}. Quantities are compared as written; check pack sizes.`,
    checkCard: 'Needs a look', yellowBelow: 'Highlighted yellow below', nothingFlagged: 'Nothing flagged',
    notOnOrder: '— not on order —',
    col: { note: 'Note', pos: 'Pos', name: 'Name', ean: 'EAN', qty: 'Qty', unit: 'Unit', bc: 'Barcode', rea: 'PO line', order: 'Order', ordered: 'Ordered', our: 'Our code', sup: 'Supplier code', notes: 'Notes (Estonian, as in Excel)', orderedDelivered: 'Ordered → delivered' },
    missingList: (multi, n, q) => `Ordered but NOT on ${multi ? 'these delivery notes' : 'this delivery note'} (${n} lines, ${q} pcs)`,
    shortList: (n, q) => `Short-shipped (${n} lines, ${q} pcs missing)`,
    overList: n => `Delivered more than ordered (${n} lines)`,
    extraList: (multi, n) => `On the note but NOT on ${multi ? 'any order' : 'the order'} (${n} lines)`,
  },
  et: {
    title: 'Saatelehe kontroll',
    sub: 'Saateleht → otsitav, tellimusega võrreldud, skaneeritavate triipkoodidega. Kõik toimub selles brauseris; ühtegi faili ei laadita kuhugi üles.',
    noteTitle: '1. Saatelehe skaneering(ud)',
    noteHelp: 'Üks või mitu saatelehte: PDF-id või fotod. Saatelehed eristatakse numbri järgi.',
    noteDrop: 'Kliki või lohista failid siia (hiljem saab juurde lisada)',
    poTitle: '2. Tellimus(ed) (PO PDF)',
    poHelp: 'Valikuline, üks või mitu. Jäta tühjaks, kui soovid ainult saatelehte lugeda, summasid kontrollida ja triipkoode teha',
    poDrop: 'Kliki või lohista fail(id) siia (hiljem saab juurde lisada)',
    run: 'Töötle', clear: 'Tühjenda kõik', clearBox: 'Tühjenda', remove: 'Eemalda', xlsx: 'Laadi alla Excel triipkoodidega', print: 'Prindi / salvesta PDF-ina', building: 'Koostan…',
    linesTitle: 'Saatelehe read',
    linesHint: '(paranda kogust, EAN-i või tellimuse rida, kui OCR eksis; kollane = palun kontrolli)',
    rawTitle: 'OCR tekst lehekülgede kaupa (otsimiseks ja kontrolliks)',
    footer: 'Töötab brauseris võrguta · OCR: Tesseract (eesti, inglise, soome, saksa)',
    readingFiles: 'Loen faile…',
    loadingOcr: 'Laadin OCR mootorit (esimesel korral võib veidi aega võtta)…',
    ocrPage: (i, n) => `OCR: lehekülg ${i} / ${n}…`,
    ocrTurn: (i, n) => `OCR: lehekülg ${i} / ${n} (pööran külili lehte)…`,
    readingPO: (i, n) => `Loen tellimuse PDF-i ${i} / ${n}…`,
    noPOLines: f => `Failist ${f} ei leitud tellimuse ridu, jätsin vahele.`,
    skippedInvoice: (n, p) => `Jätsin vahele ${n} arve lehekülge (${p}): kasutan pakkelehte.`,
    skippedCopy: (n, p) => `Jätsin vahele ${n} lehekülge (${p}), mis kordavad varasemaid.`,
    turned: n => `Pöörasin ${n} külili lehekülge.`,
    done: (lines, pages, notes, orders) => `Valmis: ${lines} rida ${pages} leheküljelt, ${notes} saateleht(e)${orders != null ? `, ${orders} tellimus(t)` : ''}.`,
    error: 'Viga: ', xlsxFailed: 'Exceli koostamine ebaõnnestus: ',
    pageAbbr: 'lk', page: 'Lehekülg',
    notesCardMulti: 'Saatelehed ja nende enda summad', notesCard: 'Saateleht ja selle enda summad',
    noNumber: '(numbrita)', linesPcs: (l, q) => `${l} rida / ${q} tk`, printed: 'trükitud', noTotals: 'summasid pole trükitud',
    total: 'Kokku',
    orderCard: 'Kliendi tellimuse nr', notFound: 'ei leitud',
    unknownOrders: o => `Saatelehel on tellimus ${o}, aga selle PO-d ei laaditud.`,
    misreadOrders: o => `Loetud ka mõned korrad: ${o} (tõenäoliselt valesti loetud tellimuse numbrid).`,
    eanCard: 'EAN kontrollnumbrid', invalid: n => `${n} vigast`, allValid: 'Kõik korras', noEan: n => `${n} rida ilma EAN-ita`,
    compared: o => `Võrdlus tellimusega ${o}`, matches: 'Vastab tellimusele', noMatch: 'Ei vasta',
    orderStats: o => `Tellitud ${o.lines} rida / ${o.qty} tk · tarnitud ${o.deliveredLines} / ${o.deliveredQty} · puudu ${o.missing} rida (${o.missingQty} tk) · vajaka ${o.short} rida (${o.shortQty} tk)${o.over ? ` · üle ${o.over}` : ''}`,
    notOnAny: 'Pole üheski tellimuses', nLines: n => `${n} rida`, seeBelow: 'Vaata nimekirja allpool',
    orderTitle: 'Tellimus', noPO: 'PO-d ei laaditud', addPO: 'Lisa tellimuse PDF(id) võrdlemiseks.',
    unitsCard: 'Ühik erineb tellimusest', unitsText: p => `Saateleht vs tellimus: ${p}. Koguseid võrreldakse nii, nagu need on kirjas; kontrolli pakendi suurust.`,
    checkCard: 'Vajab ülevaatust', yellowBelow: 'Allpool kollasega märgitud', nothingFlagged: 'Midagi pole märgitud',
    notOnOrder: '— pole tellimusel —',
    col: { note: 'Saateleht', pos: 'Pos', name: 'Nimetus', ean: 'EAN', qty: 'Kogus', unit: 'Ühik', bc: 'Triipkood', rea: 'PO rida', order: 'Tellimus', ordered: 'Tellitud', our: 'Meie kood', sup: 'Tarnija kood', notes: 'Märkused', orderedDelivered: 'Tellitud → tarnitud' },
    missingList: (multi, n, q) => `Tellitud, aga POLE ${multi ? 'nendel saatelehtedel' : 'sellel saatelehel'} (${n} rida, ${q} tk)`,
    shortList: (n, q) => `Vajaka tarnitud (${n} rida, ${q} tk puudu)`,
    overList: n => `Tarnitud rohkem kui tellitud (${n} rida)`,
    extraList: (multi, n) => `Saatelehel, aga POLE ${multi ? 'üheski tellimuses' : 'tellimuses'} (${n} rida)`,
  },
};

const KEY = 'dnc-lang';
let lang = localStorage.getItem(KEY) || (/^et\b/i.test(navigator.language || '') ? 'et' : 'en');
if (!T[lang]) lang = 'en';

export const getLang = () => lang;
export function setLang(l) { if (T[l]) { lang = l; try { localStorage.setItem(KEY, l); } catch { /* private mode */ } } }
export function t(key, ...args) {
  const v = key.split('.').reduce((o, k) => o?.[k], T[lang]) ?? key.split('.').reduce((o, k) => o?.[k], T.en);
  return typeof v === 'function' ? v(...args) : v ?? key;
}
// fills every element that has data-i18n="key"
export function applyStatic(root = document) {
  document.documentElement.lang = lang;
  document.title = t('title');
  root.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  root.querySelectorAll('[data-lang]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.lang === lang)));
}
