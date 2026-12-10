begin;

create schema performance_private;
revoke all on schema performance_private from public, anon, authenticated, service_role;

create table performance_private.rate_windows (
  window_start timestamptz not null,
  rate_key text not null check (rate_key ~ '^[0-9a-f]{64}$'),
  accepted integer not null check (accepted between 1 and 12),
  primary key (window_start, rate_key)
);

create table performance_private.samples (
  received_at timestamptz not null check (received_at = date_trunc('hour', received_at, 'UTC')),
  brand text not null check (brand in ('ammu-sammu', 'kokani-dine-inn')),
  audience text not null check (audience in ('customer', 'admin')),
  browser_family text not null check (browser_family in ('chromium', 'firefox', 'safari', 'other')),
  browser_major integer check (browser_major is null or (browser_family <> 'other' and browser_major between 1 and 999)),
  metric text not null check (metric in ('app_start', 'menu_load', 'checkout_submit')),
  bucket integer not null check (bucket between 0 and 4),
  observations integer not null check (observations between 1 and 100)
);
create index on performance_private.samples (received_at);

create table performance_private.daily_counts (
  day date not null,
  brand text not null check (brand in ('ammu-sammu', 'kokani-dine-inn')),
  audience text not null check (audience in ('customer', 'admin')),
  metric text not null check (metric in ('app_start', 'menu_load', 'checkout_submit')),
  bucket integer not null check (bucket between 0 and 4),
  observations bigint not null check (observations > 0),
  primary key (day, brand, audience, metric, bucket)
);

alter table performance_private.rate_windows enable row level security;
alter table performance_private.samples enable row level security;
alter table performance_private.daily_counts enable row level security;
revoke all on all tables in schema performance_private from public, anon, authenticated, service_role;

create function public.record_performance_batch(p_rate_key text, p_batch jsonb) returns boolean
language plpgsql security definer set search_path = '' set lock_timeout = '5s'
as $$
declare
  batch_keys constant text[] := array['version', 'brand', 'audience', 'browserFamily', 'browserMajor', 'samples'];
  sample_keys constant text[] := array['metric', 'bucket', 'count'];
  received timestamptz;
  sample jsonb;
  major numeric;
  bucket_number numeric;
  sample_count numeric;
  observations integer := 0;
begin
  if p_rate_key is null or length(p_rate_key) <> 64 or p_rate_key !~ '^[0-9a-f]{64}$'
    or jsonb_typeof(p_batch) is distinct from 'object' or octet_length(p_batch::text) > 4096 then
    raise exception 'Invalid performance batch' using errcode = '22023';
  end if;
  if not (p_batch ?& batch_keys) or p_batch - batch_keys <> '{}'::jsonb
    or p_batch -> 'version' <> '1'::jsonb
    or coalesce(p_batch ->> 'brand', '') not in ('ammu-sammu', 'kokani-dine-inn')
    or coalesce(p_batch ->> 'audience', '') not in ('customer', 'admin')
    or coalesce(p_batch ->> 'browserFamily', '') not in ('chromium', 'firefox', 'safari', 'other')
    or jsonb_typeof(p_batch -> 'samples') is distinct from 'array' then
    raise exception 'Invalid performance batch' using errcode = '22023';
  end if;
  if p_batch -> 'browserMajor' <> 'null'::jsonb then
    if jsonb_typeof(p_batch -> 'browserMajor') <> 'number' or p_batch ->> 'browserFamily' = 'other' then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
    major := (p_batch ->> 'browserMajor')::numeric;
    if major <> trunc(major) or major not between 1 and 999 then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
  end if;
  if jsonb_array_length(p_batch -> 'samples') not between 1 and 20 then
    raise exception 'Invalid performance batch' using errcode = '22023';
  end if;

  for sample in select value from jsonb_array_elements(p_batch -> 'samples') loop
    if jsonb_typeof(sample) <> 'object' then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
    if not (sample ?& sample_keys) or sample - sample_keys <> '{}'::jsonb
      or coalesce(sample ->> 'metric', '') not in ('app_start', 'menu_load', 'checkout_submit')
      or jsonb_typeof(sample -> 'bucket') <> 'number' or jsonb_typeof(sample -> 'count') <> 'number' then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
    bucket_number := (sample ->> 'bucket')::numeric;
    sample_count := (sample ->> 'count')::numeric;
    if bucket_number <> trunc(bucket_number) or bucket_number not between 0 and 4
      or sample_count <> trunc(sample_count) or sample_count not between 1 and 100 then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
    observations := observations + sample_count::integer;
    if observations > 100 then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
  end loop;

  received := clock_timestamp();
  -- The conflicting-row update is conditional under the row lock, so parallel calls cannot spend the same slot.
  insert into performance_private.rate_windows as budget (window_start, rate_key, accepted)
    values (date_bin('15 minutes', received, '2000-01-01 UTC'::timestamptz), p_rate_key, 1)
    on conflict (window_start, rate_key) do update set accepted = budget.accepted + 1 where budget.accepted < 12;
  if not found then return false; end if;

  insert into performance_private.samples (received_at, brand, audience, browser_family, browser_major, metric, bucket, observations)
    select date_trunc('hour', received, 'UTC'), p_batch ->> 'brand', p_batch ->> 'audience', p_batch ->> 'browserFamily', major::integer,
      entry.metric, entry.bucket::integer, entry.count::integer
    from jsonb_to_recordset(p_batch -> 'samples') as entry(metric text, bucket numeric, count numeric);

  -- Every accepted batch updates details and durable counts in the same transaction.
  insert into performance_private.daily_counts as daily (day, brand, audience, metric, bucket, observations)
    select (received at time zone 'UTC')::date, p_batch ->> 'brand', p_batch ->> 'audience',
      entry.metric, entry.bucket::integer, sum(entry.count::integer)
    from jsonb_to_recordset(p_batch -> 'samples') as entry(metric text, bucket numeric, count numeric)
    group by entry.metric, entry.bucket
    order by entry.metric, entry.bucket
    on conflict (day, brand, audience, metric, bucket)
    do update set observations = daily.observations + excluded.observations;
  return true;
end;
$$;

create function public.purge_performance_samples() returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  purged bigint;
  cutoff timestamptz := statement_timestamp();
begin
  -- Retain the previous window while requests that started just before the boundary finish.
  delete from performance_private.rate_windows
    where window_start < date_bin('15 minutes', cutoff, '2000-01-01 UTC'::timestamptz) - interval '15 minutes';
  -- A bucket expires when the entire hour is at least 14 days old.
  delete from performance_private.samples
    where received_at < date_trunc('hour', cutoff - interval '336 hours', 'UTC');
  get diagnostics purged = row_count;
  return purged;
end;
$$;

revoke all on function public.record_performance_batch(text, jsonb), public.purge_performance_samples()
  from public, anon, authenticated, service_role;
grant execute on function public.record_performance_batch(text, jsonb), public.purge_performance_samples()
  to service_role;

commit;
