import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { parseEpisodeCSV, unzip, collectFiles, fnv1a } from '../core/parse.js';
import { median, segments, validateEpisode, decideBatch, repairEpisode, TH } from '../core/stages.js';
import { runAll, stageOf, intake, validate, analyze, decide, signoff } from '../core/pipeline.js';
import { makeEpisode, makeBatch, rng } from '../eval/gen.js';

const csv = (rows, extra = '') => `t,source,q_left_elbow,a_left_elbow${extra}\n` + rows.map(r => r.join(',')).join('\n');
const ramp = (n, f = i => 0.5 + 0.01 * i) => Array.from({ length: n }, (_, i) => [(i * 0.02).toFixed(2), 'policy', f(i), f(i)]);

test('fnv1a matches the reference vector', () => {
  assert.equal(fnv1a(''), '811c9dc5');
  assert.equal(fnv1a('a'), 'e40c292c');
});

test('median of odd/even', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('CSV parser reads columns by prefix and counts bad cells', () => {
  const ep = parseEpisodeCSV('t,source,cam_high_t,q_left_elbow,a_left_elbow\n0,policy,-0.03,0.5,0.5\n0.02,human,0.0,x,0.51\n');
  assert.equal(ep.n, 2);
  assert.deepEqual([...ep.human], [0, 1]);
  assert.equal(ep.cams.high[0], -0.03);
  assert.equal(ep.badCells, 1);
  assert.throws(() => parseEpisodeCSV('time,q_x\n0,1'), /missing "t"/);
  assert.throws(() => parseEpisodeCSV('t,source\n0,policy'), /no joint state/);
});

test('unzip reads stored and deflated entries', async () => {
  const stored = await unzip(fs.readFileSync(new URL('../examples/edge-cases.zip', import.meta.url)));
  assert.ok(stored['batch.json'] && stored['ep_4s.csv']);
  // build a one-entry deflate zip by hand
  const name = Buffer.from('a.csv'), data = Buffer.from('t,q_x\n0,1\n'), comp = zlib.deflateRawSync(data);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
  const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(8, 10); cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(name.length, 28);
  const cdOff = 30 + name.length + comp.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(cdOff, 16);
  const files = await unzip(Buffer.concat([local, name, comp, cen, name, end]));
  assert.equal(new TextDecoder().decode(files['a.csv']), data.toString());
});

test('human-control segments from the source column', () => {
  const ep = parseEpisodeCSV('t,source,q_x\n0,human,0\n0.02,human,0\n0.04,policy,0\n0.06,human,0\n');
  assert.deepEqual(segments(ep), [[0, 0.02], [0.06, 0.06]]);
});

test('spike: out-and-back is a glitch, a step is not', () => {
  const rows = ramp(100);
  rows[50][2] += 1.0; // glitch
  for (let i = 80; i < 100; i++) rows[i][2] += 0.4; // step that stays
  const f = validateEpisode(parseEpisodeCSV(csv(rows)), { _noMeta: true });
  const s = f.filter(x => x.check === 'joint_spike');
  assert.equal(s.length, 1);
  assert.deepEqual(s[0].idx, [50]);
});

test('flatline needs the command to move', () => {
  const still = ramp(200, () => 0.7); // arm at rest: bit-identical reading is normal
  assert.equal(validateEpisode(parseEpisodeCSV(csv(still)), { _noMeta: true }).length, 0);
  const stuck = ramp(200).map((r, i) => (i >= 50 && i < 120 ? [r[0], r[1], 1.0, r[3]] : r));
  assert.ok(validateEpisode(parseEpisodeCSV(csv(stuck)), { _noMeta: true }).some(x => x.check === 'joint_flatline'));
});

test('joint limit and telemetry gap', () => {
  const rows = ramp(100).map(r => [r[0], r[1], r[2] + 1.2, r[3]]);
  const gap = rows.filter((_, i) => i < 40 || i > 55);
  const f = validateEpisode(parseEpisodeCSV(csv(gap)), { _noMeta: true });
  assert.ok(f.some(x => x.check === 'joint_limit'));
  assert.ok(f.some(x => x.check === 'ts_gap' && x.action === 'reject'));
});

test('camera clock offset is repaired and re-validates clean', () => {
  const r = rng(1);
  const { text, meta } = makeEpisode(r, { id: 'e', dur: 10, faults: [{ type: 'cam_offset', target: 'high' }] });
  const ep = parseEpisodeCSV(text, 'e');
  const f = validateEpisode(ep, meta);
  assert.deepEqual(f.map(x => x.check), ['cam_offset']);
  const fixed = repairEpisode(ep, f).ep;
  assert.equal(validateEpisode(fixed, meta).length, 0);
});

test('decide: same fault in many episodes is a rig problem', () => {
  const eps = Array.from({ length: 10 }, (_, i) => ({ id: `e${i}`, verdict: i < 3 ? 'reject' : 'accept', findings: i < 3 ? [{ check: 'cam_freeze', target: 'high', action: 'reject' }] : [] }));
  const d = decideBatch(eps);
  assert.equal(d.decision, 'hold');
  assert.equal(d.systemic[0].fault, 'cam_freeze:high');
  assert.equal(decideBatch(eps.slice(2)).decision, 'ship');
});

test('sign-off: override needs a reason and is recorded', async () => {
  const { files } = makeBatch(7, { kind: 'clean', episodes: 3, dur: 8 });
  const { c, ctx } = intake(await collectFiles(files));
  validate(c, ctx); analyze(c, ctx); decide(c, ctx);
  assert.throws(() => signoff(c, ctx, { by: 'J', decision: 'hold' }), /reason/);
  signoff(c, ctx, { by: 'J', decision: 'hold', reason: 'operator says gripper pad worn' });
  assert.equal(c.decision.override, true);
  assert.equal(stageOf(c, 'signoff').status, 'warn');
});

test('every stage runs on every example and the case round-trips as JSON', async () => {
  for (const name of ['rig-fault', 'healthy', 'edge-cases']) {
    const zip = new Uint8Array(fs.readFileSync(new URL(`../examples/${name}.zip`, import.meta.url)));
    const { c } = runAll(await collectFiles({ [`${name}.zip`]: zip }));
    assert.deepEqual(c.stages.map(s => s.stage), ['intake', 'validate', 'analyze', 'decide', 'signoff', 'act', 'verify', 'report']);
    assert.notEqual(stageOf(c, 'verify').status, 'fail');
    assert.deepEqual(JSON.parse(JSON.stringify(c)).stages.length, 8);
  }
  void TH;
});
