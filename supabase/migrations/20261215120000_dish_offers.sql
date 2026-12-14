-- Dish-level offers: special prices on chosen dishes (#182, slice D1: database and pricing). Forward-only: the baseline is frozen.
--
-- Owner decisions (14 Dec 2026): the only dish kind is `dish_price` (a special price per chosen dish, from Rs 0 up to but excluding the
-- dish's current menu price), automatic only (no code), no minimum order, with the existing daily window and weekdays in Asia/Kolkata and
-- the existing limits (total uses, uses per customer, first order only, start and end). `bogo` stays refused. Two dish offers on one dish:
-- the lowest special price wins (ties go to the earliest created, then the lowest id); they are never combined.
--
-- Coupon rule (Swiggy style): a dish that received a special price is LEFT OUT of order-level offers.
--   * percent and flat discounts are worked out on the ELIGIBLE subtotal only (lines with no dish offer applied);
--   * an order-level offer's minimum order is checked against that eligible subtotal;
--   * the restaurant's own minimum order counts the WHOLE cart at the prices paid (the effective subtotal);
--   * a cart where every dish has a special price gets no percent or flat discount; free delivery still applies when its own minimum is met;
--   * a discount can never exceed the eligible subtotal; total = effective subtotal + delivery fee - order discount.
-- orders.subtotal_paise is the EFFECTIVE subtotal (the sum of the effective line totals), so orders_total_matches is unchanged. order_items keep
-- the MENU price in unit_price_paise and record the special price and the discount per line. orders.discount_paise and the offer_* snapshot stay
-- order-level only. History is not reinterpreted: every existing row has a zero dish discount.
--
-- Old clients: a cart with no dish offer produces exactly the quote (keys, values and request hash) it produced before; the quote and the placed
-- order only gain dish keys when a dish offer applies. list_active_offers only gains a kind filter, so dish offers never reach clients that do not know them; dish offers have their own list_active_dish_offers.
--
-- Lock order (extends docs/RELEASE.md and 20261120070000_offers_and_pricing.sql):
--   users KEY SHARE -> sessions SHARE -> accounts FOR UPDATE -> business SHARE -> advisory checkout key
--   -> advisory code-attempt key (customer, only when a code is sent) -> advisory offer keys (ascending id) -> address/menu/order rows.
-- Checkout locks every not-ended automatic offer of the restaurant (dish offers included, with or without a code), plus the code offer when a
-- code is sent, in ONE ascending-id pass. save_offer_dishes takes users KEY SHARE, sessions SHARE, then the offer's advisory key, the offer row
-- FOR NO KEY UPDATE and the dishes' menu rows FOR SHARE: the same offer-key-before-menu-rows order as checkout, so the two cannot form a cycle.
-- An in-flight first redemption holds the offer key, so a dish edit waits for it, then sees the redemption and is refused (PT409 OFFER_LOCKED).
-- The menu foreign key is ON DELETE RESTRICT (a cascading trigger that took the advisory key would invert the lock order): a dish that is in
-- an offer cannot be deleted; the owner marks it unavailable instead. quote_order still takes only the code-attempt key.

-- 1. Offers: allow dish_price --------------------------------------------------------------------------
alter table public.offers drop constraint offer_kind_valid, drop constraint offer_value_valid;
alter table public.offers
  add constraint offer_kind_valid check (kind in ('percent','flat','free_delivery','dish_price')),
  -- coalesce: a NULL check result would pass, so a missing value must evaluate to false. A dish offer has no value: its prices live in offer_dishes.
  add constraint offer_value_valid check (coalesce(
    (kind = 'percent' and value between 1 and 90)
    or (kind = 'flat' and value between 100 and 100000)
    or (kind in ('free_delivery','dish_price') and value is null), false)),
  -- Dish offers are automatic only and carry no minimum order (min_order_paise is NOT NULL, so "no minimum" is 0).
  add constraint offer_dish_valid check (kind <> 'dish_price' or (apply_mode = 'automatic' and min_order_paise = 0));

-- 2. offer_dishes: the chosen dishes and their special prices -------------------------------------------------
-- Writes go only through save_offer_dishes. Composite foreign keys make a cross-restaurant row impossible. The menu foreign key is RESTRICT.
create table public.offer_dishes (
  offer_id uuid not null,
  business_id uuid not null,
  menu_item_id uuid not null,
  special_price_paise integer not null constraint offer_dishes_price_valid check (special_price_paise >= 0),
  created_at timestamptz not null default now(),
  primary key (offer_id, menu_item_id),
  constraint offer_dishes_offer_fk foreign key (business_id, offer_id) references public.offers (business_id, id) on delete cascade,
  constraint offer_dishes_menu_fk foreign key (business_id, menu_item_id) references public.menu_items (business_id, id) on delete restrict
);
create index offer_dishes_menu_item_idx on public.offer_dishes (business_id, menu_item_id);

-- 3. Orders and order lines ---------------------------------------------------------------------------------------
alter table public.orders add column dish_discount_paise integer not null default 0 constraint orders_dish_discount_nonnegative check (dish_discount_paise >= 0);

alter table public.order_items drop constraint order_items_check;
alter table public.order_items
  add column dish_discount_paise integer not null default 0 constraint order_items_dish_discount_nonnegative check (dish_discount_paise >= 0),
  add column dish_offer_id uuid references public.offers (id),
  add column dish_offer_name text,
  add column dish_offer_kind text,
  add column dish_offer_price_paise integer;
alter table public.order_items
  -- unit_price_paise stays the MENU price (still > 0); the line total is what the customer pays.
  add constraint order_items_line_total_matches check (line_total_paise = unit_price_paise::bigint * quantity - dish_discount_paise),
  -- coalesce: a NULL check result would pass, so a half-filled snapshot must evaluate to false.
  add constraint order_items_dish_offer_snapshot check (coalesce(
    (dish_offer_id is null and dish_offer_name is null and dish_offer_kind is null and dish_offer_price_paise is null and dish_discount_paise = 0)
    or (dish_offer_id is not null and dish_offer_name is not null and dish_offer_kind = 'dish_price' and dish_offer_price_paise is not null
        and dish_offer_price_paise >= 0 and dish_offer_price_paise < unit_price_paise
        and dish_discount_paise = (unit_price_paise - dish_offer_price_paise)::bigint * quantity), false));

-- 4. Redemptions: one row per distinct offer used by an order -----------------------------------------------------
-- 'order' rows (at most one per order, as before) carry the order-level discount; 'dish' rows carry that dish offer's share of the dish
-- discount. A use still counts only while its order is not cancelled, so cancelling gives every use back through the existing join.
alter table public.offer_redemptions
  add column scope text not null default 'order' constraint offer_redemptions_scope_valid check (scope in ('order','dish')),
  add column discount_paise integer not null default 0 constraint offer_redemptions_discount_nonnegative check (discount_paise >= 0);
update public.offer_redemptions r set discount_paise = o.discount_paise
  from public.orders o where o.id = r.order_id and o.business_id = r.business_id;
alter table public.offer_redemptions drop constraint offer_redemptions_one_per_order;
alter table public.offer_redemptions add constraint offer_redemptions_one_per_order_offer unique (order_id, offer_id);
create unique index offer_redemptions_one_order_scope on public.offer_redemptions (order_id) where scope = 'order';

-- Owners' usage: the same output keys, now summing the redemption's own discount (identical for every existing row).
create or replace function public.offer_usage_stats(p_business_id uuid, p_offer_id uuid default null)
returns jsonb
language sql stable security invoker
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'offer_id', s.offer_id, 'uses', s.uses,
    'discount_given_paise', s.discount_given_paise, 'any_redemption', true
  )), '[]'::jsonb)
  from (
    select r.offer_id,
      count(*) filter (where o.status <> 'cancelled') as uses,
      coalesce(sum(r.discount_paise) filter (where o.status <> 'cancelled'), 0) as discount_given_paise
    from public.offer_redemptions r
    join public.orders o on o.business_id = r.business_id and o.id = r.order_id
    where r.business_id = p_business_id and (p_offer_id is null or r.offer_id = p_offer_id)
    group by r.offer_id
  ) s;
