-- =============================================================================
-- 0001 — Schema: extensions, tables, indexes, triggers.
-- Security (RLS, grants, policies) lives in 0002; public RPCs in 0003.
-- =============================================================================

-- Supabase keeps extensions in the `extensions` schema (the Security Advisor
-- flags extensions installed in `public`).
create extension if not exists pg_trgm with schema extensions;
create extension if not exists unaccent with schema extensions;

-- -----------------------------------------------------------------------------
-- Name normalisation for fuzzy search.
-- unaccent() is only STABLE (it depends on a dictionary), so it can't be used
-- in a generated column or index directly. This wrapper pins the dictionary
-- explicitly, which makes it safe to declare IMMUTABLE.
-- "José  O'Brien-Shah" -> "jose obrienshah"
-- -----------------------------------------------------------------------------
create or replace function public.normalize_name(input text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select btrim(regexp_replace(
           regexp_replace(
             lower(extensions.unaccent('extensions.unaccent'::regdictionary, coalesce(input, ''))),
             '[^a-z0-9 ]', '', 'g'),   -- drop punctuation (apostrophes, hyphens, dots)
           '\s+', ' ', 'g'))           -- collapse whitespace
$$;

-- Keeps updated_at honest on every UPDATE.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- Enums
-- -----------------------------------------------------------------------------
create type public.party_side      as enum ('bride', 'groom', 'both');
create type public.rsvp_status     as enum ('attending', 'declined');
create type public.question_type   as enum ('short_text', 'long_text', 'single_select', 'multi_select', 'yes_no', 'number', 'date');
create type public.question_scope  as enum ('party', 'guest', 'guest_event');
create type public.email_kind      as enum ('confirmation', 'bulk');
create type public.email_status    as enum ('queued', 'sending', 'sent', 'failed');

-- -----------------------------------------------------------------------------
-- Settings (exactly one row: id is always true)
-- -----------------------------------------------------------------------------
create table public.settings (
  id                          boolean primary key default true check (id),
  couple_names                text        not null default 'Nikhita & Deep',
  rsvp_deadline               timestamptz,
  rsvp_open                   boolean     not null default true,
  timezone                    text        not null default 'America/Mazatlan', -- venue time, used for display
  contact_email               text,        -- shown to guests ("Contact us")
  reply_to_email              text,        -- Reply-To on outgoing email
  rsvp_page_url               text,        -- public RSVP page, used in emails
  confirmation_email_enabled  boolean     not null default true,
  confirmation_subject        text        not null default 'Your RSVP for {{couple_names}}',
  confirmation_intro          text,        -- optional markdown shown above the summary
  daily_email_reserve         int         not null default 20 check (daily_email_reserve between 0 and 100),
  updated_at                  timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- Admins: who may use the admin UI (matched against the Auth JWT email).
-- -----------------------------------------------------------------------------
create table public.admins (
  email      text primary key check (email = lower(email)),
  created_at timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- Parties & guests
-- -----------------------------------------------------------------------------
create table public.parties (
  id                  uuid primary key default gen_random_uuid(),
  label               text not null check (length(label) between 1 and 200),
  side                public.party_side not null default 'both',
  tags                text[] not null default '{}',
  notes               text,
  confirmation_email  text check (confirmation_email is null or length(confirmation_email) <= 254),
  external_key        text unique,   -- stable key for CSV upsert (e.g. "shah-family")
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index parties_tags_idx on public.parties using gin (tags);
create trigger parties_updated_at before update on public.parties
  for each row execute function public.set_updated_at();

create table public.guests (
  id                uuid primary key default gen_random_uuid(),
  party_id          uuid not null references public.parties(id) on delete cascade,
  first_name        text check (length(first_name) <= 100),   -- null = unnamed plus-one
  last_name         text check (length(last_name)  <= 100),
  email             text check (email is null or length(email) <= 254),
  phone             text check (phone is null or length(phone) <= 40),
  is_child          boolean not null default false,
  is_plus_one       boolean not null default false,
  plus_one_allowed  boolean not null default false,           -- host may bring a guest
  plus_one_of       uuid references public.guests(id) on delete cascade,
  sort_order        int not null default 0,
  external_key      text unique,
  search_name       text generated always as (public.normalize_name(coalesce(first_name, '') || ' ' || coalesce(last_name, ''))) stored,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  -- A plus-one must point at its host; a regular guest must have a name.
  constraint plus_one_shape check (
    (is_plus_one and plus_one_of is not null)
    or (not is_plus_one and plus_one_of is null and first_name is not null)
  )
);
create index guests_party_idx       on public.guests (party_id);
create index guests_plus_one_of_idx on public.guests (plus_one_of);
create index guests_search_trgm_idx on public.guests using gin (search_name extensions.gin_trgm_ops);
create trigger guests_updated_at before update on public.guests
  for each row execute function public.set_updated_at();

-- A plus-one must belong to the same party as its host.
create or replace function public.guests_check_plus_one_party()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.plus_one_of is not null and not exists (
    select 1 from public.guests h
    where h.id = new.plus_one_of and h.party_id = new.party_id
  ) then
    raise exception 'plus-one must be in the same party as their host';
  end if;
  return new;
end;
$$;
create trigger guests_plus_one_party before insert or update of party_id, plus_one_of on public.guests
  for each row execute function public.guests_check_plus_one_party();

-- -----------------------------------------------------------------------------
-- Events & invitations
-- -----------------------------------------------------------------------------
create table public.events (
  id           uuid primary key default gen_random_uuid(),
  slug         text not null unique check (slug ~ '^[a-z0-9-]+$'),
  name         text not null check (length(name) between 1 and 100),
  starts_at    timestamptz not null,
  ends_at      timestamptz,
  venue        text,
  address      text,
  attire       text,
  description  text,
  image_url    text,
  sort_order   int not null default 0,
  is_active    boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (ends_at is null or ends_at >= starts_at)
);
create trigger events_updated_at before update on public.events
  for each row execute function public.set_updated_at();

create table public.invitations (
  id          uuid primary key default gen_random_uuid(),
  guest_id    uuid not null references public.guests(id) on delete cascade,
  event_id    uuid not null references public.events(id) on delete cascade,
  created_at  timestamptz not null default now(),
  unique (guest_id, event_id)
);
create index invitations_event_idx on public.invitations (event_id);

-- One response per invitation. No row = pending.
create table public.responses (
  id             uuid primary key default gen_random_uuid(),
  invitation_id  uuid not null unique references public.invitations(id) on delete cascade,
  status         public.rsvp_status not null,
  source         text not null default 'guest' check (source in ('guest', 'admin', 'import')),
  responded_at   timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index responses_responded_at_idx on public.responses (responded_at);
create trigger responses_updated_at before update on public.responses
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- Custom questions & answers
-- options:
--   single_select / multi_select: ["Vegetarian", "Jain", "Non-vegetarian"]
--   number: optional {"min": 0, "max": 10}
--   date:   optional {"min": "2027-09-25", "max": "2027-10-06"}
-- show_if (optional; subject = the party for party questions, the guest otherwise):
--   {"attending": "any"}             subject is attending at least one event
--   {"attending": "none"}            subject is attending nothing
--   {"attending_event": "<uuid>"}    subject is attending that event
-- -----------------------------------------------------------------------------
create table public.questions (
  id          uuid primary key default gen_random_uuid(),
  label       text not null check (length(label) between 1 and 300),
  help_text   text check (length(help_text) <= 1000),
  type        public.question_type not null,
  options     jsonb,
  required    boolean not null default false,
  scope       public.question_scope not null,
  event_id    uuid references public.events(id) on delete set null,
  show_if     jsonb,
  sort_order  int not null default 0,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (type not in ('single_select', 'multi_select')
         or (jsonb_typeof(options) = 'array' and jsonb_array_length(options) > 0)),
  check (event_id is null or scope = 'guest_event')
);
create index questions_event_idx on public.questions (event_id);
create trigger questions_updated_at before update on public.questions
  for each row execute function public.set_updated_at();

create table public.answers (
  id           uuid primary key default gen_random_uuid(),
  question_id  uuid not null references public.questions(id) on delete cascade,
  party_id     uuid not null references public.parties(id) on delete cascade,
  guest_id     uuid references public.guests(id) on delete cascade,
  event_id     uuid references public.events(id) on delete cascade,
  value        jsonb not null,
  updated_at   timestamptz not null default now()
);
-- NULLS NOT DISTINCT so (question, party, null, null) is unique too (PG15+).
create unique index answers_unique_idx on public.answers (question_id, party_id, guest_id, event_id) nulls not distinct;
create index answers_party_idx on public.answers (party_id);
create index answers_guest_idx on public.answers (guest_id);
create index answers_event_idx on public.answers (event_id);
create trigger answers_updated_at before update on public.answers
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- Email
-- -----------------------------------------------------------------------------
create table public.email_campaigns (
  id               uuid primary key default gen_random_uuid(),
  name             text not null,
  subject          text not null,
  body_template    text not null,
  audience_filter  jsonb not null default '{}',
  created_by       text,
  created_at       timestamptz not null default now(),
  total            int not null default 0,
  sent             int not null default 0,
  failed           int not null default 0
);

-- Confirmation rows are enqueued with html/text NULL: process-outbox renders
-- them at send time so the email reflects the party's latest answers.
create table public.email_outbox (
  id           uuid primary key default gen_random_uuid(),
  campaign_id  uuid references public.email_campaigns(id) on delete cascade,
  kind         public.email_kind not null,
  to_email     text not null check (length(to_email) <= 254),
  to_name      text,
  party_id     uuid references public.parties(id) on delete set null,
  subject      text,
  html         text,
  text         text,
  status       public.email_status not null default 'queued',
  attempts     int not null default 0,
  last_error   text,
  resend_id    text,
  created_at   timestamptz not null default now(),
  sent_at      timestamptz
);
create index email_outbox_queue_idx    on public.email_outbox (status, kind, created_at);
create index email_outbox_sent_at_idx  on public.email_outbox (sent_at);
create index email_outbox_campaign_idx on public.email_outbox (campaign_id);
create index email_outbox_party_idx    on public.email_outbox (party_id);

-- -----------------------------------------------------------------------------
-- Activity log & keepalive
-- -----------------------------------------------------------------------------
create table public.activity_log (
  id          bigint generated always as identity primary key,
  party_id    uuid references public.parties(id) on delete set null,
  action      text not null,   -- rsvp_submitted | rsvp_updated | admin_edit | import | ...
  actor       text,            -- 'guest' or the admin's email
  detail      jsonb not null default '{}',
  created_at  timestamptz not null default now()
);
create index activity_log_created_idx on public.activity_log (created_at desc);
create index activity_log_party_idx   on public.activity_log (party_id, created_at desc);

create table public.keepalive (
  id         int primary key default 1 check (id = 1),
  pinged_at  timestamptz not null default now()
);
insert into public.keepalive (id) values (1);
insert into public.settings (id) values (true);
