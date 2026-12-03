#!/usr/bin/env node
// Export genuine, previously recorded CodigoFlow runs from the SQLite database into a
// clearly labelled HISTORICAL evidence report (for a demo when the cloud is unreachable).
//
//   node --experimental-sqlite scripts/demo/export-evidence.mjs
//
// Read-only: opens the database with readOnly. Nothing is invented: every line comes
// from the jobs, job_logs and workflow_node_runs tables, failures included. Secrets are
// redacted with the same patterns the server uses for logs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dbPath = path.resolve(root, 'server', process.env.DATABASE_PATH || 'data/codigoflow.db');
const outDir = path.join(root, 'docs', 'demo-evidence');

if (!fs.existsSync(dbPath)) {
  console.error(`Database not found: ${dbPath}`);
  process.exit(1);
}
const db = new DatabaseSync(dbPath, { readOnly: true });

const redact = (text) =>
  String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/(api[_-]?key|token|password|secret|aws_secret_access_key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/AKIA[0-9A-Z]{16}/g, '[redacted-aws-key]')
    .replace(/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]');

const iso = (sec) => (sec ? new Date(Number(sec) * 1000).toISOString().replace('.000Z', 'Z') : 'n/a');
const clip = (text, n) => {
  const t = redact(text).trim();
  return t.length > n ? `${t.slice(0, n)}\n... (${t.length - n} more characters)` : t;
};

const jobs = db
  .prepare(
    `SELECT id, operation, status, summary, error_message, started_at, finished_at, created_at, duration_ms
     FROM jobs ORDER BY created_at DESC LIMIT 25`,
  )
  .all();
const logsFor = db.prepare('SELECT timestamp, level, message FROM job_logs WHERE job_id = ? ORDER BY timestamp, id');
const runs = db
  .prepare(
    `SELECT workflow_run_id AS id, COUNT(*) AS nodes, SUM(status = 'succeeded') AS ok, MIN(started_at) AS started,
            MAX(finished_at) AS finished
     FROM workflow_node_runs GROUP BY workflow_run_id ORDER BY started DESC LIMIT 10`,
  )
  .all();
const nodesFor = db.prepare(
  `SELECT node_id, node_kind, status, started_at, finished_at, log_excerpt, result_json, error_message
   FROM workflow_node_runs WHERE workflow_run_id = ? ORDER BY started_at, id`,
);

const exportedAt = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const lines = [];
lines.push('# CodigoFlow - HISTORICAL execution evidence');
lines.push('');
lines.push('> **HISTORICAL RECORD - not a live result.** Every entry below was recorded by CodigoFlow');
lines.push('> during earlier real runs against the AWS EC2 lab and is copied unchanged (secrets');
lines.push(`> redacted) from its SQLite database. Exported ${exportedAt}. Use it only when live`);
lines.push('> cloud access is unavailable, and say so during the demonstration.');
lines.push('');
lines.push('## Recorded operations (most recent first)');
lines.push('');
lines.push('| Recorded at (UTC) | Operation | Result | Duration | Summary / error |');
lines.push('|---|---|---|---|---|');
for (const j of jobs) {
  const dur = j.duration_ms ? `${(j.duration_ms / 1000).toFixed(1)} s` : j.finished_at && j.started_at ? `${j.finished_at - j.started_at} s` : '';
  const note = redact(j.error_message || j.summary || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 140);
  lines.push(`| ${iso(j.created_at)} | ${j.operation} | ${j.status} | ${dur} | ${note} |`);
}

lines.push('');
lines.push('## Workflow runs (node results)');
for (const r of runs) {
  lines.push('');
  lines.push(`### Run ${r.id} - recorded ${iso(r.started)} - ${r.ok}/${r.nodes} nodes succeeded`);
  lines.push('');
  lines.push('| Node | Kind | Status | Seconds | Error |');
  lines.push('|---|---|---|---|---|');
  for (const n of nodesFor.all(r.id)) {
    const secs = n.finished_at && n.started_at ? n.finished_at - n.started_at : '';
    lines.push(`| ${n.node_id} | ${n.node_kind} | ${n.status} | ${secs} | ${redact(n.error_message || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 120)} |`);
  }
}

// Full outputs for the most recent fully successful workflow run and deploy/rollback jobs.
const best = runs.find((r) => r.ok === r.nodes);
if (best) {
  lines.push('');
  lines.push(`## Full node output - run ${best.id} (${iso(best.started)})`);
  for (const n of nodesFor.all(best.id)) {
    lines.push('');
    lines.push(`#### ${n.node_id} (${n.node_kind}) - ${n.status}`);
    const body = n.result_json && n.result_json !== 'null' ? n.result_json : n.log_excerpt;
    let text = body ?? '';
    try {
      const parsed = JSON.parse(text);
      const out = parsed?.output ?? parsed?.stdout ?? parsed;
      text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
    } catch {
      /* keep raw */
    }
    lines.push('```');
    lines.push(clip(text, 2500) || '(no output recorded)');
    lines.push('```');
  }
}

for (const j of jobs.filter((x) => x.operation.startsWith('deployment.')).slice(0, 4)) {
  lines.push('');
  lines.push(`## ${j.operation} - ${j.status} - recorded ${iso(j.created_at)}`);
  lines.push('```');
  for (const l of logsFor.all(j.id)) lines.push(`${iso(l.timestamp)} [${l.level}] ${redact(l.message)}`);
  lines.push('```');
}

fs.mkdirSync(outDir, { recursive: true });
const stamp = exportedAt.slice(0, 10);
const mdPath = path.join(outDir, `evidence-${stamp}.md`);
fs.writeFileSync(mdPath, lines.join('\n') + '\n', 'utf8');
console.log(`HISTORICAL evidence written: ${path.relative(root, mdPath)}`);
console.log(`  ${jobs.length} recorded operations, ${runs.length} workflow runs${best ? `, full output of run ${best.id}` : ''}`);
