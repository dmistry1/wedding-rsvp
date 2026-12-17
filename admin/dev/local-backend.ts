// DEV ONLY. Runs PostgREST (the API server Supabase itself uses) against the
// local database from scripts/dev-db.sh, proxies it at /rest/v1 like
// Supabase, and serves locally-signed JWTs at /dev/token so the admin UI can
// be used without Supabase Auth. Active only when LOCAL_DB_URL is set, only
// in `vite` dev mode, and never part of the build.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Plugin } from 'vite';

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
    },
  };
}
