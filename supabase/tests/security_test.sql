-- =============================================================================
-- Security & RPC tests. Plain SQL (no pgTAP needed), self-contained fixtures,
-- everything inside one transaction that is ROLLED BACK at the end, so it is
-- safe to run against the hosted project, even with real data in it:
--
--   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/security_test.sql
--
-- Stops at the first failure with "FAIL: ...". Ends with "ALL TESTS PASSED".
-- =============================================================================
\set QUIET on
\pset tuples_only on
begin;

-- -----------------------------------------------------------------------------
-- Fixtures (as the migration owner)
-- -----------------------------------------------------------------------------
-- Make results independent of whatever data/settings exist.
update public.settings set rsvp_open = true, rsvp_deadline = null;
update public.questions set is_active = false;
insert into public.admins (email) values ('test-admin@example.test') on conflict do nothing;

do $$
declare
  e1 uuid; e2 uuid; pa uuid; pb uuid; a1 uuid; a2 uuid; ap uuid; b1 uuid; i int; px uuid;
begin
  insert into public.events (slug, name, starts_at) values ('zz-test-e1', 'Test E1', now() + interval '300 days') returning id into e1;
  insert into public.events (slug, name, starts_at) values ('zz-test-e2', 'Test E2', now() + interval '301 days') returning id into e2;

  insert into public.parties (label) values ('Test Party A') returning id into pa;
  insert into public.parties (label) values ('Test Party B') returning id into pb;

  insert into public.guests (party_id, first_name, last_name, phone, sort_order)
    values (pa, 'Zyxwa', 'Qwertyson', '+1 555-9999', 0) returning id into a1;
  insert into public.guests (party_id, first_name, last_name, sort_order)
    values (pa, 'Zyxwb', 'Qwertyson', 1) returning id into a2;
  insert into public.guests (party_id, is_plus_one, plus_one_of, sort_order)
    values (pa, true, a1, 2) returning id into ap;
  insert into public.guests (party_id, first_name, last_name, sort_order)
    values (pb, 'Zyxwc', 'Asdfington', 0) returning id into b1;

  insert into public.invitations (guest_id, event_id)
    values (a1, e1), (a1, e2), (a2, e1), (a2, e2), (ap, e1), (b1, e1);

  -- Five more parties sharing one name, to prove the 3-result cap.
  for i in 1..5 loop
    insert into public.parties (label) values ('Test Twin ' || i) returning id into px;
    insert into public.guests (party_id, first_name, last_name) values (px, 'Zyxtwin', 'Qwertyson');
  end loop;

  insert into public.questions (label, type, options, required, scope, event_id)
    values ('T meal', 'single_select', '["Veg", "Non-veg"]', true, 'guest_event', e2);
  insert into public.questions (label, type, required, scope, show_if)
    values ('T room block', 'yes_no', true, 'party', '{"attending": "any"}');
  insert into public.questions (label, type, scope)
    values ('T allergies', 'short_text', 'guest');

  perform set_config('t.e1', e1::text, true);  perform set_config('t.e2', e2::text, true);
  perform set_config('t.pa', pa::text, true);  perform set_config('t.pb', pb::text, true);
  perform set_config('t.a1', a1::text, true);  perform set_config('t.a2', a2::text, true);
  perform set_config('t.ap', ap::text, true);  perform set_config('t.b1', b1::text, true);
  perform set_config('t.q_meal', (select id::text from public.questions where label = 'T meal'), true);
  perform set_config('t.q_room', (select id::text from public.questions where label = 'T room block'), true);
  perform set_config('t.q_allergy', (select id::text from public.questions where label = 'T allergies'), true);
end;
$$;

