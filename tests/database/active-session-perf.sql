\set ON_ERROR_STOP on
-- Cost of the per-operation active-session lookup (#213, criterion 6). Self-contained; rolls back.
-- Asserted (deterministic, never a time threshold):
--   1. auth.sessions has a single-column primary key on id, the column every lookup filters by;
--   2. the exact lookups behind (and the pending-deletion check that the RLS helper adds, on customer_lifecycle_private.accounts) session_rls_private.require_active_session() (RLS writes) and
--      customer_lifecycle_private.require_active_session() (RPCs), and the users KEY SHARE before it, are index scans
--      on a 20 000-row table, with literal values and with a generic (parameterised) plan, and never a Seq Scan;
--   3. both helpers accept the live session after the load.
-- Reported (RAISE NOTICE, never asserted, because shared machines are noisy): microseconds per call of each helper against a
-- baseline that only reads the JWT, and the cost of one direct menu-item UPDATE as `authenticated` with and without the
-- session conjunct in its policy. The lookups below copy the helpers' SQL; if a helper's query changes, change them too.
begin;
-- The owner of Ammu Sammu, with a session that differs from the user id, and one menu item to update.
insert into auth.users(id) values ('21330000-0000-4000-8000-000000000001');
insert into auth.sessions(id,user_id) values ('21330000-0000-4000-b000-000000000001','21330000-0000-4000-8000-000000000001');
insert into public.business_memberships(business_id,user_id,role) values ('10000000-0000-4000-8000-000000000001','21330000-0000-4000-8000-000000000001','admin');
insert into public.menu_categories(id,business_id,name,sort_order) values ('21330000-0000-4000-8000-0000000000c1','10000000-0000-4000-8000-000000000001','Perf mains',90);
insert into public.menu_items(id,business_id,name,category_id,price_paise,diet,sort_order) values
 ('21330000-0000-4000-8000-0000000000d1','10000000-0000-4000-8000-000000000001','Perf one','21330000-0000-4000-8000-0000000000c1',20000,'veg',0);
-- A realistic table size: the fixture trigger gives every user one session.
insert into auth.users(id) select ('21331000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid from generate_series(1,20000) n;
insert into customer_lifecycle_private.accounts(customer_id) select id from auth.users on conflict do nothing;
analyze auth.users; analyze auth.sessions; analyze customer_lifecycle_private.accounts;

-- 1. The primary key is on id alone.
select public.test_assert(exists (
    select 1 from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum=i.indkey[0]
    where i.indrelid='auth.sessions'::regclass and i.indisprimary and i.indnatts=1 and a.attname='id'),
  'auth.sessions has a primary key on id alone');

-- 2. The plans. plan() returns the EXPLAIN (FORMAT JSON) of a statement; uses_index() is true when a scan of the table is an index scan
-- (plain, index only or bitmap), never a Seq Scan.
create function public.t_plan(stmt text) returns jsonb language plpgsql as $$
declare j jsonb; begin execute 'explain (format json) ' || stmt into j; return j; end $$;
create function public.t_indexed(plan jsonb, rel text) returns boolean language sql immutable as $$
  select jsonb_path_exists(plan, '$[*].Plan.** ? (@."Relation Name" == $rel && @."Node Type" like_regex "Index")', jsonb_build_object('rel', rel))
     and not jsonb_path_exists(plan, '$[*].Plan.** ? (@."Relation Name" == $rel && @."Node Type" == "Seq Scan")', jsonb_build_object('rel', rel)) $$;
do $$
declare
  u constant text := '21331000-0000-4000-8000-000000004e20';   -- user 20 000
  s text := '''' || auth.implicit_session('21331000-0000-4000-8000-000000004e20'::uuid)::text || '''';
  rls_lookup text; life_lookup text; users_lock text; pending text;
begin
  rls_lookup  := format('select 1 from auth.sessions s where s.id = %s::uuid and s.user_id = %L::uuid and (s.not_after is null or s.not_after > clock_timestamp())', s, u);
  life_lookup := format('select 1 from auth.sessions where id = %s::uuid and user_id = %L::uuid and (not_after is null or not_after > clock_timestamp()) for share', s, u);
  users_lock  := format('select 1 from auth.users where id = %L::uuid for key share', u);
  pending := format('select 1 from customer_lifecycle_private.accounts a where a.customer_id = %L::uuid and a.state = ''deletion_pending''', u);
  perform public.test_assert(public.t_indexed(public.t_plan(pending), 'accounts'), 'the pending-deletion check is an index scan on accounts (literal plan)');
  perform public.test_assert(public.t_indexed(public.t_plan(rls_lookup), 'sessions'), 'RLS helper lookup is an index scan on auth.sessions (literal plan)');
  perform public.test_assert(public.t_indexed(public.t_plan(life_lookup), 'sessions'), 'RPC helper lookup (FOR SHARE) is an index scan on auth.sessions (literal plan)');
  perform public.test_assert(public.t_indexed(public.t_plan(users_lock), 'users'), 'the users KEY SHARE is an index scan on auth.users (literal plan)');
  -- The generic plan, as a plpgsql function with parameters would cache it.
  set local plan_cache_mode = force_generic_plan;
  prepare perf_rls(uuid, uuid) as select 1 from auth.sessions s where s.id = $1 and s.user_id = $2 and (s.not_after is null or s.not_after > clock_timestamp());
  prepare perf_life(uuid, uuid) as select 1 from auth.sessions where id = $1 and user_id = $2 and (not_after is null or not_after > clock_timestamp()) for share;
  prepare perf_users(uuid) as select 1 from auth.users where id = $1 for key share;
  perform public.test_assert(public.t_indexed(public.t_plan('execute perf_rls(null, null)'), 'sessions'), 'RLS helper lookup is an index scan (generic plan)');
  perform public.test_assert(public.t_indexed(public.t_plan('execute perf_life(null, null)'), 'sessions'), 'RPC helper lookup is an index scan (generic plan)');
  perform public.test_assert(public.t_indexed(public.t_plan('execute perf_users(null)'), 'users'), 'users KEY SHARE is an index scan (generic plan)');
  deallocate perf_rls; deallocate perf_life; deallocate perf_users;
  reset plan_cache_mode;
end $$;

-- 3 and the report. Calls run as the owner, with a live JWT.
select set_config('request.jwt.claim.sub','21330000-0000-4000-8000-000000000001',false),
       set_config('request.jwt.claims', jsonb_build_object('sub','21330000-0000-4000-8000-000000000001','session_id','21330000-0000-4000-b000-000000000001')::text, false);
do $$
declare
  n constant integer := 2000;      -- calls per helper
  caller constant uuid := '21330000-0000-4000-8000-000000000001';
  t0 timestamptz; base numeric; rls numeric; life numeric; i integer;
begin
  perform public.test_assert(session_rls_private.require_active_session(), 'the RLS helper accepts the live session');
  perform customer_lifecycle_private.require_active_session(caller);
  -- Baseline: only read the JWT claim (what both helpers do before the table lookup).
  t0 := clock_timestamp(); for i in 1..n loop perform auth.uid(), auth.jwt()->>'session_id'; end loop;
  base := extract(epoch from clock_timestamp() - t0) * 1e6 / n;
  t0 := clock_timestamp(); for i in 1..n loop perform session_rls_private.require_active_session(); end loop;
  rls := extract(epoch from clock_timestamp() - t0) * 1e6 / n;
  t0 := clock_timestamp(); for i in 1..n loop perform customer_lifecycle_private.require_active_session(caller); end loop;
  life := extract(epoch from clock_timestamp() - t0) * 1e6 / n;
  raise notice 'per call (us, % calls, % sessions): jwt read only %, session_rls_private.require_active_session() %, customer_lifecycle_private.require_active_session() %',
    n, (select count(*) from auth.sessions), round(base,1), round(rls,1), round(life,1);
end $$;

-- The same direct write, as the policy is now and as it was before #213 slice B (the policy is swapped inside this transaction only).
set local role authenticated;
do $$
declare
  m constant integer := 500; t0 timestamptz; with_session numeric; without_session numeric; i integer;
begin
  t0 := clock_timestamp(); for i in 1..m loop update public.menu_items set name = 'Perf one' where id = '21330000-0000-4000-8000-0000000000d1'; end loop;
  with_session := extract(epoch from clock_timestamp() - t0) * 1e6 / m;
  perform public.test_assert((select count(*) from public.menu_items where id='21330000-0000-4000-8000-0000000000d1' and name='Perf one') = 1, 'the owner can update the item with an active session');
  reset role;
  alter policy menu_admin_update on public.menu_items using (public.is_business_admin(business_id)) with check (public.is_business_admin(business_id));
  set local role authenticated;
  t0 := clock_timestamp(); for i in 1..m loop update public.menu_items set name = 'Perf one' where id = '21330000-0000-4000-8000-0000000000d1'; end loop;
  without_session := extract(epoch from clock_timestamp() - t0) * 1e6 / m;
  reset role;
  raise notice 'menu_items UPDATE as authenticated (us per statement, % statements): with the session conjunct %, without %, difference %',
    m, round(with_session,1), round(without_session,1), round(with_session - without_session,1);
end $$;
reset role;
rollback;
