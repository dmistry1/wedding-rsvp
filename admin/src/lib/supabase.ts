import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Dev against the local DB (LOCAL_DB_URL): no Supabase Auth; the dev server
// hands out locally-signed tokens (see dev/local-backend.ts).
export const DEV_LOCAL = import.meta.env.DEV && !import.meta.env.VITE_SUPABASE_URL;

let devToken: string | null = null;
export async function devSignIn(email: string) {
  const res = await fetch(`/dev/token?email=${encodeURIComponent(email)}`);
  devToken = (await res.json()).token;
  sessionStorage.setItem('nd-dev-email', email);
}
export const devEmail = () => sessionStorage.getItem('nd-dev-email');
export function devSignOut() {
  devToken = null;
  sessionStorage.removeItem('nd-dev-email');
}

export const supabase: SupabaseClient = DEV_LOCAL
  ? createClient(location.origin, 'local-dev', {
      accessToken: async () => {
        if (!devToken && devEmail()) await devSignIn(devEmail()!);
        return devToken;
      },
    })
  : createClient(import.meta.env.VITE_SUPABASE_URL!, import.meta.env.VITE_SUPABASE_ANON_KEY!, {
      auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });

/** Turn a Supabase/PostgREST error into something to show the user. */
export function errorMessage(e: unknown): string {
  if (!e) return 'Unknown error';
  if (typeof e === 'string') return e;
  const err = e as { message?: string; details?: string; hint?: string; code?: string };
  // Our SQL guards put a code in message and the human text in details.
  if (err.details && err.message && /^[A-Z_]+$/.test(err.message)) return err.details;
  if (err.code === '23505') return 'That already exists (duplicate value).';
  if (err.code === '42501') return 'Permission denied.';
  return err.message ?? String(e);
}

/** Throw on Supabase errors so callers can use try/catch. */
export async function must<T>(p: PromiseLike<{ data: T; error: unknown }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw error;
  return data;
}
