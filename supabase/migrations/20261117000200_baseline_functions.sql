-- Baseline part 3 of 6: functions (issue #368).
--
-- Functions and trigger functions, in an order in which each one can be created (SQL functions are validated when created).
--
-- Generated from supabase/migrations/20261117000000_baseline.sql
-- at commit a27e17047e7e57f0c88bc30b1634573523a24714.
-- Do not edit: once the baseline is frozen, later schema changes are forward-only migrations
-- (docs/RELEASE.md, "Migration policy"). Parts apply in file-name order, one transaction each:
--   1 extensions, schemas, types   2 tables and keys   3 functions   4 constraints, indexes, triggers, RLS, policies, publication
--   5 grants and revokes           6 seed data

-- Functions ---------------------------------------------------------------------------------------
CREATE FUNCTION customer_lifecycle_private.clear_account_active_data(caller uuid, cutoff timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  -- Device tokens (every audience): lock in id order, keep completed push audit rows with the token reference removed, drop
  -- pending jobs with their tokens (same order as leave_business).
  perform d.id from public.device_tokens d where d.user_id = caller order by d.id for update;
  update public.notification_outbox q set device_token_id = null from public.device_tokens d
    where q.device_token_id = d.id and q.completed_at is not null and d.user_id = caller;
  delete from public.notification_outbox q using public.device_tokens d where q.device_token_id = d.id and q.completed_at is null and d.user_id = caller;
  delete from public.device_tokens where user_id = caller;

  delete from public.customer_addresses where customer_id = caller;
  delete from public.profiles where user_id = caller;
  delete from public.customer_businesses where customer_id = caller;
  delete from customer_lifecycle_private.leave_requests where customer_id = caller;
  delete from offers_private.code_attempts where customer_id = caller;
  delete from public.checkout_pricing_rejections where customer_id = caller;

end $$;

CREATE FUNCTION customer_lifecycle_private.join_business(p_business_slug text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); session uuid; business uuid; relationship public.customer_businesses%rowtype;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform 1 from auth.users where id=caller for key share;
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
  begin session := (auth.jwt()->>'session_id')::uuid;
  exception when invalid_text_representation then raise exception 'invalid session' using errcode='42501'; end;
  if session is null then raise exception 'invalid session' using errcode='42501'; end if;
  perform 1 from auth.sessions where id=session and user_id=caller
    and (not_after is null or not_after > clock_timestamp()) for share;
  if not found then raise exception 'invalid session' using errcode='42501'; end if;
  perform customer_lifecycle_private.lock_account(caller);
  select id into business from public.businesses where slug=p_business_slug;
  if not found then raise exception 'business unavailable' using errcode='22023', detail='INVALID_BUSINESS'; end if;
  select * into relationship from public.customer_businesses where customer_id=caller and business_id=business;
  if found and relationship.state = 'leave_pending' then
    raise exception 'business lifecycle pending' using errcode='PT409', detail='BUSINESS_LIFECYCLE_PENDING';
  end if;
  if not found then
    insert into public.customer_businesses(customer_id,business_id) values(caller,business) returning * into relationship;
  elsif relationship.state = 'left' then
    update public.customer_businesses set state='active',generation=gen_random_uuid(),joined_at=clock_timestamp()
      where customer_id=caller and business_id=business returning * into relationship;
  end if;
  return jsonb_build_object('customer_id',caller,'business_id',business,'generation',relationship.generation,
    'joined_at',relationship.joined_at,'state',relationship.state);
end $$;

CREATE FUNCTION customer_lifecycle_private.leave_business(p_business_slug text, p_request_id uuid, p_generation uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid:=auth.uid(); session uuid; business uuid; relationship public.customer_businesses%rowtype;
  request customer_lifecycle_private.leave_requests%rowtype; cutoff timestamptz;
begin
  perform 1 from auth.users where id=caller for key share;
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
  begin session:=(auth.jwt()->>'session_id')::uuid;
  exception when invalid_text_representation then raise exception 'invalid session' using errcode='42501'; end;
  if session is null then raise exception 'invalid session' using errcode='42501'; end if;
  perform 1 from auth.sessions where id=session and user_id=caller and (not_after is null or not_after>clock_timestamp()) for share;
  if not found then raise exception 'invalid session' using errcode='42501'; end if;
  if p_request_id is null or p_generation is null then raise exception 'request and generation required' using errcode='22023',detail='INVALID_LEAVE_REQUEST'; end if;
  perform customer_lifecycle_private.lock_account(caller);
  select id into business from public.businesses where slug=p_business_slug for share;
  if not found then raise exception 'business unavailable' using errcode='22023',detail='INVALID_BUSINESS'; end if;
  select * into request from customer_lifecycle_private.leave_requests where customer_id=caller and request_id=p_request_id;
  if found then
    if request.business_id<>business or request.generation<>p_generation then
      raise exception 'request identity conflict' using errcode='PT409',detail='LEAVE_REQUEST_CONFLICT';
    end if;
  else
    select * into relationship from public.customer_businesses where customer_id=caller and business_id=business;
    if not found or relationship.generation<>p_generation or relationship.state='left' then
      raise exception 'relationship changed' using errcode='PT409',detail='STALE_RELATIONSHIP';
    end if;
    if relationship.state='leave_pending' then raise exception 'leave pending' using errcode='PT409',detail='BUSINESS_LIFECYCLE_PENDING'; end if;
    if not exists(select 1 from public.customer_businesses where customer_id=caller and business_id<>business and state='active') then
      raise exception 'last restaurant' using errcode='PT409',detail='LAST_BUSINESS';
    end if;
    if exists(select 1 from public.orders where customer_id=caller and business_id=business and status not in ('delivered','cancelled')) then
      raise exception 'finish active orders' using errcode='PT409',detail='ACTIVE_ORDERS';
    end if;
    -- clock_timestamp after serialization is the cutoff for the tokens removed below.
    cutoff:=clock_timestamp();
    update public.customer_businesses set state='leave_pending' where customer_id=caller and business_id=business;
    -- All token removers lock token rows before jobs (including dispatcher unregistered and
    -- cross-user token rotation). Stable order avoids cycles when removing several tokens.
    perform d.id from public.device_tokens d where d.user_id=caller and d.business_id=business
      and d.audience='customer' and d.created_at<=cutoff order by d.id for update;
    -- Preserve completed push audit, but invalidate every pending job/lease with the removed token.
    update public.notification_outbox q set device_token_id=null from public.device_tokens d
      where q.device_token_id=d.id and q.completed_at is not null and d.user_id=caller
        and d.business_id=business and d.audience='customer' and d.created_at<=cutoff;
    delete from public.notification_outbox q using public.device_tokens d
      where q.device_token_id=d.id and q.completed_at is null and d.user_id=caller
        and d.business_id=business and d.audience='customer' and d.created_at<=cutoff;
    delete from public.device_tokens where user_id=caller and business_id=business and audience='customer' and created_at<=cutoff;
    -- Never delete: absence means never linked to auto-enrollment. Keep the generation tombstone.
    update public.customer_businesses set state='left' where customer_id=caller and business_id=business;
    insert into customer_lifecycle_private.leave_requests(customer_id,request_id,business_id,generation,started_at,completed_at)
      values(caller,p_request_id,business,p_generation,cutoff,clock_timestamp()) returning * into request;
  end if;
  return jsonb_build_object('customer_id',caller,'business_id',business,'request_id',request.request_id,
    'generation',request.generation,'started_at',request.started_at,'completed_at',request.completed_at,'state','left');
end $$;

CREATE FUNCTION customer_lifecycle_private.lock_account(p_customer uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare account_state text;
begin
  perform 1 from auth.users where id=p_customer for key share;
  if not found then
    raise exception 'authentication required' using errcode='42501';
  end if;
  insert into customer_lifecycle_private.accounts(customer_id) values(p_customer) on conflict do nothing;
  select state into account_state from customer_lifecycle_private.accounts where customer_id=p_customer for update;
  if account_state <> 'active' then
    raise exception 'account lifecycle pending' using errcode='PT409', detail='ACCOUNT_LIFECYCLE_PENDING';
  end if;
end $$;

CREATE FUNCTION customer_lifecycle_private.order_snapshot_retention() RETURNS interval
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select order_snapshot_retention from customer_lifecycle_private.retention_settings where singleton
$$;

CREATE FUNCTION customer_lifecycle_private.request_account_deletion() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); account_state text; requested timestamptz; cutoff timestamptz; owned uuid[];
begin
  -- users KEY SHARE and sessions SHARE first (refuses a missing, expired or foreign session with INVALID_SESSION).
  perform customer_lifecycle_private.require_active_session(caller);
  insert into customer_lifecycle_private.accounts(customer_id) values (caller) on conflict do nothing;
  select state, deletion_requested_at into account_state, requested
    from customer_lifecycle_private.accounts where customer_id = caller for update;
  if account_state = 'deletion_pending' then
    perform customer_lifecycle_private.clear_account_active_data(caller, clock_timestamp());
    return jsonb_build_object('customer_id', caller, 'state', 'deletion_pending', 'requested_at', coalesce(requested, clock_timestamp()));
  end if;

  -- Restaurants this account owns: lock each (ordered, so two owners deleting at once cannot deadlock) and require another
  -- owner whose own account is not already being deleted. The membership is removed below in this transaction, so the
  -- second of two simultaneous owner deletions waits here, then finds no other usable owner and is refused.
  select coalesce(array_agg(business_id order by business_id), array[]::uuid[]) into owned
    from public.business_memberships where user_id = caller and role = 'admin';
  perform 1 from public.businesses where id = any(owned) order by id for no key update;
  if exists (
    select 1 from unnest(owned) o(business_id) where not exists (
      select 1 from public.business_memberships m
      where m.business_id = o.business_id and m.role = 'admin' and m.user_id <> caller
        and not exists (select 1 from customer_lifecycle_private.accounts a where a.customer_id = m.user_id and a.state = 'deletion_pending'))) then
    raise exception 'add another owner first' using errcode = 'PT409', detail = 'ONLY_OWNER';
  end if;
  -- Terminal states are delivered and cancelled (transition_order). Checkout and transitions hold the accounts lock we hold.
  if exists (select 1 from public.orders where customer_id = caller and status not in ('delivered', 'cancelled')) then
    raise exception 'finish active orders' using errcode = 'PT409', detail = 'ACCOUNT_HAS_ACTIVE_ORDER';
  end if;

  cutoff := clock_timestamp();
  update customer_lifecycle_private.accounts set state = 'deletion_pending', deletion_requested_at = cutoff where customer_id = caller;

  perform customer_lifecycle_private.clear_account_active_data(caller, cutoff);

  -- Owner leftovers: the membership, and the owner's name on past history ("Former owner").
  delete from public.business_memberships where user_id = caller;
  perform public.redact_owner_history_names(caller);
  update public.order_status_history set changed_by = null where changed_by = caller;
  update public.accepting_orders_changes set changed_by = null where changed_by = caller;

  -- Orders and offer uses stay for the restaurants, unlinked. The trigger stamps customer_deleted_at (the retention clock).
  update public.offer_redemptions set customer_id = null where customer_id = caller;
  update public.orders set customer_id = null where customer_id = caller;

  return jsonb_build_object('customer_id', caller, 'state', 'deletion_pending', 'requested_at', cutoff);
end $$;

CREATE FUNCTION customer_lifecycle_private.require_active_session(p_caller uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare session uuid;
begin
  if p_caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  -- Users first: serializes with Auth account deletion cascading through sessions.
  perform 1 from auth.users where id=p_caller for key share;
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
  begin session := (auth.jwt()->>'session_id')::uuid;
  exception when others then
    raise exception 'invalid session' using errcode='42501', detail='INVALID_SESSION';
  end;
  if session is null then raise exception 'invalid session' using errcode='42501', detail='INVALID_SESSION'; end if;
  perform 1 from auth.sessions where id=session and user_id=p_caller
    and (not_after is null or not_after > clock_timestamp()) for share;
  if not found then raise exception 'invalid session' using errcode='42501', detail='INVALID_SESSION'; end if;
end $$;

CREATE FUNCTION customer_lifecycle_private.stamp_customer_deleted() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if old.customer_id is not null and new.customer_id is null and new.customer_deleted_at is null then
    new.customer_deleted_at := clock_timestamp();
  end if;
  return new;
end $$;

CREATE FUNCTION menu_photo_private.track_photo() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare candidate public.menu_photo_jobs;
begin
  if tg_op <> 'DELETE' and new.image_url is not null and
     (tg_op = 'INSERT' or new.image_url is distinct from old.image_url or new.id is distinct from old.id) then
    select * into candidate from public.menu_photo_jobs j
    where j.business_id = new.business_id and j.item_id = new.id
      and new.image_url = j.business_id::text || '/' || j.item_id::text || '/' || j.id::text || '/card.webp'
      and j.state = 'pending' and j.due_at > now() for update;
    if not found then raise exception 'Photo must be a validated reservation for this dish' using errcode='42501'; end if;
  end if;
  if tg_op <> 'INSERT' and old.image_url is not null and
     (tg_op = 'DELETE' or old.image_url is distinct from new.image_url) then
    update public.menu_photo_jobs j set state='cleanup', due_at=now(), lease=null
    where j.business_id=old.business_id and j.item_id=old.id
      and old.image_url=j.business_id::text || '/' || j.item_id::text || '/' || j.id::text || '/card.webp'
      and state='attached';
  end if;
  if tg_op='DELETE' then return old; else return new; end if;
end $$;

CREATE FUNCTION offers_private.apply_dish_offers(p_business uuid, p_customer uuid, p_lines jsonb, p_now timestamp with time zone, p_allowed uuid[]) RETURNS TABLE(lines jsonb, effective_subtotal bigint, eligible_subtotal bigint, dish_discount bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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

CREATE FUNCTION offers_private.build_quote(p_fee integer, p_min integer, p_subtotal bigint, p_lines jsonb, p_resolution jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select jsonb_build_object('lines', p_lines, 'delivery_fee_paise', p_fee, 'min_order_paise', p_min, 'subtotal_paise', p_subtotal,
    'total_paise', p_subtotal + p_fee - (p_resolution->>'discount_paise')::bigint)
    || case when p_resolution->'offer' = 'null'::jsonb then '{}'::jsonb
       else jsonb_build_object('discount_paise', (p_resolution->>'discount_paise')::bigint, 'offer', p_resolution->'offer') end
$$;

CREATE FUNCTION offers_private.check_offer_code(p_business_slug text, p_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); b uuid; r jsonb; o public.offers%rowtype;
begin
  if caller is null then raise exception 'authentication required' using errcode = '42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  if p_code is null or char_length(p_code) > 64 then raise exception 'invalid offer code' using errcode = '22023'; end if;
  select id into b from public.businesses where slug = p_business_slug;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  r := offers_private.resolve(b, caller, p_code, null, null, null);
  if r->'error' <> 'null'::jsonb then
    return jsonb_build_object('applies', false, 'reason', r->'error'->>'reason', 'retry_after_seconds', r->'error'->'retry_after_seconds', 'offer', null);
  end if;
  select * into strict o from public.offers where id = (r->'offer'->>'id')::uuid;
  return jsonb_build_object('applies', true, 'reason', null, 'retry_after_seconds', null, 'offer', jsonb_build_object(
    'id', o.id, 'name', o.name, 'kind', o.kind, 'value', o.value, 'max_discount_paise', o.max_discount_paise,
    'min_order_paise', o.min_order_paise, 'first_order_only', o.first_order_only));
end $$;

CREATE FUNCTION offers_private.enforce_order_budget() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  perform customer_lifecycle_private.lock_account(new.customer_id);
  if offers_private.order_budget_count(new.customer_id, new.business_id, pg_catalog.clock_timestamp()) >= offers_private.order_budget_limit() then
    raise exception 'order submission limit reached' using errcode = 'PT429', detail = 'ORDER_RATE_LIMITED';
  end if;
  return new;
end $$;

CREATE FUNCTION offers_private.evaluate(o public.offers, p_customer uuid, p_subtotal bigint, p_fee bigint, p_now timestamp with time zone) RETURNS TABLE(reason text, discount bigint, shortfall bigint)
    LANGUAGE plpgsql STABLE
    SET search_path TO ''
    AS $$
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

CREATE FUNCTION offers_private.guard_offer() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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

CREATE FUNCTION offers_private.list_active_dish_offers(p_business_slug text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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

CREATE FUNCTION offers_private.list_active_offers(p_business_slug text) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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

CREATE FUNCTION offers_private.lock_offers(p_business uuid, p_customer uuid, p_code text) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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

CREATE FUNCTION offers_private.order_budget_count(p_customer_id uuid, p_business_id uuid, p_now timestamp with time zone) RETURNS bigint
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select count(*) from public.orders o
  where o.customer_id = p_customer_id and o.business_id = p_business_id
    and o.created_at > greatest(p_now - interval '1 hour', (
      select r.reset_at from offers_private.order_budget_resets r
      where r.customer_id = p_customer_id and r.business_id = p_business_id
    ))
$$;

CREATE FUNCTION offers_private.order_budget_limit() RETURNS integer
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select 50
$$;

CREATE FUNCTION offers_private.owner_order_budget(p_business_slug text, p_customer_phone text, p_reset boolean) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  caller uuid := auth.uid(); business uuid; digits text; dialed text; customer uuid;
  before_state jsonb; after_state jsonb; window_end timestamptz;
begin
  -- users KEY SHARE, then sessions SHARE: INVALID_SESSION for a missing, expired or foreign session.
  perform customer_lifecycle_private.require_active_session(caller);
  -- Cheap unlocked screen. Every owner state that may not use this (not an owner, another restaurant, an unknown slug, an account pending
  -- deletion) is refused here, identically and before any rate limit, lock or customer lookup.
  select b.id into business from public.businesses b join public.business_memberships m
    on m.business_id = b.id and m.user_id = caller and m.role = 'admin' where b.slug = p_business_slug;
  if business is null or not owner_membership_private.is_usable_owner(business, caller) then
    raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED';
  end if;
  if p_reset is null or p_customer_phone is null or char_length(p_customer_phone) > 32 then
    raise exception 'invalid phone' using errcode = '22023', detail = 'INVALID_PHONE';
  end if;
  digits := regexp_replace(p_customer_phone, '[ ()-]', '', 'g');
  if digits !~ '^(\+?91|0)?[6-9][0-9]{9}$' then raise exception 'invalid phone' using errcode = '22023', detail = 'INVALID_PHONE'; end if;
  dialed := '91' || right(digits, 10);

  -- 30 lookups per owner per hour, found or not. Serialized per owner so parallel calls cannot all pass the limit.
  perform pg_advisory_xact_lock(hashtextextended('owner-budget:actor:' || caller::text, 0));
  delete from offers_private.owner_budget_attempts where actor_id = caller and created_at < clock_timestamp() - interval '1 day';
  if (select count(*) from offers_private.owner_budget_attempts a
      where a.actor_id = caller and a.created_at > clock_timestamp() - interval '1 hour') >= 30 then
    raise exception 'too many lookups' using errcode = 'PT429', detail = 'RATE_LIMITED';
  end if;
  insert into offers_private.owner_budget_attempts(actor_id, business_id) values (caller, business);

  -- Candidate: a linked customer of THIS restaurant (Auth stores the phone without the plus). Nothing from this read is returned
  -- until the owner has been re-checked under the locks below.
  select u.id into customer from auth.users u
    join public.customer_businesses cb on cb.customer_id = u.id and cb.business_id = business and cb.state = 'active'
    where u.phone in (dialed, '+' || dialed)
      and not exists (select 1 from customer_lifecycle_private.accounts a where a.customer_id = u.id and a.state <> 'active');

  -- Locks, in checkout's order: the customer's account first (reset only; the account lock cannot come after the membership lock,
  -- because request_account_deletion of an owner who is also this customer takes accounts and then memberships), then the business,
  -- then the caller's membership. An account that changed state meanwhile is simply "not found".
  if p_reset and customer is not null then
    begin perform customer_lifecycle_private.lock_account(customer);
    exception when sqlstate 'PT409' or sqlstate '42501' then customer := null; end;
  end if;
  perform 1 from public.businesses where id = business for key share;
  -- The owner is judged under the lock BEFORE any answer, found or not: an owner removed or pending deletion while we waited gets the
  -- same refusal for every number, so the answer never depends on who is a customer.
  perform 1 from public.business_memberships m where m.business_id = business and m.user_id = caller and m.role = 'admin' for share;
  if not found or not owner_membership_private.is_usable_owner(business, caller) then
    raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED';
  end if;
  if customer is null then return jsonb_build_object('found', false); end if;
  perform 1 from public.customer_businesses cb where cb.customer_id = customer and cb.business_id = business and cb.state = 'active';
  if not found then return jsonb_build_object('found', false); end if;

  before_state := public.manage_order_budget(p_business_slug, customer, false);
  if p_reset then
    after_state := public.manage_order_budget(p_business_slug, customer, true);
    insert into offers_private.owner_budget_audit(business_id, actor_id, customer_id, customer_phone_last4, used_before)
      values (business, caller, customer, right(dialed, 4), (before_state->>'used')::integer);
  else
    after_state := before_state;
  end if;

  -- When the oldest counted order leaves the one-hour window (null when nothing counts).
  select min(o.created_at) + interval '1 hour' into window_end from public.orders o
    where o.customer_id = customer and o.business_id = business
      and o.created_at > greatest(clock_timestamp() - interval '1 hour', coalesce(
        (select r.reset_at from offers_private.order_budget_resets r where r.customer_id = customer and r.business_id = business), '-infinity'::timestamptz));
  return jsonb_build_object('found', true, 'reset', p_reset, 'used', (after_state->>'used')::integer, 'limit', (after_state->>'limit')::integer,
    'window_resets_at', window_end, 'phone_last4', right(dialed, 4));
end $_$;

CREATE FUNCTION offers_private.place_order(p_business_slug text, p_items jsonb, p_delivery jsonb, p_location jsonb, p_idempotency_key uuid, p_accepted_pricing jsonb, p_offer_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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
end $_$;

CREATE FUNCTION offers_private.price_items(p_business uuid, p_items jsonb, p_lock boolean) RETURNS TABLE(subtotal bigint, lines jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare item jsonb; menu public.menu_items%rowtype; item_id uuid; qty integer; seen uuid[] := array[]::uuid[];
begin
  if exists (select 1 from public.businesses where id = p_business and is_demo) then
    raise exception 'demo restaurant cannot take orders' using errcode = '22023', detail = 'DEMO_RESTAURANT';
  end if;
  -- #253: outside the opening hours (India time). PT409 like the open/closed switch; the hint is the opening time.
  if not public.business_open_now(p_business) then
    raise exception 'restaurant is outside its opening hours' using errcode = 'PT409', detail = 'OUTSIDE_HOURS',
      hint = (select to_char(opens_at, 'HH24:MI') from public.businesses where id = p_business);
  end if;
  subtotal := 0; lines := '[]'::jsonb;
  if jsonb_typeof(p_items) is distinct from 'array' then raise exception 'invalid items' using errcode = '22023'; end if;
  if jsonb_array_length(p_items) not between 1 and 20 then raise exception 'invalid items' using errcode = '22023'; end if;
  for item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(item) is distinct from 'object' or coalesce(item->>'menu_item_id','') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' or
      coalesce(item->>'quantity','') !~ '^[1-9][0-9]?$' then raise exception 'invalid item' using errcode = '22023'; end if;
    item_id := (item->>'menu_item_id')::uuid; qty := (item->>'quantity')::integer;
    if qty > 10 or item_id = any(seen) then raise exception 'invalid item quantity or duplicate' using errcode = '22023'; end if;
    seen := array_append(seen, item_id);
    if p_lock then
      select * into menu from public.menu_items where id = item_id and business_id = p_business and available and not is_demo for share;
    else
      select * into menu from public.menu_items where id = item_id and business_id = p_business and available and not is_demo;
    end if;
    if not found then raise exception 'item unavailable' using errcode = '22023'; end if;
    subtotal := subtotal + menu.price_paise::bigint * qty;
    lines := lines || jsonb_build_array(jsonb_build_object('menu_item_id', menu.id, 'quantity', qty, 'unit_price_paise', menu.price_paise, 'line_total_paise', menu.price_paise::bigint * qty));
  end loop;
  return next;
end $_$;

CREATE FUNCTION offers_private.quote_order(p_business_slug text, p_items jsonb, p_offer_code text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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

CREATE FUNCTION offers_private.resolve(p_business uuid, p_customer uuid, p_code text, p_subtotal bigint, p_fee bigint, p_allowed uuid[]) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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
end $_$;

CREATE FUNCTION offers_private.save_offer_dishes(p_offer_id uuid, p_expected_version integer, p_dishes jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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
end $_$;

CREATE FUNCTION offers_private.window_open(o public.offers, p_now timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO ''
    AS $$
declare local_ts timestamp := p_now at time zone 'Asia/Kolkata'; t time; dow integer; prev integer;
begin
  if o.window_from is null then return true; end if;
  t := local_ts::time; dow := extract(isodow from local_ts)::integer; prev := case when dow = 1 then 7 else dow - 1 end;
  if o.window_from < o.window_to then
    return dow = any(o.window_days) and t >= o.window_from and t < o.window_to;
  end if;
  return (dow = any(o.window_days) and t >= o.window_from) or (prev = any(o.window_days) and t < o.window_to);
end $$;

CREATE FUNCTION owner_membership_private.complete_add_owner(p_business_slug text, p_actor_id uuid, p_user_id uuid, p_display_name text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare business uuid; actor_label text; account_state text; failed_constraint text; inserted boolean; last4 text;
begin
  if p_business_slug is null or p_actor_id is null or p_user_id is null then
    raise exception 'invalid request' using errcode = '22023', detail = 'INVALID_REQUEST';
  end if;
  perform 1 from auth.users where id = p_actor_id for key share;
  if not found then raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED'; end if;
  perform 1 from auth.users where id = p_user_id for key share;
  if not found then raise exception 'no such account' using errcode = 'PT404', detail = 'TARGET_NOT_FOUND'; end if;
  if p_actor_id <> p_user_id then
    insert into customer_lifecycle_private.accounts(customer_id) values (p_user_id) on conflict do nothing;
    select state into account_state from customer_lifecycle_private.accounts where customer_id = p_user_id for share;
    if account_state = 'deletion_pending' then
      raise exception 'account is being deleted' using errcode = 'PT409', detail = 'TARGET_PENDING_DELETION';
    end if;
  end if;

  select b.id into business from public.businesses b where b.slug = p_business_slug;
  if business is null then raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED'; end if;
  perform 1 from public.businesses where id = business for no key update;
  perform 1 from public.business_memberships where business_id = business and role = 'admin' order by user_id for update;
  -- Re-check the actor under the locks: removed, or pending deletion, since the caller-side precheck.
  select m.display_name into actor_label from public.business_memberships m where m.business_id = business and m.user_id = p_actor_id and m.role = 'admin';
  if actor_label is null or not owner_membership_private.is_usable_owner(business, p_actor_id) then
    raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED';
  end if;
  if p_display_name is null then raise exception 'invalid name' using errcode = '22023', detail = 'INVALID_DISPLAY_NAME'; end if;

  begin
    insert into public.business_memberships(business_id, user_id, role, display_name) values (business, p_user_id, 'admin', p_display_name)
      on conflict (business_id, user_id) do nothing returning true into inserted;
  exception when check_violation then
    get stacked diagnostics failed_constraint = constraint_name;
    if failed_constraint <> 'membership_display_name_valid' then raise; end if;
    raise exception 'invalid name' using errcode = '22023', detail = 'INVALID_DISPLAY_NAME';
  end;
  if coalesce(inserted, false) then
    last4 := owner_membership_private.phone_last4(p_user_id);
    insert into public.owner_membership_events(business_id, action, actor_id, actor_name, target_id, target_name, target_phone_last4)
      values (business, 'added', p_actor_id, actor_label, p_user_id, p_display_name, last4);
  end if;
  return jsonb_build_object('business_id', business, 'user_id', p_user_id, 'added', coalesce(inserted, false));
end $$;

CREATE FUNCTION owner_membership_private.is_usable_owner(p_business uuid, p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select exists (select 1 from public.business_memberships m
    where m.business_id = p_business and m.user_id = p_user and m.role = 'admin'
      and not exists (select 1 from customer_lifecycle_private.accounts a where a.customer_id = m.user_id and a.state = 'deletion_pending'))
$$;

CREATE FUNCTION owner_membership_private.has_other_usable_owner(p_business uuid, p_excluding uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select exists (select 1 from public.business_memberships m
    where m.business_id = p_business and m.role = 'admin' and m.user_id is distinct from p_excluding
      and owner_membership_private.is_usable_owner(p_business, m.user_id))
$$;

CREATE FUNCTION owner_membership_private.list_owner_events(p_business_slug text, p_limit integer) RETURNS TABLE(id bigint, action text, actor_name text, target_name text, target_phone_last4 text, created_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); business uuid;
begin
  if caller is null then raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED'; end if;
  perform session_rls_private.require_active_session();
  select b.id into business from public.businesses b join public.business_memberships c
    on c.business_id = b.id and c.user_id = caller and c.role = 'admin' where b.slug = p_business_slug;
  if business is null then raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED'; end if;
  return query select e.id, e.action, e.actor_name, e.target_name, e.target_phone_last4::text, e.created_at
    from public.owner_membership_events e where e.business_id = business
    order by e.created_at desc, e.id desc limit least(greatest(coalesce(p_limit, 50), 1), 100);
end $$;

CREATE FUNCTION owner_membership_private.list_owners(p_business_slug text) RETURNS TABLE(user_id uuid, display_name text, phone_last4 text, is_self boolean, added_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); business uuid;
begin
  if caller is null then raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED'; end if;
  perform session_rls_private.require_active_session();
  select b.id into business from public.businesses b join public.business_memberships c
    on c.business_id = b.id and c.user_id = caller and c.role = 'admin' where b.slug = p_business_slug;
  if business is null then raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED'; end if;
  return query select m.user_id, m.display_name, owner_membership_private.phone_last4(m.user_id), m.user_id = caller, m.created_at
    from public.business_memberships m where m.business_id = business and m.role = 'admin' order by m.created_at, m.user_id;
end $$;

CREATE FUNCTION owner_membership_private.phone_last4(p_user uuid) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select case when length(s.d) >= 4 then right(s.d, 4) end
  from (select regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g') d from auth.users u where u.id = p_user) s
$$;

CREATE FUNCTION owner_membership_private.prepare_add_owner(p_business_slug text, p_phone text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare caller uuid := auth.uid(); business uuid; digits text; normalised text;
begin
  perform customer_lifecycle_private.require_active_session(caller);
  select b.id into business from public.businesses b join public.business_memberships c
    on c.business_id = b.id and c.user_id = caller and c.role = 'admin' where b.slug = p_business_slug;
  if business is null or not owner_membership_private.is_usable_owner(business, caller) then
    raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED';
  end if;
  if p_phone is null or char_length(p_phone) > 32 then raise exception 'invalid phone' using errcode = '22023', detail = 'INVALID_PHONE'; end if;
  digits := regexp_replace(p_phone, '[ ()-]', '', 'g');
  if digits !~ '^(\+?91|0)?[6-9][0-9]{9}$' then raise exception 'invalid phone' using errcode = '22023', detail = 'INVALID_PHONE'; end if;
  normalised := '+91' || right(digits, 10);
  if exists (select 1 from public.business_memberships m join auth.users u on u.id = m.user_id
      where m.business_id = business and m.role = 'admin' and u.phone is not null and ltrim(u.phone, '+') = substr(normalised, 2)) then
    raise exception 'already an owner' using errcode = 'PT409', detail = 'ALREADY_OWNER';
  end if;
  -- Serialize the limit per owner and per restaurant (advisory locks are taken after every row lock this function takes).
  perform pg_advisory_xact_lock(hashtextextended('owner-add:actor:' || caller::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('owner-add:business:' || business::text, 0));
  delete from owner_membership_private.add_attempts where created_at < clock_timestamp() - interval '1 day';
  if (select count(*) from owner_membership_private.add_attempts a where a.actor_id = caller and a.created_at > clock_timestamp() - interval '1 hour') >= 10
     or (select count(*) from owner_membership_private.add_attempts a where a.business_id = business and a.created_at > clock_timestamp() - interval '1 hour') >= 30 then
    raise exception 'too many owner additions' using errcode = 'PT429', detail = 'RATE_LIMITED';
  end if;
  insert into owner_membership_private.add_attempts(actor_id, business_id) values (caller, business);
  return jsonb_build_object('business_id', business, 'actor_id', caller, 'phone', normalised);
end $_$;

CREATE FUNCTION owner_membership_private.remove_owner(p_business_slug text, p_user_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); business uuid; caller_name text; target public.business_memberships%rowtype; last4 text; removed_at timestamptz;
begin
  -- users KEY SHARE and sessions SHARE first (INVALID_SESSION for a missing, expired or foreign session).
  perform customer_lifecycle_private.require_active_session(caller);
  -- Cheap unlocked screen so a customer or another restaurant's owner never takes the business lock.
  select b.id into business from public.businesses b join public.business_memberships c
    on c.business_id = b.id and c.user_id = caller and c.role = 'admin' where b.slug = p_business_slug;
  if business is null then raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED'; end if;
  if p_user_id is null then raise exception 'target required' using errcode = '22023', detail = 'INVALID_TARGET'; end if;
  if p_user_id = caller then raise exception 'cannot remove yourself' using errcode = 'PT409', detail = 'CANNOT_REMOVE_SELF'; end if;

  perform 1 from public.businesses where id = business for no key update;
  perform 1 from public.business_memberships where business_id = business and role = 'admin' order by user_id for update;
  -- Everything below is judged under the locks: the caller may have been removed, or have deleted their account, while we waited.
  -- The caller needs only a membership here; the "leaves a usable owner" rule below is what protects the restaurant.
  select m.display_name into caller_name from public.business_memberships m
    where m.business_id = business and m.user_id = caller and m.role = 'admin';
  if caller_name is null then raise exception 'owner access required' using errcode = '42501', detail = 'OWNER_ACCESS_REQUIRED'; end if;
  select * into target from public.business_memberships m where m.business_id = business and m.user_id = p_user_id and m.role = 'admin';
  if not found then raise exception 'not an owner of this restaurant' using errcode = 'PT404', detail = 'TARGET_NOT_OWNER'; end if;
  if not owner_membership_private.has_other_usable_owner(business, p_user_id) then
    raise exception 'at least one other owner is required' using errcode = 'PT409', detail = 'LAST_USABLE_OWNER';
  end if;

  -- Revoke owner push for THIS restaurant only (same order as clear_account_active_data): lock tokens by id, keep completed push
  -- audit rows with the token reference removed, drop unsent jobs, drop the admin tokens. Customer tokens are not touched.
  perform d.id from public.device_tokens d where d.user_id = p_user_id and d.business_id = business and d.audience = 'admin' order by d.id for update;
  update public.notification_outbox q set device_token_id = null from public.device_tokens d
    where q.device_token_id = d.id and q.completed_at is not null
      and d.user_id = p_user_id and d.business_id = business and d.audience = 'admin';
  delete from public.notification_outbox q using public.device_tokens d
    where q.device_token_id = d.id and q.completed_at is null
      and d.user_id = p_user_id and d.business_id = business and d.audience = 'admin';
  delete from public.device_tokens where user_id = p_user_id and business_id = business and audience = 'admin';

  -- order_status_actors keeps the names already recorded on past order steps (only account deletion redacts them).
  last4 := owner_membership_private.phone_last4(p_user_id);
  delete from public.business_memberships where business_id = business and user_id = p_user_id and role = 'admin';
  insert into public.owner_membership_events(business_id, action, actor_id, actor_name, target_id, target_name, target_phone_last4)
    values (business, 'removed', caller, caller_name, p_user_id, target.display_name, last4) returning created_at into removed_at;
  return jsonb_build_object('business_id', business, 'user_id', p_user_id, 'removed', true, 'removed_at', removed_at);
end $$;

CREATE FUNCTION owner_settings_private.set_display_name(p_business_slug text, p_display_name text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); session uuid; business uuid; member public.business_memberships%rowtype; failed_constraint text;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  begin session := (auth.jwt()->>'session_id')::uuid;
  exception when invalid_text_representation then raise exception 'invalid session' using errcode='42501'; end;
  if session is null then raise exception 'invalid session' using errcode='42501'; end if;
  perform 1 from auth.sessions where id=session and user_id=caller
    and (not_after is null or not_after > clock_timestamp()) for share;
  if not found then raise exception 'invalid session' using errcode='42501'; end if;
  select id into business from public.businesses where slug=p_business_slug;
  -- This lock also serializes the rename with transition_order's FOR SHARE snapshot read.
  select * into member from public.business_memberships
    where business_id=business and user_id=caller and role='admin' for update;
  if not found then raise exception 'owner access unavailable' using errcode='42501'; end if;
  if p_display_name is null then
    raise exception 'Enter a trimmed owner name of 1 to 120 characters without control or invisible characters.' using errcode='22023', detail='displayName';
  end if;
  begin
    update public.business_memberships set display_name=p_display_name
      where business_id=business and user_id=caller and role='admin' returning * into member;
  exception when check_violation then
    get stacked diagnostics failed_constraint = constraint_name;
    if failed_constraint <> 'membership_display_name_valid' then raise; end if;
    raise exception 'Enter a trimmed owner name of 1 to 120 characters without control or invisible characters.' using errcode='22023', detail='displayName';
  end;
  return jsonb_build_object('business_id',member.business_id,'user_id',member.user_id,'display_name',member.display_name);
end $$;

CREATE FUNCTION phone_change_private.require_customer_session(p_user uuid, p_session uuid, p_current text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  perform 1 from auth.users where id=p_user and phone=p_current for key share;
  if not found then raise exception 'invalid session' using errcode='42501'; end if;
  perform 1 from auth.sessions where id=p_session and user_id=p_user
    and (not_after is null or not_after > clock_timestamp()) for share;
  if not found then raise exception 'invalid session' using errcode='42501'; end if;
  perform customer_lifecycle_private.lock_account(p_user);
  if exists (select 1 from public.business_memberships where user_id=p_user and role='admin') then
    raise exception 'customer account required' using errcode='42501';
  end if;
end $$;

CREATE FUNCTION public.admit_customer_phone_change_sms(p_user uuid, p_current text, p_destination text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  update phone_change_private.attempts a set hook_at=clock_timestamp()
    where a.customer_id=p_user and a.destination_digest=sha256(convert_to(p_destination, 'UTF8'))
      and a.created_at > clock_timestamp() - interval '30 seconds' and a.hook_at is null
      and exists (select 1 from auth.users where id=p_user and phone=p_current)
      and exists (select 1 from auth.sessions where id=a.session_id and user_id=p_user
        and (not_after is null or not_after > clock_timestamp()));
  return found;
end $$;

CREATE FUNCTION public.assign_order_number() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare prefix text; ym text; n bigint;
begin
  if tg_op='UPDATE' then
    if new.order_number is distinct from old.order_number or new.business_id is distinct from old.business_id
      or new.created_at is distinct from old.created_at then
      raise exception 'order number and placement identity are immutable' using errcode='22023';
    end if;
    return new;
  end if;
  if new.order_number is not null then raise exception 'order number is server assigned' using errcode='22023'; end if;
  select order_prefix into strict prefix from public.businesses where id=new.business_id for share;
  ym := to_char(new.created_at at time zone 'Asia/Kolkata','YYYYMM');
  insert into public.order_number_counters(business_id,year_month,last_number) values(new.business_id,ym,1)
    on conflict (business_id,year_month) do update set last_number=public.order_number_counters.last_number+1
    returning last_number into n;
  new.order_number := prefix || '-' || ym || lpad(n::text,greatest(4,length(n::text)),'0');
  return new;
end $$;

CREATE FUNCTION public.attach_menu_photo(p_actor uuid, p_slug text, p_job uuid) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare business uuid; job public.menu_photo_jobs; current_path text; next_path text;
begin
  business:=public.menu_photo_business(p_actor,p_slug);
  select * into job from public.menu_photo_jobs where id=p_job and business_id=business and actor_id=p_actor for update;
  if not found or job.state<>'pending' or job.due_at<=now() then raise exception 'Photo reservation expired. Choose the photo again.' using errcode='40001'; end if;
  select image_url into current_path from public.menu_items where id=job.item_id and business_id=business for update;
  if not found then raise exception 'Dish no longer exists' using errcode='P0002'; end if;
  if current_path is distinct from job.expected_path then raise exception 'Photo changed. Reload before retrying.' using errcode='40001'; end if;
  next_path:=job.business_id::text || '/' || job.item_id::text || '/' || job.id::text || '/card.webp';
  -- Both exact objects must have been written to the correct bucket by the server.
  if (select count(*) from storage.objects where bucket_id='menu-images' and name in
      (next_path,replace(next_path,'/card.webp','/detail.webp')))<>2 then
    raise exception 'Photo upload is incomplete' using errcode='40001';
  end if;
  update public.menu_items set image_url=next_path where id=job.item_id and business_id=business;
  update public.menu_photo_jobs set state='attached' where id=p_job;
  return next_path;
end $$;

CREATE FUNCTION public.business_open_at(p_opens time without time zone, p_closes time without time zone, p_at timestamp with time zone) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select case when p_opens is null or p_closes is null then true
    else (p_at at time zone 'Asia/Kolkata')::time >= p_opens
      and ((p_at at time zone 'Asia/Kolkata')::time < p_closes or p_closes = time '00:00') end
$$;

CREATE FUNCTION public.business_open_now(p_business uuid, p_at timestamp with time zone DEFAULT now()) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select coalesce((select public.business_open_at(b.opens_at, b.closes_at, p_at) from public.businesses b where b.id = p_business), false)
$$;

CREATE FUNCTION public.check_offer_code(p_business_slug text, p_code text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select offers_private.check_offer_code(p_business_slug, p_code)
$$;

CREATE FUNCTION public.claim_customer_phone_change(p_user uuid, p_session uuid, p_current text, p_destination text, p_ip inet) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  ip_key bytea := sha256(convert_to(host(p_ip), 'UTF8'));
  destination_key bytea;
  attempt_id uuid;
  outcome text;
  started timestamptz;
begin
  if p_destination is null or p_destination !~ '^91[6-9][0-9]{9}$' then
    raise exception 'invalid phone' using errcode='22023';
  end if;
  perform phone_change_private.require_customer_session(p_user, p_session, p_current);
  destination_key := sha256(convert_to(p_destination, 'UTF8'));
  if ip_key is not null then
    perform pg_advisory_xact_lock(hashtextextended('phone-change:ip:' || encode(ip_key, 'hex'), 0));
  end if;
  perform pg_advisory_xact_lock(hashtextextended('phone-change:destination:' || encode(destination_key, 'hex'), 0));
  started := clock_timestamp();
  if (select count(*) from phone_change_private.attempts where customer_id=p_user
    and created_at > started - interval '15 minutes') >= 3
    or (ip_key is not null and (select count(*) from phone_change_private.attempts
      where ip_digest=ip_key and created_at > started - interval '15 minutes') >= 12)
    or exists (select 1 from phone_change_private.attempts where customer_id=p_user
      and destination_digest is not null and created_at > started - interval '30 seconds') then
    return jsonb_build_object('outcome', 'rate_limited');
  end if;
  if p_destination=p_current then outcome := 'same_number';
  elsif exists (select 1 from auth.users where phone=p_destination) then outcome := 'number_in_use';
  -- Count admitted provider attempts, including failed or uncertain sends. The same
  -- destination lock also serializes overlap checks while a request is still in flight.
  elsif (select count(*) from phone_change_private.attempts where destination_digest=destination_key
    and hook_at > started - interval '1 hour') >= 3 then outcome := 'rate_limited';
  -- GoTrue resolves phone_change verification by destination. Keep two users from having
  -- pending native challenges for the same destination, including an uncertain send.
  elsif exists (select 1 from phone_change_private.attempts where customer_id<>p_user and destination_digest=destination_key
    and (created_at > started - interval '30 seconds' or hook_at > started - interval '11 minutes')) then outcome := 'rate_limited';
  else outcome := 'allowed';
  end if;
  -- Duplicate and unchanged numbers cost the same quota as admitted lookups.
  insert into phone_change_private.attempts(customer_id,session_id,ip_digest,destination_digest,created_at)
    values(p_user,p_session,ip_key,case when outcome='allowed' then destination_key end,started) returning id into attempt_id;
  return jsonb_build_object('outcome',outcome,'attempt_id',case when outcome='allowed' then attempt_id end);
end $_$;

CREATE FUNCTION public.claim_menu_photo_cleanup(p_actor uuid, p_slug text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare business uuid; result jsonb;
begin
  business:=public.menu_photo_business(p_actor,p_slug);
  -- The same row lock is taken by attachment. An unexpired upload is never claimed;
  -- once claimed it cannot be attached, even if a slow function resumes afterwards.
  with candidates as (
    select id from public.menu_photo_jobs where business_id=business
      and state in ('pending','cleanup','cleaning') and due_at<=now()
    order by due_at limit 5 for update skip locked
  ), claimed as (
    update public.menu_photo_jobs j set state='cleaning',lease=gen_random_uuid(),due_at=now()+interval '2 minutes'
    from candidates c where j.id=c.id returning j.*
  ) select coalesce(jsonb_agg(jsonb_build_object('id',id,'lease',lease,'base',business_id::text || '/' || item_id::text || '/' || id::text)),'[]'::jsonb) into result from claimed;
  return result;
end $$;

CREATE FUNCTION public.claim_notification_jobs(p_limit integer DEFAULT 20) RETURNS TABLE(job_id uuid, lease_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if p_limit is null or p_limit not between 1 and 100 then raise exception 'invalid batch size' using errcode='22023'; end if;
  update public.notification_outbox set completed_at=clock_timestamp(), lease_id=null, lease_expires_at=null
    where completed_at is null and attempts >= 5 and (lease_expires_at is null or lease_expires_at <= clock_timestamp());
  return query
    with ready as (
      select q.id from public.notification_outbox q
      where q.completed_at is null and q.attempts < 5 and q.available_at <= clock_timestamp()
        and (q.lease_expires_at is null or q.lease_expires_at <= clock_timestamp())
      order by q.created_at, q.id for update skip locked limit p_limit
    )
    update public.notification_outbox q set lease_id=gen_random_uuid(),
      lease_expires_at=clock_timestamp()+interval '2 minutes', attempts=q.attempts+1
    from ready where q.id=ready.id returning q.id,q.lease_id;
end $$;

CREATE FUNCTION public.claim_owner_code_attempt(p_phone text, p_business_slug text, p_ip text, p_app text) RETURNS TABLE(attempt_id uuid, is_owner boolean, allowed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare
  v_business uuid;
  v_ip inet;
  v_owner boolean := false;
  v_limited boolean;
  v_outcome public.owner_login_outcome;
  v_id uuid;
  v_now timestamptz;
begin
  if p_phone is null or p_phone !~ '^\+[1-9][0-9]{6,14}$' then
    raise exception 'normalised E.164 phone required' using errcode = '22023';
  end if;
  if p_app is null or p_app !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or char_length(p_app) > 64 then
    raise exception 'app label required' using errcode = '22023';
  end if;
  begin
    v_ip := host(nullif(btrim(p_ip), '')::inet)::inet;
  exception when invalid_text_representation then
    v_ip := null;
  end;
  select b.id into v_business from public.businesses b where b.slug = p_business_slug;
  if v_business is not null then
    select exists (
      select 1 from public.business_memberships m join auth.users u on u.id = m.user_id
      where m.business_id = v_business and m.role = 'admin' and u.phone is not null
        and ltrim(u.phone, '+') = substr(p_phone, 2)
    ) into v_owner;
  end if;

  if v_ip is not null then
    perform pg_advisory_xact_lock(hashtextextended('owner-login:ip:' || host(v_ip), 0));
  end if;
  perform pg_advisory_xact_lock(hashtextextended('owner-login:phone:' || p_phone, 0));
  if v_business is not null then
    perform pg_advisory_xact_lock(hashtextextended('owner-login:business:' || v_business::text, 0));
  end if;

  -- Each statement below sees rows committed by callers that held these locks before this one.
  v_now := clock_timestamp();
  v_limited :=
    (select count(*) from public.owner_login_attempts a where a.phone = p_phone and a.outcome <> 'rate_limited'
       and a.created_at > v_now - interval '15 minutes') >= 3
    or (select count(*) from public.owner_login_attempts a where a.phone = p_phone and a.outcome <> 'rate_limited'
       and a.created_at > v_now - interval '24 hours') >= 10
    or (v_ip is not null and (select count(*) from public.owner_login_attempts a where a.outcome <> 'rate_limited'
       and a.created_at > v_now - interval '1 hour' and a.ip = v_ip) >= 10)
    or (v_business is not null and (select count(*) from public.owner_login_attempts a where a.business_id = v_business
       and a.outcome in ('sent_owner', 'provider_failed') and a.created_at > v_now - interval '1 hour') >= 30);
  v_outcome := case when v_limited then 'rate_limited' when v_owner then 'sent_owner' else 'non_owner' end;

  if v_outcome = 'rate_limited' and (select count(*) from public.owner_login_attempts a where a.outcome = 'rate_limited'
       and a.created_at > v_now - interval '1 hour' and (case when v_ip is not null then a.ip = v_ip else a.phone = p_phone end)) >= 50 then
    v_id := null;
  else
    insert into public.owner_login_attempts (phone, business_id, app, ip, outcome, created_at)
    values (p_phone, v_business, p_app, v_ip, v_outcome, v_now) returning id into v_id;
  end if;
  return query select v_id, v_owner, not v_limited;
end $_$;

CREATE FUNCTION public.complete_account_auth_deletion(p_customer_id uuid, p_requested_at timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if p_customer_id is null then raise exception 'customer required' using errcode = '22023'; end if;
  -- Never record a completion for a user that still exists (the admin call has not happened or failed).
  if exists (select 1 from auth.users where id = p_customer_id) then return false; end if;
  -- Orders were unlinked and stamped by the foreign key action; nothing may still point at the removed user.
  if exists (select 1 from public.orders where customer_id = p_customer_id) then
    raise exception 'orders still linked' using errcode = 'XX000';
  end if;
  insert into customer_lifecycle_private.account_deletion_completions(customer_id, requested_at)
    values (p_customer_id, p_requested_at) on conflict do nothing;
  return true;
end $$;

CREATE FUNCTION public.complete_add_owner(p_business_slug text, p_actor_id uuid, p_user_id uuid, p_display_name text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select owner_membership_private.complete_add_owner(p_business_slug, p_actor_id, p_user_id, p_display_name) $$;

CREATE FUNCTION public.customer_phone_change_ready(p_user uuid, p_session uuid, p_current text, p_destination text, p_attempt uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare current_attempt phone_change_private.attempts%rowtype;
begin
  perform phone_change_private.require_customer_session(p_user, p_session, p_current);
  if p_attempt is not null then
    update phone_change_private.attempts set sent_at=clock_timestamp()
      where id=p_attempt and customer_id=p_user and session_id=p_session and hook_at is not null and sent_at is null
        and destination_digest=sha256(convert_to(p_destination, 'UTF8'));
    return found;
  end if;
  select * into current_attempt from phone_change_private.attempts
    where customer_id=p_user and sent_at is not null order by created_at desc limit 1;
  return coalesce(current_attempt.session_id=p_session
    and current_attempt.destination_digest=sha256(convert_to(p_destination, 'UTF8'))
    and current_attempt.sent_at > clock_timestamp() - interval '10 minutes', false);
end $$;

CREATE FUNCTION public.daily_summary(p_business_slug text, p_date date DEFAULT NULL::date) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  caller uuid := auth.uid(); business uuid;
  day date := coalesce(p_date, (pg_catalog.now() at time zone 'Asia/Kolkata')::date);
  day_start timestamptz; day_end timestamptz; result jsonb;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  select b.id into business from public.businesses b where b.slug=p_business_slug;
  if not found or not exists (select 1 from public.business_memberships m where m.business_id=business and m.user_id=caller and m.role='admin') then
    raise exception 'summary unavailable' using errcode='42501';
  end if;
  day_start := day::timestamp at time zone 'Asia/Kolkata';
  day_end := (day + 1)::timestamp at time zone 'Asia/Kolkata';
  with delivered as (
    select o.id, o.total_paise from public.orders o
    where o.business_id=business and o.status='delivered'
      and exists (select 1 from public.order_status_history h where h.order_id=o.id and h.status='delivered' and h.created_at >= day_start and h.created_at < day_end)
  ), cancelled as (
    select o.id from public.orders o
    where o.business_id=business and o.status='cancelled'
      and exists (select 1 from public.order_status_history h where h.order_id=o.id and h.status='cancelled' and h.created_at >= day_start and h.created_at < day_end)
  ), placed as (
    select o.id, o.status from public.orders o where o.business_id=business and o.created_at >= day_start and o.created_at < day_end
  ), open_orders as (
    select o.total_paise from public.orders o where o.business_id=business and o.status not in ('delivered','cancelled')
  ), dishes as (
    -- Most ordered among the day's placed orders that were not cancelled, by stored name.
    select i.name, sum(i.quantity)::integer as quantity from public.order_items i join placed p on p.id=i.order_id
    where p.status <> 'cancelled' group by i.name order by sum(i.quantity) desc, i.name limit 5
  )
  select jsonb_build_object(
    'date', day,
    'collected_paise', (select coalesce(sum(total_paise), 0) from delivered),
    'delivered_count', (select count(*) from delivered),
    'outstanding_paise', (select coalesce(sum(total_paise), 0) from open_orders),
    'outstanding_count', (select count(*) from open_orders),
    'placed_count', (select count(*) from placed),
    'cancelled_count', (select count(*) from cancelled),
    'top_dishes', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'quantity', quantity) order by quantity desc, name) from dishes), '[]'::jsonb)
  ) into result;
  return result;
end $$;

CREATE FUNCTION public.finish_menu_photo_cleanup(p_actor uuid, p_slug text, p_job uuid, p_lease uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare business uuid;
begin
  business:=public.menu_photo_business(p_actor,p_slug);
  update public.menu_photo_jobs set state='cleaned',lease=null where id=p_job and business_id=business and lease=p_lease and state='cleaning';
end $$;

CREATE FUNCTION public.finish_notification_job(p_job_id uuid, p_lease_id uuid, p_result text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare token_id uuid; n integer;
begin
  if p_result is null or p_result not in ('sent','retry','unregistered','discard') then raise exception 'invalid result' using errcode='22023'; end if;
  if p_result='unregistered' then
    -- Never hold a job while waiting on its token: deletion cascades to every job for it.
    select device_token_id into token_id from public.notification_outbox
      where id=p_job_id and lease_id=p_lease_id and completed_at is null and lease_expires_at>clock_timestamp();
    if not found or token_id is null then return false; end if;
    perform 1 from public.device_tokens where id=token_id for update;
    if not found then return false; end if;
  end if;
  select device_token_id, attempts into token_id,n from public.notification_outbox
    where id=p_job_id and lease_id=p_lease_id and completed_at is null and lease_expires_at > clock_timestamp() for update;
  if not found then return false; end if;
  if p_result='unregistered' then
    delete from public.device_tokens where id=token_id;
  elsif p_result in ('sent','discard') or n >= 5 then
    update public.notification_outbox set completed_at=clock_timestamp(),lease_id=null,lease_expires_at=null where id=p_job_id;
  else
    update public.notification_outbox set available_at=clock_timestamp()+make_interval(secs => (30 * power(2,n-1))::integer),lease_id=null,lease_expires_at=null where id=p_job_id;
  end if;
  return true;
end $$;

CREATE FUNCTION public.is_business_admin(target_business uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$ select exists (select 1 from public.business_memberships m where m.business_id = target_business and m.user_id = auth.uid() and m.role = 'admin') $$;

CREATE FUNCTION public.can_view_order(target_order uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$ select exists (select 1 from public.orders o where o.id = target_order and (o.customer_id = auth.uid() or public.is_business_admin(o.business_id))) $$;

CREATE FUNCTION public.join_business(p_business_slug text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select customer_lifecycle_private.join_business(p_business_slug)
$$;

CREATE FUNCTION public.leave_business(p_business_slug text, p_request_id uuid, p_generation uuid) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select customer_lifecycle_private.leave_business(p_business_slug,p_request_id,p_generation)
$$;

CREATE FUNCTION public.list_accounts_pending_auth_deletion(p_limit integer DEFAULT 100) RETURNS TABLE(customer_id uuid, requested_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select a.customer_id, a.deletion_requested_at from customer_lifecycle_private.accounts a
  where a.state = 'deletion_pending' and a.deletion_requested_at is not null
  order by a.deletion_requested_at, a.customer_id limit greatest(coalesce(p_limit, 100), 0)
$$;

CREATE FUNCTION public.list_active_dish_offers(p_business_slug text) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select offers_private.list_active_dish_offers(p_business_slug)
$$;

CREATE FUNCTION public.list_active_offers(p_business_slug text) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select offers_private.list_active_offers(p_business_slug)
$$;

CREATE FUNCTION public.list_addresses(p_business_slug text) RETURNS TABLE(id uuid, label text, custom_label text, house text, street_area text, landmark text, latitude double precision, longitude double precision, location_source text, version integer, updated_at timestamp with time zone, in_area boolean, distance_m integer, is_default boolean)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare b public.businesses%rowtype; ns text; area_ok boolean;
begin
  if auth.uid() is null then return; end if;
  select * into b from public.businesses where slug = p_business_slug;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  area_ok := b.ordering_enabled and b.service_area is not null and b.service_area_verified_at is not null
    and nullif(trim(b.service_area_source), '') is not null and nullif(trim(b.service_area_version), '') is not null;
  select n.nspname into strict ns from pg_catalog.pg_extension e
    join pg_catalog.pg_namespace n on n.oid = e.extnamespace where e.extname = 'postgis';
  return query execute format($q$
    select a.id, a.label, a.custom_label, a.house, a.street_area, a.landmark, a.latitude, a.longitude,
      a.location_source, a.version, a.updated_at,
      coalesce($2 and %1$I.st_covers($3::%1$I.geography, p.point), false),
      case when $4 is null then null else round(%1$I.st_distance($4::%1$I.geography, p.point))::integer end,
      a.id = coalesce(
        (select d.address_id from customer_lifecycle_private.address_default_preferences d where d.customer_id = $1),
        (select first_address.id from public.customer_addresses first_address where first_address.customer_id = $1
          order by first_address.created_at, first_address.id limit 1))
    from public.customer_addresses a
    cross join lateral (select %1$I.st_setsrid(%1$I.st_makepoint(a.longitude, a.latitude), 4326)::%1$I.geography as point) p
    where a.customer_id = $1
    order by a.updated_at desc, a.id
  $q$, ns) using auth.uid(), area_ok, b.service_area, b.kitchen_location;
end $_$;

CREATE FUNCTION public.list_owner_events(p_business_slug text, p_limit integer DEFAULT 50) RETURNS TABLE(id bigint, action text, actor_name text, target_name text, target_phone_last4 text, created_at timestamp with time zone)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$ select * from owner_membership_private.list_owner_events(p_business_slug, p_limit) $$;

CREATE FUNCTION public.list_owners(p_business_slug text) RETURNS TABLE(user_id uuid, display_name text, phone_last4 text, is_self boolean, added_at timestamp with time zone)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$ select * from owner_membership_private.list_owners(p_business_slug) $$;

CREATE FUNCTION public.manage_order_budget(p_business_slug text, p_customer_id uuid, p_reset boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare business uuid; checked_at timestamptz; reset_time timestamptz; used_slots bigint;
begin
  if p_reset then
    -- Serialize against checkout before taking any business or cutoff lock.
    perform customer_lifecycle_private.lock_account(p_customer_id);
  end if;
  select id into business from public.businesses where slug = p_business_slug for key share;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;

  checked_at := pg_catalog.clock_timestamp();
  if p_reset then
    insert into offers_private.order_budget_resets(customer_id, business_id, reset_at)
      values (p_customer_id, business, checked_at)
    on conflict (customer_id, business_id) do update set reset_at = excluded.reset_at;
  end if;
  select (select r.reset_at from offers_private.order_budget_resets r
            where r.customer_id = p_customer_id and r.business_id = business),
         offers_private.order_budget_count(p_customer_id, business, checked_at)
    into reset_time, used_slots;
  return jsonb_build_object('used', used_slots, 'limit', offers_private.order_budget_limit(), 'reset_at', reset_time);
end $$;

CREATE FUNCTION public.mark_owner_code_failed(p_attempt_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  update public.owner_login_attempts set outcome = 'provider_failed' where id = p_attempt_id and outcome = 'sent_owner';
  return found;
end $$;

CREATE FUNCTION public.menu_photo_business(p_actor uuid, p_slug text) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare business uuid;
begin
  select b.id into business from public.businesses b join public.business_memberships m on m.business_id=b.id
  where b.slug=p_slug and m.user_id=p_actor and m.role='admin' for share of m;
  if business is null then raise exception 'Admin access required' using errcode='42501'; end if;
  return business;
end $$;

CREATE FUNCTION public.notification_destination(p_job_id uuid, p_lease_id uuid) RETURNS text
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  select d.token from public.notification_outbox q
  join public.device_tokens d on d.id=q.device_token_id
  join auth.sessions s on s.id=d.session_id and s.user_id=d.user_id and (s.not_after is null or s.not_after > clock_timestamp())
  join public.orders o on o.id=q.order_id and o.business_id=d.business_id
  where q.id=p_job_id and q.lease_id=p_lease_id and q.completed_at is null
    and q.lease_expires_at > clock_timestamp() and d.audience=q.audience
    and ((q.audience='customer' and d.user_id=o.customer_id) or
         (q.audience='admin' and exists (select 1 from public.business_memberships m
            where m.business_id=o.business_id and m.user_id=d.user_id and m.role='admin')))
$$;

CREATE FUNCTION public.notification_delivery(p_job_id uuid, p_lease_id uuid) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  with checked as materialized (
    select public.notification_destination(p_job_id,p_lease_id) as token
  )
  select jsonb_build_object('token',checked.token,
    'order_id',case when q.audience='customer' then q.order_id else null end)
  from checked cross join public.notification_outbox q
  where q.id=p_job_id and q.lease_id=p_lease_id and checked.token is not null
$$;

CREATE FUNCTION public.offer_usage_stats(p_business_id uuid, p_offer_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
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

CREATE FUNCTION public.owner_check_order_budget(p_business_slug text, p_customer_phone text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$ select offers_private.owner_order_budget(p_business_slug, p_customer_phone, false) $$;

CREATE FUNCTION public.owner_reset_order_budget(p_business_slug text, p_customer_phone text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$ select offers_private.owner_order_budget(p_business_slug, p_customer_phone, true) $$;

CREATE FUNCTION public.place_order(p_business_slug text, p_items jsonb, p_delivery jsonb, p_location jsonb, p_idempotency_key uuid, p_accepted_pricing jsonb) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select offers_private.place_order(p_business_slug, p_items, p_delivery, p_location, p_idempotency_key, p_accepted_pricing, null)
$$;

CREATE FUNCTION public.place_order(p_business_slug text, p_items jsonb, p_delivery jsonb, p_location jsonb, p_idempotency_key uuid, p_accepted_pricing jsonb, p_offer_code text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select offers_private.place_order(p_business_slug, p_items, p_delivery, p_location, p_idempotency_key, p_accepted_pricing, p_offer_code)
$$;

CREATE FUNCTION public.prepare_account_auth_deletion(p_customer_id uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare account_state text;
begin
  if p_customer_id is null then raise exception 'customer required' using errcode = '22023'; end if;
  perform 1 from auth.users where id = p_customer_id for key share;
  if not found then return 'gone'; end if;
  select state into account_state from customer_lifecycle_private.accounts where customer_id = p_customer_id for update;
  if account_state is distinct from 'deletion_pending' then return 'not_pending'; end if;
  perform customer_lifecycle_private.clear_account_active_data(p_customer_id, clock_timestamp());
  return 'pending';
end $$;

CREATE FUNCTION public.prepare_add_owner(p_business_slug text, p_phone text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$ select owner_membership_private.prepare_add_owner(p_business_slug, p_phone) $$;

CREATE FUNCTION public.prepare_customer_address() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare kept integer;
begin
  new.custom_label := nullif(trim(new.custom_label), '');
  new.house := trim(new.house);
  new.street_area := trim(new.street_area);
  new.landmark := nullif(trim(new.landmark), '');
  if tg_op = 'INSERT' then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('customer_addresses:' || new.customer_id::text, 0));
    select count(*) into kept from public.customer_addresses where customer_id = new.customer_id;
    if kept >= 20 then raise exception 'saved address limit reached' using errcode = '23514'; end if;
    new.version := 1; new.created_at := now(); new.updated_at := new.created_at;
  else
    if new.id is distinct from old.id or new.customer_id is distinct from old.customer_id then
      raise exception 'address owner is immutable' using errcode = '22023';
    end if;
    new.version := old.version + 1; new.created_at := old.created_at; new.updated_at := now();
  end if;
  return new;
end $$;

CREATE FUNCTION public.prepare_profile() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now(); new.updated_at := new.created_at;
  else
    if new.user_id is distinct from old.user_id then raise exception 'profile owner is immutable' using errcode = '22023'; end if;
    new.created_at := old.created_at; new.updated_at := now();
  end if;
  return new;
end $$;

CREATE FUNCTION public.prevent_category_business_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if new.business_id is distinct from old.business_id then
    raise exception 'category business cannot be changed' using errcode = '22023';
  end if;
  return new;
end $$;

CREATE FUNCTION public.prevent_menu_business_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if new.business_id is distinct from old.business_id then
    raise exception 'menu item business cannot be changed';
  end if;
  return new;
end $$;

CREATE FUNCTION public.protect_order_prefix() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if new.order_prefix is distinct from old.order_prefix then
    raise exception 'order prefix is immutable; use a controlled migration' using errcode='22023';
  end if;
  return new;
end $$;

CREATE FUNCTION public.purge_deleted_customer_order_snapshots() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare purged integer;
begin
  update public.orders set
    customer_name = null, customer_phone = null, delivery_address_line = null, latitude = null, longitude = null,
    address_label = null, address_custom_label = null, address_house = null, address_street_area = null, address_landmark = null,
    address_location_source = null, saved_address_id = null, saved_address_version = null, placed_from_distance_m = null, kitchen_distance_m = null,
    idempotency_key = id, request_hash = 'purged:' || id::text,
    customer_pii_purged_at = clock_timestamp()
  where customer_id is null and customer_pii_purged_at is null and status in ('delivered', 'cancelled')
    and customer_deleted_at < clock_timestamp() - customer_lifecycle_private.order_snapshot_retention();
  get diagnostics purged = row_count;
  return purged;
end $$;

CREATE FUNCTION public.purge_expired_customer_phone_change_attempts() RETURNS bigint
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  with removed as (
    delete from phone_change_private.attempts where created_at < statement_timestamp() - interval '2 hours'
    returning 1
  )
  select count(*) from removed;
$$;

CREATE FUNCTION public.purge_expired_owner_login_attempts() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare removed integer;
begin
  delete from public.owner_login_attempts where created_at < now() - interval '90 days';
  get diagnostics removed = row_count;
  return removed;
end $$;

CREATE FUNCTION public.purge_performance_samples() RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  purged bigint;
  cutoff timestamptz := statement_timestamp();
begin
  -- Retain the previous window while requests that started just before the boundary finish.
  delete from performance_private.rate_windows
    where window_start < date_bin('15 minutes', cutoff, '2000-01-01 UTC'::timestamptz) - interval '15 minutes';
  -- A bucket expires when the entire hour is at least 14 days old.
  delete from performance_private.samples
    where received_at < date_trunc('hour', cutoff - interval '336 hours', 'UTC');
  get diagnostics purged = row_count;
  return purged;
end;
$$;

CREATE FUNCTION public.queue_order_notification() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
begin
  if tg_op='INSERT' then
    insert into public.notification_outbox(device_token_id,order_id,audience)
      select d.id,new.id,'admin' from public.device_tokens d
      join auth.sessions s on s.id=d.session_id and s.user_id=d.user_id and (s.not_after is null or s.not_after > clock_timestamp())
      join public.business_memberships m on m.business_id=d.business_id and m.user_id=d.user_id and m.role='admin'
      where d.business_id=new.business_id and d.audience='admin';
  elsif new.status is distinct from old.status then
    insert into public.notification_outbox(device_token_id,order_id,audience)
      select d.id,new.id,'customer' from public.device_tokens d
      join auth.sessions s on s.id=d.session_id and s.user_id=d.user_id and (s.not_after is null or s.not_after > clock_timestamp())
      where d.business_id=new.business_id and d.user_id=new.customer_id and d.audience='customer';
  end if;
  return new;
end $$;

CREATE FUNCTION public.quote_order(p_business_slug text, p_items jsonb, p_offer_code text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select offers_private.quote_order(p_business_slug, p_items, p_offer_code)
$$;

CREATE FUNCTION public.record_performance_batch(p_rate_key text, p_batch jsonb) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    SET lock_timeout TO '5s'
    AS $_$
declare
  batch_keys constant text[] := array['version', 'brand', 'audience', 'browserFamily', 'browserMajor', 'samples'];
  sample_keys constant text[] := array['metric', 'bucket', 'count'];
  received timestamptz;
  sample jsonb;
  major numeric;
  bucket_number numeric;
  sample_count numeric;
  observations integer := 0;
begin
  if p_rate_key is null or length(p_rate_key) <> 64 or p_rate_key !~ '^[0-9a-f]{64}$'
    or jsonb_typeof(p_batch) is distinct from 'object' or octet_length(p_batch::text) > 4096 then
    raise exception 'Invalid performance batch' using errcode = '22023';
  end if;
  if not (p_batch ?& batch_keys) or p_batch - batch_keys <> '{}'::jsonb
    or p_batch -> 'version' <> '1'::jsonb
    or coalesce(p_batch ->> 'brand', '') not in ('ammu-sammu', 'kokani-dine-inn')
    or coalesce(p_batch ->> 'audience', '') not in ('customer', 'admin')
    or coalesce(p_batch ->> 'browserFamily', '') not in ('chromium', 'firefox', 'safari', 'other')
    or jsonb_typeof(p_batch -> 'samples') is distinct from 'array' then
    raise exception 'Invalid performance batch' using errcode = '22023';
  end if;
  if p_batch -> 'browserMajor' <> 'null'::jsonb then
    if jsonb_typeof(p_batch -> 'browserMajor') <> 'number' or p_batch ->> 'browserFamily' = 'other' then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
    major := (p_batch ->> 'browserMajor')::numeric;
    if major <> trunc(major) or major not between 1 and 999 then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
  end if;
  if jsonb_array_length(p_batch -> 'samples') not between 1 and 20 then
    raise exception 'Invalid performance batch' using errcode = '22023';
  end if;

  for sample in select value from jsonb_array_elements(p_batch -> 'samples') loop
    if jsonb_typeof(sample) <> 'object' then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
    if not (sample ?& sample_keys) or sample - sample_keys <> '{}'::jsonb
      or coalesce(sample ->> 'metric', '') not in ('app_start', 'menu_load', 'checkout_submit')
      or jsonb_typeof(sample -> 'bucket') <> 'number' or jsonb_typeof(sample -> 'count') <> 'number' then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
    bucket_number := (sample ->> 'bucket')::numeric;
    sample_count := (sample ->> 'count')::numeric;
    if bucket_number <> trunc(bucket_number) or bucket_number not between 0 and 4
      or sample_count <> trunc(sample_count) or sample_count not between 1 and 100 then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
    observations := observations + sample_count::integer;
    if observations > 100 then
      raise exception 'Invalid performance batch' using errcode = '22023';
    end if;
  end loop;

  received := clock_timestamp();
  -- The conflicting-row update is conditional under the row lock, so parallel calls cannot spend the same slot.
  insert into performance_private.rate_windows as budget (window_start, rate_key, accepted)
    values (date_bin('15 minutes', received, '2000-01-01 UTC'::timestamptz), p_rate_key, 1)
    on conflict (window_start, rate_key) do update set accepted = budget.accepted + 1 where budget.accepted < 12;
  if not found then return false; end if;

  insert into performance_private.samples (received_at, brand, audience, browser_family, browser_major, metric, bucket, observations)
    select date_trunc('hour', received, 'UTC'), p_batch ->> 'brand', p_batch ->> 'audience', p_batch ->> 'browserFamily', major::integer,
      entry.metric, entry.bucket::integer, entry.count::integer
    from jsonb_to_recordset(p_batch -> 'samples') as entry(metric text, bucket numeric, count numeric);

  -- Every accepted batch updates details and durable counts in the same transaction.
  insert into performance_private.daily_counts as daily (day, brand, audience, metric, bucket, observations)
    select (received at time zone 'UTC')::date, p_batch ->> 'brand', p_batch ->> 'audience',
      entry.metric, entry.bucket::integer, sum(entry.count::integer)
    from jsonb_to_recordset(p_batch -> 'samples') as entry(metric text, bucket numeric, count numeric)
    group by entry.metric, entry.bucket
    order by entry.metric, entry.bucket
    on conflict (day, brand, audience, metric, bucket)
    do update set observations = daily.observations + excluded.observations;
  return true;
end;
$_$;

CREATE FUNCTION public.redact_owner_history_names(p_user_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare redacted integer;
begin
  if p_user_id is null then raise exception 'account required' using errcode='22004'; end if;
  -- Both data-modifying statements always run, even though only steps is counted.
  with steps as (
    update public.order_status_actors set actor_name='Former owner', actor_id=null where actor_id=p_user_id returning history_id
  ), cleared as (
    update public.order_status_history h set changed_by=null from steps where h.id=steps.history_id and h.changed_by=p_user_id returning h.id
  )
  select count(*) into redacted from steps;
  update public.owner_membership_events set actor_name='Former owner', actor_id=null where actor_id=p_user_id;
  update public.owner_membership_events set target_name='Former owner', target_id=null, target_phone_last4=null where target_id=p_user_id;
  return redacted;
end $$;

CREATE FUNCTION public.register_device_token(p_business_slug text, p_audience text, p_token text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); session uuid; business uuid;
begin
  if caller is null or p_audience not in ('customer','admin') or p_audience is null
     or p_token is null or length(trim(p_token)) = 0 or length(p_token) > 4096 then
    raise exception 'invalid device registration' using errcode='22023';
  end if;
  perform 1 from auth.users where id=caller for key share;
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
  begin session := (auth.jwt()->>'session_id')::uuid;
  exception when others then raise exception 'invalid session' using errcode='42501'; end;
  if session is null then raise exception 'invalid session' using errcode='42501'; end if;
  perform 1 from auth.sessions where id=session and user_id=caller and (not_after is null or not_after > clock_timestamp()) for share;
  if not found then raise exception 'invalid session' using errcode='42501'; end if;
  if p_audience='customer' then perform customer_lifecycle_private.lock_account(caller); end if;
  select id into business from public.businesses where slug=p_business_slug for share;
  if business is null then raise exception 'invalid business' using errcode='22023'; end if;
  if p_audience='customer' and exists(select 1 from public.customer_businesses
      where customer_id=caller and business_id=business and state <> 'active') then
    raise exception 'business lifecycle pending or left' using errcode='PT409',detail='BUSINESS_LIFECYCLE_PENDING';
  end if;
  if p_audience='admin' then
    perform 1 from public.business_memberships where business_id=business and user_id=caller and role='admin' for share;
    if not found then raise exception 'admin membership required' using errcode='42501'; end if;
  end if;
  -- Rotate the row on re-registration, invalidating jobs and leases belonging
  -- to the previous registration of this opaque token.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(business::text || ':' || p_audience || ':' || p_token, 0));
  delete from public.device_tokens where business_id=business and audience=p_audience and token=p_token;
  insert into public.device_tokens(user_id,business_id,audience,token,session_id)
    values(caller,business,p_audience,p_token,session);
end $$;

CREATE FUNCTION public.remove_menu_photo(p_actor uuid, p_slug text, p_item uuid, p_expected text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare business uuid; current_path text;
begin
  business:=public.menu_photo_business(p_actor,p_slug);
  select image_url into current_path from public.menu_items where id=p_item and business_id=business for update;
  if not found then raise exception 'Dish no longer exists' using errcode='P0002'; end if;
  if current_path is null then return; end if; -- Safe retry after a lost response.
  if current_path is distinct from p_expected then raise exception 'Photo changed. Reload before retrying.' using errcode='40001'; end if;
  update public.menu_items set image_url=null where id=p_item and business_id=business;
end $$;

CREATE FUNCTION public.remove_owner(p_business_slug text, p_user_id uuid) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$ select owner_membership_private.remove_owner(p_business_slug, p_user_id) $$;

CREATE FUNCTION public.reorder_menu_categories(p_business_slug text, p_category_ids uuid[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); business uuid; seen uuid[]; wanted uuid[];
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  select b.id into business from public.businesses b where b.slug=p_business_slug;
  if not found then raise exception 'menu unavailable' using errcode='42501'; end if;
  perform 1 from public.business_memberships where business_id=business and user_id=caller and role='admin' for share;
  if not found then raise exception 'menu unavailable' using errcode='42501'; end if;
  if p_category_ids is null or array_position(p_category_ids, null) is not null
     or cardinality(p_category_ids) <> (select count(distinct x) from unnest(p_category_ids) x) then
    raise exception 'list each category exactly once' using errcode='22023';
  end if;
  -- Serialize category reorders per business without locking the business row,
  -- which checkout holds while placing orders.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('menu_categories:' || business::text, 0));
  select coalesce(array_agg(id order by id), '{}') into seen from
    (select c.id from public.menu_categories c where c.business_id=business for update) locked;
  select coalesce(array_agg(x order by x), '{}') into wanted from unnest(p_category_ids) x;
  if seen <> wanted then raise exception 'menu changed' using errcode='40001'; end if;
  update public.menu_categories c set sort_order=o.position - 1
  from unnest(p_category_ids) with ordinality o(id, position)
  where c.id=o.id and c.business_id=business and c.sort_order <> o.position - 1;
  return cardinality(p_category_ids);
end $$;

CREATE FUNCTION public.reorder_menu_items(p_business_slug text, p_category_id uuid, p_item_ids uuid[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); business uuid; seen uuid[]; wanted uuid[];
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  select b.id into business from public.businesses b where b.slug=p_business_slug;
  if not found then raise exception 'menu unavailable' using errcode='42501'; end if;
  perform 1 from public.business_memberships where business_id=business and user_id=caller and role='admin' for share;
  if not found then raise exception 'menu unavailable' using errcode='42501'; end if;
  if p_item_ids is null or array_position(p_item_ids, null) is not null
     or cardinality(p_item_ids) <> (select count(distinct x) from unnest(p_item_ids) x) then
    raise exception 'list each dish exactly once' using errcode='22023';
  end if;
  -- Locking the category blocks dishes being added to or moved into it.
  perform 1 from public.menu_categories where id=p_category_id and business_id=business for update;
  if not found then raise exception 'menu changed' using errcode='40001'; end if;
  select coalesce(array_agg(id order by id), '{}') into seen from
    (select m.id from public.menu_items m where m.business_id=business and m.category_id=p_category_id for update) locked;
  select coalesce(array_agg(x order by x), '{}') into wanted from unnest(p_item_ids) x;
  if seen <> wanted then raise exception 'menu changed' using errcode='40001'; end if;
  update public.menu_items m set sort_order=o.position - 1
  from unnest(p_item_ids) with ordinality o(id, position)
  where m.id=o.id and m.business_id=business and m.sort_order <> o.position - 1;
  return cardinality(p_item_ids);
end $$;

CREATE FUNCTION public.request_account_deletion() RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$ select customer_lifecycle_private.request_account_deletion() $$;

CREATE FUNCTION public.require_menu_diet() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if new.diet is null then
    if (tg_op = 'INSERT' and current_user in ('anon', 'authenticated')) or
       (tg_op = 'UPDATE' and old.diet is not null) then
      raise exception 'diet classification required' using errcode='22023';
    end if;
  end if;
  return new;
end $$;

CREATE FUNCTION public.reserve_menu_photo(p_actor uuid, p_slug text, p_item uuid, p_expected text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare business uuid; current_path text; job public.menu_photo_jobs;
begin
  business:=public.menu_photo_business(p_actor,p_slug);
  select image_url into current_path from public.menu_items where id=p_item and business_id=business for update;
  if not found then raise exception 'Dish no longer exists' using errcode='P0002'; end if;
  if current_path is distinct from p_expected then raise exception 'Photo changed. Reload before retrying.' using errcode='40001'; end if;
  insert into public.menu_photo_jobs(business_id,item_id,actor_id,expected_path)
  values(business,p_item,p_actor,p_expected) returning * into job;
  return jsonb_build_object('id',job.id,'base',business::text || '/' || p_item::text || '/' || job.id::text);
end $$;

CREATE FUNCTION public.save_offer_dishes(p_offer_id uuid, p_expected_version integer, p_dishes jsonb) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select offers_private.save_offer_dishes(p_offer_id, p_expected_version, p_dishes)
$$;

CREATE FUNCTION public.set_accepting_orders(p_business_slug text, p_accepting boolean) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); b public.businesses%rowtype;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  if p_accepting is null then raise exception 'a value is required' using errcode='22023'; end if;
  select * into b from public.businesses where slug=p_business_slug for no key update;
  if not found then raise exception 'business unavailable' using errcode='42501'; end if;
  -- Lock the membership so revocation and the change cannot race.
  perform 1 from public.business_memberships where business_id=b.id and user_id=caller and role='admin' for share;
  if not found then raise exception 'business unavailable' using errcode='42501'; end if;
  if b.accepting_orders is distinct from p_accepting then
    update public.businesses set accepting_orders=p_accepting where id=b.id;
    insert into public.accepting_orders_changes(business_id,accepting_orders,changed_by) values (b.id,p_accepting,caller);
  end if;
  return jsonb_build_object('business_id',b.id,'accepting_orders',p_accepting);
end $$;

CREATE FUNCTION public.set_default_address(p_address_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid();
begin
  perform customer_lifecycle_private.require_active_session(caller);
  if p_address_id is null then raise exception 'choose a saved address' using errcode = '22023'; end if;
  perform customer_lifecycle_private.lock_account(caller);
  -- Take the address lock before writing the preference, in the same order as a
  -- delete and its foreign-key cascade. Never update the address row itself.
  perform 1 from public.customer_addresses where customer_id = caller and id = p_address_id for key share;
  if not found then raise exception 'saved address changed' using errcode = 'PT412'; end if;

  insert into customer_lifecycle_private.address_default_preferences as preference(customer_id, address_id)
  values (caller, p_address_id)
  on conflict (customer_id) do update set address_id = excluded.address_id
    where preference.address_id is distinct from excluded.address_id;
end $$;

CREATE FUNCTION public.set_delivery_radius(p_business_slug text, p_radius_m integer, p_source text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare b public.businesses%rowtype; ns text;
begin
  if p_radius_m is null or p_radius_m not between 500 and 50000 then
    raise exception 'delivery radius must be 500 m to 50 km' using errcode = '22023';
  end if;
  if nullif(trim(p_source), '') is null then raise exception 'delivery area source required' using errcode = '22023'; end if;
  select * into b from public.businesses where slug = p_business_slug for update;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  if b.kitchen_location is null then raise exception 'set the kitchen location first' using errcode = '22023'; end if;
  select n.nspname into strict ns from pg_catalog.pg_extension e
    join pg_catalog.pg_namespace n on n.oid = e.extnamespace where e.extname = 'postgis';
  execute format('update public.businesses set service_area = %1$I.st_multi(%1$I.st_buffer(kitchen_location::%1$I.geography, $2, ''quad_segs=32'')::%1$I.geometry),
      service_area_source = $3, service_area_version = $4, service_area_verified_at = now() where id = $1', ns)
    using b.id, p_radius_m::double precision, trim(p_source), 'radius-' || p_radius_m || 'm';
end $_$;

CREATE FUNCTION public.set_owner_display_name(p_business_slug text, p_display_name text) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select owner_settings_private.set_display_name(p_business_slug,p_display_name)
$$;

CREATE FUNCTION public.transition_order(p_order_id uuid, p_status text, p_expected_version integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare o public.orders%rowtype; caller uuid := auth.uid(); actor text; step bigint; target_customer uuid; target_business uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  select customer_id,business_id into target_customer,target_business from public.orders where id=p_order_id;
  if not found or not public.is_business_admin(target_business) then raise exception 'order unavailable' using errcode='42501'; end if;
  if target_customer is not null then perform customer_lifecycle_private.lock_account(target_customer); end if;
  perform 1 from public.businesses where id=target_business for share;
  select * into o from public.orders where id=p_order_id for update;
  if not found then raise exception 'order unavailable' using errcode='42501'; end if;
  -- Lock the membership so revocation and transition cannot race.
  select m.display_name into actor from public.business_memberships m where m.business_id=o.business_id and m.user_id=caller and m.role='admin' for share;
  if not found then raise exception 'order unavailable' using errcode='42501'; end if;
  if p_expected_version is null or p_expected_version <> o.version then raise exception 'order version conflict' using errcode='40001'; end if;
  if not ((o.status='placed' and p_status in ('accepted','cancelled')) or
          (o.status='accepted' and p_status in ('preparing','cancelled')) or
          (o.status='preparing' and p_status in ('out_for_delivery','cancelled')) or
          (o.status='out_for_delivery' and p_status='delivered')) then
    raise exception 'invalid order transition' using errcode='22023';
  end if;
  update public.orders set status=p_status, version=version+1 where id=o.id returning * into o;
  insert into public.order_status_history(order_id,status,changed_by) values(o.id,o.status,caller) returning id into step;
  insert into public.order_status_actors(history_id,business_id,actor_id,actor_name) values(step,o.business_id,caller,actor);
  return jsonb_build_object('id',o.id,'business_id',o.business_id,'status',o.status,'version',o.version,'subtotal_paise',o.subtotal_paise,'delivery_fee_paise',o.delivery_fee_paise,'total_paise',o.total_paise,'created_at',o.created_at);
end $$;

CREATE FUNCTION public.unregister_device_token(p_business_slug text, p_audience text, p_token text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); session uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform 1 from auth.users where id=caller for key share;
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
  begin session := (auth.jwt()->>'session_id')::uuid;
  exception when others then raise exception 'invalid session' using errcode='42501'; end;
  if session is null then raise exception 'invalid session' using errcode='42501'; end if;
  perform 1 from auth.sessions where id=session and user_id=caller and (not_after is null or not_after > clock_timestamp()) for share;
  if not found then raise exception 'invalid session' using errcode='42501'; end if;
  delete from public.device_tokens d using public.businesses b
  where b.slug=p_business_slug and d.business_id=b.id and d.audience=p_audience and d.token=p_token and d.user_id=caller and d.session_id=session;
end $$;

CREATE FUNCTION restaurant_settings_private.bump_version() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  new.settings_version := old.settings_version + 1;
  return new;
end $$;

CREATE FUNCTION restaurant_settings_private.save_opening_hours(p_business_slug text, p_opens_at time without time zone, p_closes_at time without time zone, p_expected_version integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare caller uuid := auth.uid(); b public.businesses%rowtype; closes time := p_closes_at;
begin
  if caller is null then raise exception 'authentication required' using errcode = '42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  select * into b from public.businesses where slug = p_business_slug for no key update;
  if not found then raise exception 'business unavailable' using errcode = '42501'; end if;
  perform 1 from public.business_memberships where business_id = b.id and user_id = caller and role = 'admin' for share;
  if not found then raise exception 'business unavailable' using errcode = '42501'; end if;
  if p_expected_version is null or p_expected_version <> b.settings_version then
    raise exception 'restaurant details changed; refresh before saving' using errcode = '40001';
  end if;
  if closes = time '24:00' then closes := time '00:00'; end if;
  if (p_opens_at is null) <> (closes is null) then
    raise exception 'Set both opening and closing times, or neither.' using errcode = '22023', detail = 'openingHours';
  end if;
  if p_opens_at is not null then
    if p_opens_at < time '00:00' or p_opens_at >= time '24:00' or extract(second from p_opens_at) <> 0 then
      raise exception 'Enter an opening time in whole minutes.' using errcode = '22023', detail = 'opensAt';
    end if;
    if closes < time '00:00' or closes >= time '24:00' or extract(second from closes) <> 0 then
      raise exception 'Enter a closing time in whole minutes.' using errcode = '22023', detail = 'closesAt';
    end if;
    if p_opens_at = closes or not (p_opens_at < closes or closes = time '00:00') then
      raise exception 'Closing must be after opening on the same day (midnight is allowed).' using errcode = '22023', detail = 'closesAt';
    end if;
  end if;
  update public.businesses set opens_at = p_opens_at, closes_at = closes where id = b.id returning * into b;
  return jsonb_build_object('opens_at', to_char(b.opens_at, 'HH24:MI'), 'closes_at', to_char(b.closes_at, 'HH24:MI'), 'settings_version', b.settings_version);
end $$;

CREATE FUNCTION public.save_opening_hours(p_business_slug text, p_opens_at time without time zone, p_closes_at time without time zone, p_expected_version integer) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select restaurant_settings_private.save_opening_hours(p_business_slug, p_opens_at, p_closes_at, p_expected_version)
$$;

CREATE FUNCTION restaurant_settings_private.save_settings(p_business_slug text, p_contact_phone text, p_whatsapp_phone text, p_delivery_fee_paise numeric, p_min_order_paise numeric, p_expected_version integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare caller uuid := auth.uid(); session uuid; b public.businesses%rowtype;
begin
  if caller is null then raise exception 'authentication required' using errcode = '42501'; end if;
  begin session := (auth.jwt()->>'session_id')::uuid;
  exception when others then raise exception 'invalid session' using errcode = '42501'; end;
  if session is null then raise exception 'invalid session' using errcode = '42501'; end if;
  perform 1 from auth.sessions where id = session and user_id = caller and (not_after is null or not_after > clock_timestamp()) for share;
  if not found then raise exception 'invalid session' using errcode = '42501'; end if;
  -- Same business lock as checkout/open-close: a concurrent checkout either
  -- uses the old accepted terms or receives the new quote, never mixed fields.
  select * into b from public.businesses where slug = p_business_slug for no key update;
  if not found then raise exception 'business unavailable' using errcode = '42501'; end if;
  perform 1 from public.business_memberships where business_id = b.id and user_id = caller and role = 'admin' for share;
  if not found then raise exception 'business unavailable' using errcode = '42501'; end if;
  if p_expected_version is null or p_expected_version <> b.settings_version then
    raise exception 'restaurant details changed; refresh before saving' using errcode = '40001';
  end if;
  -- Numeric arguments deliberately avoid integer coercion rounding fractional
  -- paise before validation. No writes occur until all four fields are valid.
  if p_contact_phone is null or p_contact_phone !~ '^\+91[1-9][0-9]{9}$' then
    raise exception 'Enter an Indian mobile or landline number.' using errcode = '22023', detail = 'contactPhone';
  end if;
  if p_whatsapp_phone is not null and p_whatsapp_phone !~ '^\+91[6-9][0-9]{9}$' then
    raise exception 'Enter an Indian mobile number or leave it empty.' using errcode = '22023', detail = 'whatsappPhone';
  end if;
  if p_delivery_fee_paise is null or p_delivery_fee_paise < 0 or p_delivery_fee_paise > 100000 or trunc(p_delivery_fee_paise) <> p_delivery_fee_paise then
    raise exception 'Enter a delivery fee from 0 to 1,000 rupees, in whole paise.' using errcode = '22023', detail = 'deliveryFeePaise';
  end if;
  if p_min_order_paise is null or p_min_order_paise < 0 or p_min_order_paise > 1000000 or trunc(p_min_order_paise) <> p_min_order_paise then
    raise exception 'Enter a minimum order from 0 to 10,000 rupees, in whole paise.' using errcode = '22023', detail = 'minOrderPaise';
  end if;
  update public.businesses set contact_phone = p_contact_phone, whatsapp_phone = p_whatsapp_phone,
    delivery_fee_paise = p_delivery_fee_paise::integer, min_order_paise = p_min_order_paise::integer
    where id = b.id returning * into b;
  return jsonb_build_object('contact_phone', b.contact_phone, 'whatsapp_phone', b.whatsapp_phone,
    'delivery_fee_paise', b.delivery_fee_paise, 'min_order_paise', b.min_order_paise, 'settings_version', b.settings_version);
end $_$;

CREATE FUNCTION public.save_restaurant_settings(p_business_slug text, p_contact_phone text, p_whatsapp_phone text, p_delivery_fee_paise numeric, p_min_order_paise numeric, p_expected_version integer) RETURNS jsonb
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  select restaurant_settings_private.save_settings(p_business_slug, p_contact_phone, p_whatsapp_phone,
    p_delivery_fee_paise, p_min_order_paise, p_expected_version)
$$;

CREATE FUNCTION session_rls_private.guard_direct_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if current_user = 'authenticated' then
    perform session_rls_private.require_active_session();
  end if;
  return null;
end $$;

CREATE FUNCTION session_rls_private.require_active_session() RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
declare claim text := auth.jwt()->>'session_id';
begin
  if auth.uid() is not null and claim ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform 1 from auth.sessions s
      where s.id = claim::uuid and s.user_id = auth.uid() and (s.not_after is null or s.not_after > clock_timestamp());
    if found then
      if exists (select 1 from customer_lifecycle_private.accounts a where a.customer_id = auth.uid() and a.state = 'deletion_pending') then
        raise exception 'account lifecycle pending' using errcode = 'PT409', detail = 'ACCOUNT_LIFECYCLE_PENDING';
      end if;
      return true;
    end if;
  end if;
  raise exception 'invalid session' using errcode = '42501', detail = 'INVALID_SESSION';
end $_$;
