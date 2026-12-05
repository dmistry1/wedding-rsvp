// DEV ONLY. Runs PostgREST (the API server Supabase itself uses) against the
// local database from scripts/dev-db.sh, proxies it at /rest/v1 like
// Supabase, and serves locally-signed JWTs at /dev/token so the admin UI can
// be used without Supabase Auth. It also runs the real process-outbox edge
// function code at /functions/v1/process-outbox, with a mail catcher at
// /dev/mail instead of Resend (nothing is ever really sent locally). Active only when LOCAL_DB_URL is set, only
// in `vite` dev mode, and never part of the build.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const readBody = (req: IncomingMessage) =>
  new Promise<string>((ok, fail) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => ok(b));
    req.on('error', fail);
  });

const JWT_SECRET = 'local-dev-only-secret-not-used-anywhere-real';
const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

export function signDevJwt(email: string, role = 'authenticated'): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ role, email, sub: '00000000-0000-0000-0000-000000000001', aud: 'authenticated', iat: now, exp: now + 3600 * 12 }));
  const sig = createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function localBackend(): Plugin {
  let proc: ChildProcess | undefined;
  return {
    name: 'nd-local-backend',
    apply: 'serve',
    config() {
      const dbUrl = process.env.LOCAL_DB_URL;
      if (!dbUrl) return;
      const port = Number(process.env.LOCAL_POSTGREST_PORT ?? 54324);
      return { server: { proxy: { '/rest/v1': { target: `http://127.0.0.1:${port}`, rewrite: (p: string) => p.replace(/^\/rest\/v1/, '') } } } };
    },
    configureServer(server) {
      const dbUrl = process.env.LOCAL_DB_URL;
      if (!dbUrl) return;
      const port = process.env.LOCAL_POSTGREST_PORT ?? '54324';
      const conf = path.join(os.tmpdir(), `nd-postgrest-${port}.conf`);
      fs.writeFileSync(conf, [
        `db-uri = "${dbUrl.replace('postgres@', 'authenticator@')}"`,
        `db-schemas = "public"`,
        `db-anon-role = "anon"`,
        `jwt-secret = "${JWT_SECRET}"`,
        `server-port = ${port}`,
        `db-max-rows = 1000`, // same cap as Supabase
      ].join('\n'));
      proc = spawn(process.env.POSTGREST_BIN ?? 'postgrest', [conf], { stdio: ['ignore', 'ignore', 'inherit'] });
      proc.on('error', (e) => server.config.logger.error(`postgrest failed to start: ${e.message} (brew install postgrest)`));
      server.httpServer?.once('close', () => proc?.kill());
      process.once('exit', () => proc?.kill());
      server.config.logger.info(`  ➜  local PostgREST on :${port} → ${dbUrl.replace(/\?.*/, '')}`);

      server.middlewares.use('/dev/token', (req, res) => {
        const email = new URL(req.url ?? '', 'http://x').searchParams.get('email') || 'admin1@example.com';
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ token: signDevJwt(email), email }));
      });

      // --- mail catcher (stands in for Resend) ---------------------------
      const mail: { at: string; body: Record<string, unknown> }[] = [];
      server.middlewares.use('/dev/mail', async (req, res) => {
        if (req.method === 'POST') {
          const body = JSON.parse(await readBody(req));
          mail.unshift({ at: new Date().toISOString(), body });
          server.config.logger.info(`  ✉  caught email to ${body.to}: ${body.subject}`);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ id: `local_${mail.length}` }));
          return;
        }
        const n = Number((req.url ?? '').replace(/^\/+/, ''));
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (req.url && req.url !== '/' && mail[n - 1]) {
          res.end(String(mail[n - 1].body.html));
          return;
        }
        const esc = (x: unknown) => String(x).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
        res.end(`<!doctype html><meta charset="utf-8"><title>Local mail</title><body style="font:14px system-ui;margin:24px">
          <h1>Caught emails (${mail.length})</h1><p>Nothing is really sent in local dev.</p><ol>${mail
            .map((m, i) => `<li><a href="/dev/mail/${i + 1}">${esc(m.body.subject)}</a> → ${esc(m.body.to)} <small>${m.at}</small></li>`)
            .join('')}</ol></body>`);
      });

      // --- the real edge function, run in-process -----------------------
      server.middlewares.use('/functions/v1/process-outbox', async (req, res) => {
        try {
          const { createHandler } = await server.ssrLoadModule(path.resolve(__dirname, '../../supabase/functions/process-outbox/handler.ts'));
          const addr = server.httpServer?.address();
          const self = `http://localhost:${typeof addr === 'object' && addr ? addr.port : 5173}`;
          const handler = createHandler({
            SUPABASE_URL: self,
            SUPABASE_SERVICE_ROLE_KEY: signDevJwt('service@local', 'service_role'),
            RESEND_API_KEY: 'local',
            REST_URL: `http://127.0.0.1:${port}`,
            RESEND_API_URL: `${self}/dev/mail`,
            SEND_DELAY_MS: '0',
          });
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
          const body = req.method === 'POST' ? await readBody(req) : undefined;
          const out: Response = await handler(new Request(`${self}${(req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url}`, { method: req.method, headers, body }));
          res.statusCode = out.status;
          out.headers.forEach((v, k) => res.setHeader(k, v));
          res.end(await out.text());
        } catch (e) {
          server.config.logger.error(`process-outbox: ${e}`);
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(e) }));
        }
      });
    },
  };
}
