#!/usr/bin/env bash
# Tests the process-outbox edge function locally: throwaway Postgres + PostgREST
# + a fake Resend server. No real email is sent. Needs: postgresql@17, postgrest, deno.
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="$PWD/.localdb-test-email"; PORT=54333; REST_PORT=54334
LOCALDB_DIR="$DIR" PORT=$PORT scripts/dev-db.sh --reset >/dev/null
SECRET=local-dev-only-secret-not-used-anywhere-real
CONF="$DIR/postgrest.conf"
cat > "$CONF" <<CONF
db-uri = "postgresql://authenticator@/rsvp?host=$DIR&port=$PORT"
db-schemas = "public"
db-anon-role = "anon"
jwt-secret = "$SECRET"
server-port = $REST_PORT
CONF
postgrest "$CONF" >"$DIR/postgrest.log" 2>&1 &
PGRST=$!
trap 'kill $PGRST 2>/dev/null; LOCALDB_DIR="$DIR" PORT=$PORT scripts/dev-db.sh --stop >/dev/null' EXIT
for _ in $(seq 50); do curl -sf "http://localhost:$REST_PORT/" >/dev/null && break; sleep 0.2; done
TEST_DB_URL="postgresql://postgres@/rsvp?host=$DIR&port=$PORT" REST_URL="http://localhost:$REST_PORT" JWT_SECRET="$SECRET" \
  deno test --allow-net --allow-env --allow-run=psql --allow-read supabase/functions/
