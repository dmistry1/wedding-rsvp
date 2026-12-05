-- =============================================================================
-- 0005 — Email: settings, outbox claiming with a daily budget, campaigns.
--
-- Resend free tier: 100 emails/day (UTC). When the quota is hit Resend
-- returns 429 and does not queue, so we budget ourselves:
--   used today   = sent today + currently 'sending'
--   budget       = daily_email_limit - used
--   confirmations may use the whole budget;
--   bulk may only use (budget - daily_email_reserve), keeping room for
--   confirmations from guests who RSVP later that day.
-- All of this is decided inside claim_outbox() under an advisory lock, so two
-- overlapping runs (cron + "Process now" + public trigger) can't overspend.
-- =============================================================================

alter table public.settings
  add column email_from        text,                 -- e.g. rsvp@yourdomain.com (verified in Resend)
  add column daily_email_limit int not null default 100 check (daily_email_limit between 1 and 100000);

-- When a row was claimed for sending (to requeue rows stuck after a crash).
alter table public.email_outbox add column claimed_at timestamptz;

-- Single-row state for rate-limiting the public "send my confirmation now" trigger.
create table public.outbox_state (
  id               int primary key default 1 check (id = 1),
  last_public_run  timestamptz not null default 'epoch'
);
insert into public.outbox_state (id) values (1);
alter table public.outbox_state enable row level security;
create policy admin_all on public.outbox_state for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
revoke all on public.outbox_state from anon;
grant select, insert, update, delete on public.outbox_state to authenticated;
grant all on public.outbox_state to service_role;

