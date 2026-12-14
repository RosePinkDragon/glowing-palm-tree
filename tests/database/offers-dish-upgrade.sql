-- Dish offers upgrade check, part 2 (#182 slice D1): the rows written by offers-dish-before-migration.sql before the dish-offers migration.
-- The migration must give each existing redemption the discount of its order (a cancelled order's row keeps its value, it is simply not
-- counted as a use) and leave the owner usage figures exactly as they were. Removes the legacy data again at the end.
begin;
select public.test_assert((select count(*)=3 and bool_and(scope='order') from public.offer_redemptions where business_id='18221000-0000-4000-8000-000000000001'),'the legacy redemptions all became order-level');
select public.test_assert((select count(*)=3 and bool_and(r.discount_paise = o.discount_paise and r.discount_paise > 0)
  from public.offer_redemptions r join public.orders o on o.id=r.order_id where r.business_id='18221000-0000-4000-8000-000000000001'),'every legacy redemption was backfilled with its order discount');
select public.test_assert((select r.discount_paise=2000 from public.offer_redemptions r join public.orders o on o.id=r.order_id where o.id='18223000-0000-4000-8000-000000000003' and o.status='cancelled'),'a cancelled order keeps the discount on its redemption');
select public.test_assert((select count(*)=4 and bool_and(dish_discount_paise=0) from public.orders where business_id='18221000-0000-4000-8000-000000000001')
  and (select count(*)=4 and bool_and(i.dish_discount_paise=0 and i.dish_offer_id is null and i.dish_offer_name is null and i.dish_offer_kind is null and i.dish_offer_price_paise is null)
       from public.order_items i join public.orders o on o.id=i.order_id where o.business_id='18221000-0000-4000-8000-000000000001'),'legacy orders and lines have no dish discount');
select public.test_assert((select count(*)=0 from public.offer_redemptions where business_id='18221000-0000-4000-8000-000000000001' and scope='dish'),'no legacy dish redemptions');
select public.test_assert((select sum(subtotal_paise+delivery_fee_paise-discount_paise)=sum(total_paise) from public.orders where business_id='18221000-0000-4000-8000-000000000001'),'legacy order totals are untouched');
-- The same usage figures as before the migration (see the check in offers-dish-before-migration.sql).
select public.test_assert((select jsonb_array_length(v)=2
    and (select (e->>'uses')::integer=1 and (e->>'discount_given_paise')::integer=4000 and (e->>'any_redemption')::boolean from jsonb_array_elements(v) e where e->>'offer_id'='18222000-0000-4000-8000-000000000001')
    and (select (e->>'uses')::integer=1 and (e->>'discount_given_paise')::integer=1000 and (e->>'any_redemption')::boolean from jsonb_array_elements(v) e where e->>'offer_id'='18222000-0000-4000-8000-000000000002')
    and not exists(select 1 from jsonb_array_elements(v) e where e->>'offer_id'='18222000-0000-4000-8000-000000000003')
    and (select bool_and((select string_agg(k,',' order by k) from jsonb_object_keys(e) k)='any_redemption,discount_given_paise,offer_id,uses') from jsonb_array_elements(v) e)
  from (select public.offer_usage_stats('18221000-0000-4000-8000-000000000001') v) q),'offer_usage_stats gives the pre-migration figures for legacy data');
select public.test_assert(public.offer_usage_stats('18221000-0000-4000-8000-000000000001','18222000-0000-4000-8000-000000000003')='[]'::jsonb,'an offer that was never redeemed is still absent');
rollback;
-- The legacy data must not reach later suites (they delete and count offers, orders and users).
begin;
delete from public.orders where business_id='18221000-0000-4000-8000-000000000001';
delete from public.order_number_counters where business_id='18221000-0000-4000-8000-000000000001';
delete from public.businesses where id='18221000-0000-4000-8000-000000000001';
delete from auth.users where id::text like '18220000-%';
commit;
