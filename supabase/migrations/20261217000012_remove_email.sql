-- =============================================================================
-- 0012 — Remove email entirely. Guests are reached on WhatsApp (0011), so:
--   * no email field on the RSVP, no confirmation emails, no campaigns;
--   * drop the outbox/campaign tables, their RPCs and enums;
--   * drop every guest/family/settings email column (incl. the public
--     "contact email" shown on the RSVP).
-- admins.email stays: it is the admin login identity, not guest contact.
-- =============================================================================

-- Functions that read the columns/tables below are replaced first.
CREATE OR REPLACE FUNCTION public.rsvp_public_settings()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'couple_names',  s.couple_names,
    'deadline',      s.rsvp_deadline,
    'timezone',      s.timezone,
    'rsvp_open',     private.rsvp_window_open())
  from public.settings s
  where s.id
$function$;

CREATE OR REPLACE FUNCTION public.rsvp_get_party(party_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_party      public.parties;
  v_event_ids  uuid[];
  v_result     jsonb;
begin
  select * into v_party from public.parties p where p.id = rsvp_get_party.party_id;
  if not found then
    return null;
  end if;

  -- Active events this party has at least one invitation to.
  select coalesce(array_agg(distinct i.event_id), '{}') into v_event_ids
  from public.invitations i
  join public.guests g on g.id = i.guest_id and g.party_id = v_party.id
  join public.events e on e.id = i.event_id and e.is_active;

  select jsonb_build_object(
    'party', jsonb_build_object(
      'id',          v_party.id,
      'label',       v_party.label,
      'has_phone',   private.party_phone(v_party.id) is not null,
      'phone_hint',  private.mask_phone(private.party_phone(v_party.id))),

    'guests', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id',          g.id,
               'first_name',  g.first_name,
               'last_name',   g.last_name,
               'is_child',    g.is_child,
               'is_plus_one', g.is_plus_one,
               'plus_one_of', g.plus_one_of,
               'needs_name',  g.is_plus_one and g.first_name is null)
             order by g.sort_order, g.created_at)
      from public.guests g where g.party_id = v_party.id), '[]'::jsonb),

    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id',          e.id,
               'slug',        e.slug,
               'name',        e.name,
               'starts_at',   e.starts_at,
               'ends_at',     e.ends_at,
               'venue',       e.venue,
               'address',     e.address,
               'attire',      e.attire,
               'description', e.description,
               'image_url',   e.image_url,
               -- Only the guests in THIS party who are invited to this event.
               'guest_ids',   (select jsonb_agg(i.guest_id order by g.sort_order, g.created_at)
                               from public.invitations i
                               join public.guests g on g.id = i.guest_id and g.party_id = v_party.id
                               where i.event_id = e.id))
             order by e.starts_at, e.sort_order)
      from public.events e where e.id = any (v_event_ids)), '[]'::jsonb),

    'responses', coalesce((
      select jsonb_agg(jsonb_build_object('guest_id', i.guest_id, 'event_id', i.event_id, 'status', r.status))
      from public.responses r
      join public.invitations i on i.id = r.invitation_id
      join public.guests g on g.id = i.guest_id and g.party_id = v_party.id
      where i.event_id = any (v_event_ids)), '[]'::jsonb),

    -- Active questions; event-bound ones only if the party is invited to it.
    'questions', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', q.id, 'label', q.label, 'help_text', q.help_text, 'type', q.type,
               'options', q.options, 'required', q.required, 'scope', q.scope,
               'event_id', q.event_id, 'show_if', q.show_if)
             order by q.sort_order, q.created_at)
      from public.questions q
      where q.is_active and (q.event_id is null or q.event_id = any (v_event_ids))), '[]'::jsonb),

    'answers', coalesce((
      select jsonb_agg(jsonb_build_object(
               'question_id', a.question_id, 'guest_id', a.guest_id,
               'event_id', a.event_id, 'value', a.value))
      from public.answers a
      join public.questions q on q.id = a.question_id and q.is_active
      where a.party_id = v_party.id), '[]'::jsonb),

    'settings', (
      select jsonb_build_object(
               'couple_names',  s.couple_names,
               'deadline',      s.rsvp_deadline,
               'timezone',      s.timezone,
               'rsvp_open',     private.rsvp_window_open())
      from public.settings s where s.id)
  ) into v_result;

  return v_result;
end;
$function$;

