// The case: one JSON record that every stage appends to. It is the audit trail.
// intake -> validate -> analyze -> decide -> sign-off (human) -> act -> verify -> report
import { parseEpisodeCSV, fnv1a } from './parse.js';
import { TH, validateEpisode, verdictOf, analyzeEpisode, summarizeBatch, decideBatch, repairEpisode, buildManifest, ticket } from './stages.js';

export const STAGES = ['intake', 'validate', 'analyze', 'decide', 'signoff', 'act', 'verify', 'report'];
export const SCHEMA = 'harness-triage/case@1';

const stamp = (c, stage, status, summary, data) => { c.stages.push({ stage, status, at: c._now(), summary, data }); return c; };
export const stageOf = (c, s) => c.stages.find(x => x.stage === s);

// collected = output of parse.collectFiles
export function intake(collected, { now = () => new Date().toISOString() } = {}) {
  const { batch, episodes, inputs, missing } = collected;
  const c = { schema: SCHEMA, id: `case-${batch.batch_id}-${fnv1a(JSON.stringify(inputs.files))}`, created: now(),
    team: batch.team || 'Harness Data Ops', batch: { id: batch.batch_id, rig: batch.rig || null, week: batch.week || null, baseline: batch.baseline || null },
    input: inputs, thresholds: TH, stages: [] };
  Object.defineProperty(c, '_now', { value: now, enumerable: false });
  const ctx = { batch, eps: [] };
  const errors = [];
  for (const { meta, text } of episodes) {
    try { ctx.eps.push({ id: meta.id, meta, ep: parseEpisodeCSV(text, meta.id) }); }
    catch (e) { errors.push(e.message); ctx.eps.push({ id: meta.id, meta, ep: null, error: e.message }); }
  }
  const rows = ctx.eps.reduce((s, e) => s + (e.ep?.n || 0), 0);
  const status = errors.length || missing.length ? 'warn' : 'ok';
  stamp(c, 'intake', status, `${ctx.eps.length} episodes, ${rows.toLocaleString('en-US')} telemetry rows${batch._noMeta ? ' (no batch.json: label and console-log checks skipped)' : ''}`,
    { episodes: ctx.eps.length, rows, parse_errors: errors, missing_files: missing, metadata: !batch._noMeta });
  return { c, ctx };
}

export function validate(c, ctx) {
  for (const e of ctx.eps) {
    e.findings = e.ep ? validateEpisode(e.ep, e.meta) : [{ check: 'schema', target: '-', action: 'reject', t0: 0, t1: 0, detail: e.error }];
    e.verdict = verdictOf(e.findings);
  }
  const k = v => ctx.eps.filter(e => e.verdict === v).length;
  const [acc, rep, rej] = [k('accept'), k('repair'), k('reject')];
  return stamp(c, 'validate', rej ? 'fail' : rep ? 'warn' : 'ok', `${acc} clean, ${rep} repairable, ${rej} rejected`,
    { counts: { accept: acc, repair: rep, reject: rej }, episodes: ctx.eps.map(e => ({ id: e.id, verdict: e.verdict, findings: e.findings.map(({ idx, ...x }) => x) })) });
}

export function analyze(c, ctx) {
  const usable = ctx.eps.filter(e => e.verdict !== 'reject');
  for (const e of usable) e.analysis = analyzeEpisode(e.ep, e.meta);
  const models = summarizeBatch(usable.map(e => ({ meta: e.meta, analysis: e.analysis })));
  const base = c.batch.baseline;
  const all = summarizeBatch(usable.map(e => ({ meta: { ...e.meta, model: 'all' }, analysis: e.analysis })))[0];
  let status = 'ok', summary = usable.length ? `${all.recovery_clips} recovery clips, ${(all.autonomy * 100).toFixed(0)}% autonomous, ${all.interventions_per_min} takeovers/min` : 'no usable episodes';
  if (!usable.length) status = 'fail';
  else if (base?.interventions_per_min && all.interventions_per_min > base.interventions_per_min * 1.2) { status = 'warn'; summary += ` (up from ${base.interventions_per_min} last week)`; }
  return stamp(c, 'analyze', status, summary, { overall: all || null, by_model: models,
    episodes: usable.map(e => ({ id: e.id, ...e.analysis })) });
}

export function decide(c, ctx) {
  const d = decideBatch(ctx.eps);
  ctx.proposal = d;
  return stamp(c, 'decide', d.decision === 'ship' ? 'ok' : 'warn',
    d.decision === 'ship' ? 'Proposed: add this batch to the fine-tuning set' : 'Proposed: hold this batch and send it back to the rig team', d);
}

