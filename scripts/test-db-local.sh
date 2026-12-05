#!/usr/bin/env bash
# Runs migrations + seed + security tests against a throwaway local Postgres
# (no Docker needed). Requires: brew install postgresql@17
# Usage: scripts/test-db-local.sh
set -euo pipefail
cd "$(dirname "$0")/.."
PG_BIN="${PG_BIN:-$(brew --prefix postgresql@17)/bin}"
export PATH="$PG_BIN:$PATH"
DIR="$(mktemp -d)"
PORT="${PORT:-54329}"
trap 'pg_ctl -D "$DIR/pg" stop -m fast >/dev/null 2>&1 || true; rm -rf "$DIR"' EXIT

initdb -U postgres -A trust -D "$DIR/pg" >/dev/null
pg_ctl -D "$DIR/pg" -o "-p $PORT -k $DIR" -l "$DIR/pg.log" -w start >/dev/null
PSQL=(psql -h "$DIR" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -q)

"${PSQL[@]}" -f supabase/tests/local/supabase_stub.sql
for f in supabase/migrations/*.sql; do echo "migrate: $f"; "${PSQL[@]}" -f "$f"; done
echo "seed: supabase/seed.sql"; "${PSQL[@]}" --single-transaction -f supabase/seed.sql 2>&1 | grep -v NOTICE || true
"${PSQL[@]}" -f supabase/tests/security_test.sql 2>&1 | sed 's/^psql:[^ ]* NOTICE:  //' | grep -v '^$'
