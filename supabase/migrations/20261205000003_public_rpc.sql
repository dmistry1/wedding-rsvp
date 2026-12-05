-- =============================================================================
-- 0003 — Public RPCs used by the guest widget (anon key).
--
-- These are the ONLY database entry points anon can reach:
--   rsvp_public_settings()            names / contact email / open-closed
--   rsvp_search(full_name)            find your invitation
--   rsvp_get_party(party_id)          load one party's RSVP form
--   rsvp_submit(party_id, payload)    save it
--   keepalive_ping()                  GitHub Actions keepalive
--
-- Every one of them is SECURITY DEFINER (runs as the table owner, so it can
-- read through RLS) and therefore must treat every argument as hostile:
-- validate shape, size, ownership (the guest/event really belongs to this
-- party) and the RSVP window before touching data. SET search_path = '' and
-- fully-qualified names stop search_path hijacking.
--
-- Internal helpers live in the `private` schema, which the Data API does not
-- expose and anon/authenticated cannot use.
-- =============================================================================

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Helpers (private)
-- -----------------------------------------------------------------------------

-- Parse a uuid without throwing, so malformed input gets our own error message
-- instead of a raw cast error.
create or replace function private.try_uuid(v text)
returns uuid
language sql
immutable
set search_path = ''
as $$
  select case
    when v ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then v::uuid
  end
$$;

-- Raise a client-facing error. `code` is a stable machine string the widget
-- maps to friendly copy; `detail` is human-readable.
create or replace function private.fail(code text, detail text default null)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception using message = code, detail = coalesce(detail, code), errcode = 'P0001';
end;
$$;

-- RSVPs are accepted only while the admin toggle is on AND the deadline
-- (if set) hasn't passed.
create or replace function private.rsvp_window_open()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select s.rsvp_open and (s.rsvp_deadline is null or now() < s.rsvp_deadline)
     from public.settings s where s.id),
    false)
$$;

-- Who gets the confirmation email: the party's explicit address, else the
-- first primary (non plus-one) guest with an email.
create or replace function private.party_recipient(p_party_id uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select nullif(btrim(p.confirmation_email), '') from public.parties p where p.id = p_party_id),
    (select g.email from public.guests g
      where g.party_id = p_party_id and not g.is_plus_one and nullif(btrim(g.email), '') is not null
      order by g.sort_order, g.created_at limit 1))
$$;

