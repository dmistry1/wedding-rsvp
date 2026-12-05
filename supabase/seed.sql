-- =============================================================================
-- DUMMY seed data for development. All names/emails are fictional.
--
-- Re-runnable: wipes and re-creates parties, guests, events, questions and
-- responses. As a safety net it REFUSES to run if any party exists that it
-- didn't create (external_key not starting with 'seed-'), so it can't wipe
-- your real guest list after you've imported it.
-- =============================================================================

-- No begin/commit here: `supabase db push --include-seed` already runs the
-- seed in a transaction, and the local scripts use psql --single-transaction.

do $$
begin
  if exists (select 1 from public.parties where external_key is null or external_key not like 'seed-%') then
    raise exception 'seed.sql: non-seed parties exist; refusing to wipe real data';
  end if;
end;
$$;

truncate public.parties, public.events, public.questions, public.activity_log,
         public.email_outbox, public.email_campaigns cascade;

-- -----------------------------------------------------------------------------
-- Settings & admins (placeholders; replace admin emails with your real ones)
-- -----------------------------------------------------------------------------
update public.settings set
  couple_names   = 'Nikhita & Deep',
  rsvp_deadline  = timestamp '2027-07-15 23:59' at time zone 'America/Mazatlan',
  rsvp_open      = true,
  timezone       = 'America/Mazatlan',
  contact_email  = 'rsvp@example.com',
  reply_to_email = 'rsvp@example.com',
  rsvp_page_url  = 'https://www.example.com/rsvp';

insert into public.admins (email) values ('admin1@example.com'), ('admin2@example.com')
on conflict do nothing;

-- -----------------------------------------------------------------------------
-- Events (venue time = America/Mazatlan, UTC-7)
-- -----------------------------------------------------------------------------
insert into public.events (slug, name, starts_at, ends_at, venue, attire, description, sort_order) values
  ('haldi',     'Haldi',     timestamp '2027-09-30 10:00' at time zone 'America/Mazatlan', timestamp '2027-09-30 12:30' at time zone 'America/Mazatlan',
   'Hard Rock Hotel Los Cabos', 'Yellow, and clothes you don''t mind getting stained', 'A joyful morning of turmeric, music and blessings.', 1),
  ('mehndi',    'Mehndi',    timestamp '2027-09-30 18:00' at time zone 'America/Mazatlan', timestamp '2027-09-30 22:00' at time zone 'America/Mazatlan',
   'Hard Rock Hotel Los Cabos', 'Colorful Indian casual', 'Henna, snacks and dancing under the stars.', 2),
  ('pithi',     'Pithi',     timestamp '2027-10-01 10:00' at time zone 'America/Mazatlan', timestamp '2027-10-01 12:00' at time zone 'America/Mazatlan',
   'Hard Rock Hotel Los Cabos', 'Light, bright Indian casual', 'A Gujarati pre-wedding blessing for the couple.', 3),
  ('sangeet',   'Sangeet',   timestamp '2027-10-01 19:00' at time zone 'America/Mazatlan', timestamp '2027-10-01 23:30' at time zone 'America/Mazatlan',
   'Hard Rock Hotel Los Cabos', 'Indian festive / cocktail', 'Performances, dinner and a dance floor that won''t quit.', 4),
  ('baraat',    'Baraat',    timestamp '2027-10-02 09:00' at time zone 'America/Mazatlan', timestamp '2027-10-02 10:00' at time zone 'America/Mazatlan',
   'Hard Rock Hotel Los Cabos', 'Indian formal', 'Join the groom''s procession to the mandap.', 5),
  ('ceremony',  'Ceremony',  timestamp '2027-10-02 10:00' at time zone 'America/Mazatlan', timestamp '2027-10-02 12:30' at time zone 'America/Mazatlan',
   'Hard Rock Hotel Los Cabos', 'Indian formal', 'The Hindu wedding ceremony.', 6),
  ('reception', 'Reception', timestamp '2027-10-02 19:00' at time zone 'America/Mazatlan', timestamp '2027-10-03 00:00' at time zone 'America/Mazatlan',
   'Hard Rock Hotel Los Cabos', 'Black tie optional', 'Dinner, toasts and dancing to celebrate the newlyweds.', 7);

