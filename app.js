// UI only. All logic lives in core/ and is shared with cli.js and the evals.
import { collectFiles } from './core/parse.js';
import { LABEL } from './core/stages.js';
import { STAGES, stageOf, intake, validate, analyze, decide, signoff, act, verify, report } from './core/pipeline.js';

const $ = id => document.getElementById(id);
const NAME = LABEL;
const WHY = {
  ts_gap: 'Control history is missing, so actions and observations no longer line up. Not safe to train on.',
  cam_freeze: 'The policy would learn from a stale image. Usually a loose USB cable or a saturated hub.',
  cam_offset: 'The camera clock is offset from the robot clock. Fixed by shifting the frame times.',
  joint_flatline: 'The encoder reading froze while the arm was commanded to move. Usually a servo bus or driver fault.',
  joint_spike: 'One-sample jumps faster than the motor can move. Up to 3 per joint are interpolated.',
  joint_limit: 'The reading is outside the joint\'s physical range, so the calibration is off.',
  log_mismatch: 'The operator console log disagrees with the telemetry. Rewritten from the telemetry.',
  no_label: 'No success/failure recorded, so the episode cannot be weighted for training.',
  schema: 'The file could not be read.',
};
const STAGE_LABEL = { intake: 'Intake', validate: 'Validate', analyze: 'Analyze', decide: 'Decide', signoff: 'Sign-off', act: 'Act', verify: 'Verify', report: 'Report' };
const VERDICT = { accept: 'Clean', repair: 'Repair', reject: 'Reject' };
let c, ctx, sel;

// ---------- loading ----------
async function load(files, label) {
  $('status').className = ''; $('status').textContent = `Reading ${label}…`;
  try {
    ({ c, ctx } = intake(await collectFiles(files)));
    validate(c, ctx); analyze(c, ctx); decide(c, ctx);
  } catch (e) { $('status').className = 'bad'; $('status').textContent = e.message; return; }
  $('status').textContent = '';
  $('start').hidden = true; $('results').hidden = false;
  $('batchName').textContent = `${c.batch.id} · ${label}`;
  $('signForm').hidden = false; $('signed').hidden = true; $('after').hidden = true; $('signErr').textContent = '';
  $('signForm').decision.value = ctx.proposal.decision; $('reason').value = '';
  render();
  const first = ctx.eps.find(e => e.verdict !== 'accept') || ctx.eps[0];
  select(first.id);
  scrollTo({ top: 0 });
}

$('files').addEventListener('change', e => readFiles(e.target.files));
const drop = $('drop');
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('over'));
drop.addEventListener('drop', e => { e.preventDefault(); readFiles(e.dataTransfer.files); });
async function readFiles(list) {
  if (!list.length) return;
  const files = {};
  for (const f of list) files[f.name] = new Uint8Array(await f.arrayBuffer());
  load(files, list.length === 1 ? list[0].name : `${list.length} files`);
}
document.querySelectorAll('[data-example]').forEach(b => b.addEventListener('click', async () => {
  const name = b.dataset.example;
  const res = await fetch(`examples/${name}.zip`);
  if (!res.ok) { $('status').className = 'bad'; $('status').textContent = `Could not load example (${res.status})`; return; }
  load({ [`${name}.zip`]: new Uint8Array(await res.arrayBuffer()) }, `example: ${name}`);
}));
$('again').addEventListener('click', () => { $('results').hidden = true; $('start').hidden = false; $('files').value = ''; renderHistory(); });