$$;

-- 5. Row-level security and grants ----------------------------------------------------------------------------------
alter table public.offer_dishes enable row level security;
-- Owners read their own restaurant's rows. Nobody else reads the table, and no client writes it: customers see dish prices only through
-- list_active_dish_offers, and owners write through save_offer_dishes.
create policy offer_dishes_admin_select on public.offer_dishes for select to authenticated using (public.is_business_admin(business_id));
revoke all on public.offer_dishes from public, anon, authenticated;
grant select on public.offer_dishes to authenticated;
grant all on public.offer_dishes to service_role;
-- No Realtime: the table is not added to supabase_realtime.

-- An offer that has dishes must stay a dish offer (its kind is part of the locked terms once used, and a percent offer must never carry
-- special prices). Copied exactly from 20261120070000_offers_and_pricing.sql; the ONLY change is the offer_dishes check directly after the
-- identity check, which runs after the offer's advisory key is held, so it cannot race save_offer_dishes.
create or replace function offers_private.guard_offer() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    perform pg_advisory_xact_lock(hashtextextended('offer:' || old.id::text, 0));
  end if;
  if new.code is not null then new.code := upper(btrim(new.code)); end if;
  if tg_op = 'UPDATE' then
    if new.id <> old.id or new.business_id <> old.business_id then
      raise exception 'offer identity is immutable' using errcode = '22023';
    end if;
    if new.kind <> 'dish_price' and exists (select 1 from public.offer_dishes d where d.offer_id = old.id) then
      raise exception 'an offer with dishes must stay a dish offer' using errcode = '23514', constraint = 'offer_dishes_kind';
    end if;
    new.created_at := old.created_at;
    new.version := old.version + 1;
    new.updated_at := now();
    if exists (select 1 from public.offer_redemptions r where r.offer_id = old.id) and
       (new.kind, new.value, new.max_discount_paise, new.min_order_paise, new.apply_mode, new.code, new.first_order_only,
        new.per_customer_limit, new.total_limit, new.starts_at, new.window_from, new.window_to, new.window_days)
       is distinct from
       (old.kind, old.value, old.max_discount_paise, old.min_order_paise, old.apply_mode, old.code, old.first_order_only,
        old.per_customer_limit, old.total_limit, old.starts_at, old.window_from, old.window_to, old.window_days) then
      raise exception 'offer terms are locked once it has been used' using errcode = 'PT409', detail = 'OFFER_LOCKED';
    end if;
  end if;
  if new.apply_mode = 'code' and new.code is not null and (new.ends_at is null or new.ends_at > now()) then
    perform pg_advisory_xact_lock(hashtextextended('offer-code-owner:' || new.business_id::text || ':' || new.code, 0));
    if exists (select 1 from public.offers o where o.business_id = new.business_id and o.code = new.code and o.id <> new.id
               and (o.ends_at is null or o.ends_at > now())) then
      raise exception 'code is already in use by another active or scheduled offer' using errcode = '23505', constraint = 'offers_code_not_ended_unique';
    end if;
  end if;
  return new;
end $$;

-- 6. Pricing (private) -----------------------------------------------------------------------------------------
-- evaluate: copied exactly from 20261120070000_offers_and_pricing.sql; the ONLY changes are: p_subtotal is now the ELIGIBLE subtotal
-- for order-level offers; a dish offer skips the amount and minimum step (explicit branch), and free_delivery no longer falls to 'else p_fee'.
-- Why an offer does or does not apply, and what it takes off. reason is null when it applies. Uses count only
-- non-cancelled orders. p_customer null skips the customer checks; p_subtotal null skips min order and amount.
create or replace function offers_private.evaluate(o public.offers, p_customer uuid, p_subtotal bigint, p_fee bigint, p_now timestamptz)
returns table (reason text, discount bigint, shortfall bigint)
language plpgsql stable set search_path = '' as $$
declare used bigint; d bigint;
begin
  discount := 0; shortfall := null; reason := null;
  if o.paused then reason := 'paused';
  elsif o.ends_at is not null and o.ends_at <= p_now then reason := 'ended';
  elsif o.starts_at is not null and o.starts_at > p_now then reason := 'not_started';
  elsif not offers_private.window_open(o, p_now) then reason := 'outside_window';
  end if;
  if reason is null and o.total_limit is not null then
    select count(*) into used from public.offer_redemptions r join public.orders x on x.id = r.order_id
      where r.offer_id = o.id and x.status <> 'cancelled';
    if used >= o.total_limit then reason := 'used_up'; end if;
  end if;
  if reason is null and p_customer is not null then
    if o.first_order_only and exists (select 1 from public.orders x where x.customer_id = p_customer
         and x.business_id = o.business_id and x.status <> 'cancelled') then
      reason := 'first_order_only';
    elsif o.per_customer_limit is not null then
      select count(*) into used from public.offer_redemptions r join public.orders x on x.id = r.order_id
        where r.offer_id = o.id and r.customer_id = p_customer and x.status <> 'cancelled';
      if used >= o.per_customer_limit then reason := 'per_customer_limit'; end if;
    end if;
  end if;
  -- Dish offers have no minimum and no order-level amount: their discount is worked out per line by apply_dish_offers.
  if reason is null and p_subtotal is not null and o.kind <> 'dish_price' then
    if p_subtotal < o.min_order_paise then
      reason := 'min_order'; shortfall := o.min_order_paise - p_subtotal;
    else
      d := case o.kind
        when 'percent' then least(p_subtotal * o.value / 100, coalesce(o.max_discount_paise, p_subtotal))
        when 'flat' then least(o.value::bigint, p_subtotal)
        when 'free_delivery' then p_fee
        else 0 end;
      if d <= 0 then reason := 'no_benefit'; else discount := d; end if;
    end if;
  end if;
  return next;
