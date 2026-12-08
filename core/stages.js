// Stage logic. Pure: takes parsed episodes + metadata, returns plain JSON for the case.

// Thresholds. Physical ones come from the ViperX/ALOHA arm spec; they are written into every case.
export const TH = {
  gapFactor: 2.5,          // a telemetry gap is dt > 2.5x the median tick
  gapRejectS: 0.1,         // gaps longer than this lose control history -> reject
  camFreezeS: 0.25,        // camera frame timestamp not advancing for this long (~7 frames at 30 fps)
  camLagMaxS: 0.12,        // median frame age above this = clock offset
  camLagMinS: -0.005,      // frames "from the future" = clock offset the other way
  camLagNominalS: 0.04,    // repaired offsets are shifted to this median age
  vmax: 10,                // rad/s; 2x XM430 no-load speed. Faster single-tick jumps are glitches
  spikeRepairMax: 3,       // up to 3 glitches are interpolated; more -> reject
  flatMinS: 0.5,           // encoder reading bit-identical for at least this long...
  flatCmdRange: 0.15,      // ...while the command moved this much (rad) = stuck sensor
  logTolS: 0.25,           // operator console intervention times vs telemetry
  handbackS: 2,            // policy must run this long after a handback to count as a clean recovery
  clipPreS: 1, clipPostS: 2,
  systemicFrac: 0.25, systemicMin: 3, rejectFracHold: 0.2,
};

export const LABEL = { ts_gap: 'Telemetry gap', cam_freeze: 'Camera froze', cam_offset: 'Camera clock offset', joint_flatline: 'Encoder stuck',
  joint_spike: 'Encoder glitch', joint_limit: 'Joint past its limit', log_mismatch: 'Takeover log mismatch', no_label: 'No outcome label', schema: 'Unreadable file' };

