// Saved checks, kept in this browser's own storage (IndexedDB) on this computer only.
// 'checks' holds the results and corrections; 'pages' holds the page images of the scans.
const DB = 'dnc-saved', VER = 1;
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('checks')) d.createObjectStore('checks', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('pages')) d.createObjectStore('pages', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
function tx(stores, mode, fn) {
  return db().then(d => new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    let out;
    Promise.resolve(fn(...stores.map(s => t.objectStore(s)))).then(v => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('aborted'));
  }));
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const saveCheck = (rec, pages) => tx(pages ? ['checks', 'pages'] : ['checks'], 'readwrite', (c, p) => {
  c.put(rec);
  if (pages) p.put({ id: rec.id, pages });
});
export const listChecks = () => tx(['checks'], 'readonly', c => req(c.getAll()))
  .then(all => all.map(({ data, ...meta }) => meta).sort((a, b) => b.savedAt - a.savedAt));
export const loadCheck = id => tx(['checks', 'pages'], 'readonly', async (c, p) => {
  const [rec, pg] = await Promise.all([req(c.get(id)), req(p.get(id))]);
  return rec && { ...rec, pages: pg?.pages || [] };
});
export const deleteCheck = id => tx(['checks', 'pages'], 'readwrite', (c, p) => { c.delete(id); p.delete(id); });
export const deleteAllChecks = () => tx(['checks', 'pages'], 'readwrite', (c, p) => { c.clear(); p.clear(); });

// ---- backup file: every saved check with its page images, as one JSON file
// JSON has no Map, Set, Blob or NaN, so those are written as small tagged objects.
async function pack(v) {
  if (v instanceof Blob) {
    const b = new Uint8Array(await v.arrayBuffer());
    let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return { $blob: v.type, b64: btoa(s) };
  }
  if (typeof v === 'number' && !Number.isFinite(v)) return { $num: String(v) };
  if (v instanceof Map) return { $map: await pack([...v]) };
  if (v instanceof Set) return { $set: await pack([...v]) };
  if (Array.isArray(v)) { const out = []; for (const x of v) out.push(await pack(x)); return out; }
  if (v && typeof v === 'object') { const out = {}; for (const [k, x] of Object.entries(v)) if (typeof x !== 'function') out[k] = await pack(x); return out; }
  return v;
}
function unpack(v) {
  if (Array.isArray(v)) return v.map(unpack);
  if (v && typeof v === 'object') {
    if ('$blob' in v) { const s = atob(v.b64); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return new Blob([b], { type: v.$blob }); }
    if ('$num' in v) return Number(v.$num);
    if ('$map' in v) return new Map(unpack(v.$map));
    if ('$set' in v) return new Set(unpack(v.$set));
    const out = {}; for (const [k, x] of Object.entries(v)) out[k] = unpack(x); return out;
  }
  return v;
}
export async function backupAll() {
  const [checks, pages] = await tx(['checks', 'pages'], 'readonly', (c, p) => Promise.all([req(c.getAll()), req(p.getAll())]));
  const byId = new Map(pages.map(p => [p.id, p.pages]));
  const list = [];
  for (const c of checks) list.push(await pack({ ...c, pages: byId.get(c.id) || [] }));
  return new Blob([JSON.stringify({ format: 'dnc-saved-checks', version: 1, exported: Date.now(), checks: list })], { type: 'application/json' });
}
// returns how many checks were added / replaced (a check with the same id is replaced)
export async function restoreBackup(text) {
  const j = JSON.parse(text);
  if (j?.format !== 'dnc-saved-checks' || !Array.isArray(j.checks)) throw new Error('not a backup file');
  const list = j.checks.map(unpack);
  const existing = new Set((await listChecks()).map(c => c.id));
  await tx(['checks', 'pages'], 'readwrite', (c, p) => {
    for (const { pages, ...rec } of list) { c.put(rec); p.put({ id: rec.id, pages: pages || [] }); }
  });
  const replaced = list.filter(r => existing.has(r.id)).length;
  return { added: list.length - replaced, replaced };
}
// a name the user gives a saved check (empty = back to the automatic name)
export const renameCheck = (id, customName) => tx(['checks'], 'readwrite', async c => {
  const rec = await req(c.get(id)); if (!rec) return;
  rec.customName = customName || '';
  rec.name = rec.customName || rec.autoName || rec.name;
  c.put(rec);
});