-- -----------------------------------------------------------------------------
-- Usage today (UTC day, matching Resend's quota window).
-- -----------------------------------------------------------------------------
create or replace function private.emails_used_today()
returns int
language sql
stable
set search_path = ''
as $$
  select count(*)::int from public.email_outbox o
  where (o.status = 'sent' and o.sent_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')
     or o.status = 'sending'
$$;

-- -----------------------------------------------------------------------------
-- claim_outbox(mode, max): atomically pick rows to send and mark them
-- 'sending'. mode = 'all' (cron / admin) or 'confirmations' (public trigger).
-- Called only by the process-outbox edge function with the service role.
-- -----------------------------------------------------------------------------
create or replace function public.claim_outbox(p_mode text default 'all', p_max int default 100)
returns setof public.email_outbox
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_limit    int;
  v_reserve  int;
  v_budget   int;
  v_conf     int;
  v_ids      uuid[] := '{}';
  v_more     uuid[];
begin
  if p_mode not in ('all', 'confirmations') then
    raise exception 'bad mode';
  end if;
  -- One claimer at a time, so the budget arithmetic below can't race.
  perform pg_advisory_xact_lock(hashtext('nd-email-outbox'));

  -- Rows stuck in 'sending' (function crashed/timed out) go back to the queue.
  update public.email_outbox o set status = 'queued'
  where o.status = 'sending' and o.claimed_at < now() - interval '10 minutes';

  select s.daily_email_limit, s.daily_email_reserve into v_limit, v_reserve from public.settings s where s.id;
  v_budget := greatest(v_limit - private.emails_used_today(), 0);

  -- Confirmations first: they may use the whole remaining budget.
  with picked as (
    select o.id from public.email_outbox o
    where o.status = 'queued' and o.kind = 'confirmation'
    order by o.created_at
    limit least(p_max, v_budget)
    for update skip locked
  ), upd as (
    update public.email_outbox o set status = 'sending', attempts = o.attempts + 1, claimed_at = now()
    from picked where o.id = picked.id
    returning o.id
  )
  select coalesce(array_agg(id), '{}') into v_ids from upd;
  v_conf := cardinality(v_ids);

  -- Bulk only from what's left after keeping the reserve.
  if p_mode = 'all' then
    with picked as (
      select o.id from public.email_outbox o
      where o.status = 'queued' and o.kind = 'bulk'
      order by o.created_at
      limit greatest(least(p_max - v_conf, v_budget - v_conf - v_reserve), 0)
      for update skip locked
    ), upd as (
      update public.email_outbox o set status = 'sending', attempts = o.attempts + 1, claimed_at = now()
      from picked where o.id = picked.id
      returning o.id
    )
    select coalesce(array_agg(id), '{}') into v_more from upd;
    v_ids := v_ids || v_more;
  end if;

  return query
    select * from public.email_outbox o
    where o.id = any (v_ids)
    order by o.kind, o.created_at;   -- 'confirmation' sorts before 'bulk' (enum order)
end;
$$;

-- -----------------------------------------------------------------------------
-- finish_outbox(results): record what happened to each claimed row.
-- results = [{id, status: sent|failed|queued, resend_id?, error?, subject?, html?, text?}]
-- 'queued' = give it back (e.g. quota hit / transient error).
-- -----------------------------------------------------------------------------
create or replace function public.finish_outbox(results jsonb)
returns int
language plpgsql
volatile
set search_path = ''
as $$
declare
  n int;
begin
  update public.email_outbox o set
    status     = (r ->> 'status')::public.email_status,
    resend_id  = coalesce(r ->> 'resend_id', o.resend_id),
    last_error = case when r ->> 'status' = 'sent' then null else left(r ->> 'error', 1000) end,
    sent_at    = case when r ->> 'status' = 'sent' then now() else o.sent_at end,
    -- quota/transient give-backs don't count as an attempt
    attempts   = case when r ->> 'status' = 'queued' then greatest(o.attempts - 1, 0) else o.attempts end,
    subject    = coalesce(r ->> 'subject', o.subject),
    html       = coalesce(r ->> 'html', o.html),
    text       = coalesce(r ->> 'text', o.text)
  from jsonb_array_elements(results) r
  where o.id = (r ->> 'id')::uuid and o.status = 'sending'
    and r ->> 'status' in ('sent', 'failed', 'queued');
  get diagnostics n = row_count;
  return n;
end;
$$;

-- -----------------------------------------------------------------------------
-- outbox_public_tick(): lets the unauthenticated "process my confirmation"
-- call run at most once every 10 seconds (it can only ever send queued
-- confirmations, so this just bounds function invocations).
-- -----------------------------------------------------------------------------
create or replace function public.outbox_public_tick()
returns boolean
language sql
volatile
set search_path = ''
as $$
  update public.outbox_state s set last_public_run = now()
  where s.id = 1 and s.last_public_run < now() - interval '10 seconds'
  returning true
$$;

revoke execute on function public.claim_outbox(text, int)  from public, anon, authenticated;
revoke execute on function public.finish_outbox(jsonb)     from public, anon, authenticated;
revoke execute on function public.outbox_public_tick()     from public, anon, authenticated;
grant execute on function public.claim_outbox(text, int)   to service_role;
grant execute on function public.finish_outbox(jsonb)      to service_role;
grant execute on function public.outbox_public_tick()      to service_role;
-- The edge function renders confirmations from the same data the widget sees.
grant execute on function public.rsvp_get_party(uuid)      to service_role;
grant usage on schema private to service_role;
grant execute on function private.emails_used_today()      to service_role;

-- =============================================================================
-- Admin RPCs (security invoker; RLS + is_admin)
-- =============================================================================

-- Email usage for the Email Center header.
create or replace function public.admin_email_usage()
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception using message = 'NOT_ADMIN'; end if;
  return (
    select jsonb_build_object(
      'used_today',          (select count(*) from public.email_outbox o
                              where (o.status = 'sent' and o.sent_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')
                                 or o.status = 'sending'),
      'daily_limit',         s.daily_email_limit,
      'reserve',             s.daily_email_reserve,
      'queued_confirmation', (select count(*) from public.email_outbox where status = 'queued' and kind = 'confirmation'),
      'queued_bulk',         (select count(*) from public.email_outbox where status = 'queued' and kind = 'bulk'),
      'failed',              (select count(*) from public.email_outbox where status = 'failed'),
      'resets_at',           date_trunc('day', now() at time zone 'utc') at time zone 'utc' + interval '1 day')
    from public.settings s where s.id);
end;
$$;

-- Create a campaign and its outbox rows in one transaction. The admin UI
-- renders each message (merge fields + markdown) and dedupes recipients.
-- messages = [{to_email, to_name, party_id, subject, html, text}]
create or replace function public.admin_enqueue_campaign(campaign jsonb, messages jsonb)
returns uuid
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if not public.is_admin() then raise exception using message = 'NOT_ADMIN'; end if;
  if jsonb_typeof(messages) <> 'array' or jsonb_array_length(messages) = 0 then
    raise exception using message = 'INVALID_PAYLOAD', detail = 'No recipients';
  end if;
  insert into public.email_campaigns (name, subject, body_template, audience_filter, created_by, total)
  values (campaign ->> 'name', campaign ->> 'subject', campaign ->> 'body_template',
          coalesce(campaign -> 'audience_filter', '{}'), lower(auth.jwt() ->> 'email'), jsonb_array_length(messages))
  returning id into v_id;

  insert into public.email_outbox (campaign_id, kind, to_email, to_name, party_id, subject, html, text)
  select distinct on (lower(m ->> 'to_email'))       -- never email the same address twice per campaign
         v_id, 'bulk', lower(m ->> 'to_email'), m ->> 'to_name', (m ->> 'party_id')::uuid,
         m ->> 'subject', m ->> 'html', m ->> 'text'
  from jsonb_array_elements(messages) m
  where m ->> 'to_email' ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
  order by lower(m ->> 'to_email');

  update public.email_campaigns c set total = (select count(*) from public.email_outbox o where o.campaign_id = v_id)
  where c.id = v_id;
  return v_id;
end;
$$;

-- Campaigns with live progress counted from the outbox (always accurate).
create or replace function public.admin_campaigns()
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception using message = 'NOT_ADMIN'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', c.id, 'name', c.name, 'subject', c.subject, 'created_by', c.created_by, 'created_at', c.created_at,
      'total', c.total, 'audience_filter', c.audience_filter,
      'queued',  (select count(*) from public.email_outbox o where o.campaign_id = c.id and o.status = 'queued'),
      'sending', (select count(*) from public.email_outbox o where o.campaign_id = c.id and o.status = 'sending'),
      'sent',    (select count(*) from public.email_outbox o where o.campaign_id = c.id and o.status = 'sent'),
      'failed',  (select count(*) from public.email_outbox o where o.campaign_id = c.id and o.status = 'failed'))
      order by c.created_at desc)
    from public.email_campaigns c), '[]'::jsonb);
