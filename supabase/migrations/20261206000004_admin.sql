-- =============================================================================
-- 0004 — Admin support: audit trigger, delete guards, and admin RPCs.
--
-- The admin RPCs are SECURITY INVOKER: they run with the caller's rights, so
-- RLS (is_admin()) still decides what they can see/change. They also check
-- is_admin() up front to fail loudly instead of returning empty results.
-- anon cannot execute any of them.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Log RSVPs entered/changed by an admin (guests' own submissions run as
--    anon inside rsvp_submit and are logged there).
-- -----------------------------------------------------------------------------
create or replace function private.log_admin_response()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_inv     uuid := coalesce(new.invitation_id, old.invitation_id);
  v_guest   uuid;
  v_event   uuid;
  v_party   uuid;
begin
  -- Only signed-in users (admins, per RLS) — not anon RPCs, seeds or psql.
  if coalesce(auth.jwt() ->> 'role', '') <> 'authenticated' then
    return null;
  end if;
  select i.guest_id, i.event_id, g.party_id into v_guest, v_event, v_party
  from public.invitations i join public.guests g on g.id = i.guest_id
  where i.id = v_inv;

  insert into public.activity_log (party_id, action, actor, detail)
  values (v_party, 'admin_edit', lower(auth.jwt() ->> 'email'),
          jsonb_build_object('guest_id', v_guest, 'event_id', v_event,
                             'from', case when tg_op = 'INSERT' then null else old.status end,
                             'to',   case when tg_op = 'DELETE' then null else new.status end));
  return null;
end;
$$;
create trigger responses_admin_audit
  after insert or update of status or delete on public.responses
  for each row execute function private.log_admin_response();

-- -----------------------------------------------------------------------------
-- 2. Guards against silently destroying guest data.
-- -----------------------------------------------------------------------------
-- A question with answers can be deactivated but not deleted or retyped
-- (a type change would make existing answers unreadable).
create or replace function private.guard_question()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from public.answers a where a.question_id = old.id) then
    if tg_op = 'DELETE' then
      raise exception using message = 'QUESTION_HAS_ANSWERS',
        detail = 'This question has answers. Deactivate it instead of deleting it.';
    elsif new.type <> old.type then
      raise exception using message = 'QUESTION_HAS_ANSWERS',
        detail = 'This question has answers, so its type can''t change. Create a new question instead.';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;
create trigger questions_guard before delete or update of type on public.questions
  for each row execute function private.guard_question();

-- An event with RSVPs can be deactivated but not deleted.
create or replace function private.guard_event()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from public.invitations i join public.responses r on r.invitation_id = i.id
             where i.event_id = old.id) then
    raise exception using message = 'EVENT_HAS_RESPONSES',
      detail = 'Guests have already responded to this event. Deactivate it instead of deleting it.';
  end if;
  return old;
end;
$$;
create trigger events_guard before delete on public.events
  for each row execute function private.guard_event();

revoke execute on all functions in schema private from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. admin_dashboard(): every number on the tracker in one call.
-- Guest status (over active events only):
--   pending   = no responses, partial = some, responded = all
--   attending = attending at least one event
-- -----------------------------------------------------------------------------
create or replace function public.admin_dashboard()
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_tz text;
  v_result jsonb;
