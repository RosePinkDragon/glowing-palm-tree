-- Dish offers upgrade check, part 1 (#182 slice D1). run.sh applies this just before 20261215120000_dish_offers.sql, so these rows are
-- legacy data written under the old schema: one redemption per order, no discount of its own. offers-dish-upgrade.sql checks them after the
-- migration and removes them again. Synthetic data only.
insert into auth.users(id) values ('18220000-0000-4000-8000-000000000001'), ('18220000-0000-4000-8000-000000000002');
insert into public.businesses(id,slug,name,order_prefix) values ('18221000-0000-4000-8000-000000000001','dish-upgrade','Dish upgrade','DUP');
insert into public.offers(id,business_id,name,kind,value,apply_mode,code) values
  ('18222000-0000-4000-8000-000000000001','18221000-0000-4000-8000-000000000001','Upgrade percent','percent',10,'automatic',null),
  ('18222000-0000-4000-8000-000000000002','18221000-0000-4000-8000-000000000001','Upgrade flat','flat',1000,'code','UPGRADE1'),
  ('18222000-0000-4000-8000-000000000003','18221000-0000-4000-8000-000000000001','Upgrade unused','free_delivery',null,'automatic',null);
-- Four orders: placed with the percent offer (4000 off), delivered with the code (1000 off), cancelled with the percent offer (2000 off), and one with no offer.
insert into public.orders(id,business_id,customer_id,status,customer_name,customer_phone,delivery_address_line,latitude,longitude,
    subtotal_paise,delivery_fee_paise,discount_paise,total_paise,idempotency_key,request_hash,
    address_label,address_house,address_street_area,address_location_source,saved_address_id,saved_address_version,
    offer_id,offer_name,offer_code,offer_kind)
select ('18223000-0000-4000-8000-00000000000'||n)::uuid,'18221000-0000-4000-8000-000000000001',
    ('18220000-0000-4000-8000-00000000000'||case when n < 3 then 1 else 2 end)::uuid,s,'Legacy customer','+910000000000','Legacy house, Legacy road',0.5,0.5,
    sub,3000,disc,sub+3000-disc,('18224000-0000-4000-8000-00000000000'||n)::uuid,'legacy-hash-'||n,
    'home','Legacy house','Legacy road','pin',('18225000-0000-4000-8000-00000000000'||n)::uuid,1,
    case when disc > 0 then ('18222000-0000-4000-8000-00000000000'||o)::uuid end,
    case o when 1 then 'Upgrade percent' when 2 then 'Upgrade flat' end,
    case o when 2 then 'UPGRADE1' end,
    case o when 1 then 'percent' when 2 then 'flat' end
from (values (1,'placed',40000,4000,1),(2,'delivered',30000,1000,2),(3,'cancelled',20000,2000,1),(4,'placed',10000,0,0)) v(n,s,sub,disc,o);
insert into public.order_items(order_id,name,unit_price_paise,quantity,line_total_paise)
select id,'Legacy dish',subtotal_paise/2,2,subtotal_paise from public.orders where business_id='18221000-0000-4000-8000-000000000001';
insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id)
select offer_id,id,customer_id,business_id from public.orders where business_id='18221000-0000-4000-8000-000000000001' and offer_id is not null;
-- The old usage figures that the hardcoded expectations in offers-dish-upgrade.sql must equal: cancelled orders give their use back.
do $$ declare s jsonb := public.offer_usage_stats('18221000-0000-4000-8000-000000000001');
begin
  if jsonb_array_length(s) <> 2
    or (select (e->>'uses')::integer <> 1 or (e->>'discount_given_paise')::integer <> 4000 from jsonb_array_elements(s) e where e->>'offer_id' = '18222000-0000-4000-8000-000000000001')
    or (select (e->>'uses')::integer <> 1 or (e->>'discount_given_paise')::integer <> 1000 from jsonb_array_elements(s) e where e->>'offer_id' = '18222000-0000-4000-8000-000000000002')
  then raise exception 'unexpected legacy usage stats: %', s; end if;
end $$;