// ---------- rendering ----------
function render() {
  $('chips').innerHTML = STAGES.map(s => {
    const st = stageOf(c, s), status = st?.status || 'pending';
    const tip = st ? st.summary : s === 'signoff' ? 'Waiting for your decision' : 'Runs after sign-off';
    return `<li title="${esc(tip)}"><span class="dot ${status}" aria-hidden="true"></span>${STAGE_LABEL[s]}<span class="sr">: ${status}. ${esc(tip)}</span></li>`;
  }).join('');
  renderVerdict();
  const d = ctx.proposal;
  $('proposal').textContent = `Proposed: ${d.decision === 'ship' ? 'ship to the fine-tuning set' : 'hold and send to the rig team'}. ${d.reasons.join('. ')}.`;
  $('eps').tBodies[0].innerHTML = ctx.eps.map(e => {
    const f = e.findings.filter(x => x.action !== 'note');
    const prob = f.length ? `${NAME[f[0].check]}${f[0].target !== '-' ? ` · ${f[0].target}` : ''}${f.length > 1 ? ` +${f.length - 1}` : ''}` : '—';
    return `<tr tabindex="0" data-id="${esc(e.id)}"><td class="mono">${esc(e.id)}</td><td><span class="pill ${e.verdict}">${VERDICT[e.verdict]}</span></td><td>${esc(prob)}</td><td class="num">${e.analysis ? e.analysis.interventions : '–'}</td></tr>`;
  }).join('');
  const a = stageOf(c, 'analyze').data, pct = x => x == null ? '–' : `${Math.round(x * 100)}%`;
  $('models').tBodies[0].innerHTML = a.by_model.map(m => `<tr><td class="mono">${esc(m.model)}</td><td class="num">${m.episodes}</td><td class="num">${pct(m.success_rate)}</td><td class="num">${m.interventions_per_min.toFixed(1)}</td><td class="num">${pct(m.autonomy)}</td><td class="num">${m.recovery_clips}</td></tr>`).join('');
  const b = c.batch.baseline;
  $('baseline').textContent = b ? `Last week: ${b.interventions_per_min} takeovers per policy-minute, ${pct(b.success_rate)} success, ${pct(b.autonomy)} autonomy. This week: ${stageOf(c, 'analyze').summary}.` : stageOf(c, 'analyze').summary;
  $('raw').textContent = JSON.stringify(c, null, 1);
}

function renderVerdict() {
  const d = ctx.proposal, n = d.total, v = stageOf(c, 'validate').data.counts;
  let cls, big, sub;
  if (c.decision) {
    const vf = stageOf(c, 'verify');
    cls = vf.status === 'fail' ? 'fail' : c.decision.final === 'ship' ? 'ok' : 'warn';
    big = c.decision.final === 'ship' ? `Shipped: ${c.manifest.episodes.length} episodes and ${c.manifest.clips.length} recovery clips added` : 'Held: nothing added to the fine-tuning set';
    sub = `Signed off by ${c.decision.by}${c.decision.override ? ' (override)' : ''}. ${vf.summary}.`;
  } else if (d.decision === 'hold') {
    const s = d.systemic[0];
    cls = s ? 'fail' : 'warn';
    big = s ? `Hold: ${NAME[s.fault.split(':')[0]].toLowerCase()}${s.fault.split(':')[1] !== '-' ? ` on ${s.fault.split(':')[1]}` : ''} in ${s.episodes} of ${n} episodes. Looks like a rig problem.` : `Hold: ${d.rejected} of ${n} episodes are unusable.`;
    sub = 'Proposed decision. Check the evidence, then sign off below.';
  } else {
    cls = 'ok';
    big = `Ready to ship: ${n - d.rejected} of ${n} episodes are usable${v.repair ? `, ${v.repair} after automatic repair` : ''}.`;
    sub = 'Proposed decision. Check the evidence, then sign off below.';
  }
  $('verdict').innerHTML = `<span class="badge ${cls}" aria-hidden="true">${cls === 'ok' ? '✓' : '!'}</span><div><div class="big t-${cls}">${esc(big)}</div><p>${esc(sub)}</p></div>`;
}

$('eps').addEventListener('click', e => { const tr = e.target.closest('tr[data-id]'); if (tr) select(tr.dataset.id); });
$('eps').addEventListener('keydown', e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(tr.dataset.id); }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const nx = e.key === 'ArrowDown' ? tr.nextElementSibling : tr.previousElementSibling; if (nx) { nx.focus(); select(nx.dataset.id); } }
});

function select(id) {
  sel = ctx.eps.find(e => e.id === id);
  for (const tr of $('eps').tBodies[0].rows) tr.classList.toggle('sel', tr.dataset.id === id);
  const f = sel.findings.filter(x => x.action !== 'note');
  const m = sel.meta;
  $('dTitle').textContent = `${sel.id}${m.task ? ` · ${m.task}` : ''}`;
  if (f.length) {
    $('dCause').innerHTML = f.map(x => `<span class="t-${x.action === 'reject' ? 'fail' : 'warn'}">${esc(NAME[x.check])}</span>${x.target !== '-' ? ` · ${esc(x.target)}` : ''}: ${esc(x.detail)}`).join('<br>');
    $('dMsg').textContent = WHY[f[0].check];
  } else {
    $('dCause').innerHTML = '<span class="t-ok">No problems found</span>';
    $('dMsg').textContent = `${m.model || ''} ${m.outcome ? `· ${m.outcome}` : ''} · ${sel.analysis?.interventions ?? 0} takeover(s), ${sel.analysis ? Math.round(sel.analysis.autonomy * 100) : '–'}% autonomous`;
  }
  draw(sel, f[0]);
}

