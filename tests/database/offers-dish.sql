\set ON_ERROR_STOP on
-- Dish-level offers (#182 slice D1): the offer_dishes table, special prices in quotes and orders, the coupon rule (dishes with a special
-- price are left out of order-level offers), place-time changes, order-line constraints, RLS and tenant isolation, both restaurants.
-- Self-contained; rolls back. The concurrent races live in offers-dish-races.sh.
begin;
-- Customers 1-4, owner 5 (Ammu Sammu) and owner 6 (Kokani Dine Inn).
insert into auth.users(id) select ('18210000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid from generate_series(1,6) n;
insert into public.business_memberships(business_id,user_id,role) values
 ('10000000-0000-4000-8000-000000000001','18210000-0000-4000-8000-000000000005','admin'),
 ('10000000-0000-4000-8000-000000000002','18210000-0000-4000-8000-000000000006','admin');
insert into public.customer_addresses(customer_id,label,house,street_area,latitude,longitude,location_source)
 select ('18210000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'home','Dish house','Dish road',0.5,0.5,'pin' from generate_series(1,4) n;
do $$ declare ns text; begin
  select n.nspname into strict ns from pg_extension e join pg_namespace n on n.oid=e.extnamespace where e.extname='postgis';
  execute format('update public.businesses set is_demo=false,service_area=%I.st_geomfromtext(''MULTIPOLYGON(((0 0,1 0,1 1,0 1,0 0)))'',4326),service_area_source=''dish offers test'',service_area_version=''test'',service_area_verified_at=now(),ordering_enabled=true,accepting_orders=true,opens_at=null,closes_at=null,min_order_paise=0 where slug in (''ammu-sammu'',''kokani-dine-inn'')',ns);
end $$;
update public.businesses set delivery_fee_paise=5000 where slug='ammu-sammu';
update public.businesses set delivery_fee_paise=3000 where slug='kokani-dine-inn';
insert into public.menu_items(id,business_id,name,category_id,price_paise,diet) values
 ('18210000-0000-4000-a000-000000000001','10000000-0000-4000-8000-000000000001','D300',public.test_category('10000000-0000-4000-8000-000000000001','Dish offers'),30000,'veg'),
 ('18210000-0000-4000-a000-000000000002','10000000-0000-4000-8000-000000000001','D250',public.test_category('10000000-0000-4000-8000-000000000001','Dish offers'),25000,'veg'),
 ('18210000-0000-4000-a000-000000000003','10000000-0000-4000-8000-000000000001','D150',public.test_category('10000000-0000-4000-8000-000000000001','Dish offers'),15000,'veg'),
 ('18210000-0000-4000-a000-000000000011','10000000-0000-4000-8000-000000000002','K200',public.test_category('10000000-0000-4000-8000-000000000002','Dish offers'),20000,'non_veg'),
 ('18210000-0000-4000-a000-000000000012','10000000-0000-4000-8000-000000000002','K100',public.test_category('10000000-0000-4000-8000-000000000002','Dish offers'),10000,'non_veg');

-- Helpers (rolled back with the suite).
-- A cart from "NAME:qty,NAME:qty".
create function public.td_cart(p_spec text, p_slug text default 'ammu-sammu') returns jsonb language sql stable as $$
  select jsonb_agg(jsonb_build_object('menu_item_id',m.id,'quantity',split_part(t.p,':',2)::integer) order by t.ord)
  from unnest(string_to_array(p_spec,',')) with ordinality t(p,ord)
  join public.menu_items m on m.name=split_part(t.p,':',1) and m.business_id=(select id from public.businesses where slug=p_slug) $$;
-- The menu-priced lines price_items would return, without the hours or availability checks (for direct apply_dish_offers calls).
create function public.td_lines(p_spec text, p_slug text default 'ammu-sammu') returns jsonb language sql stable as $$
  select jsonb_agg(jsonb_build_object('menu_item_id',m.id,'quantity',split_part(t.p,':',2)::integer,'unit_price_paise',m.price_paise,
    'line_total_paise',m.price_paise::bigint*split_part(t.p,':',2)::integer) order by t.ord)
  from unnest(string_to_array(p_spec,',')) with ordinality t(p,ord)
  join public.menu_items m on m.name=split_part(t.p,':',1) and m.business_id=(select id from public.businesses where slug=p_slug) $$;
create function public.td_login(u integer) returns void language sql as $$
  select set_config('request.jwt.claim.sub',('18210000-0000-4000-8000-'||lpad(u::text,12,'0')),false) $$;
create function public.td_quote(p_cart jsonb, p_code text default null, p_slug text default 'ammu-sammu') returns jsonb language sql as $$ select public.quote_order(p_slug,p_cart,p_code) $$;
create function public.td_place(k integer, p_cart jsonb, p_code text default null, p_accepted jsonb default null, p_slug text default 'ammu-sammu') returns jsonb language sql as $$
  select public.place_order(p_slug,p_cart,public.test_delivery('T'),null,('18210000-0000-4000-9000-'||lpad(k::text,12,'0'))::uuid,
    coalesce(p_accepted,public.quote_order(p_slug,p_cart,p_code)->'pricing'),p_code) $$;
-- An automatic dish offer (all days, no window) and, separately, an order-level offer.
create function public.td_dish_offer(p_name text, p_slug text default 'ammu-sammu') returns uuid language sql as $$
  insert into public.offers(business_id,name,kind,apply_mode) select id,p_name,'dish_price','automatic' from public.businesses where slug=p_slug returning id $$;
create function public.td_special(p_offer uuid, p_item text, p_price integer) returns void language sql as $$
  insert into public.offer_dishes(offer_id,business_id,menu_item_id,special_price_paise)
  select o.id,o.business_id,m.id,p_price from public.offers o join public.menu_items m on m.business_id=o.business_id and m.name=p_item where o.id=p_offer $$;
create function public.td_offer(p_kind text, p_value integer, p_apply text default 'automatic', p_code text default null, p_min integer default 0,
  p_max integer default null, p_name text default 'Order offer') returns uuid language sql as $$
  insert into public.offers(business_id,name,kind,value,max_discount_paise,min_order_paise,apply_mode,code)
  select id,p_name,p_kind,p_value,p_max,p_min,p_apply,p_code from public.businesses where slug='ammu-sammu' returning id $$;
create function public.td_clear() returns void language sql as $$
  delete from public.orders where customer_id::text like '18210000-%';
  delete from public.offers;
  delete from offers_private.code_attempts $$;
create function public.td_fails(stmt text, expected text, expected_detail text default null) returns void language plpgsql as $$
declare d text;
begin
  begin execute stmt;
  exception when others then
    get stacked diagnostics d = pg_exception_detail;
    if sqlstate = expected and (expected_detail is null or d = expected_detail) then return; end if;
    raise exception 'wrong error for [%]: % % (%)', stmt, sqlstate, sqlerrm, d;
  end;
  raise exception 'statement should have failed with %: [%]', expected, stmt;
end $$;
create function public.td_rows(stmt text) returns integer language plpgsql as $$
declare n integer; begin execute stmt; get diagnostics n = row_count; return n; end $$;
-- apply_dish_offers for a cart at a fixed instant, as jsonb (trusted: the function is not callable by clients).
create function public.td_apply(p_spec text, p_now timestamptz, p_cust integer default 1, p_slug text default 'ammu-sammu') returns jsonb language sql as $$
  select to_jsonb(r) from offers_private.apply_dish_offers((select id from public.businesses where slug=p_slug),
    ('18210000-0000-4000-8000-'||lpad(p_cust::text,12,'0'))::uuid,public.td_lines(p_spec,p_slug),p_now,null) r $$;
create function public.td_keys(j jsonb) returns text language sql immutable as $$ select string_agg(k,',' order by k) from jsonb_object_keys(j) k $$;

-- 1. Structure, grants, publications ---------------------------------------------------------------
select public.test_assert((select relrowsecurity from pg_class where oid='public.offer_dishes'::regclass),'offer_dishes has RLS');
select public.test_assert(not exists(select 1 from pg_publication_tables where tablename='offer_dishes'),'offer_dishes is not in a realtime publication');
select public.test_assert(not has_table_privilege('anon','public.offer_dishes','select,insert,update,delete')
  and has_table_privilege('authenticated','public.offer_dishes','select') and not has_table_privilege('authenticated','public.offer_dishes','insert,update,delete,truncate'),'offer_dishes: owners read, nobody writes');
select public.test_assert((select confdeltype='r' from pg_constraint where conname='offer_dishes_menu_fk') and (select confdeltype='c' from pg_constraint where conname='offer_dishes_offer_fk')
  and (select conkey::text from pg_constraint where conname='offer_dishes_menu_fk')<>'{}','the menu foreign key is RESTRICT');
do $$ declare f text; begin
  foreach f in array array['offers_private.apply_dish_offers(uuid,uuid,jsonb,timestamptz,uuid[])'] loop
    perform public.test_assert(not has_function_privilege('anon',f,'execute') and not has_function_privilege('authenticated',f,'execute') and not has_function_privilege('service_role',f,'execute'),'internal '||f||' is not callable by clients');
  end loop;
  foreach f in array array['offers_private.list_active_dish_offers(text)','public.list_active_dish_offers(text)','offers_private.save_offer_dishes(uuid,integer,jsonb)','public.save_offer_dishes(uuid,integer,jsonb)'] loop
    perform public.test_assert(has_function_privilege('authenticated',f,'execute') and not has_function_privilege('service_role',f,'execute')
      and (has_function_privilege('anon',f,'execute') = (f like '%list_active_dish_offers%')),'exact grants for '||f);
    perform public.test_assert((select proconfig @> array['search_path=""'] and prosecdef = (f like 'offers_private.%') from pg_proc where oid=f::regprocedure),'definer/invoker split and empty search_path for '||f);
  end loop;
  -- The replaced functions keep their old privileges.
  foreach f in array array['offers_private.evaluate(public.offers,uuid,bigint,bigint,timestamptz)','offers_private.lock_offers(uuid,uuid,text)','offers_private.resolve(uuid,uuid,text,bigint,bigint,uuid[])','offers_private.guard_offer()'] loop
    perform public.test_assert(not has_function_privilege('anon',f,'execute') and not has_function_privilege('authenticated',f,'execute') and not has_function_privilege('service_role',f,'execute'),'replaced '||f||' is still not callable by clients');
  end loop;
  foreach f in array array['offers_private.quote_order(text,jsonb,text)','offers_private.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb,text)','public.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb)','public.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb,text)','public.quote_order(text,jsonb,text)'] loop
    perform public.test_assert(has_function_privilege('authenticated',f,'execute') and not has_function_privilege('anon',f,'execute') and not has_function_privilege('service_role',f,'execute'),'replaced '||f||' keeps its grants');
  end loop;
end $$;
select public.test_assert(not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='list_active_dish_offers' and p.prosecdef),'the public wrapper is invoker rights');

-- 2. The offers table: dish_price in, bogo out -------------------------------------------------------------
insert into public.offers(business_id,name,kind,apply_mode) values ('10000000-0000-4000-8000-000000000001','Dish ok','dish_price','automatic');
insert into public.offers(business_id,name,kind,apply_mode,first_order_only,per_customer_limit,total_limit,starts_at,ends_at,window_from,window_to,window_days)
  values ('10000000-0000-4000-8000-000000000001','Dish limits','dish_price','automatic',true,2,50,now(),now()+interval '1 day','15:00','18:00',array[1,5]::smallint[]);
create function public.td_try(o jsonb) returns void language plpgsql as $$
declare r public.offers := jsonb_populate_record(null::public.offers,
  '{"name":"Dish try","kind":"dish_price","apply_mode":"automatic"}'::jsonb || jsonb_build_object('business_id','10000000-0000-4000-8000-000000000001') || o);
begin
  insert into public.offers(business_id,name,kind,value,max_discount_paise,min_order_paise,apply_mode,code)
  values (r.business_id,r.name,r.kind,r.value,r.max_discount_paise,coalesce(r.min_order_paise,0),r.apply_mode,r.code);
end $$;
select public.td_try('{}');
do $$ declare c text; begin
  foreach c in array array['{"value":10}','{"apply_mode":"code","code":"DISHCODE"}','{"min_order_paise":100}','{"max_discount_paise":100}','{"kind":"bogo"}','{"kind":"bogo","value":1}','{"kind":"dish_price","value":0}'] loop
    perform public.td_fails(format('select public.td_try(%L)',c),'23514');
  end loop;
end $$;
-- Order-level kinds keep their rules.
select public.td_fails($q$insert into public.offers(business_id,name,kind,value,apply_mode) values ('10000000-0000-4000-8000-000000000001','Percent none','percent',null,'automatic')$q$,'23514');
select public.td_fails($q$insert into public.offers(business_id,name,kind,value,apply_mode) values ('10000000-0000-4000-8000-000000000001','Free value','free_delivery',5,'automatic')$q$,'23514');
-- An offer that has dishes must stay a dish offer; one without can still change kind.
select public.td_clear();
select set_config('t.o1',public.td_dish_offer('Has dishes')::text,false);
select public.td_special(current_setting('t.o1')::uuid,'D300',20000);
select public.td_fails(format($q$update public.offers set kind='percent', value=10 where id=%L$q$,current_setting('t.o1')),'23514');
select public.td_fails(format($q$update public.offers set kind='free_delivery', value=null where id=%L$q$,current_setting('t.o1')),'23514');
select public.test_assert((select kind='dish_price' and version=1 from public.offers where id=current_setting('t.o1')::uuid),'the refused kind change left the offer alone');
select public.td_offer('percent',10,p_name=>'Percent to dish');
update public.offers set kind='dish_price', value=null where name='Percent to dish';
select public.test_assert((select kind='dish_price' and value is null from public.offers where name='Percent to dish'),'a percent offer without dishes can become a dish offer');

-- 3. Cart quote shape: no dish offer means exactly the old quote ---------------------------------------------
select public.td_clear();
set role authenticated; select public.td_login(1);
select public.test_assert(public.td_quote(public.td_cart('D250:1'))->'pricing'=public.test_quote('ammu-sammu',public.td_cart('D250:1'))
  and public.td_keys(public.td_quote(public.td_cart('D250:1'))->'pricing')='delivery_fee_paise,lines,min_order_paise,subtotal_paise,total_paise'
  and public.td_keys(public.td_quote(public.td_cart('D250:1'))->'pricing'->'lines'->0)='line_total_paise,menu_item_id,quantity,unit_price_paise'
  and public.td_keys(public.td_quote(public.td_cart('D250:1')))='nudge,offer_error,outcome,pricing','a cart with no dish offer has exactly the old quote keys');
reset role;
-- A dish offer on a different dish, or one that is ineligible, changes nothing for this cart.
select public.td_special(public.td_dish_offer('Other dish'),'D300',20000);
select public.td_special(public.td_dish_offer('Paused dish'),'D250',10000);
update public.offers set paused=true where name='Paused dish';
set role authenticated; select public.td_login(1);
select public.test_assert(public.td_quote(public.td_cart('D250:1'))->'pricing'=public.test_quote('ammu-sammu',public.td_cart('D250:1')),'an offer for another dish or a paused one leaves the quote byte-identical');
-- An order-level offer on a cart with no dish offer: same keys as slice A (discount_paise and offer, nothing dish-specific).
reset role; select public.td_offer('flat',1000);
set role authenticated; select public.td_login(1);
select public.test_assert(public.td_keys(public.td_quote(public.td_cart('D250:1'))->'pricing')='delivery_fee_paise,discount_paise,lines,min_order_paise,offer,subtotal_paise,total_paise'
  and public.td_keys(public.td_quote(public.td_cart('D250:1'))->'pricing'->'lines'->0)='line_total_paise,menu_item_id,quantity,unit_price_paise','an order offer without a dish offer keeps the slice A quote shape');
-- The six-argument place_order of a client built before offers still places a plain cart.
select public.test_assert(public.place_order('ammu-sammu',public.td_cart('D250:1'),public.test_delivery('T'),null,'18210000-0000-4000-9000-000000000900',public.test_quote('ammu-sammu',public.td_cart('D250:1')))->>'outcome'='pricing_changed',
  'a client that knows nothing about offers still gets the slice A answer when an order offer applies');
select public.test_assert(public.td_place(901,public.td_cart('D250:1'))->>'outcome'='placed' and not (public.td_place(901,public.td_cart('D250:1')) ? 'dish_discount_paise'),'a plain order has no dish_discount_paise key');
reset role; select public.td_clear();

-- 4. The happy-hour example: special price at 5:59 pm IST, regular price at 6:01 pm ------------------------------
select set_config('t.hh',public.td_dish_offer('Happy hour')::text,false);
select public.td_special(current_setting('t.hh')::uuid,'D300',20000);
update public.offers set window_from='15:00', window_to='18:00', window_days=array[1,2,3,4,5,6,7]::smallint[] where id=current_setting('t.hh')::uuid;
-- Monday 14 Dec 2026.
select set_config('t.at1759',public.td_apply('D300:1,D250:1','2026-12-14 17:59:00+05:30')::text,false);
select public.test_assert((current_setting('t.at1759')::jsonb->>'effective_subtotal')::integer=45000 and (current_setting('t.at1759')::jsonb->>'eligible_subtotal')::integer=25000
  and (current_setting('t.at1759')::jsonb->>'dish_discount')::integer=10000
  and current_setting('t.at1759')::jsonb->'lines'->0->'dish_offer'->>'price_paise'='20000' and current_setting('t.at1759')::jsonb->'lines'->0->>'line_total_paise'='20000'
  and current_setting('t.at1759')::jsonb->'lines'->0->>'unit_price_paise'='30000' and current_setting('t.at1759')::jsonb->'lines'->0->>'dish_discount_paise'='10000'
  and current_setting('t.at1759')::jsonb->'lines'->0->'dish_offer'->>'name'='Happy hour' and current_setting('t.at1759')::jsonb->'lines'->0->'dish_offer'->>'kind'='dish_price'
  and public.td_keys(current_setting('t.at1759')::jsonb->'lines'->1)='line_total_paise,menu_item_id,quantity,unit_price_paise','5:59 pm: the special price applies to the chosen dish only');
select set_config('t.at1801',public.td_apply('D300:1,D250:1','2026-12-14 18:01:00+05:30')::text,false);
select public.test_assert((current_setting('t.at1801')::jsonb->>'effective_subtotal')::integer=55000 and (current_setting('t.at1801')::jsonb->>'eligible_subtotal')::integer=55000
  and (current_setting('t.at1801')::jsonb->>'dish_discount')::integer=0 and current_setting('t.at1801')::jsonb->'lines'=public.td_lines('D300:1,D250:1'),'6:01 pm: the regular price, and the lines come back exactly as priced');
select public.test_assert((public.td_apply('D300:1','2026-12-14 15:00:00+05:30')->>'dish_discount')::integer=10000
  and (public.td_apply('D300:1','2026-12-14 14:59:59+05:30')->>'dish_discount')::integer=0
  and (public.td_apply('D300:1','2026-12-14 17:59:59+05:30')->>'dish_discount')::integer=10000
  and (public.td_apply('D300:1','2026-12-14 18:00:00+05:30')->>'dish_discount')::integer=0,'the window is [from, to): 3:00 pm in, 6:00 pm out');
select public.test_assert((public.td_apply('D300:3','2026-12-14 16:00:00+05:30')->>'dish_discount')::integer=30000 and (public.td_apply('D300:3','2026-12-14 16:00:00+05:30')->>'effective_subtotal')::integer=60000,'the discount is per unit: 3 x Rs 100 off');

-- 5. Windows: weekdays, past midnight, IST against UTC, Kokani late hours ---------------------------------------------
select public.td_clear();
select set_config('t.w1',public.td_dish_offer('Friday night')::text,false);
select public.td_special(current_setting('t.w1')::uuid,'D300',20000);
update public.offers set window_from='22:00', window_to='02:00', window_days=array[5]::smallint[] where id=current_setting('t.w1')::uuid;
select public.test_assert((public.td_apply('D300:1',t)->>'dish_discount')::integer=10000,'Friday-night window applies '||t)
  from unnest(array['2026-12-18 22:00:00+05:30','2026-12-18 23:30:00+05:30','2026-12-19 00:00:00+05:30','2026-12-19 01:59:00+05:30','2026-12-18 16:30:00+00','2026-12-18 20:00:00+00']::timestamptz[]) t;
select public.test_assert((public.td_apply('D300:1',t)->>'dish_discount')::integer=0,'Friday-night window does not apply '||t)
  from unnest(array['2026-12-19 02:00:00+05:30','2026-12-18 21:59:59+05:30','2026-12-19 23:30:00+05:30','2026-12-17 23:30:00+05:30','2026-12-18 16:29:59+00','2026-12-18 20:30:00+00','2026-12-19 18:00:00+00']::timestamptz[]) t;
-- 2026-12-18 20:00 UTC is Saturday 01:30 in India: it belongs to the window that started on Friday.
update public.offers set window_days=array[6,7]::smallint[], window_from='15:00', window_to='18:00' where id=current_setting('t.w1')::uuid;
select public.test_assert((public.td_apply('D300:1','2026-12-18 16:00:00+05:30')->>'dish_discount')::integer=0 and (public.td_apply('D300:1','2026-12-19 16:00:00+05:30')->>'dish_discount')::integer=10000
  and (public.td_apply('D300:1','2026-12-20 16:00:00+05:30')->>'dish_discount')::integer=10000 and (public.td_apply('D300:1','2026-12-21 16:00:00+05:30')->>'dish_discount')::integer=0,'weekend-only window: Friday no, Saturday and Sunday yes, Monday no');
-- UTC day edge: Friday 18:45 UTC is already Saturday 00:15 in India.
update public.offers set window_days=array[6]::smallint[], window_from='00:00', window_to='01:00' where id=current_setting('t.w1')::uuid;
select public.test_assert((public.td_apply('D300:1','2026-12-18 18:45:00+00')->>'dish_discount')::integer=10000 and (public.td_apply('D300:1','2026-12-19 18:45:00+00')->>'dish_discount')::integer=0,'weekdays follow the India date, not the UTC date');
-- Kokani Dine Inn: open 11:00 to midnight; a late-night window to midnight.
select set_config('t.k1',public.td_dish_offer('Late night','kokani-dine-inn')::text,false);
select public.td_special(current_setting('t.k1')::uuid,'K200',15000);
update public.offers set window_from='22:00', window_to='00:00', window_days=array[1,2,3,4,5,6,7]::smallint[] where id=current_setting('t.k1')::uuid;
select public.test_assert((public.td_apply('K200:1',t,1,'kokani-dine-inn')->>'dish_discount')::integer=5000,'Kokani late window applies '||t)
  from unnest(array['2026-12-14 22:00:00+05:30','2026-12-14 23:59:00+05:30']::timestamptz[]) t;
select public.test_assert((public.td_apply('K200:1',t,1,'kokani-dine-inn')->>'dish_discount')::integer=0,'Kokani late window does not apply '||t)
  from unnest(array['2026-12-14 21:59:00+05:30','2026-12-15 00:00:00+05:30','2026-12-15 00:30:00+05:30','2026-12-14 11:00:00+05:30']::timestamptz[]) t;
-- Start and end dates, and the offer states evaluate knows.
update public.offers set window_from=null, window_to=null, window_days=null, starts_at='2026-12-15T00:00:00+05:30', ends_at='2026-12-16T00:00:00+05:30' where id=current_setting('t.w1')::uuid;
select public.test_assert((public.td_apply('D300:1','2026-12-14 23:59:59+05:30')->>'dish_discount')::integer=0 and (public.td_apply('D300:1','2026-12-15 00:00:00+05:30')->>'dish_discount')::integer=10000
  and (public.td_apply('D300:1','2026-12-15 23:59:59+05:30')->>'dish_discount')::integer=10000 and (public.td_apply('D300:1','2026-12-16 00:00:00+05:30')->>'dish_discount')::integer=0,'start is inclusive, end is exclusive');

-- 6. Rs 0 special prices, special >= menu, the owner changing a menu price ------------------------------------------------
select public.td_clear();
select set_config('t.z',public.td_dish_offer('Free dish')::text,false);
select public.td_special(current_setting('t.z')::uuid,'D150',0);
select public.test_assert((public.td_apply('D150:2','2026-12-14 12:00:00+05:30')->>'effective_subtotal')::integer=0 and (public.td_apply('D150:2','2026-12-14 12:00:00+05:30')->>'dish_discount')::integer=30000
  and public.td_apply('D150:2','2026-12-14 12:00:00+05:30')->'lines'->0->>'line_total_paise'='0','a Rs 0 special price makes the line free');
set role authenticated; select public.td_login(1);
select set_config('t.zq',public.td_quote(public.td_cart('D150:2'))::text,false);
select public.test_assert((current_setting('t.zq')::jsonb->'pricing'->>'subtotal_paise')::integer=0 and (current_setting('t.zq')::jsonb->'pricing'->>'total_paise')::integer=5000
  and (current_setting('t.zq')::jsonb->'pricing'->>'dish_discount_paise')::integer=30000 and (current_setting('t.zq')::jsonb->'pricing'->'lines'->0->>'unit_price_paise')::integer=15000,'a free dish: subtotal 0, delivery still charged, unit price stays the menu price');
select set_config('t.zo',public.td_place(10,public.td_cart('D150:2'))::text,false);
select public.test_assert(current_setting('t.zo')::jsonb->>'outcome'='placed' and (current_setting('t.zo')::jsonb->>'subtotal_paise')::integer=0 and (current_setting('t.zo')::jsonb->>'total_paise')::integer=5000
  and (current_setting('t.zo')::jsonb->>'dish_discount_paise')::integer=30000,'an order with a free dish is placed');
reset role;
select public.test_assert((select i.line_total_paise=0 and i.unit_price_paise=15000 and i.dish_discount_paise=30000 and i.dish_offer_price_paise=0 and i.dish_offer_name='Free dish' from public.order_items i where i.order_id=(current_setting('t.zo')::jsonb->>'id')::uuid),'the free line keeps the menu price and the Rs 0 special price');
-- A whole order that costs nothing (no delivery fee): total 0 is allowed.
update public.businesses set delivery_fee_paise=0 where slug='ammu-sammu';
set role authenticated; select public.td_login(2);
select public.test_assert(public.td_place(11,public.td_cart('D150:1'))->>'outcome'='placed','a Rs 0 order with no delivery fee is placed');
reset role;
select public.test_assert((select total_paise=0 and subtotal_paise=0 and dish_discount_paise=15000 from public.orders where idempotency_key='18210000-0000-4000-9000-000000000011'),'and it is stored with total 0'); update public.businesses set delivery_fee_paise=5000 where slug='ammu-sammu';
-- A special price at or above the menu price (forged, since save_offer_dishes refuses it) is ignored.
select public.td_clear();
select set_config('t.ge',public.td_dish_offer('Not cheaper')::text,false);
select public.td_special(current_setting('t.ge')::uuid,'D300',30000);
select public.td_special(current_setting('t.ge')::uuid,'D250',35000);
set role authenticated; select public.td_login(1);
select public.test_assert(public.td_quote(public.td_cart('D300:1,D250:1'))->'pricing'=public.test_quote('ammu-sammu',public.td_cart('D300:1,D250:1')),'a special price that is not below the menu price is ignored');
-- The owner changes the menu price after the offer exists.
reset role; select public.td_clear();
select set_config('t.mp',public.td_dish_offer('Price moves')::text,false);
select public.td_special(current_setting('t.mp')::uuid,'D300',20000);
update public.menu_items set price_paise=18000 where name='D300' and business_id='10000000-0000-4000-8000-000000000001';
select public.test_assert((public.td_apply('D300:1','2026-12-14 12:00:00+05:30')->>'dish_discount')::integer=0 and public.td_apply('D300:1','2026-12-14 12:00:00+05:30')->'lines'=public.td_lines('D300:1'),'menu price dropped below the special price: the offer no longer applies and the menu price is charged');
update public.menu_items set price_paise=20000 where name='D300' and business_id='10000000-0000-4000-8000-000000000001';
select public.test_assert((public.td_apply('D300:1','2026-12-14 12:00:00+05:30')->>'dish_discount')::integer=0,'menu price equal to the special price: no offer');
update public.menu_items set price_paise=40000 where name='D300' and business_id='10000000-0000-4000-8000-000000000001';
select public.test_assert((public.td_apply('D300:1','2026-12-14 12:00:00+05:30')->>'dish_discount')::integer=20000 and (public.td_apply('D300:1','2026-12-14 12:00:00+05:30')->>'effective_subtotal')::integer=20000,'menu price raised: the special price still applies and the discount grows');
update public.menu_items set price_paise=30000 where name='D300' and business_id='10000000-0000-4000-8000-000000000001';

-- 7. Two dish offers on one dish: the best price wins, never both -------------------------------------------------------------
select public.td_clear();
insert into public.offers(id,business_id,name,kind,apply_mode,created_at) values
 ('18210000-0000-4000-b000-000000000001','10000000-0000-4000-8000-000000000001','Twenty','dish_price','automatic','2026-11-01T00:00:00Z'),
 ('18210000-0000-4000-b000-000000000002','10000000-0000-4000-8000-000000000001','Fifteen','dish_price','automatic','2026-11-02T00:00:00Z');
select public.td_special('18210000-0000-4000-b000-000000000001','D300',20000);
select public.td_special('18210000-0000-4000-b000-000000000002','D300',15000);
select public.test_assert(public.td_apply('D300:2','2026-12-14 12:00:00+05:30')->'lines'->0->'dish_offer'->>'name'='Fifteen' and (public.td_apply('D300:2','2026-12-14 12:00:00+05:30')->>'dish_discount')::integer=30000,'the lower special price wins, and only its discount is taken');
update public.offers set paused=true where name='Fifteen';
select public.test_assert(public.td_apply('D300:2','2026-12-14 12:00:00+05:30')->'lines'->0->'dish_offer'->>'name'='Twenty','when the best offer is paused the other one applies');
update public.offers set paused=false where name='Fifteen';
-- Ties: earliest created, then lowest id.
update public.offer_dishes set special_price_paise=20000 where offer_id='18210000-0000-4000-b000-000000000002';
select public.test_assert(public.td_apply('D300:1','2026-12-14 12:00:00+05:30')->'lines'->0->'dish_offer'->>'name'='Twenty','tie: the earliest created offer wins');
insert into public.offers(id,business_id,name,kind,apply_mode,created_at) values
 ('18210000-0000-4000-b000-00000000000d','10000000-0000-4000-8000-000000000001','Tie D','dish_price','automatic','2026-11-03T00:00:00Z'),
 ('18210000-0000-4000-b000-00000000000c','10000000-0000-4000-8000-000000000001','Tie C','dish_price','automatic','2026-11-03T00:00:00Z'),
 ('18210000-0000-4000-b000-00000000000f','10000000-0000-4000-8000-000000000001','Tie early','dish_price','automatic','2026-10-01T00:00:00Z'),
 ('18210000-0000-4000-b000-00000000000a','10000000-0000-4000-8000-000000000001','Tie late','dish_price','automatic','2026-11-05T00:00:00Z');
select public.td_special('18210000-0000-4000-b000-00000000000d','D250',10000); select public.td_special('18210000-0000-4000-b000-00000000000c','D250',10000);
select public.td_special('18210000-0000-4000-b000-00000000000f','D150',5000); select public.td_special('18210000-0000-4000-b000-00000000000a','D150',5000);
select public.test_assert(public.td_apply('D250:1','2026-12-14 12:00:00+05:30')->'lines'->0->'dish_offer'->>'name'='Tie C','tie: the lowest id wins when created together');
select public.test_assert(public.td_apply('D150:1','2026-12-14 12:00:00+05:30')->'lines'->0->'dish_offer'->>'name'='Tie early','tie: an earlier created offer beats a lower id');
-- Different dishes in different offers apply side by side.
select public.test_assert((public.td_apply('D300:1,D250:1','2026-12-14 12:00:00+05:30')->>'dish_discount')::integer=10000+15000 and (public.td_apply('D300:1,D250:1','2026-12-14 12:00:00+05:30')->>'effective_subtotal')::integer=20000+10000,'each dish gets its own best offer');

-- 8. The coupon rule: dishes with a special price are left out of order-level offers ------------------------------------------
-- Cart X = D300 (special Rs 200, menu Rs 300) + D250: effective subtotal 45000, ELIGIBLE subtotal 25000, delivery 5000.
select public.td_clear();
select set_config('t.sp',public.td_dish_offer('Special D300')::text,false);
select public.td_special(current_setting('t.sp')::uuid,'D300',20000);
create function public.td_p(p_cart jsonb, p_code text default null) returns jsonb language sql as $$ select public.td_quote(p_cart,p_code)->'pricing' $$;
create function public.td_drop_order_offers() returns void language sql as $$ delete from public.offers where kind<>'dish_price' $$;
select public.td_offer('percent',20,p_name=>'P20');
set role authenticated; select public.td_login(1);
select set_config('t.x',public.td_p(public.td_cart('D300:1,D250:1'))::text,false);
select public.test_assert((current_setting('t.x')::jsonb->>'subtotal_paise')::integer=45000 and (current_setting('t.x')::jsonb->>'discount_paise')::integer=5000
  and (current_setting('t.x')::jsonb->>'dish_discount_paise')::integer=10000 and (current_setting('t.x')::jsonb->>'total_paise')::integer=45000+5000-5000 and current_setting('t.x')::jsonb->'offer'->>'name'='P20',
  'percent: 20% of the ELIGIBLE Rs 250 (not of Rs 450); total = effective subtotal + delivery - discount');
select public.test_assert((public.td_p(public.td_cart('D250:2,D300:1'))->>'discount_paise')::integer=10000,'a mixed cart: only the dishes without a special price are discounted');
reset role; update public.offers set max_discount_paise=3000 where name='P20';
set role authenticated; select public.td_login(1);
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:1'))->>'discount_paise')::integer=3000,'percent: the cap still applies to the eligible discount');
-- Flat: never more than the eligible subtotal.
reset role; select public.td_drop_order_offers(); select public.td_offer('flat',10000,p_name=>'F100');
set role authenticated; select public.td_login(1);
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:1'))->>'discount_paise')::integer=10000 and (public.td_p(public.td_cart('D300:1,D250:1'))->>'total_paise')::integer=45000+5000-10000,'flat: Rs 100 off the eligible dishes');
reset role; select public.td_drop_order_offers(); select public.td_offer('flat',100000,p_name=>'F1000');
set role authenticated; select public.td_login(1);
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:1'))->>'discount_paise')::integer=25000 and (public.td_p(public.td_cart('D300:1,D250:1'))->>'total_paise')::integer=45000+5000-25000,'flat: capped at the eligible Rs 250, not the Rs 450 cart');
select public.test_assert((public.td_p(public.td_cart('D300:1'))->>'discount_paise') is null and not (public.td_p(public.td_cart('D300:1')) ? 'offer') and (public.td_p(public.td_cart('D300:1'))->>'total_paise')::integer=25000,'a cart where every dish has a special price gets no flat discount');
-- Minimum order is checked against the eligible subtotal.
reset role; select public.td_drop_order_offers(); select public.td_offer('percent',20,p_min=>25000,p_name=>'Min 250');
set role authenticated; select public.td_login(1);
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:1'))->>'discount_paise')::integer=5000,'minimum Rs 250 is met by the eligible Rs 250 exactly');
reset role; update public.offers set min_order_paise=25001 where name='Min 250';
set role authenticated; select public.td_login(1);
select set_config('t.nudge',public.td_quote(public.td_cart('D300:1,D250:1'))::text,false);
select public.test_assert(not (current_setting('t.nudge')::jsonb->'pricing' ? 'offer') and (current_setting('t.nudge')::jsonb->'nudge'->>'shortfall_paise')::integer=1 and (current_setting('t.nudge')::jsonb->'pricing'->>'total_paise')::integer=50000,
  'Rs 250.01 minimum is not met by the eligible Rs 250 even though the cart is Rs 450; the nudge says Rs 0.01 more');
reset role; update public.offers set min_order_paise=40000 where name='Min 250';
set role authenticated; select public.td_login(1);
select public.test_assert(not (public.td_p(public.td_cart('D300:1,D250:1')) ? 'offer') and (public.td_quote(public.td_cart('D300:1,D250:1'))->'nudge'->>'shortfall_paise')::integer=15000,'a Rs 400 minimum: the special-price dish does not count towards it');
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:2'))->>'discount_paise')::integer=10000,'adding eligible dishes reaches the minimum (20% of Rs 500)');
-- Free delivery: its own minimum is checked on the eligible subtotal; an all-special cart still gets it.
reset role; select public.td_drop_order_offers(); select public.td_offer('free_delivery',null,p_name=>'Free delivery');
set role authenticated; select public.td_login(1);
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:1'))->>'discount_paise')::integer=5000 and (public.td_p(public.td_cart('D300:1'))->>'discount_paise')::integer=5000
  and (public.td_p(public.td_cart('D300:1'))->>'total_paise')::integer=20000 and public.td_p(public.td_cart('D300:1'))->'offer'->>'kind'='free_delivery','free delivery applies to a mixed cart and to an all-special cart (its minimum is 0)');
