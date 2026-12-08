// Seeded generator: realistic Harness rollout batches with known, injected faults.
// Bimanual 6-DoF + gripper arms (ALOHA/ViperX joint names), 3 cameras at 30 fps, control at 50 Hz.
// `node eval/gen.js` writes the site's examples/.
import { decideBatch, LIMITS } from '../core/stages.js';

export function rng(seed) { // mulberry32
  let a = seed >>> 0;
  const f = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  f.u = (lo, hi) => lo + (hi - lo) * f();
  f.i = (lo, hi) => Math.floor(f.u(lo, hi + 1));
  f.pick = arr => arr[Math.floor(f() * arr.length)];
  f.n = () => Math.sqrt(-2 * Math.log(f() || 1e-12)) * Math.cos(2 * Math.PI * f());
  return f;
}

const J = ['waist', 'shoulder', 'elbow', 'forearm_roll', 'wrist_angle', 'wrist_rotate', 'gripper'];
export const JOINTS = ['left', 'right'].flatMap(s => J.map(j => `${s}_${j}`));
export const ARM_JOINTS = JOINTS.filter(j => !j.endsWith('gripper'));
export const CAMS = ['high', 'left_wrist', 'right_wrist'];
const RANGE = { waist: [-0.6, 0.6], shoulder: [-0.9, 0.3], elbow: [0.25, 1.3], forearm_roll: [-0.8, 0.8], wrist_angle: [-0.9, 0.6], wrist_rotate: [-1.0, 1.0], gripper: [0.02, 0.9] };
const QUANT = 2 * Math.PI / 4096; // Dynamixel encoder step
export const TASKS = ['make instant coffee', 'bag groceries', 'place battery in slot'];
export const MODELS = ['vla-ft-2026-11-30', 'vla-ft-2026-12-06'];
export const FAULTS = ['ts_gap', 'cam_freeze', 'cam_offset', 'joint_flatline', 'joint_spike', 'joint_limit', 'log_mismatch', 'no_label'];
const ACTION = { ts_gap: 'reject', cam_freeze: 'reject', cam_offset: 'repair', joint_flatline: 'reject', joint_limit: 'reject', log_mismatch: 'repair', no_label: 'reject' };

function trajectory(r, n, dt, joint) {
  const [lo, hi] = RANGE[joint.replace(/^(left|right)_/, '')];
  const a = new Float64Array(n);
  let i = 0, from = r.u(lo, hi);
  while (i < n) {
    const hold = r() < 0.35, T = hold ? r.u(0.3, 2) : r.u(0.8, 2.5), m = Math.max(1, Math.round(T / dt));
    const to = hold ? from : Math.min(hi, Math.max(lo, from + r.u(-0.8, 0.8) * (hi - lo) / 1.5));
    for (let k = 0; k < m && i < n; k++, i++) { const s = k / m; a[i] = from + (to - from) * (10 * s ** 3 - 15 * s ** 4 + 6 * s ** 5); }
    from = to;
  }
  for (let k = 0; k < n; k++) a[k] += 0.002 * r.n(); // operator / policy jitter
  const q = new Float64Array(n);
  let cur = a[0];
  for (let k = 0; k < n; k++) { // servo: 2-tick delay, first-order tracking, deadband, encoder quantisation
    const tgt = a[Math.max(0, k - 2)];
    if (Math.abs(tgt - cur) > 2 * QUANT) cur += (tgt - cur) * 0.5;
    q[k] = Math.round(cur / QUANT) * QUANT;
  }
  return { a, q };
}

function camera(r, t) { // timestamp of the newest frame available at each control tick
  const n = t.length, out = new Float64Array(n), lat = r.u(0.015, 0.03), phase = r.u(0, 1 / 30);
  let k = 0, last = t[0] - lat - 1 / 30;
  for (let i = 0; i < n; i++) {
    while (true) {
      const cap = t[0] + phase + k / 30 + 0.002 * r.n();
      if (cap + lat > t[i]) break;
      if (r() > 0.01) last = cap; // ~1% of frames dropped by USB
      k++;
    }
    out[i] = last;
  }
  return out;
}

