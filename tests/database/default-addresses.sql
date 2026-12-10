begin;

select public.test_assert((select count(*)=2 and bool_and(
  address_id = case customer_id
    when '18800000-0000-4000-8000-000000000001' then '18810000-0000-4000-8000-000000000002'::uuid
    when '18800000-0000-4000-8000-000000000002' then '18810000-0000-4000-8000-000000000004'::uuid end)
  from customer_lifecycle_private.address_default_preferences where customer_id::text like '18800000-%'),
  'backfill chooses the earliest address, breaks ties by ID and skips empty books');
select public.test_assert(not has_function_privilege('anon','public.set_default_address(uuid)','execute')
  and not has_function_privilege('service_role','public.set_default_address(uuid)','execute')
  and has_function_privilege('authenticated','public.set_default_address(uuid)','execute')
  and not has_table_privilege('authenticated','customer_lifecycle_private.address_default_preferences','select,insert,update,delete'),
  'only the signed-in RPC can change a preference');

-- Synthetic geography: the default is eligible at one restaurant, while a
-- different address is eligible at the other. Preference is independent of both.
do $$ declare ns text; begin
  select n.nspname into strict ns from pg_extension e join pg_namespace n on n.oid=e.extnamespace where e.extname='postgis';
  execute format('update public.businesses set service_area=%I.st_geomfromtext($1,4326), ordering_enabled=true,
    service_area_source=''fixture'', service_area_version=''fixture'', service_area_verified_at=now() where slug=$2', ns)
    using 'MULTIPOLYGON(((0 0,1 0,1 1,0 1,0 0)))', 'ammu-sammu';
  execute format('update public.businesses set service_area=%I.st_geomfromtext($1,4326), ordering_enabled=true,
    service_area_source=''fixture'', service_area_version=''fixture'', service_area_verified_at=now() where slug=$2', ns)
    using 'MULTIPOLYGON(((1 1,3 1,3 3,1 3,1 1)))', 'kokani-dine-inn';
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub','18800000-0000-4000-8000-000000000001',true);
create temporary table address_before_default_change as
  select id, version, updated_at from public.customer_addresses;
select public.test_assert((select count(*)=1 and bool_and(house='Backfilled' and in_area)
  from public.list_addresses('ammu-sammu') where is_default), 'backfilled default is in Ammu Sammu delivery area');
select public.test_assert((select count(*)=1 and bool_and(house='Backfilled' and not in_area)
  from public.list_addresses('kokani-dine-inn') where is_default)
  and (select count(*)=1 from public.list_addresses('kokani-dine-inn') where not is_default and in_area),
  'out-of-area default is explicitly visible and never swapped for the eligible alternative');
do $$ begin
  begin
    perform public.set_default_address('18810000-0000-4000-8000-000000000004');
    raise exception 'accepted another customer''s address';
  exception when sqlstate 'PT412' then null; end;
  begin
    perform public.set_default_address(null);
    raise exception 'accepted a null address';
  exception when invalid_parameter_value then null; end;
end $$;

select public.set_default_address('18810000-0000-4000-8000-000000000003');
select public.set_default_address('18810000-0000-4000-8000-000000000003');
select public.test_assert((select count(*)=1 and bool_and(house='Tie' and not in_area)
  from public.list_addresses('ammu-sammu') where is_default)
  and (select count(*)=1 and bool_and(house='Tie' and in_area) from public.list_addresses('kokani-dine-inn') where is_default),
  'setting the default works across both restaurants and is idempotent');
select public.test_assert(not exists (select id, version, updated_at from public.customer_addresses
  except select id, version, updated_at from address_before_default_change), 'neither address version nor edit time changed');

-- Switch to the newer address and delete it. The remaining addresses have the
-- same creation time, so the lower ID wins even when another was just edited.
select public.set_default_address('18810000-0000-4000-8000-000000000001');
update public.customer_addresses set house='Edited tie' where id='18810000-0000-4000-8000-000000000003';
delete from public.customer_addresses where id='18810000-0000-4000-8000-000000000001';
select public.test_assert((select count(*)=1 and bool_and(house='Backfilled' and version=1)
  from public.list_addresses('ammu-sammu') where is_default), 'delete promotes the oldest remaining address, with ties broken by ID');
delete from public.customer_addresses where id='18810000-0000-4000-8000-000000000002';
select public.test_assert((select count(*)=1 and bool_and(is_default and version=2)
  from public.list_addresses('kokani-dine-inn')), 'removing the promoted address promotes the last address and keeps its edit version');
delete from public.customer_addresses;
select public.test_assert(not exists (select from public.list_addresses('ammu-sammu')), 'empty address book has no default');
insert into public.customer_addresses(label,house,street_area,latitude,longitude,location_source)
  values ('home','New first','Fixture Road',0.5,0.5,'pin');
select public.test_assert((select count(*)=1 and bool_and(is_default and version=1) from public.list_addresses('ammu-sammu')),
  'first address after emptying the address book is default');

select set_config('request.jwt.claims','{"session_id":"18800000-0000-4000-8000-000000009999"}',true);
do $$ declare failure text; begin
  begin
    perform public.set_default_address((select id from public.customer_addresses));
    raise exception 'accepted an invalid session';
  exception when insufficient_privilege then
    get stacked diagnostics failure=PG_EXCEPTION_DETAIL;
    perform public.test_assert(failure='INVALID_SESSION', 'invalid session uses the existing error code');
  end;
end $$;

rollback;