// The human step. decision: 'ship' | 'hold'. Overrides need a reason.
export function signoff(c, ctx, { by, decision, reason }) {
  if (!by?.trim()) throw new Error('sign-off needs a name');
  const proposed = ctx.proposal.decision;
  const override = decision !== proposed;
  if (override && !reason?.trim()) throw new Error('an override needs a reason');
  ctx.final = decision;
  c.decision = { proposed, final: decision, override, by: by.trim(), reason: reason?.trim() || 'agree with proposal', at: c._now() };
  return stamp(c, 'signoff', override ? 'warn' : 'ok', `${decision === 'ship' ? 'Ship' : 'Hold'} — ${override ? 'overridden' : 'approved'} by ${by.trim()}`, c.decision);
}

export function act(c, ctx) {
  for (const e of ctx.eps) if (e.verdict === 'repair') { const r = repairEpisode(e.ep, e.findings); e.fixed = r.ep; e.repairs = r.done; } else e.repairs = [];
  const m = buildManifest(ctx.batch, ctx.eps, ctx.final);
  const t = ticket(ctx.batch, { ...ctx.proposal, decision: ctx.final }, ctx.eps);
  ctx.manifest = m;
  c.manifest = m;
  return stamp(c, 'act', 'ok', m.status === 'ready' ? `Manifest written: ${m.episodes.length} episodes, ${m.clips.length} recovery clips` : 'Batch held; rig ticket drafted',
    { manifest_status: m.status, repairs: ctx.eps.filter(e => e.repairs.length).map(e => ({ id: e.id, done: e.repairs })), ticket: t });
}

// Re-check the result, not the plan: re-validate repaired data, and check the manifest against the verdicts.
export function verify(c, ctx) {
  const checks = [];
  const chk = (name, pass, detail) => checks.push({ name, pass, detail });
  for (const e of ctx.eps.filter(x => x.verdict === 'repair')) {
    const left = validateEpisode(e.fixed, { ...e.meta, ...(e.fixed.metaFix || {}) }).filter(x => x.action !== 'note');
    chk(`re-validate ${e.id}`, left.length === 0, left.length ? left.map(x => x.check).join(', ') : 'clean after repair');
  }
  const m = ctx.manifest;
  if (m.status === 'ready') {
    const rej = new Set(ctx.eps.filter(e => e.verdict === 'reject').map(e => e.id));
    chk('no rejected episode in manifest', !m.episodes.some(e => rej.has(e.id)), `${rej.size} excluded`);
    chk('every usable episode in manifest', m.episodes.length === ctx.eps.length - rej.size, `${m.episodes.length} listed`);
    const dur = Object.fromEntries(ctx.eps.filter(e => e.ep).map(e => [e.id, [e.ep.t[0], e.ep.t[e.ep.n - 1]]]));
    chk('clips inside their episode', m.clips.every(k => k.t0 >= dur[k.episode][0] - 1e-6 && k.t1 <= dur[k.episode][1] + 1e-6 && k.t1 > k.t0), `${m.clips.length} clips`);
  } else chk('held batch adds nothing', m.episodes.length === 0, 'manifest empty');
  const bad = checks.filter(x => !x.pass).length;
  return stamp(c, 'verify', bad ? 'fail' : 'ok', bad ? `${bad} of ${checks.length} checks failed` : `All ${checks.length} checks passed`, { checks });
}

export function report(c) {
  const st = s => stageOf(c, s);
  const v = st('validate').data, a = st('analyze').data, d = c.decision;
  const lines = [
    `# Harness batch ${c.batch.id}: ${d.final === 'ship' ? 'SHIPPED to fine-tuning set' : 'HELD'}`, '',
    `Decision: **${d.final}** (proposed ${d.proposed}) by ${d.by}${d.override ? ' — override' : ''}. Reason: ${d.reason}`, '',
    `- Episodes: ${v.counts.accept} clean, ${v.counts.repair} repaired, ${v.counts.reject} rejected`,
    a.overall ? `- Autonomy ${(a.overall.autonomy * 100).toFixed(0)}%, ${a.overall.interventions_per_min} takeovers per policy-minute, ${a.overall.recovery_clips} recovery clips` : '- No usable episodes',
    ...st('decide').data.reasons.map(r => `- ${r}`),
    `- Verify: ${st('verify').summary}`, '',
    '| model | episodes | success | takeovers/min | autonomy |', '|---|---|---|---|---|',
    ...a.by_model.map(m => `| ${m.model} | ${m.episodes} | ${m.success_rate == null ? '–' : (m.success_rate * 100).toFixed(0) + '%'} | ${m.interventions_per_min} | ${(m.autonomy * 100).toFixed(0)}% |`),
  ];
  const t = st('act').data.ticket;
  if (t) lines.push('', '```', t, '```');
  return stamp(c, 'report', 'ok', 'Report ready', { markdown: lines.join('\n') });
}

export function runAll(collected, { signoff: so, now } = {}) {
  const { c, ctx } = intake(collected, { now });
  validate(c, ctx); analyze(c, ctx); decide(c, ctx);
  signoff(c, ctx, so || { by: 'batch-mode', decision: ctx.proposal.decision, reason: 'auto-approved proposal (CLI/CI run, no human present)' });
  act(c, ctx); verify(c, ctx); report(c);
  return { c, ctx };
}
