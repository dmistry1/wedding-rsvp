-- 0013: simpler guest import. A "family" column can replace party_key +
-- party_label: rows with the same Family value form one family (it only
-- groups rows; the family's display name stays automatic, see 0009). A
-- family or guest already added in the admin is matched by guest name
-- instead of duplicated. A new guest with no events listed is invited to every event.
-- The original columns (party_key, party_label, side, ...) still work.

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
  v_party_key  text; v_label text; v_explicit_key boolean; v_guest_key text; v_side text; v_first text; v_last text;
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
      v_explicit_key := v_party_key is not null;
      -- "family" is the simple column; party_label the original one.
      v_label     := coalesce(nullif(btrim(r ->> 'party_label'), ''), nullif(btrim(r ->> 'family'), ''));
      v_first     := nullif(btrim(r ->> 'first_name'), '');
      v_last      := nullif(btrim(r ->> 'last_name'), '');
      v_side      := coalesce(lower(nullif(btrim(r ->> 'side'), '')), 'both');

      if v_explicit_key then
        if v_party_key !~ '^[a-z0-9][a-z0-9_:-]*$' then
          v_errors := v_errors || jsonb_build_object('row', n, 'message', 'party_key can only use letters, numbers, - or _');
          continue;
        end if;
      elsif v_label is null then
        v_errors := v_errors || jsonb_build_object('row', n, 'message', 'Family is required');
        continue;
      else
        -- Same Family name on several rows = one family.
        v_party_key := btrim(regexp_replace(public.normalize_name(v_label), ' ', '-', 'g'), '-');
        if v_party_key = '' then v_party_key := 'family-' || left(md5(lower(v_label)), 10); end if;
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
        if v_party_id is null and not v_explicit_key then
          -- A family added in the admin (no key yet): find it by its guests'
          -- names (family names are generated automatically, so not by label).
          select count(distinct g.party_id), (array_agg(distinct g.party_id))[1] into v_count, v_party_id
          from public.guests g join public.parties p on p.id = g.party_id
          where p.external_key is null and not g.is_plus_one
            and public.normalize_name(coalesce(g.first_name, '') || ' ' || coalesce(g.last_name, '')) in (
              select public.normalize_name(coalesce(x ->> 'first_name', '') || ' ' || coalesce(x ->> 'last_name', ''))
              from jsonb_array_elements(rows) x
              where nullif(btrim(x ->> 'party_key'), '') is null
                and public.normalize_name(coalesce(nullif(btrim(x ->> 'party_label'), ''), x ->> 'family'))
                    = public.normalize_name(v_label));
          if v_count > 1 then
            v_errors := v_errors || jsonb_build_object('row', n, 'message',
              'people in family ' || v_label || ' are already in different families in the admin');
            continue;
          elsif v_count = 1 then
            update public.parties p set external_key = v_party_key where p.id = v_party_id;
          end if;
        end if;
        if v_party_id is null then
          if v_label is null then
            v_errors := v_errors || jsonb_build_object('row', n, 'message', 'party_label is required for new party ' || v_party_key);
            continue;
          end if;
          insert into public.parties (external_key, label, side, tags, notes)
          values (v_party_key, v_label, v_side::public.party_side,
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
      -- A guest added in the admin (no key yet): match by name within the family.
      if not exists (select 1 from public.guests g where g.external_key = v_guest_key) then
        update public.guests g set external_key = v_guest_key
        where g.id = (select g2.id from public.guests g2
                      where g2.party_id = v_party_id and g2.external_key is null and not g2.is_plus_one
                        and public.normalize_name(coalesce(g2.first_name, '') || ' ' || coalesce(g2.last_name, ''))
                            = public.normalize_name(v_first || ' ' || coalesce(v_last, ''))
                      order by g2.sort_order limit 1);
      end if;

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

      -- New guest with no events listed: invited to everything.
      if v_events is null and v_inserted then
        select array_agg(e.id) into v_events from public.events e where e.is_active;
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
