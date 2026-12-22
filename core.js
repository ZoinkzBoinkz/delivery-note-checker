// Core logic: PO parsing, delivery note parsing, reconciliation.
// Pure functions, no DOM. Used by the browser app and by the Node test harness.

export function eanValid(code) {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
  const d = code.split('').map(Number);
  const check = d.pop();
  let sum = 0;
  d.reverse().forEach((n, i) => { sum += n * (i % 2 === 0 ? 3 : 1); });
  return (10 - (sum % 10)) % 10 === check;
}

const norm = s => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toUpperCase();
// OCR look-alikes inside digit-heavy tokens
const digitFix = s => s.replace(/[Oo]/g, '0').replace(/[Il|!]/g, '1').replace(/[S]/g, '5').replace(/B/g, '8');
// comparison key for supplier codes: OCR often reads B as 8, O as 0, I as 1
const codeKey = s => norm(s).replace(/[^0-9A-Z]/g, '').replace(/B/g, '8').replace(/O/g, '0').replace(/[IL]/g, '1');

// ---------------------------------------------------------------- Order (PO) PDF
// pages: [{ items: [{ str, x, y }] }]  (pdf.js text items; y grows upwards)
export function parsePO(pages) {
  const all = pages.map(p => p.items.map(i => i.str).join(' ')).join('\n');
  // Estonian and English versions of the order printout
  const orderNo = (all.match(/(?:Ostutellimus|P\.?\s?O\.?\s?-?\s?No\.?|Purchase order|Order number)\s*:?\s+(\d{8,12})/i) || [])[1] || '';
  const date = (all.match(/(?:Kuupäev|Order Date)\s+(\d{2}\.\d{2}\.\d{4})/i) || [])[1] || '';
  let supplier = '';
  const p0 = pages[0]?.items || [];
  const hdr = p0.find(i => /Tellimuse saaja|Order Recipient/i.test(i.str));
  if (hdr) {
    const below = p0.filter(i => Math.abs(i.x - hdr.x) < 5 && i.y < hdr.y && i.str.trim())
      .sort((a, b) => b.y - a.y)[0];
    if (below) supplier = below.str.trim();
  }
  const lines = [];
  for (const page of pages) {
    const items = page.items.filter(i => i.str.trim());
    const anchors = items.filter(i => i.x < 60 && /^\d{5}$/.test(i.str.trim()))
      .sort((a, b) => b.y - a.y);
    if (!anchors.length) continue;
    const rows = anchors.map(a => ({ a, parts: [] }));
    for (const it of items) {
      if (anchors.includes(it)) continue;
      let best = null, bd = 1e9;
      for (const r of rows) { const d = Math.abs(r.a.y - it.y); if (d < bd) { bd = d; best = r; } }
      if (best && bd <= 17) best.parts.push(it);
    }
    for (const r of rows) {
      const ps = r.parts.sort((a, b) => (b.y - a.y) || (a.x - b.x));
      const get = (x0, x1) => ps.filter(p => p.x >= x0 && p.x < x1);
      const qtyTxt = get(60, 135).map(p => p.str).join(' ');
      const qm = qtyTxt.match(/([\d.,]+)\s*([A-ZÕÄÖÜa-z]*)/);
      const code = get(135, 190).map(p => p.str.trim()).join('');
      const eanTxt = get(190, 272).map(p => p.str.trim()).join('');
      const desc = get(272, 590).map(p => p.str.trim());
      const supplierCodes = [];
      const nameParts = [];
      for (const d of desc) {
        const m = d.match(/^\[(.+)\]$/);
        if (m) supplierCodes.push(m[1].trim()); else nameParts.push(d);
      }
      // A description line may itself start with the EAN when it is glued (rare)
      lines.push({
        rea: r.a.str.trim(),
        qty: qm ? parseNum(qm[1]) : NaN,
        unit: qm ? qm[2] : '',
        code: /^\d+$/.test(code) ? code : '',
        ean: /^\d{8,14}$/.test(eanTxt) ? eanTxt : '',
        name: nameParts.join(' ').replace(/\s+/g, ' ').trim(),
        supplierCode: supplierCodes.join(' '),
      });
    }
  }
  return { orderNo, orderNos: [orderNo], date, supplier, lines: lines.map(l => ({ ...l, orderNo })) };
}

// Several order PDFs -> one combined order. Every line keeps its own orderNo.
export function mergePOs(pos) {
  pos = pos.filter(p => p && p.lines.length);
  if (!pos.length) return null;
  if (pos.length === 1) return pos[0];
  const uniq = a => [...new Set(a.filter(Boolean))];
  return {
    orderNo: uniq(pos.map(p => p.orderNo)).join(', '),
    orderNos: uniq(pos.flatMap(p => p.orderNos || [p.orderNo])),
    date: uniq(pos.map(p => p.date)).join(', '),
    supplier: uniq(pos.map(p => p.supplier)).join(', '),
    lines: pos.flatMap(p => p.lines),
  };
}

// Several delivery notes -> one batch. Items keep noteIdx; metas are kept per note.
export function combineNotes(notes) {
  return {
    meta: notes[0]?.meta || { totals: {}, orderNosOnNote: [] },
    notes: notes.map(n => n.meta),
    items: notes.flatMap((n, ni) => n.items.map(it => ({ ...it, noteIdx: ni }))),
  };
}

// The diameter sign Ø is often read as 2, @, £, © or ®: "disc 2 60 x 40 mm", "hole saw @ 35mm".
// Only a lone sign right before a size ("60 x 40", "35mm") is changed; a 2 needs a word or a fraction before it.
export function fixDiameter(name) {
  const size = String.raw`(?=\s?\d{1,3}(?:[.,]\d+)?\s?(?:mm\b|MM\b|[xX×]\s?\d))`;
  return String(name)
    .replace(new RegExp(String.raw`(^|\s)[@£©®§]` + size, 'g'), '$1Ø')
    .replace(new RegExp(String.raw`((?:\p{L}{2,}[.,"”]?|\d\/\d)\s)2(?=\s\d{1,3}(?:[.,]\d+)?\s?(?:mm\b|MM\b|[xX×]\s?\d))`, 'gu'), '$1Ø');
}

