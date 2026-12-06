-- 0009: families are named automatically from their guests; nobody types a
-- "party name" any more. parties.label stays (search, emails, exports) but is
-- kept in sync by a trigger:
--   1 person          Deep Mistry
--   2, same surname   Ashish & Nimisha Mistry
--   2, different      Ashish Mistry & Jo Smith
--   3 or more         Mistry Family   (most common surname)
-- Plus-ones never count. A family with no named guests keeps its old label.

create or replace function private.family_name(p_party uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  with g as (
    select btrim(first_name) as f, nullif(btrim(coalesce(last_name, '')), '') as l, row_number() over (order by sort_order, created_at) as n
    from public.guests
    where party_id = p_party and not is_plus_one and nullif(btrim(coalesce(first_name, '')), '') is not null),
  c as (select count(*) as k from g),
  top_last as (select l from g where l is not null group by l order by count(*) desc, min(n) limit 1)
  select case
    when (select k from c) = 0 then null
    when (select k from c) = 1 then (select btrim(f || ' ' || coalesce(l, '')) from g)
    when (select k from c) = 2 then
      case when (select count(distinct coalesce(l, '')) from g) = 1
           then (select string_agg(f, ' & ' order by n) from g) || coalesce(' ' || (select l from g limit 1), '')
           else (select string_agg(btrim(f || ' ' || coalesce(l, '')), ' & ' order by n) from g) end
    else coalesce((select l || ' Family' from top_last),
                  (select string_agg(f, ', ' order by n) from g))
  end
$$;

create or replace function private.sync_family_name()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare v_party uuid := coalesce(new.party_id, old.party_id); v_name text;
begin
  v_name := private.family_name(v_party);
  if v_name is not null then
    update public.parties p set label = v_name where p.id = v_party and p.label is distinct from v_name;
  end if;
  if tg_op = 'UPDATE' and old.party_id is distinct from new.party_id then
    v_name := private.family_name(old.party_id);
    if v_name is not null then
      update public.parties p set label = v_name where p.id = old.party_id and p.label is distinct from v_name;
    end if;
  end if;
  return null;
end;
$$;

create trigger guests_sync_family_name
  after insert or delete or update of first_name, last_name, sort_order, is_plus_one, party_id on public.guests
  for each row execute function private.sync_family_name();

revoke all on function private.family_name(uuid) from public;
revoke all on function private.sync_family_name() from public;

-- Name existing families.
update public.parties p set label = private.family_name(p.id)
where private.family_name(p.id) is not null and p.label is distinct from private.family_name(p.id);

-- rsvp_search: unchanged except the picker label (see comment inside).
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
         -- Families are auto-named, so two one-person families can share a
         -- name ("Priya Shah"); the side tells them apart in the picker.
         p.label || case when (select count(*) from public.guests g2 where g2.party_id = p.id and not g2.is_plus_one) = 1
                           and p.side in ('bride', 'groom')
                         then ' · ' || case p.side when 'bride' then 'Bride''s side' else 'Groom''s side' end
                         else '' end,
         f.first_name,
         upper(left(f.last_name, 1))
  from filtered f
  join public.parties p on p.id = f.party_id
  order by f.score desc, p.label
  limit 3;
end;
$$;
