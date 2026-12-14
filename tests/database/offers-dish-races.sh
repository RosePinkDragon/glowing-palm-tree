# Sourced by run.sh for both PostGIS layouts (#182 slice D1). Real sessions, committed fixtures, persisted assertions.
# Dish offers cannot be over-used by concurrent orders; a dish edit cannot beat a first redemption in flight; a dish offer and an
# order-level offer are locked together without deadlocks (the documented lock order); cancelling gives a use back.
dish_tmp=$(mktemp -d /tmp/dish-offer-races.XXXXXX)
dish_sql() { docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$db" "$@"; }
dish_wait_for() {
  local predicate="$1" seen=false
  for _ in {1..100}; do
    if [[ $(dish_sql -tA -c "select count(*) from pg_stat_activity where datname=current_database() and ($predicate)") == 1 ]]; then seen=true; break; fi
    sleep 0.05
  done
  [[ "$seen" == true ]] || { echo "Dish offer race never reached expected state: $predicate" >&2; exit 1; }
}
dish_user() { printf '18211000-0000-4000-8000-%012d' "$1"; }
dish_a=20000000-0000-4000-8000-000000000001   # the race dish, menu price Rs 150
dish_b=18211000-0000-4000-a000-000000000002   # a second dish with no special price, Rs 200
dish_items="[{\"menu_item_id\":\"$dish_a\",\"quantity\":1}]"
dish_items2="[{\"menu_item_id\":\"$dish_a\",\"quantity\":1},{\"menu_item_id\":\"$dish_b\",\"quantity\":1}]"
dish_sql >/dev/null <<'SQL'
insert into auth.users(id) select ('18211000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid from generate_series(1,14) n;
insert into public.customer_addresses(customer_id,label,house,street_area,latitude,longitude,location_source)
  select ('18211000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'home','Dish race house','Dish race road',0.5,0.5,'pin' from generate_series(1,12) n;
insert into public.business_memberships(business_id,user_id,role) values ('10000000-0000-4000-8000-000000000001','18211000-0000-4000-8000-000000000013','admin');
update public.businesses set accepting_orders=true,ordering_enabled=true,delivery_fee_paise=0,min_order_paise=0 where slug='ammu-sammu';
update public.menu_items set available=true,is_demo=false,price_paise=15000 where id='20000000-0000-4000-8000-000000000001';
insert into public.menu_items(id,business_id,name,category_id,price_paise,diet)
  select '18211000-0000-4000-a000-000000000002',business_id,'Dish race B',category_id,20000,'veg' from public.menu_items where id='20000000-0000-4000-8000-000000000001';
SQL
# The server's quote for a customer, taken before the race so every contender holds a valid accepted quote.
dish_quote() { # user items [code]
  dish_sql -tA -v user="$(dish_user "$1")" -v code="${3:-}" -v items="$2" <<'SQL' | tail -1
set role authenticated;
select set_config('request.jwt.claim.sub',:'user',false);
select (public.quote_order('ammu-sammu',:'items',nullif(:'code','')) -> 'pricing')::text;
SQL
}
# Place with a given accepted quote; prints the JSON result into file $6. Optional $7 names the session and holds the transaction open for $8 seconds.
dish_place() { # user key items code accepted outfile [hold_name hold_seconds]
  local hold=''; [[ -n "${7:-}" ]] && hold="set application_name='$7';"
  local tail=''; [[ -n "${8:-}" ]] && tail="select pg_sleep($8);"
  { echo "begin; $hold set local role authenticated; select set_config('request.jwt.claim.sub',:'user',true);"
    echo "select public.place_order('ammu-sammu',:'items',public.test_delivery('Dish race'),null,:'key'::uuid,:'accepted'::jsonb,nullif(:'code',''));"
    echo "$tail commit;"; } |
  dish_sql -tA -v user="$(dish_user "$1")" -v key="$2" -v items="$3" -v code="$4" -v accepted="$5" > "$6.raw"
  grep '^{' "$6.raw" > "$6"
}
dish_reset() { # pause every offer so only the next race's offers compete
  dish_sql >/dev/null <<'SQL'
update public.offers set paused=true;
SQL
}
# A dish offer on the race dish at Rs 100 (Rs 50 off), automatic.
dish_offer() { # id name [total_limit] [per_customer_limit] [first_order_only]
  dish_sql >/dev/null <<SQL
insert into public.offers(id,business_id,name,kind,apply_mode,total_limit,per_customer_limit,first_order_only)
  values ('$1','10000000-0000-4000-8000-000000000001','$2','dish_price','automatic',${3:-null},${4:-null},${5:-false});
insert into public.offer_dishes(offer_id,business_id,menu_item_id,special_price_paise)
  values ('$1','10000000-0000-4000-8000-000000000001','$dish_a',10000);
SQL
}
# An owner replaces the offer's dishes with one dish at a new price; stderr goes to $dish_tmp/$4.err. Optional $5 holds the transaction open.
dish_save() { # offer version price application_name [hold_seconds]
  local hold=''; [[ -n "${5:-}" ]] && hold="select pg_sleep($5);"
  { echo "begin; set application_name='$4'; set local role authenticated; select set_config('request.jwt.claim.sub','$(dish_user 13)',true);"
    echo "select public.save_offer_dishes('$1'::uuid,$2,jsonb_build_array(jsonb_build_object('menu_item_id','$dish_a','special_price_paise',$3))); $hold commit;"; } | dish_sql >/dev/null 2>"$dish_tmp/$4.err"
}

# 1. Last use of a total-limited dish offer, observed lock wait: the second order waits for the offer lock, then learns it was used up.
dish_reset
dish_offer 18211000-0000-4000-b000-000000000001 'Dish last use' 1
quote_a=$(dish_quote 1 "$dish_items"); quote_b=$(dish_quote 2 "$dish_items")
[[ "$quote_a" == *'"dish_discount_paise": 5000'* && "$quote_b" == *'"dish_discount_paise": 5000'* ]] || { echo 'Both customers should be quoted the last dish use' >&2; exit 1; }
dish_place 1 18211000-0000-4000-9000-000000000001 "$dish_items" '' "$quote_a" "$dish_tmp/last_first" dish_first 3 & dish_first_pid=$!
dish_wait_for "application_name='dish_first' and wait_event='PgSleep'"
dish_place 2 18211000-0000-4000-9000-000000000002 "$dish_items" '' "$quote_b" "$dish_tmp/last_second" dish_second & dish_second_pid=$!
dish_wait_for "application_name='dish_second' and cardinality(pg_blocking_pids(pid))>0"
wait "$dish_first_pid" || { cat "$dish_tmp/last_first.raw" >&2; exit 1; }
wait "$dish_second_pid" || { cat "$dish_tmp/last_second.raw" >&2; exit 1; }
grep -q '"outcome": "placed"' "$dish_tmp/last_first" || { cat "$dish_tmp/last_first" >&2; echo 'First dish order did not place' >&2; exit 1; }
grep -q '"outcome": "offer_changed"' "$dish_tmp/last_second" && grep -q '"reason": "used_up"' "$dish_tmp/last_second" || { cat "$dish_tmp/last_second" >&2; echo 'Waiting dish order was not told the offer was used up' >&2; exit 1; }
! grep -q 'dish_discount_paise' "$dish_tmp/last_second" || { cat "$dish_tmp/last_second" >&2; echo 'The refused order was repriced with a dish discount' >&2; exit 1; }
dish_sql >/dev/null <<'SQL'
select public.test_assert((select count(*)=1 from public.offer_redemptions where offer_id='18211000-0000-4000-b000-000000000001' and scope='dish' and discount_paise=5000),'dish last use: exactly one redemption with its discount');
select public.test_assert((select dish_discount_paise=5000 and subtotal_paise=10000 and total_paise=10000 and discount_paise=0 from public.orders where idempotency_key='18211000-0000-4000-9000-000000000001'),'dish last use: the first order got the special price');
select public.test_assert(not exists(select 1 from public.orders where idempotency_key='18211000-0000-4000-9000-000000000002'),'dish last use: the second order was not created');
SQL

# 2. Six customers contend for two uses of a dish offer at once. Exactly two win.
dish_reset
dish_offer 18211000-0000-4000-b000-000000000002 'Dish two uses' 2
dish_quotes=(); for u in 3 4 5 6 7 8; do dish_quotes+=("$(dish_quote "$u" "$dish_items")"); done
pids=(); i=0
for u in 3 4 5 6 7 8; do
  dish_place "$u" "18211000-0000-4000-9000-0000000001$((10+i))" "$dish_items" '' "${dish_quotes[$i]}" "$dish_tmp/two.$i" & pids+=("$!"); i=$((i+1))
done
for pid in "${pids[@]}"; do wait "$pid" || { echo 'Contended dish order failed' >&2; exit 1; }; done
[[ "$(cat "$dish_tmp"/two.[0-5] | grep -c '"outcome": "placed"')" == 2 && "$(cat "$dish_tmp"/two.[0-5] | grep -c '"reason": "used_up"')" == 4 ]] || { cat "$dish_tmp"/two.[0-5] >&2; echo 'Two uses of a dish offer were not granted to exactly two of six orders' >&2; exit 1; }
dish_sql >/dev/null <<'SQL'
select public.test_assert((select count(*)=2 from public.offer_redemptions where offer_id='18211000-0000-4000-b000-000000000002'),'dish contention: exactly two redemptions');
select public.test_assert((select count(*)=2 and bool_and(dish_discount_paise=5000) from public.orders where idempotency_key::text between '18211000-0000-4000-9000-000000000110' and '18211000-0000-4000-9000-000000000115'),'dish contention: exactly two orders were created, both discounted; the four refused orders do not exist');
SQL

# 3. One customer, two simultaneous orders: a per-customer limit of 1 and first-order-only each give the dish price once.
dish_reset
dish_offer 18211000-0000-4000-b000-000000000003 'Dish one each' null 1
quote_c=$(dish_quote 9 "$dish_items")
dish_place 9 18211000-0000-4000-9000-000000000031 "$dish_items" '' "$quote_c" "$dish_tmp/per_1" & p1=$!
dish_place 9 18211000-0000-4000-9000-000000000032 "$dish_items" '' "$quote_c" "$dish_tmp/per_2" & p2=$!
wait "$p1" && wait "$p2" || { echo 'Dish per-customer race failed' >&2; exit 1; }
[[ "$(cat "$dish_tmp"/per_[12] | grep -c '"outcome": "placed"')" == 1 && "$(cat "$dish_tmp"/per_[12] | grep -c '"reason": "per_customer_limit"')" == 1 ]] || { cat "$dish_tmp"/per_[12] >&2; echo 'Dish per-customer limit was not enforced exactly once' >&2; exit 1; }
dish_reset
dish_offer 18211000-0000-4000-b000-000000000004 'Dish welcome' null null true
quote_d=$(dish_quote 10 "$dish_items")
dish_place 10 18211000-0000-4000-9000-000000000041 "$dish_items" '' "$quote_d" "$dish_tmp/first_1" & p1=$!
dish_place 10 18211000-0000-4000-9000-000000000042 "$dish_items" '' "$quote_d" "$dish_tmp/first_2" & p2=$!
wait "$p1" && wait "$p2" || { echo 'Dish first-order race failed' >&2; exit 1; }
[[ "$(cat "$dish_tmp"/first_[12] | grep -c '"outcome": "placed"')" == 1 && "$(cat "$dish_tmp"/first_[12] | grep -c '"reason": "first_order_only"')" == 1 ]] || { cat "$dish_tmp"/first_[12] >&2; echo 'Dish first-order-only was not enforced exactly once' >&2; exit 1; }
dish_sql >/dev/null <<'SQL'
select public.test_assert((select count(*)=1 from public.offer_redemptions r join public.orders o on o.id=r.order_id where o.customer_id='18211000-0000-4000-8000-000000000009' and r.offer_id='18211000-0000-4000-b000-000000000003')
  and (select count(*)=1 from public.offer_redemptions r join public.orders o on o.id=r.order_id where o.customer_id='18211000-0000-4000-8000-000000000010' and r.offer_id='18211000-0000-4000-b000-000000000004'),'dish per-customer and first-order: one redemption each');
SQL

# 4. A dish edit cannot beat a first redemption in flight. save_offer_dishes waits for the open checkout (it holds the offer's key), then sees
# the redemption and is refused; the offer keeps the prices the customer was quoted.
dish_reset
dish_offer 18211000-0000-4000-b000-000000000005 'Dish lockable'
quote_e=$(dish_quote 1 "$dish_items")
dish_place 1 18211000-0000-4000-9000-000000000061 "$dish_items" '' "$quote_e" "$dish_tmp/save_checkout" dish_checkout_hold 3 & p1=$!
dish_wait_for "application_name='dish_checkout_hold' and wait_event='PgSleep'"
dish_save 18211000-0000-4000-b000-000000000005 1 9000 dish_save_waits & p2=$!
dish_wait_for "application_name='dish_save_waits' and cardinality(pg_blocking_pids(pid))>0"
wait "$p1" || { cat "$dish_tmp/save_checkout.raw" >&2; exit 1; }
if wait "$p2"; then echo 'A dish edit beat a first redemption in flight' >&2; exit 1; fi
grep -q 'offer terms are locked once it has been used' "$dish_tmp/dish_save_waits.err" || { cat "$dish_tmp/dish_save_waits.err" >&2; echo 'Dish edit was refused for another reason' >&2; exit 1; }
dish_sql >/dev/null <<'SQL'
select public.test_assert((select count(*)=1 from public.offer_redemptions where offer_id='18211000-0000-4000-b000-000000000005') and (select special_price_paise=10000 from public.offer_dishes where offer_id='18211000-0000-4000-b000-000000000005'),'dish edit lock: one redemption and the price the customer was quoted');
select public.test_assert((select dish_discount_paise=5000 from public.orders where idempotency_key='18211000-0000-4000-9000-000000000061'),'dish edit lock: the order kept its quoted discount');
SQL
# The other way round: a checkout that arrives during an open dish edit waits for it, then prices with the new special price (the quote it
# holds is stale, so it is told so) and nothing deadlocks.
dish_reset
dish_offer 18211000-0000-4000-b000-000000000006 'Dish lockable two'
quote_f=$(dish_quote 2 "$dish_items")
dish_save 18211000-0000-4000-b000-000000000006 1 9000 dish_save_hold 3 & p2=$!
dish_wait_for "application_name='dish_save_hold' and wait_event='PgSleep'"
dish_place 2 18211000-0000-4000-9000-000000000062 "$dish_items" '' "$quote_f" "$dish_tmp/save_after" dish_checkout_waits & p1=$!
dish_wait_for "application_name='dish_checkout_waits' and cardinality(pg_blocking_pids(pid))>0"
wait "$p2" || { cat "$dish_tmp/dish_save_hold.err" >&2; echo 'Dish edit failed' >&2; exit 1; }
wait "$p1" || { cat "$dish_tmp/save_after.raw" >&2; exit 1; }
grep -q '"outcome": "pricing_changed"' "$dish_tmp/save_after" && grep -q '"price_paise": 9000' "$dish_tmp/save_after" || { cat "$dish_tmp/save_after" >&2; echo 'Waiting checkout did not see the edited dish price' >&2; exit 1; }
dish_sql >/dev/null <<'SQL'
select public.test_assert((select special_price_paise=9000 from public.offer_dishes where offer_id='18211000-0000-4000-b000-000000000006') and (select version=2 from public.offers where id='18211000-0000-4000-b000-000000000006') and not exists(select 1 from public.orders where idempotency_key='18211000-0000-4000-9000-000000000062'),'dish edit first: the edit committed and the stale checkout created no order');
SQL

# 5. A dish offer and an order-level offer locked together, with and without a code, without a deadlock (40P01 would fail a psql session).
# Dish offer: 2 uses. Order-level automatic offer: 2 uses. Code offer: 6 uses. Six customers, three with the code, three without.
dish_reset
dish_offer 18211000-0000-4000-b000-000000000007 'Dish pair' 2
dish_sql >/dev/null <<'SQL'
insert into public.offers(id,business_id,name,kind,value,apply_mode,total_limit) values
  ('18211000-0000-4000-b000-000000000008','10000000-0000-4000-8000-000000000001','Order pair','flat',1000,'automatic',2);
insert into public.offers(id,business_id,name,kind,value,apply_mode,code,total_limit) values
  ('18211000-0000-4000-b000-000000000009','10000000-0000-4000-8000-000000000001','Code pair','flat',500,'code','DISHPAIR',6);
SQL
dish_quotes=(); codes=(DISHPAIR DISHPAIR DISHPAIR '' '' '')
i=0; for u in 3 4 5 6 7 8; do dish_quotes+=("$(dish_quote "$u" "$dish_items2" "${codes[$i]}")"); i=$((i+1)); done
pids=(); i=0
for u in 3 4 5 6 7 8; do
  dish_place "$u" "18211000-0000-4000-9000-0000000002$((10+i))" "$dish_items2" "${codes[$i]}" "${dish_quotes[$i]}" "$dish_tmp/pair.$i" & pids+=("$!"); i=$((i+1))
done
for pid in "${pids[@]}"; do wait "$pid" || { cat "$dish_tmp"/pair.[0-5].raw >&2; echo 'Concurrent dish plus order-level orders failed (deadlock?)' >&2; exit 1; }; done
dish_sql >/dev/null <<'SQL'
select public.test_assert((select count(*)=2 from public.offer_redemptions where offer_id='18211000-0000-4000-b000-000000000007'),'dish plus order-level: the dish offer was used exactly twice');
select public.test_assert((select count(*)<=2 from public.offer_redemptions where offer_id='18211000-0000-4000-b000-000000000008'),'dish plus order-level: the order-level offer never exceeds its limit');
select public.test_assert((select count(*)<=6 from public.offer_redemptions where offer_id='18211000-0000-4000-b000-000000000009'),'dish plus order-level: the code offer never exceeds its limit');
select public.test_assert((select bool_and(o.dish_discount_paise=5000) from public.orders o join public.offer_redemptions r on r.order_id=o.id where r.offer_id='18211000-0000-4000-b000-000000000007'),'dish plus order-level: every order that used the dish offer got its discount');
select public.test_assert((select count(*)=count(distinct order_id) from public.offer_redemptions where offer_id='18211000-0000-4000-b000-000000000007'),'dish plus order-level: one dish redemption per order');
SQL

# 6. Cancel, then reuse: the last use goes back when its order is cancelled, and the next customer gets it.
dish_reset
dish_offer 18211000-0000-4000-b000-00000000000a 'Dish cancel reuse' 1
quote_g=$(dish_quote 11 "$dish_items"); quote_h=$(dish_quote 12 "$dish_items")
dish_place 11 18211000-0000-4000-9000-000000000071 "$dish_items" '' "$quote_g" "$dish_tmp/cancel_1"
grep -q '"outcome": "placed"' "$dish_tmp/cancel_1" || { cat "$dish_tmp/cancel_1" >&2; echo 'First order of the cancel race did not place' >&2; exit 1; }
dish_place 12 18211000-0000-4000-9000-000000000072 "$dish_items" '' "$quote_h" "$dish_tmp/cancel_2"
grep -q '"reason": "used_up"' "$dish_tmp/cancel_2" || { cat "$dish_tmp/cancel_2" >&2; echo 'Used-up dish offer was not refused' >&2; exit 1; }
cancel_id=$(grep -o '"id": "[0-9a-f-]*"' "$dish_tmp/cancel_1" | head -1 | cut -d'"' -f4)
dish_sql >/dev/null <<SQL
set role authenticated;
select set_config('request.jwt.claim.sub','$(dish_user 13)',false);
select public.transition_order('$cancel_id'::uuid,'cancelled',1);
SQL
quote_h2=$(dish_quote 12 "$dish_items")
[[ "$quote_h2" == *'"dish_discount_paise": 5000'* ]] || { echo "The cancelled order did not give the dish use back: $quote_h2" >&2; exit 1; }
dish_place 12 18211000-0000-4000-9000-000000000073 "$dish_items" '' "$quote_h2" "$dish_tmp/cancel_3"
grep -q '"outcome": "placed"' "$dish_tmp/cancel_3" || { cat "$dish_tmp/cancel_3" >&2; echo 'The freed dish use was not available' >&2; exit 1; }
dish_sql >/dev/null <<'SQL'
select public.test_assert((select count(*)=2 and count(*) filter (where o.status<>'cancelled')=1 from public.offer_redemptions r join public.orders o on o.id=r.order_id where r.offer_id='18211000-0000-4000-b000-00000000000a'),'cancel and reuse: two redemptions, one of them cancelled');
SQL

# 7. Customers who send a valid code still get the automatic dish offer: four of them order at once, each with the code, and every one is placed
# with the dish discount and the code discount (a code order that dropped the dish offer from its locks would be told pricing_changed).
dish_reset
dish_offer 18211000-0000-4000-b000-00000000000b 'Dish for code customers'
dish_sql >/dev/null <<'SQL'
insert into public.offers(id,business_id,name,kind,value,apply_mode,code) values
  ('18211000-0000-4000-b000-00000000000c','10000000-0000-4000-8000-000000000001','Code with dish','flat',500,'code','DISHCODE');
SQL
dish_quotes=(); for u in 3 4 5 6; do dish_quotes+=("$(dish_quote "$u" "$dish_items2" DISHCODE)"); done
[[ "${dish_quotes[0]}" == *'"dish_discount_paise": 5000'* && "${dish_quotes[0]}" == *'"discount_paise": 500'* ]] || { echo "The code quote lost the dish offer: ${dish_quotes[0]}" >&2; exit 1; }
pids=(); i=0
for u in 3 4 5 6; do
  dish_place "$u" "18211000-0000-4000-9000-0000000003$((10+i))" "$dish_items2" DISHCODE "${dish_quotes[$i]}" "$dish_tmp/code.$i" & pids+=("$!"); i=$((i+1))
done
for pid in "${pids[@]}"; do wait "$pid" || { cat "$dish_tmp"/code.[0-3].raw >&2; echo 'Concurrent code plus dish orders failed' >&2; exit 1; }; done
[[ "$(cat "$dish_tmp"/code.[0-3] | grep -c '"outcome": "placed"')" == 4 ]] || { cat "$dish_tmp"/code.[0-3] >&2; echo 'A customer with a valid code was not placed with the dish offer' >&2; exit 1; }
dish_sql >/dev/null <<'SQL'
select public.test_assert((select count(*)=4 and bool_and(o.dish_discount_paise=5000 and o.discount_paise=500 and o.offer_code='DISHCODE' and o.total_paise=o.subtotal_paise+o.delivery_fee_paise-500)
  from public.orders o where o.idempotency_key::text between '18211000-0000-4000-9000-000000000310' and '18211000-0000-4000-9000-000000000313'),'code plus dish: four placed orders, each with the dish discount, the code discount and the right total');
select public.test_assert((select count(*)=4 from public.offer_redemptions where offer_id='18211000-0000-4000-b000-00000000000b' and scope='dish' and discount_paise=5000)
  and (select count(*)=4 from public.offer_redemptions where offer_id='18211000-0000-4000-b000-00000000000c' and scope='order' and discount_paise=500),'code plus dish: one dish and one code redemption per order');
SQL

# Leave the committed fixtures inert for later suites.
dish_reset
rm -rf "$dish_tmp"
