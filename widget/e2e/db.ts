import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';

export const REPO = path.resolve(import.meta.dirname, '../..');
export const TEST_DB_DIR = path.join(REPO, '.localdb-test');
export const TEST_DB_PORT = '54323';
export const TEST_DB_URL = `postgresql://postgres@/rsvp?host=${TEST_DB_DIR}&port=${TEST_DB_PORT}`;

export function resetTestDb() {
  execFileSync(path.join(REPO, 'scripts/dev-db.sh'), ['--reset'], {
    env: { ...process.env, LOCALDB_DIR: TEST_DB_DIR, PORT: TEST_DB_PORT },
    stdio: 'pipe',
  });
}

/** Run SQL as the superuser (test setup/assertions only). */
export async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: TEST_DB_URL });
  await c.connect();
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}