// ---------- chart ----------
function draw(e, f) {
  const cv = $('plot'), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
  const css = getComputedStyle(document.documentElement), col = v => css.getPropertyValue(v).trim();
  if (!e.ep) { g.fillStyle = col('--muted'); g.font = '14px system-ui'; g.fillText('No data to plot', 10, 24); return; }
  const ep = e.ep, t = ep.t, n = ep.n;
  let s1, s2, unit;
  const check = f?.check;
  if (check?.startsWith('cam_')) {
    const cams = Object.keys(ep.cams), other = cams.find(k => k !== f.target);
    s1 = Array.from(t, (x, i) => (x - ep.cams[f.target][i]) * 1000);
    s2 = other && Array.from(t, (x, i) => (x - ep.cams[other][i]) * 1000);
    unit = `frame age, ms (${f.target}${other ? ` vs ${other}` : ''})`;
  } else if (check === 'ts_gap') {
    s1 = Array.from(t, (x, i) => (i ? x - t[i - 1] : t[1] - t[0]) * 1000); unit = 'time between telemetry rows, ms';
  } else if (check === 'log_mismatch') {
    s1 = Array.from(ep.human); const log = e.meta.interventions || [];
    s2 = Array.from(t, x => log.some(([a, b]) => x >= a && x <= b) ? 0.95 : 0.05); unit = 'human control: telemetry vs console log';
  } else {
    const j = check?.startsWith('joint_') ? f.target : Object.keys(ep.q).find(k => k.endsWith('shoulder')) || Object.keys(ep.q)[0];
    s1 = Array.from(ep.q[j]); s2 = ep.a[j] && Array.from(ep.a[j]); unit = `${j}, rad (measured vs commanded)`;
  }
  // zoom to the problem when it is short
  let i0 = 0, i1 = n - 1;
  if (f && f.t1 > f.t0 && f.t1 - f.t0 < 0.3 * (t[n - 1] - t[0])) {
    const a = f.t0 - 3, b = f.t1 + 3;
    while (i0 < n - 1 && t[i0] < a) i0++;
    while (i1 > 0 && t[i1] > b) i1--;
  }
  const L = 46, R = 10, T = 22, B = 24, pw = W - L - R, ph = H - T - B;
  const ta = t[i0], tb = t[i1];
  let lo = Infinity, hi = -Infinity;
  for (const s of [s1, s2]) if (s) for (let i = i0; i <= i1; i++) if (Number.isFinite(s[i])) { lo = Math.min(lo, s[i]); hi = Math.max(hi, s[i]); }
  if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const X = x => L + (x - ta) / (tb - ta || 1) * pw, Y = y => T + (1 - (y - lo) / (hi - lo)) * ph;
  for (const [a, b] of (e.analysis?.segments || [])) if (b >= ta && a <= tb) { g.fillStyle = col('--tint') + '2e'; g.fillRect(X(Math.max(a, ta)), T, X(Math.min(b, tb)) - X(Math.max(a, ta)) + 1, ph); }
  if (f && f.t1 > f.t0) { g.fillStyle = col('--dot-red') + '38'; g.fillRect(X(Math.max(f.t0, ta)), T, Math.max(2, X(Math.min(f.t1, tb)) - X(Math.max(f.t0, ta))), ph); }
  g.strokeStyle = col('--grid'); g.fillStyle = col('--muted'); g.font = '11px system-ui'; g.lineWidth = 1;
  for (let k = 0; k <= 4; k++) { const y = lo + (hi - lo) * k / 4; g.beginPath(); g.moveTo(L, Y(y)); g.lineTo(W - R, Y(y)); g.stroke(); g.fillText(fmt(y), 4, Y(y) + 4); }
  for (let k = 0; k <= 5; k++) { const x = ta + (tb - ta) * k / 5; g.fillText(`${x.toFixed(1)} s`, Math.min(X(x) - 12, W - 40), H - 6); }
  g.fillText(unit, L, 13);
  const line = (s, color, w) => { g.strokeStyle = color; g.lineWidth = w; g.beginPath(); for (let i = i0; i <= i1; i++) { if (!Number.isFinite(s[i])) continue; i === i0 ? g.moveTo(X(t[i]), Y(s[i])) : g.lineTo(X(t[i]), Y(s[i])); } g.stroke(); };
  if (s2) line(s2, col('--dot-orange'), 1.5);
  line(s1, col('--fg'), 1.5);
}
const fmt = y => Math.abs(y) >= 100 ? y.toFixed(0) : Math.abs(y) >= 10 ? y.toFixed(1) : y.toFixed(2);
addEventListener('resize', () => { if (sel && !$('results').hidden) draw(sel, sel.findings.find(x => x.action !== 'note')); });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => sel && draw(sel, sel.findings.find(x => x.action !== 'note')));

