-- 0010: fix auto plus-one when a family's guests are inserted in ONE statement
-- (admin "Add family"). AFTER ROW triggers run after the whole statement, so
-- the old "is this the first guest?" check saw the others and skipped.
-- Now: any family without a plus-one gets one, on its first guest by order.

create or replace function private.auto_plus_one_on_guest()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare v_host public.guests;
begin
  if not (select s.auto_plus_one from public.settings s where s.id) then
    return null;
  end if;
  if exists (select 1 from public.guests g where g.party_id = new.party_id and g.is_plus_one) then
    return null;
  end if;
  select * into v_host from public.guests g
  where g.party_id = new.party_id and not g.is_plus_one
  order by g.sort_order, g.created_at, g.id limit 1;
  insert into public.guests (party_id, is_plus_one, plus_one_of, sort_order, external_key)
  values (v_host.party_id, true, v_host.id, v_host.sort_order + 1,
          case when v_host.external_key is null then null else v_host.external_key || ':plus1' end)
  on conflict do nothing;
  update public.guests g set plus_one_allowed = true where g.id = v_host.id;
  -- Invitations the host already has (e.g. inserted in the same transaction).
  insert into public.invitations (guest_id, event_id)
  select pg.id, i.event_id from public.guests pg join public.invitations i on i.guest_id = pg.plus_one_of
  where pg.party_id = v_host.party_id and pg.is_plus_one
  on conflict (guest_id, event_id) do nothing;
  return null;
end;
$$;

-- Backfill families that missed out (only when the feature is on).
do $$
declare r record;
begin
  if not (select s.auto_plus_one from public.settings s where s.id) then return; end if;
  for r in select distinct on (g.party_id) g.* from public.guests g
           where not g.is_plus_one
             and not exists (select 1 from public.guests p where p.party_id = g.party_id and p.is_plus_one)
           order by g.party_id, g.sort_order, g.created_at, g.id loop
    insert into public.guests (party_id, is_plus_one, plus_one_of, sort_order, external_key)
    values (r.party_id, true, r.id, r.sort_order + 1, case when r.external_key is null then null else r.external_key || ':plus1' end);
    update public.guests g set plus_one_allowed = true where g.id = r.id;
    insert into public.invitations (guest_id, event_id)
    select pg.id, i.event_id from public.guests pg join public.invitations i on i.guest_id = r.id
    where pg.plus_one_of = r.id and pg.is_plus_one
    on conflict (guest_id, event_id) do nothing;
  end loop;
end;
$$;