-- -----------------------------------------------------------------------------
-- Questions
-- -----------------------------------------------------------------------------
insert into public.questions (label, help_text, type, options, required, scope, event_id, show_if, sort_order) values
  ('Meal preference', 'For the reception dinner', 'single_select',
   '["Vegetarian", "Jain", "Non-vegetarian"]', true, 'guest_event',
   (select id from public.events where slug = 'reception'), null, 1),
  ('Dietary restrictions or allergies', null, 'short_text', null, false, 'guest', null, null, 2),
  ('Arrival date', 'When do you land in Los Cabos?', 'date',
   '{"min": "2027-09-20", "max": "2027-10-05"}', false, 'party', null, '{"attending": "any"}', 3),
  ('Departure date', null, 'date',
   '{"min": "2027-09-28", "max": "2027-10-15"}', false, 'party', null, '{"attending": "any"}', 4),
  ('Did you book in our room block at the Hard Rock?', null, 'yes_no', null, true, 'party', null, '{"attending": "any"}', 5),
  ('Song request', 'What will get you on the dance floor?', 'short_text', null, false, 'party', null, '{"attending": "any"}', 6),
  ('Message to the couple', null, 'long_text', null, false, 'party', null, null, 7);

-- -----------------------------------------------------------------------------
-- Parties & guests
-- invite: all = every event | day3 = Baraat+Ceremony+Reception | wedding = Ceremony+Reception
-- mode:   full = everyone responded | partial = only first guest | pending
-- -----------------------------------------------------------------------------
create temp table seed_party (idx int, key text, label text, side public.party_side, tags text[], invite text, mode text);
insert into seed_party values
  ( 1, 'shah',      'The Shah Family',          'bride', '{family,close}',  'all',     'full'),
  ( 2, 'patel-raj', 'Raj & Anjali Patel',       'bride', '{family}',        'all',     'full'),
  ( 3, 'patel-rk',  'Rajesh Patel & Guest',     'groom', '{friends}',       'wedding', 'pending'),
  ( 4, 'mehta',     'The Mehta Family',         'groom', '{family,close}',  'all',     'full'),
  ( 5, 'desai',     'Nisha Desai & Guest',      'bride', '{college}',       'day3',    'full'),
  ( 6, 'johnson',   'Mike & Sarah Johnson',     'groom', '{work}',          'wedding', 'full'),
  ( 7, 'iyer',      'The Iyer Family',          'bride', '{family}',        'all',     'partial'),
  ( 8, 'garcia',    'Sofía García & Guest',     'bride', '{college}',       'wedding', 'pending'),
  ( 9, 'kapoor',    'The Kapoor Family',        'groom', '{family}',        'all',     'partial'),
  (10, 'chen',      'David & Emily Chen',       'groom', '{work}',          'wedding', 'full'),
  (11, 'reddy',     'The Reddy Family',         'bride', '{family}',        'all',     'pending'),
  (12, 'obrien',    'Liam O''Brien & Guest',    'groom', '{college}',       'day3',    'full'),
  (13, 'joshi',     'Neha & Amit Joshi',        'bride', '{friends}',       'wedding', 'pending'),
  (14, 'bhatt',     'The Bhatt Family',         'groom', '{family}',        'all',     'full'),
  (15, 'nguyen',    'Linh Nguyen',              'bride', '{work}',          'wedding', 'pending'),
  (16, 'agarwal',   'Pooja Agarwal & Guest',    'bride', '{friends}',       'day3',    'partial'),
  (17, 'singh',     'The Singh Family',         'groom', '{family}',        'all',     'pending'),
  (18, 'williams',  'James Williams',           'groom', '{friends}',       'wedding', 'full'),
  (19, 'trivedi',   'Mahesh & Kusum Trivedi',   'bride', '{family,elders}', 'all',     'full'),
  (20, 'rao',       'Aditi Rao',                'bride', '{college}',       'wedding', 'pending'),
  (21, 'miller',    'The Miller Family',        'groom', '{neighbors}',     'wedding', 'pending'),
  (22, 'pandya',    'Hetal & Jay Pandya',       'groom', '{family}',        'all',     'partial'),
  (23, 'kumar',     'Arjun Kumar & Guest',      'groom', '{friends}',       'day3',    'pending'),
  (24, 'dubois',    'Claire Dubois',            'bride', '{work}',          'wedding', 'full'),
  (25, 'vyas',      'The Vyas Family',          'bride', '{family}',        'all',     'pending'),
  (26, 'sharma',    'The Sharma Family',        'groom', '{family,close}',  'all',     'full'),
  (27, 'ahmed',     'Zara Ahmed & Guest',       'bride', '{college}',       'wedding', 'full'),
  (28, 'thompson',  'Rachel Thompson',          'groom', '{work}',          'wedding', 'pending');

