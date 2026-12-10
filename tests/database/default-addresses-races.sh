# Sourced by run.sh in each disposable PostGIS layout.
default_address_sql() { docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$db" "$@"; }
default_address_wait() {
  local predicate=$1
  for _ in {1..100}; do
    if [[ $(default_address_sql -tA -c "select count(*) from pg_stat_activity where datname=current_database() and ($predicate)") == 1 ]]; then return; fi
    sleep 0.05
  done
  echo "Default-address race did not reach: $predicate" >&2
  return 1
}
default_address_call() {
  printf "begin; set application_name='%s'; set local role authenticated; select set_config('request.jwt.claim.sub','18800000-0000-4000-8000-000000000003',true); select set_config('request.jwt.claims','{\"session_id\":\"18820000-0000-4000-8000-00000000000%s\"}',true); %s select pg_sleep(%s); commit;\n" "$1" "$2" "$3" "$4"
}
default_address_race() {
  local first_pid second_pid
  default_address_call default-address-first 1 "$1" 3 | default_address_sql >/dev/null &
  first_pid=$!
  default_address_wait "application_name='default-address-first' and wait_event='PgSleep'"
  default_address_call default-address-second 2 "$2" 0 | default_address_sql >/dev/null &
  second_pid=$!
  default_address_wait "application_name='default-address-second' and exists (
    select 1 from pg_stat_activity holder where holder.application_name='default-address-first'
      and holder.pid=any(pg_blocking_pids(pg_stat_activity.pid)))"
  wait "$first_pid" || { echo 'First default-address transaction failed' >&2; return 1; }
  wait "$second_pid" || { echo 'Second default-address transaction failed' >&2; return 1; }
}

default_address_sql >/dev/null <<'SQL'
insert into auth.sessions(id,user_id) values
  ('18820000-0000-4000-8000-000000000001','18800000-0000-4000-8000-000000000003'),
  ('18820000-0000-4000-8000-000000000002','18800000-0000-4000-8000-000000000003');
SQL

new_address='insert into public.customer_addresses(label,house,street_area,latitude,longitude,location_source)'
default_address_race \
  "$new_address values ('home','First insert','Fixture Road',0.4,0.4,'pin');" \
  "$new_address values ('work','Second insert','Fixture Road',0.4,0.4,'pin');"
default_address_sql >/dev/null <<'SQL'
set role authenticated;
select set_config('request.jwt.claim.sub','18800000-0000-4000-8000-000000000003',false);
select public.test_assert((select count(*)=2 and count(*) filter (where is_default)=1
  and bool_or(is_default and house='First insert') from public.list_addresses('ammu-sammu')),
  'simultaneous first inserts both succeed and yield one default');
SQL

default_address_race \
  "select public.set_default_address((select id from public.customer_addresses where house='Second insert'));" \
  "select public.set_default_address((select id from public.customer_addresses where house='First insert'));"
default_address_sql >/dev/null <<'SQL'
set role authenticated;
select set_config('request.jwt.claim.sub','18800000-0000-4000-8000-000000000003',false);
select public.test_assert((select count(*)=2 and bool_and(version=1) and count(*) filter (where is_default)=1
  and bool_or(is_default and house='First insert') from public.list_addresses('kokani-dine-inn')),
  'simultaneous set-default requests serialize, the last takes effect and neither address version changes');
SQL

echo "Default delivery address races passed ($db)."