-- -----------------------------------------------------------------------------
-- 1. Catalog checks
-- -----------------------------------------------------------------------------
do $$
declare r record;
begin
  -- RLS on every table in public.
  for r in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity loop
    raise exception 'FAIL: RLS disabled on public.%', r.relname;
  end loop;

  -- anon has no table privileges whatsoever.
  for r in select c.relname, p.priv from pg_class c join pg_namespace n on n.oid = c.relnamespace
           cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(priv)
           where n.nspname = 'public' and c.relkind in ('r', 'v', 'm')
             and has_table_privilege('anon', c.oid, p.priv) loop
    raise exception 'FAIL: anon has % on public.%', r.priv, r.relname;
  end loop;

  -- No RLS policy names anon or PUBLIC.
  for r in select tablename, policyname from pg_policies
           where schemaname = 'public' and (roles && array['anon', 'public']::name[]) loop
    raise exception 'FAIL: policy %.% applies to anon/public', r.tablename, r.policyname;
  end loop;

  -- anon may execute exactly the whitelisted RPCs and nothing else.
  for r in select p.oid::regprocedure as fn, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname in ('public', 'private')
             and has_function_privilege('anon', p.oid, 'EXECUTE')
             and p.proname not in ('rsvp_public_settings', 'rsvp_search', 'rsvp_get_party', 'rsvp_submit', 'keepalive_ping') loop
    raise exception 'FAIL: anon can execute %', r.fn;
  end loop;

  -- Every SECURITY DEFINER function pins search_path.
  for r in select p.oid::regprocedure as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname in ('public', 'private') and p.prosecdef
             and not exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%') loop
    raise exception 'FAIL: SECURITY DEFINER % has no pinned search_path', r.fn;
  end loop;

  -- The private schema isn't usable by API roles.
  if has_schema_privilege('anon', 'private', 'USAGE') or has_schema_privilege('authenticated', 'private', 'USAGE') then
    raise exception 'FAIL: API roles can use schema private';
  end if;
  raise notice 'PASS 1: catalog (RLS everywhere, no anon grants/policies, RPC whitelist, pinned search_path)';
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. anon cannot read or write any table directly
-- -----------------------------------------------------------------------------
set local role anon;
set local request.jwt.claims = '{"role": "anon"}';
do $$
declare t text; denied boolean;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r' loop
    denied := false;
    begin
      execute format('select 1 from public.%I limit 1', t);
    exception when insufficient_privilege then denied := true;
    end;
    if not denied then raise exception 'FAIL: anon could SELECT from public.%', t; end if;
  end loop;

  denied := false;
  begin
    insert into public.parties (label) values ('hacker');
  exception when insufficient_privilege then denied := true;
  end;
  if not denied then raise exception 'FAIL: anon could INSERT into parties'; end if;
  raise notice 'PASS 2: anon cannot select/insert on any table';
end;
$$;

-- -----------------------------------------------------------------------------
-- 3. rsvp_search: <= 3 results, no PII, sane input rules
-- -----------------------------------------------------------------------------
do $$
declare n int; cols text;
begin
  select count(*) into n from public.rsvp_search('Zyxtwin Qwertyson');
  if n <> 3 then raise exception 'FAIL: expected search capped at 3, got %', n; end if;

  -- Result shape is fixed: no phone/other-guest columns.
  select pg_get_function_result('public.rsvp_search(text)'::regprocedure) into cols;
  if cols ~* 'email|phone|guest_id' then raise exception 'FAIL: rsvp_search exposes %', cols; end if;

  if exists (select 1 from public.rsvp_search('Zyxwa Qwertyson') where last_initial <> 'Q' or length(last_initial) <> 1) then
    raise exception 'FAIL: search must return last initial only';
  end if;
  -- Exact match hides near-misses (Zyxwb / Zyxtwin are not returned).
  select count(*) into n from public.rsvp_search('Zyxwa Qwertyson');
  if n <> 1 then raise exception 'FAIL: exact-match search returned % rows', n; end if;

  -- Single word / too short / surname-only searches return nothing.
  select count(*) into n from (
    select * from public.rsvp_search('Qwertyson') union all
    select * from public.rsvp_search('Z Q') union all
    select * from public.rsvp_search('') union all
    select * from public.rsvp_search(null) union all
    select * from public.rsvp_search(repeat('x ', 150))) s;
  if n <> 0 then raise exception 'FAIL: weak searches returned % rows', n; end if;
  raise notice 'PASS 3: anon search returns <= 3 rows, no PII';
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. rsvp_get_party: no phones/notes leak; no email anywhere
-- -----------------------------------------------------------------------------
do $$
declare j jsonb; s text;
begin
  j := public.rsvp_get_party(current_setting('t.pa')::uuid);
  s := j::text;
  if s like '%555-9999%' or s like '%"phone"%' or s like '%"notes"%' then
    raise exception 'FAIL: rsvp_get_party leaks PII: %', s;
  end if;
  if s like '%Asdfington%' then raise exception 'FAIL: rsvp_get_party leaks another party'; end if;
  if s ilike '%email%' then raise exception 'FAIL: rsvp_get_party still mentions email: %', s; end if;
  if (j -> 'party' ->> 'has_phone')::boolean is not true or j -> 'party' ->> 'phone_hint' <> '••• 9999' then
    raise exception 'FAIL: phone hint wrong: %', j -> 'party';
  end if;
  if jsonb_array_length(j -> 'events') <> 2 or jsonb_array_length(j -> 'guests') <> 3 then
    raise exception 'FAIL: unexpected party shape';
  end if;
  if public.rsvp_get_party('00000000-0000-0000-0000-000000000000') is not null then
    raise exception 'FAIL: unknown party should return null';
  end if;
  raise notice 'PASS 4: rsvp_get_party returns no PII';
end;
$$;