begin
  if not public.is_admin() then
    raise exception using message = 'NOT_ADMIN';
  end if;
  select s.timezone into v_tz from public.settings s where s.id;

  with inv as (
    select i.id as invitation_id, i.guest_id, i.event_id, g.party_id, g.is_child, r.status, r.responded_at
    from public.invitations i
    join public.events e on e.id = i.event_id and e.is_active
    join public.guests g on g.id = i.guest_id
    left join public.responses r on r.invitation_id = i.id
  ),
  gs as (   -- per guest
    select guest_id, party_id, bool_or(is_child) as is_child,
           count(*) as n_inv, count(status) as n_resp,
           count(*) filter (where status = 'attending') as n_att
    from inv group by guest_id, party_id
  ),
  gstat as (
    select gs.*, p.side, p.tags,
           case when n_resp = 0 then 'pending' when n_resp < n_inv then 'partial' else 'responded' end as status
    from gs join public.parties p on p.id = gs.party_id
  ),
  pstat as (   -- per party
    select party_id,
           case when sum(n_resp) = 0 then 'pending' when sum(n_resp) < sum(n_inv) then 'partial' else 'responded' end as status
    from gs group by party_id
  ),
  first_resp as (
    select party_id, min(responded_at) as at from inv where responded_at is not null group by party_id
  )
  select jsonb_build_object(
    'generated_at', now(),
    'settings', (select jsonb_build_object('deadline', s.rsvp_deadline, 'rsvp_open', s.rsvp_open,
                                           'timezone', s.timezone, 'couple_names', s.couple_names)
                 from public.settings s where s.id),
    'guests', (select jsonb_build_object(
        'invited',      count(*),
        'responded',    count(*) filter (where status = 'responded'),
        'partial',      count(*) filter (where status = 'partial'),
        'pending',      count(*) filter (where status = 'pending'),
        'attending',    count(*) filter (where n_att > 0),
        'attending_adults', count(*) filter (where n_att > 0 and not is_child),
        'attending_kids',   count(*) filter (where n_att > 0 and is_child),
        'declined_all', count(*) filter (where status = 'responded' and n_att = 0))
      from gstat),
    'parties', (select jsonb_build_object(
        'invited',   count(*),
        'responded', count(*) filter (where status = 'responded'),
        'partial',   count(*) filter (where status = 'partial'),
        'pending',   count(*) filter (where status = 'pending'))
      from pstat),
    'events', coalesce((select jsonb_agg(x order by x.starts_at, x.sort_order) from (
        select e.id, e.name, e.slug, e.starts_at, e.sort_order,
               count(inv.invitation_id) as invited,
               count(*) filter (where inv.status = 'attending') as attending,
               count(*) filter (where inv.status = 'declined')  as declined,
               count(inv.invitation_id) filter (where inv.status is null) as pending,
               count(*) filter (where inv.status = 'attending' and not inv.is_child) as attending_adults,
               count(*) filter (where inv.status = 'attending' and inv.is_child)     as attending_kids
        from public.events e
        left join inv on inv.event_id = e.id
        where e.is_active
        group by e.id) x), '[]'::jsonb),
    'by_side', coalesce((select jsonb_agg(x order by x.side) from (
        select side, count(*) as invited,
               count(*) filter (where status = 'responded') as responded,
               count(*) filter (where status <> 'responded') as not_responded,
               count(*) filter (where n_att > 0) as attending
        from gstat group by side) x), '[]'::jsonb),
    'by_tag', coalesce((select jsonb_agg(x order by x.tag) from (
        select t.tag, count(*) as invited,
               count(*) filter (where status = 'responded') as responded,
               count(*) filter (where status <> 'responded') as not_responded,
               count(*) filter (where n_att > 0) as attending
        from gstat cross join unnest(gstat.tags) as t(tag) group by t.tag) x), '[]'::jsonb),
    -- Counts per option for choice questions. guest_event answers only
    -- count while that guest is still attending that event.
    'answers', coalesce((select jsonb_agg(x order by x.sort_order, x.label, x.event_name nulls first) from (
        select q.id as question_id, q.label, q.type, q.sort_order, av.event_id, e.name as event_name,
               jsonb_object_agg(av.val, av.n) as counts
        from public.questions q
        join (
          -- one row per (question, event, value); multi_select arrays are
          -- split into their individual choices
          select a.question_id, a.event_id, vals.val, count(*) as n
          from public.answers a
          join public.questions q2 on q2.id = a.question_id
          cross join lateral (
            select case when q2.type = 'yes_no'
                        then case when a.value = 'true'::jsonb then 'Yes' else 'No' end
                        else a.value #>> '{}' end as val
            where jsonb_typeof(a.value) <> 'array'
            union all
            select el #>> '{}'
            from jsonb_array_elements(case when jsonb_typeof(a.value) = 'array' then a.value else '[]'::jsonb end) el
          ) vals
          where q2.scope <> 'guest_event' or exists (
            select 1 from inv
            where inv.guest_id = a.guest_id and inv.event_id = a.event_id and inv.status = 'attending')
          group by a.question_id, a.event_id, vals.val
        ) av on av.question_id = q.id
        left join public.events e on e.id = av.event_id
        where q.type in ('single_select', 'multi_select', 'yes_no')
        group by q.id, av.event_id, e.name) x), '[]'::jsonb),
    'trend', coalesce((select jsonb_agg(x order by x.day) from (
        select d.day,
               (select count(*) from first_resp f where (f.at at time zone v_tz)::date = d.day) as new_parties,
               (select count(*) from public.activity_log l
                 where l.action in ('rsvp_submitted', 'rsvp_updated', 'admin_edit')
                   and (l.created_at at time zone v_tz)::date = d.day) as activity
        from (select distinct (f.at at time zone v_tz)::date as day from first_resp f
              union select distinct (l.created_at at time zone v_tz)::date from public.activity_log l) d) x), '[]'::jsonb),
    'recent', coalesce((select jsonb_agg(x order by x.created_at desc) from (
        select l.id, l.action, l.actor, l.detail, l.created_at, l.party_id, p.label as party_label
        from public.activity_log l left join public.parties p on p.id = l.party_id
        order by l.created_at desc limit 25) x), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. admin_guest_list(): everything the Guests page / CSV export needs in one
-- call (a single jsonb value, so the API's 1000-row cap doesn't apply).
-- -----------------------------------------------------------------------------
create or replace function public.admin_guest_list()
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not public.is_admin() then
    raise exception using message = 'NOT_ADMIN';
  end if;
  return jsonb_build_object(
    'events', coalesce((select jsonb_agg(to_jsonb(e) order by e.starts_at, e.sort_order) from public.events e), '[]'::jsonb),
    'questions', coalesce((select jsonb_agg(to_jsonb(q) order by q.sort_order, q.created_at) from public.questions q), '[]'::jsonb),
    'parties', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'label', p.label, 'side', p.side, 'tags', p.tags, 'notes', p.notes,
        'confirmation_email', p.confirmation_email, 'external_key', p.external_key,
        'created_at', p.created_at, 'updated_at', p.updated_at,
        'last_activity', (select max(l.created_at) from public.activity_log l where l.party_id = p.id),
        'guests', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', g.id, 'first_name', g.first_name, 'last_name', g.last_name, 'email', g.email, 'phone', g.phone,
            'is_child', g.is_child, 'is_plus_one', g.is_plus_one, 'plus_one_allowed', g.plus_one_allowed,
            'plus_one_of', g.plus_one_of, 'sort_order', g.sort_order, 'external_key', g.external_key,
            'invitations', coalesce((
              select jsonb_agg(jsonb_build_object(
                'id', i.id, 'event_id', i.event_id, 'status', r.status, 'source', r.source,
                'responded_at', r.responded_at))
              from public.invitations i left join public.responses r on r.invitation_id = i.id
              where i.guest_id = g.id), '[]'::jsonb))
            order by g.sort_order, g.created_at)
          from public.guests g where g.party_id = p.id), '[]'::jsonb),
        'answers', coalesce((
          select jsonb_agg(jsonb_build_object('question_id', a.question_id, 'guest_id', a.guest_id,
                                              'event_id', a.event_id, 'value', a.value))
          from public.answers a where a.party_id = p.id), '[]'::jsonb))
        order by p.label)
      from public.parties p), '[]'::jsonb)
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 5. admin_import(rows, dry_run): CSV guest import, all-or-nothing.
--
-- One row per guest (the admin UI parses the CSV and sends rows as objects):
--   party_key*  party_label*  side  tags ("a;b")  party_email  notes
--   guest_key   first_name*   last_name  email  phone  is_child  plus_one  events
-- * required. party_key / guest_key are the stable upsert keys (guest_key
-- defaults to "<party_key>:<first-last>"). Blank cells leave existing values
-- unchanged. `events` = "all" or slugs separated by ; or , — when given, the
-- guest's invitations are set to exactly that list (invitations that already
-- have a response are never removed; a warning is returned instead).
-- `plus_one` = yes creates an unnamed plus-one invited to the same events.
-- Guests not in the file are left alone.
--
-- dry_run = true validates and computes the summary, then rolls back.
-- Any row error rolls back everything (nothing partially imported).
-- -----------------------------------------------------------------------------
create or replace function public.admin_import(rows jsonb, dry_run boolean default true)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
#variable_conflict use_column
declare
  r            jsonb;
  n            int := 0;
  v_errors     jsonb := '[]';
  v_warnings   jsonb := '[]';
  c_parties_new int := 0; c_parties_upd int := 0; c_guests_new int := 0; c_guests_upd int := 0;
  c_plus_new   int := 0; c_inv_add int := 0; c_inv_del int := 0;
  v_party_key  text; v_guest_key text; v_side text; v_first text; v_last text;
  v_party_id   uuid; v_guest_id uuid; v_plus_id uuid;
  v_events     uuid[]; v_ev text; v_ev_id uuid; v_inserted boolean;
  v_seen_guests text[] := '{}';
  v_seen_parties text[] := '{}';
  v_count      int;

