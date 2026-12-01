# Sourced by run.sh once per final PostGIS layout. Local disposable database only. (#59 slice C1)
# Real concurrent sessions, synchronised by polling pg_stat_activity / pg_blocking_pids (no blind sleeps; the only sleep is the
# 50 ms poll interval). The holder runs the call and keeps its transaction open with pg_sleep; the second session must be seen waiting
# behind the restaurant lock before the holder commits.
#   1. two owners remove each other: exactly one succeeds.
#   2. the remaining owner removes the other while deleting their own account (two sessions): the deletion is refused (ONLY_OWNER);
#      an owner's deletion in flight makes a removal of that owner refuse (TARGET_NOT_OWNER); a removal in flight first lets the
#      removed owner's own deletion through, and one usable owner is always left.
#   3. add vs remove of the same user, in both orders; an add waiting behind the target's deletion is refused.
om_sql() { docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$db" "$@"; }
om_tmp=$(mktemp -d /tmp/owner-membership-races.XXXXXX)
om_wait() {
  local predicate="$1" seen=false
  for _ in {1..200}; do
    if [[ $(om_sql -tA -c "select count(*) from pg_stat_activity where datname=current_database() and ($predicate)") == 1 ]]; then seen=true; break; fi
    sleep 0.05
  done
  if [[ "$seen" != true ]]; then echo "Owner membership race never observed: $predicate" >&2; cat "$om_tmp"/*.log >&2; exit 1; fi
}
# app, hold seconds, role, user number (0 for none), session number, statement
om_call() {
  printf "begin; set application_name='%s'; set local role %s; select set_config('request.jwt.claim.sub','59100000-0000-4000-8000-%012d',true); select set_config('request.jwt.claims','{\"session_id\":\"59100000-0000-4000-b000-%012d\"}',true); %s select pg_sleep(%s); commit;\n" "$1" "$3" "$4" "$5" "$6" "$2"
}
om_u() { printf '59100000-0000-4000-8000-%012d' "$1"; }
om_slug=kokani-dine-inn
om_business=10000000-0000-4000-8000-000000000002
# holder: app, role, user, session, statement. Holds for 3 s after the statement.
om_hold() { om_call "$1" 3 "$2" "$3" "$4" "$5" | om_sql >"$om_tmp/$1.log" 2>&1 & om_pid=$!; om_wait "application_name='$1' and wait_event='PgSleep'"; }
# waiter: must be blocked behind the holder before the holder is allowed to finish.
om_waiter() { om_call "$1" 0 "$2" "$3" "$4" "$5" | om_sql >"$om_tmp/$1.log" 2>&1 & om_pid2=$!; om_wait "application_name='$1' and cardinality(pg_blocking_pids(pid))>0"; }
om_ok() { wait "$1" || { cat "$om_tmp/$2.log" >&2; echo "Owner membership race: $2 failed" >&2; exit 1; }; }
om_refused() { # pid, log name, detail code
  if wait "$1"; then echo "Owner membership race: $2 was accepted" >&2; exit 1; fi
  grep -q "DETAIL:  $3" "$om_tmp/$2.log" || { cat "$om_tmp/$2.log" >&2; echo "Owner membership race: $2 failed for another reason (wanted $3)" >&2; exit 1; }
}
# Reset the restaurant to exactly these owners (numbers), all accounts active.
om_owners() {
  local v="" n
  for n in "$@"; do v+="('$om_business','$(om_u "$n")','admin','Race $n'),"; done
  om_sql >/dev/null <<SQL
delete from public.business_memberships where business_id='$om_business';
delete from customer_lifecycle_private.accounts where customer_id::text like '59100000-%';
insert into public.business_memberships(business_id,user_id,role,display_name) values ${v%,};
SQL
}
om_owner_list() { om_sql -tA -c "select coalesce(string_agg(right(user_id::text,2),',' order by user_id),'') from public.business_memberships where business_id='$om_business'"; }
om_events() { om_sql -tA -c "select string_agg(action||':'||right(target_id::text,2),',' order by id) from (select * from public.owner_membership_events where business_id='$om_business' order by id desc limit $1) e"; }
om_expect() { [[ "$1" == "$2" ]] || { echo "Owner membership race: $3 (got '$1', wanted '$2')" >&2; exit 1; }; }

om_sql >/dev/null <<'SQL'
create table public.om_race_parked as select * from public.business_memberships where business_id='10000000-0000-4000-8000-000000000002';
delete from public.business_memberships where business_id='10000000-0000-4000-8000-000000000002';
insert into auth.users(id,phone) select ('59100000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid, '9198111100'||lpad(n::text,2,'0') from generate_series(1,9) n;
insert into auth.sessions(id,user_id) select ('59100000-0000-4000-b000-'||lpad(n::text,12,'0'))::uuid, ('59100000-0000-4000-8000-'||lpad(least(n,9)::text,12,'0'))::uuid from generate_series(1,9) n;
-- A second live session for user 1 (number 11).
insert into auth.sessions(id,user_id) values ('59100000-0000-4000-b000-000000000011','59100000-0000-4000-8000-000000000001');
SQL

# 1. Two owners remove each other at once: exactly one succeeds.
om_owners 1 2
om_hold om-r1-first authenticated 1 1 "select public.remove_owner('$om_slug','$(om_u 2)');"; om_first=$om_pid
om_waiter om-r1-second authenticated 2 2 "select public.remove_owner('$om_slug','$(om_u 1)');"; om_second=$om_pid2
om_ok "$om_first" om-r1-first
om_refused "$om_second" om-r1-second OWNER_ACCESS_REQUIRED
om_expect "$(om_owner_list)" 01 'mutual removal must leave exactly the first remover'
om_expect "$(om_events 5)" removed:02 'mutual removal must write exactly one audit row'

# 2a. The last owner (1) removes 2 while deleting their own account from another session: the deletion waits, then is refused.
om_owners 1 2
om_hold om-r2a-remove authenticated 1 1 "select public.remove_owner('$om_slug','$(om_u 2)');"; om_first=$om_pid
om_waiter om-r2a-delete authenticated 1 11 'select public.request_account_deletion();'; om_second=$om_pid2
om_ok "$om_first" om-r2a-remove
om_refused "$om_second" om-r2a-delete ONLY_OWNER
om_expect "$(om_owner_list)" 01 'the deletion must not leave the restaurant without an owner'
om_expect "$(om_sql -tA -c "select count(*) from customer_lifecycle_private.accounts where customer_id='$(om_u 1)' and state='deletion_pending'")" 0 'the refused deletion must not mark the account pending'

# 2b. An owner's deletion is in flight; the other owner's removal of them waits, then refuses (they are gone).
om_owners 5 6
om_hold om-r2b-delete authenticated 5 5 'select public.request_account_deletion();'; om_first=$om_pid
om_waiter om-r2b-remove authenticated 6 6 "select public.remove_owner('$om_slug','$(om_u 5)');"; om_second=$om_pid2
om_ok "$om_first" om-r2b-delete
om_refused "$om_second" om-r2b-remove TARGET_NOT_OWNER
om_expect "$(om_owner_list)" 06 'one usable owner must remain'
om_expect "$(om_sql -tA -c "select count(*) from customer_lifecycle_private.accounts where customer_id='$(om_u 5)' and state='deletion_pending'")" 1 'the deletion went through'

# 2c. A removal is in flight; the removed owner's own deletion waits and then (they are no longer an owner) goes through. One owner remains.
om_owners 7 8
om_hold om-r2c-remove authenticated 7 7 "select public.remove_owner('$om_slug','$(om_u 8)');"; om_first=$om_pid
om_waiter om-r2c-delete authenticated 8 8 'select public.request_account_deletion();'; om_second=$om_pid2
om_ok "$om_first" om-r2c-remove
om_ok "$om_second" om-r2c-delete
om_expect "$(om_owner_list)" 07 'the remover must be the remaining usable owner'

# 3a. Add first (T=3 is not an owner), a removal of T waits and then succeeds: the audit reads added, removed.
om_owners 1 2
om_hold om-r3a-add service_role 0 0 "select public.complete_add_owner('$om_slug','$(om_u 1)','$(om_u 3)','Race 3');"; om_first=$om_pid
om_waiter om-r3a-remove authenticated 2 2 "select public.remove_owner('$om_slug','$(om_u 3)');"; om_second=$om_pid2
om_ok "$om_first" om-r3a-add
om_ok "$om_second" om-r3a-remove
om_expect "$(om_owner_list)" 01,02 'add then remove must leave only the original owners'
om_expect "$(om_events 2)" added:03,removed:03 'add then remove audit order'

# 3b. Remove first (T is an owner), an add of T waits and then re-adds: the audit reads removed, added.
om_owners 1 2 3
om_hold om-r3b-remove authenticated 2 2 "select public.remove_owner('$om_slug','$(om_u 3)');"; om_first=$om_pid
om_waiter om-r3b-add service_role 0 0 "select public.complete_add_owner('$om_slug','$(om_u 1)','$(om_u 3)','Race 3 again');"; om_second=$om_pid2
om_ok "$om_first" om-r3b-remove
om_ok "$om_second" om-r3b-add
om_expect "$(om_owner_list)" 01,02,03 'remove then add must end with the person re-added'
om_expect "$(om_events 2)" removed:03,added:03 'remove then add audit order'

# 3c. The target's own deletion is in flight (accounts lock held): the add waits, then is refused and adds nothing.
om_owners 1 2
om_hold om-r3c-delete authenticated 9 9 'select public.request_account_deletion();'; om_first=$om_pid
om_waiter om-r3c-add service_role 0 0 "select public.complete_add_owner('$om_slug','$(om_u 1)','$(om_u 9)','Race 9');"; om_second=$om_pid2
om_ok "$om_first" om-r3c-delete
om_refused "$om_second" om-r3c-add TARGET_PENDING_DELETION
om_expect "$(om_owner_list)" 01,02 'a pending target must not become an owner'

# Restore the fixture.
om_sql >/dev/null <<'SQL'
delete from public.owner_membership_events where business_id='10000000-0000-4000-8000-000000000002';
delete from public.business_memberships where business_id='10000000-0000-4000-8000-000000000002';
delete from auth.users where id::text like '59100000-%';
insert into public.business_memberships select * from public.om_race_parked;
drop table public.om_race_parked;
SQL
rm -rf "$om_tmp"
echo 'Owner membership races passed.'
