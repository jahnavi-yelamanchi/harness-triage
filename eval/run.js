// npm run eval: scores every stage against ground truth, writes eval/results.json, exits 1 if a gate fails.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { makeBatch, rng, ARM_JOINTS } from './gen.js';
import { collectFiles, parseEpisodeCSV } from '../core/parse.js';
import { runAll, stageOf } from '../core/pipeline.js';
import { validateEpisode, LIMITS } from '../core/stages.js';

const gates = JSON.parse(fs.readFileSync(new URL('gates.json', import.meta.url)));
const now = () => '2026-12-07T00:00:00.000Z';
const key = (id, f) => `${id}|${f.type ?? f.check}|${f.target}`;

async function runBatch(seed, opts) {
  const { files, truth } = makeBatch(seed, opts);
  const { c } = runAll(await collectFiles(files), { now });
  return { c, truth, rows: stageOf(c, 'intake').data.rows };
}

// ---- 1. fault detection + verdicts + decisions on mixed batches ----
const plan = [
  ...Array.from({ length: 16 }, (_, i) => ({ seed: 1000 + i, kind: 'scattered' })),
  ...Array.from({ length: 12 }, (_, i) => ({ seed: 2000 + i, kind: 'systemic' })),
  ...Array.from({ length: 8 }, (_, i) => ({ seed: 3000 + i, kind: 'heavy' })),
  ...Array.from({ length: 4 }, (_, i) => ({ seed: 4000 + i, kind: 'scattered', rate: 100 })),
];
const byType = {}; const T = t => byType[t] ??= { tp: 0, fn: 0, fp: 0 };
let verdictOk = 0, verdictN = 0, decOk = 0, decN = 0, segOk = 0, segN = 0, repOk = 0, repN = 0;
const misses = [];
for (const p of plan) {
  const { c, truth } = await runBatch(p.seed, { kind: p.kind, rate: p.rate, episodes: 24, dur: 20 });
  const v = stageOf(c, 'validate').data.episodes, an = stageOf(c, 'analyze').data.episodes;
  for (const e of v) {
    const gt = truth.episodes[e.id];
    const want = new Set(gt.faults.map(f => key(e.id, f)));
    const got = new Set(e.findings.filter(f => f.action !== 'note').map(f => key(e.id, f)));
    for (const k of want) { const t = k.split('|')[1]; if (got.has(k)) T(t).tp++; else { T(t).fn++; misses.push(`seed ${p.seed} miss ${k}`); } }
    for (const k of got) if (!want.has(k)) { T(k.split('|')[1]).fp++; misses.push(`seed ${p.seed} false ${k}`); }
    verdictN++; verdictOk += e.verdict === gt.verdict;
    const a = an.find(x => x.id === e.id);
    if (a && !gt.gap) { segN++; segOk += JSON.stringify(a.segments) === JSON.stringify(gt.segments.map(s => s.map(x => Math.round(x * 1000) / 1000))); }
  }
  decN++; decOk += c.decision.proposed === truth.decision;
  for (const k of stageOf(c, 'verify').data.checks) if (k.name.startsWith('re-validate')) { repN++; repOk += k.pass; }
}
const sum = Object.values(byType).reduce((s, x) => ({ tp: s.tp + x.tp, fn: s.fn + x.fn, fp: s.fp + x.fp }), { tp: 0, fn: 0, fp: 0 });

// ---- 2. clean batches: every finding is a false alarm ----
let cleanEps = 0, cleanFlagged = 0;
for (let i = 0; i < 10; i++) {
  const { c, truth } = await runBatch(5000 + i, { kind: 'clean', episodes: 24, dur: 25, rate: i < 8 ? 50 : 100 });
  for (const e of stageOf(c, 'validate').data.episodes) { cleanEps++; cleanFlagged += e.findings.some(f => f.action !== 'note'); }
  decN++; decOk += c.decision.proposed === truth.decision;
}