reset role; update public.offers set min_order_paise=25000 where name='Free delivery';
set role authenticated; select public.td_login(1);
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:1'))->>'discount_paise')::integer=5000 and not (public.td_p(public.td_cart('D300:1')) ? 'offer'),'free delivery with a Rs 250 minimum: met by the eligible Rs 250, not by an all-special cart');
reset role; update public.offers set min_order_paise=25001 where name='Free delivery';
set role authenticated; select public.td_login(1);
select public.test_assert(not (public.td_p(public.td_cart('D300:1,D250:1')) ? 'offer') and (public.td_quote(public.td_cart('D300:1,D250:1'))->'nudge'->>'shortfall_paise')::integer=1,'free delivery minimum Rs 250.01 is not met by the eligible Rs 250');
reset role; update public.offers set min_order_paise=100 where name='Free delivery';
set role authenticated; select public.td_login(1);
select public.test_assert(not (public.td_p(public.td_cart('D300:1')) ? 'offer') and (public.td_quote(public.td_cart('D300:1'))->'nudge'->>'shortfall_paise')::integer=100,'free delivery with any minimum is not met by an all-special cart (eligible 0)');
-- A cart with no special-price dish behaves exactly as before: eligible = effective.
reset role; select public.td_drop_order_offers(); select public.td_offer('percent',20,p_name=>'P20');
set role authenticated; select public.td_login(1);
select public.test_assert((public.td_p(public.td_cart('D250:1'))->>'discount_paise')::integer=5000 and not (public.td_p(public.td_cart('D250:1')) ? 'dish_discount_paise')
  and public.td_keys(public.td_p(public.td_cart('D250:1')))='delivery_fee_paise,discount_paise,lines,min_order_paise,offer,subtotal_paise,total_paise','a cart without a dish offer is discounted on its whole subtotal');
