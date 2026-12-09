-- Checkout budget: 50 orders an hour, and owner-visible diagnostics and recovery (#216, criterion 5).
--
-- Owner decisions (3 Dec): the budget is 50 new orders per customer per restaurant per rolling hour (was 20), kept in
-- offers_private.order_budget_limit() as the single source of truth; an owner can check and reset a customer's budget for THEIR
-- restaurant from the owners' app.
--
-- 1. order_budget_limit() returns 50. Enforcement (enforce_order_budget) and the support RPC (manage_order_budget) already read it.
-- 2. owner_check_order_budget / owner_reset_order_budget (authenticated; public SECURITY INVOKER wrappers over one private SECURITY
--    DEFINER function, search_path ''). Both reuse public.manage_order_budget for the count and the reset.
-- 3. offers_private.owner_budget_attempts (rate limit, no phone) and offers_private.owner_budget_audit (one row per reset, last four
--    digits only). RLS on, no grants; developers read them in the SQL editor.
--
-- Account-existence oracle: the customer is found by phone among customers LINKED to this restaurant (customer_businesses, state
-- 'active', account not pending deletion) and nowhere else. Every other case (unknown number, a customer of another restaurant,
-- a customer who left, an account being deleted) returns the same {"found": false}. The lookup is rate limited per owner (30 an hour,
-- found or not; the attempt is recorded before the lookup and a not-found answer is a normal return, so it is counted).
--
-- Lock order (extends docs/RELEASE.md; never reverse it):
--   users KEY SHARE -> sessions SHARE (require_active_session) -> advisory lock "owner-budget:actor" (per owner, rate limit)
--   -> [reset only] accounts FOR UPDATE of the customer (lock_account, as checkout does) -> businesses FOR KEY SHARE
--   -> the caller's admin membership FOR SHARE (re-checked under the locks BEFORE any answer, found or not) -> order_budget_resets
--   row (inside manage_order_budget). The account lock cannot move after the membership lock: request_account_deletion of an owner
--   who is also this customer takes accounts and then memberships, so that order would be a cycle.
--   remove_owner takes businesses FOR NO KEY UPDATE and then memberships FOR UPDATE; it conflicts only with the membership FOR SHARE,
--   and nothing that holds the membership lock waits for an accounts or advisory lock that the reset holds, so there is no cycle.
--
-- Errors (SQLSTATE / detail; no phone, name or id in any message):
--   42501 OWNER_ACCESS_REQUIRED (not an active owner of that restaurant, an unknown slug, or no longer one under the lock)
--   42501 INVALID_SESSION       from require_active_session
--   22023 INVALID_PHONE         not a 10-digit Indian mobile (+91, 91 and a leading 0 are accepted)
--   PT429 RATE_LIMITED          more than 30 lookups in the last hour (the refused call is not counted)

-- 1. The limit ----------------------------------------------------------------------------------------------------------------
create or replace function offers_private.order_budget_limit() returns integer
language sql immutable set search_path = '' as $$
  select 50
$$;

-- 2. Tables -------------------------------------------------------------------------------------------------------------------
create table offers_private.owner_budget_attempts (
  id bigint generated always as identity primary key,
  actor_id uuid not null references auth.users(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp()
);
create index owner_budget_attempts_actor on offers_private.owner_budget_attempts(actor_id, created_at desc);
create index owner_budget_attempts_business on offers_private.owner_budget_attempts(business_id);
alter table offers_private.owner_budget_attempts enable row level security;
revoke all on table offers_private.owner_budget_attempts from public, anon, authenticated, service_role;

-- Only the last four digits of the phone are stored. The row goes with the customer's account; the owner who reset it stays as long as theirs does.
create table offers_private.owner_budget_audit (
  id bigint generated always as identity primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  actor_id uuid references auth.users(id) on delete set null,
  customer_id uuid not null references auth.users(id) on delete cascade,
  customer_phone_last4 char(4) not null check (customer_phone_last4 ~ '^[0-9]{4}$'),
  used_before integer not null check (used_before >= 0),
  created_at timestamptz not null default clock_timestamp()
);
create index owner_budget_audit_business on offers_private.owner_budget_audit(business_id, created_at desc);
create index owner_budget_audit_actor on offers_private.owner_budget_audit(actor_id) where actor_id is not null;
create index owner_budget_audit_customer on offers_private.owner_budget_audit(customer_id);
alter table offers_private.owner_budget_audit enable row level security;
revoke all on table offers_private.owner_budget_audit from public, anon, authenticated, service_role;

-- 3. The owner RPC ------------------------------------------------------------------------------------------------------------
create function offers_private.owner_order_budget(p_business_slug text, p_customer_phone text, p_reset boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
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
end $$;

create function public.owner_check_order_budget(p_business_slug text, p_customer_phone text) returns jsonb
language sql security invoker set search_path = '' as $$ select offers_private.owner_order_budget(p_business_slug, p_customer_phone, false) $$;
create function public.owner_reset_order_budget(p_business_slug text, p_customer_phone text) returns jsonb
language sql security invoker set search_path = '' as $$ select offers_private.owner_order_budget(p_business_slug, p_customer_phone, true) $$;

-- 4. Grants -------------------------------------------------------------------------------------------------------------------
revoke all on function offers_private.owner_order_budget(text, text, boolean),
  public.owner_check_order_budget(text, text), public.owner_reset_order_budget(text, text) from public, anon, authenticated, service_role;
grant execute on function offers_private.owner_order_budget(text, text, boolean),
  public.owner_check_order_budget(text, text), public.owner_reset_order_budget(text, text) to authenticated;
