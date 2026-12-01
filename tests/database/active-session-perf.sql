\set ON_ERROR_STOP on
-- Cost of the per-operation active-session lookup (#213, criterion 6). Self-contained; rolls back.
-- Asserted (deterministic, never a time threshold):
--   1. auth.sessions has a single-column primary key on id, the column every lookup filters by;
--   2. the exact lookups behind (and the pending-deletion check that the RLS helper adds, on customer_lifecycle_private.accounts) session_rls_private.require_active_session() (RLS writes) and
--      customer_lifecycle_private.require_active_session() (RPCs), and the users KEY SHARE before it, are index scans
--      on a 20 000-row table, with literal values and with a generic (parameterised) plan, and never a Seq Scan;
--   3. both helpers accept the live session after the load.
-- Reported (RAISE NOTICE, never asserted, because shared machines are noisy): microseconds per call of each helper against a
-- baseline that only reads the JWT, and the cost of one direct menu-item UPDATE as `authenticated` as it is now and with the session
-- checks (trigger and policy conjuncts) removed. The EXPLAINed queries are fragments of the helper bodies, checked against the live function text.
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
-- Each template below is a fragment of a helper's body, tied to the real function by a text check (pg_get_functiondef, whitespace
-- normalised), so the suite fails if a helper's query changes. Only its parameters (claim, auth.uid(), session, p_caller) are replaced for EXPLAIN.
create function public.t_norm(t text) returns text language sql immutable as $$ select regexp_replace(t, '\s+', ' ', 'g') $$;
do $$
declare
  u constant text := '21331000-0000-4000-8000-000000004e20';   -- user 20 000
  sid constant text := auth.implicit_session('21331000-0000-4000-8000-000000004e20'::uuid)::text;
  rls_t constant text := 'from auth.sessions s where s.id = claim::uuid and s.user_id = auth.uid() and (s.not_after is null or s.not_after > clock_timestamp())';
  pending_t constant text := 'from customer_lifecycle_private.accounts a where a.customer_id = auth.uid() and a.state = ''deletion_pending''';
  life_t constant text := 'from auth.sessions where id=session and user_id=p_caller and (not_after is null or not_after > clock_timestamp()) for share';
  users_t constant text := 'from auth.users where id=p_caller for key share';
  rls_def text := public.t_norm(pg_get_functiondef('session_rls_private.require_active_session()'::regprocedure));
  life_def text := public.t_norm(pg_get_functiondef('customer_lifecycle_private.require_active_session(uuid)'::regprocedure));
  -- literal(t) and generic(t): the template with the session and user as literals, or as $1 and $2.
  q text;