end $$;
-- Takes the locks for place_order and returns the offers it may consider (replaces the slice A function; the callers and grants are unchanged).
-- Without a code: every not-ended automatic offer (dish offers included), in ascending id order. With a code: the customer's code-attempt key,
-- then that code's offer AND every not-ended automatic dish offer, in ONE ascending-id pass over the union, so the documented order holds.
-- place_order only considers the returned ids, so an offer created after this call can never be used unlocked.
create or replace function offers_private.lock_offers(p_business uuid, p_customer uuid, p_code text) returns uuid[]
language plpgsql security definer set search_path = '' as $$
declare ids uuid[]; one uuid; now_ts timestamptz := clock_timestamp();
begin
  if p_code is not null then
    perform pg_advisory_xact_lock(hashtextextended('offer-code:' || p_customer::text, 0));
    ids := array(select o.id from public.offers o where o.business_id = p_business
      and (o.code = p_code or (o.apply_mode = 'automatic' and o.kind = 'dish_price'))
      and (o.ends_at is null or o.ends_at > now_ts) order by o.id);
  else
    ids := array(select o.id from public.offers o where o.business_id = p_business and o.apply_mode = 'automatic'
      and (o.ends_at is null or o.ends_at > now_ts) order by o.id);
  end if;
  foreach one in array ids loop
    perform pg_advisory_xact_lock(hashtextextended('offer:' || one::text, 0));
  end loop;
  return ids;
end $$;

-- resolve: copied exactly from 20261120070000_offers_and_pricing.sql; the ONLY change is that the automatic loop considers the three
-- order-level kinds, so a dish offer can never be picked as the order-level offer. Its p_subtotal is the ELIGIBLE subtotal.
create or replace function offers_private.resolve(p_business uuid, p_customer uuid, p_code text, p_subtotal bigint, p_fee bigint, p_allowed uuid[])
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  now_ts timestamptz := clock_timestamp(); o public.offers%rowtype; ev record; norm text;
  best public.offers%rowtype; best_discount bigint := 0; nudge_offer public.offers%rowtype; nudge_short bigint;
  rejected_count integer; oldest timestamptz; failure jsonb;
begin
  if p_code is not null then
    norm := upper(btrim(p_code));
    perform pg_advisory_xact_lock(hashtextextended('offer-code:' || p_customer::text, 0));
    delete from offers_private.code_attempts where customer_id = p_customer and created_at < now_ts - interval '1 hour';
    select count(*), min(created_at) into rejected_count, oldest from offers_private.code_attempts
      where customer_id = p_customer and created_at > now_ts - interval '10 minutes';
    if rejected_count >= 10 then
      return jsonb_build_object('offer', null, 'discount_paise', 0, 'nudge', null, 'error', jsonb_build_object('reason', 'rate_limited',
        'retry_after_seconds', greatest(1, ceil(extract(epoch from oldest + interval '10 minutes' - now_ts))::integer)));
    end if;
    if norm ~ '^[A-Z0-9]{4,15}$' then
      select * into o from public.offers x where x.business_id = p_business and x.code = norm
        and (x.ends_at is null or x.ends_at > now_ts) and (p_allowed is null or x.id = any(p_allowed));
    end if;
    if o.id is null then
      failure := jsonb_build_object('reason', case when norm ~ '^[A-Z0-9]{4,15}$' and exists (select 1 from public.offers x
        where x.business_id = p_business and x.code = norm) then 'ended' else 'not_found' end);
    else
      select * into ev from offers_private.evaluate(o, p_customer, p_subtotal, p_fee, now_ts);
      if ev.reason is not null then
        failure := jsonb_build_object('reason', ev.reason) || case when ev.shortfall is null then '{}'::jsonb
          else jsonb_build_object('shortfall_paise', ev.shortfall) end;
      end if;
    end if;
    -- A cart below the offer's minimum is not a rejection: the code itself was fine.
    if failure is not null and failure->>'reason' <> 'min_order' then
      insert into offers_private.code_attempts(customer_id, business_id) values (p_customer, p_business);
    end if;
    if failure is not null then
      return jsonb_build_object('offer', null, 'discount_paise', 0, 'nudge', null, 'error', failure);
    end if;
    return jsonb_build_object('offer', jsonb_build_object('id', o.id, 'name', o.name, 'code', o.code, 'kind', o.kind),
      'discount_paise', ev.discount, 'nudge', null, 'error', null);
  end if;

  for o in select * from public.offers x where x.business_id = p_business and x.apply_mode = 'automatic'
      and x.kind in ('percent', 'flat', 'free_delivery')
      and (p_allowed is null or x.id = any(p_allowed)) order by x.created_at, x.id loop
    select * into ev from offers_private.evaluate(o, p_customer, p_subtotal, p_fee, now_ts);
    if ev.reason is null then
      if ev.discount > best_discount then best := o; best_discount := ev.discount; end if;
    elsif ev.reason = 'min_order' and (nudge_short is null or ev.shortfall < nudge_short) then
      nudge_offer := o; nudge_short := ev.shortfall;
    end if;
  end loop;
  return jsonb_build_object('error', null, 'discount_paise', best_discount,
    'offer', case when best.id is null then null else jsonb_build_object('id', best.id, 'name', best.name, 'code', best.code, 'kind', best.kind) end,
    'nudge', case when nudge_offer.id is null then null else jsonb_build_object('offer_id', nudge_offer.id, 'name', nudge_offer.name,
      'kind', nudge_offer.kind, 'value', nudge_offer.value, 'shortfall_paise', nudge_short) end);
