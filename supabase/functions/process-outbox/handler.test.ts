// Run via scripts/test-email-local.sh (needs a local DB + PostgREST).
import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1';
import { createHandler } from './handler.ts';

const REST_URL = Deno.env.get('REST_URL')!;
const SECRET = Deno.env.get('JWT_SECRET')!;
const DB = Deno.env.get('TEST_DB_URL')!;

async function sql(q: string): Promise<string> {
  const out = await new Deno.Command('psql', { args: [DB, '-XtA', '-v', 'ON_ERROR_STOP=1', '-c', q] }).output();
  if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout).trim();
}

async function jwt(claims: Record<string, unknown>): Promise<string> {
  const b64 = (s: string | Uint8Array) =>
    btoa(typeof s === 'string' ? s : String.fromCharCode(...s)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64(sig)}`;
}

// Fake Resend: records requests; can be told to answer 429 after N sends.
type Sent = { headers: Headers; body: Record<string, unknown> };
const sent: Sent[] = [];
let quotaAfter = Infinity;
const fake = Deno.serve({ port: 0, onListen() {} }, async (req) => {
  const body = await req.json();
  if (sent.length >= quotaAfter) return new Response('{"name":"daily_quota_exceeded"}', { status: 429 });
  if (String((body.to as string[])[0]).includes('bounce@')) return new Response('{"message":"invalid to"}', { status: 422 });
  if (String((body.to as string[])[0]).includes('flaky@')) return new Response('{"message":"internal"}', { status: 500 });
  sent.push({ headers: req.headers, body });
  return Response.json({ id: `re_${sent.length}` });
});

const SERVICE = await jwt({ role: 'service_role' });
const handler = createHandler({
  SUPABASE_URL: 'http://unused',
  SUPABASE_SERVICE_ROLE_KEY: SERVICE,
  RESEND_API_KEY: 're_test',
  OUTBOX_SECRET: 'cron-secret',
  REST_URL,
  RESEND_API_URL: `http://localhost:${fake.addr.port}/emails`,
  SEND_DELAY_MS: '0',
});
const call = (headers: Record<string, string> = {}) =>
  handler(new Request('http://fn/process-outbox', { method: 'POST', headers, body: '{}' })).then((r) => r.json());

Deno.test({ name: 'process-outbox end to end', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await sql(`delete from email_outbox; update settings set email_from = null, daily_email_limit = 100, daily_email_reserve = 20`);
  const party = await sql(`select id from parties where external_key = 'seed-shah'`);
  assert(party, 'seed party');

  await t.step('not configured: nothing claimed', async () => {
    await sql(`insert into email_outbox (kind, to_email, to_name, party_id) values ('confirmation', 'shah@example.com', 'The Shah Family', '${party}')`);
    const r = await call({ 'x-outbox-secret': 'cron-secret' });
    assertEquals(r.ok, false);
    assertEquals(await sql(`select status from email_outbox`), 'queued');
    await sql(`update settings set email_from = 'rsvp@example.com', reply_to_email = 'couple@example.com'`);
  });

  await t.step('public caller sends confirmations only, rendered from live data', async () => {
    await sql(`insert into email_outbox (kind, to_email, subject, html, text) values ('bulk', 'b1@example.com', 'Hi', '<p>Hi</p>', 'Hi')`);
    const r = await call();
    assertEquals([r.mode, r.sent], ['confirmations', 1]);
    assertEquals(sent.length, 1);
    const m = sent[0];
    assertEquals(m.body.to, ['The Shah Family <shah@example.com>']);
    assertEquals(m.body.reply_to, 'couple@example.com');
    assertStringIncludes(String(m.body.from), '<rsvp@example.com>');
    assertStringIncludes(String(m.body.html), 'Ceremony');
    assertStringIncludes(String(m.body.html), `#rsvp=${party}`);
    assertStringIncludes(String(m.body.text), 'View or update your RSVP');
    assert(m.headers.get('idempotency-key')?.startsWith('outbox-'));
    assertEquals(await sql(`select status || ':' || resend_id || ':' || (html is not null) from email_outbox where kind = 'confirmation'`), 'sent:re_1:true');
    assertEquals(await sql(`select status from email_outbox where kind = 'bulk'`), 'queued');
    // second public call within 10s is rate limited
    assertEquals((await call()).skipped, 'rate_limited');
  });

  await t.step('wrong secret / non-admin JWT get the public mode', async () => {
    await sql(`update outbox_state set last_public_run = 'epoch'`);
    assertEquals((await call({ 'x-outbox-secret': 'nope' })).mode, 'confirmations');
    await sql(`update outbox_state set last_public_run = 'epoch'`);
    const user = await jwt({ role: 'authenticated', email: 'stranger@example.com' });
    assertEquals((await call({ authorization: `Bearer ${user}` })).mode, 'confirmations');
    assertEquals(await sql(`select status from email_outbox where kind = 'bulk'`), 'queued');
  });

  await t.step('admin JWT sends bulk; 4xx fails the row without retry', async () => {
    await sql(`insert into email_outbox (kind, to_email, subject, html, text) values ('bulk', 'bounce@example.com', 'Hi', '<p>Hi</p>', 'Hi')`);
    const admin = await jwt({ role: 'authenticated', email: 'admin1@example.com' });
    const r = await call({ authorization: `Bearer ${admin}` });
    assertEquals([r.mode, r.sent, r.failed], ['all', 1, 1]);
    assertEquals(await sql(`select status from email_outbox where to_email = 'bounce@example.com'`), 'failed');
    assertStringIncludes(await sql(`select last_error from email_outbox where to_email = 'bounce@example.com'`), '422');
  });

  await t.step('429 from Resend puts the rest back in the queue', async () => {
    await sql(`insert into email_outbox (kind, to_email, subject, html, text)
               select 'bulk', 'q' || g || '@example.com', 'Hi', '<p>Hi</p>', 'Hi' from generate_series(1, 5) g`);
    quotaAfter = sent.length + 2;
    const r = await call({ 'x-outbox-secret': 'cron-secret' });
    assertEquals([r.sent, r.requeued, r.quota_hit], [2, 3, true]);
    assertEquals(await sql(`select count(*) from email_outbox where to_email like 'q%' and status = 'queued' and attempts = 0`), '3');
    quotaAfter = Infinity;
  });

  await t.step('daily limit respected (sent today counts)', async () => {
    await sql(`update settings set daily_email_limit = ${Number(await sql(`select count(*) from email_outbox where status = 'sent'`)) + 1}, daily_email_reserve = 0`);
    const r = await call({ 'x-outbox-secret': 'cron-secret' });
    assertEquals(r.sent, 1);
    assertEquals(await sql(`select count(*) from email_outbox where to_email like 'q%' and status = 'queued'`), '2');
  });
  await t.step('Resend 5xx: retried, then failed after 3 attempts (not forever)', async () => {
    await sql(`update settings set daily_email_limit = 100, daily_email_reserve = 0`);
    await sql(`insert into email_outbox (kind, to_email, subject, html, text, created_at) values ('bulk', 'flaky@example.com', 'Hi', '<p>Hi</p>', 'Hi', now() - interval '1 day')`);
    for (let i = 1; i <= 3; i++) {
      await call({ 'x-outbox-secret': 'cron-secret' });
      const st = await sql(`select status || ':' || attempts from email_outbox where to_email = 'flaky@example.com'`);
      assertEquals(st, i < 3 ? `queued:${i}` : 'failed:3');
    }
  });

  await fake.shutdown();
});
