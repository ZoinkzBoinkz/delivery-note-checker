// Searchable PDF: each scanned page as a JPEG with the OCR words laid over it as invisible text,
// so Ctrl+F and copying work in any PDF viewer. Built here in the browser, nothing is sent anywhere.

// Windows-1252 (WinAnsiEncoding) for the standard Helvetica font; other characters become '?'
const CP1252 = { 0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f };
function pdfString(s) {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    const b = c < 0x80 || (c >= 0xa0 && c <= 0xff) ? c : CP1252[c] ?? 0x3f;
    if (b === 0x28 || b === 0x29 || b === 0x5c) out += '\\' + String.fromCharCode(b);
    else if (b < 0x20 || b > 0x7e) out += '\\' + b.toString(8).padStart(3, '0');
    else out += String.fromCharCode(b);
  }
  return '(' + out + ')';
}
const f2 = v => (Math.round(v * 100) / 100).toString();

// pages: [{ jpeg: Uint8Array, imgW, imgH (pixels of the JPEG), w, h (pixels of the OCR image), lines: [{ w: [[text, x0, y0, x1, y1]] }] }]
export function buildSearchablePdf(pages, title = '') {
  const enc = new TextEncoder();
  const parts = []; let len = 0;
  const offsets = [];
  const push = x => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); len += b.length; };
  const obj = (n, body, stream) => {
    offsets[n] = len;
    push(`${n} 0 obj\n${body}\n`);
    if (stream) { push('stream\n'); push(stream); push('\nendstream\n'); }
    push('endobj\n');
  };
  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  // 1 catalog, 2 page tree, 3 font, 4 info; then 3 objects per page
  const kids = pages.map((_, i) => `${5 + i * 3} 0 R`).join(' ');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  obj(4, `<< /Title ${pdfString(title)} /Producer (in-browser OCR) >>`);
  pages.forEach((p, i) => {
    const n = 5 + i * 3;
    // page size: the OCR image is ~300 dpi
    const W = p.w * 72 / 300, H = p.h * 72 / 300, k = W / p.w;
    let cs = `q ${f2(W)} 0 0 ${f2(H)} 0 0 cm /Im0 Do Q\nBT 3 Tr\n`;
    for (const l of p.lines || []) for (const [txt, x0, y0, x1, y1] of l.w || []) {
      const s = String(txt || '').trim(); if (!s) continue;
      const fs = Math.max((y1 - y0) * k, 1);
      const natural = fs * 0.55 * s.length;                // rough Helvetica width
      const tz = Math.max(10, Math.min(500, ((x1 - x0) * k) / natural * 100));
      cs += `/F1 ${f2(fs)} Tf ${f2(tz)} Tz 1 0 0 1 ${f2(x0 * k)} ${f2(H - y1 * k + fs * 0.15)} Tm ${pdfString(s + ' ')} Tj\n`;
    }
    cs += 'ET';
    const csb = enc.encode(cs);
    obj(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f2(W)} ${f2(H)}] /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>`);
    obj(n + 1, `<< /Length ${csb.length} >>`, csb);
    obj(n + 2, `<< /Type /XObject /Subtype /Image /Width ${p.imgW} /Height ${p.imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>`, p.jpeg);
  });
  const xref = len, count = 5 + pages.length * 3;
  let x = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let i = 1; i < count; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  push(x + `trailer\n<< /Size ${count} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(len); let o = 0;
  for (const b of parts) { out.set(b, o); o += b.length; }
  return out;
}