-- -----------------------------------------------------------------------------
-- 5. rsvp_submit validation (each call that should fail must fail with the
--    right code; failed calls roll back to their own savepoint)
-- -----------------------------------------------------------------------------
create or replace function pg_temp.expect_error(p_party uuid, p_payload jsonb, p_code text, p_label text)
returns void language plpgsql as $$
declare got text := 'no error';
begin
  begin
    perform public.rsvp_submit(p_party, p_payload);
  exception when others then got := sqlerrm;
  end;
  if got <> p_code then
    raise exception 'FAIL: % — expected %, got %', p_label, p_code, got;
  end if;
end;
$$;

do $$
declare
  pa uuid := current_setting('t.pa')::uuid;
  pb uuid := current_setting('t.pb')::uuid;
  a1 text := current_setting('t.a1'); a2 text := current_setting('t.a2');
  ap text := current_setting('t.ap'); b1 text := current_setting('t.b1');
  e1 text := current_setting('t.e1'); e2 text := current_setting('t.e2');
  q_meal text := current_setting('t.q_meal'); q_room text := current_setting('t.q_room');
  q_allergy text := current_setting('t.q_allergy');
  -- A valid, complete submission for party A.
  ok_responses jsonb;
  ok_answers jsonb;
  r jsonb;
begin
  ok_responses := jsonb_build_array(
    jsonb_build_object('guest_id', a1, 'event_id', e1, 'status', 'attending'),
    jsonb_build_object('guest_id', a1, 'event_id', e2, 'status', 'attending'),
    jsonb_build_object('guest_id', a2, 'event_id', e1, 'status', 'attending'),
    jsonb_build_object('guest_id', a2, 'event_id', e2, 'status', 'declined'),
    jsonb_build_object('guest_id', ap, 'event_id', e1, 'status', 'declined'));
  ok_answers := jsonb_build_array(
    jsonb_build_object('question_id', q_meal, 'guest_id', a1, 'event_id', e2, 'value', 'Veg'),
    jsonb_build_object('question_id', q_room, 'value', true),
    jsonb_build_object('question_id', q_allergy, 'guest_id', a2, 'value', 'Peanuts'));

  -- Cross-party: RSVP for party B's guest through party A's id.
  perform pg_temp.expect_error(pa, jsonb_build_object('responses',
    ok_responses || jsonb_build_array(jsonb_build_object('guest_id', b1, 'event_id', e1, 'status', 'attending'))),
    'INVALID_PAYLOAD', 'cross-party response');
  -- Cross-party: answer attached to party B's guest.
  perform pg_temp.expect_error(pa, jsonb_build_object('responses', ok_responses, 'answers',
    ok_answers || jsonb_build_array(jsonb_build_object('question_id', q_allergy, 'guest_id', b1, 'value', 'x'))),
    'INVALID_PAYLOAD', 'cross-party answer');
  -- Cross-party: renaming party B's guest.
  perform pg_temp.expect_error(pa, jsonb_build_object('guests',
    jsonb_build_array(jsonb_build_object('guest_id', b1, 'first_name', 'Pwned'))),
    'INVALID_PAYLOAD', 'cross-party rename');
  -- Renaming a non-plus-one guest in your own party.
  perform pg_temp.expect_error(pa, jsonb_build_object('guests',
    jsonb_build_array(jsonb_build_object('guest_id', a2, 'first_name', 'Renamed'))),
    'INVALID_PAYLOAD', 'rename invited guest');
  -- Event they're not invited to (plus-one isn't invited to e2).
  perform pg_temp.expect_error(pa, jsonb_build_object('responses',
    jsonb_build_array(jsonb_build_object('guest_id', ap, 'event_id', e2, 'status', 'attending'))),
    'INVALID_PAYLOAD', 'uninvited event');
  perform pg_temp.expect_error(pa, jsonb_build_object('responses',
    jsonb_build_array(jsonb_build_object('guest_id', a1, 'event_id', e1, 'status', 'maybe'))),
    'INVALID_PAYLOAD', 'bad status');
  perform pg_temp.expect_error(pa, '"just a string"'::jsonb, 'INVALID_PAYLOAD', 'non-object payload');
  perform pg_temp.expect_error(pa, jsonb_build_object('responses', 'nope'), 'INVALID_PAYLOAD', 'non-array responses');
  perform pg_temp.expect_error(pa, jsonb_build_object('responses',
    jsonb_build_array(jsonb_build_object('guest_id', 'not-a-uuid', 'event_id', e1, 'status', 'attending'))),
    'INVALID_PAYLOAD', 'garbage uuid');
  perform pg_temp.expect_error('00000000-0000-0000-0000-000000000000', '{}'::jsonb, 'PARTY_NOT_FOUND', 'unknown party');

  -- Business rules.
  perform pg_temp.expect_error(pa, jsonb_build_object('responses', ok_responses - 0, 'answers', ok_answers),
    'INCOMPLETE', 'missing a response');
  perform pg_temp.expect_error(pa, jsonb_build_object('responses', ok_responses),
    'REQUIRED_MISSING', 'required questions');
  perform pg_temp.expect_error(pa, jsonb_build_object('responses', ok_responses, 'answers',
    jsonb_build_array(jsonb_build_object('question_id', q_meal, 'guest_id', a1, 'event_id', e2, 'value', 'Pizza'),
                      jsonb_build_object('question_id', q_room, 'value', true))),
    'INVALID_ANSWER', 'select value outside options');
  perform pg_temp.expect_error(pa, jsonb_build_object('responses', ok_responses, 'answers',
    ok_answers || jsonb_build_array(jsonb_build_object('question_id', q_allergy, 'guest_id', a1, 'value', repeat('x', 501)))),
    'INVALID_ANSWER', 'text length cap');
  perform pg_temp.expect_error(pa, jsonb_build_object('responses',
    jsonb_set(ok_responses, '{4,status}', '"attending"'), 'answers', ok_answers),
    'PLUS_ONE_NAME_REQUIRED', 'unnamed plus-one attending');

  -- Happy path.
  r := public.rsvp_submit(pa, jsonb_build_object('responses', ok_responses, 'answers', ok_answers));
  if not (r ->> 'ok')::boolean or (r ->> 'is_update')::boolean or (r ->> 'attending')::int <> 2
     or r::text ilike '%email%' then
    raise exception 'FAIL: happy path returned %', r;
  end if;
  -- Edit: plus-one now named and attending; a1 declines e2 so the meal answer must be dropped.
  r := public.rsvp_submit(pa, jsonb_build_object(
    'guests', jsonb_build_array(jsonb_build_object('guest_id', ap, 'first_name', 'Plus', 'last_name', 'One')),
    'responses', jsonb_set(jsonb_set(ok_responses, '{4,status}', '"attending"'), '{1,status}', '"declined"'),
    'answers', jsonb_build_array(jsonb_build_object('question_id', q_room, 'value', false)),
    -- A phone in the payload must never replace the one on file.
    'phone', '+15550000000'));
  if not (r ->> 'is_update')::boolean or (r ->> 'attending')::int <> 3 then
    raise exception 'FAIL: update returned %', r;
  end if;
  raise notice 'PASS 5: rsvp_submit rejects cross-party, invalid and incomplete input; accepts valid input';
