import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';
import { runMigrations } from './migrations';

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (!db) {
    throw new Error('Database not initialized. Call initDatabase() first.');
  }
  return db;
}

export function initDatabase(): void {
  const dbPath = path.resolve(config.DATABASE_PATH);
  const dbDir = path.dirname(dbPath);

  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
    logger.info({ dbDir }, 'Created database directory');
  }

  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');

  runMigrations(db);
  const recovered = recoverInterruptedJobs(db);
  logger.info({ dbPath, recoveredInterruptedJobs: recovered }, 'Database initialized');
}

/**
 * Jobs run in this process. A job still 'queued'/'running' when the server starts was cut off
 * by a restart or crash and can never finish; without this it stays "running" in Execution
 * History forever. Mark it failed with an explicit reason (nothing is deleted).
 */
export function recoverInterruptedJobs(database: DatabaseSync, nowSec = Math.floor(Date.now() / 1000)): number {
  const reason = 'Interrupted: the CódigoFlow server restarted while this job was running; it did not complete.';
  const jobs = database
    .prepare(
      `UPDATE jobs SET status = 'failed', error_message = COALESCE(error_message, ?), finished_at = ?,
         duration_ms = CASE WHEN started_at IS NOT NULL THEN (? - started_at) * 1000 ELSE duration_ms END
       WHERE status IN ('queued', 'running')`,
    )
    .run(reason, nowSec, nowSec) as { changes: number };
  database
    .prepare(
      `UPDATE workflow_node_runs SET status = 'failed', error_message = COALESCE(error_message, ?), finished_at = ?
       WHERE status IN ('queued', 'running', 'pending')`,
    )
    .run(reason, nowSec);
  return Number(jobs.changes);
}

export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
    logger.info('Database connection closed');
  }
}

export function resetDatabaseForTests(dbPath: string): void {
  if (db) {
    db.close();
    db = null;
  }
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db);
}