-- Best automatic order-level offer is chosen on the eligible subtotal: 20% of Rs 250 (Rs 50) loses to flat Rs 60, though 20% of Rs 450 would win.
reset role; select public.td_offer('flat',6000,p_name=>'F60');
set role authenticated; select public.td_login(1);
select public.test_assert(public.td_p(public.td_cart('D300:1,D250:1'))->'offer'->>'name'='F60' and (public.td_p(public.td_cart('D300:1,D250:1'))->>'discount_paise')::integer=6000
  and public.td_p(public.td_cart('D250:2'))->'offer'->>'name'='P20','selection uses the eligible subtotal');
-- Codes follow the same rule; a code that gives no benefit on an all-special cart is refused.
reset role; select public.td_drop_order_offers();
select public.td_offer('percent',10,'code','SAVE10',p_name=>'Save ten');
select public.td_offer('flat',1000,'code','BIG30',p_min=>30000,p_name=>'Big 300');
select public.td_offer('free_delivery',null,'code','FREEDEL',p_name=>'Free delivery code');
set role authenticated; select public.td_login(2);
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:1'),'save10')->>'discount_paise')::integer=2500 and public.td_p(public.td_cart('D300:1,D250:1'),'save10')->'offer'->>'code'='SAVE10','code percent: 10% of the eligible Rs 250');
select public.test_assert(public.td_quote(public.td_cart('D300:1,D250:1'),'big30')->'offer_error'->>'reason'='min_order' and (public.td_quote(public.td_cart('D300:1,D250:1'),'big30')->'offer_error'->>'shortfall_paise')::integer=5000,'code minimum Rs 300: the eligible Rs 250 is Rs 50 short although the cart is Rs 450');
select public.test_assert(public.td_quote(public.td_cart('D300:1'),'save10')->'offer_error'->>'reason'='no_benefit' and not (public.td_p(public.td_cart('D300:1'),'save10') ? 'offer'),'a percent code on an all-special cart gives no benefit');
select public.test_assert((public.td_p(public.td_cart('D300:1'),'freedel')->>'discount_paise')::integer=5000 and public.td_p(public.td_cart('D300:1'),'freedel')->'offer'->>'code'='FREEDEL','a free-delivery code still works on an all-special cart');
-- The restaurant's own minimum order counts the whole cart at the prices paid.
reset role; select public.td_drop_order_offers(); update public.businesses set min_order_paise=40000 where slug='ammu-sammu';
set role authenticated; select public.td_login(1);
select public.test_assert((public.td_p(public.td_cart('D300:1,D250:1'))->>'min_order_paise')::integer=40000 and public.td_place(20,public.td_cart('D300:1,D250:1'))->>'outcome'='placed','minimum Rs 400: the Rs 450 effective cart (eligible only Rs 250) can be placed');
select public.td_fails($q$select public.td_place(21,public.td_cart('D300:1'))$q$,'22023');
select public.test_assert(public.td_place(22,public.td_cart('D300:2'))->>'outcome'='placed','minimum Rs 400 is met exactly by an all-special cart of Rs 400 (menu price Rs 600)');
reset role; update public.businesses set min_order_paise=45000 where slug='ammu-sammu';
set role authenticated; select public.td_login(1);
select public.test_assert(public.td_place(23,public.td_cart('D300:1,D250:1'))->>'outcome'='placed','minimum Rs 450 is met exactly by the effective subtotal');
select public.td_fails($q$select public.td_place(25,public.td_cart('D300:2'))$q$,'22023');
reset role; update public.businesses set min_order_paise=45001 where slug='ammu-sammu';
set role authenticated; select public.td_login(1);
select public.td_fails($q$select public.td_place(24,public.td_cart('D300:1,D250:1'))$q$,'22023');
reset role; update public.businesses set min_order_paise=0 where slug='ammu-sammu';

-- 9. The quote with a dish offer ----------------------------------------------------------------------------------------------
select public.td_clear();
select set_config('t.sp',public.td_dish_offer('Special D300')::text,false);
select public.td_special(current_setting('t.sp')::uuid,'D300',20000);
set role authenticated; select public.td_login(1);
select set_config('t.q',public.td_quote(public.td_cart('D300:2,D250:1'))::text,false);
select public.test_assert(public.td_keys(current_setting('t.q')::jsonb->'pricing')='delivery_fee_paise,dish_discount_paise,lines,min_order_paise,subtotal_paise,total_paise'
  and public.td_keys(current_setting('t.q')::jsonb->'pricing'->'lines'->0)='dish_discount_paise,dish_offer,line_total_paise,menu_item_id,quantity,unit_price_paise'
  and public.td_keys(current_setting('t.q')::jsonb->'pricing'->'lines'->0->'dish_offer')='id,kind,name,price_paise'
  and public.td_keys(current_setting('t.q')::jsonb->'pricing'->'lines'->1)='line_total_paise,menu_item_id,quantity,unit_price_paise','dish keys appear only on the dish line and in the pricing total');
select public.test_assert((current_setting('t.q')::jsonb->'pricing'->'lines'->0->>'unit_price_paise')::integer=30000 and (current_setting('t.q')::jsonb->'pricing'->'lines'->0->>'line_total_paise')::integer=40000
  and (current_setting('t.q')::jsonb->'pricing'->'lines'->0->>'dish_discount_paise')::integer=20000 and (current_setting('t.q')::jsonb->'pricing'->'lines'->0->'dish_offer'->>'price_paise')::integer=20000
  and (current_setting('t.q')::jsonb->'pricing'->>'subtotal_paise')::integer=40000+25000 and (current_setting('t.q')::jsonb->'pricing'->>'dish_discount_paise')::integer=20000
  and (current_setting('t.q')::jsonb->'pricing'->>'total_paise')::integer=65000+5000,'unit price stays the menu price; the line total is the price paid; the subtotal is the effective one');
select public.test_assert(current_setting('t.q')::jsonb->'offer_error'='null'::jsonb and current_setting('t.q')::jsonb->'nudge'='null'::jsonb,'no error and no nudge without an order-level offer');
-- The order keeps the same numbers.
select set_config('t.order',public.td_place(30,public.td_cart('D300:2,D250:1'))::text,false);
select public.test_assert(current_setting('t.order')::jsonb->>'outcome'='placed' and (current_setting('t.order')::jsonb->>'subtotal_paise')::integer=65000 and (current_setting('t.order')::jsonb->>'total_paise')::integer=70000
  and (current_setting('t.order')::jsonb->>'dish_discount_paise')::integer=20000 and (current_setting('t.order')::jsonb->>'discount_paise')::integer=0 and current_setting('t.order')::jsonb->'offer'='null'::jsonb,'placed with the dish discount and no order-level offer');
select public.test_assert(public.td_place(30,public.td_cart('D300:2,D250:1'))=current_setting('t.order')::jsonb,'an immediate replay returns the same order JSON, dish key included');
reset role;
select public.test_assert((select o.subtotal_paise=65000 and o.dish_discount_paise=20000 and o.discount_paise=0 and o.total_paise=70000 and o.offer_id is null from public.orders o where o.id=(current_setting('t.order')::jsonb->>'id')::uuid),'the order row: effective subtotal, dish discount, no order-level snapshot');
select public.test_assert((select sum(i.dish_discount_paise)=o.dish_discount_paise and sum(i.line_total_paise)=o.subtotal_paise from public.orders o join public.order_items i on i.order_id=o.id where o.id=(current_setting('t.order')::jsonb->>'id')::uuid group by o.id),'the sum of the line discounts is the order dish discount and the line totals add up to the subtotal');
select public.test_assert((select count(*)=1 and bool_and(r.scope='dish' and r.discount_paise=20000 and r.offer_id=current_setting('t.sp')::uuid and r.customer_id='18210000-0000-4000-8000-000000000001') from public.offer_redemptions r where r.order_id=(current_setting('t.order')::jsonb->>'id')::uuid),'one redemption for the dish offer, with its share of the discount');
select public.test_assert((select i.name='D300' and i.unit_price_paise=30000 and i.line_total_paise=40000 and i.dish_offer_id=current_setting('t.sp')::uuid and i.dish_offer_name='Special D300' and i.dish_offer_kind='dish_price' and i.dish_offer_price_paise=20000 and i.dish_discount_paise=20000
  from public.order_items i where i.order_id=(current_setting('t.order')::jsonb->>'id')::uuid and i.name='D300') and (select i.dish_offer_id is null and i.dish_discount_paise=0 and i.line_total_paise=25000 from public.order_items i where i.order_id=(current_setting('t.order')::jsonb->>'id')::uuid and i.name='D250'),'the line snapshot names the dish offer and the price paid; the other line has none');
-- The owner sees the usage and the discount per offer.
set role authenticated; select public.td_login(5);
select public.test_assert((select (v->0->>'uses')::integer=1 and (v->0->>'discount_given_paise')::integer=20000 and jsonb_array_length(v)=1 and public.td_keys(v->0)='any_redemption,discount_given_paise,offer_id,uses' from (select public.offer_usage_stats('10000000-0000-4000-8000-000000000001') v) q),'offer_usage_stats counts the dish offer use and its discount, with exactly its documented keys');
select public.test_assert(public.transition_order((current_setting('t.order')::jsonb->>'id')::uuid,'cancelled',1)->>'status'='cancelled','the owner cancels the order');
select public.test_assert((select (v->0->>'uses')::integer=0 and (v->0->>'discount_given_paise')::integer=0 and (v->0->>'any_redemption')::boolean from (select public.offer_usage_stats('10000000-0000-4000-8000-000000000001') v) q),'cancelling gives the dish offer use back');
reset role;

-- 10. Dish offer plus an order-level offer: one order, two redemptions ---------------------------------------------------------------------
select public.td_offer('percent',20,p_name=>'P20');
select public.td_dish_offer('Second dish offer');
select public.td_special((select id from public.offers where name='Second dish offer'),'D250',15000);
set role authenticated; select public.td_login(2);
select set_config('t.bothq',(public.td_quote(public.td_cart('D300:1,D250:1,D150:2'))->'pricing')::text,false);
select set_config('t.both',public.td_place(40,public.td_cart('D300:1,D250:1,D150:2'),null,current_setting('t.bothq')::jsonb)::text,false);
-- Effective: D300 200 + D250 150 + D150 x2 300 = 650; eligible = D150 x2 = 300 -> 20% = 60.
select public.test_assert(current_setting('t.both')::jsonb->>'outcome'='placed' and (current_setting('t.both')::jsonb->>'subtotal_paise')::integer=65000 and (current_setting('t.both')::jsonb->>'discount_paise')::integer=6000
  and (current_setting('t.both')::jsonb->>'dish_discount_paise')::integer=10000+10000 and (current_setting('t.both')::jsonb->>'total_paise')::integer=65000+5000-6000 and current_setting('t.both')::jsonb->'offer'->>'name'='P20','two dish offers and an order-level offer on one order');
reset role;
select public.test_assert((select count(*)=3 and count(*) filter (where scope='order')=1 and count(*) filter (where scope='dish')=2 and sum(discount_paise)=6000+20000 from public.offer_redemptions where order_id=(current_setting('t.both')::jsonb->>'id')::uuid),'one redemption per distinct offer: one order-level and two dish');
select public.test_assert((select count(distinct offer_id)=3 from public.offer_redemptions where order_id=(current_setting('t.both')::jsonb->>'id')::uuid),'three distinct offers');
select public.td_fails(format($q$insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id,scope) select offer_id,order_id,customer_id,business_id,'dish' from public.offer_redemptions where order_id=%L and scope='order'$q$,current_setting('t.both')::jsonb->>'id'),'23505');
select public.td_fails(format($q$insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id,scope) select (select id from public.offers where name='P20' limit 1),order_id,customer_id,business_id,'order' from public.offer_redemptions where order_id=%L and scope='dish' limit 1$q$,current_setting('t.both')::jsonb->>'id'),'23505');
select public.td_fails(format($q$update public.offer_redemptions set scope='nope' where order_id=%L$q$,current_setting('t.both')::jsonb->>'id'),'23514');
-- The replay still returns the order after every offer has since been paused.
update public.offers set paused=true;
set role authenticated; select public.td_login(2);
select public.test_assert(public.td_place(40,public.td_cart('D300:1,D250:1,D150:2'),null,current_setting('t.bothq')::jsonb)=current_setting('t.both')::jsonb,'a replay after the offers were paused returns the stored order, dish discount included');
reset role;
select public.test_assert((select count(*)=1 from public.orders where idempotency_key='18210000-0000-4000-9000-000000000040') and (select count(*)=3 from public.offer_redemptions where order_id=(current_setting('t.both')::jsonb->>'id')::uuid),'the replay created no second order or redemption');

-- 11. Forged order lines and orders are refused by the table checks ----------------------------------------------------------------------------
create temp table td_keep as select id from public.order_items where order_id=(current_setting('t.both')::jsonb->>'id')::uuid;
create function public.td_forge(p_values text) returns void language plpgsql as $$
begin
  -- Columns: order, menu item, name, unit price, quantity, line total, dish discount, offer id, offer name, offer kind, offer price. `offer` is a real dish offer.
  execute format($f$insert into public.order_items(order_id,menu_item_id,name,unit_price_paise,quantity,line_total_paise,dish_discount_paise,dish_offer_id,dish_offer_name,dish_offer_kind,dish_offer_price_paise)
    select %s from (select o.id oid, m.id mid, (select id from public.offers where name='Second dish offer') offer from public.orders o, public.menu_items m
      where o.id=%L and m.name='D300' and m.business_id=o.business_id) b$f$, p_values, current_setting('t.both')::jsonb->>'id');
end $$;
select public.td_forge($f$oid,mid,'D300',30000,1,20000,10000,offer,'Second dish offer','dish_price',20000$f$);
select public.td_forge($f$oid,mid,'D300',30000,2,0,60000,offer,'Second dish offer','dish_price',0$f$);
select public.test_assert((select count(*)=2 from public.order_items where order_id=(current_setting('t.both')::jsonb->>'id')::uuid and id not in (select id from td_keep)),'positive controls: consistent dish lines, including a free one, are accepted');
do $$ declare c text; begin
  foreach c in array array[
    $q$oid,mid,'D300',30000,1,20000,10000,null,null,null,null$q$,
    $q$oid,mid,'D300',30000,1,30000,0,offer,'Second dish offer','dish_price',20000$q$,
    $q$oid,mid,'D300',30000,1,20000,10000,offer,'Second dish offer','dish_price',25000$q$,
    $q$oid,mid,'D300',30000,1,25000,10000,offer,'Second dish offer','dish_price',20000$q$,
    $q$oid,mid,'D300',30000,1,30000,10000,offer,'Second dish offer','dish_price',20000$q$,
    $q$oid,mid,'D300',30000,2,40000,10000,offer,'Second dish offer','dish_price',20000$q$,
    $q$oid,mid,'D300',30000,1,30000,0,offer,'Second dish offer','dish_price',30000$q$,
    $q$oid,mid,'D300',30000,1,35000,-5000,offer,'Second dish offer','dish_price',35000$q$,
    $q$oid,mid,'D300',30000,1,20000,10000,offer,'Second dish offer','bogo',20000$q$,
    $q$oid,mid,'D300',30000,1,20000,10000,offer,null,'dish_price',20000$q$,
    $q$oid,mid,'D300',30000,1,20000,10000,offer,'Second dish offer',null,20000$q$,
    $q$oid,mid,'D300',30000,1,20000,10000,offer,'Second dish offer','dish_price',null$q$,
    $q$oid,mid,'D300',30000,1,31000,-1000,offer,'Second dish offer','dish_price',-1$q$,
    $q$oid,mid,'D300',30000,1,30000,0,null,'Second dish offer',null,null$q$,
    $q$oid,mid,'D300',30000,1,30000,0,null,null,null,20000$q$,
    $q$oid,mid,'D300',30000,1,30000,0,null,null,'dish_price',null$q$,
    $q$oid,mid,'D300',0,1,0,0,null,null,null,null$q$,
    $q$oid,mid,'D300',30000,1,29999,0,null,null,null,null$q$] loop
    perform public.td_fails(format('select public.td_forge(%L)',c),'23514');
  end loop;
end $$;
select public.td_fails($q$select public.td_forge('oid,mid,''D300'',30000,1,20000,10000,gen_random_uuid(),''Ghost'',''dish_price'',20000')$q$,'23503');
select public.td_forge($f$oid,mid,'D300',30000,1,30000,0,null,null,null,null$f$);
select public.test_assert((select count(*)=3 from public.order_items where order_id=(current_setting('t.both')::jsonb->>'id')::uuid and id not in (select id from td_keep)),'a plain line (no dish offer) is still accepted');
select public.td_fails(format($q$update public.orders set dish_discount_paise=-1 where id=%L$q$,current_setting('t.both')::jsonb->>'id'),'23514');
select public.td_fails(format($q$update public.orders set subtotal_paise=subtotal_paise+1 where id=%L$q$,current_setting('t.both')::jsonb->>'id'),'23514');
select public.td_fails(format($q$update public.order_items set dish_discount_paise=dish_discount_paise+1 where order_id=%L and name='D300' and id not in (select id from td_keep) and dish_offer_price_paise=20000$q$,current_setting('t.both')::jsonb->>'id'),'23514');
delete from public.order_items where order_id=(current_setting('t.both')::jsonb->>'id')::uuid and id not in (select id from td_keep);
select public.test_assert((select count(*)=3 from public.order_items where order_id=(current_setting('t.both')::jsonb->>'id')::uuid),'the forged test rows are removed again');
-- Clients cannot write order lines, redemptions or dish rows at all.
set role authenticated; select public.td_login(2);
select public.td_fails($q$update public.order_items set dish_discount_paise=0$q$,'42501');
select public.td_fails($q$insert into public.order_items(order_id,name,unit_price_paise,quantity,line_total_paise) select id,'x',100,1,100 from public.orders limit 1$q$,'42501');
select public.td_fails($q$update public.orders set dish_discount_paise=0$q$,'42501');
select public.td_fails($q$update public.offer_redemptions set discount_paise=0$q$,'42501');
reset role;

-- 12. Dish offers that change between quote and place -------------------------------------------------------------------------------------------
create function public.td_live(p_offer uuid, p_from_hours integer default -1, p_to_hours integer default 1) returns void language sql as $$
  update public.offers set window_from=(now() at time zone 'Asia/Kolkata')::time + make_interval(hours => p_from_hours),
    window_to=(now() at time zone 'Asia/Kolkata')::time + make_interval(hours => p_to_hours), window_days=array[1,2,3,4,5,6,7]::smallint[] where id=p_offer $$;