export function makeEpisode(r, { id, rate = 50, dur = r.u(20, 40), faults = [], model = r.pick(MODELS), task = r.pick(TASKS), takeovers, firstAt } = {}) {
  const dt = 1 / rate, n = Math.round(dur * rate);
  let t = Array.from({ length: n }, (_, i) => +(i * dt + 0.0003 * r.n() * (i > 0)).toFixed(4));
  const human = new Uint8Array(n), segs = [];
  const k = takeovers ?? r.pick([0, 1, 1, 1, 2, 2, 3]);
  for (let s = 0, cursor = firstAt ?? r.u(2, 6); s < k && cursor < dur - 3; s++) {
    const len = r.u(2, 7), a = cursor, b = Math.min(dur - 1, a + len);
    const i0 = Math.round(a * rate), i1 = Math.round(b * rate) - 1;
    for (let i = i0; i <= i1; i++) human[i] = 1;
    segs.push([t[i0], t[i1]]); cursor = b + r.u(3, 9);
  }
  const cols = {};
  for (const j of JOINTS) cols[j] = trajectory(r, n, dt, j);
  const cams = Object.fromEntries(CAMS.map(c => [c, camera(r, Float64Array.from(t))]));
  const meta = { id, file: `${id}.csv`, task, model, operator: `op-${r.pick(['sg', 'sf', 'jb'])}-${String(r.i(1, 24)).padStart(2, '0')}`,
    outcome: r() < 0.65 ? 'success' : 'failure', interventions: segs.map(s => s.map(x => +x.toFixed(3))) };
  const truth = [];
  let keep = null; // rows kept after a ts_gap
  for (const f of faults) {
    const type = f.type, target = f.target;
    if (type === 'cam_freeze') {
      const c = target || r.pick(CAMS), L = r.u(0.4, 2), s = r.i(rate, n - Math.round(L * rate) - 1);
      for (let i = s; i < s + L * rate; i++) cams[c][i] = cams[c][s];
      truth.push({ type, target: c });
    } else if (type === 'cam_offset') {
      const c = target || r.pick(CAMS), off = (r() < 0.7 ? 1 : -1) * r.u(0.15, 0.5);
      for (let i = 0; i < n; i++) cams[c][i] -= off;
      truth.push({ type, target: c });
    } else if (type === 'joint_flatline') {
      const j = target || r.pick(ARM_JOINTS), L = r.u(0.8, 3), s = r.i(rate, n - Math.round(L * rate) - 1), q = cols[j].q;
      let dev = 0;
      for (let i = s; i < s + L * rate; i++) { dev = Math.max(dev, Math.abs(q[i] - q[s])); q[i] = q[s]; }
      if (dev > 0.1) truth.push({ type, target: j }); // a frozen reading that is still right within 0.1 rad is not bad data
    } else if (type === 'joint_spike') {
      const j = target || r.pick(JOINTS), m = r.i(1, 6), q = cols[j].q;
      for (let s = 0, i = r.i(5, 40); s < m && i < n - 2; s++, i += r.i(5, 80)) q[i] += (r() < 0.5 ? 1 : -1) * r.u(0.3, 1.5);
      truth.push({ type, target: j, action: m > 3 ? 'reject' : 'repair' });
    } else if (type === 'joint_limit') {
      const j = target || r.pick(ARM_JOINTS.filter(x => /shoulder|elbow|wrist_angle/.test(x))), q = cols[j].q;
      const hi = LIMITS[j.replace(/^(left|right)_/, '')][1], off = hi - Math.max(...q) + r.u(0.05, 0.4);
      for (let i = 0; i < n; i++) q[i] += off;
      truth.push({ type, target: j });
    } else if (type === 'log_mismatch') {
      const iv = meta.interventions;
      if (!iv.length) iv.push([5, 9]); else if (r() < 0.5) iv.splice(r.i(0, iv.length - 1), 1);
      else { const x = iv[r.i(0, iv.length - 1)]; x[0] = +(x[0] + (r() < 0.5 ? 1 : -1) * r.u(0.5, 3)).toFixed(3); }
      truth.push({ type, target: '-' });
    } else if (type === 'no_label') { meta.outcome = null; truth.push({ type, target: '-' }); }
    else if (type === 'ts_gap') {
      const m = Math.ceil(r.u(0.15, 0.8) * rate), s = r.i(rate, n - m - rate);
      keep = i => i < s || i >= s + m;
      truth.push({ type, target: '-' });
    }
  }
  const head = ['t', 'source', ...CAMS.map(c => `cam_${c}_t`), ...JOINTS.map(j => `q_${j}`), ...JOINTS.map(j => `a_${j}`)].join(',');
  const lines = [head];
  for (let i = 0; i < n; i++) {
    if (keep && !keep(i)) continue;
    lines.push(`${t[i].toFixed(4)},${human[i] ? 'human' : 'policy'},${CAMS.map(c => cams[c][i].toFixed(4)).join(',')},${JOINTS.map(j => cols[j].q[i].toFixed(5)).join(',')},${JOINTS.map(j => cols[j].a[i].toFixed(5)).join(',')}`);
  }
  for (const f of truth) f.action ??= ACTION[f.type];
  return { text: lines.join('\n') + '\n', meta, truth: { faults: truth, segments: segs, rows: lines.length - 1, gap: !!keep } };
}