// ---------- sign-off and the rest of the loop ----------
$('signForm').addEventListener('submit', e => {
  e.preventDefault();
  try { signoff(c, ctx, { by: $('by').value, decision: $('signForm').decision.value, reason: $('reason').value }); }
  catch (err) { $('signErr').textContent = err.message; return; }
  localStorage.setItem('harness-triage:name', $('by').value.trim());
  act(c, ctx); verify(c, ctx); report(c);
  $('signForm').hidden = true; $('signed').hidden = false;
  $('signed').innerHTML = `<p><b>${c.decision.final === 'ship' ? 'Ship' : 'Hold'}</b>, signed by ${esc(c.decision.by)} at ${esc(c.decision.at.slice(0, 16).replace('T', ' '))} UTC. ${esc(c.decision.reason)}</p>`;
  $('after').hidden = false;
  $('verifyList').innerHTML = stageOf(c, 'verify').data.checks.map(k => `<li><span class="dot ${k.pass ? 'ok' : 'fail'}" aria-hidden="true"></span>${esc(k.name)} <span class="muted small">${esc(k.detail)}</span></li>`).join('');
  const tk = stageOf(c, 'act').data.ticket;
  $('ticket').hidden = !tk; $('ticket').textContent = tk || '';
  $('dlManifest').hidden = c.manifest.status !== 'ready';
  render(); save();
  $('verdict').scrollIntoView({ behavior: 'smooth', block: 'center' });
});
$('by').value = localStorage.getItem('harness-triage:name') || '';
const download = (name, text, type = 'application/json') => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
$('dlCase').addEventListener('click', () => download(`${c.id}.json`, JSON.stringify(c, null, 1)));
$('dlManifest').addEventListener('click', () => download(`manifest-${c.batch.id}.json`, JSON.stringify(c.manifest, null, 1)));
$('copyReport').addEventListener('click', async () => {
  const md = stageOf(c, 'report').data.markdown;
  try { await navigator.clipboard.writeText(md); $('copyReport').textContent = 'Copied'; } catch { download(`report-${c.batch.id}.md`, md, 'text/markdown'); }
  setTimeout(() => { $('copyReport').textContent = 'Copy report'; }, 1500);
});

// ---------- case history (localStorage) ----------
const KEY = 'harness-triage:cases';
const past = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
function save() {
  const list = past().filter(x => x.id !== c.id);
  list.unshift({ id: c.id, batch: c.batch.id, final: c.decision.final, by: c.decision.by, at: c.decision.at, json: JSON.stringify(c) });
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, 15))); } catch { /* storage full: history is a convenience */ }
}
function renderHistory() {
  const list = past();
  $('historyBox').hidden = !list.length;
  $('history').innerHTML = list.map((x, i) => `<li><span><span class="mono">${esc(x.batch)}</span> · <b>${x.final}</b> by ${esc(x.by)} · ${esc(x.at.slice(0, 10))}</span><a href="#" data-i="${i}">Export</a></li>`).join('');
}
$('history').addEventListener('click', e => { const a = e.target.closest('a[data-i]'); if (!a) return; e.preventDefault(); const x = past()[+a.dataset.i]; download(`${x.id}.json`, x.json); });
renderHistory();

fetch('eval/results.json').then(r => r.json()).then(r => {
  const v = Object.values(r.results), ok = v.filter(x => x.pass).length, R = r.results;
  $('evalFooter').innerHTML = `Evals: <a href="eval/results.json">${ok}/${v.length} gates pass</a> · fault recall ${(R.detection_recall.value * 100).toFixed(1)}% · precision ${(R.detection_precision.value * 100).toFixed(1)}% · ${(R.external_real_false_alarm_rate.value * 100).toFixed(0)}% false alarms on real ALOHA teleop data`;
}).catch(() => {});

function esc(s) { return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }
