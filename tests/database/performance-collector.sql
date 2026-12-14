-- Keep the short admission loop within one UTC rate window.
do $$
declare
  remaining double precision := 900 - mod(extract(epoch from clock_timestamp()), 900);
begin
  if remaining <= 20 then perform pg_sleep(remaining); end if;
end
$$;

begin;
set local timezone = 'Asia/Kolkata';

select public.test_assert(
  not has_schema_privilege('anon', 'performance_private', 'usage')
  and not has_schema_privilege('authenticated', 'performance_private', 'usage')
  and not has_schema_privilege('service_role', 'performance_private', 'usage'),
  'collector tables are private even to the service role');
select public.test_assert(
  not has_function_privilege('anon', 'public.record_performance_batch(text,jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'public.record_performance_batch(text,jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.purge_performance_samples()', 'execute')
  and not has_function_privilege('authenticated', 'public.purge_performance_samples()', 'execute'),
  'only the service role can ingest or purge; browser roles cannot bypass the Edge Function');

set local role service_role;
do $$
declare
  valid constant jsonb := '{
    "version":1,"brand":"ammu-sammu","audience":"customer","browserFamily":"chromium","browserMajor":128,
    "samples":[{"metric":"menu_load","bucket":1,"count":3},{"metric":"menu_load","bucket":1,"count":2}]
  }';
  batch jsonb;
  i integer;
begin
  for batch in select payload from (values
    (valid || '{"userId":"synthetic-user","orderId":"synthetic-order"}'::jsonb),
    (jsonb_set(valid, '{samples,0,url}', '"https://example.test/orders/synthetic"')),
    (valid || '{"screenSize":"800x600","timezone":"UTC"}'::jsonb),
    (valid || '{"version":"1"}'::jsonb),
    (valid || '{"browserFamily":"other"}'::jsonb),
    (valid || '{"browserMajor":1.5}'::jsonb),
    (jsonb_set(valid, '{samples,0,count}', '"3"')),
    (jsonb_set(valid, '{samples,0,bucket}', 'null')),
    (valid || '{"samples":[]}'::jsonb),
    (valid || jsonb_build_object('samples', (select jsonb_agg(valid -> 'samples' -> 0) from generate_series(1, 21)))),
    -- The second row contributes two observations. Test both the first excess and a larger one.
    (jsonb_set(valid, '{samples,0,count}', '99')),
    (jsonb_set(valid, '{samples,0,count}', '100')),
    (valid || jsonb_build_object('padding', repeat('x', 4096)))
  ) as invalid(payload) loop
    begin
      perform public.record_performance_batch(repeat('a', 64), batch);
      raise exception 'Invalid sample was accepted: %', batch;
    exception when invalid_parameter_value then null;
    end;
  end loop;

  for i in 1..12 loop
    perform public.test_assert(public.record_performance_batch(repeat('a', 64), valid), 'each of 12 valid batches is admitted');
  end loop;
  perform public.test_assert(not public.record_performance_batch(repeat('a', 64), valid), '13th valid batch is limited');
  perform public.test_assert(public.record_performance_batch(repeat('b', 64),
    valid || '{"browserFamily":"other","browserMajor":null,"samples":[{"metric":"menu_load","bucket":1.0,"count":5.0}]}'::jsonb),
    'another network has a separate budget and an unknown browser may omit the major version');
end
$$;
reset role;

select public.test_assert((select count(*) = 2 and sum(accepted) = 13 from performance_private.rate_windows),
  'rate limit records only admitted batches under hashed keys');
select public.test_assert((select count(*) = 25 and sum(observations) = 65 from performance_private.samples),
  'all accepted detail rows appear once and no refused batch adds records');
select public.test_assert((select count(*) = 1 and sum(observations) = 65 from performance_private.daily_counts),
  'duplicate histogram buckets aggregate across batches and browser families');
select public.test_assert(
  (select array_agg(column_name::text order by ordinal_position) from information_schema.columns
    where table_schema = 'performance_private' and table_name = 'samples')
  = array['received_at', 'brand', 'audience', 'browser_family', 'browser_major', 'metric', 'bucket', 'observations'],
  'detail storage has only server receipt time and allowlisted dimensions');
select public.test_assert(
  (select count(*) = 25 and bool_and(received_at = date_trunc('hour', received_at, 'UTC'))
    from performance_private.samples),
  'every detail receipt is stored at UTC hour precision');

-- Age all but one persisted detail. Use a separate expired budget key to verify both cleanup cutoffs.
update performance_private.samples
  set received_at = date_trunc('hour', now() - interval '337 hours', 'UTC') where browser_family = 'chromium';
-- The cutoff hour may include observations younger than 14 days and stays intact.
update performance_private.samples
  set received_at = date_trunc('hour', now() - interval '336 hours', 'UTC') where browser_family = 'other';
insert into performance_private.rate_windows values
  (now() - interval '1 hour', repeat('c', 64), 12),
  (date_bin('15 minutes', now(), '2000-01-01 UTC'::timestamptz) - interval '15 minutes', repeat('d', 64), 12);
set local role service_role;
select public.test_assert(public.purge_performance_samples() = 24, 'cleanup purges details older than 14 days');
select public.test_assert(public.purge_performance_samples() = 0, 'cleanup can safely run again');
reset role;
select public.test_assert((select count(*) = 1 and sum(observations) = 5 from performance_private.samples),
  'the cutoff hour survives until all observations in that hour have aged out');
select public.test_assert((select count(*) = 1 and sum(observations) = 65 from performance_private.daily_counts),
  'daily aggregate counts outlive the details');
select public.test_assert(not exists (select from performance_private.rate_windows where rate_key = repeat('c', 64)),
  'rate keys disappear after the grace period');
select public.test_assert((select accepted = 12 from performance_private.rate_windows where rate_key = repeat('d', 64)),
  'cleanup keeps the previous window exhausted for in-flight requests');
select public.test_assert((select count(*) = 3 from performance_private.rate_windows),
  'cleanup preserves current and previous window budgets');

-- A web batch can combine multiple timing buckets in one request and count 100 operations.
set local role service_role;
select public.test_assert(public.record_performance_batch(repeat('e', 64), '{
  "version":1,"brand":"kokani-dine-inn","audience":"customer","browserFamily":"safari","browserMajor":17,
  "samples":[{"metric":"menu_load","bucket":0,"count":50},{"metric":"menu_load","bucket":4,"count":30},
    {"metric":"checkout_submit","bucket":2,"count":20}]
}'), 'the storage RPC accepts the browser histogram at the aggregate observation cap');
select public.test_assert(public.record_performance_batch(repeat('f', 64), '{
  "version":1,"brand":"kokani-dine-inn","audience":"admin","browserFamily":"firefox","browserMajor":128,
  "samples":[{"metric":"menu_load","bucket":0,"count":7},{"metric":"checkout_submit","bucket":4,"count":11}]
}'), 'an admin batch can report a bucket also reported by customers');
reset role;
select public.test_assert(
  (select jsonb_agg(jsonb_build_array(audience, metric, bucket, observations)
                    order by audience collate "C", metric collate "C", bucket)
   from performance_private.daily_counts where brand = 'kokani-dine-inn')
  = '[["admin","checkout_submit",4,11],["admin","menu_load",0,7],
      ["customer","checkout_submit",2,20],["customer","menu_load",0,50],["customer","menu_load",4,30]]'::jsonb,
  'daily counts preserve each audience, metric, bucket and observation count');

rollback;
