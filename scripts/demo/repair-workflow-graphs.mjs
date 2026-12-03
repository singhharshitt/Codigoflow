// Non-destructive repair of legacy saved workflows (Workflow Builder crash:
// "Cannot read properties of undefined (reading 'x')").
//
//   node --experimental-sqlite scripts/demo/repair-workflow-graphs.mjs          (dry run)
//   node --experimental-sqlite scripts/demo/repair-workflow-graphs.mjs --apply  (backup + write)
//
// Only nodes that lack a finite position (or carry the legacy shape) are touched:
//  - position  -> deterministic grid (rows of four)            [only when missing/invalid]
//  - data.kind -> from legacy top-level `kind` or `type`       [only when data.kind is missing]
//  - data.label-> from legacy top-level `label`                [only when data.label is missing]
//  - type      -> 'cfNode' (the only renderer)                 [only when different]
// ids, configs and edges are never changed. A timestamped copy of the database is made first.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const env = fs.existsSync(path.join(root, 'server/.env')) ? fs.readFileSync(path.join(root, 'server/.env'), 'utf8') : '';
const fromEnv = (env.match(/^DATABASE_PATH=(.*)$/m)?.[1] || '').trim().replace(/^["']|["']$/g, '');
const dbPath = path.resolve(path.join(root, 'server'), fromEnv || './data/codigoflow.db');
const apply = process.argv.includes('--apply');

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const grid = (i) => ({ x: 40 + (i % 4) * 230, y: 40 + Math.floor(i / 4) * 130 });

const db = new DatabaseSync(dbPath, { readOnly: !apply });
const rows = db.prepare('SELECT id, name, workflow_json FROM workflows').all();
const changes = [];
for (const row of rows) {
  let g;
  try {
    g = JSON.parse(row.workflow_json);
  } catch {
    console.log(`SKIP ${row.id} "${row.name}": invalid JSON (left untouched, editor reports it)`);
    continue;
  }
  if (!Array.isArray(g.nodes)) continue;
  const notes = [];
  g.nodes = g.nodes.map((n, i) => {
    if (!n || typeof n !== 'object') return n;
    const out = { ...n, data: n.data && typeof n.data === 'object' ? { ...n.data } : {} };
    if (!(out.position && finite(out.position.x) && finite(out.position.y))) {
      out.position = grid(i);
      notes.push(`${n.id}: position added`);
    }
    if (!out.data.kind) {
      const legacy = typeof n.kind === 'string' ? n.kind : typeof n.type === 'string' && n.type !== 'cfNode' ? n.type : '';
      if (legacy) {
        out.data.kind = legacy;
        notes.push(`${n.id}: data.kind="${legacy}" from legacy field`);
      }
    }
    if (!out.data.label && typeof n.label === 'string') {
      out.data.label = n.label;
      notes.push(`${n.id}: data.label from legacy field`);
    }
    if (out.type !== 'cfNode') {
      out.type = 'cfNode';
      notes.push(`${n.id}: type=cfNode`);
    }
    return out;
  });
  if (notes.length) changes.push({ row, json: JSON.stringify(g), notes });
}

console.log(`${dbPath}: ${rows.length} workflows, ${changes.length} need repair`);
for (const c of changes) console.log(`- ${c.row.id} "${c.row.name}": ${c.notes.join('; ')}`);

if (apply && changes.length) {
  db.close();
  const backup = `${dbPath}.bak-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
  fs.copyFileSync(dbPath, backup);
  for (const ext of ['-wal', '-shm']) if (fs.existsSync(dbPath + ext)) fs.copyFileSync(dbPath + ext, backup + ext);
  console.log(`backup: ${backup}`);
  const w = new DatabaseSync(dbPath);
  const upd = w.prepare('UPDATE workflows SET workflow_json = ? WHERE id = ?');
  w.exec('BEGIN');
  for (const c of changes) upd.run(c.json, c.row.id);
  w.exec('COMMIT');
  w.close();
  console.log(`repaired ${changes.length} workflow(s)`);
} else if (!apply) {
  console.log('dry run - re-run with --apply to back up the database and write the repairs');
}