end $$;
-- Dish special prices for a priced cart. p_lines is price_items' lines (menu prices). Per line the candidates are the automatic dish offers
-- that include the dish with a special price BELOW its current menu price and that pass `evaluate` at p_now (paused, ended, not started,
-- window, used up, first order only, per-customer limit); the lowest special price wins, ties to the earliest created then the lowest id.
-- p_allowed (checkout) restricts to the offers it has locked; null (quote) considers all. A line that gets a special price gains
-- dish_discount_paise and dish_offer {id, name, kind, price_paise}; its line_total_paise becomes the effective total and unit_price_paise stays
-- the menu price. A line with no dish offer is returned untouched, so a cart with none returns p_lines exactly.
-- effective_subtotal counts every line at the price paid; eligible_subtotal counts only the lines with no dish offer (what order-level offers
-- may discount). Evaluated once per offer, not per line.
create function offers_private.apply_dish_offers(p_business uuid, p_customer uuid, p_lines jsonb, p_now timestamptz, p_allowed uuid[])
returns table (lines jsonb, effective_subtotal bigint, eligible_subtotal bigint, dish_discount bigint)
language plpgsql security definer set search_path = '' as $$
declare o public.offers%rowtype; ev record; usable uuid[] := array[]::uuid[]; line jsonb; best_id uuid; best_name text; best_price integer;
  unit bigint; qty bigint; line_discount bigint; line_total bigint;
begin
  lines := '[]'::jsonb; effective_subtotal := 0; eligible_subtotal := 0; dish_discount := 0;
  for o in select * from public.offers x where x.business_id = p_business and x.kind = 'dish_price' and x.apply_mode = 'automatic'
      and (p_allowed is null or x.id = any(p_allowed)) order by x.created_at, x.id loop
    select * into ev from offers_private.evaluate(o, p_customer, null, null, p_now);
    if ev.reason is null then usable := array_append(usable, o.id); end if;
  end loop;
  for line in select value from jsonb_array_elements(p_lines) loop
    unit := (line->>'unit_price_paise')::bigint; qty := (line->>'quantity')::bigint;
    best_id := null;
    if cardinality(usable) > 0 then
      select x.id, x.name, d.special_price_paise into best_id, best_name, best_price
        from public.offer_dishes d join public.offers x on x.business_id = d.business_id and x.id = d.offer_id
        where d.business_id = p_business and d.menu_item_id = (line->>'menu_item_id')::uuid and d.offer_id = any(usable)
          and d.special_price_paise < unit
        order by d.special_price_paise, x.created_at, x.id limit 1;
    end if;
    if best_id is not null then
      line_discount := (unit - best_price) * qty; line_total := best_price::bigint * qty;
      line := line || jsonb_build_object('line_total_paise', line_total, 'dish_discount_paise', line_discount,
        'dish_offer', jsonb_build_object('id', best_id, 'name', best_name, 'kind', 'dish_price', 'price_paise', best_price));
      dish_discount := dish_discount + line_discount;
    else
      line_total := (line->>'line_total_paise')::bigint;
      eligible_subtotal := eligible_subtotal + line_total;
    end if;
    effective_subtotal := effective_subtotal + line_total;
    lines := lines || jsonb_build_array(line);
  end loop;
  return next;
end $$;

-- Active dish offers for the menu, readable by anyone including signed-out visitors. Automatic, started, not ended or paused, in its daily
-- window, not used up, with only the dishes that are available and whose special price is below the current menu price. Never codes, counts or
-- per-customer/total limits; like list_active_offers it names first_order_only, which is checked at checkout.
create function offers_private.list_active_dish_offers(p_business_slug text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare b uuid; now_ts timestamptz := clock_timestamp();
begin
  select id into b from public.businesses where slug = p_business_slug;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name, 'kind', o.kind, 'first_order_only', o.first_order_only,
      'ends_at', o.ends_at, 'window', case when o.window_from is null then null else jsonb_build_object(
        'from', to_char(o.window_from, 'HH24:MI'), 'to', to_char(o.window_to, 'HH24:MI'), 'days', to_jsonb(o.window_days)) end,
      'dishes', dd.dishes) order by o.created_at, o.id)
    from public.offers o
    cross join lateral (select jsonb_agg(jsonb_build_object('menu_item_id', d.menu_item_id, 'special_price_paise', d.special_price_paise)
        order by d.menu_item_id) as dishes
      from public.offer_dishes d join public.menu_items m on m.business_id = d.business_id and m.id = d.menu_item_id
      where d.offer_id = o.id and m.available and not m.is_demo and d.special_price_paise < m.price_paise) dd
    where o.business_id = b and o.kind = 'dish_price' and o.apply_mode = 'automatic' and not o.paused and dd.dishes is not null
      and (o.starts_at is null or o.starts_at <= now_ts) and (o.ends_at is null or o.ends_at > now_ts)
      and offers_private.window_open(o, now_ts)
      and (o.total_limit is null or (select count(*) from public.offer_redemptions r join public.orders x on x.id = r.order_id
            where r.offer_id = o.id and x.status <> 'cancelled') < o.total_limit)), '[]'::jsonb);
end $$;
create function public.list_active_dish_offers(p_business_slug text) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select offers_private.list_active_dish_offers(p_business_slug)
$$;