end;
$$;

reset role;
do $$
declare pa uuid := current_setting('t.pa')::uuid;
begin
  if exists (select 1 from public.answers where question_id = current_setting('t.q_meal')::uuid and party_id = pa) then
    raise exception 'FAIL: stale meal answer not removed after decline';
  end if;
  if (select first_name from public.guests where id = current_setting('t.ap')::uuid) <> 'Plus' then
    raise exception 'FAIL: plus-one name not saved';
  end if;
  if (select count(*) from public.activity_log where party_id = pa) <> 2 then
    raise exception 'FAIL: expected 2 activity_log rows';
  end if;
  if (select first_name from public.guests where id = current_setting('t.b1')::uuid) <> 'Zyxwc' then
    raise exception 'FAIL: other party was modified';
  end if;
  if (select phone from public.guests where id = current_setting('t.a1')::uuid) <> '+1 555-9999' then
    raise exception 'FAIL: submitted phone overwrote the number on file';
  end if;
  -- Rate limit: 30 submissions per party per hour (2 so far + 28 = 30; the next is refused).
  insert into public.activity_log (party_id, action, actor, detail)
  select pa, 'rsvp_updated', 'guest', '{"rate_test": true}' from generate_series(1, 28);
  perform pg_temp.expect_error(pa, '{}'::jsonb, 'TOO_MANY_REQUESTS', '31st submit in an hour');
  delete from public.activity_log where detail ->> 'rate_test' = 'true';
  raise notice 'PASS 6: side effects (stale answers dropped, log written, other party untouched, phone not overwritten, rate limit)';

  -- Closed / past-deadline RSVPs are rejected server-side.
  update public.settings set rsvp_open = false;
end;
$$;

set local role anon;
set local request.jwt.claims = '{"role": "anon"}';
do $$
begin
  perform pg_temp.expect_error(current_setting('t.pa')::uuid, '{}'::jsonb, 'RSVP_CLOSED', 'rsvp_open = false');
end;
$$;
reset role;
update public.settings set rsvp_open = true, rsvp_deadline = now() - interval '1 minute';
set local role anon;
set local request.jwt.claims = '{"role": "anon"}';
do $$
begin
  perform pg_temp.expect_error(current_setting('t.pa')::uuid, '{}'::jsonb, 'RSVP_CLOSED', 'deadline passed');
  raise notice 'PASS 7: closed toggle and deadline enforced';
end;
$$;