end;
$$;

-- Put failed rows back in the queue (one campaign, or all confirmations when null).
create or replace function public.admin_retry_failed(campaign_id uuid default null)
returns int
language plpgsql
volatile
set search_path = ''
as $$
#variable_conflict use_column
declare n int;
begin
  if not public.is_admin() then raise exception using message = 'NOT_ADMIN'; end if;
  update public.email_outbox o set status = 'queued', last_error = null
  where o.status = 'failed'
    and (case when admin_retry_failed.campaign_id is null then o.kind = 'confirmation'
              else o.campaign_id = admin_retry_failed.campaign_id end);
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke execute on function public.admin_email_usage()                    from public, anon;
revoke execute on function public.admin_enqueue_campaign(jsonb, jsonb)    from public, anon;
revoke execute on function public.admin_campaigns()                       from public, anon;
revoke execute on function public.admin_retry_failed(uuid)                from public, anon;
grant execute on function public.admin_email_usage()                      to authenticated;
grant execute on function public.admin_enqueue_campaign(jsonb, jsonb)     to authenticated;
grant execute on function public.admin_campaigns()                        to authenticated;
grant execute on function public.admin_retry_failed(uuid)                 to authenticated;

-- Realtime for campaign progress in the Email Center.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.email_outbox;
  end if;
end;
$$;