create function public.td_has_dish(j jsonb) returns boolean language sql immutable as $$ select j ? 'dish_discount_paise' or exists(select 1 from jsonb_array_elements(j->'lines') l where l ? 'dish_offer') $$;
select public.td_clear();
select set_config('t.l',public.td_dish_offer('Live')::text,false);
select public.td_special(current_setting('t.l')::uuid,'D300',20000);
select public.td_live(current_setting('t.l')::uuid);
set role authenticated; select public.td_login(2);
select set_config('t.acc',(public.td_quote(public.td_cart('D300:1,D250:1'))->'pricing')::text,false);
select public.test_assert(public.td_has_dish(current_setting('t.acc')::jsonb),'the live window applies the special price now');
-- The window closes before the order is placed (the issue's 5:59 pm / 6:01 pm example, with the live clock).
reset role; select public.td_live(current_setting('t.l')::uuid,2,3);
set role authenticated; select public.td_login(2);
select set_config('t.chg',public.td_place(50,public.td_cart('D300:1,D250:1'),null,current_setting('t.acc')::jsonb)::text,false);
select public.test_assert(current_setting('t.chg')::jsonb->>'outcome'='offer_changed' and current_setting('t.chg')::jsonb->>'reason'='outside_window'
  and not public.td_has_dish(current_setting('t.chg')::jsonb->'pricing') and current_setting('t.chg')::jsonb->'pricing'=public.test_quote('ammu-sammu',public.td_cart('D300:1,D250:1')),
  'the customer is told the offer is outside its window and sees the regular price');
select public.test_assert(public.td_place(50,public.td_cart('D300:1,D250:1'),null,current_setting('t.acc')::jsonb)=current_setting('t.chg')::jsonb,'the refused key replays as the same outcome');
reset role;
select public.test_assert(not exists(select 1 from public.orders where idempotency_key='18210000-0000-4000-9000-000000000050') and (select offer_reason='outside_window' from public.checkout_pricing_rejections where idempotency_key='18210000-0000-4000-9000-000000000050'),'no order was created and the reason is stored');
set role authenticated; select public.td_login(2);
select public.test_assert(public.place_order('ammu-sammu',public.td_cart('D300:1,D250:1'),public.test_delivery('T'),null,'18210000-0000-4000-9000-000000000051',current_setting('t.chg')::jsonb->'pricing')->>'outcome'='placed','accepting the regular price with a fresh key places the order');
reset role;
-- Each other reason, with an offer that is valid when quoted. td_as runs one statement as a signed-in customer, from the trusted session.
create function public.td_as(u integer, stmt text) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  set local role authenticated; perform public.td_login(u);
  execute stmt into r;
  reset role;
  return r;
end $$;
create function public.td_quote_pricing(u integer, p_spec text, p_code text default null, p_slug text default 'ammu-sammu') returns jsonb language sql as $$
  select public.td_as(u, format('select public.td_quote(public.td_cart(%L,%L),%L,%L)->''pricing''', p_spec, p_slug, p_code, p_slug)) $$;
create function public.td_place_as(u integer, k integer, p_spec text, p_accepted jsonb, p_code text default null, p_slug text default 'ammu-sammu') returns jsonb language sql as $$
  select public.td_as(u, format('select public.td_place(%s,public.td_cart(%L,%L),%L,%L::jsonb,%L)', k, p_spec, p_slug, p_code, p_accepted::text, p_slug)) $$;
-- Reusable fresh offer: special Rs 200 on D300, live window, named for the case.
create function public.td_live_offer(p_name text) returns uuid language plpgsql as $$
declare id uuid := public.td_dish_offer(p_name);
begin perform public.td_special(id,'D300',20000); perform public.td_live(id); return id; end $$;

-- paused
select public.td_clear(); select set_config('t.l',public.td_live_offer('Live paused')::text,false);
select set_config('t.acc',public.td_quote_pricing(2,'D300:1,D250:1')::text,false);
select public.test_assert(public.td_has_dish(current_setting('t.acc')::jsonb),'quoted with the special price');
update public.offers set paused=true where id=current_setting('t.l')::uuid;
select public.test_assert(public.td_place_as(2,52,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'outcome'='offer_changed' and public.td_place_as(2,52,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'reason'='paused','a paused dish offer is refused as paused');
-- ended
select public.td_clear(); select set_config('t.l',public.td_live_offer('Live ended')::text,false);
select set_config('t.acc',public.td_quote_pricing(2,'D300:1,D250:1')::text,false);
update public.offers set ends_at=now()-interval '1 minute' where id=current_setting('t.l')::uuid;
select public.test_assert(public.td_place_as(2,53,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'reason'='ended','an ended dish offer is refused as ended');
-- not started yet (an owner moved the start)
select public.td_clear(); select set_config('t.l',public.td_live_offer('Live later')::text,false);
select set_config('t.acc',public.td_quote_pricing(2,'D300:1,D250:1')::text,false);
update public.offers set starts_at=now()+interval '1 hour' where id=current_setting('t.l')::uuid;
select public.test_assert(public.td_place_as(2,54,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'reason'='not_started','a dish offer moved to the future is refused as not_started');
-- used up between quote and place
select public.td_clear(); select set_config('t.l',public.td_live_offer('Live last use')::text,false);
update public.offers set total_limit=1 where id=current_setting('t.l')::uuid;
select set_config('t.acc',public.td_quote_pricing(2,'D300:1,D250:1')::text,false);
select public.test_assert(public.td_place_as(3,55,'D300:1,D250:1',public.td_quote_pricing(3,'D300:1,D250:1'))->>'outcome'='placed','another customer takes the last use');
select public.test_assert(public.td_place_as(2,56,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'outcome'='offer_changed' and public.td_place_as(2,56,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'reason'='used_up'
  and not public.td_has_dish(public.td_place_as(2,56,'D300:1,D250:1',current_setting('t.acc')::jsonb)->'pricing'),'the slower customer is told it is used up and sees the regular price');
select public.test_assert(not exists(select 1 from public.orders where idempotency_key='18210000-0000-4000-9000-000000000056'),'and no order was created');
-- first order only: the customer orders something else first
select public.td_clear(); select set_config('t.l',public.td_live_offer('Live first order')::text,false);
update public.offers set first_order_only=true where id=current_setting('t.l')::uuid;
select set_config('t.acc',public.td_quote_pricing(4,'D300:1,D250:1')::text,false);
select public.test_assert(public.td_has_dish(current_setting('t.acc')::jsonb),'a first order gets the first-order-only special price');
select public.test_assert(public.td_place_as(4,57,'D250:1',public.td_quote_pricing(4,'D250:1'))->>'outcome'='placed','the customer places another order first');
select public.test_assert(public.td_place_as(4,58,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'reason'='first_order_only','the quoted first-order-only dish offer is refused as first_order_only');
-- per-customer limit
select public.td_clear(); select set_config('t.l',public.td_live_offer('Live per customer')::text,false);
update public.offers set per_customer_limit=1 where id=current_setting('t.l')::uuid;
select set_config('t.acc',public.td_quote_pricing(2,'D300:1,D250:1')::text,false);
select public.test_assert(public.td_place_as(2,59,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'outcome'='placed','the first use is placed');
select public.test_assert(public.td_place_as(2,60,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'reason'='per_customer_limit','the second quoted use is refused as per_customer_limit');
select public.test_assert(not public.td_has_dish(public.td_quote_pricing(2,'D300:1,D250:1')) and public.td_has_dish(public.td_quote_pricing(3,'D300:1,D250:1')),'the limit is per customer');
-- A price-only change stays pricing_changed: the menu price moved, or a better offer arrived.
select public.td_clear(); select set_config('t.l',public.td_live_offer('Live price')::text,false);
select set_config('t.acc',public.td_quote_pricing(2,'D300:1,D250:1')::text,false);
update public.menu_items set price_paise=15000 where name='D300' and business_id='10000000-0000-4000-8000-000000000001';
select public.test_assert(public.td_place_as(2,61,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'outcome'='pricing_changed','the menu price fell below the special price: pricing_changed, not offer_changed');
update public.menu_items set price_paise=30000 where name='D300' and business_id='10000000-0000-4000-8000-000000000001';
select set_config('t.b',public.td_dish_offer('Live better')::text,false);
select public.td_special(current_setting('t.b')::uuid,'D300',10000); select public.td_live(current_setting('t.b')::uuid);
select public.test_assert(public.td_place_as(2,62,'D300:1,D250:1',current_setting('t.acc')::jsonb)->>'outcome'='pricing_changed' and public.td_place_as(2,62,'D300:1,D250:1',current_setting('t.acc')::jsonb)->'pricing'->'lines'->0->'dish_offer'->>'name'='Live better',
  'a better offer took the line: the old one still applies, so it is a price change only');
-- A fabricated or malformed dish_offer in the accepted pricing is client data: refused, never a cast error.
select public.td_clear();
select public.td_offer('percent',10,p_name=>'Order offer only'); select public.td_dish_offer('Kokani one','kokani-dine-inn');
select set_config('t.base',public.td_quote_pricing(2,'D250:1')::text,false);
select set_config('t.pctid',(select id::text from public.offers where name='Order offer only'),false);
select set_config('t.kid',(select id::text from public.offers where name='Kokani one'),false);
create function public.td_fab(p_id jsonb) returns jsonb language sql as $$
  select jsonb_set(current_setting('t.base')::jsonb,'{lines,0,dish_offer}',jsonb_build_object('id',p_id,'name','Fake','kind','dish_price','price_paise',100)) $$;
select public.test_assert(public.td_place_as(2,70,'D250:1',public.td_fab(to_jsonb(gen_random_uuid()::text)))->>'reason'='changed','a made-up dish offer id is refused as changed');
select public.test_assert(public.td_place_as(2,71,'D250:1',public.td_fab('"not-a-uuid"'))->>'reason'='changed','a malformed dish offer id is refused as changed');
select public.test_assert(public.td_place_as(2,72,'D250:1',public.td_fab('12345'))->>'reason'='changed','a numeric dish offer id too');
select public.test_assert(public.td_place_as(2,73,'D250:1',public.td_fab('""'))->>'reason'='changed','an empty dish offer id too');
select public.test_assert(public.td_place_as(2,74,'D250:1',public.td_fab(to_jsonb(current_setting('t.pctid'))))->>'reason'='changed','the id of an order-level offer is not a dish offer');
select public.test_assert(public.td_place_as(2,75,'D250:1',public.td_fab(to_jsonb(current_setting('t.kid'))))->>'reason'='changed','the id of another restaurant''s dish offer is not this restaurant''s');
select public.test_assert(public.td_place_as(2,76,'D250:1',public.td_fab('null'))->>'outcome'='pricing_changed','a null id is just a pricing change');
select public.test_assert(public.td_place_as(2,77,'D250:1',jsonb_set(current_setting('t.base')::jsonb,'{lines}','"x"'))->>'outcome'='pricing_changed'
  and public.td_place_as(2,78,'D250:1',jsonb_set(current_setting('t.base')::jsonb,'{lines}','[1,2]'))->>'outcome'='pricing_changed'
  and public.td_place_as(2,79,'D250:1',jsonb_set(current_setting('t.base')::jsonb,'{lines,0,dish_offer}','"str"'))->>'outcome'='pricing_changed'
  and public.td_place_as(2,80,'D250:1',jsonb_set(current_setting('t.base')::jsonb,'{lines,0,dish_offer}','[]'))->>'outcome'='pricing_changed','malformed lines or dish_offer values never raise');
select public.test_assert(public.td_place_as(2,81,'D250:1',jsonb_set(current_setting('t.base')::jsonb,'{lines}',(select jsonb_agg('{"menu_item_id":"x"}'::jsonb) || jsonb_build_array(public.td_fab('"zzz"')->'lines'->0) from generate_series(1,25))))->>'outcome'='pricing_changed','only the first 20 accepted lines are inspected');
select public.test_assert(public.td_place_as(2,82,'D250:1','{"lines":[],"x":1}'::jsonb)->>'outcome'='pricing_changed' and public.td_place_as(2,83,'D250:1','null'::jsonb)->>'outcome'='pricing_changed','a pricing that is not a quote is a pricing change');
select public.test_assert(not exists(select 1 from public.orders where idempotency_key::text like '18210000-0000-4000-9000-0000000000%' and idempotency_key::text >= '18210000-0000-4000-9000-000000000070'),'none of the fabricated attempts created an order');

-- 13. Tenant isolation, RLS and the owner's save_offer_dishes ---------------------------------------------------------------------------------------
select public.td_clear();
select set_config('t.a',public.td_dish_offer('Ammu dish offer')::text,false);
select set_config('t.k',public.td_dish_offer('Kokani dish offer','kokani-dine-inn')::text,false);
select public.td_special(current_setting('t.a')::uuid,'D300',20000);
select public.td_special(current_setting('t.k')::uuid,'K200',15000);
-- A dish offer can only name its own restaurant's dishes, whatever business_id is claimed.
select public.td_fails(format($q$insert into public.offer_dishes(offer_id,business_id,menu_item_id,special_price_paise) values (%L,'10000000-0000-4000-8000-000000000001','18210000-0000-4000-a000-000000000011',100)$q$,current_setting('t.a')),'23503');
select public.td_fails(format($q$insert into public.offer_dishes(offer_id,business_id,menu_item_id,special_price_paise) values (%L,'10000000-0000-4000-8000-000000000002','18210000-0000-4000-a000-000000000011',100)$q$,current_setting('t.a')),'23503');
select public.td_fails(format($q$insert into public.offer_dishes(offer_id,business_id,menu_item_id,special_price_paise) values (%L,'10000000-0000-4000-8000-000000000001','18210000-0000-4000-a000-000000000002',100)$q$,current_setting('t.k')),'23503');
select public.td_fails(format($q$insert into public.offer_dishes(offer_id,business_id,menu_item_id,special_price_paise) values (%L,'10000000-0000-4000-8000-000000000001','18210000-0000-4000-a000-000000000002',-1)$q$,current_setting('t.a')),'23514');
select public.td_fails(format($q$insert into public.offer_dishes(offer_id,business_id,menu_item_id,special_price_paise) values (%L,'10000000-0000-4000-8000-000000000001','18210000-0000-4000-a000-000000000001',100)$q$,current_setting('t.a')),'23505');
-- The menu foreign key is RESTRICT: a dish in an offer cannot be deleted, by anyone.
select public.td_fails($q$delete from public.menu_items where name='D300' and business_id='10000000-0000-4000-8000-000000000001'$q$,'23503');
set role authenticated; select public.td_login(5);
select public.td_fails($q$delete from public.menu_items where name='D300' and business_id='10000000-0000-4000-8000-000000000001'$q$,'23503');
reset role;
insert into public.menu_items(id,business_id,name,category_id,price_paise,diet) values ('18210000-0000-4000-a000-0000000000f1','10000000-0000-4000-8000-000000000001','D999',public.test_category('10000000-0000-4000-8000-000000000001','Dish offers'),9900,'veg');
set role authenticated; select public.td_login(5);
select public.test_assert(public.td_rows($q$delete from public.menu_items where name='D999'$q$)=1,'a dish in no offer can still be deleted');
-- Reads: the owner sees their own rows only.
select public.test_assert((select count(*)=1 and bool_and(offer_id=current_setting('t.a')::uuid) from public.offer_dishes),'the owner reads their restaurant''s dish rows');
select public.td_fails($q$insert into public.offer_dishes(offer_id,business_id,menu_item_id,special_price_paise) values (gen_random_uuid(),'10000000-0000-4000-8000-000000000001','18210000-0000-4000-a000-000000000002',100)$q$,'42501');
select public.td_fails($q$update public.offer_dishes set special_price_paise=1$q$,'42501');
select public.td_fails($q$delete from public.offer_dishes$q$,'42501');
select public.td_login(6);
select public.test_assert((select count(*)=1 and bool_and(offer_id=current_setting('t.k')::uuid) from public.offer_dishes),'the other restaurant''s owner sees only their own dish rows');
select public.td_login(1);
select public.test_assert((select count(*)=0 from public.offer_dishes),'a customer sees no dish rows');
select public.td_fails($q$update public.offer_dishes set special_price_paise=1$q$,'42501');
set role anon;
select public.td_fails($q$select * from public.offer_dishes$q$,'42501');
select public.td_fails($q$select public.save_offer_dishes(gen_random_uuid(),1,'[]')$q$,'42501');
reset role;
-- save_offer_dishes.
select public.td_clear();
select set_config('t.s',public.td_dish_offer('Save me')::text,false);
insert into public.menu_items(business_id,name,category_id,price_paise,diet)
  select '10000000-0000-4000-8000-000000000001','BULK'||lpad(n::text,2,'0'),public.test_category('10000000-0000-4000-8000-000000000001','Dish offers'),10000,'veg' from generate_series(1,51) n;
create function public.td_dishes(p_spec text) returns jsonb language sql stable as $$ -- "NAME=price,NAME=price"
  select jsonb_agg(jsonb_build_object('menu_item_id',m.id,'special_price_paise',split_part(t.p,'=',2)::integer) order by t.ord)
  from unnest(string_to_array(p_spec,',')) with ordinality t(p,ord) join public.menu_items m on m.name=split_part(t.p,'=',1) and m.business_id='10000000-0000-4000-8000-000000000001' $$;
create function public.td_save(p_version integer, p_dishes jsonb) returns jsonb language sql as $$ select public.save_offer_dishes(current_setting('t.s')::uuid,p_version,p_dishes) $$;
set role authenticated; select public.td_login(5);
select set_config('t.r1',public.td_save(1,public.td_dishes('D300=20000,D250=10000'))::text,false);
select public.test_assert((current_setting('t.r1')::jsonb->>'version')::integer=2 and jsonb_array_length(current_setting('t.r1')::jsonb->'dishes')=2 and current_setting('t.r1')::jsonb->>'offer_id'=current_setting('t.s'),'the owner saves two dishes and the version moves to 2');
select public.test_assert((select count(*)=2 and bool_and(business_id='10000000-0000-4000-8000-000000000001') from public.offer_dishes where offer_id=current_setting('t.s')::uuid) and (select version=2 from public.offers where id=current_setting('t.s')::uuid),'the rows are stored for the right restaurant');
select set_config('t.r2',public.td_save(2,public.td_dishes('D150=0'))::text,false);
select public.test_assert((current_setting('t.r2')::jsonb->>'version')::integer=3 and (select count(*)=1 and min(special_price_paise)=0 from public.offer_dishes where offer_id=current_setting('t.s')::uuid),'saving replaces the whole set; a Rs 0 price is allowed');
select public.td_fails($q$select public.td_save(2,public.td_dishes('D300=20000'))$q$,'40001');
select public.td_fails($q$select public.td_save(null,public.td_dishes('D300=20000'))$q$,'40001');
select public.td_fails($q$select public.td_save(4,public.td_dishes('D300=20000'))$q$,'40001');
-- Refusals keep the saved set and the version.
select public.td_fails($q$select public.td_save(3,public.td_dishes('D300=30000'))$q$,'22023','PRICE_NOT_BELOW_MENU');
select public.td_fails($q$select public.td_save(3,public.td_dishes('D300=30001'))$q$,'22023','PRICE_NOT_BELOW_MENU');
select public.td_fails($q$select public.td_save(3,public.td_dishes('D300=20000,D250=25000'))$q$,'22023','PRICE_NOT_BELOW_MENU');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('menu_item_id','18210000-0000-4000-a000-000000000011','special_price_paise',100)))$q$,'22023','DISH_NOT_FOUND');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('menu_item_id',gen_random_uuid(),'special_price_paise',100)))$q$,'22023','DISH_NOT_FOUND');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('menu_item_id','nope','special_price_paise',100)))$q$,'22023','DISH_INVALID');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('special_price_paise',100)))$q$,'22023','DISH_INVALID');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('menu_item_id','18210000-0000-4000-a000-000000000002','special_price_paise',-1)))$q$,'22023','DISH_INVALID');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('menu_item_id','18210000-0000-4000-a000-000000000002','special_price_paise',12.5)))$q$,'22023','DISH_INVALID');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('menu_item_id','18210000-0000-4000-a000-000000000002','special_price_paise','100')))$q$,'22023','DISH_INVALID');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('menu_item_id','18210000-0000-4000-a000-000000000002','special_price_paise',null)))$q$,'22023','DISH_INVALID');
select public.td_fails($q$select public.td_save(3,jsonb_build_array(jsonb_build_object('menu_item_id','18210000-0000-4000-a000-000000000002','special_price_paise',9999999999)))$q$,'22023','DISH_INVALID');
select public.td_fails($q$select public.td_save(3,'[1]')$q$,'22023','DISH_INVALID');
select public.td_fails($q$select public.td_save(3,public.td_dishes('D300=100,D300=200'))$q$,'22023','DISH_DUPLICATE');
select public.td_fails($q$select public.td_save(3,'[]')$q$,'22023','DISH_COUNT');
select public.td_fails($q$select public.td_save(3,'{}')$q$,'22023','DISH_COUNT');
select public.td_fails($q$select public.td_save(3,'null')$q$,'22023','DISH_COUNT');
select public.td_fails($q$select public.td_save(3,null)$q$,'22023','DISH_COUNT');
select public.td_fails($q$select public.td_save(3,(select jsonb_agg(jsonb_build_object('menu_item_id',id,'special_price_paise',100)) from public.menu_items where name like 'BULK%'))$q$,'22023','DISH_COUNT');
select public.test_assert((select count(*)=1 and min(special_price_paise)=0 from public.offer_dishes where offer_id=current_setting('t.s')::uuid) and (select version=3 from public.offers where id=current_setting('t.s')::uuid),'every refusal left the saved set and the version alone');
select set_config('t.r3',public.td_save(3,(select jsonb_agg(jsonb_build_object('menu_item_id',id,'special_price_paise',9999)) from (select id from public.menu_items where name like 'BULK%' order by name limit 50) b))::text,false);
select public.test_assert(jsonb_array_length(current_setting('t.r3')::jsonb->'dishes')=50 and (select count(*)=50 from public.offer_dishes where offer_id=current_setting('t.s')::uuid),'50 dishes is the cap and is accepted');
select public.test_assert((select count(*)=1 from public.offer_dishes where offer_id=current_setting('t.s')::uuid and special_price_paise=9999 and menu_item_id=(select id from public.menu_items where name='BULK01')),'prices stored per dish');
select set_config('t.r4',public.td_save(4,public.td_dishes('D300=29999'))::text,false);
select public.test_assert((current_setting('t.r4')::jsonb->>'version')::integer=5 and (select count(*)=1 and min(special_price_paise)=29999 from public.offer_dishes where offer_id=current_setting('t.s')::uuid),'one paisa below the menu price is the highest allowed special price');
-- An edit made to the offer through the table moves the version, so a stale form cannot overwrite.
select public.test_assert(public.td_rows($q$update public.offers set name='Save me too' where name='Save me'$q$)=1,'the owner renames the offer');
select public.td_fails($q$select public.td_save(5,public.td_dishes('D300=20000'))$q$,'40001');
-- Only an owner of that restaurant; an offer that is not theirs looks the same as one that does not exist.
select public.td_login(6);
select public.td_fails($q$select public.td_save(6,public.td_dishes('D300=20000'))$q$,'42501');
select public.td_login(1);
select public.td_fails($q$select public.td_save(6,public.td_dishes('D300=20000'))$q$,'42501');
select public.td_fails($q$select public.save_offer_dishes(gen_random_uuid(),1,public.td_dishes('D300=20000'))$q$,'42501');
select public.td_login(5);
-- Another restaurant's dish cannot be added by this restaurant's owner, and a non-dish offer takes no dishes.
select public.td_fails($q$select public.save_offer_dishes((select id from public.offers where name='Save me too'),6,jsonb_build_array(jsonb_build_object('menu_item_id','18210000-0000-4000-a000-000000000011','special_price_paise',100)))$q$,'22023','DISH_NOT_FOUND');
reset role;
select public.td_offer('percent',10,p_name=>'Percent no dishes');
set role authenticated; select public.td_login(5);
select public.td_fails($q$select public.save_offer_dishes((select id from public.offers where name='Percent no dishes'),1,public.td_dishes('D300=20000'))$q$,'22023','NOT_DISH_OFFER');
reset role;
-- A signed-in session is required, like every other owner write.
set role authenticated; select set_config('request.jwt.claim.sub','',false);
select public.td_fails($q$select public.td_save(6,public.td_dishes('D300=20000'))$q$,'42501');
reset role;
-- Locked once the offer has been used: dishes, prices and terms.
select public.td_clear();
select set_config('t.s',public.td_live_offer('Used soon')::text,false);
select set_config('t.v',(select version::text from public.offers where id=current_setting('t.s')::uuid),false);
select public.test_assert(public.td_place_as(1,90,'D300:1',public.td_quote_pricing(1,'D300:1'))->>'outcome'='placed','a customer uses the offer');
set role authenticated; select public.td_login(5);
select public.td_fails($q$select public.td_save(current_setting('t.v')::integer,public.td_dishes('D300=10000'))$q$,'PT409','OFFER_LOCKED');
select public.td_fails($q$update public.offers set first_order_only=true where name='Used soon'$q$,'PT409');
select public.test_assert(public.td_rows($q$update public.offers set name='Used soon, renamed' where name='Used soon'$q$)=1,'name stays editable after use');
reset role;
select public.test_assert((select count(*)=1 and min(special_price_paise)=20000 from public.offer_dishes where offer_id=current_setting('t.s')::uuid),'the saved prices are still the ones the customer was quoted');

