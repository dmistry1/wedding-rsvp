# Nikhita & Deep: Wedding RSVP

A custom RSVP system with three parts:

- **Guest widget**: embedded in the Squarespace site (phase 2).
- **Admin UI**: hosted on GitHub Pages (phase 3).
- **Supabase**: Postgres, Auth and Edge Functions, behind both of them.

> Status: **Phases 1 (database) and 2 (guest widget) complete.** Later phases will extend this README.

## Layout

```
supabase/
  migrations/              schema, security (RLS/grants), public RPCs
  seed.sql                 DUMMY data (28 parties, 73 guests, 7 events)
  tests/security_test.sql  security + RPC tests (runs in a rolled-back transaction)
  tests/local/             stub that lets tests run on plain Postgres
  config.jsonc             Supabase CLI config (sign-ups disabled)
widget/                    guest RSVP widget → dist/rsvp.js (one file, ~11 KB gzipped)
  src/                     app.ts (flow), logic.ts (rules), questions.ts, api.ts, styles.css
  index.html               dev page imitating Squarespace, with hostile CSS
  dev/local-api.ts         dev-only stand-in for Supabase's RPC endpoint
  e2e/                     Playwright tests
scripts/
  dev-db.sh                persistent local Postgres with migrations + dummy seed
  test-db-local.sh         run migrations + seed + tests on a throwaway local Postgres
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
   - *Sign In / Providers* → turn **off** "Allow new users to sign up". Admins are added by invitation (step 7).
   - *URL Configuration* → set Site URL / Redirect URLs to your GitHub Pages admin URL (set this in phase 3).
7. **Admins:** the seed adds `admin1@example.com` / `admin2@example.com` as placeholders. In the SQL editor:
   ```sql
   insert into public.admins (email) values ('you@example.com'), ('partner@example.com');
   delete from public.admins where email like 'admin_@example.com';
   ```
   Because sign-ups are off, also create each of you as a user: Authentication → Users → **Invite user**.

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
<script src="https://<user>.github.io/<repo>/widget/rsvp.js" defer></script>
<style>
  /* Optional: match your site. Use any fonts your Squarespace site already loads. */
  #nd-rsvp {
    --nd-color-primary: #6b2737;
    --nd-font-heading: "Cormorant Garamond", Georgia, serif;
    --nd-font-body: inherit;
    scroll-margin-top: 100px;      /* keeps the form clear of a sticky header */
  }
</style>
```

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

Attributes on the div override these: `data-primary`, `data-on-primary`, `data-bg`, `data-surface`, `data-text`, `data-muted`, `data-border`, `data-radius`, `data-max-width`, `data-font-heading`, `data-font-body`.
For example, `<div id="nd-rsvp" data-primary="#1f4e5f"></div>`.

Set **Settings → `rsvp_page_url`** to this page's URL so email links come back to it.