-- host = first name of the guest this person is a plus-one of ('' = not a plus-one)
-- first = null means an unnamed plus-one
create temp table seed_guest (key text, ord int, first text, last text, email text, phone text, child boolean, host text, p1_allowed boolean);
insert into seed_guest values
  ('shah', 0, 'Rakesh', 'Shah', 'rakesh.shah@example.com', '+1 555-0101', false, '', false),
  ('shah', 1, 'Meena', 'Shah', 'meena.shah@example.com', null, false, '', false),
  ('shah', 2, 'Priya', 'Shah', 'priya.shah@example.com', '+1 555-0103', false, '', false),
  ('shah', 3, 'Arjun', 'Shah', null, null, false, '', false),
  ('shah', 4, 'Kamla', 'Shah', null, '+1 555-0105', false, '', false),
  ('patel-raj', 0, 'Raj', 'Patel', 'raj.patel@example.com', '+1 555-0201', false, '', false),
  ('patel-raj', 1, 'Anjali', 'Patel', 'anjali.patel@example.com', null, false, '', false),
  ('patel-raj', 2, 'Kiaan', 'Patel', null, null, true, '', false),
  ('patel-raj', 3, 'Myra', 'Patel', null, null, true, '', false),
  ('patel-rk', 0, 'Rajesh', 'Patel', 'rajesh.p@example.com', null, false, '', true),
  ('patel-rk', 1, null, null, null, null, false, 'Rajesh', false),
  ('mehta', 0, 'Sanjay', 'Mehta', 'sanjay.mehta@example.com', '+1 555-0401', false, '', false),
  ('mehta', 1, 'Kavita', 'Mehta', null, null, false, '', false),
  ('mehta', 2, 'Rohan', 'Mehta', 'rohan.mehta@example.com', null, false, '', false),
  ('mehta', 3, 'Tanvi', 'Mehta', null, null, false, '', false),
  ('mehta', 4, 'Isha', 'Mehta', null, null, false, '', false),
  ('desai', 0, 'Nisha', 'Desai', 'nisha.desai@example.com', null, false, '', true),
  ('desai', 1, 'Ethan', 'Brooks', null, null, false, 'Nisha', false),
  ('johnson', 0, 'Michael', 'Johnson', 'mike.j@example.com', '+1 555-0601', false, '', false),
  ('johnson', 1, 'Sarah', 'Johnson', 'sarah.j@example.com', null, false, '', false),
  ('iyer', 0, 'Venkat', 'Iyer', 'venkat.iyer@example.com', '+1 555-0701', false, '', false),
  ('iyer', 1, 'Lakshmi', 'Iyer', null, null, false, '', false),
  ('iyer', 2, 'Aditya', 'Iyer', 'aditya.iyer@example.com', null, false, '', false),
  ('garcia', 0, 'Sofía', 'García', 'sofia.garcia@example.com', null, false, '', true),
  ('garcia', 1, null, null, null, null, false, 'Sofía', false),
  ('kapoor', 0, 'Vikram', 'Kapoor', 'vikram.kapoor@example.com', '+1 555-0901', false, '', false),
  ('kapoor', 1, 'Sunita', 'Kapoor', null, null, false, '', false),
  ('kapoor', 2, 'Dev', 'Kapoor', null, null, true, '', false),
  ('chen', 0, 'David', 'Chen', 'david.chen@example.com', null, false, '', false),
  ('chen', 1, 'Emily', 'Chen', null, null, false, '', false),
  ('reddy', 0, 'Srinivas', 'Reddy', 'srinivas.reddy@example.com', '+1 555-1101', false, '', false),
  ('reddy', 1, 'Padma', 'Reddy', null, null, false, '', false),
  ('reddy', 2, 'Kiran', 'Reddy', 'kiran.reddy@example.com', null, false, '', false),
  ('reddy', 3, 'Divya', 'Reddy', null, null, false, '', false),
  ('reddy', 4, 'Ananya', 'Reddy', null, null, true, '', false),
  ('obrien', 0, 'Liam', 'O''Brien', 'liam.obrien@example.com', null, false, '', true),
  ('obrien', 1, null, null, null, null, false, 'Liam', false),
  ('joshi', 0, 'Neha', 'Joshi', 'neha.joshi@example.com', '+1 555-1301', false, '', false),
  ('joshi', 1, 'Amit', 'Joshi', null, null, false, '', false),
  ('bhatt', 0, 'Harish', 'Bhatt', 'harish.bhatt@example.com', null, false, '', false),
  ('bhatt', 1, 'Geeta', 'Bhatt', null, null, false, '', false),
  ('bhatt', 2, 'Karan', 'Bhatt', 'karan.bhatt@example.com', null, false, '', false),
  ('bhatt', 3, 'Riya', 'Bhatt', null, null, true, '', false),
  ('nguyen', 0, 'Linh', 'Nguyen', null, '+1 555-1501', false, '', false),
  ('agarwal', 0, 'Pooja', 'Agarwal', 'pooja.agarwal@example.com', null, false, '', true),
  ('agarwal', 1, 'Marcus', 'Lee', null, null, false, 'Pooja', false),
  ('singh', 0, 'Harpreet', 'Singh', 'harpreet.singh@example.com', '+1 555-1701', false, '', false),
  ('singh', 1, 'Simran', 'Kaur', null, null, false, '', false),
  ('singh', 2, 'Jasleen', 'Singh', null, null, false, '', false),
  ('singh', 3, 'Gurveer', 'Singh', null, null, true, '', false),
  ('singh', 4, 'Noor', 'Singh', null, null, true, '', false),
  ('williams', 0, 'James', 'Williams', 'james.w@example.com', null, false, '', false),
  ('trivedi', 0, 'Mahesh', 'Trivedi', null, '+1 555-1901', false, '', false),
  ('trivedi', 1, 'Kusum', 'Trivedi', null, null, false, '', false),
  ('rao', 0, 'Aditi', 'Rao', 'aditi.rao@example.com', null, false, '', false),
  ('miller', 0, 'Tom', 'Miller', 'tom.miller@example.com', '+1 555-2101', false, '', false),
  ('miller', 1, 'Karen', 'Miller', null, null, false, '', false),
  ('miller', 2, 'Lucy', 'Miller', null, null, true, '', false),
  ('pandya', 0, 'Hetal', 'Pandya', 'hetal.pandya@example.com', null, false, '', false),
  ('pandya', 1, 'Jay', 'Pandya', 'jay.pandya@example.com', null, false, '', false),
  ('kumar', 0, 'Arjun', 'Kumar', 'arjun.kumar@example.com', null, false, '', true),
  ('kumar', 1, null, null, null, null, false, 'Arjun', false),
  ('dubois', 0, 'Claire', 'Dubois', 'claire.dubois@example.com', null, false, '', false),
  ('vyas', 0, 'Bharat', 'Vyas', null, '+1 555-2501', false, '', false),
  ('vyas', 1, 'Rekha', 'Vyas', null, null, false, '', false),
  ('vyas', 2, 'Tara', 'Vyas', null, null, true, '', false),
  ('sharma', 0, 'Ramesh', 'Sharma', 'ramesh.sharma@example.com', '+1 555-2601', false, '', false),
  ('sharma', 1, 'Anita', 'Sharma', null, null, false, '', false),
  ('sharma', 2, 'Nikhil', 'Sharma', 'nikhil.sharma@example.com', null, false, '', false),
  ('sharma', 3, 'Aarav', 'Sharma', null, null, true, '', false),
  ('ahmed', 0, 'Zara', 'Ahmed', 'zara.ahmed@example.com', null, false, '', true),
  ('ahmed', 1, 'Omar', 'Siddiqui', null, null, false, 'Zara', false),
  ('thompson', 0, 'Rachel', 'Thompson', 'rachel.t@example.com', null, false, '', false);

