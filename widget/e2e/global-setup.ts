import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { resetTestDb, sql } from './db';
import { waitForApi } from '../../admin/e2e/global-setup';

export default async function globalSetup() {
  resetTestDb();
  // A second "Priya Shah" in another party, to exercise the "Is this you?" picker.
  await sql(`
    with p as (insert into public.parties (label, side, external_key) values ('Priya Shah (Chicago)', 'groom', 'seed-test-priya') returning id)
    insert into public.guests (party_id, first_name, last_name) select id, 'Priya', 'Shah' from p;
    with p as (select id from public.parties where external_key = 'seed-test-priya')
    insert into public.invitations (guest_id, event_id)
    select g.id, e.id from public.guests g, public.events e, p where g.party_id = p.id and e.slug in ('ceremony', 'reception');
  `);
  await waitForApi('http://localhost:5179', 60_000, () => sql(`notify pgrst, 'reload schema'`));
  // Fresh production bundle for the idempotency test.
  execFileSync('npx', ['vite', 'build', '--logLevel', 'error'], { cwd: path.resolve(import.meta.dirname, '..'), stdio: 'inherit' });
}