begin
  perform public.test_assert(position(rls_t in rls_def) > 0, 'the RLS helper still contains the session lookup that is EXPLAINed here');
  perform public.test_assert(position(pending_t in rls_def) > 0, 'the RLS helper still contains the pending-deletion check that is EXPLAINed here');
  perform public.test_assert(position(life_t in life_def) > 0, 'the RPC helper still contains the session lookup that is EXPLAINed here');
  perform public.test_assert(position(users_t in life_def) > 0, 'the RPC helper still contains the users lock that is EXPLAINed here');
  -- Literal plans.
  perform public.test_assert(public.t_indexed(public.t_plan('select 1 ' || replace(replace(rls_t, 'claim::uuid', quote_literal(sid) || '::uuid'), 'auth.uid()', quote_literal(u) || '::uuid')), 'sessions'), 'RLS helper lookup is an index scan on auth.sessions (literal plan)');
  perform public.test_assert(public.t_indexed(public.t_plan('select 1 ' || replace(pending_t, 'auth.uid()', quote_literal(u) || '::uuid')), 'accounts'), 'the pending-deletion check is an index scan on accounts (literal plan)');
  perform public.test_assert(public.t_indexed(public.t_plan('select 1 ' || replace(replace(life_t, 'id=session', 'id=' || quote_literal(sid) || '::uuid'), 'user_id=p_caller', 'user_id=' || quote_literal(u) || '::uuid')), 'sessions'), 'RPC helper lookup (FOR SHARE) is an index scan on auth.sessions (literal plan)');
  perform public.test_assert(public.t_indexed(public.t_plan('select 1 ' || replace(users_t, 'p_caller', quote_literal(u) || '::uuid')), 'users'), 'the users KEY SHARE is an index scan on auth.users (literal plan)');
  -- Generic plans, as a plpgsql function with parameters would cache them: $1 is the session, $2 the user.
  set local plan_cache_mode = force_generic_plan;
  execute 'prepare perf_rls(uuid, uuid) as select 1 ' || replace(replace(rls_t, 'claim::uuid', '$1'), 'auth.uid()', '$2');
  execute 'prepare perf_pending(uuid) as select 1 ' || replace(pending_t, 'auth.uid()', '$1');
  execute 'prepare perf_life(uuid, uuid) as select 1 ' || replace(replace(life_t, 'id=session', 'id=$1'), 'user_id=p_caller', 'user_id=$2');
  execute 'prepare perf_users(uuid) as select 1 ' || replace(users_t, 'p_caller', '$1');
  perform public.test_assert(public.t_indexed(public.t_plan('execute perf_rls(null, null)'), 'sessions'), 'RLS helper lookup is an index scan (generic plan)');
  perform public.test_assert(public.t_indexed(public.t_plan('execute perf_pending(null)'), 'accounts'), 'the pending-deletion check is an index scan (generic plan)');
  perform public.test_assert(public.t_indexed(public.t_plan('execute perf_life(null, null)'), 'sessions'), 'RPC helper lookup is an index scan (generic plan)');
  perform public.test_assert(public.t_indexed(public.t_plan('execute perf_users(null)'), 'users'), 'users KEY SHARE is an index scan (generic plan)');
  deallocate perf_rls; deallocate perf_pending; deallocate perf_life; deallocate perf_users;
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

-- The same direct menu-item UPDATE as `authenticated` in three states, swapped inside this transaction only:
--   current   : the statement trigger guard_direct_write (calls require_active_session() once per statement) and the policy conjunct
--               (in USING and in WITH CHECK, evaluated as an InitPlan);
--   no policy : the trigger stays, the conjuncts are removed (what is NOT the pre-#213 state);
--   pre-#213  : the trigger is disabled too, so no session lookup runs at all.
set local role authenticated;
do $$
declare
  m constant integer := 500; t0 timestamptz; i integer; cur numeric; no_policy numeric; pre numeric;
  upd constant text := 'update public.menu_items set name = ''Perf one'' where id = ''21330000-0000-4000-8000-0000000000d1''';
begin
  t0 := clock_timestamp(); for i in 1..m loop execute upd; end loop; cur := extract(epoch from clock_timestamp() - t0) * 1e6 / m;
  perform public.test_assert((select count(*) from public.menu_items where id='21330000-0000-4000-8000-0000000000d1' and name='Perf one') = 1, 'the owner can update the item with an active session');
  reset role;
  alter policy menu_admin_update on public.menu_items using (public.is_business_admin(business_id)) with check (public.is_business_admin(business_id));
  set local role authenticated;
  t0 := clock_timestamp(); for i in 1..m loop execute upd; end loop; no_policy := extract(epoch from clock_timestamp() - t0) * 1e6 / m;
  reset role;
  alter table public.menu_items disable trigger require_active_session;
  set local role authenticated;
  t0 := clock_timestamp(); for i in 1..m loop execute upd; end loop; pre := extract(epoch from clock_timestamp() - t0) * 1e6 / m;
  reset role;
  raise notice 'menu_items UPDATE as authenticated (us per statement, % statements): current %, trigger kept and policy conjuncts removed %, pre-#213 (no trigger, no conjuncts) %, cost of the checks %',
    m, round(cur,1), round(no_policy,1), round(pre,1), round(cur - pre,1);
end $$;
reset role;
rollback;