-- 14. Both restaurants ----------------------------------------------------------------------------------------------------------------------------------
select public.td_clear();
select set_config('t.k',public.td_dish_offer('Kokani special','kokani-dine-inn')::text,false);
select public.td_special(current_setting('t.k')::uuid,'K200',15000);
insert into public.offers(business_id,name,kind,value,apply_mode) values ('10000000-0000-4000-8000-000000000002','Kokani 20','percent',20,'automatic');
select public.td_special(public.td_dish_offer('Ammu special'),'D300',20000);
set role authenticated; select public.td_login(1);
select set_config('t.kq',public.td_quote(public.td_cart('K200:1,K100:1','kokani-dine-inn'),null,'kokani-dine-inn')::text,false);
-- Effective 150 + 100 = 250; eligible 100 -> 20% = 20; fee 30.
select public.test_assert((current_setting('t.kq')::jsonb->'pricing'->>'subtotal_paise')::integer=25000 and (current_setting('t.kq')::jsonb->'pricing'->>'discount_paise')::integer=2000
  and (current_setting('t.kq')::jsonb->'pricing'->>'dish_discount_paise')::integer=5000 and (current_setting('t.kq')::jsonb->'pricing'->>'total_paise')::integer=25000+3000-2000,'Kokani Dine Inn: dish price plus an order offer on the eligible dishes');
select set_config('t.ko',public.td_place(100,public.td_cart('K200:1,K100:1','kokani-dine-inn'),null,null,'kokani-dine-inn')::text,false);
select public.test_assert(current_setting('t.ko')::jsonb->>'outcome'='placed' and (current_setting('t.ko')::jsonb->>'dish_discount_paise')::integer=5000 and (current_setting('t.ko')::jsonb->>'total_paise')::integer=26000,'a Kokani Dine Inn order is placed with the dish discount');
-- Ammu Sammu is unaffected by the Kokani offers and vice versa.
select public.test_assert(public.td_quote(public.td_cart('D250:1'))->'pricing'=public.test_quote('ammu-sammu',public.td_cart('D250:1')),'an Ammu Sammu cart without a dish offer is not affected by Kokani offers');
select public.test_assert((public.td_p(public.td_cart('D300:1'))->>'dish_discount_paise')::integer=10000,'Ammu Sammu has its own dish offer');
reset role;
select public.test_assert((select count(*)=2 and bool_and(r.business_id='10000000-0000-4000-8000-000000000002') from public.offer_redemptions r where r.order_id=(current_setting('t.ko')::jsonb->>'id')::uuid),'the redemptions belong to Kokani Dine Inn');
select public.test_assert((select o.business_id='10000000-0000-4000-8000-000000000002' and bool_and(i.dish_offer_id is null or i.dish_offer_id=current_setting('t.k')::uuid) from public.orders o join public.order_items i on i.order_id=o.id where o.id=(current_setting('t.ko')::jsonb->>'id')::uuid group by o.business_id),'its lines name only the Kokani dish offer');
set role authenticated; select public.td_login(6);
select public.test_assert((select count(*)=2 from public.offer_redemptions) and (select v->0->>'uses'='1' from (select public.offer_usage_stats('10000000-0000-4000-8000-000000000002') v) q),'the Kokani owner sees only Kokani redemptions and usage');
select public.test_assert(public.offer_usage_stats('10000000-0000-4000-8000-000000000001')='[]'::jsonb,'and none of Ammu Sammu''s');
reset role;

