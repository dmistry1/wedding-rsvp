# Nikhita & Deep: Wedding RSVP

A custom RSVP system with three parts:

- **Guest widget**: embedded in the Squarespace site (phase 2).
- **Admin UI**: hosted on GitHub Pages (phase 3).
- **Supabase**: Postgres, Auth and Edge Functions, behind both of them.

> Status: **All five phases built.** Before going live, work through the [go-live checklist](#go-live-checklist). The security checklist is in [SECURITY.md](SECURITY.md).

## Layout

```
supabase/
  migrations/              schema, security (RLS/grants), public RPCs
  seed.sql                 DUMMY data (28 parties, 73 guests, 7 events)
  tests/security_test.sql  security + RPC tests (runs in a rolled-back transaction)
  tests/local/             stub that lets tests run on plain Postgres
  config.jsonc             Supabase CLI config (sign-ups disabled)
admin/                     admin SPA (React) → dist/, served at /admin on GitHub Pages
  src/pages/               Dashboard, Guests, Events, Questions, Settings
  dev/local-backend.ts     dev-only: runs PostgREST locally + issues local admin tokens
  e2e/                     Playwright tests
widget/                    guest RSVP widget → dist/rsvp.js (one file, ~11 KB gzipped)
  src/                     app.ts (flow), logic.ts (rules), questions.ts, api.ts, styles.css
  index.html               dev page imitating Squarespace, with hostile CSS
  dev/local-api.ts         dev-only stand-in for Supabase's RPC endpoint
  e2e/                     Playwright tests
supabase/functions/
  process-outbox/          edge function that sends queued email through Resend
  _shared/email.ts         email templates (shared with the admin previews)
scripts/
  dev-db.sh                persistent local Postgres with migrations + dummy seed
  test-db-local.sh         run migrations + seed + tests on a throwaway local Postgres
  test-email-local.sh      test the email function against a fake Resend
  check-build.sh           fail if any build contains secrets or dev-only code
site/                      root page + robots.txt for GitHub Pages
.github/workflows/         ci, deploy, outbox (email cron), keepalive, backup
```

## Phase 1: apply the database to your Supabase project

Prerequisites (already installed on this Mac via Homebrew): `supabase` CLI, `postgresql@17` (for `psql`).
`postgresql@17` is keg-only, so add it to your PATH once:

```sh
echo 'export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc
```

1. **Create the project** at <https://supabase.com/dashboard>: free plan, any region close to your guests (e.g. `us-west-1`). Save the database password.
2. **Link the CLI** (run from this repo):
   ```sh
   supabase login
   supabase link --project-ref <your-project-ref>   # ref = the id in the dashboard URL
   ```
3. **Push the migrations and the dummy seed data:**
   ```sh
   supabase db push --remote --dry-run              # shows the 3 migrations it will apply
   supabase db push --remote --include-seed
   ```
   Re-seed later (dummy data only) with `psql "$SUPABASE_DB_URL" -f supabase/seed.sql`.
   The seed refuses to run once real (non-`seed-`) parties exist.
4. **Run the security tests against the real project.** They roll back, so no data changes.
   Get the connection string from Dashboard → **Connect** → *Session pooler* (paste in your DB password):
   ```sh
   export SUPABASE_DB_URL='postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres'
   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/security_test.sql
   ```
   Expect `PASS 1` … `PASS 10` and `ALL TESTS PASSED`.
5. **Lint:**
   ```sh
   supabase db lint --remote --schema public,private --level warning
   ```
   Then open Dashboard → **Advisors → Security Advisor** and **Performance Advisor**. Both should be clean.
6. **Auth settings** (Dashboard → Authentication):
   - *Sign In / Providers* → turn **off** "Allow new users to sign up". Leave the Email provider on (it handles passwords).
   - *URL Configuration* → Site URL: `https://dmistry1.github.io/wedding-rsvp/admin/` (used in password-recovery emails).
7. **Shared admin login.** The admin page asks only for a password. Behind it is one shared account:
   - Create it under Authentication → Users → **Add user → Create new user**, with the email, the password, and "Auto Confirm User" ticked. Use a Gmail "+" alias you own, e.g. `you+rsvp-admin@gmail.com`, so recovery emails reach you.
   - Add that email to the admins list (SQL editor):
     ```sql
     insert into public.admins (email) values ('you+rsvp-admin@gmail.com');
     delete from public.admins where email like 'admin_@example.com';
     ```
   - Set the GitHub repository variable `ADMIN_LOGIN_EMAIL` to the same email. It's the account's username, not a secret, and it ends up in the admin page.
   - To change the password: Authentication → Users → the account → **Send password recovery**.

### Run the tests locally (no Docker)

```sh
scripts/test-db-local.sh
```

This spins up a temporary Postgres, applies the migrations, the seed and the tests, then deletes it.

## How the database is secured

| Role | Can do |
|---|---|
| `anon` (public widget key) | **No table access.** Only `rsvp_public_settings`, `rsvp_search`, `rsvp_get_party`, `rsvp_submit`, `keepalive_ping`. |
| `authenticated` | Table access, but every row is gated by RLS policies requiring `is_admin()` (email in `admins`). Non-admins see nothing. |
| `service_role` | Bypasses RLS. Only for the backup script and edge functions; never in the browser. |

The public RPCs are `SECURITY DEFINER` with `search_path = ''` and validate every input.
For example, a submitted guest/event must belong to that party, statuses and select values must be valid, text is length-capped, required questions must be answered, and the deadline and open toggle are enforced.
Errors come back with a stable code (`RSVP_CLOSED`, `INCOMPLETE`, `REQUIRED_MISSING`, …) for the widget to translate.

## Phase 2: guest widget

### Run it locally

You can run it against a local database (no Supabase account needed):

```sh
npm install
scripts/dev-db.sh                     # prints LOCAL_DB_URL=...
LOCAL_DB_URL='<printed url>' npm run dev:widget
# open http://localhost:5173   (scripts/dev-db.sh --reset restores the dummy data)
```

Or against your hosted project: copy `widget/.env.example` to `widget/.env.local`, fill in the URL and anon key, then run `npm run dev:widget`.

Try these dummy guests:

| Guest | What it shows |
|---|---|
| `Rajesh Patel` | Pending; unnamed plus-one; Ceremony + Reception only |
| `Raj Patel` | Already responded (pre-filled) |
| `Linh Nguyen` | No email on file (asks for one) |
| `Sanjay Mehta` | Big family, all 7 events |
| `Priya Shaw` | Typo tolerance |

Test link-in-email: `http://localhost:5173/#rsvp=<party id>`.

### Tests

```sh
cd widget && npx playwright test   # 13 browser tests (own throwaway DB on port 54323)
```

### Build

```sh
VITE_SUPABASE_URL=https://<ref>.supabase.co VITE_SUPABASE_ANON_KEY=<anon key> npm run build:widget
# → widget/dist/rsvp.js
```

The deploy workflow (phase 5) builds this and publishes it at `https://<user>.github.io/<repo>/widget/rsvp.js`.

### Squarespace Code Block (paste once)

On the RSVP page: **Edit → add block → Code**. Set it to *HTML*, untick "Display Source", and paste:

```html
<div id="nd-rsvp"></div>
<script src="https://dmistry1.github.io/wedding-rsvp/widget/rsvp.js" defer></script>
<link href="https://fonts.googleapis.com/css2?family=Pinyon+Script&display=swap" rel="stylesheet">
<style>
  /* Matches the Squarespace site: Almarai text, Pinyon Script titles,
     cream/taupe palette, deep-green accent. */
  #nd-rsvp {
    --nd-font-body: "Almarai", Arial, sans-serif;
    --nd-font-heading: "Almarai", Arial, sans-serif;
    --nd-font-display: "Pinyon Script", cursive;
    --nd-display-size: clamp(36px, 8vw, 56px);
    --nd-color-display: #30231e;
    --nd-heading-weight: 700;
    --nd-heading-size: 22px;
    --nd-color-heading: #284d47;
    --nd-color-primary: #284d47;
    --nd-color-on-primary: #ffffff;
    --nd-color-text: #36302a;
    --nd-color-muted: #5f574e;
    --nd-color-surface: #ece4da;
    --nd-color-border: #d8cbbb;
    --nd-color-field: #f6f3ec;
    --nd-color-field-border: #8c7864;
    --nd-radius: 18px;
    --nd-radius-button: 18px;
    --nd-radius-field: 10px;
    scroll-margin-top: 110px;      /* keeps the form clear of the sticky header */
  }
</style>
```

Preview this theme locally at `http://localhost:5173/theme-preview.html` (run `npm run dev:widget`).

Theme variables:

| Variable | Default |
|---|---|
| `--nd-font-heading` | Georgia |
| `--nd-font-body` | system sans |
| `--nd-color-primary` | `#6b2737` |
| `--nd-color-on-primary` | `#fff` |
| `--nd-color-bg` | transparent |
| `--nd-color-surface` | `#fff` |
| `--nd-color-text` | `#2b2523` |
| `--nd-color-muted` | `#6f6763` |
| `--nd-color-border` | `#e7ded6` |
| `--nd-color-error` | `#b3261e` |
| `--nd-radius` | `12px` |
| `--nd-max-width` | `680px` |
| `--nd-font-display` | the heading font (used only for the big title) |
| `--nd-display-size` | `clamp(28px, 6vw, 38px)` |
| `--nd-color-display` | the heading colour (big title) |
| `--nd-color-heading` | the text colour (event names, section headings) |
| `--nd-heading-weight` | `400` |
| `--nd-heading-size` | `26px` (event names) |
| `--nd-radius-button` | `999px` (buttons and RSVP choices) |
| `--nd-radius-field` | 60% of `--nd-radius` (text inputs) |
| `--nd-color-field` | the surface colour (input fill) |
| `--nd-color-field-border` | the border colour (inputs and RSVP choices) |

Attributes on the div override these: `data-primary`, `data-on-primary`, `data-bg`, `data-surface`, `data-text`, `data-muted`, `data-border`, `data-radius`, `data-max-width`, `data-font-heading`, `data-font-body`, `data-font-display`, `data-display-size`, `data-display`, `data-heading`, `data-heading-weight`, `data-heading-size`, `data-radius-button`, `data-radius-field`, `data-field`, `data-field-border`.
For example, `<div id="nd-rsvp" data-primary="#1f4e5f"></div>`.

Set **Settings → `rsvp_page_url`** to this page's URL so email links come back to it.

## Phase 3: admin UI

Screens:
- **Dashboard:** RSVP tracker with live updates.
- **Guests:** search, filters, inline editing, invitation/RSVP grid, follow-up list, CSV import/export.
- **Events.**
- **Questions:** with a live preview.
- **Settings:** including the admins list.

### Run it locally

Against the local database (no Supabase account or email needed):

```sh
brew install postgrest          # once
scripts/dev-db.sh               # prints LOCAL_DB_URL=...
LOCAL_DB_URL='<printed url>' npm run dev:admin
# open the printed URL, sign in as admin1@example.com (no email is sent locally)
```

Locally, the dev server runs PostgREST (the same API server Supabase uses) against your local database and hands out locally signed admin tokens.
All reads and writes still go through the real RLS policies.
Realtime isn't available locally, so the dashboard polls every 30 seconds instead.

Against your hosted project (real password login): copy `admin/.env.example` to `admin/.env.local`, fill it in, then run `npm run dev:admin`.

### Tests

```sh
cd admin && npx playwright test     # 10 browser tests on a throwaway DB
```

### CSV import format

One row per guest. Download the template from **Guests → Import CSV**.

| Column | Notes |
|---|---|
| `party_key` * | Stable id for the party, e.g. `shah-family`. Rows with the same key form one party. |
| `party_label` * | Required the first time a party appears. |
| `side` | `bride` / `groom` / `both` |
| `tags` | Separated by `;` |
| `party_email`, `notes` | Optional |
| `guest_key` | Optional stable id; defaults to `party_key:first-last` |
| `first_name` *, `last_name`, `email`, `phone` | |
| `is_child` | `yes` / `no` |
| `plus_one` | `yes` adds an unnamed plus-one invited to the same events |
| `events` | `all` or event slugs separated by `;` |

How an import behaves:
- Every import shows a **preview first**, and nothing is saved until you click Import.
- Any error means nothing is imported.
- Re-importing updates existing parties and guests, matched by their keys.
- Blank cells leave existing values unchanged.
- Guests missing from the file are never deleted.
- Invitations that already have a response are never removed.

### Safety rails

- A question that has answers can't be deleted or have its type changed. You're offered "deactivate" instead.
- An event with responses can't be deleted. Hide it instead.
- The last admin can't be removed.
- RSVPs you enter on a guest's behalf are logged as `admin_edit`, with your email.

## Phase 4: email (Resend)

How it works:
- **Confirmations.** When a guest submits or updates their RSVP and their party has an email, `rsvp_submit` queues one confirmation for that party. Several quick edits produce one email, which is written when it's sent, so it always shows the latest answers. The widget then nudges the `process-outbox` function so the email goes out within seconds.
- **Bulk emails** are composed in **Admin → Email**. Each message is personalised, and the whole campaign is queued in one step.
- **`process-outbox`** sends the queue through Resend. A GitHub Actions cron (added in phase 5) runs it every 30 minutes, and you can also click **Send queued now**.
- **Daily budget.** The free plan allows 100 emails a day. The sender counts what's already gone out today and keeps a reserve (20 by default) that bulk emails can't use, so late RSVPs still get their confirmations. Anything over the limit simply waits for tomorrow. If Resend replies "quota exceeded", the rest of the batch goes back in the queue.
- **Retries.** Temporary errors are retried up to 3 times. Permanent ones, like a bad address, are marked failed; the Log tab shows why, and each failed campaign has a **Retry failed** button.

Who can trigger sending (`supabase/functions/process-outbox/handler.ts`):

| Caller | How it's recognised | Can send |
|---|---|---|
| GitHub Actions cron | `x-outbox-secret` header matches the `OUTBOX_SECRET` secret | everything queued |
| Signed-in admin | their login token passes `is_admin()` | everything queued |
| Anyone else (the widget) | nothing; at most once per 10 seconds | only confirmations already queued by `rsvp_submit` |

The Resend key and the service role key exist only as Supabase function secrets. They're never in the repo or in either frontend build.

### Set up (one time)

1. **Resend.** Create a free account at resend.com, then go to *Domains → Add domain* and add the DNS records it shows. Use a subdomain such as `mail.yourdomain.com` if you like. Once the domain is verified, *API Keys → Create*, with "Sending access" only.
2. **Function secrets.** Use a long random value for `OUTBOX_SECRET`; you'll put the same value in GitHub in phase 5.
   ```sh
   supabase secrets set RESEND_API_KEY=re_xxx OUTBOX_SECRET=$(openssl rand -hex 32)
   ```
3. **Deploy the function.** The gateway JWT check is off for this function in `supabase/config.jsonc`, because the function checks callers itself.
   ```sh
   supabase db push                        # applies migration 0005
   supabase functions deploy process-outbox
   ```
4. **Admin → Email → Setup.** Set the **From address** on your verified domain, then save.
5. Use **Compose → Send me a test** to check what arrives in your inbox.

### Run and test locally

`LOCAL_DB_URL=… npm run dev:admin` runs the real function code in the dev server. Instead of Resend there's a **mail catcher**: open the "Local mail catcher" button, or `/dev/mail`, to read what would have been sent. Nothing leaves your machine. Set a From address in Setup first; any value works locally.

```sh
brew install deno          # once
npm run test:email         # the function against a throwaway DB + fake Resend (6 scenarios)
npm run test:db            # now includes the outbox budget rules (test 13)
```

## Phase 5: deploy and operations

### Workflows

| Workflow | When | What it does | Needs |
|---|---|---|---|
| **CI** (`ci.yml`) | every push and PR | Type-checks everything and runs all tests (database, email function, widget and admin browser tests) on throwaway databases. Builds both apps and fails if any secret or dev-only code is in the output. | nothing |
| **Deploy** (`deploy.yml`) | push to `main`, or run it by hand | Builds and publishes `…/widget/rsvp.js` and `…/admin/` to GitHub Pages. Refuses to build with anything other than the publishable key. | variables `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` |
| **Send queued emails** (`outbox.yml`) | every 30 min | Calls `process-outbox` to send bulk emails and any confirmations still waiting. | variable `SUPABASE_URL`, secret `OUTBOX_SECRET` |
| **Keepalive** (`keepalive.yml`) | every 2 days | Pings the database so the free project isn't paused after 7 quiet days. Re-enables the scheduled workflows, which GitHub switches off in public repos after 60 days without commits. | variables above |
| **Nightly backup** (`backup.yml`) | daily, ~2:40 AM Los Cabos | `pg_dump` of the data, encrypted with AES-256, kept as a workflow artifact for 30 days. | secrets `SUPABASE_DB_URL`, `BACKUP_PASSPHRASE` |

Each scheduled workflow skips quietly until its settings exist. GitHub may start scheduled runs a few minutes late.

**Repository settings** (GitHub → Settings → Secrets and variables → Actions):
- **Variables** (public by design): `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`.
- **Secrets:**
  - `OUTBOX_SECRET`: the same value as the Supabase function secret.
  - `SUPABASE_DB_URL`: the **session pooler** connection string. GitHub's runners can't reach the direct `db.<ref>.supabase.co` address, which is IPv6-only.
  - `BACKUP_PASSPHRASE`: keep a copy in your password manager. Without it, backups can't be opened.
- **Pages:** Settings → Pages → Source: **GitHub Actions**.

### Backups: download and restore

1. Go to **Actions → Nightly backup**, open a run, and download the `rsvp-backup-YYYY-MM-DD` artifact (a zip).
2. Decrypt it:
   ```sh
   unzip rsvp-backup-*.zip
   gpg --decrypt rsvp-*.dump.gpg > rsvp.dump     # asks for BACKUP_PASSPHRASE
   pg_restore --list rsvp.dump | grep 'TABLE DATA'   # look inside
   ```
3. Restore into a **new, empty** Supabase project. Never restore over the live one: make a new project, check it, then switch the widget and admin to it.
   ```sh
   psql "$NEW_DB_URL" -c "create extension if not exists pg_trgm with schema extensions; create extension if not exists unaccent with schema extensions;"
   pg_restore --no-owner -d "$NEW_DB_URL" rsvp.dump
   ```
   `schema "public" already exists` is expected and harmless.
4. Re-create the shared admin login in the new project (logins aren't part of the backup), and redeploy the `process-outbox` function and its secrets.

To pull a single table back out instead, for example after a bad import, restore into a scratch project and copy the rows you need.

## Go-live checklist

**Supabase:**
- [ ] Authentication → Sign In / Providers: "Allow new users to sign up" is **off**.
- [ ] Authentication → URL Configuration: Site URL and Redirect URLs set to `https://dmistry1.github.io/wedding-rsvp/admin/`.
- [ ] Authentication → SMTP: custom SMTP through Resend. The built-in sender allows only about 2 emails an hour.
- [ ] The shared admin account exists under Authentication → Users, is listed in Admin → Settings, and matches the `ADMIN_LOGIN_EMAIL` variable.
- [ ] Database → Advisors → Security shows no errors.
- [ ] `supabase secrets set RESEND_API_KEY=… OUTBOX_SECRET=…`, then `supabase functions deploy process-outbox --use-api`.

**GitHub:**
- [ ] Variables and secrets above are set, and Pages source is "GitHub Actions".
- [ ] Actions → each workflow → **Run workflow** once by hand, and check it's green.
- [ ] `BACKUP_PASSPHRASE` is saved in a password manager. Test it on one downloaded backup.

**Admin:**
- [ ] Email → Setup: From address on your verified Resend domain. **Send me a test** arrives.
- [ ] Settings: real contact email, RSVP page URL, and deadline.
- [ ] Events and questions reviewed.
- [ ] **Dummy data removed** (below), then the real guest list imported.

**Squarespace:**
- [ ] The Code Block snippet is on the RSVP page. Test on a phone: search, RSVP, and check the confirmation email arrives with a working "View or update" link.

### Removing the dummy data before importing real guests

This keeps your events, questions and settings, and deletes only the seeded parties and guests (and their RSVPs, answers and queued emails):
```sql
delete from public.email_outbox where party_id in (select id from public.parties where external_key like 'seed-%');
delete from public.activity_log where party_id in (select id from public.parties where external_key like 'seed-%');
delete from public.parties where external_key like 'seed-%';   -- cascades to guests, invitations, responses, answers
```
Run it in the Supabase SQL editor, then import your CSV from Admin → Guests.
