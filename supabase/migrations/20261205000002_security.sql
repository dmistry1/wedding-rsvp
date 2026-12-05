-- =============================================================================
-- 0002 — Security: grants, RLS, admin policies.
--
-- Model:
--   anon           -> no table access at all. Only EXECUTE on the whitelisted
--                     rsvp_* / keepalive RPCs (granted in 0003).
--   authenticated  -> table privileges, but every row is gated by RLS policies
--                     that require public.is_admin(). A signed-in non-admin
--                     sees and changes nothing.
--   service_role   -> bypasses RLS (backup script / edge functions only; the
--                     key never ships to a browser).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Table grants.
-- Supabase grants ALL on public tables to anon and authenticated by default.
-- Strip that, then give authenticated plain DML (RLS still decides per row).
-- -----------------------------------------------------------------------------
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant all on all tables    in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- Same for anything created later by migrations (run as `postgres`), so a
-- future table can't silently become readable by anon.
alter default privileges in schema public revoke all on tables    from anon;
alter default privileges in schema public revoke all on sequences from anon;

-- -----------------------------------------------------------------------------
-- 2. Function grants.
-- Postgres grants EXECUTE to PUBLIC on every new function, and Supabase also
-- grants it to anon/authenticated. Revoke everything; 0003 re-grants the
-- handful of public RPCs explicitly.
-- -----------------------------------------------------------------------------
revoke execute on all functions in schema public from public, anon, authenticated;
-- The PUBLIC default is global, and a schema-scoped ALTER DEFAULT PRIVILEGES
-- can only add to global defaults, never remove them, so this one is global.
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from anon, authenticated;

-- normalize_name is a pure helper used by the guests.search_name generated
-- column; admins insert/update guests, so they need to be able to evaluate it.
grant execute on function public.normalize_name(text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. is_admin(): the single gate for every admin RLS policy.
--
-- SECURITY DEFINER: it must read public.admins, which is itself RLS-protected;
--   without definer rights the check would recurse into its own policy.
-- SET search_path = '': stops a caller from shadowing `admins` or `auth.jwt`
--   with objects in a schema they control.
-- STABLE: lets Postgres evaluate it once per statement instead of per row
--   (policies also wrap it in a sub-select for the same reason).
-- The email comes from the signed JWT, which the client cannot forge.
-- -----------------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.admins a
    where a.email = lower(auth.jwt() ->> 'email')
      -- Only a real signed-in user token counts (not the anon key's JWT).
      and auth.jwt() ->> 'role' = 'authenticated'
  );
$$;
revoke execute on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- -----------------------------------------------------------------------------
-- 4. RLS on every table + one admin-only policy each.
-- No policy targets anon, so even if a grant slipped through, RLS returns
-- zero rows / rejects writes for anon.
-- -----------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'settings', 'admins', 'parties', 'guests', 'events', 'invitations',
    'responses', 'questions', 'answers', 'email_campaigns', 'email_outbox',
    'activity_log', 'keepalive'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy admin_all on public.%I for all to authenticated
         using ((select public.is_admin()))
         with check ((select public.is_admin()))', t);
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- 5. Don't let the admin UI lock everyone out by deleting the last admin.
-- (Recovery would still be possible from the Supabase SQL editor.)
-- -----------------------------------------------------------------------------
create or replace function public.admins_keep_one()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.admins) then
    raise exception 'cannot remove the last admin';
  end if;
  return null;
end;
$$;
revoke execute on function public.admins_keep_one() from public, anon, authenticated;
create trigger admins_keep_one after delete on public.admins
  for each statement execute function public.admins_keep_one();

-- -----------------------------------------------------------------------------
-- 6. Realtime for the admin dashboard. Realtime applies RLS, so only admins
-- receive these change events. Guarded so this also runs on plain Postgres.
-- -----------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.responses, public.activity_log;
  end if;
end;
$$;
