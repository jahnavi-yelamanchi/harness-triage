#!/usr/bin/env node
// node cli.js <batch.zip | dir | files...> [-o case.json] [--by name --decision ship|hold --reason "..."]
// Exit code: 0 ship, 2 hold, 1 error (verify failed or bad input).
import fs from 'node:fs';
import path from 'node:path';
import { collectFiles } from './core/parse.js';
import { runAll, stageOf } from './core/pipeline.js';

const argv = process.argv.slice(2);
const opt = k => { const i = argv.indexOf(k); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
const out = opt('-o'), by = opt('--by'), decision = opt('--decision'), reason = opt('--reason');
if (!argv.length) { console.error('usage: node cli.js <batch.zip | dir | files...> [-o case.json] [--by name --decision ship|hold --reason text]'); process.exit(1); }
const files = {};
for (const p of argv) {
  if (fs.statSync(p).isDirectory()) for (const f of fs.readdirSync(p)) files[f] = new Uint8Array(fs.readFileSync(path.join(p, f)));
  else files[path.basename(p)] = new Uint8Array(fs.readFileSync(p));
}
try {
  const { c, ctx } = runAll(await collectFiles(files), { signoff: by ? { by, decision: decision || undefined, reason } : undefined });
  if (by && !decision) throw new Error('--by needs --decision');
  if (out) fs.writeFileSync(out, JSON.stringify(c, null, 1));
  for (const s of c.stages) console.log(`${s.status.padEnd(4)} ${s.stage.padEnd(8)} ${s.summary}`);
  void ctx;
  process.exit(stageOf(c, 'verify').status === 'fail' ? 1 : c.decision.final === 'ship' ? 0 : 2);
} catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
