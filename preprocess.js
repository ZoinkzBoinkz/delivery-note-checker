// Image clean-up before OCR: grayscale + threshold, then erase table rules
// (long horizontal/vertical lines and their broken fragments). Table lines
// confuse Tesseract: rows next to them get garbled or dropped.
// img: { data: Uint8ClampedArray RGBA, width, height } — modified in place.
export function cleanForOcr(img, { threshold = 170 } = {}) {
  const { data, width: w, height: h } = img;
  const N = w * h;
  const dark = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    const g = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    dark[i] = g < threshold ? 1 : 0;
  }
  const kill = new Uint8Array(N);
  const scale = w / 2480; // tuned at 300 dpi A4
  const minH = Math.max(30, Math.round(110 * scale)), gap = Math.max(2, Math.round(8 * scale));
  // horizontal runs, bridging small gaps
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let x = 0;
    while (x < w) {
      if (!dark[row + x]) { x++; continue; }
      let e = x, lastDark = x, cnt = 0;
      while (e < w && (dark[row + e] || e - lastDark <= gap)) { if (dark[row + e]) { lastDark = e; cnt++; } e++; }
      // a ruled line is long AND almost solid; a row through text has many gaps
      if (lastDark - x + 1 >= minH && cnt >= 0.9 * (lastDark - x + 1)) for (let k = x; k <= lastDark; k++) kill[row + k] = 1;
      x = lastDark + 1;
    }
  }
  const minV = Math.max(40, Math.round(250 * scale));
  for (let x = 0; x < w; x++) {
    let y = 0;
    while (y < h) {
      if (!dark[y * w + x]) { y++; continue; }
      let e = y; while (e < h && dark[e * w + x]) e++;
      if (e - y >= minV) for (let k = y; k < e; k++) kill[k * w + x] = 1;
      y = e;
    }
  }
  for (let i = 0; i < N; i++) if (kill[i]) dark[i] = 0; // so fragments are judged without the lines
  // remove flat leftovers (line fragments): components with height <= 6px and width >= 25px,
  // and tiny specks
  const seen = new Uint8Array(N);
  const stack = new Int32Array(N);
  const maxFlatH = Math.max(3, Math.round(6 * scale)), minFlatW = Math.max(10, Math.round(25 * scale));
  for (let s = 0; s < N; s++) {
    if (!dark[s] || seen[s]) continue;
    let sp = 0, x0 = w, x1 = 0, y0 = h, y1 = 0, count = 0;
    const comp = [];
    stack[sp++] = s; seen[s] = 1;
    while (sp) {
      const i = stack[--sp]; comp.push(i); count++;
      const x = i % w, y = (i / w) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && dark[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; stack[sp++] = i - 1; }
      if (x < w - 1 && dark[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; stack[sp++] = i + 1; }
      if (y > 0 && dark[i - w] && !seen[i - w]) { seen[i - w] = 1; stack[sp++] = i - w; }
      if (y < h - 1 && dark[i + w] && !seen[i + w]) { seen[i + w] = 1; stack[sp++] = i + w; }
    }
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
    if ((ch <= maxFlatH && cw >= minFlatW) || count <= 2) for (const i of comp) kill[i] = 1;
  }
  // Keep the original grey levels (thin fonts survive better); only paint the
  // removed line pixels white, plus a 1px halo around them (anti-aliased edges).
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    let k = kill[i];
    if (!k) { const x = i % w; k = (i >= w && kill[i - w]) || (i < N - w && kill[i + w]) || (x > 0 && kill[i - 1]) || (x < w - 1 && kill[i + 1]); }
    const g = k ? 255 : Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
    data[p] = data[p + 1] = data[p + 2] = g; data[p + 3] = 255;
  }
  return img;
}

// Is the page turned sideways? Smear dark pixels across small gaps: along a text line the
// letters merge into long word-runs, across lines they stay short (line height). On a sideways
// page it is the other way round. Call after cleanForOcr (table rules removed).
export function looksSideways(img) {
  const { data, width: w, height: h } = img;
  const scale = Math.max(w, h) / 3508;              // 1.0 at 300 dpi A4
  const gap = Math.max(3, Math.round(14 * scale)), sample = Math.max(1, Math.round(3 * scale));
  const dark = (x, y) => data[(y * w + x) * 4] < 128;
  const meanRun = (n, len, at) => {
    let total = 0, count = 0;
    for (let i = 0; i < n; i += sample) {
      let start = -1, last = -1;
      for (let j = 0; j < len; j++) {
        if (dark(...at(i, j))) { if (start < 0) start = j; last = j; }
        else if (start >= 0 && j - last > gap) { const L = last - start + 1; if (L > 2 * scale) { total += L * L; count += L; } start = -1; }
      }
      if (start >= 0) { const L = last - start + 1; total += L * L; count += L; }
    }
    return count ? total / count : 0;                 // length-weighted mean run
  };
  const H = meanRun(h, w, (i, j) => [j, i]);
  const V = meanRun(w, h, (i, j) => [i, j]);
  return { sideways: V > H * 1.3, rowScore: H, colScore: V };
}

// Rotate RGBA image data by 90 (clockwise), 180 or 270 degrees. Returns a new ImageData-like object.
export function rotateImage(img, deg) {
  const { data, width: w, height: h } = img;
  const sw = deg === 180 ? w : h, sh = deg === 180 ? h : w;
  const out = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let nx, ny;
    if (deg === 90) { nx = h - 1 - y; ny = x; } else if (deg === 270) { nx = y; ny = w - 1 - x; } else { nx = w - 1 - x; ny = h - 1 - y; }
    const s = (y * w + x) * 4, t = (ny * sw + nx) * 4;
    out[t] = data[s]; out[t + 1] = data[s + 1]; out[t + 2] = data[s + 2]; out[t + 3] = 255;
  }
  return { data: out, width: sw, height: sh };
}
