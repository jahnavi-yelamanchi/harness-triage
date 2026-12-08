// Parsers for the files a Harness data batch arrives as:
// one CSV per episode (telemetry at the control rate) + batch.json (operator console metadata),
// optionally packed as a .zip. Pure functions; no DOM, no fs.

const td = new TextDecoder();

// FNV-1a 32-bit. Sync, same in browser and Node; used as a content fingerprint in the case, not for security.
export function fnv1a(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// Episode CSV: t, source, cam_<name>_t..., q_<joint>..., a_<joint>...
export function parseEpisodeCSV(text, id = 'episode') {
  const lines = text.split(/\r?\n/);
  const header = lines[0].trim().split(',').map(s => s.trim());
  const col = name => header.indexOf(name);
  if (col('t') < 0) throw new Error(`${id}: missing "t" column`);
  const qNames = header.filter(h => h.startsWith('q_'));
  if (!qNames.length) throw new Error(`${id}: no joint state columns (q_*)`);
  const rows = [];
  for (let i = 1; i < lines.length; i++) if (lines[i].trim()) rows.push(lines[i]);
  const n = rows.length;
  const ep = { id, n, t: new Float64Array(n), human: new Uint8Array(n), cams: {}, q: {}, a: {}, badCells: 0 };
  const iSrc = col('source');
  const numeric = [];
  for (const h of header) {
    if (h.startsWith('cam_') && h.endsWith('_t')) numeric.push([h, ep.cams[h.slice(4, -2)] = new Float64Array(n)]);
    else if (h.startsWith('q_')) numeric.push([h, ep.q[h.slice(2)] = new Float64Array(n)]);
    else if (h.startsWith('a_')) numeric.push([h, ep.a[h.slice(2)] = new Float64Array(n)]);
  }
  const idx = numeric.map(([h]) => col(h));
  const iT = col('t');
  for (let r = 0; r < n; r++) {
    const c = rows[r].split(',');
    const t = +c[iT];
    if (!Number.isFinite(t)) throw new Error(`${id}: bad timestamp on line ${r + 2}`);
    ep.t[r] = t;
    if (iSrc >= 0) ep.human[r] = c[iSrc].trim() === 'human' ? 1 : 0;
    for (let k = 0; k < idx.length; k++) {
      const v = +c[idx[k]];
      if (Number.isFinite(v)) numeric[k][1][r] = v; else { numeric[k][1][r] = NaN; ep.badCells++; }
    }
  }
  return ep;
}

export function parseBatch(text) {
  const b = JSON.parse(text);
  if (!Array.isArray(b.episodes)) throw new Error('batch.json: "episodes" must be an array');
  return b;
}

// Minimal zip reader (stored + deflate). Reads sizes from the central directory so
// archives written with data descriptors (macOS Finder, many tools) work.
export async function unzip(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = {};
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = td.decode(u8.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/') || name.includes('__MACOSX/')) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = u8.subarray(start, start + csize);
    if (method === 0) files[name] = raw;
    else if (method === 8) files[name] = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    else throw new Error(`${name}: unsupported zip method ${method}`);
  }
  return files;
}

// Turn a bag of {name: Uint8Array|string} into {batch, episodes:[{meta, text}]}.
// Accepts a zip, loose CSVs + batch.json, or CSVs alone (metadata checks are then skipped).
export async function collectFiles(files) {
  const flat = {};
  for (const [name, data] of Object.entries(files)) {
    if (name.toLowerCase().endsWith('.zip')) Object.assign(flat, await unzip(typeof data === 'string' ? new TextEncoder().encode(data) : data));
    else flat[name] = data;
  }
  const text = d => typeof d === 'string' ? d : td.decode(d);
  const base = n => n.split('/').pop();
  const csvs = Object.keys(flat).filter(n => n.toLowerCase().endsWith('.csv')).sort();
  const jsonName = Object.keys(flat).find(n => base(n) === 'batch.json') || Object.keys(flat).find(n => n.toLowerCase().endsWith('.json'));
  if (!csvs.length) throw new Error('No episode CSVs found. Drop a batch .zip, or batch.json with its episode CSVs.');
  const batch = jsonName ? parseBatch(text(flat[jsonName])) : { batch_id: 'unlabeled-batch', episodes: [], _noMeta: true };
  const byFile = Object.fromEntries(batch.episodes.map(e => [e.file || `${e.id}.csv`, e]));
  const inputs = { files: [] };
  if (jsonName) inputs.files.push({ name: base(jsonName), bytes: flat[jsonName].length, fnv1a: fnv1a(flat[jsonName]) });
  const episodes = csvs.map(n => {
    const meta = byFile[base(n)] || { id: base(n).replace(/\.csv$/i, ''), file: base(n), _noMeta: true };
    inputs.files.push({ name: base(n), bytes: flat[n].length, fnv1a: fnv1a(flat[n]) });
    return { meta, text: text(flat[n]) };
  });
  const missing = batch.episodes.filter(e => !csvs.some(n => base(n) === (e.file || `${e.id}.csv`))).map(e => e.id);
  return { batch, episodes, inputs, missing };
}