// Quick look at a page's text: which delivery note number is printed on it?
export function noteNumberOf(text) {
  const m = text.match(/Saateleh(?:t|e)?\s*(?:nr\.?)?\s*[:.]?\s*([A-Z]?\d{5,12})/i)
    // English / German / Finnish headings: "Delivery : 12345678 / date", "Delivery note no. 123456", "Lieferschein-Nr. 123456", "Lähete 123456"
    || text.match(/\b(?:Delivery(?:\s+note)?|Lieferschein|L[äa]hete|L[äa]hetysluettelo)(?:\s*-?\s*(?:no|nr|number|nummer)\.?)?\s*[:.#]?\s*(\d{6,12})\b/i);
  return m ? m[1] : '';
}

export function parseNum(s) {
  if (s == null) return NaN;
  s = String(s).trim();
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '');
  return parseFloat(s.replace(',', '.'));
}

// ---------------------------------------------------------------- Delivery note (OCR text)
const UNIT_RE = /^(tk\.?|tk|tk,|pc|pcs|pce|kpl|tükk|st|stk|pk|pak|pakk|pkt|kmpl|kompl|set|cll|colli|kolli|karp|kast|box|ctn|ct|crt|rl|rol|roll|rull|paar|kg|m|m2|l)$/i;
// unit families, so "tk" on the note and "PCE" on the order count as the same unit
const UNIT_FAMILY = { tk: 'tk', pc: 'tk', pcs: 'tk', pce: 'tk', kpl: 'tk', tükk: 'tk', st: 'tk', stk: 'tk',
  pk: 'pakk', pak: 'pakk', pakk: 'pakk', pkt: 'pakk', cll: 'colli', colli: 'colli', kolli: 'colli',
  kmpl: 'kmpl', kompl: 'kmpl', set: 'kmpl', karp: 'karp', kast: 'karp', box: 'karp', ctn: 'karp', ct: 'karp', crt: 'karp', rl: 'rull', rol: 'rull', roll: 'rull', rull: 'rull' };
export function unitFamily(u) { const k = String(u || '').toLowerCase().replace(/[.,:;]$/, ''); return k ? (UNIT_FAMILY[k] || k) : ''; }
const cleanUnit = u => String(u || '').replace(/^[\/|(]+/, '').replace(/[.,:;]$/, '');

function buildIndex(po) {
  const byEan = new Map(), byCode = new Map();
  (po?.lines || []).forEach((l, i) => {
    if (l.ean && !byEan.has(l.ean)) byEan.set(l.ean, i);
    if (l.supplierCode) {
      for (const c of l.supplierCode.split(/\s+/)) {
        const k = codeKey(c);
        if (k.length >= 5 && !byCode.has(k)) byCode.set(k, i);
      }
    }
    if (l.code && l.code.length >= 6 && !byCode.has(codeKey(l.code))) byCode.set(codeKey(l.code), i);
  });
  return { byEan, byCode };
}

function hamming(a, b) {
  if (a.length !== b.length) return 99;
  let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
}

// Find EAN-like tokens in a line. Returns [{start,end,raw,digits}]
function findEanTokens(line) {
  const out = [];
  const re = /[0-9OoIl|BS]{3}[0-9OoIl| BS]{8,14}[0-9OoIl|BS]/g;
  let m;
  while ((m = re.exec(line))) {
    // split on double spaces first: don't glue separate columns
    const raw = m[0];
    let off = 0;
    const push = (chunk, at) => {
      const digits = digitFix(chunk.replace(/\s/g, ''));
      if (/^\d{12,14}$/.test(digits) && (chunk.match(/\d/g) || []).length >= 10) {
        out.push({ start: at, end: at + chunk.length, raw: chunk, digits: digits.length === 14 && digits[0] === '0' ? digits.slice(1) : digits });
        return true;
      }
      return false;
    };
    for (const chunk of raw.split(/(\s{2,})/)) {
      const at = m.index + off;
      const glued = digitFix(chunk.replace(/\s/g, ''));
      // "000010 1234567" (position + code) must not be glued into a fake EAN:
      // only glue single-spaced pieces when the result is a valid EAN
      if (/\s/.test(chunk.trim()) && !eanValid(glued)) {
        let o = 0;
        for (const piece of chunk.split(/(\s+)/)) { push(piece, at + o); o += piece.length; }
      } else push(chunk, at);
      off += chunk.length;
    }
  }
  return out;
}

function resolveEan(digits, idx, po) {
  if (idx.byEan.has(digits)) return { ean: digits, poIdx: idx.byEan.get(digits), fixed: false };
  const valid = eanValid(digits);
  // OCR repair: one wrong digit, or 12/14 length slip, against the PO's EANs
  if (po) {
    let cand = [];
    for (const [e, i] of idx.byEan) {
      if (e.length === digits.length && hamming(e, digits) === 1) cand.push([e, i]);
      else if (Math.abs(e.length - digits.length) === 1 && (e.includes(digits) || digits.includes(e))) cand.push([e, i]);
    }
    if (cand.length === 1) return { ean: cand[0][0], poIdx: cand[0][1], fixed: true, from: digits };
  }
  return { ean: digits, poIdx: -1, fixed: false, valid };
}

function isGarbage(seg) {
  const t = seg.trim();
  if (!t) return true;
  const ns = t.replace(/\s/g, '');
  const good = (ns.match(/[0-9A-Za-zÕÄÖÜõäöüŠšŽžØø]/g) || []).length;
  return good / ns.length < 0.6 || /[—_=“”«»$€]{2,}/.test(t) || /—/.test(t);
}

const NOISE_RE = /pieces are packed|mixed carton|^\s*(?:Advice for the delivery|Remarks?\s*:|Bemerkung)|^\s*(?:FSC\b|PEFC\b|TUEV|T[ÜU]V\b|Batch\b|Charge\b|Lot\b|Erä\b|Partii\b)|\bCOC-\d/i;
const HEADER_RE = /(Saateleht|Lehek|Kuupäev|Nimetus|Tellimisnr|EAN kood|Mõõtühik|Kogus|Ribakood|Artikkel|Tootekood|Kirjeldus|Pakkide|kokku|KMKR|Reg\.|Pakendi|Telefon|Pank\b|Bank\s*:|IBAN|Saaja|Saatja|aadress|TELLIMUS|Märkused|Kliendi)/i;

const COMPANY_RE = /\b(OÜ|OU|UÜ|AS|SIA|GmbH|Ltd|Oy|AB)\b/;

export function parseNote(pagesText, po) {
  const idx = buildIndex(po);
  const text = pagesText.join('\n');
  const meta = { noteNo: '', date: '', customerOrderNo: '', supplierOrderNo: '', totals: {} };
  meta.noteNo = noteNumberOf(text);
  const dm = text.match(/(?:Kuup[äa]ev|Date|Datum|P[äa]iv[äa]m[äa]?[äa]?r[äa]?)\W{0,3}\s*(\d{2}[./]\d{2}[./]20\d{2})/i) || text.match(/(\d{2}\.\d{2}\.20\d{2})/) || text.match(/(\d{2}\/\d{2}\/20\d{2})/);
  if (dm) meta.date = dm[1].replace(/\//g, '.');
  const orders = [...text.matchAll(/\b(45\d{8})\b/g)].map(m => m[1]);
  const poNos = po ? (po.orderNos || [po.orderNo]) : [];
  meta.customerOrderNo = orders.find(o => poNos.includes(o)) || orders[0] || '';
  meta.orderNosOnNote = [...new Set(orders)];
  meta.orderCounts = {}; orders.forEach(o => meta.orderCounts[o] = (meta.orderCounts[o] || 0) + 1);
  const sm = text.match(/TELLIMUS\s+NR\.?\s*(\d{6,12})/i);
  if (sm) meta.supplierOrderNo = sm[1];
  const tl = text.match(/Artik\w*\s+kokku\W*\s*([\d][\d\s.,]*)/i);
  const tq = text.match(/Kogus\s+kokku\W*\s*([\d][\d\s.,]*)/i);
  if (tl) meta.totals.lines = parseNum(tl[1].trim().split(/\s+/)[0]);
  if (tq) meta.totals.qty = parseNum(tq[1].trim().split(/\s+/)[0]);

  const items = [];
  let cur = null, pendingLine = null;
  const lines = text.split('\n');
  const pageOfLine = [];
  pagesText.forEach((t, pi) => t.split('\n').forEach(() => pageOfLine.push(pi)));
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li].replace(/\s+$/, '').replace(/(\d{3,}-\d{3,})\s+-(\d{2,})\b/g, '$1-$2').replace(/(\d)['"’”‘“`´]+ ?(?=\d)/g, '$1').replace(/\b(\d)['"’”‘“`´]?\/(\d{11})\b/g, '$17$2');
    if (!line.trim()) { continue; }
    // ---- anchors: EAN tokens and supplier-code tokens
    const anchors = [];
    for (const t of findEanTokens(line)) {
      // a company's own location number (GLN) in the letterhead or footer is not a product
      if (/\bG[LIl1|]N\b|\bILN\b/i.test(line.slice(Math.max(0, t.start - 12), t.start))) continue;
      const r = resolveEan(t.digits, idx, po);
      anchors.push({ ...t, kind: 'ean', ...r });
    }
    const tokRe = /[0-9A-Za-z][0-9A-Za-z\-\/.]{3,}/g; let tm;
    while ((tm = tokRe.exec(line))) {
      const k = codeKey(tm[0].replace(/\/$/, ''));
      if (k.length >= 5 && idx.byCode.has(k) && !anchors.some(a => tm.index < a.end && tm.index + tm[0].length > a.start)) {
        anchors.push({ start: tm.index, end: tm.index + tm[0].length, raw: tm[0], kind: 'code', code: k, poIdx: idx.byCode.get(k) });
      }
    }
    if (!anchors.length) {
      // packing notes under an item ("6 pieces are packed in a mixed carton", certificates, batch numbers): not an item, not a name
      if (NOISE_RE.test(line)) continue;
      // a "pos  code  name  qty unit" line whose EAN is on the next line (no PO to recognise the code)
      // or "CODE  name  weight  qty UNIT ..." with the EAN (and maybe an order number) on the lines below
      const pm = line.match(/^\s*(\d{2,6})\s+(\S+)\s+(.*)$/);
      const q0 = extractQty(line);
      const letters = (line.match(/[A-Za-zÕÄÖÜõäöü]/g) || []).length;
      // a code split by OCR ("AB123 4567") counts as one token
      const tt = line.trim().split(/\s+/);
      const t0 = /^[A-Z]{1,3}\d{2,}$/.test(tt[0] || '') && /^\d{2,5}$/.test(tt[1] || '') && (tt[0] + tt[1]).length >= 8 && (tt[0] + tt[1]).length <= 10
        ? tt[0] + tt[1] : (tt[0] || '');
      const codeFirst = t0.length >= 6 && (t0.match(/\d/g) || []).length >= 3 && /^[A-Z0-9][A-Z0-9\-\/.]+$/.test(t0) && !/^\d+x\d+/i.test(t0);
      if (!isNaN(q0.qty) && ((pm && q0.cut > line.search(/\S/)) || (codeFirst && q0.unit && letters >= 4 && !HEADER_RE.test(line)))) {
        pendingLine = { li, line, q: q0, pos: !!pm, orderHint: orderHintOf(line) };
        if (cur) cur.closed = true; continue;
      }
      if (pendingLine && li - pendingLine.li <= 3) {
        const oh = orderHintOf(line);
        if (oh && !pendingLine.orderHint) pendingLine.orderHint = oh;
      }
      // continuation of the previous item's name?
      if (cur && !cur.closed) {
        const seg = line.trim().split(/\s{3,}/)[0].replace(/\s+(?:Length\/m|Width\/mm|L[äa]nge\/m|Breite\/mm)\b.*$/i, '');
        if (!isGarbage(seg) && !HEADER_RE.test(seg) && !COMPANY_RE.test(seg) && seg.length < 60 && !/^\d+$/.test(seg)) {
          cur.nameExtra.push(seg); cur.closed = cur.nameExtra.length >= 2; continue;
        }
      }
      if (cur) cur.closed = true;
      continue;
    }
    anchors.sort((a, b) => a.start - b.start);
    const poIdx = anchors.map(a => a.poIdx).find(i => i >= 0) ?? -1;
    const eanA = anchors.find(a => a.kind === 'ean');
    const codeA = anchors.find(a => a.kind === 'code');
    // quantity: look in the text after the last anchor
    const lastEnd = Math.max(...anchors.map(a => a.end));
    const firstStart = Math.min(...anchors.map(a => a.start));
    const after = line.slice(lastEnd);
    const q = extractQty(after);
    // name: text around anchors minus qty/unit/leading position number
    let nameTxt = (line.slice(0, firstStart) + ' ' + after.slice(0, q.cut >= 0 ? q.cut : after.length))
      .replace(/^\s*\d{1,6}[°.]?\s+/, '').replace(/^[\s=—\-_~|‘'“"©>*.,:;]+/, '').replace(/\s{2,}/g, '  ').trim();
    // (a "7 PCE" column, e.g. the ordered quantity next to the delivered one, is not part of the name)
    const qtyUnitSeg = x => { const mm = x.trim().match(/^\d+(?:[.,]\d+)?\s+(\S+)$/); return !!mm && UNIT_RE.test(mm[1]); };
    nameTxt = nameTxt.split(/\s{2,}/).filter(s => !isGarbage(s) && !UNIT_RE.test(s.trim()) && !qtyUnitSeg(s)).join(' ').replace(/\s+/g, ' ').trim();
    if (/^\d{5,10}$/.test(nameTxt)) nameTxt = '';   // a lone article number is not a name

    // same PO line as the current open item (e.g. a code line followed by an EAN line) -> merge
    // (an "EAN: …" line without a quantity can come after a long description, even on the next page)
    if (cur && poIdx >= 0 && cur.poIdx === poIdx && (isNaN(q.qty) || li - cur.lineNo <= 2)) {
      if (eanA && !cur.ean) Object.assign(cur, { ean: eanA.ean, eanFixedFrom: eanA.fixed ? eanA.from : '' });
      if (eanA && cur.ean && eanA.ean !== cur.ean && eanA.poIdx === poIdx && !eanA.fixed) cur.ean = eanA.ean;
      if (isNaN(cur.qty) && !isNaN(q.qty)) Object.assign(cur, { qty: q.qty, qtyRaw: q.raw, unit: cleanUnit(q.unit) });
      const oh = orderHintOf(line);
      if (oh && !cur.orderHint) cur.orderHint = oh;
      cur.lineNo = li;
      continue;
    }
    if (isNaN(q.qty) && pendingLine && li - pendingLine.li <= 3 && (poIdx >= 0 || (eanA && eanValid(eanA.ean))) && !HEADER_RE.test(line)
        && !(cur && poIdx >= 0 && cur.poIdx === poIdx && cur.lineNo > pendingLine.li)) {
      // code/EAN line under an item line that has the name and quantity: they are one item
      const P = pendingLine, pl = P.line, pq = P.q; pendingLine = null;
      const lead = P.pos ? /^\s*\d{2,6}\s+(\S+)\s+/ : /^\s*([A-Z]{1,3}\d{2,}\s\d{2,5}(?=\s)|[A-Z0-9][A-Z0-9\-\/.]{3,})\s+/;
      const cm = pl.match(lead);
      const code = cm && /\d/.test(cm[1]) ? cm[1].replace(/\s/g, '') : '';
      const nm = pl.slice(0, pq.cut >= 0 ? pq.cut : pl.length).replace(cm ? cm[0] : '', '')
        .replace(/\s+\d+(?:[.,]\d+)?\s*kg\b.*$/i, '')
        .split(/\s{2,}/).filter(x => !isGarbage(x)).join(' ').replace(/^[—\-–\s]+/, '').replace(/\s+/g, ' ').trim();
      const orderHint = P.orderHint || orderHintOf(line);
      cur = { lineNo: li, raw: pl.trim() + ' / ' + line.trim(), name: nm, nameExtra: [],
        ean: eanA ? eanA.ean : '', eanFixedFrom: eanA && eanA.fixed ? eanA.from : '', eanValid: eanA ? eanValid(eanA.ean) : null,
        supplierCode: code, qty: pq.qty, qtyRaw: pq.raw, unit: cleanUnit(pq.unit), colliFix: pq.colliFix, orderHint,
        poIdx, matchBy: poIdx < 0 ? '' : (eanA && eanA.poIdx >= 0 ? 'EAN' : 'kood'), closed: true };
      cur.page = pageOfLine[P.li];
      items.push(cur);
      continue;
    }
    pendingLine = null;
    if (isNaN(q.qty) && poIdx < 0) {
      // an EAN-looking number with no quantity and no PO match: not an item line (e.g. "Pakkide nr")
      if (cur) cur.closed = true;
      continue;
    }
    cur = {
      lineNo: li, raw: line.trim(),
      name: nameTxt, nameExtra: [],
      ean: eanA ? eanA.ean : '', eanFixedFrom: eanA && eanA.fixed ? eanA.from : '',
      eanValid: eanA ? eanValid(eanA.ean) : null,
      supplierCode: codeA ? codeA.raw.replace(/\/$/, '') : '',
      qty: q.qty, qtyRaw: q.raw, unit: cleanUnit(q.unit), colliFix: q.colliFix,
      poIdx, matchBy: poIdx < 0 ? '' : (eanA && eanA.poIdx >= 0 ? 'EAN' : 'tarnija kood'),
      closed: false,
    };
    cur.page = pageOfLine[li];
    items.push(cur);
  }
  // Note lines without codes: try to place lines that look like "name ... unit qty"
  for (const it of items) {
    it.name = [it.name, ...it.nameExtra].filter(Boolean).join(' ').replace(/×/g, 'x').replace(/\s+/g, ' ').trim();
    it.name = fixDiameter(it.name).replace(/^[\]\[|{}]+\s*/, '');
    if (it.ean) it.eanValid = eanValid(it.ean);
    if (!it.supplierCode && it.poIdx >= 0) {
      // pick a supplier-code-like token from the raw line
      const m = it.raw.match(/\b(\d{3,}[A-Z]?\d{2,})\b/);
      if (m && m[1] !== it.ean && idx.byCode.get(codeKey(m[1])) === it.poIdx) it.supplierCode = m[1];
    }
    delete it.nameExtra; delete it.closed;
  }
  // Handwritten ticks after quantities ("1 +", "2 4") make OCR read "14", "27"...
  // If many lines show marks after the number, treat the note as ticked.
  const afterNum = it => (it.qtyRaw || '').trim().split(/\s+/).filter(t => !UNIT_RE.test(t.replace(/[,:;.]$/, ''))).join(' ');
  const marked = items.filter(it => /^\d+(?:[.,]\d+)?(?!\d)\s*\S/.test(afterNum(it))).length;
  const tickMode = items.length >= 3 && marked / items.length >= 0.3;
  meta.handTicks = tickMode;
  if (tickMode) for (const it of items) {
    const tok = (it.qtyRaw || '').trim().split(/\s+/)[0];
    const m = tok.match(/^(\d)([47+fF]\S*)$/);
    // "144 PCS ... 2 X 72": the package count confirms the quantity, so it is not a tick mark
    const cx = (it.qtyRaw || '').match(/(\d{1,3})\s*[xX×]\s*(\d{1,4})\s*$/);
    if (m && !(cx && +cx[1] * +cx[2] === it.qty)) it.tickGuess = +m[1];
  }
  // Scanned bundles often hold more than the delivery note: invoice pages and second copies.
  // 1) if the bundle has delivery/packing pages, lines found on invoice-only pages are left out;
  // 2) a page whose lines are exactly the same as an earlier page's is a copy and is left out.
  const INVOICE_RE = /\b(INVOICE|FACTUUR|RECHNUNG|FACTURE|LASKU|FAKTURA|ARVE NR|Arve:)\b/i;
  const DELIVERY_RE = /(PAKBON|PACKING\s?LIST|PACKINGLIST|LIEFERSCHEIN|SAATELEH|DELIVERY\s?NOTE|L[ÄA]HETE|COLLISAGE|SAATEKIRI|F[ÖO]LJESEDEL)/i;
  // a page with neither word is a continuation of the page before it
  const pageType = [];
  pagesText.forEach((t, i) => pageType.push(DELIVERY_RE.test(t) ? 'delivery' : INVOICE_RE.test(t) ? 'invoice' : (pageType[i - 1] || 'other')));
  meta.skipped = [];
  let kept = items;
  if (pageType.includes('delivery') && pageType.includes('invoice')) {
    const inv = new Set(pageType.map((t, i) => t === 'invoice' ? i : -1).filter(i => i >= 0));
    const n = kept.filter(it => inv.has(it.page)).length;
    if (n) meta.skipped.push({ reason: 'invoice', pages: [...inv].map(i => i + 1), lines: n });
    kept = kept.filter(it => !inv.has(it.page));
  }
  const sig = new Map();
  const copies = [];
  for (let pi = 0; pi < pagesText.length; pi++) {
    const its = kept.filter(it => it.page === pi);
    if (!its.length) continue;
    const key = its.map(it => `${it.ean || it.supplierCode}:${it.qty}`).join('|');
    if (sig.has(key)) copies.push({ page: pi + 1, of: sig.get(key) + 1, lines: its.length });
    else sig.set(key, pi);
  }
  if (copies.length) {
    const drop = new Set(copies.map(c => c.page - 1));
    meta.skipped.push({ reason: 'copy', pages: copies.map(c => c.page), of: copies.map(c => c.of), lines: kept.filter(it => drop.has(it.page)).length });
    kept = kept.filter(it => !drop.has(it.page));
  }
  // snap OCR-damaged order numbers on lines to a known order that differs by one digit
  const known = po?.orderNos?.length ? po.orderNos : (meta.orderNosOnNote || []);
  for (const it of kept) {
    if (!it.orderHint || known.includes(it.orderHint)) continue;
    const diff = o => o.length === it.orderHint.length ? [...o].filter((ch, i) => ch !== it.orderHint[i]).length : 99;
    let near = known.filter(o => diff(o) === 1);
    // ambiguous or too damaged: prefer the orders that actually list this article
    const own = po ? known.filter(o => po.lines.some(l => l.orderNo === o && ((it.ean && l.ean === it.ean) || (it.poIdx >= 0 && po.lines[it.poIdx] === l)))) : [];
    if (near.length !== 1) near = (near.length ? near : known.filter(o => diff(o) <= 2)).filter(o => own.includes(o));
    if (near.length === 1) it.orderHint = near[0];
  }
  return { meta, items: kept };
}

// order number printed on an item's line ("1234567 45xxxxxxxx"); OCR sometimes misreads the leading 4
function orderHintOf(line) {
  const m = line.match(/(?<![\d])[0-9]5\d{8}(?!\d)/) || line.replace(/(\d) (?=\d)/g, '$1').match(/(?<![\d])45\d{8}(?!\d)/);
  return m ? '4' + m[0].slice(1) : '';
}

export function extractQty(after) {
  // tokens with positions
  const toks = []; const re = /\S+/g; let m;
  while ((m = re.exec(after))) toks.push({ s: m[0], i: m.index });
  let ui = -1;
  for (let k = toks.length - 1; k >= 0; k--) if (UNIT_RE.test(toks[k].s.replace(/^[\/|(]+/, '').replace(/[,:;]$/, ''))) { ui = k; break; }
  toks.forEach(t => { const c = t.s.replace(/^[«»"'‘’“”*.:;,|]+/, ''); t.i += t.s.length - c.length; t.s = c.replace(/(\d)[°º'’"”*:;,|»«]+$/, '$1'); });
  const lead = s => { const mm = s.match(/^(\d{1,5}(?:[.,]\d+)?)(?!\d)/); return mm ? mm[1] : null; };
  if (ui >= 0) {
    // "96 PCS 0,65" / "2 PC": a whole number right before the unit wins (skip stray punctuation)
    // ...but only when the unit is not simply followed by the quantity ("tk. 2", "tk 1 +")
    let b = ui - 1; while (b >= 0 && /^[^0-9A-Za-z]+$/.test(toks[b].s)) b--;
    const nAfter = toks.slice(ui + 1).filter(t => /^\d+(?:[.,]\d+)?$/.test(t.s)).length;
    // a price ("2,50") or a weight in kg ("0.800") after the unit is not the quantity
    const afterIsPrice = toks[ui + 1] && (/^\d+[.,]\d{2}$/.test(toks[ui + 1].s) || (/^\d+[.,]\d{3}$/.test(toks[ui + 1].s) && nAfter === 1 && !toks[ui + 2]));
    const bm = b >= 0 ? toks[b].s.match(/^[()\[{“"]*(\d{1,3}[.,]\d{3}|\d{1,5})[)\]}!,.?'"”’]{0,2}$/) : null;
    if (bm) bm[1] = bm[1].replace(/[.,](?=\d{3}$)/, '');
    if (bm && (nAfter >= 2 || afterIsPrice || !toks[ui + 1])) {
      // packing lists print "colli x content" after the quantity: use it to catch misread quantities
      const after = toks.slice(ui + 1).map(t => t.s).join(' ');
      const cx = after.match(/(\d{1,3})\s*[xX×]\s*(\d{1,4})\s*$/);
      if (cx && +cx[1] * +cx[2] !== +bm[1]) {
        const prod = +cx[1] * +cx[2], rd = String(+bm[1]), ps = String(prod);
        // only trust the package count when it differs from the read quantity by one digit
        const oneDigit = rd.length === ps.length && [...rd].filter((ch, i) => ch !== ps[i]).length === 1;
        return { qty: oneDigit ? prod : +bm[1], raw: toks.slice(b, ui + 1).map(t => t.s).join(' ') + ' ' + after, cut: toks[b].i, unit: toks[ui].s, colliFix: { read: +bm[1], colli: +cx[1], per: +cx[2], applied: oneDigit } };
      }
      return { qty: parseNum(bm[1]), raw: toks.slice(b, ui + 1).map(t => t.s).join(' ') + ' ' + toks.slice(ui + 1).map(t => t.s).join(' '), cut: toks[b].i, unit: toks[ui].s };
    }
    const nx = toks[ui + 1];
    if (nx && lead(nx.s)) {
      const rest = toks.slice(ui + 1).map(t => t.s).join(' ');
      return { qty: parseNum(lead(nx.s)), raw: rest, cut: toks[ui].i, unit: toks[ui].s };
    }
    const pv = toks[ui - 1];
    if (pv && /^\d{1,5}(?:[.,]\d+)?$/.test(pv.s)) return { qty: parseNum(pv.s), raw: pv.s + ' ' + toks[ui].s, cut: pv.i, unit: toks[ui].s };
  }
  // unit unreadable, but "qty ... colli x content" still adds up (packing lists)
  const nums = toks.map((t, k) => ({ k, n: /^\d{1,5}$/.test(t.s) ? +t.s : NaN })).filter(x => !isNaN(x.n)).slice(-3);
  // ("qty  packages  per package": a mixed carton can hold the rest, so the quantity may exceed packages × content)
  if (nums.length === 3 && nums[0].n >= nums[1].n * nums[2].n && nums[1].n * nums[2].n > 0 && nums[0].n > 1) {
    const k = nums[0].k;
    return { qty: nums[0].n, raw: toks.slice(k).map(t => t.s).join(' '), cut: toks[k].i, unit: '' };
  }
  for (let k = toks.length - 1; k >= 0; k--) {
    const s = toks[k].s;
    if (/^\d{1,4}(?:[.,]0+)?(?:-?[A-Za-z]{1,4}\d?[A-Za-z]?)?$/.test(s) && !/^\d+(ml|l|kg|mm|cm|g|m)$/i.test(s)) {
      const gl = (s.match(/^\d+(?:[.,]\d+)?-?([A-Za-z]{1,5})$/) || [])[1];
      const nx = toks[k + 1] && UNIT_RE.test(toks[k + 1].s.replace(/[,:;.]$/, '')) ? toks[k + 1].s : '';
      return { qty: parseNum(lead(s)), raw: toks.slice(k).map(t => t.s).join(' '), cut: toks[k].i, unit: (gl && UNIT_RE.test(gl)) ? gl : nx };
    }
  }
  return { qty: NaN, raw: '', cut: -1 };
}

// ---------------------------------------------------------------- Name similarity
const nameKey = s => norm(s || '').replace(/(\d),(\d)/g, '$1.$2').replace(/[^0-9A-Z.]+/g, ' ').trim();
function trigrams(s) {
  const t = new Map(); const x = '  ' + s + ' ';
  for (let i = 0; i < x.length - 2; i++) { const g = x.slice(i, i + 3); t.set(g, (t.get(g) || 0) + 1); }
  return t;
}
export function nameSimilarity(a, b) {
  const A = trigrams(nameKey(a)), B = trigrams(nameKey(b));
  let inter = 0, na = 0, nb = 0;
  for (const [g, c] of A) { na += c; if (B.has(g)) inter += Math.min(c, B.get(g)); }
  for (const c of B.values()) nb += c;
  return na + nb ? (2 * inter) / (na + nb) : 0;
}
const CONFUSABLE = [['3', '8'], ['1', '7'], ['5', '6'], ['0', '8'], ['6', '8'], ['1', '4']];
function digitConfusion(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0, ok = true;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) {
    diff++; ok = ok && CONFUSABLE.some(([x, y]) => (a[i] === x && b[i] === y) || (a[i] === y && b[i] === x));
  }
  return diff === 1 && ok;
}

// ---------------------------------------------------------------- Reconciliation
// links: optional { [itemIndex]: poIdx | -1 } manual overrides from the review screen
export function reconcile(note, po, links = {}) {
  const metas = note.notes || [note.meta];
  const items = note.items.map((it, i) => ({ ...it, noteIdx: it.noteIdx || 0, notes: [] }));
  const posCount = {};
  for (const it of items) it.pos = posCount[it.noteIdx] = (posCount[it.noteIdx] || 0) + 1;
  // manual links first
  for (const [k, v] of Object.entries(links)) if (items[k]) { items[k].poIdx = v; items[k].matchBy = v >= 0 ? 'käsitsi' : ''; items[k].manual = true; }
  // The same article can be on several orders: share the delivered quantity out,
  // preferring orders printed on that delivery note, then orders with quantity still open.
  if (po && (po.orderNos || []).length > 1) {
    const open = po.lines.map(l => l.qty || 0);
    const same = (a, b) => (a.ean && a.ean === b.ean) || (!a.ean && a.supplierCode && a.supplierCode === b.supplierCode);
    for (const it of items) {
      if (it.poIdx < 0 || it.manual) continue;
      const base = po.lines[it.poIdx];
      const cands = po.lines.map((l, i) => i).filter(i => same(po.lines[i], base));
      if (cands.length > 1) {
        const onNote = it.orderHint ? [it.orderHint] : (metas[it.noteIdx]?.orderNosOnNote || []);
        cands.sort((a, b) => (onNote.includes(po.lines[b].orderNo) - onNote.includes(po.lines[a].orderNo)) || ((open[b] > 0) - (open[a] > 0)));
        it.poIdx = cands[0];
      }
      open[it.poIdx] -= isNaN(it.qty) ? 0 : it.qty;
    }
  }
  // name-based suggestions for unmatched items against PO lines nobody claimed
  if (po) {
    const claimed = new Set(items.map(i => i.poIdx).filter(i => i >= 0));
    items.forEach((it, k) => {
      if (it.poIdx >= 0 || k in links) return;
      let best = -1, bs = 0;
      po.lines.forEach((l, i) => { if (!claimed.has(i)) { const sc = nameSimilarity(it.name, l.name); if (sc > bs) { bs = sc; best = i; } } });
      if (best >= 0 && bs >= 0.45) {
        it.suggestIdx = best; it.suggestScore = bs;
        const l = po.lines[best];
        // a valid EAN of its own that differs from the order line: only link on a strong name match or equal quantity
        const eanClash = it.ean && eanValid(it.ean) && l.ean && l.ean !== it.ean;
        const need = eanClash && it.qty !== l.qty ? 0.75 : 0.5;
        if (bs >= need) {
          it.poIdx = best; it.matchBy = 'nimi'; claimed.add(best); it.check = true;
          it.notes.push(`Seotud nime järgi tellimuse reaga ${l.rea} (${Math.round(bs * 100)}%)` + (l.ean && it.ean && l.ean !== it.ean ? `, tellimuse EAN ${l.ean} on erinev` : '') + ' – KONTROLLI');
        } else {
          it.notes.push(`Võimalik vaste: rida ${l.rea} ${l.name} (${Math.round(bs * 100)}%)`);
        }
      }
    });
  }
  for (const it of items) {
    const pl = it.poIdx >= 0 ? po.lines[it.poIdx] : null;
    it.po = pl;
    if (it.colliFix && !it.qtyManual) {
      const f = it.colliFix;
      it.notes.push(f.applied ? `Kogus loetud kui ${f.read}, pakkide järgi ${f.colli} × ${f.per} = ${it.qty} – KONTROLLI`
        : `Pakkide järgi ${f.colli} × ${f.per} = ${f.colli * f.per}, kogus ${it.qty} – KONTROLLI`);
      it.check = true;
    }
    if (pl) {
      if (it.matchBy !== 'nimi' && !it.ean && pl.ean) { it.ean = pl.ean; it.eanValid = eanValid(pl.ean); it.notes.push('EAN tellimuselt'); }
      if (!it.supplierCode && pl.supplierCode) it.supplierCode = pl.supplierCode;
      // handwritten tick marks next to quantity ("1 +" read as "14")
      if (!it.qtyManual && !isNaN(it.qty) && it.qty !== pl.qty) {
        const s = String(it.qty), p = String(pl.qty);
        if (s.length > p.length && s.startsWith(p)) {
          it.notes.push(`OCR luges kogust "${it.qtyRaw}", eeldatud ${pl.qty} – KONTROLLI`);
          it.qtyOcr = it.qty; it.qty = pl.qty; it.check = true;
        }
      }
    }
    if (!pl && !it.qtyManual && it.tickGuess != null && it.tickGuess !== it.qty) {
      it.notes.push(`OCR luges kogust "${it.qtyRaw}" (käsitsi linnuke?), eeldatud ${it.tickGuess} – KONTROLLI`);
      it.qtyOcr = it.qty; it.qty = it.tickGuess; it.check = true;
    }
    if (isNaN(it.qty)) { it.notes.push('Kogus loetamatu – KONTROLLI'); it.check = true; }
    if (pl && it.unit && pl.unit && unitFamily(it.unit) !== unitFamily(pl.unit)) {
      it.notes.push(`Ühik erineb: saatelehel ${it.unit}, tellimusel ${pl.unit}`); it.unitDiff = true;
    }
    if (it.eanFixedFrom) it.notes.push(`EAN parandatud (OCR: ${it.eanFixedFrom})`);
    if (it.ean && !eanValid(it.ean)) { it.notes.push('EAN kontrollnumber vale – KONTROLLI'); it.check = true; }
    if (!pl && po) { it.notes.unshift('Ei ole tellimusel'); it.check = true; }
    if (pl && !it.qtyManual && !isNaN(it.qty) && it.qty !== pl.qty && digitConfusion(it.qty, pl.qty)) {
      it.confOnly = !it.check;
      it.notes.push(`Kogus ${it.qty} vs tellitud ${pl.qty}: võib olla OCR viga – KONTROLLI`); it.check = true;
    }
  }
  // duplicates (same PO line twice on the note)
  const perPo = new Map();
  for (const it of items) if (it.poIdx >= 0) perPo.set(it.poIdx, (perPo.get(it.poIdx) || 0) + (isNaN(it.qty) ? 0 : it.qty));
  const missing = [], short = [], over = [];
  if (po) {
    po.lines.forEach((l, i) => {
      const got = perPo.get(i);
      if (got == null) missing.push(l);
      else if (got < l.qty) short.push({ ...l, delivered: got });
      else if (got > l.qty) over.push({ ...l, delivered: got });
    });
    for (const it of items) if (it.po) {
      const got = perPo.get(it.poIdx);
      if (got < it.po.qty) it.notes.push(`Tellitud ${it.po.qty}, tarnitud ${got}`);
      if (got > it.po.qty) { it.notes.push(`Ületarne: tellitud ${it.po.qty}`); it.check = true; it.confOnly = false; }
    }
  }
  const qsum = arr => arr.reduce((s, it) => s + (isNaN(it.qty) ? 0 : it.qty), 0);
  const noteTotals = metas.map((m, ni) => {
    const its = items.filter(i => i.noteIdx === ni); const t = m.totals || {};
    const q = qsum(its);
    return {
      noteNo: m.noteNo, date: m.date, lines: its.length, qty: q, noteLines: t.lines, noteQty: t.qty,
      linesOk: t.lines == null ? null : t.lines === its.length,
      qtyOk: t.qty == null ? null : Math.abs(t.qty - q) < 1e-6,
      orderNos: m.orderNosOnNote || [],
    };
  });
  // a quantity that only looked like a misread digit (5 vs 6) is fine when the note's printed total agrees
  for (const it of items) if (it.confOnly && noteTotals[it.noteIdx || 0]?.qtyOk === true) {
    it.check = false;
    it.notes = it.notes.filter(n => !/võib olla OCR viga/.test(n));
  }
  const sumQty = qsum(items);
  const anyT = noteTotals.filter(t => t.noteLines != null || t.noteQty != null);
  const totals = {
    lines: items.length, qty: sumQty,
    noteLines: anyT.length === noteTotals.length ? noteTotals.reduce((s, t) => s + (t.noteLines ?? 0), 0) : (noteTotals.length === 1 ? noteTotals[0].noteLines : undefined),
    noteQty: anyT.length === noteTotals.length ? noteTotals.reduce((s, t) => s + (t.noteQty ?? 0), 0) : (noteTotals.length === 1 ? noteTotals[0].noteQty : undefined),
    linesOk: anyT.length ? anyT.every(t => t.linesOk !== false) : null,
    qtyOk: anyT.length ? anyT.every(t => t.qtyOk !== false) : null,
  };
  const poQty = po ? po.lines.reduce((s, l) => s + (l.qty || 0), 0) : 0;
  const poNos = po ? (po.orderNos || [po.orderNo]) : [];
  const ordersOnNotes = [...new Set(metas.flatMap(m => m.orderNosOnNote || []))];
  // an order number seen rarely (vs. a much more frequent uploaded order 1–2 digits away) from an uploaded order is most likely an OCR misread
  const cnt = o => metas.reduce((a, m) => a + ((m.orderCounts || {})[o] || 0), 0);
  const digitsOff = (a, b) => a.length === b.length ? [...a].filter((ch, i) => ch !== b[i]).length : 99;
  const misread = o => po && poNos.some(p => digitsOff(o, p) <= 2 && cnt(o) <= Math.max(2, 0.2 * cnt(p)));
  const unknownOrders = po ? ordersOnNotes.filter(o => !poNos.includes(o) && !misread(o)) : [];
  const misreadOrders = po ? ordersOnNotes.filter(o => !poNos.includes(o) && misread(o)) : [];
  const orderOk = unknownOrders.length === 0;
  // per order summary
  const perOrder = poNos.map(o => {
    const ls = po.lines.filter(l => l.orderNo === o);
    const mi = missing.filter(l => l.orderNo === o), sh = short.filter(l => l.orderNo === o), ov = over.filter(l => l.orderNo === o);
    const delivered = items.filter(i => i.po && i.po.orderNo === o);
    return { orderNo: o, lines: ls.length, qty: ls.reduce((s, l) => s + (l.qty || 0), 0),
      deliveredLines: delivered.length, deliveredQty: qsum(delivered),
      missing: mi.length, missingQty: mi.reduce((s, l) => s + l.qty, 0),
      short: sh.length, shortQty: sh.reduce((s, l) => s + (l.qty - l.delivered), 0), over: ov.length,
      matches: mi.length === 0 && sh.length === 0 && ov.length === 0 };
  });
  return {
    unitDiff: items.filter(i => i.unitDiff).length,
    items, missing, short, over, totals, noteTotals, perOrder, unknownOrders, misreadOrders, ordersOnNotes,
    poTotals: po ? { lines: po.lines.length, qty: poQty } : null,
    matches: po ? (missing.length === 0 && short.length === 0 && over.length === 0 && items.every(i => i.po)) : null,
    orderOk,
    missingQty: missing.reduce((s, l) => s + l.qty, 0),
    shortQty: short.reduce((s, l) => s + (l.qty - l.delivered), 0),
  };
}

// Look up a PO line by EAN (used when the user corrects an EAN on the review screen)
export function poIndexForEan(ean, po, preferOrders = []) {
  if (!po || !ean) return -1;
  const c = po.lines.map((l, i) => i).filter(i => po.lines[i].ean === ean);
  return c.find(i => preferOrders.includes(po.lines[i].orderNo)) ?? (c.length ? c[0] : -1);
}

// Rebuild text lines from pdf.js text items (for delivery notes that are digital PDFs)
export function itemsToText(items) {
  const rows = [];
  for (const it of items.filter(i => i.str.trim()).sort((a, b) => (b.y - a.y) || (a.x - b.x))) {
    let row = rows.find(r => Math.abs(r.y - it.y) < 3);
    if (!row) { row = { y: it.y, parts: [] }; rows.push(row); }
    row.parts.push(it);
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map(r => r.parts.sort((a, b) => a.x - b.x).map(p => p.str.trim()).join('    ')).join('\n');
}

// ---------------------------------------------------------------- Invoices, complaints, damage reports
// A document is read into lines of { ean, supplierCode, ourCode, poItem, rea, name, unit, and the quantities it states:
// qtyInvoiced / qtyDelivered (invoice), qtyOver / qtyUnder (missing/extra goods complaint), qtyDamaged (damage report) }.
// Layouts handled: a block per item ("Item: 000007  EAN: …  Your number: …" / "code , name" / "4  8  PC  price …"),
// a complaint table ("000001  1234567  AB1234567  192 PC  0" / "name  EAN"), and anything else, which is
// read like a delivery note (EAN or code + quantity next to the unit) and counted as invoiced.
const QTY = String.raw`(\d+(?:[.,]\d+)?)(?:\s+([A-Za-z]{1,4}))?`;
export function parseDocument(pagesText, po) {
  const text = pagesText.join('\n');
  const meta = { docNo: '', date: '', orderNos: [], title: '', kind: 'invoice' };
  const dn = text.match(/(?:Complaint Number|Document Number|Invoice (?:No\.?|Number)|Arve (?:nr\.?|number)|Pretensiooni nr\.?|Factuurnummer|Rechnungsnummer|Laskun numero)\s*:?\s+([A-Z0-9][A-Z0-9\-\/]{3,})/i);
  if (dn) meta.docNo = dn[1];
  const dd = text.match(/(?:Document Date|Invoice Date|Arve kuupäev|Kuupäev|Factuurdatum|Order Date|Datum|Date)\s*:?\s+(\d{1,2}[.\-\/]\d{1,2}[.\-\/]\d{2,4})/i);
  if (dd) meta.date = dd[1];
  meta.orderNos = [...new Set([...text.matchAll(/\b(45\d{8})\b/g)].map(m => m[1]))];
  if (/Damaged|Kahjustat|Beschädig|Vaurioitu/i.test(text)) meta.kind = 'damaged';
  else if (/Letter of Complaint|Missing Goods|Pretensioon|Reklamation|Reklamaatio|Over\s+Under/i.test(text)) meta.kind = 'complaint';
  const tl = text.match(/(Letter of Complaint(?:\s+Damaged Goods)?|Missing Goods|Invoice Reduction|Credit Note|Debit Note|Kreeditarve|Invoice|Arve|Factuur|Rechnung|Lasku)/i);
  meta.title = tl ? tl[1] : '';
  const twoQty = /Qty\s+Qty/i.test(text) || (/Delivered/i.test(text) && /Invoiced/i.test(text));

  const lines = [];
  const L = text.split('\n');
  for (let i = 0; i < L.length; i++) {
    // invoice block
    let m = L[i].match(/Item:?\s+(\d{3,6})\s+EAN:?\s+(\d{8,14})(?:\s+Your number:?\s+(\S+))?/i);
    if (m) {
      const ln = { poItem: m[1], ean: m[2], supplierCode: m[3] || '', ourCode: '', name: '', qtyInvoiced: NaN, qtyDelivered: NaN, unit: '' };
      for (let j = i + 1; j < Math.min(L.length, i + 4); j++) {
        if (/Item:?\s+\d{3,6}\s+EAN/i.test(L[j])) break;
        const q = L[j].trim().match(/^(\d+(?:[.,]\d+)?)\s+(?:(\d+(?:[.,]\d+)?)\s+)?([A-Za-z]{1,5})\s+([\d.,]+)(?:\s+([\d.,]+))?.*?\s([\d.,]+)$/);
        if (q && (UNIT_RE.test(q[3]) || /^[A-Z]{2,3}$/.test(q[3]))) {
          if (q[2] != null && twoQty) { ln.qtyDelivered = parseNum(q[1]); ln.qtyInvoiced = parseNum(q[2]); }
          else ln.qtyInvoiced = parseNum(q[1]);
          ln.unit = q[3]; ln.price = parseNum(q[4]); ln.net = parseNum(q[6]);
          break;
        }
        const c = L[j].match(/^\s*(\d{5,8})\b[\s,]*(.*)$/);
        if (c && !ln.ourCode) { ln.ourCode = c[1]; ln.name = c[2].replace(/^[\s,]+/, '').trim(); continue; }
        if (!ln.name) ln.name = L[j].trim();
      }
      lines.push(ln);
      continue;
    }
    // complaint / damage table row: item, our code, supplier code, then one or two quantities
    m = L[i].trim().match(new RegExp(String.raw`^(\d{5,6})\s+(\d{5,8})\s+(\S+)\s+` + QTY + String.raw`(?:\s+` + QTY + String.raw`)?$`));
    if (m && meta.kind !== 'invoice') {
      const ln = { poItem: '', rea: m[1].length === 5 ? m[1] : '', ourCode: m[2], supplierCode: m[3], ean: '', name: '', unit: m[5] || m[7] || '' };
      if (m[6] != null) { ln.qtyOver = parseNum(m[4]); ln.qtyUnder = parseNum(m[6]); }
      else if (meta.kind === 'damaged') ln.qtyDamaged = parseNum(m[4]);
      else ln.qtyUnder = parseNum(m[4]);
      const nm = [];
      for (let j = i + 1; j < Math.min(L.length, i + 3); j++) {
        if (/^\s*\d{5,6}\s+\d{5,8}\s/.test(L[j]) || /^(Bank|IBAN|Page)\b/i.test(L[j].trim())) break;
        const e = L[j].match(/^(.*?)\s+(\d{8,14})\s*$/);
        if (e && !ln.ean) { ln.ean = e[2]; nm.push(e[1]); } else nm.push(L[j].trim());
      }
      ln.name = nm.join(' ').replace(/^\*/, '').replace(/\s+/g, ' ').trim();
      lines.push(ln);
    }
  }
  if (!lines.length) {
    // other layouts: reuse the delivery note reader (its quantity is the invoiced quantity)
    const n = parseNote(pagesText, po);
    for (const it of n.items) lines.push({ poItem: '', ean: it.ean, supplierCode: it.supplierCode, ourCode: '', name: it.name,
      qtyInvoiced: it.qty, qtyDelivered: NaN, unit: it.unit, poIdx: it.poIdx, orderHint: it.orderHint });
  }
  // link each line to the order
  const idx = buildIndex(po);
  for (const ln of lines) {
    if (ln.poIdx >= 0) continue;
    let pi = poIndexForEan(ln.ean, po, ln.orderHint ? [ln.orderHint] : meta.orderNos);
    if (pi < 0 && ln.supplierCode && idx.byCode.has(codeKey(ln.supplierCode))) pi = idx.byCode.get(codeKey(ln.supplierCode));
    if (pi < 0 && ln.ourCode && idx.byCode.has(codeKey(ln.ourCode))) pi = idx.byCode.get(codeKey(ln.ourCode));
    if (pi < 0 && po && (ln.rea || ln.poItem)) {
      // invoice "000007" = order line 00070; damage reports print the order line itself
      const rea = ln.rea || String(+ln.poItem * 10).padStart(5, '0');
      pi = po.lines.findIndex(l => l.rea === rea && (!meta.orderNos.length || meta.orderNos.includes(l.orderNo)));
    }
    ln.poIdx = pi ?? -1;
  }
  return { meta, lines };
}
export const parseInvoice = parseDocument;

// One row per product named in a document: where it is on the delivery note(s), what was ordered,
// delivered, and what the document says. rec: result of reconcile() (null when no delivery note was given).
export function invoiceOverview(docs, rec, po) {
  const items = rec ? rec.items : [];
  const noteNo = i => rec?.noteTotals?.[i.noteIdx]?.noteNo || '';
  const rows = [];
  docs.forEach((doc, vi) => {
    const kind = doc.meta.kind || 'invoice';
    for (const ln of doc.lines) {
      const pl = ln.poIdx >= 0 ? po.lines[ln.poIdx] : null;
      const sc = ln.supplierCode ? codeKey(ln.supplierCode) : '';
      const onNote = items.filter(it => (pl && it.po === pl) || (ln.ean && it.ean === ln.ean) || (sc.length >= 5 && it.supplierCode && codeKey(it.supplierCode) === sc));
      const delivered = onNote.reduce((a, it) => a + (isNaN(it.qty) ? 0 : it.qty), 0);
      const ordered = pl ? pl.qty : null;
      const r = {
        doc: doc.meta.docNo || `#${vi + 1}`, docIdx: vi, kind,
        name: pl?.name || ln.name, ean: ln.ean || pl?.ean || '', ourCode: pl?.code || ln.ourCode, supplierCode: ln.supplierCode || pl?.supplierCode || '',
        orderNo: pl?.orderNo || '', rea: pl?.rea || '', ordered, orderUnit: pl?.unit || '',
        noteLines: onNote.map(it => ({ noteNo: noteNo(it), pos: it.pos, qty: it.qty, unit: it.unit })), noteItems: onNote, poLine: pl,
        delivered: onNote.length ? delivered : null,
        invoiced: ln.qtyInvoiced, invoiceSaysDelivered: Number.isNaN(ln.qtyDelivered) || ln.qtyDelivered == null ? null : ln.qtyDelivered,
        over: ln.qtyOver ?? null, under: ln.qtyUnder ?? null, damaged: ln.qtyDamaged ?? null,
        unit: ln.unit, price: ln.price, net: ln.net,
      };
      const st = [];
      if (kind === 'invoice') {
        if (rec && !onNote.length) st.push('notOnNote');
        else if (rec && !isNaN(r.invoiced) && r.invoiced > delivered) st.push('invoicedMore');
        else if (rec && !isNaN(r.invoiced) && r.invoiced < delivered) st.push('invoicedLess');
        if (r.invoiceSaysDelivered != null && r.invoiceSaysDelivered !== r.invoiced) st.push('invoiceDiff');
        if (r.ordered != null && !isNaN(r.invoiced) && r.invoiced > r.ordered) st.push('moreThanOrdered');
        if (!pl && po) st.push('notOnOrder');
      } else if (kind === 'complaint') {
        // what the delivery note and order say about the over/under delivery
        const noteOver = rec && onNote.length ? delivered - (ordered ?? 0) : null;
        if (rec && r.over) st.push(!onNote.length ? 'notOnNote' : noteOver === r.over ? 'claimConfirmed' : 'claimDiffers');
        if (rec && r.under) {
          const noteUnder = (ordered ?? 0) - delivered;
          st.push(ordered == null ? 'notOnOrder' : noteUnder === r.under ? 'claimConfirmed' : 'claimDiffers');
        }
        r.noteDiff = noteOver;
      } else if (kind === 'damaged') {
        if (rec && !onNote.length) st.push('notOnNote');
        else if (rec && r.damaged > delivered) st.push('damagedMore');
        if (!pl && po) st.push('notOnOrder');
      }
      if (!st.length) st.push(rec ? 'ok' : 'noNote');
      r.status = [...new Set(st)];
      rows.push(r);
    }
  });
  return rows;
}
// statuses that need a look (red) vs. informational (yellow)
export const DOC_STATUS_BAD = ['notOnNote', 'invoicedMore', 'invoiceDiff', 'claimDiffers', 'damagedMore'];
// Estonian wording of the statuses and document kinds (used in the Excel file)
export const INVOICE_STATUS_ET = {
  ok: 'Klapib', notOnNote: 'Pole saatelehel', invoicedMore: 'Arvel rohkem kui saatelehel', invoicedLess: 'Arvel vähem kui saatelehel',
  invoiceDiff: 'Arvel tarnitud ≠ arveldatud', moreThanOrdered: 'Arvel rohkem kui tellitud', notOnOrder: 'Pole tellimusel',
  claimConfirmed: 'Saateleht kinnitab', claimDiffers: 'Saateleht näitab muud', damagedMore: 'Kahjustatud rohkem kui tarnitud',
  noNote: 'Saatelehte pole kontrollimiseks',
};
export const DOC_KIND_ET = { invoice: 'Arve', complaint: 'Pretensioon', damaged: 'Kahjustatud kaup' };

// ---------------------------------------------------------------- Goods receipt (ERP export)
// rows: 2-D array from the spreadsheet (header row somewhere near the top). Recognised columns:
// material (our code, either the whole cell or "(1234567)" at the end of a description), quantity,
// material document, item, reversed flag. Net quantities are worked out in mergeGoodsReceipts().
export function parseGoodsReceipt(rows) {
  const H = { mat: /^(material|materjal|artikkel|article|artikel)\b(?!.*doc)/i, qty: /(qty|quantity|kogus|menge|määrä)/i,
    doc: /(material doc|materjalidok|mat\. ?doc|document)/i, item: /^(item|positsioon|position|rida|pos\.?)$/i, rev: /(reversed|tühist|storn|cancel)/i, name: /(description|nimetus|kirjeldus|bezeichnung|short text)/i };
  let hi = -1, col = {};
  for (let i = 0; i < Math.min(rows.length, 15) && hi < 0; i++) {
    const r = (rows[i] || []).map(c => String(c ?? '').trim());
    const c = {};
    r.forEach((h, k) => { for (const [key, re] of Object.entries(H)) if (c[key] == null && re.test(h)) { c[key] = k; break; } });
    if (c.mat != null && c.qty != null) { hi = i; col = c; }
  }
  if (hi < 0) return null;
  const byCode = new Map();
  let lines = 0, reversed = 0;
  const docs = new Set();
  for (const r of rows.slice(hi + 1)) {
    if (!r) continue;
    const m = String(r[col.mat] ?? '').trim();
    const code = (m.match(/\((\d{5,})\)\s*$/) || m.match(/^(\d{5,})$/) || [])[1];
    const q = typeof r[col.qty] === 'number' ? r[col.qty] : parseNum(String(r[col.qty] ?? ''));
    if (!code || Number.isNaN(q)) continue;
    const rev = col.rev != null && /^(1|x|true|yes|jah|ja)$/i.test(String(r[col.rev] ?? '').trim());
    const doc = col.doc != null ? String(r[col.doc] ?? '') : '';
    const item = col.item != null ? String(r[col.item] ?? '') : '';
    if (doc) docs.add(doc);
    lines++; if (rev) reversed++;
    const e = byCode.get(code) || { code, name: (col.name != null ? String(r[col.name] ?? '') : m.replace(/\s*\(\d+\)\s*$/, '')).trim(), qty: 0, postings: [] };
    e.qty += rev ? -q : q;
    e.postings.push({ doc, item, qty: q, reversed: rev });
    byCode.set(code, e);
  }
  return { byCode, lines, reversed, docs: [...docs] };
}

// Several exports together (e.g. one per order). A posting that is in more than one file
// (same material document and item) is counted once.
export function mergeGoodsReceipts(list) {
  const out = { byCode: new Map(), lines: 0, reversed: 0, docs: [], files: list.length, duplicates: 0 };
  const seen = new Set(), docs = new Set();
  for (const g of list) for (const [code, e] of g.byCode) for (const p of e.postings) {
    const key = p.doc && p.item ? `${p.doc}/${p.item}/${code}` : null;
    if (key && seen.has(key)) { out.duplicates++; continue; }
    if (key) seen.add(key);
    const x = out.byCode.get(code) || out.byCode.set(code, { code, name: e.name, qty: 0, postings: [] }).get(code);
    x.qty += p.reversed ? -p.qty : p.qty; x.postings.push(p);
    out.lines++; if (p.reversed) out.reversed++; if (p.doc) docs.add(p.doc);
  }
  out.docs = [...docs];
  // A reversed posting is not on stock. The export also lists the document that reversed it, as a normal
  // row with the same quantity right after it; that row is not on stock either. Pair them and count neither.
  out.reversalDocs = 0;
  for (const e of out.byCode.values()) {
    e.postings = e.postings.map(p => ({ ...p, reversal: false }));
    const ps = e.postings.slice().sort((a, b) => String(a.doc).localeCompare(String(b.doc), undefined, { numeric: true }));
    for (const p of ps) {
      if (!p.reversed) continue;
      const q = ps.find(x => !x.reversed && !x.reversal && x.qty === p.qty && String(x.doc).localeCompare(String(p.doc), undefined, { numeric: true }) > 0);
      if (q) { q.reversal = true; out.reversalDocs++; }
    }
    e.qty = e.postings.reduce((a, p) => a + (p.reversed || p.reversal ? 0 : p.qty), 0);
  }
  return out;
}

// One row per product: ordered (PO), on the delivery note(s), received (goods receipt).
// Covers the goods receipt's products plus the open order lines of the orders it touches.
export function receiptOverview(gr, rec, po, extraCodes = new Map()) {
  const items = rec ? rec.items : [];
  const noteNo = i => rec?.noteTotals?.[i.noteIdx]?.noteNo || '';
  // our code for a note line: from its order line, or from another document that named the same EAN
  const codeOf = it => it.po?.code || extraCodes.get(it.ean) || '';
  const byCodeNote = new Map();
  for (const it of items) { const c = codeOf(it); if (c) (byCodeNote.get(c) || byCodeNote.set(c, []).get(c)).push(it); }
  const poByCode = new Map();
  (po?.lines || []).forEach(l => { if (l.code) (poByCode.get(l.code) || poByCode.set(l.code, []).get(l.code)).push(l); });
  const orders = new Set();
  for (const c of gr.byCode.keys()) for (const l of poByCode.get(c) || []) orders.add(l.orderNo);
  const codes = new Set(gr.byCode.keys());
  for (const l of po?.lines || []) if (orders.has(l.orderNo) && l.code) codes.add(l.code);
  const rows = [];
  for (const c of codes) {
    const g = gr.byCode.get(c);
    const pls = (poByCode.get(c) || []).filter(l => !orders.size || orders.has(l.orderNo));
    const its = byCodeNote.get(c) || [];
    const ordered = pls.length ? pls.reduce((a, l) => a + l.qty, 0) : null;
    const onNote = its.length ? its.reduce((a, it) => a + (isNaN(it.qty) ? 0 : it.qty), 0) : null;
    const received = g ? g.qty : null;
    const st = [];
    if (received == null || received === 0) st.push(onNote ? 'notReceived' : 'notDelivered');
    else {
      if (rec && onNote == null) st.push('receivedNotOnNote');
      else if (rec && received < onNote) st.push('receivedLess');
      else if (rec && received > onNote) st.push('receivedMore');
      if (ordered == null) st.push('notOnOrder');
      else if (received > ordered) st.push('receivedMoreThanOrdered');
    }
    if (!st.length) st.push(ordered != null && received < ordered ? 'partly' : 'ok');
    const pl = pls[0];
    rows.push({ code: c, name: pl?.name || g?.name || its[0]?.name || '', ean: pl?.ean || its[0]?.ean || '',
      orderNo: pls.map(l => l.orderNo).join(', '), rea: pls.map(l => l.rea).join(', '), ordered, orderUnit: pl?.unit || '',
      noteLines: its.map(it => ({ noteNo: noteNo(it), pos: it.pos, qty: it.qty, unit: it.unit })), noteItems: its, onNote,
      received, postings: g ? g.postings.length : 0, reversedPostings: g ? g.postings.filter(p => p.reversed).length : 0, countedPostings: g ? g.postings.filter(p => !p.reversed && !p.reversal).length : 0, status: st, poLines: pls });
  }
  // problems first, then by order line
  const rank = r => (['notReceived', 'receivedLess', 'receivedMore', 'receivedNotOnNote', 'receivedMoreThanOrdered', 'notOnOrder'].some(s => r.status.includes(s)) ? 0 : 1);
  rows.sort((a, b) => rank(a) - rank(b) || (a.orderNo + a.rea).localeCompare(b.orderNo + b.rea));
  return rows;
}
export const RECEIPT_STATUS_BAD = ['notReceived', 'receivedLess', 'receivedMore'];
export const RECEIPT_STATUS_ET = {
  ok: 'Klapib', partly: 'Vastu võetud vähem kui tellitud', notDelivered: 'Ei tarnitud, ei võetud vastu', notReceived: 'Saatelehel, aga vastu võtmata',
  receivedLess: 'Vastu võetud vähem kui saatelehel', receivedMore: 'Vastu võetud rohkem kui saatelehel', receivedNotOnNote: 'Vastu võetud, aga pole saatelehel',
  receivedMoreThanOrdered: 'Vastu võetud rohkem kui tellitud', notOnOrder: 'Pole tellimusel',
};