-- Replaces an offer's dishes and special prices. p_dishes is [{menu_item_id, special_price_paise}], 1 to 50 distinct dishes of the offer's
-- restaurant, each price from 0 up to but excluding the dish's current menu price. Owners of the restaurant only (an offer that does not
-- exist or is not theirs is the same 42501). Lock order: users, sessions, the offer's advisory key (the one checkout holds while it redeems the
-- offer), the offer row, then the dishes' menu rows FOR SHARE in id order. Refused with PT409 OFFER_LOCKED once the offer has any redemption
-- (a redemption in flight holds the key, so this waits for it and then sees it), and 40001 when the offer's version moved. The offer's
-- version is bumped so a stale editor cannot overwrite the set.
create function offers_private.save_offer_dishes(p_offer_id uuid, p_expected_version integer, p_dishes jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); o public.offers%rowtype; e jsonb; seen uuid[] := array[]::uuid[]; item_id uuid; price integer; menu public.menu_items%rowtype; v integer;
begin
  if caller is null then raise exception 'authentication required' using errcode = '42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  select * into o from public.offers where id = p_offer_id;
  if not found or not public.is_business_admin(o.business_id) then raise exception 'offer unavailable' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('offer:' || p_offer_id::text, 0));
  select * into o from public.offers where id = p_offer_id for no key update;
  if not found or not public.is_business_admin(o.business_id) then raise exception 'offer unavailable' using errcode = '42501'; end if;
  if exists (select 1 from public.offer_redemptions r where r.offer_id = o.id) then
    raise exception 'offer terms are locked once it has been used' using errcode = 'PT409', detail = 'OFFER_LOCKED';
  end if;
  if p_expected_version is null or p_expected_version <> o.version then
    raise exception 'offer changed; refresh before saving' using errcode = '40001';
  end if;
  if o.kind <> 'dish_price' then raise exception 'only a dish offer has dishes' using errcode = '22023', detail = 'NOT_DISH_OFFER'; end if;
  if jsonb_typeof(p_dishes) is distinct from 'array' or jsonb_array_length(p_dishes) not between 1 and 50 then
    raise exception 'choose between 1 and 50 dishes' using errcode = '22023', detail = 'DISH_COUNT';
  end if;
  for e in select value from jsonb_array_elements(p_dishes) loop
    if jsonb_typeof(e) is distinct from 'object'
       or coalesce(e->>'menu_item_id', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       or jsonb_typeof(e->'special_price_paise') is distinct from 'number'
       or coalesce(e->>'special_price_paise', '') !~ '^(0|[1-9][0-9]{0,8})$' then
      raise exception 'invalid dish' using errcode = '22023', detail = 'DISH_INVALID';
    end if;
    item_id := (e->>'menu_item_id')::uuid;
    if item_id = any(seen) then raise exception 'duplicate dish' using errcode = '22023', detail = 'DISH_DUPLICATE'; end if;
    seen := array_append(seen, item_id);
  end loop;
  -- Menu rows in id order, FOR SHARE, scoped to the offer's restaurant: another restaurant's dish is simply "not found".
  for item_id, price in select (x.value->>'menu_item_id')::uuid, (x.value->>'special_price_paise')::integer
      from jsonb_array_elements(p_dishes) x order by 1 loop
    select * into menu from public.menu_items m where m.id = item_id and m.business_id = o.business_id for share;
    if not found then raise exception 'dish unavailable' using errcode = '22023', detail = 'DISH_NOT_FOUND'; end if;
    if price >= menu.price_paise then
      raise exception 'a special price must be below the menu price' using errcode = '22023', detail = 'PRICE_NOT_BELOW_MENU';
    end if;
  end loop;
  delete from public.offer_dishes where offer_id = o.id;
  insert into public.offer_dishes(offer_id, business_id, menu_item_id, special_price_paise)
    select o.id, o.business_id, (x.value->>'menu_item_id')::uuid, (x.value->>'special_price_paise')::integer from jsonb_array_elements(p_dishes) x;
  update public.offers set paused = paused where id = o.id returning version into v;
  return jsonb_build_object('offer_id', o.id, 'version', v, 'dishes', (select jsonb_agg(jsonb_build_object('menu_item_id', d.menu_item_id,
    'special_price_paise', d.special_price_paise) order by d.menu_item_id) from public.offer_dishes d where d.offer_id = o.id));
end $$;
create function public.save_offer_dishes(p_offer_id uuid, p_expected_version integer, p_dishes jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  select offers_private.save_offer_dishes(p_offer_id, p_expected_version, p_dishes)
$$;

-- list_active_offers: copied exactly from 20261120070000_offers_and_pricing.sql; the ONLY change is the kind filter. Clients built before dish offers
-- reject kinds they do not know, so dish offers must never appear here (they have list_active_dish_offers); for every existing row the output is unchanged.
create or replace function offers_private.list_active_offers(p_business_slug text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare b uuid; now_ts timestamptz := clock_timestamp();
begin
  select id into b from public.businesses where slug = p_business_slug;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name, 'kind', o.kind, 'value', o.value,
      'max_discount_paise', o.max_discount_paise, 'min_order_paise', o.min_order_paise, 'first_order_only', o.first_order_only,
      'ends_at', o.ends_at, 'window', case when o.window_from is null then null else jsonb_build_object(
        'from', to_char(o.window_from, 'HH24:MI'), 'to', to_char(o.window_to, 'HH24:MI'), 'days', to_jsonb(o.window_days)) end)
      order by o.created_at, o.id)
    from public.offers o
    where o.business_id = b and o.apply_mode = 'automatic' and o.kind in ('percent', 'flat', 'free_delivery') and not o.paused
      and (o.starts_at is null or o.starts_at <= now_ts) and (o.ends_at is null or o.ends_at > now_ts)
      and offers_private.window_open(o, now_ts)
      and (o.total_limit is null or (select count(*) from public.offer_redemptions r join public.orders x on x.id = r.order_id
            where r.offer_id = o.id and x.status <> 'cancelled') < o.total_limit)), '[]'::jsonb);
end $$;
-- quote_order: copied exactly from 20261127040000_require_offer_sessions.sql; the ONLY change is the dish step (apply_dish_offers), so the
-- order-level offer sees the eligible subtotal and the quote shows the effective one. With no dish offer the output is unchanged.
create or replace function offers_private.quote_order(p_business_slug text, p_items jsonb, p_offer_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); b public.businesses%rowtype; priced record; r jsonb; code text; offer_error jsonb; dish record;
begin
  if caller is null then raise exception 'authentication required' using errcode = '42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  if p_offer_code is not null and char_length(p_offer_code) > 64 then raise exception 'invalid offer code' using errcode = '22023'; end if;
  code := nullif(upper(btrim(p_offer_code)), '');
  select * into b from public.businesses where slug = p_business_slug;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  select * into priced from offers_private.price_items(b.id, p_items, false);
  -- Dish special prices first (one clock reading); order-level offers then see only the ELIGIBLE subtotal (lines with no dish offer).
  select * into dish from offers_private.apply_dish_offers(b.id, caller, priced.lines, clock_timestamp(), null);
  r := offers_private.resolve(b.id, caller, code, dish.eligible_subtotal, b.delivery_fee_paise, null);
  if r->'error' <> 'null'::jsonb then
    offer_error := r->'error';
    r := offers_private.resolve(b.id, caller, null, dish.eligible_subtotal, b.delivery_fee_paise, null);
  end if;
  return jsonb_build_object('outcome', 'quoted',
    'pricing', offers_private.build_quote(b.delivery_fee_paise, b.min_order_paise, dish.effective_subtotal, dish.lines, r)
      || case when dish.dish_discount > 0 then jsonb_build_object('dish_discount_paise', dish.dish_discount) else '{}'::jsonb end,
    'offer_error', offer_error, 'nudge', r->'nudge');
