-- Drops the customer notification feed (#306). Customers see order status on the order details page and in "Your orders",
-- so the separate list is gone from both customer apps. public.customer_notifications was written only by the
-- record_customer_notification trigger and read only by the list/mark-read/count RPCs, so every object below belongs to the
-- feed alone. Push notifications are untouched: queue_order_notification, notification_outbox, device_tokens and their
-- functions stay. Nothing here uses CASCADE, so an unexpected dependent object makes the migration fail instead of vanishing.

-- 1. Stop the two callers of the feed purge. Both are the latest definitions (leave_business: baseline; clear_account_active_data:
-- 20261126210000_account_deletion) minus the purge_customer_notifications call. Lock order, grants and every other step are unchanged,
-- and create or replace keeps the existing owner and grants.
create or replace function customer_lifecycle_private.leave_business(p_business_slug text,p_request_id uuid,p_generation uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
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

-- cutoff is no longer read here; the signature stays because request_account_deletion and the finisher pass it.
create or replace function customer_lifecycle_private.clear_account_active_data(caller uuid, cutoff timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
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

-- 2. Drop the feed. Order: the trigger on orders, the functions (list_customer_notifications returns the table's row type, so it
-- must go before the table), then the table's own triggers and policies, then the table
-- (its require_active_session trigger, grants, indexes and unique constraint go with it).
drop trigger record_customer_notification on public.orders;
drop function public.record_customer_notification();
drop function public.list_customer_notifications(text, integer, timestamptz, uuid);
drop function public.mark_customer_notification_read(text, uuid);
drop function public.mark_all_customer_notifications_read(text);
drop function public.customer_notification_unread_count(text);
drop function public.purge_expired_customer_notifications();
drop function public.purge_customer_notifications(uuid, uuid, timestamptz);
drop trigger protect_customer_notification_read on public.customer_notifications;
drop function public.protect_customer_notification_read();
drop policy customer_notifications_own_select on public.customer_notifications;
drop policy customer_notifications_own_read on public.customer_notifications;
drop table public.customer_notifications;