-- "raj.patel@gmail.com" -> "r***@gmail.com". Lets guests recognise where the
-- email goes without the RPC disclosing the address.
create or replace function private.mask_email(e text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when e is null or position('@' in e) = 0 then null
              else left(e, 1) || '***' || substr(e, position('@' in e)) end
$$;

-- Events a guest is attending (active events only).
create or replace function private.guest_attending(p_guest_id uuid)
returns uuid[]
language sql
stable
set search_path = ''
as $$
  select coalesce(array_agg(i.event_id), '{}')
  from public.invitations i
  join public.responses r on r.invitation_id = i.id and r.status = 'attending'
  join public.events e    on e.id = i.event_id and e.is_active
  where i.guest_id = p_guest_id
$$;

-- Events anyone in the party is attending.
create or replace function private.party_attending(p_party_id uuid)
returns uuid[]
language sql
stable
set search_path = ''
as $$
  select coalesce(array_agg(distinct i.event_id), '{}')
  from public.guests g
  join public.invitations i on i.guest_id = g.id
  join public.responses r   on r.invitation_id = i.id and r.status = 'attending'
  join public.events e      on e.id = i.event_id and e.is_active
  where g.party_id = p_party_id
$$;

-- Evaluate a question's show_if against a list of attended event ids.
-- Unknown / malformed conditions show the question (fail open on display,
-- never on authorization).
create or replace function private.show_if_ok(p_show_if jsonb, p_attending uuid[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_show_if is null or p_show_if = '{}'::jsonb then true
    when p_show_if ->> 'attending' = 'any'  then cardinality(p_attending) > 0
    when p_show_if ->> 'attending' = 'none' then cardinality(p_attending) = 0
    when p_show_if ? 'attending_event'
      then private.try_uuid(p_show_if ->> 'attending_event') = any (p_attending)
    else true
  end
$$;

-- Does question q apply to (party, guest, event) given current responses?
-- Same rules the widget uses to decide what to render:
--   party        once per party; show_if evaluated against the whole party
--   guest        per guest; default = only guests attending >= 1 event
--   guest_event  per guest per event they're ATTENDING (optionally bound to
--                one event)
create or replace function private.answer_applies(
  q public.questions, p_party_id uuid, p_guest_id uuid, p_event_id uuid)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  v_attending uuid[];
begin
  if not q.is_active then
    return false;
  end if;

  if q.scope = 'party' then
    if p_guest_id is not null or p_event_id is not null then return false; end if;
    return private.show_if_ok(q.show_if, private.party_attending(p_party_id));
  end if;

  -- guest / guest_event: the guest must belong to this party.
  if p_guest_id is null or not exists (
       select 1 from public.guests g where g.id = p_guest_id and g.party_id = p_party_id) then
    return false;
  end if;
  v_attending := private.guest_attending(p_guest_id);

  if q.scope = 'guest' then
    if p_event_id is not null then return false; end if;
    if q.show_if is null then return cardinality(v_attending) > 0; end if;
    return private.show_if_ok(q.show_if, v_attending);
  end if;

  -- guest_event
  if p_event_id is null then return false; end if;
  if q.event_id is not null and q.event_id <> p_event_id then return false; end if;
  if not (p_event_id = any (v_attending)) then return false; end if;
  return private.show_if_ok(q.show_if, v_attending);
end;
$$;

-- Validate + normalise one answer value for a question type.
-- Returns NULL for "empty" (caller deletes the answer); raises on bad input.
create or replace function private.normalize_answer(q public.questions, v jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  s     text;
  n     numeric;
  d     date;
  item  jsonb;
  out   jsonb := '[]'::jsonb;
begin
  if v is null or v = 'null'::jsonb then
    return null;
  end if;

  case q.type
  when 'short_text', 'long_text' then
    if jsonb_typeof(v) <> 'string' then perform private.fail('INVALID_ANSWER', q.label || ': expected text'); end if;
    s := btrim(v #>> '{}');
    if s = '' then return null; end if;
    -- Length caps keep a public endpoint from storing megabytes per answer.
    if (q.type = 'short_text' and length(s) > 500) or length(s) > 4000 then
      perform private.fail('INVALID_ANSWER', q.label || ': too long');
    end if;
    return to_jsonb(s);

  when 'single_select' then
    if jsonb_typeof(v) <> 'string' then perform private.fail('INVALID_ANSWER', q.label || ': expected a choice'); end if;
    if (v #>> '{}') = '' then return null; end if;
    -- Only values the admin defined; no free text smuggled into a select.
    if not (q.options ? (v #>> '{}')) then perform private.fail('INVALID_ANSWER', q.label || ': not a valid option'); end if;
    return v;

  when 'multi_select' then
    if jsonb_typeof(v) <> 'array' then perform private.fail('INVALID_ANSWER', q.label || ': expected a list'); end if;
    if jsonb_array_length(v) > 50 then perform private.fail('INVALID_ANSWER', q.label || ': too many choices'); end if;
    for item in select x from jsonb_array_elements(v) x loop
      if jsonb_typeof(item) <> 'string' or not (q.options ? (item #>> '{}')) then
        perform private.fail('INVALID_ANSWER', q.label || ': not a valid option');
      end if;
      if not (out @> jsonb_build_array(item)) then out := out || jsonb_build_array(item); end if;
    end loop;
    if jsonb_array_length(out) = 0 then return null; end if;
    return out;

  when 'yes_no' then
    if jsonb_typeof(v) <> 'boolean' then perform private.fail('INVALID_ANSWER', q.label || ': expected yes or no'); end if;
    return v;

  when 'number' then
    if jsonb_typeof(v) <> 'number' then perform private.fail('INVALID_ANSWER', q.label || ': expected a number'); end if;
    n := (v #>> '{}')::numeric;
    if abs(n) > 1000000
       or (jsonb_typeof(q.options) = 'object' and q.options ? 'min' and n < (q.options ->> 'min')::numeric)
       or (jsonb_typeof(q.options) = 'object' and q.options ? 'max' and n > (q.options ->> 'max')::numeric) then
      perform private.fail('INVALID_ANSWER', q.label || ': number out of range');
    end if;
    return v;

  when 'date' then
    if jsonb_typeof(v) <> 'string' then perform private.fail('INVALID_ANSWER', q.label || ': expected a date'); end if;
    s := v #>> '{}';
    if s = '' then return null; end if;
    if s !~ '^\d{4}-\d{2}-\d{2}$' then perform private.fail('INVALID_ANSWER', q.label || ': expected YYYY-MM-DD'); end if;
    begin
      d := s::date;   -- rejects 2027-02-30
    exception when others then
      perform private.fail('INVALID_ANSWER', q.label || ': not a real date');
    end;
    if (jsonb_typeof(q.options) = 'object' and q.options ? 'min' and d < (q.options ->> 'min')::date)
       or (jsonb_typeof(q.options) = 'object' and q.options ? 'max' and d > (q.options ->> 'max')::date) then
      perform private.fail('INVALID_ANSWER', q.label || ': date out of range');
    end if;
    return to_jsonb(s);
  end case;

  return null;
end;
$$;

revoke execute on all functions in schema private from public, anon, authenticated;

-- =============================================================================
-- Public RPCs
-- =============================================================================

-- -----------------------------------------------------------------------------
-- rsvp_public_settings(): what the widget needs before a party is found
-- (heading, "contact us" address, whether RSVPs are open). Nothing private.
-- -----------------------------------------------------------------------------
create or replace function public.rsvp_public_settings()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'couple_names',  s.couple_names,
    'contact_email', s.contact_email,
    'deadline',      s.rsvp_deadline,
    'timezone',      s.timezone,
    'rsvp_open',     private.rsvp_window_open())
  from public.settings s
  where s.id
$$;

-- -----------------------------------------------------------------------------
-- rsvp_search(full_name): "Find your invitation".
--
-- Threat: someone scraping the guest list by guessing names. Defences:
--   * input must look like a real full name (>= 2 words, >= 4 letters),
--     so "a b" or "Patel" can't fan out;
--   * BOTH the first name and the last name must match individually, so
--     "Raj Patel" does not return every Patel (and "Raj" != "Rajesh");
--   * if any exact match exists, only exact matches are returned;
--   * at most 3 rows, one per party;
--   * only party_id, party label, first name and last INITIAL — never
--     emails, phones, other party members or the list itself.
-- -----------------------------------------------------------------------------
create or replace function public.rsvp_search(full_name text)
returns table (party_id uuid, party_label text, first_name text, last_initial text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  q        text;
  words    text[];
  q_first  text;
  q_last   text;
  q_rest   text;
  -- Per-name trigram similarity required. 0.4 tolerates one-letter typos
  -- ("Shaw" ~ "Shah" = 0.43) but rejects prefixes ("Raj" ~ "Rajesh" = 0.38).
  c_threshold constant real := 0.4;
begin
  if full_name is null or length(full_name) > 200 then
    return;
  end if;

  q := public.normalize_name(full_name);
  words := regexp_split_to_array(q, ' ');
  if q = '' or array_length(words, 1) < 2 or length(replace(q, ' ', '')) < 4 then
    return;
  end if;

  q_first := words[1];
  q_last  := words[array_length(words, 1)];
  q_rest  := array_to_string(words[2:], ' ');   -- handles "De La Cruz"

  return query
  with candidates as (
    select g.party_id,
           g.first_name,
           g.last_name,
           extensions.similarity(g.search_name, q) as score
    from public.guests g
    where g.first_name is not null
      and g.last_name is not null
      and extensions.similarity(public.normalize_name(g.first_name), q_first) >= c_threshold
      and greatest(
            extensions.similarity(public.normalize_name(g.last_name), q_last),
            extensions.similarity(public.normalize_name(g.last_name), q_rest)) >= c_threshold
  ),
  best_per_party as (
    select distinct on (c.party_id) c.*
    from candidates c
    order by c.party_id, c.score desc
  ),
  filtered as (
    select b.* from best_per_party b
    -- If someone typed a name exactly, don't also show near-misses.
    where b.score = 1 or not exists (select 1 from best_per_party x where x.score = 1)
  )
  select f.party_id,
         p.label,
         f.first_name,
         upper(left(f.last_name, 1))
  from filtered f
  join public.parties p on p.id = f.party_id
  order by f.score desc, p.label
  limit 3;
end;
$$;

-- -----------------------------------------------------------------------------
-- rsvp_get_party(party_id): everything needed to render one party's form.
-- Party ids are random UUIDs only obtainable via a successful name search,
-- but we still return only what the form needs: no emails or phones (just
-- whether an email exists, masked), no notes/tags, no other parties.
-- Returns NULL if the party doesn't exist.
-- -----------------------------------------------------------------------------
create or replace function public.rsvp_get_party(party_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_party      public.parties;
  v_recipient  text;
  v_event_ids  uuid[];
  v_result     jsonb;
begin
  select * into v_party from public.parties p where p.id = rsvp_get_party.party_id;
  if not found then
    return null;
  end if;

  v_recipient := private.party_recipient(v_party.id);

  -- Active events this party has at least one invitation to.
  select coalesce(array_agg(distinct i.event_id), '{}') into v_event_ids
  from public.invitations i
  join public.guests g on g.id = i.guest_id and g.party_id = v_party.id
  join public.events e on e.id = i.event_id and e.is_active;

  select jsonb_build_object(
    'party', jsonb_build_object(
      'id',          v_party.id,
      'label',       v_party.label,
      'has_email',   v_recipient is not null,
      'email_hint',  private.mask_email(v_recipient)),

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
               'contact_email', s.contact_email,
               'deadline',      s.rsvp_deadline,
               'timezone',      s.timezone,
               'rsvp_open',     private.rsvp_window_open())
      from public.settings s where s.id)
  ) into v_result;

  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- rsvp_submit(party_id, payload): save a party's RSVP atomically.
--
-- payload = {
--   "responses": [{"guest_id": uuid, "event_id": uuid, "status": "attending"|"declined"}],
--   "guests":    [{"guest_id": uuid, "first_name": text, "last_name": text}],  -- plus-one names only
--   "answers":   [{"question_id": uuid, "guest_id": uuid|null, "event_id": uuid|null, "value": any}],
--   "email":     "optional@address"   -- used only if none is on file
-- }
-- Errors are raised with a stable code in `message` (RSVP_CLOSED,
-- PARTY_NOT_FOUND, INVALID_PAYLOAD, INVALID_ANSWER, INCOMPLETE,
-- PLUS_ONE_NAME_REQUIRED, REQUIRED_MISSING, TOO_MANY_REQUESTS). Any error
-- rolls back the whole submission.
-- -----------------------------------------------------------------------------
create or replace function public.rsvp_submit(party_id uuid, payload jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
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
  v_email       text;
  v_recipient   text;
  v_is_update   boolean;
  v_seen        uuid[] := '{}';
  v_changes     jsonb  := '[]';
  v_missing     text;
  v_queued      boolean := false;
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
  -- (and the confirmation-email queue) with thousands of submissions.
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

  -- ---- 4. Optional email (only fills a gap; never overwrites one on file,
  -- so a party id alone can't redirect someone's confirmations) -----------
  v_email := lower(nullif(btrim(coalesce(payload ->> 'email', '')), ''));
  v_recipient := private.party_recipient(v_party_id);
  if v_email is not null and v_recipient is null then
    if length(v_email) > 254 or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      perform private.fail('INVALID_PAYLOAD', 'That email address doesn''t look right');
    end if;
    update public.parties p set confirmation_email = v_email where p.id = v_party_id;
    v_recipient := v_email;
  end if;

  -- ---- 5. Log + confirmation email --------------------------------------
  insert into public.activity_log (party_id, action, actor, detail)
  values (v_party_id,
          case when v_is_update then 'rsvp_updated' else 'rsvp_submitted' end,
          'guest',
          jsonb_build_object('changes', v_changes));

  -- At most one queued confirmation per party: rapid edits collapse into a
  -- single email, rendered from the latest data when it's actually sent.
  if v_settings.confirmation_email_enabled and v_recipient is not null then
    update public.email_outbox o set to_email = v_recipient
    where o.party_id = v_party_id and o.kind = 'confirmation' and o.status = 'queued';
    if not found then
      insert into public.email_outbox (kind, to_email, to_name, party_id)
      select 'confirmation', v_recipient, p.label, p.id from public.parties p where p.id = v_party_id;
    end if;
    v_queued := true;
  end if;

  return jsonb_build_object(
    'ok',           true,
    'is_update',    v_is_update,
    'attending',    (select count(*) from public.guests g
                     where g.party_id = v_party_id and cardinality(private.guest_attending(g.id)) > 0),
    'email_queued', v_queued,
    'email_hint',   private.mask_email(v_recipient));
end;
$$;

-- -----------------------------------------------------------------------------
-- keepalive_ping(): a tiny write so the free project counts as active.
-- Takes no input and touches one fixed row, so it's safe to expose.
-- -----------------------------------------------------------------------------
create or replace function public.keepalive_ping()
returns timestamptz
language sql
volatile
security definer
set search_path = ''
as $$
  update public.keepalive k set pinged_at = now() where k.id = 1 returning k.pinged_at
$$;

-- -----------------------------------------------------------------------------
-- Grants: revoke the implicit PUBLIC grant, then allow exactly these.
-- -----------------------------------------------------------------------------
revoke execute on function public.rsvp_public_settings()       from public;
revoke execute on function public.rsvp_search(text)           from public;
revoke execute on function public.rsvp_get_party(uuid)         from public;
revoke execute on function public.rsvp_submit(uuid, jsonb)    from public;
revoke execute on function public.keepalive_ping()             from public;

grant execute on function public.rsvp_public_settings()        to anon, authenticated;
grant execute on function public.rsvp_search(text)            to anon, authenticated;
grant execute on function public.rsvp_get_party(uuid)          to anon, authenticated;
grant execute on function public.rsvp_submit(uuid, jsonb)     to anon, authenticated;
grant execute on function public.keepalive_ping()              to anon, authenticated;
