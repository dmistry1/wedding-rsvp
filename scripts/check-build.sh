#!/usr/bin/env bash
# Fails if built output contains anything that must never ship to a browser:
# secret/service keys, the Resend key, the outbox secret, or dev-only code.
# Usage: scripts/check-build.sh <dir>...
set -euo pipefail
patterns=(
  'sb_secret_[A-Za-z0-9_-]{16,}'      # Supabase secret key (the bare prefix appears in supabase-js)
  'service_role'                       # service-role key / role name
  're_[A-Za-z0-9]{8,}_[A-Za-z0-9]{8,}' # Resend API key
  'RESEND_API_KEY'
  'OUTBOX_SECRET'
  'SUPABASE_DB_URL'
  'local-dev-only-secret'              # dev JWT secret
  '/dev/token'                         # dev sign-in endpoint
  'claim_outbox'                       # service-role-only RPC
)
bad=0
for p in "${patterns[@]}"; do
  if hits=$(grep -rlE -- "$p" "$@" 2>/dev/null); then
    echo "LEAK: /$p/ found in:"; echo "$hits" | sed 's/^/  /'; bad=1
  fi
done
# Any JWT in the output must be an anon key, never service_role.
while read -r jwt; do
  payload=$(echo "$jwt" | cut -d. -f2 | tr '_-' '/+'); while [ $(( ${#payload} % 4 )) -ne 0 ]; do payload="$payload="; done
  role=$(echo "$payload" | base64 -d 2>/dev/null | grep -o '"role":"[^"]*"' || true)
  [ -z "$role" ] || [ "$role" = '"role":"anon"' ] || { echo "LEAK: JWT with $role"; bad=1; }
done < <(grep -rhoE 'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+' "$@" 2>/dev/null | sort -u)
[ $bad = 0 ] && echo "check-build: no secrets or dev code in $*"
exit $bad