begin
  if not public.is_admin() then
    raise exception using message = 'NOT_ADMIN';
  end if;
  if jsonb_typeof(rows) <> 'array' or jsonb_array_length(rows) > 5000 then
    raise exception using message = 'INVALID_PAYLOAD', detail = 'Expected up to 5000 rows';
  end if;

  begin  -- subtransaction: rolled back for dry runs and on any error
    for r in select x from jsonb_array_elements(rows) x loop
      n := n + 1;
      v_party_key := lower(nullif(btrim(r ->> 'party_key'), ''));
      v_first     := nullif(btrim(r ->> 'first_name'), '');
      v_last      := nullif(btrim(r ->> 'last_name'), '');
      v_side      := coalesce(lower(nullif(btrim(r ->> 'side'), '')), 'both');

      if v_party_key is null or v_party_key !~ '^[a-z0-9][a-z0-9_:-]*$' then
        v_errors := v_errors || jsonb_build_object('row', n, 'message', 'party_key is required (letters, numbers, - or _)');
        continue;
      end if;
      if v_first is null then
        v_errors := v_errors || jsonb_build_object('row', n, 'message', 'first_name is required');
        continue;
      end if;
      if v_side not in ('bride', 'groom', 'both') then
        v_errors := v_errors || jsonb_build_object('row', n, 'message', 'side must be bride, groom or both');
        continue;
      end if;
      if nullif(btrim(r ->> 'email'), '') is not null and btrim(r ->> 'email') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
        v_errors := v_errors || jsonb_build_object('row', n, 'message', 'email looks invalid: ' || (r ->> 'email'));
        continue;
      end if;
      if nullif(btrim(r ->> 'party_email'), '') is not null and btrim(r ->> 'party_email') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
        v_errors := v_errors || jsonb_build_object('row', n, 'message', 'party_email looks invalid: ' || (r ->> 'party_email'));
        continue;
      end if;

      -- Resolve events (null = leave invitations unchanged).
      v_events := null;
      if nullif(btrim(r ->> 'events'), '') is not null then
        if lower(btrim(r ->> 'events')) = 'all' then
          select array_agg(e.id) into v_events from public.events e where e.is_active;
        else
          v_events := '{}';
          foreach v_ev in array regexp_split_to_array(lower(btrim(r ->> 'events')), '\s*[;,]\s*') loop
            continue when v_ev = '';
            select e.id into v_ev_id from public.events e where e.slug = v_ev;
            if v_ev_id is null then
              v_errors := v_errors || jsonb_build_object('row', n, 'message', 'unknown event: ' || v_ev);
            else
              v_events := v_events || v_ev_id;
            end if;
          end loop;
        end if;
      end if;

      -- Party upsert (once per party_key in the file).
      if not (v_party_key = any (v_seen_parties)) then
        v_seen_parties := v_seen_parties || v_party_key;
        select p.id into v_party_id from public.parties p where p.external_key = v_party_key;
        if v_party_id is null then
          if nullif(btrim(r ->> 'party_label'), '') is null then
            v_errors := v_errors || jsonb_build_object('row', n, 'message', 'party_label is required for new party ' || v_party_key);
            continue;
          end if;
          insert into public.parties (external_key, label, side, tags, notes, confirmation_email)
          values (v_party_key, btrim(r ->> 'party_label'), v_side::public.party_side,
                  coalesce((select array_agg(btrim(t)) from regexp_split_to_table(r ->> 'tags', '\s*;\s*') t where btrim(t) <> ''), '{}'),
                  nullif(btrim(r ->> 'notes'), ''), lower(nullif(btrim(r ->> 'party_email'), '')))
          returning id into v_party_id;
          c_parties_new := c_parties_new + 1;
        else
          update public.parties p set
            label = coalesce(nullif(btrim(r ->> 'party_label'), ''), p.label),
            side  = case when nullif(btrim(r ->> 'side'), '') is null then p.side else v_side::public.party_side end,
            tags  = coalesce((select array_agg(btrim(t)) from regexp_split_to_table(r ->> 'tags', '\s*;\s*') t where btrim(t) <> ''), p.tags),
            notes = coalesce(nullif(btrim(r ->> 'notes'), ''), p.notes),
            confirmation_email = coalesce(lower(nullif(btrim(r ->> 'party_email'), '')), p.confirmation_email)
          where p.id = v_party_id;
          c_parties_upd := c_parties_upd + 1;
        end if;
      else
        select p.id into v_party_id from public.parties p where p.external_key = v_party_key;
      end if;
      continue when v_party_id is null;

      -- Guest upsert.
      v_guest_key := lower(coalesce(nullif(btrim(r ->> 'guest_key'), ''),
                     v_party_key || ':' || replace(public.normalize_name(v_first || ' ' || coalesce(v_last, '')), ' ', '-')));
      if v_guest_key = any (v_seen_guests) then
        v_errors := v_errors || jsonb_build_object('row', n, 'message', 'duplicate guest in file: ' || v_guest_key);
        continue;
      end if;
      v_seen_guests := v_seen_guests || v_guest_key;

      insert into public.guests (party_id, external_key, first_name, last_name, email, phone, is_child, sort_order)
      values (v_party_id, v_guest_key, v_first, v_last, lower(nullif(btrim(r ->> 'email'), '')),
              nullif(btrim(r ->> 'phone'), ''),
              coalesce(lower(btrim(r ->> 'is_child')) in ('y', 'yes', 'true', '1', 'x'), false), n * 10)
      on conflict (external_key) do update set
        party_id   = excluded.party_id,
        first_name = excluded.first_name,
        last_name  = coalesce(excluded.last_name, public.guests.last_name),
        email      = coalesce(excluded.email, public.guests.email),
        phone      = coalesce(excluded.phone, public.guests.phone),
        is_child   = case when nullif(btrim(r ->> 'is_child'), '') is null then public.guests.is_child else excluded.is_child end
      returning id, (xmax = 0) into v_guest_id, v_inserted;
      if v_inserted then c_guests_new := c_guests_new + 1; else c_guests_upd := c_guests_upd + 1; end if;

      -- Plus-one.
      if lower(coalesce(btrim(r ->> 'plus_one'), '')) in ('y', 'yes', 'true', '1', 'x') then
        update public.guests g set plus_one_allowed = true where g.id = v_guest_id;
        select g.id into v_plus_id from public.guests g where g.plus_one_of = v_guest_id limit 1;
        if v_plus_id is null then
          insert into public.guests (party_id, external_key, is_plus_one, plus_one_of, sort_order)
          values (v_party_id, v_guest_key || ':plus1', true, v_guest_id, n * 10 + 5)
          returning id into v_plus_id;
          c_plus_new := c_plus_new + 1;
        end if;
      else
        v_plus_id := null;
      end if;

      -- Invitations: set to exactly v_events (for the guest and their plus-one).
      if v_events is not null then
        for v_guest_id in select unnest(array_remove(array[v_guest_id, v_plus_id], null)) loop
          insert into public.invitations (guest_id, event_id)
          select v_guest_id, ev from unnest(v_events) ev
          on conflict (guest_id, event_id) do nothing;
          get diagnostics v_count = row_count;
          c_inv_add := c_inv_add + v_count;

          if exists (select 1 from public.invitations i join public.responses rr on rr.invitation_id = i.id
                     where i.guest_id = v_guest_id and not (i.event_id = any (v_events))) then
            v_warnings := v_warnings || jsonb_build_object('row', n, 'message',
              'kept invitations that already have a response for ' || v_first || coalesce(' ' || v_last, ''));
          end if;
          delete from public.invitations i
          where i.guest_id = v_guest_id and not (i.event_id = any (v_events))
            and not exists (select 1 from public.responses rr where rr.invitation_id = i.id);
          get diagnostics v_count = row_count;
          c_inv_del := c_inv_del + v_count;
        end loop;
      elsif v_inserted then
        v_warnings := v_warnings || jsonb_build_object('row', n, 'message',
          v_first || coalesce(' ' || v_last, '') || ' has no events listed, so isn''t invited to anything yet');
      end if;
    end loop;

    if dry_run or jsonb_array_length(v_errors) > 0 then
      raise exception using message = 'IMPORT_ROLLBACK';
    end if;
  exception when others then
    if sqlerrm <> 'IMPORT_ROLLBACK' then
      v_errors := v_errors || jsonb_build_object('row', n, 'message', sqlerrm);
    end if;
  end;

  return jsonb_build_object(
    'applied', not dry_run and jsonb_array_length(v_errors) = 0,
    'rows', n,
    'parties_created', c_parties_new, 'parties_updated', c_parties_upd,
    'guests_created', c_guests_new, 'guests_updated', c_guests_upd,
    'plus_ones_created', c_plus_new, 'invitations_added', c_inv_add, 'invitations_removed', c_inv_del,
    'errors', v_errors, 'warnings', v_warnings);
end;
$$;

-- -----------------------------------------------------------------------------
-- 6. Grants: admin RPCs for signed-in users only (RLS + is_admin inside).
-- -----------------------------------------------------------------------------
revoke execute on function public.admin_dashboard()            from public, anon;
revoke execute on function public.admin_guest_list()           from public, anon;
revoke execute on function public.admin_import(jsonb, boolean) from public, anon;
grant execute on function public.admin_dashboard()             to authenticated;
grant execute on function public.admin_guest_list()            to authenticated;
grant execute on function public.admin_import(jsonb, boolean)  to authenticated;