// ---- 3. external reference: real ALOHA teleop telemetry (lerobot/aloha_static_coffee) ----
// Episodes 0-9 were used to pick flatCmdRange; 10-49 are held out and scored here.
const lines = zlib.gunzipSync(fs.readFileSync(new URL('external/aloha_static_coffee.csv.gz', import.meta.url))).toString().trim().split('\n');
const head = lines[0].split(',').slice(1);
const real = {};
for (const l of lines.slice(1)) { const r = l.split(',').map(Number); (real[r[0]] ??= []).push(r.slice(1)); }
const toCSV = rows => [head.join(','), ...rows.map(r => r.join(','))].join('\n');
const col = name => head.indexOf(name);
let realEps = 0, realFlagged = 0, injTp = 0, injN = 0, injFp = 0; const injExtra = {}, injMiss = {};
const r = rng(77);
for (let e = 10; e < 50; e++) {
  const rows = real[e];
  const ep = parseEpisodeCSV(toCSV(rows), `aloha_${e}`);
  realEps++; realFlagged += validateEpisode(ep, { _noMeta: true }).length > 0;
  for (const type of ['joint_spike', 'joint_limit', 'joint_flatline', 'ts_gap']) {
    const x = rows.map(row => row.slice());
    let target = '-', isFault = true;
    if (type === 'joint_spike') { target = `left_${r.pick(['shoulder', 'elbow', 'wrist_angle'])}`; const c = col(`q_${target}`); for (let k = 0, i = r.i(20, 80); k < 2; k++, i += r.i(10, 200)) x[i][c] += (r() < 0.5 ? 1 : -1) * r.u(0.3, 1.5); }
    if (type === 'joint_limit') { target = `right_${r.pick(['shoulder', 'elbow', 'wrist_angle'])}`; const c = col(`q_${target}`); const hi = LIMITS[target.slice(6)][1]; const off = hi - Math.max(...x.map(row => row[c])) + r.u(0.05, 0.4); for (const row of x) row[c] += off; }
    if (type === 'joint_flatline') {
      target = r.pick(ARM_JOINTS); const c = col(`q_${target}`), L = Math.round(r.u(0.8, 3) * 50), s = r.i(50, x.length - L - 1);
      let dev = 0; for (let i = s; i < s + L; i++) { dev = Math.max(dev, Math.abs(x[i][c] - x[s][c])); x[i][c] = x[s][c]; }
      isFault = dev > 0.1;
    }
    let y = x;
    if (type === 'ts_gap') { const m = Math.ceil(r.u(0.15, 0.8) * 50), s = r.i(50, x.length - m - 50); y = x.filter((_, i) => i < s || i >= s + m); }
    const f = validateEpisode(parseEpisodeCSV(toCSV(y), `aloha_${e}`), { _noMeta: true }).filter(z => z.action !== 'note');
    if (isFault) { injN++; const hit = f.some(z => z.check === type && z.target === target); injTp += hit; if (!hit) injMiss[type] = (injMiss[type] || 0) + 1; }
    for (const z of f) if (!(z.check === type && z.target === target)) { injFp++; injExtra[`${type} -> ${z.check}`] = (injExtra[`${type} -> ${z.check}`] || 0) + 1; }
  }
}

// ---- 4. throughput on a realistic weekly batch: 100 episodes x 60 s x 50 Hz ----
const big = makeBatch(9000, { kind: 'scattered', episodes: 100, dur: 60 });
const t0 = performance.now();
const { c: bigCase } = runAll(await collectFiles(big.files), { now });
const secs = (performance.now() - t0) / 1000;
const bigRows = stageOf(bigCase, 'intake').data.rows;

const rate = (a, b) => (b ? a / b : 1);
const m = {
  detection_recall: rate(sum.tp, sum.tp + sum.fn),
  detection_precision: rate(sum.tp, sum.tp + sum.fp),
  clean_false_alarm_episode_rate: rate(cleanFlagged, cleanEps),
  segmentation_match: rate(segOk, segN),
  episode_verdict_accuracy: rate(verdictOk, verdictN),
  batch_decision_accuracy: rate(decOk, decN),
  repair_verify_pass: rate(repOk, repN),
  external_real_false_alarm_rate: rate(realFlagged, realEps),
  external_real_injected_recall: rate(injTp, injN),
  throughput_rows_per_s: Math.round(bigRows / secs),
};
const lowerIsBetter = new Set(['clean_false_alarm_episode_rate', 'external_real_false_alarm_rate']);
const results = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { value: +v.toFixed(4), gate: gates[k], pass: lowerIsBetter.has(k) ? v <= gates[k] : v >= gates[k] }]));
const out = {
  run: { node: process.version, platform: `${process.platform}-${process.arch}` },
  results,
  detail: {
    by_fault: Object.fromEntries(Object.entries(byType).map(([k, x]) => [k, { ...x, recall: +rate(x.tp, x.tp + x.fn).toFixed(3), precision: +rate(x.tp, x.tp + x.fp).toFixed(3) }])),
    counts: { batches: plan.length + 10, episodes: verdictN, injected_faults: sum.tp + sum.fn, clean_episodes: cleanEps, segments_episodes: segN, repaired_episodes: repN,
      real_episodes_held_out: realEps, real_injected: injN, real_injected_extra_findings: injFp, real_injected_extra_by_type: injExtra, real_injected_missed_by_type: injMiss, throughput_rows: bigRows, throughput_s: +secs.toFixed(2) },
    misses: misses.slice(0, 40),
  },
};
fs.writeFileSync(new URL('results.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
for (const [k, x] of Object.entries(results)) console.log(`${x.pass ? 'PASS' : 'FAIL'}  ${k.padEnd(32)} ${String(x.value).padEnd(10)} gate ${lowerIsBetter.has(k) ? '<=' : '>='} ${x.gate}`);
console.log(JSON.stringify(out.detail.by_fault));
console.log(`${misses.length} misses/false findings`);
process.exit(Object.values(results).every(x => x.pass) ? 0 : 1);
