begin;

-- Keep the saved preference separate from address contents and their checkout version.
-- The composite foreign key prevents a preference from pointing to another customer's address.
alter table public.customer_addresses add unique (customer_id, id);
create table customer_lifecycle_private.address_default_preferences (
  customer_id uuid primary key,
  address_id uuid not null,
  foreign key (customer_id, address_id) references public.customer_addresses(customer_id, id) on delete cascade
);
revoke all on customer_lifecycle_private.address_default_preferences from public, anon, authenticated, service_role;

insert into customer_lifecycle_private.address_default_preferences(customer_id, address_id)
select distinct on (a.customer_id) a.customer_id, a.id
from public.customer_addresses a
order by a.customer_id, a.created_at, a.id;

-- The preferred row or the oldest remaining row (UUID breaks timestamp ties) is the
-- default in a single snapshot. This covers new address books and deletion of a
-- preferred row without updating addresses or racing to promote a second row.
drop function public.list_addresses(text);
create function public.list_addresses(p_business_slug text)
returns table (id uuid, label text, custom_label text, house text, street_area text, landmark text,
  latitude double precision, longitude double precision, location_source text, version integer,
  updated_at timestamptz, in_area boolean, distance_m integer, is_default boolean)
language plpgsql stable security definer set search_path = '' as $$
declare b public.businesses%rowtype; ns text; area_ok boolean;
begin
  if auth.uid() is null then return; end if;
  select * into b from public.businesses where slug = p_business_slug;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  area_ok := b.ordering_enabled and b.service_area is not null and b.service_area_verified_at is not null
    and nullif(trim(b.service_area_source), '') is not null and nullif(trim(b.service_area_version), '') is not null;
  select n.nspname into strict ns from pg_catalog.pg_extension e
    join pg_catalog.pg_namespace n on n.oid = e.extnamespace where e.extname = 'postgis';
  return query execute format($q$
    select a.id, a.label, a.custom_label, a.house, a.street_area, a.landmark, a.latitude, a.longitude,
      a.location_source, a.version, a.updated_at,
      coalesce($2 and %1$I.st_covers($3::%1$I.geography, p.point), false),
      case when $4 is null then null else round(%1$I.st_distance($4::%1$I.geography, p.point))::integer end,
      a.id = coalesce(
        (select d.address_id from customer_lifecycle_private.address_default_preferences d where d.customer_id = $1),
        (select first_address.id from public.customer_addresses first_address where first_address.customer_id = $1
          order by first_address.created_at, first_address.id limit 1))
    from public.customer_addresses a
    cross join lateral (select %1$I.st_setsrid(%1$I.st_makepoint(a.longitude, a.latitude), 4326)::%1$I.geography as point) p
    where a.customer_id = $1
    order by a.updated_at desc, a.id
  $q$, ns) using auth.uid(), area_ok, b.service_area, b.kitchen_location;
end $$;
revoke all on function public.list_addresses(text) from public, anon, authenticated, service_role;
grant execute on function public.list_addresses(text) to authenticated;

create function public.set_default_address(p_address_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid();
begin
  perform customer_lifecycle_private.require_active_session(caller);
  if p_address_id is null then raise exception 'choose a saved address' using errcode = '22023'; end if;
  perform customer_lifecycle_private.lock_account(caller);
  -- Take the address lock before writing the preference, in the same order as a
  -- delete and its foreign-key cascade. Never update the address row itself.
  perform 1 from public.customer_addresses where customer_id = caller and id = p_address_id for key share;
  if not found then raise exception 'saved address changed' using errcode = 'PT412'; end if;

  insert into customer_lifecycle_private.address_default_preferences as preference(customer_id, address_id)
  values (caller, p_address_id)
  on conflict (customer_id) do update set address_id = excluded.address_id
    where preference.address_id is distinct from excluded.address_id;
end $$;
revoke all on function public.set_default_address(uuid) from public, anon, authenticated, service_role;
grant execute on function public.set_default_address(uuid) to authenticated;

commit;