-- 15. Limits: a total-limited dish offer, cancellation and the public listing --------------------------------------------------------------------------------
select public.td_clear();
select set_config('t.t',public.td_live_offer('Last one')::text,false);
update public.offers set total_limit=1 where id=current_setting('t.t')::uuid;
set role anon;
select public.test_assert(jsonb_array_length(public.list_active_dish_offers('ammu-sammu'))=1,'the offer is listed while a use is left');
reset role;
select set_config('t.lo',public.td_place_as(1,110,'D300:1,D250:1',public.td_quote_pricing(1,'D300:1,D250:1'))::text,false);
select public.test_assert(current_setting('t.lo')::jsonb->>'outcome'='placed' and (current_setting('t.lo')::jsonb->>'dish_discount_paise')::integer=10000,'the last use is taken');
select public.test_assert(not public.td_has_dish(public.td_quote_pricing(2,'D300:1,D250:1')),'the next customer is quoted the regular price');
set role anon;
select public.test_assert(public.list_active_dish_offers('ammu-sammu')='[]'::jsonb,'a used-up offer is no longer listed');
reset role;
select public.test_assert(public.td_as(5,format('select public.transition_order(%L,''cancelled'',1)',current_setting('t.lo')::jsonb->>'id'))->>'status'='cancelled','the owner cancels the order');
select public.test_assert(public.td_has_dish(public.td_quote_pricing(2,'D300:1,D250:1')),'the cancelled order gives the use back');
set role anon;
select public.test_assert(jsonb_array_length(public.list_active_dish_offers('ammu-sammu'))=1,'and the offer is listed again');
reset role;
select public.test_assert(public.td_place_as(2,111,'D300:1,D250:1',public.td_quote_pricing(2,'D300:1,D250:1'))->>'outcome'='placed','the freed use can be taken again');
select public.test_assert((select count(*)=2 from public.offer_redemptions where offer_id=current_setting('t.t')::uuid) and (select count(*)=1 from public.offer_redemptions r join public.orders o on o.id=r.order_id where r.offer_id=current_setting('t.t')::uuid and o.status<>'cancelled'),'the cancelled order keeps its redemption row for history but no longer counts');

-- 16. The public listing ------------------------------------------------------------------------------------------------------------------------------------------
select public.td_clear();
update public.menu_items set available=false where name='D150' and business_id='10000000-0000-4000-8000-000000000001';
select set_config('t.act',public.td_live_offer('Listed')::text,false);
update public.offers set first_order_only=true, per_customer_limit=2, total_limit=50, ends_at=now()+interval '30 days' where id=current_setting('t.act')::uuid;
select public.td_special(current_setting('t.act')::uuid,'D250',25000);   -- not below the menu price: left out of the listing
select public.td_special(current_setting('t.act')::uuid,'D150',5000);    -- unavailable: left out
select public.td_special(public.td_dish_offer('Paused listed'),'D300',20000);        update public.offers set paused=true where name='Paused listed';
select public.td_special(public.td_dish_offer('Future listed'),'D300',20000);        update public.offers set starts_at=now()+interval '1 day' where name='Future listed';
select public.td_special(public.td_dish_offer('Ended listed'),'D300',20000);         update public.offers set starts_at=now()-interval '2 days', ends_at=now()-interval '1 day' where name='Ended listed';
select public.td_special(public.td_dish_offer('Window shut listed'),'D300',20000);   select public.td_live((select id from public.offers where name='Window shut listed'),2,3);
select public.td_special(public.td_dish_offer('No dishes listed'),'D150',5000);
select public.td_special(public.td_dish_offer('Not cheaper listed'),'D250',25000);
select public.td_special(public.td_dish_offer('Kokani listed','kokani-dine-inn'),'K200',15000);
select public.td_offer('percent',10,p_name=>'Order level listed');
select public.td_offer('flat',1000,'code','HIDDEN11',p_name=>'Code listed');
set role anon;
select set_config('t.list',public.list_active_dish_offers('ammu-sammu')::text,false);
select public.test_assert((select jsonb_agg(e->>'name') from jsonb_array_elements(current_setting('t.list')::jsonb) e)='["Listed"]'::jsonb,'signed-out visitors see exactly the active dish offers that still have a cheaper, available dish');
select public.test_assert(public.td_keys(current_setting('t.list')::jsonb->0)='dishes,ends_at,first_order_only,id,kind,name,window'
  and (select count(*)=1 and bool_and(public.td_keys(d)='menu_item_id,special_price_paise') from jsonb_array_elements(current_setting('t.list')::jsonb->0->'dishes') d)
  and current_setting('t.list')::jsonb->0->'dishes'->0->>'special_price_paise'='20000' and current_setting('t.list')::jsonb->0->>'kind'='dish_price'
  and public.td_keys(current_setting('t.list')::jsonb->0->'window')='days,from,to','the listing names the dish and its special price, the window, and no limit or code');
select public.test_assert(current_setting('t.list') !~* 'HIDDEN11|code|limit|paused|per_customer|total','the listing exposes no code, limit or status');
select public.test_assert(jsonb_array_length(public.list_active_dish_offers('kokani-dine-inn'))=1 and public.list_active_dish_offers('kokani-dine-inn')->0->>'name'='Kokani listed','each restaurant lists its own');
select public.td_fails($q$select public.list_active_dish_offers('nosuch')$q$,'22023');
-- The old listing never shows dish offers (clients built before dish offers reject kinds they do not know).
select public.test_assert((select jsonb_agg(e->>'name' order by e->>'name') from jsonb_array_elements(public.list_active_offers('ammu-sammu')) e)='["Order level listed"]'::jsonb
  and not (public.list_active_offers('ammu-sammu')::text like '%dish_price%'),'list_active_offers lists order-level offers only');
select public.td_fails($q$select * from public.offer_dishes$q$,'42501');
reset role;
update public.menu_items set available=true where name='D150' and business_id='10000000-0000-4000-8000-000000000001';
-- An unavailable dish cannot be ordered, whatever its special price.
select public.td_clear();
select public.td_special(public.td_live_offer('Unavailable dish'),'D150',5000);
update public.menu_items set available=false where name='D150' and business_id='10000000-0000-4000-8000-000000000001';
set role authenticated; select public.td_login(1);
select public.td_fails($q$select public.td_quote(public.td_cart('D150:1'))$q$,'22023');
reset role;

-- 17. Review gaps: a code plus a dish offer, the rejected-code fallback, one offer on two lines ------------------------------------------------------
update public.menu_items set available=true where name='D150' and business_id='10000000-0000-4000-8000-000000000001';
-- A valid code does not cost the customer the automatic dish offer: cart D300 (special 200) + D250 = effective 45000, eligible 25000,
-- the code is Rs 10 flat off the eligible dishes, delivery 5000 -> total 45000 + 5000 - 1000 = 49000.
select public.td_clear();
select public.td_live_offer('Code plus dish');
select public.td_offer('flat',1000,'code','CODE17',p_name=>'Code flat 17');
select set_config('t.cq',public.td_quote_pricing(1,'D300:1,D250:1','CODE17')::text,false);
select public.test_assert((current_setting('t.cq')::jsonb->>'subtotal_paise')::integer=45000 and (current_setting('t.cq')::jsonb->>'discount_paise')::integer=1000
  and (current_setting('t.cq')::jsonb->>'dish_discount_paise')::integer=10000 and (current_setting('t.cq')::jsonb->>'total_paise')::integer=49000 and current_setting('t.cq')::jsonb->'offer'->>'name'='Code flat 17'
  and public.td_has_dish(current_setting('t.cq')::jsonb),'the quote with a valid code still carries the dish offer');
select set_config('t.cp',public.td_place_as(1,1701,'D300:1,D250:1',current_setting('t.cq')::jsonb,'CODE17')::text,false);
select public.test_assert(current_setting('t.cp')::jsonb->>'outcome'='placed' and (current_setting('t.cp')::jsonb->>'subtotal_paise')::integer=45000 and (current_setting('t.cp')::jsonb->>'discount_paise')::integer=1000
  and (current_setting('t.cp')::jsonb->>'dish_discount_paise')::integer=10000 and (current_setting('t.cp')::jsonb->>'total_paise')::integer=49000 and current_setting('t.cp')::jsonb->'offer'->>'name'='Code flat 17',
  'place_order with a valid code and a dish line is placed with the dish discount, the code discount and the right total (not pricing_changed)');
select public.test_assert((select o.discount_paise=1000 and o.dish_discount_paise=10000 and o.total_paise=49000 and o.subtotal_paise=45000 and o.offer_code='CODE17' and o.offer_name='Code flat 17'
  from public.orders o where o.id=(current_setting('t.cp')::jsonb->>'id')::uuid),'the stored order has the code snapshot and both discounts');
select public.test_assert((select count(*)=2 and count(*) filter (where scope='order' and discount_paise=1000 and offer_id=(select id from public.offers where name='Code flat 17'))=1
  and count(*) filter (where scope='dish' and discount_paise=10000 and offer_id=(select id from public.offers where name='Code plus dish'))=1
  from public.offer_redemptions where order_id=(current_setting('t.cp')::jsonb->>'id')::uuid),'one order-level redemption for the code and one dish redemption');

-- A rejected code falls back to the automatic offer, which must still see the ELIGIBLE subtotal only: 20% of 25000 = 5000 (not 20% of 45000).
select public.td_clear();
select public.td_live_offer('Fallback dish');
select public.td_offer('percent',20,p_name=>'Fallback P20');
select set_config('t.fq',public.td_quote_pricing(2,'D300:1,D250:1','BADCODE17')::text,false);
select public.test_assert((current_setting('t.fq')::jsonb->>'subtotal_paise')::integer=45000 and (current_setting('t.fq')::jsonb->>'discount_paise')::integer=5000
  and (current_setting('t.fq')::jsonb->>'dish_discount_paise')::integer=10000 and (current_setting('t.fq')::jsonb->>'total_paise')::integer=45000+5000-5000 and current_setting('t.fq')::jsonb->'offer'->>'name'='Fallback P20',
  'quote with a bad code: the automatic fallback is 20% of the ELIGIBLE Rs 250');
select public.test_assert((public.td_as(2,$q$select public.td_quote(public.td_cart('D300:1,D250:1'),'BADCODE17')$q$)->'offer_error'->>'reason')='not_found','the quote reports the rejected code');
select set_config('t.fp',public.td_place_as(2,1702,'D300:1,D250:1',current_setting('t.fq')::jsonb,'BADCODE17')::text,false);
select public.test_assert(current_setting('t.fp')::jsonb->>'outcome'='offer_changed' and current_setting('t.fp')::jsonb->>'reason'='not_found'
  and (current_setting('t.fp')::jsonb->'pricing'->>'discount_paise')::integer=5000 and (current_setting('t.fp')::jsonb->'pricing'->>'subtotal_paise')::integer=45000
  and (current_setting('t.fp')::jsonb->'pricing'->>'total_paise')::integer=45000 and (current_setting('t.fp')::jsonb->'pricing'->>'dish_discount_paise')::integer=10000,
  'place_order with a bad code: offer_changed, and the fallback pricing it shows uses the ELIGIBLE subtotal');
select public.test_assert(not exists(select 1 from public.orders where idempotency_key='18210000-0000-4000-9000-000000001702'),'the rejected-code place created no order');

-- One dish offer on two cart lines: ONE redemption row carrying the summed discount.
select public.td_clear();
select set_config('t.two',public.td_live_offer('Two lines')::text,false);
select public.td_special(current_setting('t.two')::uuid,'D250',15000);
select set_config('t.tq',public.td_quote_pricing(3,'D300:1,D250:2')::text,false);
-- 100 off D300 once and 100 off D250 twice: 10000 + 2 x 10000 = 30000; effective 20000 + 30000 = 50000.
select public.test_assert((current_setting('t.tq')::jsonb->>'dish_discount_paise')::integer=30000 and (current_setting('t.tq')::jsonb->>'subtotal_paise')::integer=50000,'the quote adds the discount over both lines');
select set_config('t.tp',public.td_place_as(3,1703,'D300:1,D250:2',current_setting('t.tq')::jsonb)::text,false);
select public.test_assert(current_setting('t.tp')::jsonb->>'outcome'='placed' and (current_setting('t.tp')::jsonb->>'dish_discount_paise')::integer=30000,'both lines are placed with their discount');
select public.test_assert((select count(*) filter (where dish_offer_id is not null)=2 from public.order_items where order_id=(current_setting('t.tp')::jsonb->>'id')::uuid),'both order lines carry the dish offer snapshot');
select public.test_assert((select count(*)=1 and count(*) filter (where scope='dish' and offer_id=current_setting('t.two')::uuid and discount_paise=30000)=1
  from public.offer_redemptions where order_id=(current_setting('t.tp')::jsonb->>'id')::uuid),'exactly one redemption for an offer used on two lines, with the summed discount');
select public.test_assert((select count(*)=1 from public.offer_redemptions where offer_id=current_setting('t.two')::uuid) and (select (v->0->>'uses')::integer=1 and (v->0->>'discount_given_paise')::integer=30000
    from (select public.td_as(5,format($q$select public.offer_usage_stats('10000000-0000-4000-8000-000000000001',%L)$q$,current_setting('t.two'))) v) q),
  'the usage stats count that offer once');
rollback;