// kind: clean | scattered | systemic | heavy
export function makeBatch(seed, { kind = 'scattered', episodes = 24, rate = 50, dur, id, systemic } = {}) {
  const r = rng(seed);
  const rig = id?.match(/s[fg]-rig-\d+/)?.[0] ?? `${r.pick(['sf', 'sg'])}-rig-${String(r.i(1, 6)).padStart(2, '0')}`;
  const batch = { batch_id: id || `2026-W${r.i(40, 50)}-${rig}-s${seed}`, team: 'Harness Data Ops', rig, week: '2026-W49',
    baseline: { interventions_per_min: 4.2, success_rate: 0.62, autonomy: 0.77 }, episodes: [] };
  const sys = kind !== 'systemic' ? null : systemic || r.pick([{ type: 'cam_freeze', target: r.pick(CAMS) }, { type: 'cam_offset', target: r.pick(CAMS) },
    { type: 'joint_flatline', target: r.pick(ARM_JOINTS) }, { type: 'joint_spike', target: r.pick(JOINTS) }]);
  const pFault = { clean: 0, scattered: 0.12, systemic: 0.1, heavy: 0.4 }[kind];
  const sysSet = new Set();
  if (sys) { const k = Math.ceil(episodes * r.u(0.3, 0.5)); while (sysSet.size < k) sysSet.add(r.i(0, episodes - 1)); }
  const files = {}, truth = {};
  for (let e = 0; e < episodes; e++) {
    const id = `ep_${String(e + 1).padStart(4, '0')}`;
    const faults = [];
    if (sysSet.has(e)) faults.push({ ...sys });
    if (r() < pFault) { const pool = kind === 'heavy' ? ['ts_gap', 'cam_freeze', 'joint_flatline', 'joint_limit', 'no_label'] : FAULTS; faults.push({ type: r.pick(pool) }); if (r() < 0.2) faults.push({ type: r.pick(FAULTS) }); }
    const uniq = faults.filter((f, i) => faults.findIndex(g => g.type === f.type) === i);
    const ep = makeEpisode(r, { id, rate, dur, faults: uniq });
    files[ep.meta.file] = ep.text;
    batch.episodes.push(ep.meta);
    truth[id] = ep.truth;
  }
  // the decision the team's policy would make if detection were perfect
  const asFindings = id => truth[id].faults.map(f => ({ check: f.type, target: f.target, action: f.action }));
  const verdict = id => asFindings(id).some(x => x.action === 'reject') ? 'reject' : asFindings(id).length ? 'repair' : 'accept';
  for (const id in truth) truth[id].verdict = verdict(id);
  const decision = decideBatch(Object.keys(truth).map(id => ({ id, verdict: truth[id].verdict, findings: asFindings(id) }))).decision;
  files['batch.json'] = JSON.stringify(batch, null, 1);
  return { files, truth: { episodes: truth, decision, kind, systemic: sys } };
}

// ---- examples for the site ----
if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import('node:fs'), { execFileSync } = await import('node:child_process');
  const out = new URL('../examples/', import.meta.url).pathname;
  const write = (name, files, truth) => {
    const dir = out + name; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    for (const [f, txt] of Object.entries(files)) fs.writeFileSync(`${dir}/${f}`, txt);
    fs.writeFileSync(`${dir}/truth.json`, JSON.stringify(truth, null, 1));
    fs.rmSync(`${out}${name}.zip`, { force: true });
    execFileSync('zip', ['-q', '-X', '-j', `${out}${name}.zip`, ...Object.keys(files).sort().map(f => `${dir}/${f}`)]);
    for (const f of Object.keys(files)) if (f.endsWith('.csv')) fs.rmSync(`${dir}/${f}`); // the zip is the download; keep batch.json + truth.json loose
    console.log(name, Object.keys(files).length - 1, 'episodes', truth.decision);
  };
  // 1) a rig problem: one wrist camera keeps freezing
  let b = makeBatch(4901, { kind: 'systemic', episodes: 16, dur: 30, id: '2026-W49-sf-rig-03', systemic: { type: 'cam_freeze', target: 'right_wrist' } });
  write('rig-fault', b.files, b.truth);
  // 2) a healthy week
  b = makeBatch(4902, { kind: 'clean', episodes: 12, dur: 30, id: '2026-W48-sg-rig-01' });
  write('healthy', b.files, b.truth);
  // 3) edge cases: 100 Hz telemetry, takeover from t=0, no takeovers, 4 s episode, missing label
  const r = rng(4903), files = {}, truth = {};
  const batch = { batch_id: '2026-W49-sg-rig-05-edge', team: 'Harness Data Ops', rig: 'sg-rig-05', week: '2026-W49', baseline: { interventions_per_min: 4.2, success_rate: 0.62, autonomy: 0.77 }, episodes: [] };
  const specs = [
    { id: 'ep_100hz', rate: 100, dur: 20 },
    { id: 'ep_takeover_at_start', dur: 15, takeovers: 1, firstAt: 0 },
    { id: 'ep_fully_autonomous', dur: 25, takeovers: 0 },
    { id: 'ep_4s', dur: 4, takeovers: 0 },
    { id: 'ep_no_label', dur: 15, faults: [{ type: 'no_label' }] },
  ];
  for (const s of specs) {
    const ep = makeEpisode(r, s);
    files[ep.meta.file] = ep.text; batch.episodes.push(ep.meta); truth[s.id] = { ...ep.truth, verdict: ep.truth.faults.length ? 'reject' : 'accept' };
  }
  files['batch.json'] = JSON.stringify(batch, null, 1);
  write('edge-cases', files, { episodes: truth, decision: 'ship', kind: 'edge' });
}
