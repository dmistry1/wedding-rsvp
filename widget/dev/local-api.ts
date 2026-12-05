// DEV ONLY. A stand-in for Supabase's /rest/v1/rpc/<fn> endpoint backed by
// the local Postgres from scripts/dev-db.sh. Each call runs as the `anon`
// role, exactly like the real API, so the real RLS/grants/RPC logic is
// exercised. Enabled only when LOCAL_DB_URL is set; never part of the build.
import type { Plugin } from 'vite';
import pg from 'pg';

const RPCS: Record<string, { sql: string; args: string[]; set?: boolean }> = {
  rsvp_public_settings: { sql: 'select public.rsvp_public_settings() as r', args: [] },
  rsvp_search: { sql: 'select * from public.rsvp_search(full_name => $1)', args: ['full_name'], set: true },
  rsvp_get_party: { sql: 'select public.rsvp_get_party(party_id => $1::uuid) as r', args: ['party_id'] },
  rsvp_submit: { sql: 'select public.rsvp_submit(party_id => $1::uuid, payload => $2::jsonb) as r', args: ['party_id', 'payload'] },
};

export function localApi(): Plugin {
  return {
    name: 'nd-local-api',
    apply: 'serve',
    configureServer(server) {
      const url = process.env.LOCAL_DB_URL;
      if (!url) return;
      const pool = new pg.Pool({ connectionString: url, max: 4 });
      const latency = Number(process.env.LOCAL_API_LATENCY ?? 250);
      server.config.logger.info(`  ➜  local RPC API → ${url.replace(/\?.*/, '')} (as anon, ${latency}ms latency)`);

      server.middlewares.use('/rest/v1/rpc', async (req, res) => {
        const fn = (req.url ?? '').replace(/^\//, '').split('?')[0];
        const spec = RPCS[fn];
        const send = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(status === 204 ? undefined : JSON.stringify(body));
        };
        // CORS like Supabase, so a page on another origin (Squarespace) can call it.
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'apikey, authorization, content-type');
        if (req.method === 'OPTIONS') return send(204, null);
        if (req.method !== 'POST' || !spec) return send(404, { message: 'not found' });

        let raw = '';
        for await (const chunk of req) raw += chunk;
        let body: Record<string, unknown> = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { message: 'bad json' }); }

        await new Promise((r) => setTimeout(r, latency));
        const client = await pool.connect();
        try {
          await client.query('begin');
          await client.query('set local role anon');
          await client.query(`set local request.jwt.claims = '{"role":"anon"}'`);
          const params = spec.args.map((a) => (a === 'payload' ? JSON.stringify(body[a]) : body[a] ?? null));
          const result = await client.query(spec.sql, params);
          await client.query('commit');
          send(200, spec.set ? result.rows : result.rows[0]?.r ?? null);
        } catch (e) {
          await client.query('rollback').catch(() => {});
          const err = e as { code?: string; message?: string; detail?: string };
          // Same error shape PostgREST returns.
          send(err.code === '42501' ? 401 : 400, { code: err.code, message: err.message, details: err.detail ?? null, hint: null });
        } finally {
          client.release();
        }
      });
    },
  };
}