-- -----------------------------------------------------------------------------
-- 8. Signed-in NON-admin sees and changes nothing
-- -----------------------------------------------------------------------------
reset role;
set local role authenticated;
set local request.jwt.claims = '{"role": "authenticated", "email": "stranger@example.test"}';
do $$
declare t text; n int; blocked boolean := false;
begin
  if public.is_admin() then raise exception 'FAIL: stranger is admin'; end if;
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r' loop
    execute format('select count(*) from public.%I', t) into n;
    if n <> 0 then raise exception 'FAIL: non-admin sees % rows in public.%', n, t; end if;
  end loop;
  begin
    insert into public.parties (label) values ('sneaky');
  exception when insufficient_privilege then blocked := true;   -- RLS violation
  end;
  if not blocked then raise exception 'FAIL: non-admin could insert'; end if;
  update public.settings set rsvp_open = false;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL: non-admin could update settings'; end if;
  begin
    insert into public.admins (email) values ('stranger@example.test');
    raise exception 'FAIL: non-admin could add themselves as admin';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS 8: authenticated non-admin sees nothing and cannot write';
end;
$$;

-- -----------------------------------------------------------------------------
-- 9. Admin can read & write (incl. guests, whose generated column calls
--    normalize_name), but cannot delete the last admin
-- -----------------------------------------------------------------------------
reset role;
set local role authenticated;
set local request.jwt.claims = '{"role": "authenticated", "email": "Test-Admin@example.test"}';
do $$
declare n int; blocked boolean := false;
begin
  if not public.is_admin() then raise exception 'FAIL: admin not recognised (email case-insensitive)'; end if;
  select count(*) into n from public.parties;
  if n = 0 then raise exception 'FAIL: admin sees no parties'; end if;
  insert into public.guests (party_id, first_name, last_name)
    values (current_setting('t.pb')::uuid, 'Ádmin', 'Added');
  if not exists (select 1 from public.guests where search_name = 'admin added') then
    raise exception 'FAIL: admin insert / search_name';
  end if;
  begin
    delete from public.admins;
  exception when others then blocked := sqlerrm like '%last admin%';
  end;
  if not blocked then raise exception 'FAIL: could delete every admin'; end if;
  raise notice 'PASS 9: admin has full access; last admin protected';
end;
$$;

-- anon JWT claiming an admin email is still not admin (role must be authenticated).
reset role;
set local role anon;
set local request.jwt.claims = '{"role": "anon", "email": "test-admin@example.test"}';
do $$
declare denied boolean := false;
begin
  begin
    perform public.is_admin();
  exception when insufficient_privilege then denied := true;
  end;
  if not denied then raise exception 'FAIL: anon can call is_admin()'; end if;
  raise notice 'PASS 10: anon cannot use is_admin()';
end;
$$;

-- -----------------------------------------------------------------------------
-- 11. Admin RPCs: refused for non-admins, correct for admins
-- -----------------------------------------------------------------------------
reset role;
set local role authenticated;
set local request.jwt.claims = '{"role": "authenticated", "email": "stranger@example.test"}';
do $$
declare got text;
begin
  begin perform public.admin_dashboard(); got := 'no error'; exception when others then got := sqlerrm; end;
  if got <> 'NOT_ADMIN' then raise exception 'FAIL: non-admin admin_dashboard -> %', got; end if;
  begin perform public.admin_import('[]'::jsonb, false); got := 'no error'; exception when others then got := sqlerrm; end;
  if got <> 'NOT_ADMIN' then raise exception 'FAIL: non-admin admin_import -> %', got; end if;
  raise notice 'PASS 11: admin RPCs refuse non-admins';
end;
$$;

