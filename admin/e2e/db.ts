import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';

export const REPO = path.resolve(import.meta.dirname, '../..');
const DIR = path.join(REPO, '.localdb-test-admin');
const PORT = '54325';
export const TEST_DB_URL = `postgresql://postgres@/rsvp?host=${DIR}&port=${PORT}`;

export function resetTestDb() {
  execFileSync(path.join(REPO, 'scripts/dev-db.sh'), ['--reset'], { env: { ...process.env, LOCALDB_DIR: DIR, PORT }, stdio: 'pipe' });
}

export async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: TEST_DB_URL });
  await c.connect();
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}
