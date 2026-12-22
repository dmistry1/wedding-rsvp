-- 0014: plus-ones are created only when a guest says they're bringing one.
-- Before, every family got an unnamed plus-one row as soon as it was added
-- (admin, import), which showed up as "Guest of X · Pending" everywhere.
-- Now (when settings.auto_plus_one is on):
-- * nothing is added automatically to the guest list;
-- * rsvp_get_party offers a virtual plus-one to any family without one, so
--   the form still asks "Bringing a guest?";
-- * rsvp_submit creates the real plus-one (invited where the host is) only
--   if they answer yes.
-- Unused automatic plus-ones (no name, no response) are removed.

drop trigger if exists guests_auto_plus_one on public.guests;
drop function if exists private.auto_plus_one_on_guest();

-- The family's first invited person (by order): the plus-one's host.
create or replace function private.party_host(p_party uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select g.id from public.guests g
  where g.party_id = p_party and not g.is_plus_one
  order by g.sort_order, g.created_at, g.id limit 1
$$;

-- A stable id for the plus-one a family hasn't added yet (null if it
-- already has one, the feature is off, or the family has nobody yet).
create or replace function private.virtual_plus_one(p_party uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select md5('plus-one:' || p_party::text)::uuid
  from public.settings s
  where s.id and s.auto_plus_one
    and not exists (select 1 from public.guests g where g.party_id = p_party and g.is_plus_one)
    and private.party_host(p_party) is not null
$$;

revoke all on function private.party_host(uuid) from public;
revoke all on function private.virtual_plus_one(uuid) from public;

-- Remove plus-ones nobody has used yet (no name, no RSVP, no answers).
delete from public.guests g
where g.is_plus_one and g.first_name is null
  and (select s.auto_plus_one from public.settings s where s.id)
  and not exists (select 1 from public.invitations i join public.responses r on r.invitation_id = i.id where i.guest_id = g.id)
  and not exists (select 1 from public.answers a where a.guest_id = g.id);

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
  v_virtual    uuid;
  v_host       uuid;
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

  -- "Bringing a guest?": a family with no plus-one yet gets a virtual one,
  -- invited wherever the host is. It becomes real only if they say yes.
  v_virtual := private.virtual_plus_one(v_party.id);
  if v_virtual is not null then
    v_host := private.party_host(v_party.id);
    v_result := jsonb_set(v_result, '{guests}', (v_result -> 'guests') || jsonb_build_array(jsonb_build_object(
      'id', v_virtual, 'first_name', null, 'last_name', null, 'is_child', false,
      'is_plus_one', true, 'plus_one_of', v_host, 'needs_name', true)));
    v_result := jsonb_set(v_result, '{events}', coalesce((
      select jsonb_agg(case when coalesce(e -> 'guest_ids', '[]') @> jsonb_build_array(v_host)
                            then jsonb_set(e, '{guest_ids}', (e -> 'guest_ids') || to_jsonb(v_virtual)) else e end
                       order by n)
      from jsonb_array_elements(v_result -> 'events') with ordinality as t(e, n)), '[]'::jsonb));
  end if;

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
  v_virtual     uuid;
  v_host        uuid;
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

  -- ---- 0. Virtual plus-one (see rsvp_get_party): create it only when
  -- they're bringing someone; otherwise drop it from the payload.
  v_virtual := private.virtual_plus_one(v_party_id);
  if v_virtual is not null then
    if exists (select 1 from jsonb_array_elements(coalesce(payload -> 'responses', '[]')) x
               where x ->> 'guest_id' = v_virtual::text and x ->> 'status' = 'attending')
       or exists (select 1 from jsonb_array_elements(coalesce(payload -> 'guests', '[]')) x
                  where x ->> 'guest_id' = v_virtual::text and nullif(btrim(coalesce(x ->> 'first_name', '')), '') is not null) then
      v_host := private.party_host(v_party_id);
      insert into public.guests (id, party_id, is_plus_one, plus_one_of, sort_order)
      select v_virtual, v_party_id, true, g.id, g.sort_order + 1 from public.guests g where g.id = v_host;
      update public.guests g set plus_one_allowed = true where g.id = v_host;
      insert into public.invitations (guest_id, event_id)
      select v_virtual, i.event_id from public.invitations i where i.guest_id = v_host
      on conflict (guest_id, event_id) do nothing;
    else
      payload := payload
        || jsonb_build_object('responses', coalesce((select jsonb_agg(x) from jsonb_array_elements(coalesce(payload -> 'responses', '[]')) x
                                                     where x ->> 'guest_id' is distinct from v_virtual::text), '[]'::jsonb))
        || jsonb_build_object('guests', coalesce((select jsonb_agg(x) from jsonb_array_elements(coalesce(payload -> 'guests', '[]')) x
                                                  where x ->> 'guest_id' is distinct from v_virtual::text), '[]'::jsonb))
        || jsonb_build_object('answers', coalesce((select jsonb_agg(x) from jsonb_array_elements(coalesce(payload -> 'answers', '[]')) x
                                                   where x ->> 'guest_id' is distinct from v_virtual::text), '[]'::jsonb));
    end if;
  end if;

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