reset role;
set local role authenticated;
set local request.jwt.claims = '{"role": "authenticated", "email": "test-admin@example.test"}';
do $$
declare d jsonb; ev jsonb; res jsonb; n int; got text; pid uuid;
begin
  d := public.admin_dashboard();
  select x into ev from jsonb_array_elements(d -> 'events') x where x ->> 'name' = 'Test E1';
  -- Party A responded earlier in this test: a1+a2+plus-one attending E1 (3 invited from A + 1 from B)
  if (ev ->> 'invited')::int <> 4 or (ev ->> 'attending')::int <> 3 or (ev ->> 'pending')::int <> 1 then
    raise exception 'FAIL: dashboard E1 counts wrong: %', ev;
  end if;
  if (select count(*) from jsonb_array_elements(d -> 'answers') x where x ->> 'label' = 'T room block') <> 1 then
    raise exception 'FAIL: dashboard missing answer summary';
  end if;
  if jsonb_array_length(public.admin_guest_list() -> 'parties') < 2 then
    raise exception 'FAIL: admin_guest_list empty';
  end if;

  -- Import: dry run changes nothing; errors block everything; real run applies.
  res := public.admin_import(jsonb_build_array(
    jsonb_build_object('party_key', 'zz-import', 'party_label', 'Imported Family', 'first_name', 'Imp', 'last_name', 'One',
                       'events', 'zz-test-e1', 'plus_one', 'yes'),
    jsonb_build_object('party_key', 'zz-import', 'first_name', 'Imp', 'last_name', 'Two', 'is_child', 'yes', 'events', 'zz-test-e1')), true);
  if (res ->> 'applied')::boolean or (res ->> 'guests_created')::int <> 2 or (res ->> 'plus_ones_created')::int <> 1
     or exists (select 1 from public.parties where external_key = 'zz-import') then
    raise exception 'FAIL: dry run wrong or not rolled back: %', res;
  end if;
  res := public.admin_import(jsonb_build_array(
    jsonb_build_object('party_key', 'zz-import', 'party_label', 'Imported Family', 'first_name', 'Imp'),
    jsonb_build_object('party_key', 'zz-import', 'first_name', 'Bad', 'events', 'no-such-event')), false);
  if (res ->> 'applied')::boolean or jsonb_array_length(res -> 'errors') <> 1
     or exists (select 1 from public.parties where external_key = 'zz-import') then
    raise exception 'FAIL: import with errors must apply nothing: %', res;
  end if;
  res := public.admin_import(jsonb_build_array(
    jsonb_build_object('party_key', 'zz-import', 'party_label', 'Imported Family', 'first_name', 'Imp', 'last_name', 'One',
                       'events', 'zz-test-e1', 'plus_one', 'yes')), false);
  select count(*) into n from public.guests g join public.parties p on p.id = g.party_id
    join public.invitations i on i.guest_id = g.id where p.external_key = 'zz-import';
  if not (res ->> 'applied')::boolean or n <> 2 then
    raise exception 'FAIL: import did not apply (% invitations): %', n, res;
  end if;
  -- Re-import is an update, not a duplicate.
  res := public.admin_import(jsonb_build_array(
    jsonb_build_object('party_key', 'zz-import', 'first_name', 'Imp', 'last_name', 'One', 'phone', '+1 555-0000')), false);
  if (res ->> 'guests_updated')::int <> 1 or (res ->> 'guests_created')::int <> 0 then
    raise exception 'FAIL: re-import duplicated: %', res;
  end if;

  -- Simple format: "family" groups rows; admin-added families/guests are
  -- matched by guest name; blank events = every active event.
  insert into public.parties (label) values ('placeholder') returning id into pid;
  insert into public.guests (party_id, first_name, last_name, sort_order) values (pid, 'Sim', 'Old', 1);
  res := public.admin_import(jsonb_build_array(
    jsonb_build_object('family', 'Sims', 'first_name', 'Sim', 'last_name', 'Old', 'phone', '+1 555 0101'),
    jsonb_build_object('family', 'sims', 'first_name', 'Sim', 'last_name', 'New'),
    jsonb_build_object('family', 'Bran', 'first_name', 'Bran', 'last_name', 'Zz', 'events', 'zz-test-e2')), false);
  if not (res ->> 'applied')::boolean or (res ->> 'parties_created')::int <> 1 or (res ->> 'parties_updated')::int <> 1
     or (res ->> 'guests_created')::int <> 2 or (res ->> 'guests_updated')::int <> 1 then
    raise exception 'FAIL: simple import counts: %', res;
  end if;
  if (select count(*) from public.guests where party_id = pid and not is_plus_one) <> 2
     or (select label from public.parties where id = pid) <> 'Sim Old & Sim New'
     or (select phone from public.guests where party_id = pid and last_name = 'Old') <> '+1 555 0101' then
    raise exception 'FAIL: simple import duplicated an admin-added family or guest';
  end if;
  if (select count(*) from public.invitations i join public.guests g on g.id = i.guest_id
      where g.party_id = pid and g.last_name = 'New')
     <> (select count(*) from public.events where is_active)
     or (select count(*) from public.invitations i join public.guests g on g.id = i.guest_id
         where g.first_name = 'Bran') <> 1 then
    raise exception 'FAIL: simple import events (blank = all, listed = only those)';
  end if;
  res := public.admin_import(jsonb_build_array(jsonb_build_object('first_name', 'Nofam')), true);
  if (res -> 'errors' -> 0 ->> 'message') <> 'Family is required' then
    raise exception 'FAIL: missing family not reported: %', res;
  end if;

  -- Admin RSVP override is logged as admin_edit with the admin's email.
  insert into public.responses (invitation_id, status, source)
  select i.id, 'attending', 'admin' from public.invitations i
  where i.guest_id = current_setting('t.b1')::uuid;
  if not exists (select 1 from public.activity_log where action = 'admin_edit' and actor = 'test-admin@example.test'
                 and party_id = current_setting('t.pb')::uuid) then
    raise exception 'FAIL: admin edit not logged';
  end if;

  -- Questions with answers can't be deleted; events with responses can't be deleted.
  begin delete from public.questions where id = current_setting('t.q_room')::uuid; got := 'deleted';
  exception when others then got := sqlerrm; end;
  if got <> 'QUESTION_HAS_ANSWERS' then raise exception 'FAIL: question delete -> %', got; end if;
  begin delete from public.events where id = current_setting('t.e1')::uuid; got := 'deleted';
  exception when others then got := sqlerrm; end;
  if got <> 'EVENT_HAS_RESPONSES' then raise exception 'FAIL: event delete -> %', got; end if;
  raise notice 'PASS 12: dashboard, guest list, import (dry run / atomic / upsert), audit log, delete guards';
