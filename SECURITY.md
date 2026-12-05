# Security checklist

Each requirement, where it's enforced, and how it's verified. "Test N" refers
to `supabase/tests/security_test.sql`, which runs in CI on every push and can be
run against the live project (it rolls back):

```sh
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/security_test.sql
```

## Database access

| Requirement | Enforced in | Verified by |
|---|---|---|
| RLS enabled on every table | `0002_security.sql` | Test 1 (catalog check: any table without RLS fails) |
| Zero policies for `anon`; `anon` has no table grants | `0002_security.sql` revokes all | Test 1 (catalog), Test 2 (anon select/insert on every table is denied) |
| Non-admin signed-in users see nothing and can't write | `admin_all` policies require `is_admin()` | Test 8 |
| `is_admin()` = email in `admins` **and** an authenticated session; not callable by anon | `0002_security.sql` (commented) | Tests 9, 10 |
| The last admin can't be removed | `admins_keep_one` trigger | Test 9 |
| Admin RPCs (`admin_dashboard`, `admin_guest_list`, `admin_import`, email RPCs) refuse non-admins | `is_admin()` check in each, plus RLS | Tests 11, 13 |

## The public widget's access

| Requirement | Enforced in | Verified by |
|---|---|---|
| Widget may call only the whitelisted RPCs: `rsvp_public_settings`, `rsvp_search`, `rsvp_get_party`, `rsvp_submit`, `keepalive_ping` | `0003_public_rpc.sql`: `REVOKE … FROM PUBLIC`, explicit `GRANT … TO anon` | Test 1 fails if anon can execute any other function |
| Every `SECURITY DEFINER` function pins `search_path = ''` | all migrations | Test 1 (catalog) |
| Search: at least 2 words and 4 letters, at most 3 results, no PII (party label, first name, last initial only) | `rsvp_search` | Test 3 |
| `rsvp_get_party` returns no emails or phones (only a masked hint like `r***@gmail.com`) | `rsvp_get_party` | Test 4 |
| Nobody can submit for a guest or event outside the party; everything is validated server-side (statuses, option values, lengths, dates, required questions, completeness) | `rsvp_submit` + `private.normalize_answer` | Test 5 |
| Submissions can't overwrite a stored email; at most one confirmation queued per party | `rsvp_submit` | Test 6 |
| The closed toggle and deadline are enforced in the database, not just the UI | `private.rsvp_window_open()` | Test 7 |
| Submit rate limit: 30 per party per hour | `rsvp_submit` | Test 6 |

## Email and edge functions

| Requirement | Enforced in | Verified by |
|---|---|---|
| Edge function checks its caller: cron shared secret (constant-time compare) or admin token; anyone else may only send confirmations that are **already queued**, at most once per 10 s | `process-outbox/handler.ts`, `outbox_public_tick()` | `npm run test:email` (wrong secret and non-admin token are downgraded) |
| Only `service_role` can claim or finish outbox rows | grants in `0005_email.sql` | Test 13 (admins are refused too) |
| The daily send budget can't be overspent by overlapping runs | advisory lock in `claim_outbox` | Test 13 |
| Guest-entered text can't inject markup into emails | `_shared/email.ts` escapes everything before formatting; links limited to http(s)/mailto | review; admin e2e preview |

## Secrets

| Requirement | Enforced in | Verified by |
|---|---|---|
| The `service_role` / secret key and Resend key are never in frontend code, build output, or the repo | Keys live only in Supabase function secrets and GitHub secrets; `.env*` is gitignored | `scripts/check-build.sh` runs in CI and before every deploy (scans for secret-key patterns, service-role JWTs, the Resend key, dev-only code); the deploy refuses a non-publishable key |
| Dev-only code (local tokens, mail catcher) never ships | `apply: 'serve'` Vite plugins; `DEV_LOCAL` only in `vite` dev | `check-build.sh` |
| Backups of guest data aren't readable from this public repo | `backup.yml` encrypts with AES-256 (gpg) before upload; 30-day retention | rehearsed: an encrypted file can't be read without the passphrase; a decrypted one restores fully |

## Admin sign-in

| Requirement | Where |
|---|---|
| One shared admin account with a password, checked by Supabase Auth on the server (with rate limiting on failed attempts); sign-ups disabled | Supabase Auth settings + `enable_signup: false` in `config.jsonc`; the admin calls `signInWithPassword` with `VITE_ADMIN_LOGIN_EMAIL` (the account's username, not a secret) |
| **Known trade-off** (the owners' choice) | The shared password is short and guessable by anyone who knows the wedding details. It's the only thing protecting guests' contact details, so change it to something longer if the admin URL is ever shared beyond the couple. |
| Signed-in non-admins are signed straight out | `App.tsx` checks `is_admin()`; the database enforces it regardless (Test 8) |

## Periodic checks

- `supabase db lint --remote --schema public,private --level warning`: no errors. Seven cosmetic "text cast" warnings remain on literal defaults like `'{}'`.
- Dashboard → Database → **Advisors → Security**: check after every migration.
- Actions tab: CI green, and the backup and outbox runs green.
