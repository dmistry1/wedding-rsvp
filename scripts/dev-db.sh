#!/usr/bin/env bash
# Local Postgres with the migrations + dummy seed, for developing the widget
# and admin UI without touching the hosted project. No Docker needed.
#   scripts/dev-db.sh          start (creating it on first run)
#   scripts/dev-db.sh --reset  wipe and re-create from migrations + seed
#   scripts/dev-db.sh --stop   stop it
# Then run the widget with LOCAL_DB_URL (printed below) — see widget/README.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="${PG_BIN:-$(brew --prefix postgresql@17)/bin}:$PATH"
DIR="${LOCALDB_DIR:-$PWD/.localdb}"; PORT="${PORT:-54322}"
PSQL=(psql -h "$DIR" -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -q)

running() { pg_ctl -D "$DIR/pg" status >/dev/null 2>&1; }

if [[ "${1:-}" == "--stop" ]]; then running && pg_ctl -D "$DIR/pg" stop -m fast >/dev/null; echo "stopped"; exit 0; fi
if [[ "${1:-}" == "--reset" ]]; then running && pg_ctl -D "$DIR/pg" stop -m fast >/dev/null; rm -rf "$DIR"; fi

if [[ ! -d "$DIR/pg" ]]; then
  mkdir -p "$DIR"
  initdb -U postgres -A trust -D "$DIR/pg" >/dev/null
  pg_ctl -D "$DIR/pg" -o "-p $PORT -k $DIR -c listen_addresses=''" -l "$DIR/pg.log" -w start >/dev/null
  "${PSQL[@]}" -d postgres -c 'create database rsvp'
  "${PSQL[@]}" -d rsvp -f supabase/tests/local/supabase_stub.sql
  for f in supabase/migrations/*.sql; do "${PSQL[@]}" -d rsvp -f "$f"; done
  "${PSQL[@]}" -d rsvp --single-transaction -f supabase/seed.sql 2>&1 | grep -v NOTICE || true
  echo "created local db with dummy seed"
elif ! running; then
  pg_ctl -D "$DIR/pg" -o "-p $PORT -k $DIR -c listen_addresses=''" -l "$DIR/pg.log" -w start >/dev/null
fi
echo "LOCAL_DB_URL=postgresql://postgres@/rsvp?host=$DIR&port=$PORT"
