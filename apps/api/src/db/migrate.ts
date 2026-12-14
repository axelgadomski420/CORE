import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/**
 * Minimal versioned migration runner: forward-only, one transaction per
 * migration, checksum recorded so an edited applied migration is detected.
 * Migrations live in apps/api/migrations (NNNN_name.sql).
 */
export function migrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/db -> ../../migrations ; src/db (tsx) -> ../../migrations
  return join(here, '..', '..', 'migrations');
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function runMigrations(db: pg.Pool, dir = migrationsDir()): Promise<MigrationResult> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    const sql = await readFile(join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const existing = await db.query<{ checksum: string }>(
      'SELECT checksum FROM schema_migrations WHERE version = $1',
      [file],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].checksum !== checksum) {
        throw new Error(`Migration ${file} was modified after being applied (checksum mismatch).`);
      }
      skipped.push(file);
      continue;
    }
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [file, checksum]);
      await client.query('COMMIT');
      applied.push(file);
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }
  return { applied, skipped };
}

export async function migrationStatus(db: pg.Pool, dir = migrationsDir()): Promise<{ file: string; applied: boolean }[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const rows = await db
    .query<{ version: string }>('SELECT version FROM schema_migrations')
    .catch(() => ({ rows: [] as { version: string }[] }));
  const done = new Set(rows.rows.map((r) => r.version));
  return files.map((file) => ({ file, applied: done.has(file) }));
}
