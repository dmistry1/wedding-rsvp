// Thin client for the whitelisted Supabase RPCs. Uses PostgREST directly
// (POST /rest/v1/rpc/<fn>) instead of bundling supabase-js: the widget only
// ever calls four functions, and this keeps the bundle tiny.
import type { PartyData, PublicSettings, SearchMatch, SubmitResult } from './types';

export class ApiError extends Error {
  constructor(
    public code: string,            // e.g. RSVP_CLOSED, NETWORK
    public detail: string,          // human-readable (from the DB) or ''
  ) {
    super(code);
  }
}

export interface ApiConfig {
  url: string;
  key: string;
}

const RETRY_DELAYS = [600, 1500];

export function createApi({ url, key }: ApiConfig) {
  const base = url.replace(/\/+$/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json', apikey: key };
  // Legacy anon keys are JWTs and go in Authorization too; the newer
  // sb_publishable_ keys must only be sent as `apikey`.
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;

  async function rpc<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${base}/rest/v1/rpc/${fn}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(args),
        });
      } catch {
        // Offline / DNS / CORS failure: retry, then give up.
        if (attempt < RETRY_DELAYS.length) {
          await sleep(RETRY_DELAYS[attempt]);
          continue;
        }
        throw new ApiError('NETWORK', '');
      }
      if (res.ok) return (await res.json()) as T;

      // Transient server trouble: retry. All our RPCs are safe to repeat
      // (rsvp_submit is an upsert of the same final state).
      if ((res.status >= 500 || res.status === 429) && attempt < RETRY_DELAYS.length) {
        await sleep(RETRY_DELAYS[attempt]);
        continue;
      }
      let body: { message?: string; details?: string } = {};
      try {
        body = await res.json();
      } catch {
        /* non-JSON error */
      }
      // Our own errors (raised by private.fail) carry a code in `message`.
      const code = body.message && /^[A-Z_]+$/.test(body.message) ? body.message : `HTTP_${res.status}`;
      throw new ApiError(code, body.details ?? '');
    }
  }

  return {
    settings: () => rpc<PublicSettings>('rsvp_public_settings'),
    search: (fullName: string) => rpc<SearchMatch[]>('rsvp_search', { full_name: fullName }),
    getParty: (partyId: string) => rpc<PartyData | null>('rsvp_get_party', { party_id: partyId }),
    submit: (partyId: string, payload: unknown) =>
      rpc<SubmitResult>('rsvp_submit', { party_id: partyId, payload }),
    /** Ask the email function to send queued confirmations now (best effort;
     *  the 30-minute cron sends them anyway if this fails). */
    kickOutbox: () => {
      fetch(`${base}/functions/v1/process-outbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: key },
        body: '{}',
        keepalive: true,
      }).catch(() => {});
    },
  };
}

export type Api = ReturnType<typeof createApi>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
