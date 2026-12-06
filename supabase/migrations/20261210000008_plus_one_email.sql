-- 0008: every family may bring a guest; an email is required to RSVP.
--
-- 1. settings.auto_plus_one (default off, so existing behaviour and tests are
--    unchanged until the couple turns it on). When on:
--    * the FIRST guest added to a party gets one optional, unnamed plus-one;
--    * a plus-one's invitations follow its host's (added/removed together).
--    Guests then answer one "Bringing a guest?" question on the RSVP form.
-- 2. rsvp_submit now requires an email when the party has none on file
--    (EMAIL_REQUIRED). It still never overwrites an address on file.

alter table public.settings add column auto_plus_one boolean not null default false;

-- ---------------------------------------------------------------------------
-- Auto plus-one: on the first primary guest of a party.
-- SECURITY DEFINER so it works the same for admin inserts and the CSV import;
-- it only ever touches the party the new guest belongs to.
-- ---------------------------------------------------------------------------
create or replace function private.auto_plus_one_on_guest()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select s.auto_plus_one from public.settings s where s.id) then
    return null;
  end if;
  -- only for the party's first primary guest, and only if it has no plus-one yet
  if exists (select 1 from public.guests g
             where g.party_id = new.party_id and g.id <> new.id and not g.is_plus_one)
     or exists (select 1 from public.guests g where g.party_id = new.party_id and g.is_plus_one) then
    return null;
  end if;
  insert into public.guests (party_id, is_plus_one, plus_one_of, sort_order, external_key)
  values (new.party_id, true, new.id, new.sort_order + 1,
          case when new.external_key is null then null else new.external_key || ':plus1' end)
  on conflict do nothing;
  update public.guests g set plus_one_allowed = true where g.id = new.id;
  return null;
end;
$$;

create trigger guests_auto_plus_one
  after insert on public.guests
  for each row when (not new.is_plus_one)
  execute function private.auto_plus_one_on_guest();

-- A plus-one follows its host's invitations.
create or replace function private.mirror_plus_one_invitation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select s.auto_plus_one from public.settings s where s.id) then
    return null;
  end if;
  if tg_op = 'INSERT' then
    insert into public.invitations (guest_id, event_id)
    select g.id, new.event_id from public.guests g
    where g.plus_one_of = new.guest_id and g.is_plus_one
    on conflict (guest_id, event_id) do nothing;
  else
    delete from public.invitations i
    using public.guests g
    where g.plus_one_of = old.guest_id and g.is_plus_one
      and i.guest_id = g.id and i.event_id = old.event_id;
  end if;
  return null;
end;
$$;

create trigger invitations_mirror_plus_one
  after insert or delete on public.invitations
  for each row execute function private.mirror_plus_one_invitation();

revoke all on function private.auto_plus_one_on_guest() from public;
revoke all on function private.mirror_plus_one_invitation() from public;

-- ---------------------------------------------------------------------------
-- rsvp_submit: unchanged except the required-email check in step 4.
-- ---------------------------------------------------------------------------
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

  -- ---- 4. Email (required if none on file; only fills a gap; never overwrites one on file,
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
  -- Required since migration 0008: the couple emails every party, so a party
  -- with no address on file must give one. Raising here rolls back the whole
  -- submission, so nothing is half-saved.
  if v_recipient is null then
    perform private.fail('EMAIL_REQUIRED', 'Please add an email address so we can send you wedding updates');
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
