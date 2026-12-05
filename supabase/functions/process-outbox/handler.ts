// process-outbox: sends queued emails through Resend.
//
// Who may call it (checked here; the gateway JWT check is off in config):
//   1. GitHub Actions cron   -> header `x-outbox-secret: <OUTBOX_SECRET>`   -> mode 'all'
//   2. A signed-in admin     -> `Authorization: Bearer <user JWT>` and
//                               is_admin() is true                          -> mode 'all'
//   3. Anyone else (the RSVP widget right after a submit)                  -> mode 'confirmations'
//      Rate limited to one run per 10 s (outbox_public_tick). It can only
//      send confirmations that rsvp_submit already queued, to addresses on
//      file, so the worst an abuser can do is make them go out sooner.
//
// Secrets (Supabase dashboard -> Edge Functions -> Secrets; never in git):
//   RESEND_API_KEY, OUTBOX_SECRET. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY
//   are provided by Supabase automatically.

import { renderConfirmation, type ConfirmationSettings, type PartyForEmail, type Rendered } from '../_shared/email.ts';

export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  RESEND_API_KEY?: string;
  OUTBOX_SECRET?: string;
  REST_URL?: string;          // local tests only: PostgREST without the /rest/v1 prefix
  RESEND_API_URL?: string;    // local tests only: fake Resend
  SEND_DELAY_MS?: string;     // Resend free tier allows 2 requests/second
}

interface OutboxRow {
  id: string;
  kind: 'confirmation' | 'bulk';
  to_email: string;
  to_name: string | null;
  party_id: string | null;
  subject: string | null;
  html: string | null;
  text: string | null;
  attempts: number;
}

interface Result {
  id: string;
  status: 'sent' | 'failed' | 'queued';
  resend_id?: string;
  error?: string;
  /** Not really attempted (quota / ambiguous network error): don't count it. */
  uncount?: boolean;
  subject?: string;
  html?: string;
  text?: string;
}

const MAX_ATTEMPTS = 3;
const PER_RUN = 50; // keeps a run well inside the edge function time limit

