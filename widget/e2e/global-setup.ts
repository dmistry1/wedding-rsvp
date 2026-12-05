import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { resetTestDb, sql } from './db';

export default async function globalSetup() {
  resetTestDb();
  // A second "Priya Shah" in another party, to exercise the "Is this you?" picker.
  await sql(`
    with p as (insert into public.parties (label, side, external_key) values ('Priya Shah (Chicago)', 'groom', 'seed-test-priya') returning id)
    insert into public.guests (party_id, first_name, last_name, email) select id, 'Priya', 'Shah', 'priya.chicago@example.com' from p;
    with p as (select id from public.parties where external_key = 'seed-test-priya')
    insert into public.invitations (guest_id, event_id)
    select g.id, e.id from public.guests g, public.events e, p where g.party_id = p.id and e.slug in ('ceremony', 'reception');
  `);
  // Fresh production bundle for the idempotency test.
  execFileSync('npx', ['vite', 'build', '--logLevel', 'error'], { cwd: path.resolve(import.meta.dirname, '..'), stdio: 'inherit' });
}