insert into public.parties (label, side, tags, external_key)
select label, side, tags, 'seed-' || key from seed_party;

-- Hosts first, then plus-ones (which reference their host).
insert into public.guests (party_id, first_name, last_name, email, phone, is_child, plus_one_allowed, sort_order, external_key)
select p.id, g.first, g.last, g.email, g.phone, g.child, g.p1_allowed, g.ord, 'seed-' || g.key || '-' || g.ord
from seed_guest g join public.parties p on p.external_key = 'seed-' || g.key
where g.host = '';

insert into public.guests (party_id, first_name, last_name, is_plus_one, plus_one_of, sort_order, external_key)
select p.id, g.first, g.last, true, h.id, g.ord, 'seed-' || g.key || '-' || g.ord
from seed_guest g
join public.parties p on p.external_key = 'seed-' || g.key
join public.guests h on h.party_id = p.id and h.first_name = g.host
where g.host <> '';

-- -----------------------------------------------------------------------------
-- Invitations
-- -----------------------------------------------------------------------------
insert into public.invitations (guest_id, event_id)
select g.id, e.id
from seed_party sp
join public.parties p on p.external_key = 'seed-' || sp.key
join public.guests g on g.party_id = p.id
join public.events e on
     sp.invite = 'all'
  or (sp.invite = 'day3'    and e.slug in ('baraat', 'ceremony', 'reception'))
  or (sp.invite = 'wedding' and e.slug in ('ceremony', 'reception'));