const CORS = {
  'Access-Control-Allow-Origin': '*', // no cookies are used; auth is by header
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-outbox-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

/** Constant-time string comparison, so the secret can't be guessed byte by byte from timing. */
function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function createHandler(env: Env) {
  const rest = (env.REST_URL ?? `${env.SUPABASE_URL.replace(/\/+$/, '')}/rest/v1`).replace(/\/+$/, '');
  const resendUrl = env.RESEND_API_URL ?? 'https://api.resend.com/emails';
  const delay = Number(env.SEND_DELAY_MS ?? 550);
  const service = env.SUPABASE_SERVICE_ROLE_KEY;

  async function db<T>(path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
    const token = init.token ?? service;
    const headers: Record<string, string> = { 'Content-Type': 'application/json', apikey: service };
    if (token.startsWith('eyJ')) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${rest}/${path}`, {
      method: init.method ?? 'POST',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  async function callerMode(req: Request): Promise<'all' | 'confirmations'> {
    const secret = req.headers.get('x-outbox-secret');
    if (secret && env.OUTBOX_SECRET && safeEqual(secret, env.OUTBOX_SECRET)) return 'all';
    const auth = req.headers.get('authorization') ?? '';
    const jwt = auth.replace(/^Bearer\s+/i, '');
    // Anon/publishable keys aren't user sessions; only a real user JWT is checked.
    if (jwt.startsWith('eyJ') && jwt !== service) {
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json', apikey: service, Authorization: `Bearer ${jwt}` };
        const res = await fetch(`${rest}/rpc/is_admin`, { method: 'POST', headers, body: '{}' });
        if (res.ok && (await res.json()) === true) return 'all';
      } catch {
        /* fall through to the public mode */
      }
    }
    return 'confirmations';
  }

  async function settings() {
    const [s] = await db<Record<string, unknown>[]>(
      'settings?select=couple_names,timezone,rsvp_page_url,contact_email,reply_to_email,email_from,confirmation_subject,confirmation_intro,rsvp_deadline,confirmation_email_enabled',
      { method: 'GET' },
    );
    return s as unknown as ConfirmationSettings & { reply_to_email: string | null; email_from: string | null; confirmation_email_enabled: boolean };
  }

  async function send(row: OutboxRow, msg: Rendered, from: string, replyTo: string | null): Promise<Result> {
    const base = { id: row.id, subject: msg.subject, html: msg.html, text: msg.text };
    let res: Response;
    try {
      res = await fetch(resendUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
          // Resend dedupes on this for 24h. Retries that might already have been
          // delivered (network errors) keep the same attempt number, so they reuse
          // the key and can't double-send; definite failures (5xx) get a new one.
          'Idempotency-Key': `outbox-${row.id}-${row.attempts}`,
        },
        body: JSON.stringify({
          from,
          to: [row.to_name ? `${row.to_name.replace(/["<>]/g, '')} <${row.to_email}>` : row.to_email],
          reply_to: replyTo ?? undefined,
          subject: msg.subject,
          html: msg.html,
          text: msg.text,
        }),
      });
    } catch (e) {
      // We can't tell whether Resend got it: retry with the same key (uncount).
      return { ...base, status: 'queued', uncount: true, error: `network: ${e}` };
    }
    const body = await res.text();
    if (res.ok) {
      let id: string | undefined;
      try { id = JSON.parse(body).id; } catch { /* ignore */ }
      return { ...base, status: 'sent', resend_id: id };
    }
    if (res.status === 429) return { ...base, status: 'queued', uncount: true, error: `429 ${body}` };
    if (res.status >= 500) return { ...base, status: row.attempts >= MAX_ATTEMPTS ? 'failed' : 'queued', error: `${res.status} ${body}` };
    return { ...base, status: 'failed', error: `${res.status} ${body}` }; // 4xx: bad address, unverified domain…
  }

  return async function handler(req: Request): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

    const mode = await callerMode(req);
    if (mode === 'confirmations') {
      const ok = await db<boolean | null>('rpc/outbox_public_tick', { body: {} });
      if (!ok) return json({ ok: true, mode, skipped: 'rate_limited' });
    }

    const s = await settings();
    if (!env.RESEND_API_KEY || !s.email_from) {
      return json({ ok: false, mode, error: 'Email is not configured (RESEND_API_KEY secret and Settings → From address).' }, mode === 'all' ? 503 : 200);
    }
    const from = `${s.couple_names.replace(/["<>]/g, '')} <${s.email_from}>`;
    const replyTo = s.reply_to_email || s.contact_email;

    const rows = await db<OutboxRow[]>('rpc/claim_outbox', { body: { p_mode: mode, p_max: PER_RUN } });
    const results: Result[] = [];
    let quotaHit = false;

    for (const row of rows) {
      if (quotaHit) {
        results.push({ id: row.id, status: 'queued', uncount: true, error: 'daily quota reached' });
        continue;
      }
      let msg: Rendered;
      try {
        if (row.kind === 'confirmation') {
          if (!row.party_id) throw new Error('confirmation without a party');
          // Rendered now, from the latest RSVP, so a guest who edits twice gets one accurate email.
          const party = await db<PartyForEmail>('rpc/rsvp_get_party', { body: { party_id: row.party_id } });
          msg = renderConfirmation(party, s);
        } else {
          if (!row.subject || !row.html) throw new Error('bulk email without content');
          msg = { subject: row.subject, html: row.html, text: row.text ?? '' };
        }
      } catch (e) {
        results.push({ id: row.id, status: 'failed', error: `render: ${e instanceof Error ? e.message : e}` });
        continue;
      }
      const r = await send(row, msg, from, replyTo);
      if (r.status === 'queued' && r.error?.startsWith('429')) quotaHit = true;
      results.push(r);
      if (delay) await new Promise((ok) => setTimeout(ok, delay));
    }

    if (results.length) await db<number>('rpc/finish_outbox', { body: { results } });
    const count = (st: Result['status']) => results.filter((r) => r.status === st).length;
    return json({ ok: true, mode, claimed: rows.length, sent: count('sent'), failed: count('failed'), requeued: count('queued'), quota_hit: quotaHit });
  };
}