// rad; gripper is normalised 0..1 in ALOHA/LeRobot data.
export const LIMITS = {
  waist: [-3.14, 3.14], shoulder: [-1.88, 1.99], elbow: [-2.15, 1.6],
  forearm_roll: [-3.14, 3.14], wrist_angle: [-1.75, 2.15], wrist_rotate: [-3.14, 3.14], gripper: [-0.05, 1.05],
};
const limitFor = j => LIMITS[j.replace(/^(left|right)_/, '')];
const median = a => { const s = Float64Array.from(a).sort(); const n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
export { median };
const r3 = x => Math.round(x * 1000) / 1000;

export function segIdx(ep) { // runs of human control -> [[i0, i1]] (inclusive)
  const out = []; let s = -1;
  for (let i = 0; i <= ep.n; i++) {
    const h = i < ep.n && ep.human[i];
    if (h && s < 0) s = i;
    if (!h && s >= 0) { out.push([s, i - 1]); s = -1; }
  }
  return out;
}
export const segments = ep => segIdx(ep).map(([a, b]) => [ep.t[a], ep.t[b]]);

// ---- validate: one episode -> findings[] ----
export function validateEpisode(ep, meta = {}) {
  const f = [];
  const add = (check, target, action, t0, t1, detail, extra = {}) => f.push({ check, target, action, t0: r3(t0), t1: r3(t1), detail, ...extra });
  const n = ep.n, t = ep.t;
  if (n < 10) { add('schema', '-', 'reject', 0, 0, `only ${n} rows`); return f; }
  if (ep.badCells) add('schema', '-', 'reject', t[0], t[n - 1], `${ep.badCells} non-numeric cells`);
  const dts = new Float64Array(n - 1);
  for (let i = 1; i < n; i++) dts[i - 1] = t[i] - t[i - 1];
  const dt = median(dts);
  for (let i = 1; i < n; i++) {
    if (dts[i - 1] <= 0) { add('schema', '-', 'reject', t[i - 1], t[i], 'timestamps go backwards'); break; }
    if (dts[i - 1] > TH.gapFactor * dt) {
      const g = dts[i - 1];
      add('ts_gap', '-', g > TH.gapRejectS ? 'reject' : 'repair', t[i - 1], t[i], `${Math.round(g * 1000)} ms with no telemetry (~${Math.round(g / dt) - 1} ticks lost)`);
    }
  }
  // short gaps are reported but do not by themselves change the verdict
  for (const x of f) if (x.check === 'ts_gap' && x.action === 'repair') x.action = 'note';

  for (const [cam, ct] of Object.entries(ep.cams)) {
    const lag = new Float64Array(n);
    for (let i = 0; i < n; i++) lag[i] = t[i] - ct[i];
    const m = median(lag);
    if (m > TH.camLagMaxS || m < TH.camLagMinS)
      add('cam_offset', cam, 'repair', t[0], t[n - 1], `frames are ${Math.round(m * 1000)} ms old on median (clock offset)`, { shift: r3(m - TH.camLagNominalS) });
    let s = 0;
    for (let i = 1; i <= n; i++) {
      if (i < n && ct[i] === ct[s]) continue;
      if (t[i - 1] - t[s] >= TH.camFreezeS) add('cam_freeze', cam, 'reject', t[s], t[i - 1], `no new frame for ${Math.round((t[i - 1] - t[s]) * 1000)} ms`);
      s = i;
    }
  }

  for (const [j, q] of Object.entries(ep.q)) {
    // single-tick glitch: jumps out and back, both faster than vmax, ending near where it started.
    // (A step that stays, e.g. a stuck encoder releasing, is not a glitch.)
    const spikes = [];
    for (let i = 1; i < n - 1; i++) {
      const din = q[i] - q[i - 1], dout = q[i + 1] - q[i];
      if (Math.abs(din) / (t[i] - t[i - 1]) > TH.vmax && Math.abs(dout) / (t[i + 1] - t[i]) > TH.vmax &&
          din * dout < 0 && Math.abs(q[i + 1] - q[i - 1]) < 0.5 * Math.abs(din)) spikes.push(i);
    }
    if (spikes.length) add('joint_spike', j, spikes.length > TH.spikeRepairMax ? 'reject' : 'repair', t[spikes[0]], t[spikes.at(-1)],
      `${spikes.length} single-tick glitch${spikes.length > 1 ? 'es' : ''} over ${TH.vmax} rad/s`, { idx: spikes });
    const lim = limitFor(j), skip = new Set(spikes);
    if (lim) {
      let lo = Infinity, hi = -Infinity, i0 = -1, i1 = -1;
      for (let i = 0; i < n; i++) if (!skip.has(i) && (q[i] < lim[0] || q[i] > lim[1])) { if (i0 < 0) i0 = i; i1 = i; lo = Math.min(lo, q[i]); hi = Math.max(hi, q[i]); }
      if (i0 >= 0) add('joint_limit', j, 'reject', t[i0], t[i1], `reads ${r3(hi > lim[1] ? hi : lo)} rad, limit [${lim}] (calibration lost?)`);
    }
    // stuck encoder: bit-identical reading while the command moves
    const a = ep.a[j];
    if (a && !j.endsWith('gripper')) {
      let s = 0;
      for (let i = 1; i <= n; i++) {
        if (i < n && q[i] === q[s]) continue;
        if (t[i - 1] - t[s] >= TH.flatMinS) {
          let lo = Infinity, hi = -Infinity;
          for (let k = s; k < i; k++) { lo = Math.min(lo, a[k]); hi = Math.max(hi, a[k]); }
          if (hi - lo >= TH.flatCmdRange) add('joint_flatline', j, 'reject', t[s], t[i - 1], `reading frozen ${r3(t[i - 1] - t[s])} s while command moved ${r3(hi - lo)} rad`);
        }
        s = i;
      }
    }
  }

  if (!meta._noMeta) {
    if (meta.outcome !== 'success' && meta.outcome !== 'failure') add('no_label', '-', 'reject', 0, 0, 'operator did not record success/failure');
    const seg = segments(ep), log = meta.interventions || [];
    const used = new Set(); let bad = 0;
    // a boundary next to a telemetry gap is only known to within the gap
    const tol = i => TH.logTolS + Math.max(i > 0 ? t[i] - t[i - 1] : 0, i < n - 1 ? t[i + 1] - t[i] : 0);
    for (const [i0, i1] of segIdx(ep)) {
      const [a0, a1] = [t[i0], t[i1]];
      const k = log.findIndex((l, i) => !used.has(i) && Math.abs(l[0] - a0) <= tol(i0) && Math.abs(l[1] - a1) <= tol(i1));
      if (k < 0) bad++; else used.add(k);
    }
    bad += log.length - used.size;
    if (bad) add('log_mismatch', '-', 'repair', 0, 0, `console log lists ${log.length} takeover(s), telemetry shows ${seg.length}`, { fixed: seg.map(s => s.map(r3)) });
  }
  return f;
}

export function verdictOf(findings) {
  if (findings.some(x => x.action === 'reject')) return 'reject';
  if (findings.some(x => x.action === 'repair')) return 'repair';
  return 'accept';
}

// ---- analyze: intervention metrics on the episodes that can be used ----
export function analyzeEpisode(ep, meta = {}) {
  const seg = segments(ep);
  const dur = ep.t[ep.n - 1] - ep.t[0];
  const human = seg.reduce((s, [a, b]) => s + (b - a), 0);
  const handbacks = seg.map(([, b], i) => {
    const next = seg[i + 1]?.[0] ?? ep.t[ep.n - 1];
    return b < ep.t[ep.n - 1] && (next - b >= TH.handbackS || (!seg[i + 1] && meta.outcome === 'success'));
  });
  const clips = seg.map(([a, b]) => [r3(Math.max(ep.t[0], a - TH.clipPreS)), r3(Math.min(ep.t[ep.n - 1], b + TH.clipPostS))]);
  return { duration: r3(dur), interventions: seg.length, human_s: r3(human), autonomy: r3(dur ? 1 - human / dur : 1),
    handback_ok: handbacks.filter(Boolean).length, segments: seg.map(s => s.map(r3)), clips, rate_hz: Math.round(1 / median(ep.t.subarray(1).map((v, i) => v - ep.t[i]))) };
}

export function summarizeBatch(rows) { // rows: [{meta, analysis}] for usable episodes
  const by = {};
  for (const { meta, analysis: a } of rows) {
    const k = meta.model || 'unknown';
    const g = by[k] ??= { model: k, episodes: 0, success: 0, labeled: 0, interventions: 0, policy_min: 0, human_s: 0, duration: 0, handbacks: 0, handback_ok: 0, clips: 0 };
    g.episodes++; g.interventions += a.interventions; g.human_s += a.human_s; g.duration += a.duration;
    g.policy_min += (a.duration - a.human_s) / 60; g.handbacks += a.interventions; g.handback_ok += a.handback_ok; g.clips += a.clips.length;
    if (meta.outcome === 'success' || meta.outcome === 'failure') { g.labeled++; g.success += meta.outcome === 'success'; }
  }
  return Object.values(by).map(g => ({ model: g.model, episodes: g.episodes, success_rate: g.labeled ? r3(g.success / g.labeled) : null,
    interventions_per_min: r3(g.policy_min ? g.interventions / g.policy_min : 0), autonomy: r3(g.duration ? 1 - g.human_s / g.duration : 1),
    handback_ok_rate: g.handbacks ? r3(g.handback_ok / g.handbacks) : null, recovery_clips: g.clips }));
}

// ---- decide: proposed batch decision from episode verdicts ----
export function decideBatch(eps) { // eps: [{id, verdict, findings}]
  const n = eps.length;
  const rejected = eps.filter(e => e.verdict === 'reject').length;
  const counts = {};
  for (const e of eps) for (const k of new Set(e.findings.filter(x => x.action !== 'note').map(x => `${x.check}:${x.target}`))) counts[k] = (counts[k] || 0) + 1;
  const systemic = Object.entries(counts).filter(([k, c]) => !k.startsWith('no_label') && !k.startsWith('log_mismatch') && c >= TH.systemicMin && c / n >= TH.systemicFrac)
    .map(([k, c]) => ({ fault: k, episodes: c }));
  const reasons = [];
  if (systemic.length) reasons.push(...systemic.map(s => { const [k, tg] = s.fault.split(':'); return `${LABEL[k]}${tg !== '-' ? ` (${tg})` : ''} in ${s.episodes} of ${n} episodes: likely a rig problem, not one bad take`; }));
  if (n && rejected / n > TH.rejectFracHold) reasons.push(`${rejected} of ${n} episodes rejected (limit ${TH.rejectFracHold * 100}%)`);
  const decision = reasons.length ? 'hold' : 'ship';
  return { decision, rejected, total: n, systemic, reasons: reasons.length ? reasons : [`${n - rejected} of ${n} episodes usable, no rig-level fault`] };
}

// ---- act: apply repairs, build the training manifest (or the escalation ticket) ----
export function repairEpisode(ep, findings) {
  const out = { ...ep, cams: { ...ep.cams }, q: { ...ep.q } };
  const done = [];
  for (const x of findings) {
    if (x.check === 'cam_offset') {
      const c = Float64Array.from(ep.cams[x.target]); for (let i = 0; i < c.length; i++) c[i] += x.shift;
      out.cams[x.target] = c; done.push(`${x.target}: shifted frame clock by ${Math.round(x.shift * 1000)} ms`);
    } else if (x.check === 'joint_spike' && x.action === 'repair') {
      const q = Float64Array.from(out.q[x.target]); for (const i of x.idx) q[i] = (q[i - 1] + q[i + 1]) / 2;
      out.q[x.target] = q; done.push(`${x.target}: interpolated ${x.idx.length} glitch sample(s)`);
    } else if (x.check === 'log_mismatch') {
      out.metaFix = { interventions: x.fixed }; done.push('console intervention log rewritten from telemetry');
    }
  }
  return { ep: out, done };
}

export function buildManifest(batch, eps, decision) { // eps: [{id, meta, verdict, analysis, repairs}]
  if (decision !== 'ship') return { status: 'held', episodes: [], clips: [] };
  const use = eps.filter(e => e.verdict !== 'reject');
  return {
    status: 'ready', batch_id: batch.batch_id,
    episodes: use.map(e => ({ id: e.id, file: e.meta.file, task: e.meta.task, model: e.meta.model, outcome: e.meta.outcome, repairs: e.repairs })),
    clips: use.flatMap(e => e.analysis.clips.map(([t0, t1]) => ({ episode: e.id, t0, t1, kind: 'recovery' }))),
    excluded: eps.filter(e => e.verdict === 'reject').map(e => e.id),
  };
}

export function ticket(batch, dec, eps) {
  if (dec.decision === 'ship') return null;
  const lines = [`Batch ${batch.batch_id} held: not added to the fine-tuning set.`];
  dec.reasons.forEach((r, i) => {
    lines.push(`- ${r}`);
    const s = dec.systemic[i];
    if (s) lines.push(`  affected: ${eps.filter(e => e.findings.some(x => `${x.check}:${x.target}` === s.fault)).map(e => e.id).join(', ')}`);
  });
  lines.push(`Rig: ${batch.rig || 'unknown'}. Please check the rig and re-collect.`);
  return lines.join('\n');
}
