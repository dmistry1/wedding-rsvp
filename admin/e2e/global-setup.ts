import { resetTestDb, sql } from './db';

// Playwright starts the dev server (and its local API) BEFORE this runs, so
// the API may first connect to the database we're about to recreate. Wait
// until it answers a real query before any test runs.
export async function waitForApi(baseURL: string, timeoutMs = 60_000, reload?: () => Promise<unknown>) {
  // The API may have cached the tables mid-reset: make it re-read them.
  if (reload) {
    await reload();
    await new Promise((r) => setTimeout(r, 1000));
  }
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseURL}/rest/v1/rpc/rsvp_public_settings`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = String(e);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Local API not ready after ${timeoutMs / 1000}s (${last})`);
}

export default async function globalSetup() {
  resetTestDb();
  await waitForApi('http://localhost:5180', 60_000, () => sql(`notify pgrst, 'reload schema'`));
}