-- -----------------------------------------------------------------------------
-- Responses (deterministic pseudo-random so the dashboard is stable)
--   full:    everyone answered; ~1 in 6 individual declines; the Chens
--            decline everything; unnamed plus-ones decline.
--   partial: only the first guest in the party has answered.
-- responded_at is spread over the last ~6 weeks for the trend chart.
-- -----------------------------------------------------------------------------
insert into public.responses (invitation_id, status, source, responded_at)
select i.id,
       case
         when sp.key = 'chen' then 'declined'
         when g.is_plus_one and g.first_name is null then 'declined'
         when abs(hashtext(g.external_key || e.slug)) % 6 = 0 then 'declined'
         else 'attending'
       end::public.rsvp_status,
       'guest',
       now() - make_interval(days => (sp.idx * 7) % 41, hours => sp.idx % 11)
from seed_party sp
join public.parties p on p.external_key = 'seed-' || sp.key
join public.guests g on g.party_id = p.id
join public.invitations i on i.guest_id = g.id
join public.events e on e.id = i.event_id
where sp.mode = 'full' or (sp.mode = 'partial' and g.sort_order = 0);

-- Activity log entries matching those responses.
insert into public.activity_log (party_id, action, actor, detail, created_at)
select p.id, 'rsvp_submitted', 'guest', '{}'::jsonb, min(r.responded_at)
from public.responses r
join public.invitations i on i.id = r.invitation_id
join public.guests g on g.id = i.guest_id
join public.parties p on p.id = g.party_id
group by p.id;

-- -----------------------------------------------------------------------------
-- Answers for fully-responded parties
-- -----------------------------------------------------------------------------
-- Meal choice for every guest attending the Reception.
insert into public.answers (question_id, party_id, guest_id, event_id, value)
select q.id, g.party_id, g.id, e.id,
       to_jsonb((array['Vegetarian', 'Jain', 'Non-vegetarian', 'Vegetarian'])[1 + abs(hashtext(g.external_key)) % 4])
from public.questions q
join public.events e on e.id = q.event_id
join public.invitations i on i.event_id = e.id
join public.responses r on r.invitation_id = i.id and r.status = 'attending'
join public.guests g on g.id = i.guest_id
where q.label = 'Meal preference';

-- Dietary restrictions for a few attending guests.
insert into public.answers (question_id, party_id, guest_id, value)
select q.id, g.party_id, g.id,
       to_jsonb((array['Nut allergy', 'No eggs', 'Gluten-free'])[1 + abs(hashtext(g.external_key)) % 3])
from public.questions q
cross join public.guests g
where q.label = 'Dietary restrictions or allergies'
  and g.external_key in ('seed-shah-1', 'seed-mehta-3', 'seed-johnson-1', 'seed-sharma-2');

-- Party-level answers for parties attending at least one event.
with attending_parties as (
  select distinct g.party_id
  from public.guests g
  join public.invitations i on i.guest_id = g.id
  join public.responses r on r.invitation_id = i.id and r.status = 'attending'
  join public.parties p on p.id = g.party_id
  join seed_party sp on 'seed-' || sp.key = p.external_key and sp.mode = 'full'
)
insert into public.answers (question_id, party_id, value)
select q.id, ap.party_id,
  case q.label
    when 'Arrival date'   then to_jsonb((array['2027-09-29', '2027-09-30', '2027-09-28'])[1 + abs(hashtext(ap.party_id::text)) % 3])
    when 'Departure date' then to_jsonb((array['2027-10-03', '2027-10-04', '2027-10-05'])[1 + abs(hashtext(ap.party_id::text || 'd')) % 3])
    when 'Did you book in our room block at the Hard Rock?' then to_jsonb(abs(hashtext(ap.party_id::text || 'r')) % 4 <> 0)
    when 'Song request'   then to_jsonb((array['Gallan Goodiyan', 'September – Earth, Wind & Fire', 'London Thumakda', 'Uptown Funk'])[1 + abs(hashtext(ap.party_id::text || 's')) % 4])
    when 'Message to the couple' then to_jsonb('Can''t wait to celebrate with you both!'::text)
  end
from attending_parties ap
cross join public.questions q
where q.scope = 'party';

-- The Chens declined everything but left a message.
insert into public.answers (question_id, party_id, value)
select q.id, p.id, to_jsonb('So sorry we can''t make it. Congratulations!'::text)
from public.questions q, public.parties p
where q.label = 'Message to the couple' and p.external_key = 'seed-chen';

drop table seed_party, seed_guest;