end $$;
-- place_order: copied exactly from 20261127041500_checkout_budget_recovery.sql; the ONLY changes are the dish deltas: the dish step and its
-- effective/eligible subtotals, the dish_discount_paise key (only when a dish offer applies), the offer_changed reason for a dropped dish
-- offer, the order and order_items columns, and one redemption per distinct dish offer.
create or replace function offers_private.place_order(p_business_slug text, p_items jsonb, p_delivery jsonb, p_location jsonb, p_idempotency_key uuid, p_accepted_pricing jsonb, p_offer_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := auth.uid(); b public.businesses%rowtype; existing public.orders%rowtype;
  menu public.menu_items%rowtype; item jsonb; qty integer;
  priced record; subtotal bigint; total bigint; order_id uuid := gen_random_uuid(); request_digest text;
  crypto_schema text; rejected public.checkout_pricing_rejections%rowtype; quote jsonb;
  addr public.customer_addresses%rowtype; spatial_schema text; covered boolean;
  phone_lat double precision; phone_lon double precision; phone_at timestamptz; phone_distance double precision; kitchen_distance double precision;
  offer_code text; locked uuid[]; resolution jsonb; code_error jsonb; discount bigint; offer jsonb; change_reason text; previous_reason text; retry_after integer;
  dish record; dish_now timestamptz; dish_line jsonb; dish_acc jsonb; dish_id text; dish_found boolean; dish_reason text; dish_have text;
begin
  if caller is null or p_idempotency_key is null then raise exception 'authentication and idempotency key required' using errcode='22023'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  if p_offer_code is not null and char_length(p_offer_code) > 64 then raise exception 'invalid offer code' using errcode='22023'; end if;
  offer_code := nullif(upper(btrim(p_offer_code)), '');
  perform customer_lifecycle_private.lock_account(caller);
  select * into b from public.businesses where slug=p_business_slug for share;
  if not found then raise exception 'business unavailable' using errcode='22023'; end if;
  -- Read-only gate: left/pending relationships refuse checkout. A completed leave must
  -- retain its left marker; replays and pricing rejections must never enroll a customer.
  if exists(select 1 from public.customer_businesses where customer_id=caller and business_id=b.id and state='left') then
    raise exception 'join this business before checkout' using errcode='PT403', detail='BUSINESS_JOIN_REQUIRED';
  end if;
  if exists(select 1 from public.customer_businesses where customer_id=caller and business_id=b.id and state='leave_pending') then
    raise exception 'business lifecycle pending' using errcode='PT409', detail='BUSINESS_LIFECYCLE_PENDING';
  end if;
  select n.nspname into strict crypto_schema from pg_catalog.pg_extension e
    join pg_catalog.pg_namespace n on n.oid=e.extnamespace where e.extname='pgcrypto';
  -- The digest covers address_id/address_version inside p_delivery and the offer code. The code key is added only
  -- when a code is sent, so a request without one hashes exactly as it did before offers.
  execute format('select pg_catalog.encode(%I.digest($1, ''sha256''), ''hex'')', crypto_schema)
    into request_digest using (jsonb_build_object('business',p_business_slug,'items',p_items,'delivery',p_delivery,'location',p_location,'accepted_pricing',p_accepted_pricing)
      || case when offer_code is null then '{}'::jsonb else jsonb_build_object('offer_code',offer_code) end)::text;
  -- Serialize even simultaneous first attempts before checking the unique key.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(caller::text || ':' || b.id::text || ':' || p_idempotency_key::text, 0));
  -- Replays come first: a retry returns the original order even if the saved
  -- address was edited or deleted afterwards, and even if its offer has since ended or been used up.
  select * into existing from public.orders where customer_id=caller and business_id=b.id and idempotency_key=p_idempotency_key;
  if found then
    if existing.request_hash <> request_digest then raise exception 'idempotency key reused with different request' using errcode='22023'; end if;
    return jsonb_build_object('outcome','placed','id',existing.id,'order_number',existing.order_number,'business_id',existing.business_id,'status',existing.status,'version',existing.version,'subtotal_paise',existing.subtotal_paise,'delivery_fee_paise',existing.delivery_fee_paise,'discount_paise',existing.discount_paise,
      'offer',case when existing.offer_id is null then null else jsonb_build_object('id',existing.offer_id,'name',existing.offer_name,'code',existing.offer_code,'kind',existing.offer_kind) end,
      'total_paise',existing.total_paise,'created_at',existing.created_at)
      || case when existing.dish_discount_paise > 0 then jsonb_build_object('dish_discount_paise',existing.dish_discount_paise) else '{}'::jsonb end;
  end if;
  select * into rejected from public.checkout_pricing_rejections where customer_id=caller and business_id=b.id and idempotency_key=p_idempotency_key;
  if found then
    if rejected.request_hash <> request_digest then raise exception 'idempotency key reused with different request' using errcode='22023'; end if;
    if rejected.offer_reason is not null then
      return jsonb_build_object('outcome','offer_changed','reason',rejected.offer_reason,'pricing',rejected.pricing)
        || case when rejected.offer_retry_after is null then '{}'::jsonb else jsonb_build_object('retry_after_seconds',rejected.offer_retry_after) end;
    end if;
    return jsonb_build_object('outcome','pricing_changed','pricing',rejected.pricing);
  end if;
  if not b.accepting_orders then
    -- PT409: PostgREST answers HTTP 409 rather than a server error.
    raise exception 'restaurant is not accepting orders' using errcode='PT409';
  end if;
  if jsonb_typeof(p_delivery) is distinct from 'object' or
     coalesce(length(trim(p_delivery->>'name')),0) not between 1 and 120 or
     (coalesce(char_length(p_delivery->>'phone'),0) not between 1 and 40 or coalesce(p_delivery->>'phone', '') !~ '^[[:space:]]*\+?[0-9[:space:]().-]+$' or coalesce(pg_catalog.regexp_replace(p_delivery->>'phone', '[[:space:]().-]', '', 'g'), '') !~ '^(\+91|91|0)?[6-9][0-9]{9}$') or
     not (p_delivery ? 'address_id') or p_delivery ? 'address_line' or
     coalesce(p_delivery->>'address_id','') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' or
     coalesce(p_delivery->>'address_version','') !~ '^[1-9][0-9]{0,8}$' then
    raise exception 'invalid delivery details' using errcode='22023';
  end if;
  -- Offer locks come after the checkout key and before every address/menu/order row (see the lock order above).
  locked := offers_private.lock_offers(b.id, caller, offer_code);
  -- Ownership is explicit: this function bypasses RLS. Lock the row so the
  -- snapshot below is exactly the version the customer reviewed.
  select * into addr from public.customer_addresses
    where id=(p_delivery->>'address_id')::uuid and customer_id=caller for share;
  if not found or addr.version <> (p_delivery->>'address_version')::integer then
    -- PT412: HTTP 412, the reviewed address is gone or changed; reload it.
    raise exception 'saved address changed' using errcode='PT412';
  end if;
  if not b.ordering_enabled or b.service_area is null or b.service_area_verified_at is null
     or nullif(trim(b.service_area_source), '') is null or nullif(trim(b.service_area_version), '') is null then
    raise exception 'delivery unavailable' using errcode='22023';
  end if;
  select n.nspname into strict spatial_schema from pg_catalog.pg_extension e
    join pg_catalog.pg_namespace n on n.oid=e.extnamespace where e.extname='postgis';
  execute format('select %1$I.st_covers($1::%1$I.geography, %1$I.st_setsrid(%1$I.st_makepoint($2,$3),4326)::%1$I.geography)', spatial_schema)
    into covered using b.service_area, addr.longitude, addr.latitude;
  if not coalesce(covered,false) then raise exception 'delivery unavailable' using errcode='22023'; end if;
  -- Kitchen-to-pin distance for the owners' queue card; unknown when no kitchen point is set.
  if b.kitchen_location is not null then
    execute format('select %1$I.st_distance($1::%1$I.geography, %1$I.st_setsrid(%1$I.st_makepoint($2,$3),4326)::%1$I.geography)', spatial_schema)
      into kitchen_distance using b.kitchen_location, addr.longitude, addr.latitude;
  end if;
  -- The phone fix never blocks an order: anything missing, malformed, coarser
  -- than 150 m, old or in the future just leaves the distance unknown. It is
  -- the customer's own claim, so owners treat it as a hint, never as proof.
  begin
    if jsonb_typeof(p_location) = 'object' then
      phone_lat := (p_location->>'latitude')::double precision;
      phone_lon := (p_location->>'longitude')::double precision;
      phone_at := (p_location->>'captured_at')::timestamptz;
      if phone_lat between -90 and 90 and phone_lon between -180 and 180
         and (p_location->>'accuracy')::double precision between 0 and 150
         and phone_at between clock_timestamp() - interval '10 minutes' and clock_timestamp() + interval '30 seconds' then
        execute format('select %1$I.st_distance(%1$I.st_setsrid(%1$I.st_makepoint($1,$2),4326)::%1$I.geography, %1$I.st_setsrid(%1$I.st_makepoint($3,$4),4326)::%1$I.geography)', spatial_schema)
          into phone_distance using phone_lon, phone_lat, addr.longitude, addr.latitude;
      end if;
    end if;
  exception when others then phone_distance := null;
  end;
  select * into priced from offers_private.price_items(b.id, p_items, true);
  -- Dish special prices first, over the offers locked above (one clock reading, also used to explain a dropped dish offer below). The
  -- subtotal is the EFFECTIVE one (after special prices); order-level offers see only the ELIGIBLE subtotal (lines with no dish offer).
  dish_now := pg_catalog.clock_timestamp();
  select * into dish from offers_private.apply_dish_offers(b.id, caller, priced.lines, dish_now, locked);
  subtotal := dish.effective_subtotal;
  resolution := offers_private.resolve(b.id, caller, offer_code, dish.eligible_subtotal, b.delivery_fee_paise, locked);
  if resolution->'error' <> 'null'::jsonb then
    -- The code no longer applies. Never drop it silently: refuse with the reason and the cart priced without it,
    -- which is exactly what a retry without the code will compute. (resolve returned, so its attempt log commits.)
    code_error := resolution->'error';
    resolution := offers_private.resolve(b.id, caller, null, dish.eligible_subtotal, b.delivery_fee_paise, null);
  end if;
  discount := (resolution->>'discount_paise')::bigint;
  offer := resolution->'offer';
  total := subtotal + b.delivery_fee_paise - discount;
  quote := offers_private.build_quote(b.delivery_fee_paise, b.min_order_paise, subtotal, dish.lines, resolution)
    || case when dish.dish_discount > 0 then jsonb_build_object('dish_discount_paise', dish.dish_discount) else '{}'::jsonb end;
  if total > 2147483647 then raise exception 'invalid order total' using errcode='22023'; end if;
  if code_error is not null or p_accepted_pricing is distinct from quote then
    -- A changed quote creates no order. Replaying its key remains a rejection,
    -- even if menu prices later return to the previously accepted values.
    change_reason := code_error->>'reason';
    if change_reason is null and jsonb_typeof(p_accepted_pricing->'offer') = 'object'
       and (jsonb_typeof(offer) is distinct from 'object' or offer->>'id' is distinct from p_accepted_pricing->'offer'->>'id') then
      -- The quoted offer is gone: say why when it still exists, otherwise that it changed. The id is client data,
      -- so a malformed one is simply "changed" (never a cast error).
      if p_accepted_pricing->'offer'->>'id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
        select e.reason into previous_reason from public.offers o
          cross join lateral offers_private.evaluate(o, caller, dish.eligible_subtotal, b.delivery_fee_paise, clock_timestamp()) e
          where o.id = (p_accepted_pricing->'offer'->>'id')::uuid and o.business_id = b.id;
      end if;
      change_reason := coalesce(previous_reason, 'changed');
    end if;
    -- A dish offer the customer accepted on a line that no longer has it: say why when it still exists and no longer applies (for example
    -- outside_window), "changed" when it is gone or the id is not one of this restaurant's dish offers. A dish offer that still applies but
    -- lost the line (the menu price moved, or a better offer now wins) is a price change only, so it stays pricing_changed. The ids are
    -- client data, so a malformed one is "changed", never a cast error; only the first 20 accepted lines are looked at.
    if change_reason is null and jsonb_typeof(p_accepted_pricing->'lines') = 'array' then
      for dish_acc in select t.value from jsonb_array_elements(p_accepted_pricing->'lines') with ordinality t(value, n) where t.n <= 20 order by t.n loop
        if jsonb_typeof(dish_acc) = 'object' and jsonb_typeof(dish_acc->'dish_offer') = 'object' then
          dish_id := dish_acc->'dish_offer'->>'id';
          select l->'dish_offer'->>'id' into dish_have from jsonb_array_elements(dish.lines) l where l->>'menu_item_id' is not distinct from dish_acc->>'menu_item_id' limit 1;
          if dish_id is distinct from dish_have then
            dish_found := false; dish_reason := null;
            if dish_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
              select true, e.reason into dish_found, dish_reason from public.offers o
                cross join lateral offers_private.evaluate(o, caller, null, null, dish_now) e
                where o.id = dish_id::uuid and o.business_id = b.id and o.kind = 'dish_price';
              dish_found := coalesce(dish_found, false);
            end if;
            if not dish_found then change_reason := 'changed'; exit; end if;
            if dish_reason is not null then change_reason := dish_reason; exit; end if;
          end if;
        end if;
      end loop;
    end if;
    if change_reason = 'rate_limited' then retry_after := (code_error->>'retry_after_seconds')::integer; end if;
    insert into public.checkout_pricing_rejections(customer_id,business_id,idempotency_key,request_hash,pricing,offer_reason,offer_retry_after)
      values(caller,b.id,p_idempotency_key,request_digest,quote,change_reason,retry_after);
    if change_reason is not null then
      return jsonb_build_object('outcome','offer_changed','reason',change_reason,'pricing',quote)
        || case when retry_after is null then '{}'::jsonb else jsonb_build_object('retry_after_seconds',retry_after) end;
    end if;
    return jsonb_build_object('outcome','pricing_changed','pricing',quote);
  end if;
  if subtotal < b.min_order_paise or total > 2147483647 then raise exception 'invalid order total' using errcode='22023'; end if;
  -- Enroll only when creating a new order, after all normal-return replay/rejection paths.
  -- Still under the account lock; failure of the order transaction rolls this back too.
  insert into public.customer_businesses(customer_id,business_id) values(caller,b.id) on conflict do nothing;
  insert into public.orders(id,business_id,customer_id,customer_name,customer_phone,delivery_address_line,latitude,longitude,
    address_label,address_custom_label,address_house,address_street_area,address_landmark,address_location_source,
    saved_address_id,saved_address_version,placed_from_distance_m,kitchen_distance_m,subtotal_paise,delivery_fee_paise,discount_paise,total_paise,dish_discount_paise,
    offer_id,offer_name,offer_code,offer_kind,idempotency_key,request_hash,created_at)
  values(order_id,b.id,caller,trim(p_delivery->>'name'),'+91' || pg_catalog.right(pg_catalog.regexp_replace(p_delivery->>'phone', '[[:space:]().-]', '', 'g'), 10),
    concat_ws(', ',addr.house,addr.street_area,addr.landmark),addr.latitude,addr.longitude,
    addr.label,addr.custom_label,addr.house,addr.street_area,addr.landmark,addr.location_source,
    addr.id,addr.version,round(phone_distance)::integer,round(kitchen_distance)::integer,subtotal::integer,b.delivery_fee_paise,discount::integer,total::integer,dish.dish_discount::integer,
    (offer->>'id')::uuid,offer->>'name',offer->>'code',offer->>'kind',p_idempotency_key,request_digest,pg_catalog.clock_timestamp())
  returning * into existing;
  if jsonb_typeof(offer) = 'object' then
    insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id,scope,discount_paise) values(existing.offer_id,existing.id,caller,b.id,'order',existing.discount_paise);
  end if;
  -- One redemption per distinct dish offer used (its share of the dish discount), so every dish offer's limits count this order once.
  insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id,scope,discount_paise)
    select (l->'dish_offer'->>'id')::uuid,existing.id,caller,b.id,'dish',sum((l->>'dish_discount_paise')::integer)
    from jsonb_array_elements(dish.lines) l where l ? 'dish_offer' group by 1;
  for item in select value from jsonb_array_elements(p_items) loop
    select * into strict menu from public.menu_items where id=(item->>'menu_item_id')::uuid;
    qty := (item->>'quantity')::integer;
    select l into dish_line from jsonb_array_elements(dish.lines) l where l->>'menu_item_id' = menu.id::text;
    insert into public.order_items(order_id,menu_item_id,name,unit_price_paise,quantity,line_total_paise,diet,
        dish_discount_paise,dish_offer_id,dish_offer_name,dish_offer_kind,dish_offer_price_paise)
      values(order_id,menu.id,menu.name,menu.price_paise,qty,menu.price_paise::bigint*qty-coalesce((dish_line->>'dish_discount_paise')::integer,0),menu.diet,
        coalesce((dish_line->>'dish_discount_paise')::integer,0),(dish_line->'dish_offer'->>'id')::uuid,dish_line->'dish_offer'->>'name',
        dish_line->'dish_offer'->>'kind',(dish_line->'dish_offer'->>'price_paise')::integer);
  end loop;
  insert into public.order_status_history(order_id,status,changed_by) values(order_id,'placed',caller);
  return jsonb_build_object('outcome','placed','id',existing.id,'order_number',existing.order_number,'business_id',existing.business_id,'status',existing.status,'version',existing.version,'subtotal_paise',existing.subtotal_paise,'delivery_fee_paise',existing.delivery_fee_paise,'discount_paise',existing.discount_paise,
    'offer',case when existing.offer_id is null then null else jsonb_build_object('id',existing.offer_id,'name',existing.offer_name,'code',existing.offer_code,'kind',existing.offer_kind) end,
    'total_paise',existing.total_paise,'created_at',existing.created_at)
      || case when existing.dish_discount_paise > 0 then jsonb_build_object('dish_discount_paise',existing.dish_discount_paise) else '{}'::jsonb end;
end $$;
-- Grants. Default privileges grant EXECUTE broadly: revoke everything on the new functions, then grant explicitly. The replaced functions
-- (evaluate, lock_offers, resolve, quote_order, place_order, guard_offer, offer_usage_stats) keep the privileges they already have.
revoke all on function
  offers_private.apply_dish_offers(uuid, uuid, jsonb, timestamptz, uuid[]),
  offers_private.list_active_dish_offers(text), public.list_active_dish_offers(text),
  offers_private.save_offer_dishes(uuid, integer, jsonb), public.save_offer_dishes(uuid, integer, jsonb)
  from public, anon, authenticated, service_role;
-- Signed-out visitors may list active dish offers.
grant execute on function offers_private.list_active_dish_offers(text), public.list_active_dish_offers(text) to anon, authenticated;
-- Owners (each function checks the caller itself).
grant execute on function offers_private.save_offer_dishes(uuid, integer, jsonb), public.save_offer_dishes(uuid, integer, jsonb) to authenticated;
