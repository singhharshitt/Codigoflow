import fs from 'fs';
import os from 'os';
import path from 'path';
import { closeDatabase, getDb, recoverInterruptedJobs, resetDatabaseForTests } from './index';

describe('startup recovery of interrupted jobs', () => {
  let dbPath: string;
  beforeAll(() => {
    dbPath = path.join(os.tmpdir(), `cf-recover-${Date.now()}.db`);
    resetDatabaseForTests(dbPath);
  });
  afterAll(() => {
    closeDatabase();
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });

  it('marks jobs left running by a restart as failed with a reason, and leaves finished jobs alone', () => {
    const db = getDb();
    const ins = db.prepare('INSERT INTO jobs (id, operation, status, started_at, created_at) VALUES (?, ?, ?, ?, ?)');
    ins.run('j-run', 'workflow.run', 'running', 1000, 1000);
    ins.run('j-q', 'workflow.run', 'queued', null, 1000);
    ins.run('j-ok', 'workflow.run', 'succeeded', 1000, 1000);

    expect(recoverInterruptedJobs(db, 1600)).toBe(2);

    const row = (id: string) => db.prepare('SELECT status, error_message, finished_at, duration_ms FROM jobs WHERE id = ?').get(id) as Record<string, unknown>;
    expect(row('j-run')).toMatchObject({ status: 'failed', finished_at: 1600, duration_ms: 600_000 });
    expect(String(row('j-run').error_message)).toMatch(/Interrupted/);
    expect(row('j-q').status).toBe('failed');
    expect(row('j-ok')).toMatchObject({ status: 'succeeded', error_message: null });
    expect(recoverInterruptedJobs(db, 1700)).toBe(0); // idempotent
  });
});