end;
$$;

-- -----------------------------------------------------------------------------
-- 13. Email is gone: no email tables, columns or functions remain (0012).
-- -----------------------------------------------------------------------------
reset role;
do $$
declare bad text;
begin
  select string_agg(table_name || '.' || column_name, ', ') into bad
  from information_schema.columns
  where table_schema in ('public', 'private') and column_name ilike '%email%' and table_name <> 'admins';
  if bad is not null then raise exception 'FAIL: email columns remain: %', bad; end if;
  if to_regclass('public.email_outbox') is not null or to_regclass('public.email_campaigns') is not null
     or to_regclass('public.outbox_state') is not null then
    raise exception 'FAIL: email tables remain';
  end if;
  select string_agg(p.proname, ', ') into bad from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'private') and (p.proname ilike '%email%' or p.proname ilike '%outbox%');
  if bad is not null then raise exception 'FAIL: email functions remain: %', bad; end if;
  raise notice 'PASS 13: no email tables, columns or functions remain';
end;
$$;

-- 14. "Bringing a guest?" for every family + required phone (0011, 0014).
-- No plus-one row until the guest says yes.
reset role;
do $$
declare pid uuid; g1 uuid; g2 uuid; po uuid; ev uuid; r jsonb;
begin
  update public.settings set auto_plus_one = true, rsvp_open = true, rsvp_deadline = null;
  update public.questions set is_active = false;   -- test rolls back
  select id into ev from public.events where is_active order by starts_at limit 1;
  insert into public.parties (label) values ('Auto PO family') returning id into pid;
  insert into public.guests (party_id, first_name, sort_order) values (pid, 'Ana', 10) returning id into g1;
  insert into public.guests (party_id, first_name, sort_order) values (pid, 'Ben', 20) returning id into g2;
  insert into public.invitations (guest_id, event_id) values (g1, ev), (g2, ev);
  if exists (select 1 from public.guests where party_id = pid and is_plus_one) then
    raise exception 'FAIL: a plus-one row was added automatically';
  end if;
  -- The form still offers one plus-one, hosted by the first guest, invited where they are.
  set local role anon;
  r := public.rsvp_get_party(pid);
  select (x ->> 'id')::uuid into po from jsonb_array_elements(r -> 'guests') x where (x ->> 'is_plus_one')::boolean;
  if po is null or (select count(*) from jsonb_array_elements(r -> 'guests') x where (x ->> 'is_plus_one')::boolean) <> 1
     or (select x ->> 'plus_one_of' from jsonb_array_elements(r -> 'guests') x where (x ->> 'is_plus_one')::boolean) <> g1::text
     or not ((r -> 'events' -> 0 -> 'guest_ids') @> to_jsonb(po)) then
    raise exception 'FAIL: virtual plus-one not offered: %', r;
  end if;
  -- No phone on file and none given -> PHONE_REQUIRED (nothing saved).
  perform pg_temp.expect_error(pid, jsonb_build_object('responses', jsonb_build_array(
    jsonb_build_object('guest_id', g1, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', g2, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', po, 'event_id', ev, 'status', 'declined'))),
    'PHONE_REQUIRED', 'party without a phone');
  perform pg_temp.expect_error(pid, jsonb_build_object('phone', '555-1234', 'responses', jsonb_build_array(
    jsonb_build_object('guest_id', g1, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', g2, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', po, 'event_id', ev, 'status', 'declined'))),
    'INVALID_PAYLOAD', 'phone without country code');
  -- "Not bringing a guest": saved, and still no plus-one row.
  r := public.rsvp_submit(pid, jsonb_build_object('phone', '+1 (555) 010-9999', 'responses', jsonb_build_array(
    jsonb_build_object('guest_id', g1, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', g2, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', po, 'event_id', ev, 'status', 'declined')),
    'guests', jsonb_build_array(jsonb_build_object('guest_id', po, 'first_name', '', 'last_name', ''))));
  if not (r ->> 'ok')::boolean or r ->> 'phone_hint' <> '••• 9999' then raise exception 'FAIL: submit with phone returned %', r; end if;
  reset role;
  if exists (select 1 from public.guests where party_id = pid and is_plus_one) then
    raise exception 'FAIL: declining the guest created a plus-one row';
  end if;
  -- Attending without a name is refused (and creates nothing).
  set local role anon;
  perform pg_temp.expect_error(pid, jsonb_build_object('responses', jsonb_build_array(
    jsonb_build_object('guest_id', g1, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', g2, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', po, 'event_id', ev, 'status', 'attending'))),
    'PLUS_ONE_NAME_REQUIRED', 'unnamed guest attending');
  -- "Bringing a guest": the plus-one is created, named, and RSVPd. The phone on file isn't overwritten.
  r := public.rsvp_submit(pid, jsonb_build_object('phone', '+15550000000', 'responses', jsonb_build_array(
    jsonb_build_object('guest_id', g1, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', g2, 'event_id', ev, 'status', 'attending'),
    jsonb_build_object('guest_id', po, 'event_id', ev, 'status', 'attending')),
    'guests', jsonb_build_array(jsonb_build_object('guest_id', po, 'first_name', 'Cara', 'last_name', 'Zed'))));
  if (r ->> 'attending')::int <> 3 then raise exception 'FAIL: bringing a guest -> %', r; end if;
  reset role;
  if (select first_name from public.guests where id = po and party_id = pid and is_plus_one and plus_one_of = g1) is distinct from 'Cara' then
    raise exception 'FAIL: plus-one not created with the name';
  end if;
  if (select count(*) from jsonb_array_elements(public.rsvp_get_party(pid) -> 'guests') x where (x ->> 'is_plus_one')::boolean) <> 1 then
    raise exception 'FAIL: a second plus-one offered after the real one exists';
  end if;
  if (select phone from public.guests where id = g1) <> '+15550109999' then
    raise exception 'FAIL: phone stored as %', (select phone from public.guests where id = g1);
  end if;
  delete from public.invitations where guest_id = g1 and event_id = ev;
  if exists (select 1 from public.invitations where guest_id = po and event_id = ev) then
    raise exception 'FAIL: plus-one invitation not removed with host''s';
  end if;
  update public.settings set auto_plus_one = false;
  raise notice 'PASS 14: "bringing a guest?" for every family, plus-one only created on yes, phone required';
end;
$$;

-- 15. Families are named from their guests (migration 0009).
reset role;
do $$
declare pid uuid; g uuid;
begin
  insert into public.parties (label) values ('typed name') returning id into pid;
  insert into public.guests (party_id, first_name, last_name, sort_order) values (pid, 'Deep', 'Mistry', 10) returning id into g;
  if (select label from public.parties where id = pid) <> 'Deep Mistry' then raise exception 'FAIL: 1 person -> %', (select label from public.parties where id = pid); end if;
  insert into public.guests (party_id, first_name, last_name, sort_order) values (pid, 'Nikhita', 'Mistry', 20);
  if (select label from public.parties where id = pid) <> 'Deep & Nikhita Mistry' then raise exception 'FAIL: 2 same -> %', (select label from public.parties where id = pid); end if;
  update public.guests set last_name = 'Shah' where party_id = pid and first_name = 'Nikhita';
  if (select label from public.parties where id = pid) <> 'Deep Mistry & Nikhita Shah' then raise exception 'FAIL: 2 diff -> %', (select label from public.parties where id = pid); end if;
  insert into public.guests (party_id, first_name, last_name, sort_order) values (pid, 'Ashish', 'Mistry', 30);
  if (select label from public.parties where id = pid) <> 'Mistry Family' then raise exception 'FAIL: 3+ -> %', (select label from public.parties where id = pid); end if;
  delete from public.guests where party_id = pid and first_name in ('Ashish', 'Nikhita');
  if (select label from public.parties where id = pid) <> 'Deep Mistry' then raise exception 'FAIL: after delete -> %', (select label from public.parties where id = pid); end if;
  raise notice 'PASS 15: family names follow their guests';
end;
$$;

-- 16. Adding families (admin or import) adds only the people listed (0014).
reset role;
do $$
declare pid uuid; ev uuid;
begin
  update public.settings set auto_plus_one = true;
  select id into ev from public.events where is_active order by starts_at limit 1;
  insert into public.parties (label) values ('x') returning id into pid;
  with g as (insert into public.guests (party_id, first_name, last_name, sort_order)
             values (pid, 'Maruti', 'K', 10), (pid, 'Shree', 'K', 20), (pid, 'Lokesh', 'K', 30) returning id)
  insert into public.invitations (guest_id, event_id) select id, ev from g;
  if exists (select 1 from public.guests where party_id = pid and is_plus_one) then
    raise exception 'FAIL: adding a family created a plus-one';
  end if;
  update public.settings set auto_plus_one = false;
  raise notice 'PASS 16: adding a family adds only the people listed';
end;
$$;

reset role;
\echo 'ALL TESTS PASSED'
rollback;
