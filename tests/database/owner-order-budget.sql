\set ON_ERROR_STOP on
-- Owners check and reset a customer's checkout budget (#216, criterion 5). Self-contained; everything rolls back.
-- Users: 1 A owns Ammu Sammu; 2 B owns Kokani Dine Inn; 3 C is a customer of BOTH restaurants (50 Ammu orders, 3 Kokani orders);
-- 4 D is a Kokani-only customer; 5 U has an account and no restaurant; 6 L left Ammu; 7 P is pending deletion (linked to Ammu);
-- 8 R owns Ammu (rate limit); 9 S owns Ammu (old attempts, then removed); 10 owns Ammu but is pending deletion; 11 and 12 own Ammu
-- (lock checks).
begin;
create function public.ob_user(n integer) returns uuid language sql immutable as $$ select ('21600000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid $$;
-- Run as role r (and user n when not null); returns the answer, or raises what the statement raised.
create function public.ob_call(r text, n integer, fn text, slug text, phone text, p_claims text default '') returns jsonb language plpgsql as $$
declare answer jsonb;
begin
  perform set_config('request.jwt.claim.sub', coalesce(public.ob_user(n)::text,''), false);
  perform set_config('request.jwt.claims', p_claims, false);
  execute format('set local role %I', r);
  begin execute format('select public.%I($1,$2)', fn) into answer using slug, phone; exception when others then reset role; raise; end;
  reset role; return answer;
end $$;
create function public.ob_fails(r text, n integer, fn text, slug text, phone text, state text, what text, p_claims text default '') returns void language plpgsql as $$
declare d text; m text;
begin
  begin perform public.ob_call(r, n, fn, slug, phone, p_claims); raise exception 'accepted: % % %', r, n, fn;
  exception when others then
    get stacked diagnostics d = pg_exception_detail; m = sqlerrm;
    if m like 'accepted:%' then raise; end if;
    -- The wording of every refusal says nothing about accounts, customers, numbers or ids.
    if m ~* '(account|customer|exist|regist|link|found|restaurant|[0-9])' or coalesce(d,'') !~ '^[A-Z_]*$' then raise exception 'refusal wording discloses something: % / %', m, d; end if;
    if sqlstate = state and coalesce(d,'') = coalesce(what,'') then return; end if;
    raise exception 'expected % / % but got % / % (%) for % as % %', state, what, sqlstate, d, m, fn, r, n;
  end;
end $$;
create function public.ob_used(slug text, n integer) returns integer language sql as $$
  select ((public.manage_order_budget(slug, public.ob_user(n)))->>'used')::integer $$;

insert into auth.users(id,phone) values
 (public.ob_user(1),'919800000001'),(public.ob_user(2),'919800000002'),(public.ob_user(3),'919800000003'),(public.ob_user(4),'919800000004'),
 (public.ob_user(5),'919800000005'),(public.ob_user(6),'919800000006'),(public.ob_user(7),'919800000007'),(public.ob_user(8),'919800000008'),(public.ob_user(9),'919800000009'),(public.ob_user(10),'919800000010'),(public.ob_user(11),'919800000011'),(public.ob_user(12),'919800000012');
delete from public.business_memberships;
insert into public.business_memberships(business_id,user_id,role,display_name) values
 ('10000000-0000-4000-8000-000000000001',public.ob_user(1),'admin','Owner A'),
 ('10000000-0000-4000-8000-000000000002',public.ob_user(2),'admin','Owner B'),
 ('10000000-0000-4000-8000-000000000001',public.ob_user(8),'admin','Owner R'),
 ('10000000-0000-4000-8000-000000000001',public.ob_user(9),'admin','Owner S'),
 ('10000000-0000-4000-8000-000000000001',public.ob_user(10),'admin','Owner P'),
 ('10000000-0000-4000-8000-000000000001',public.ob_user(11),'admin','Owner T'),
 ('10000000-0000-4000-8000-000000000001',public.ob_user(12),'admin','Owner U');
insert into public.customer_businesses(customer_id,business_id,state) values
 (public.ob_user(3),'10000000-0000-4000-8000-000000000001','active'),(public.ob_user(3),'10000000-0000-4000-8000-000000000002','active'),
 (public.ob_user(4),'10000000-0000-4000-8000-000000000002','active'),(public.ob_user(6),'10000000-0000-4000-8000-000000000001','left'),
 (public.ob_user(7),'10000000-0000-4000-8000-000000000001','active');
insert into customer_lifecycle_private.accounts(customer_id,state) values (public.ob_user(7),'deletion_pending'),(public.ob_user(10),'deletion_pending') on conflict (customer_id) do update set state='deletion_pending';
insert into public.customer_addresses(id,customer_id,label,house,street_area,latitude,longitude,location_source)
 values ('74216000-0000-4000-8000-000000000003',public.ob_user(3),'home','House','Road',0.5,0.5,'pin');
-- 50 Ammu orders and 3 Kokani orders for C, placed just now (the budget trigger lets exactly 50 in).
insert into public.orders(business_id,customer_id,customer_name,customer_phone,delivery_address_line,latitude,longitude,address_label,address_house,address_street_area,address_location_source,saved_address_id,saved_address_version,subtotal_paise,delivery_fee_paise,total_paise,idempotency_key,request_hash)
select b.id,public.ob_user(3),'Budget customer','+919876543210','Road',0.5,0.5,'home','House','Road','pin','74216000-0000-4000-8000-000000000003',1,100,0,100,md5('ob-'||b.slug||n)::uuid,'fixture'
from (values ('10000000-0000-4000-8000-000000000001'::uuid,'a',50),('10000000-0000-4000-8000-000000000002'::uuid,'k',3)) b(id,slug,cnt) cross join lateral generate_series(1,b.cnt) n;
select public.test_assert(public.ob_used('ammu-sammu',3)=50 and public.ob_used('kokani-dine-inn',3)=3, 'fixture: 50 Ammu and 3 Kokani orders count');

-- Grants and shape --------------------------------------------------------------------------------------------------------------
do $$ declare f text; t text; begin
  foreach f in array array['public.owner_check_order_budget(text,text)','public.owner_reset_order_budget(text,text)','offers_private.owner_order_budget(text,text,boolean)'] loop
    perform public.test_assert(has_function_privilege('authenticated',f,'execute') and not has_function_privilege('anon',f,'execute') and not has_function_privilege('service_role',f,'execute'),'authenticated-only '||f);
  end loop;
  foreach f in array array['public.owner_check_order_budget(text,text)','public.owner_reset_order_budget(text,text)'] loop
    perform public.test_assert(not (select prosecdef from pg_proc where oid=f::regprocedure) and (select proconfig @> array['search_path=""'] from pg_proc where oid=f::regprocedure),'invoker wrapper with empty path '||f);
  end loop;
  perform public.test_assert((select prosecdef and proconfig @> array['search_path=""'] from pg_proc where oid='offers_private.owner_order_budget(text,text,boolean)'::regprocedure),'definer with empty path');
  perform public.test_assert(not has_function_privilege('authenticated','public.manage_order_budget(text,uuid,boolean)','execute') and has_function_privilege('service_role','public.manage_order_budget(text,uuid,boolean)','execute'),'the support RPC keeps its service-role-only grant');
  perform public.test_assert(not has_function_privilege('authenticated','offers_private.order_budget_limit()','execute'),'the limit function has no client grant');
  foreach t in array array['offers_private.owner_budget_attempts','offers_private.owner_budget_audit'] loop
    perform public.test_assert((select relrowsecurity from pg_class where oid=t::regclass),'RLS on '||t);
    perform public.test_assert(not has_table_privilege('anon',t,'select,insert,update,delete') and not has_table_privilege('authenticated',t,'select,insert,update,delete') and not has_table_privilege('service_role',t,'select,insert,update,delete'),'no direct grants on '||t);
  end loop;
  perform public.test_assert((select array_agg(column_name::text order by ordinal_position) from information_schema.columns where table_schema='offers_private' and table_name='owner_budget_audit')
    = array['id','business_id','actor_id','customer_id','customer_phone_last4','used_before','created_at'],'audit has no column that could hold a full phone or a name');
  perform public.test_assert(offers_private.order_budget_limit()=50,'the single source of truth is 50');
end $$;

-- Refusals ----------------------------------------------------------------------------------------------------------------------
do $$ declare fn text; begin
  foreach fn in array array['owner_check_order_budget','owner_reset_order_budget'] loop
    perform public.ob_fails('authenticated',2,fn,'ammu-sammu','9800000003','42501','OWNER_ACCESS_REQUIRED');   -- another restaurant's owner
    perform public.ob_fails('authenticated',3,fn,'ammu-sammu','9800000003','42501','OWNER_ACCESS_REQUIRED');   -- a customer
    perform public.ob_fails('authenticated',5,fn,'ammu-sammu','9800000003','42501','OWNER_ACCESS_REQUIRED');   -- no restaurant at all
    perform public.ob_fails('authenticated',1,fn,'no-such-place','9800000003','42501','OWNER_ACCESS_REQUIRED'); -- unknown slug: the same answer
    perform public.ob_fails('anon',null,fn,'ammu-sammu','9800000003','42501','');
    perform public.ob_fails('service_role',null,fn,'ammu-sammu','9800000003','42501','');
    perform public.ob_fails('authenticated',null,fn,'ammu-sammu','9800000003','42501','');
    perform public.ob_fails('authenticated',1,fn,'ammu-sammu','12345','22023','INVALID_PHONE');
    perform public.ob_fails('authenticated',1,fn,'ammu-sammu','+14155550123','22023','INVALID_PHONE');
    perform public.ob_fails('authenticated',1,fn,'ammu-sammu','5800000003','22023','INVALID_PHONE');
    perform public.ob_fails('authenticated',1,fn,'ammu-sammu',null,'22023','INVALID_PHONE');
    perform public.ob_fails('authenticated',1,fn,'ammu-sammu',repeat('9',33),'22023','INVALID_PHONE');
  end loop;
end $$;
select public.test_assert(not exists(select 1 from offers_private.owner_budget_attempts where actor_id in (public.ob_user(2),public.ob_user(3),public.ob_user(5))), 'refused callers never reach the rate limit or the lookup');
select public.test_assert(not exists(select 1 from offers_private.owner_budget_audit) and not exists(select 1 from offers_private.order_budget_resets), 'refusals changed nothing');

-- An owner whose own account is pending deletion is refused identically for an unknown number and for a linked customer, before the lookup.
do $$ declare fn text; begin
  foreach fn in array array['owner_check_order_budget','owner_reset_order_budget'] loop
    perform public.ob_fails('authenticated',10,fn,'ammu-sammu','9800000099','42501','OWNER_ACCESS_REQUIRED');
    perform public.ob_fails('authenticated',10,fn,'ammu-sammu','9800000003','42501','OWNER_ACCESS_REQUIRED');
    perform public.ob_fails('authenticated',10,fn,'ammu-sammu','9800000004','42501','OWNER_ACCESS_REQUIRED');
  end loop;
end $$;
select public.test_assert(not exists(select 1 from offers_private.owner_budget_attempts where actor_id=public.ob_user(10)), 'an ineligible owner never reaches the rate limit or the lookup');
select public.test_assert(not exists(select 1 from offers_private.owner_budget_audit) and not exists(select 1 from offers_private.order_budget_resets), 'ineligible owners changed nothing');

-- Sessions: an ended, forged, foreign or malformed session is refused with INVALID_SESSION for both functions, before anything else.
insert into auth.sessions(id,user_id,not_after) values ('21600000-0000-4000-8000-0000000000e1', public.ob_user(1), now() - interval '1 hour');
do $$ declare fn text; claims text; begin
  foreach fn in array array['owner_check_order_budget','owner_reset_order_budget'] loop
    foreach claims in array array[
      '{"session_id":"21600000-0000-4000-8000-0000000000e1"}',                                       -- ended
      '{"session_id":"21600000-0000-4000-8000-0000000000e2"}',                                       -- forged: no such session
      '{"session_id":"' || auth.implicit_session(public.ob_user(2)) || '"}',                         -- another user's live session
      '{"session_id":"not-a-uuid"}', '{"role":"authenticated"}'] loop                                -- malformed, missing
      perform public.ob_fails('authenticated',1,fn,'ammu-sammu','9800000003','42501','INVALID_SESSION',claims);
      perform public.ob_fails('authenticated',1,fn,'ammu-sammu','9800000099','42501','INVALID_SESSION',claims);
    end loop;
  end loop;
end $$;

-- Locks: the caller's membership is locked (FOR SHARE) BEFORE any answer, found or not. Row locks last to the end of this transaction,
-- so xmax shows them without a second session. Disabling the under-lock re-check, or moving it after the not-found return, fails here.
select public.test_assert((select count(*)=0 from public.business_memberships where user_id in (public.ob_user(11),public.ob_user(12)) and xmax::text <> '0'), 'fixture: memberships 11 and 12 are not locked yet');
do $$ begin
  perform set_config('request.jwt.claim.sub', public.ob_user(11)::text, false); perform set_config('request.jwt.claims','',false);
  set local role authenticated;
  perform public.owner_check_order_budget('ammu-sammu','9800000099');   -- unknown number
  reset role;
end $$;
select public.test_assert((select xmax::text <> '0' from public.business_memberships where user_id=public.ob_user(11)) and (select xmax::text = '0' from public.business_memberships where user_id=public.ob_user(12)),
  'a not-found answer is given only after the owner membership is locked under the lock');
do $$ begin
  perform set_config('request.jwt.claim.sub', public.ob_user(12)::text, false); perform set_config('request.jwt.claims','',false);
  set local role authenticated;
  perform public.owner_check_order_budget('ammu-sammu','9800000003');   -- linked customer
  reset role;
end $$;
select public.test_assert((select xmax::text <> '0' from public.business_memberships where user_id=public.ob_user(12)), 'a found answer is given only after the owner membership is locked under the lock');
select public.test_assert((select xmax::text = '0' from public.business_memberships where user_id=public.ob_user(10)), 'a refused owner never locked anything');

-- Oracle safety: every number that is not a linked customer of THIS restaurant gives the same answer ----------------------------
do $$ declare fn text; phone text; answers jsonb; begin
  foreach fn in array array['owner_check_order_budget','owner_reset_order_budget'] loop
    answers := '[]'::jsonb;
    foreach phone in array array['9800000099','9800000005','9800000004','9800000006','9800000007','+91 98000 00004'] loop
      -- unknown; account without a restaurant; a customer of ANOTHER restaurant; one who left; one pending deletion
      answers := answers || public.ob_call('authenticated',1,fn,'ammu-sammu',phone);
    end loop;
    perform public.test_assert((select count(distinct a)=1 and min(a::text)='{"found": false}' from jsonb_array_elements(answers) a), 'every non-linked number answers exactly {"found": false} for '||fn);
  end loop;
end $$;
select public.test_assert(not exists(select 1 from offers_private.owner_budget_audit) and not exists(select 1 from offers_private.order_budget_resets), 'a not-found reset changed nothing');
select public.test_assert((select count(*)=12 from offers_private.owner_budget_attempts where actor_id=public.ob_user(1)), 'not-found lookups are counted by the rate limit');
select public.test_assert(public.ob_used('kokani-dine-inn',4)=0, 'the Kokani-only customer was untouched by the Ammu owner');

-- Check ------------------------------------------------------------------------------------------------------------------------
do $$ declare r jsonb; v text; begin
  foreach v in array array['9800000003','+91 98000 00003','919800000003','09800000003','(98000)-00003'] loop
    r := public.ob_call('authenticated',1,'owner_check_order_budget','ammu-sammu',v);
    perform public.test_assert(r->>'found'='true' and r->>'reset'='false' and (r->>'used')::int=50 and (r->>'limit')::int=50 and r->>'phone_last4'='0003' and r->>'window_resets_at' is not null, 'check answers used/limit/window/last4 for '||v);
    perform public.test_assert((select array_agg(k order by k) from jsonb_object_keys(r) k) = array['found','limit','phone_last4','reset','used','window_resets_at'], 'check returns no name, id or full phone');
    perform public.test_assert(r::text !~ '9800000003|Budget customer|21600000', 'no full phone, name or id in the answer');
  end loop;
  r := public.ob_call('authenticated',1,'owner_check_order_budget','ammu-sammu','9800000003');
  perform public.test_assert((r->>'window_resets_at')::timestamptz between clock_timestamp() + interval '59 minutes' and clock_timestamp() + interval '61 minutes', 'the window ends an hour after the oldest counted order');
end $$;
select public.test_assert(not exists(select 1 from offers_private.owner_budget_audit), 'a check writes no audit row');
select public.test_assert(public.ob_used('ammu-sammu',3)=50, 'a check changes nothing');

-- Reset: one restaurant only ----------------------------------------------------------------------------------------------------
select public.test_assert((public.ob_call('authenticated',2,'owner_reset_order_budget','kokani-dine-inn','98000 00003')->>'used')::int=0, 'the Kokani owner resets the Kokani budget');
select public.test_assert(public.ob_used('kokani-dine-inn',3)=0 and public.ob_used('ammu-sammu',3)=50, 'reset affects only that restaurant');
select public.test_assert((select count(*)=1 and min(customer_phone_last4)='0003' and min(used_before)=3 and min(actor_id::text)=public.ob_user(2)::text and min(business_id::text)='10000000-0000-4000-8000-000000000002' from offers_private.owner_budget_audit), 'the audit row has the actor, restaurant, last four digits and used count');
do $$ declare r jsonb; begin
  r := public.ob_call('authenticated',1,'owner_reset_order_budget','ammu-sammu','9800000003');
  perform public.test_assert(r->>'found'='true' and r->>'reset'='true' and (r->>'used')::int=0 and (r->>'limit')::int=50 and r->>'window_resets_at' is null and r->>'phone_last4'='0003', 'the Ammu owner resets the Ammu budget');
  perform public.test_assert((public.ob_call('authenticated',1,'owner_check_order_budget','ammu-sammu','9800000003')->>'used')::int=0, 'the budget is free after the reset');
end $$;
select public.test_assert((select count(*)=2 and count(*) filter (where customer_phone_last4='0003')=2 from offers_private.owner_budget_audit) and not exists(select 1 from offers_private.owner_budget_audit a where row_to_json(a)::text ~ '9800000003|Budget|Owner'), 'audit rows keep the last four digits only');
select public.test_assert((select used_before=50 and actor_id=public.ob_user(1) from offers_private.owner_budget_audit where business_id='10000000-0000-4000-8000-000000000001'), 'the Ammu audit row records 50 used');
select public.test_assert((select count(*)=53 from public.orders where customer_id=public.ob_user(3)), 'a reset keeps every order');

-- Rate limit: 30 lookups an hour per owner --------------------------------------------------------------------------------------
do $$ declare n integer; begin
  for n in 1..30 loop perform public.ob_call('authenticated',8,'owner_check_order_budget','ammu-sammu','9800000099'); end loop;
  perform public.ob_fails('authenticated',8,'owner_check_order_budget','ammu-sammu','9800000099','PT429','RATE_LIMITED');
  perform public.ob_fails('authenticated',8,'owner_reset_order_budget','ammu-sammu','9800000003','PT429','RATE_LIMITED');
end $$;
select public.test_assert((select count(*)=30 from offers_private.owner_budget_attempts where actor_id=public.ob_user(8)), 'the refused call is not counted');
select public.test_assert((public.ob_call('authenticated',1,'owner_check_order_budget','ammu-sammu','9800000003')->>'found')='true', 'another owner is not affected by the limit');
insert into offers_private.owner_budget_attempts(actor_id,business_id,created_at)
  select public.ob_user(9),'10000000-0000-4000-8000-000000000001',clock_timestamp()-interval '61 minutes' from generate_series(1,40);
select public.test_assert((public.ob_call('authenticated',9,'owner_check_order_budget','ammu-sammu','9800000003')->>'found')='true', 'lookups older than an hour do not count');
-- A removed owner is refused.
delete from public.business_memberships where user_id=public.ob_user(9);
select public.ob_fails('authenticated',9,'owner_reset_order_budget','ammu-sammu','9800000003','42501','OWNER_ACCESS_REQUIRED');
select public.ob_fails('authenticated',9,'owner_check_order_budget','ammu-sammu','9800000099','42501','OWNER_ACCESS_REQUIRED');
select public.ob_fails('authenticated',9,'owner_check_order_budget','ammu-sammu','9800000003','42501','OWNER_ACCESS_REQUIRED');
rollback;