CREATE OR REPLACE FUNCTION public.rsvp_submit(party_id uuid, payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- The parameter is named party_id (it's the JSON key callers use); always
-- refer to it as rsvp_submit.party_id so bare `party_id` means the column.
#variable_conflict use_column
declare
  v_party_id    uuid := rsvp_submit.party_id;
  v_settings    public.settings;
  v_item        jsonb;
  v_guest       public.guests;
  v_q           public.questions;
  v_guest_id    uuid;
  v_event_id    uuid;
  v_inv_id      uuid;
  v_status      text;
  v_old_status  text;
  v_value       jsonb;
  v_first       text;
  v_last        text;
  v_phone       text;
  v_is_update   boolean;
  v_seen        uuid[] := '{}';
  v_changes     jsonb  := '[]';
  v_missing     text;
begin
  -- Shape & size: this is a public endpoint, cap what we'll even parse.
  if payload is null or jsonb_typeof(payload) <> 'object' or octet_length(payload::text) > 100000 then
    perform private.fail('INVALID_PAYLOAD', 'Malformed request');
  end if;
  if (payload ? 'responses' and jsonb_typeof(payload -> 'responses') <> 'array')
     or (payload ? 'answers' and jsonb_typeof(payload -> 'answers') <> 'array')
     or (payload ? 'guests'  and jsonb_typeof(payload -> 'guests')  <> 'array')
     or jsonb_array_length(coalesce(payload -> 'responses', '[]')) > 500
     or jsonb_array_length(coalesce(payload -> 'answers',   '[]')) > 1000
     or jsonb_array_length(coalesce(payload -> 'guests',    '[]')) > 50 then
    perform private.fail('INVALID_PAYLOAD', 'Malformed request');
  end if;

  -- Lock the party row: two submits for the same party (double click, two
  -- family members at once) run one after the other, never interleaved.
  perform 1 from public.parties p where p.id = v_party_id for update;
  if not found then
    perform private.fail('PARTY_NOT_FOUND', 'We couldn''t find that invitation');
  end if;

  -- Deadline / closed toggle are enforced here, not just hidden in the UI.
  select * into v_settings from public.settings s where s.id;
  if not private.rsvp_window_open() then
    perform private.fail('RSVP_CLOSED', 'RSVPs are closed');
  end if;

  -- Light rate limit per party: stops a script from hammering one party
  -- with thousands of submissions.
  if (select count(*) from public.activity_log l
      where l.party_id = v_party_id
        and l.action in ('rsvp_submitted', 'rsvp_updated')
        and l.created_at > now() - interval '1 hour') >= 30 then
    perform private.fail('TOO_MANY_REQUESTS', 'Too many updates, please try again later');
  end if;

  v_is_update := exists (
    select 1 from public.responses r
    join public.invitations i on i.id = r.invitation_id
    join public.guests g on g.id = i.guest_id
    where g.party_id = v_party_id);

  -- ---- 1. Plus-one names ---------------------------------------------------
  for v_item in select x from jsonb_array_elements(coalesce(payload -> 'guests', '[]')) x loop
    v_guest_id := private.try_uuid(v_item ->> 'guest_id');
    select * into v_guest from public.guests g where g.id = v_guest_id and g.party_id = v_party_id;
    -- Only plus-ones of THIS party can be (re)named by guests; nobody can
    -- rename an invited guest or touch another party.
    if not found or not v_guest.is_plus_one then
      perform private.fail('INVALID_PAYLOAD', 'Unknown guest');
    end if;
    v_first := nullif(btrim(coalesce(v_item ->> 'first_name', '')), '');
    v_last  := nullif(btrim(coalesce(v_item ->> 'last_name', '')), '');
    if length(v_first) > 100 or length(v_last) > 100 then
      perform private.fail('INVALID_PAYLOAD', 'Name too long');
    end if;
    update public.guests g set first_name = v_first, last_name = v_last where g.id = v_guest_id;
  end loop;

  -- ---- 2. Responses ----------------------------------------------------------
  for v_item in select x from jsonb_array_elements(coalesce(payload -> 'responses', '[]')) x loop
    v_guest_id := private.try_uuid(v_item ->> 'guest_id');
    v_event_id := private.try_uuid(v_item ->> 'event_id');
    v_status   := v_item ->> 'status';
    if v_status is null or v_status not in ('attending', 'declined') then
      perform private.fail('INVALID_PAYLOAD', 'Invalid status');
    end if;

    -- The invitation must exist, belong to a guest of THIS party, and be for
    -- an active event. This is what stops RSVPing for someone else's guest
    -- or for an event you weren't invited to.
    select i.id into v_inv_id
    from public.invitations i
    join public.guests g on g.id = i.guest_id and g.party_id = v_party_id
    join public.events e on e.id = i.event_id and e.is_active
    where i.guest_id = v_guest_id and i.event_id = v_event_id;
    if v_inv_id is null then
      perform private.fail('INVALID_PAYLOAD', 'Guest is not invited to that event');
    end if;
    if v_inv_id = any (v_seen) then
      perform private.fail('INVALID_PAYLOAD', 'Duplicate response');
    end if;
    v_seen := v_seen || v_inv_id;

    select r.status::text into v_old_status from public.responses r where r.invitation_id = v_inv_id;
    if v_old_status is distinct from v_status then
      insert into public.responses (invitation_id, status, source)
      values (v_inv_id, v_status::public.rsvp_status, 'guest')
      on conflict (invitation_id) do update set status = excluded.status, source = 'guest';
      v_changes := v_changes || jsonb_build_object(
        'guest_id', v_guest_id, 'event_id', v_event_id, 'from', v_old_status, 'to', v_status);
    end if;
  end loop;

  -- Every invitation for the party must now have an answer (no half-saved
  -- forms from the public side; admins can still record partial RSVPs).
  if exists (
    select 1 from public.invitations i
    join public.guests g on g.id = i.guest_id and g.party_id = v_party_id
    join public.events e on e.id = i.event_id and e.is_active
    left join public.responses r on r.invitation_id = i.id
    where r.id is null) then
    perform private.fail('INCOMPLETE', 'Please respond for every guest and event');
  end if;

  -- An attending plus-one needs a name (for the resort list / place cards).
  if exists (
    select 1 from public.guests g
    where g.party_id = v_party_id and g.is_plus_one and g.first_name is null
      and cardinality(private.guest_attending(g.id)) > 0) then
    perform private.fail('PLUS_ONE_NAME_REQUIRED', 'Please add a name for your guest');
  end if;

  -- ---- 3. Answers ----------------------------------------------------------
  for v_item in select x from jsonb_array_elements(coalesce(payload -> 'answers', '[]')) x loop
    select * into v_q from public.questions q
    where q.id = private.try_uuid(v_item ->> 'question_id') and q.is_active;
    if not found then
      perform private.fail('INVALID_PAYLOAD', 'Unknown question');
    end if;
    v_guest_id := private.try_uuid(v_item ->> 'guest_id');
    v_event_id := private.try_uuid(v_item ->> 'event_id');

    -- A referenced guest must be in this party (never write answers onto
    -- another party's guest).
    if v_guest_id is not null and not exists (
         select 1 from public.guests g where g.id = v_guest_id and g.party_id = v_party_id) then
      perform private.fail('INVALID_PAYLOAD', 'Unknown guest');
    end if;

    -- Answers for questions that don't currently apply (e.g. a meal choice
    -- for an event the guest just declined) are ignored, not stored.
    if not private.answer_applies(v_q, v_party_id, v_guest_id, v_event_id) then
      continue;
    end if;

    v_value := private.normalize_answer(v_q, v_item -> 'value');
    if v_value is null then
      delete from public.answers a
      where a.question_id = v_q.id and a.party_id = v_party_id
        and a.guest_id is not distinct from v_guest_id and a.event_id is not distinct from v_event_id;
    else
      insert into public.answers (question_id, party_id, guest_id, event_id, value)
      values (v_q.id, v_party_id, v_guest_id, v_event_id, v_value)
      on conflict (question_id, party_id, guest_id, event_id) do update set value = excluded.value;
    end if;
  end loop;

  -- Drop stale answers that no longer apply after this change of plans.
  delete from public.answers a
  using public.questions q
  where a.party_id = v_party_id and q.id = a.question_id and q.is_active
    and not private.answer_applies(q, v_party_id, a.guest_id, a.event_id);

  -- Required questions, checked against the final state.
  -- `need` = every (question, guest, event) slot a required question could
  -- occupy for this party; answer_applies() then keeps the ones that apply.
  select string_agg(distinct q.label, ', ') into v_missing
  from (
    select q.id as question_id, null::uuid as guest_id, null::uuid as event_id
    from public.questions q where q.scope = 'party'
    union all
    select q.id, g.id, null
    from public.questions q
    cross join public.guests g
    where q.scope = 'guest' and g.party_id = v_party_id
    union all
    select q.id, i.guest_id, i.event_id
    from public.questions q
    join public.invitations i on q.event_id is null or q.event_id = i.event_id
    join public.guests g on g.id = i.guest_id and g.party_id = v_party_id
    where q.scope = 'guest_event'
  ) need
  join public.questions q on q.id = need.question_id and q.is_active and q.required
  where private.answer_applies(q, v_party_id, need.guest_id, need.event_id)
    and not exists (
      select 1 from public.answers a
      where a.question_id = need.question_id and a.party_id = v_party_id
        and a.guest_id is not distinct from need.guest_id
        and a.event_id is not distinct from need.event_id);
  if v_missing is not null then
    perform private.fail('REQUIRED_MISSING', 'Please answer: ' || v_missing);
  end if;

  -- ---- 4. Phone (required if the family has none on file).
  -- Stored on the family's first guest; it only fills a gap and never
  -- overwrites a number on file. Format: E.164, e.g. +15551234567.
  v_phone := nullif(regexp_replace(coalesce(payload ->> 'phone', ''), '[\s().-]', '', 'g'), '');
  if private.party_phone(v_party_id) is null then
    if v_phone is null then
      perform private.fail('PHONE_REQUIRED', 'Please add a phone number so we can send you wedding updates');
    end if;
    if v_phone !~ '^\+[1-9][0-9]{6,14}$' then
      perform private.fail('INVALID_PAYLOAD', 'That phone number doesn''t look right');
    end if;
    update public.guests g set phone = v_phone
    where g.id = (select g2.id from public.guests g2 where g2.party_id = v_party_id and not g2.is_plus_one
                  order by g2.sort_order, g2.created_at, g2.id limit 1);
  end if;

  -- ---- 5. Log --------------------------------------
  insert into public.activity_log (party_id, action, actor, detail)
  values (v_party_id,
          case when v_is_update then 'rsvp_updated' else 'rsvp_submitted' end,
          'guest',
          jsonb_build_object('changes', v_changes));

  return jsonb_build_object(
    'ok',           true,
    'is_update',    v_is_update,
    'attending',    (select count(*) from public.guests g
                     where g.party_id = v_party_id and cardinality(private.guest_attending(g.id)) > 0),
    'phone_hint',   private.mask_phone(private.party_phone(v_party_id)));
end;
$function$;

CREATE OR REPLACE FUNCTION public.admin_guest_list()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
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
        'external_key', p.external_key,
        'created_at', p.created_at, 'updated_at', p.updated_at,
        'last_activity', (select max(l.created_at) from public.activity_log l where l.party_id = p.id),
        'guests', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', g.id, 'first_name', g.first_name, 'last_name', g.last_name, 'phone', g.phone,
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
$function$;

CREATE OR REPLACE FUNCTION public.admin_import(rows jsonb, dry_run boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
          insert into public.parties (external_key, label, side, tags, notes)
          values (v_party_key, btrim(r ->> 'party_label'), v_side::public.party_side,
                  coalesce((select array_agg(btrim(t)) from regexp_split_to_table(r ->> 'tags', '\s*;\s*') t where btrim(t) <> ''), '{}'),
                  nullif(btrim(r ->> 'notes'), ''))
          returning id into v_party_id;
          c_parties_new := c_parties_new + 1;
        else
          update public.parties p set
            label = coalesce(nullif(btrim(r ->> 'party_label'), ''), p.label),
            side  = case when nullif(btrim(r ->> 'side'), '') is null then p.side else v_side::public.party_side end,
            tags  = coalesce((select array_agg(btrim(t)) from regexp_split_to_table(r ->> 'tags', '\s*;\s*') t where btrim(t) <> ''), p.tags),
            notes = coalesce(nullif(btrim(r ->> 'notes'), ''), p.notes)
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

      insert into public.guests (party_id, external_key, first_name, last_name, phone, is_child, sort_order)
      values (v_party_id, v_guest_key, v_first, v_last,
              nullif(btrim(r ->> 'phone'), ''),
              coalesce(lower(btrim(r ->> 'is_child')) in ('y', 'yes', 'true', '1', 'x'), false), n * 10)
      on conflict (external_key) do update set
        party_id   = excluded.party_id,
        first_name = excluded.first_name,
        last_name  = coalesce(excluded.last_name, public.guests.last_name),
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
$function$;

-- Email-only functions.
drop function if exists public.claim_outbox(text, int);
drop function if exists public.finish_outbox(jsonb);
drop function if exists public.outbox_public_tick();
drop function if exists public.admin_email_usage();
drop function if exists public.admin_enqueue_campaign(jsonb, jsonb);
drop function if exists public.admin_campaigns();
drop function if exists public.admin_retry_failed(uuid);
drop function if exists private.emails_used_today();
drop function if exists private.party_recipient(uuid);
drop function if exists private.mask_email(text);
revoke execute on function public.rsvp_get_party(uuid) from service_role;

-- Tables and types.
drop table if exists public.email_outbox;
drop table if exists public.email_campaigns;
drop table if exists public.outbox_state;
drop type if exists public.email_kind;
drop type if exists public.email_status;

-- Columns.
alter table public.guests  drop column if exists email;
alter table public.parties drop column if exists confirmation_email;
alter table public.settings
  drop column if exists contact_email,
  drop column if exists reply_to_email,
  drop column if exists confirmation_email_enabled,
  drop column if exists confirmation_subject,
  drop column if exists confirmation_intro,
  drop column if exists daily_email_reserve,
  drop column if exists email_from,
  drop column if exists daily_email_limit;
