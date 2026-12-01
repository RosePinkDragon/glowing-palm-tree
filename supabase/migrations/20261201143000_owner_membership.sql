-- Owners add and remove other owners (#59, slice C1: database only; no Edge Function, services or screens).
--
-- Owner decisions (1 Dec): the audit keeps only the LAST 4 DIGITS of a phone; the owner name limit is 120 characters; adding
-- someone whose account is pending deletion is refused; removal revokes owner access for ONE restaurant only (the person's
-- customer sign-in, their other restaurants and their sessions are untouched).
--
-- 1. Name limit 1-120 on business_memberships.display_name AND order_status_actors.actor_name (transition_order copies the
--    membership name into the snapshot, so a 61-character owner name would otherwise fail every status change).
-- 2. owner_membership_events: the audit. RLS on, no grants; owners read it only through list_owner_events.
-- 3. Shared "usable owner" helpers (an admin member whose account is not deletion_pending). remove_owner and complete_add_owner
--    use them. request_account_deletion is NOT rewritten: its inline predicate is the same definition, and it already takes the
--    business lock before it re-checks (see "Lock protocol").
-- 4. list_owners, list_owner_events, remove_owner, prepare_add_owner (authenticated); complete_add_owner (service_role only).
--    Each is a private SECURITY DEFINER function (search_path '') behind a public SECURITY INVOKER wrapper.
-- 5. redact_owner_history_names also redacts the audit rows of a deleted account.
--
-- Lock protocol (extends docs/RELEASE.md; never reverse it):
--   remove_owner        users KEY SHARE -> sessions SHARE (require_active_session) -> businesses FOR NO KEY UPDATE -> every admin
--                       membership of the restaurant FOR UPDATE (user_id order) -> device tokens / outbox rows.
--   complete_add_owner  users KEY SHARE (actor, then target) -> target accounts row FOR SHARE -> businesses FOR NO KEY UPDATE ->
--                       memberships FOR UPDATE. The accounts SHARE lock conflicts with request_account_deletion's FOR UPDATE, so a
--                       target cannot become pending between the check and the commit of the new membership.
--   request_account_deletion (unchanged) takes accounts FOR UPDATE -> businesses FOR NO KEY UPDATE -> memberships, then flips the
--   state and deletes the memberships in one transaction. An owner is therefore never pending while still holding a membership
--   that another owner action can see once it holds the business lock, and the business lock serializes every owner change.
--
-- Error codes (SQLSTATE / detail; no names, numbers or ids in any message):
--   42501 OWNER_ACCESS_REQUIRED  not an active owner of that restaurant (also an unknown slug), or no longer one under the lock
--   42501 INVALID_SESSION        from require_active_session
--   22023 INVALID_TARGET | INVALID_PHONE | INVALID_DISPLAY_NAME | INVALID_REQUEST
--   PT409 CANNOT_REMOVE_SELF | LAST_USABLE_OWNER | ALREADY_OWNER | TARGET_PENDING_DELETION
--   PT404 TARGET_NOT_OWNER (remove) | TARGET_NOT_FOUND (complete_add_owner: no such Auth user)
--   PT429 RATE_LIMITED (prepare_add_owner)

-- 1. Name limit ---------------------------------------------------------------------------------------------------------------
alter table public.business_memberships drop constraint membership_display_name_valid;
alter table public.business_memberships add constraint membership_display_name_valid check (
  display_name = btrim(display_name) and char_length(display_name) between 1 and 120
  and display_name !~ '[[:cntrl:] ­ -​‎‏ -  ⁠⁦-⁩　﻿]');
alter table public.order_status_actors drop constraint order_status_actor_name_valid;
alter table public.order_status_actors add constraint order_status_actor_name_valid check (
  actor_name = btrim(actor_name) and char_length(actor_name) between 1 and 120
  and actor_name !~ '[[:cntrl:] ­ -​‎‏ -  ⁠⁦-⁩　﻿]');

-- Identical to the baseline function except the two messages (the limit is in the constraint, which maps by name).
create or replace function owner_settings_private.set_display_name(p_business_slug text, p_display_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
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

-- 2. The audit ----------------------------------------------------------------------------------------------------------------
-- One row per owner added or removed. Only the last four digits of the phone are ever stored. actor_id and target_id are cleared
-- (and the names replaced by "Former owner") when the account is deleted, by redact_owner_history_names; the foreign keys' SET NULL
-- is only a backstop for a direct Auth deletion. Never in Realtime. Owners read it through list_owner_events only.
create table public.owner_membership_events (
  id bigint generated always as identity primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  action text not null check (action in ('added','removed')),
  actor_id uuid references auth.users(id) on delete set null,
  actor_name text not null constraint owner_event_actor_name_valid check (
    actor_name = btrim(actor_name) and char_length(actor_name) between 1 and 120
    and actor_name !~ '[[:cntrl:] ­ -​‎‏ -  ⁠⁦-⁩　﻿]'),
  target_id uuid references auth.users(id) on delete set null,
  target_name text not null constraint owner_event_target_name_valid check (
    target_name = btrim(target_name) and char_length(target_name) between 1 and 120
    and target_name !~ '[[:cntrl:] ­ -​‎‏ -  ⁠⁦-⁩　﻿]'),
  target_phone_last4 char(4) check (target_phone_last4 ~ '^[0-9]{4}$'),
  created_at timestamptz not null default clock_timestamp()
);
create index owner_membership_events_business on public.owner_membership_events(business_id, created_at desc, id desc);
create index owner_membership_events_actor on public.owner_membership_events(actor_id) where actor_id is not null;
create index owner_membership_events_target on public.owner_membership_events(target_id) where target_id is not null;
alter table public.owner_membership_events enable row level security;
revoke all on public.owner_membership_events from public, anon, authenticated, service_role;

-- 3. Private schema, add-owner rate limit, shared helpers ----------------------------------------------------------------------
create schema owner_membership_private;
revoke all on schema owner_membership_private from public, anon, authenticated, service_role;
grant usage on schema owner_membership_private to authenticated, service_role;

-- Admitted prepare_add_owner calls (no phone, no name). Developers only: RLS on, no policy, no grant.
create table owner_membership_private.add_attempts (
  id bigint generated always as identity primary key,
  actor_id uuid not null references auth.users(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp()
);
create index owner_membership_add_attempts_actor on owner_membership_private.add_attempts(actor_id, created_at desc);
create index owner_membership_add_attempts_business on owner_membership_private.add_attempts(business_id, created_at desc);
alter table owner_membership_private.add_attempts enable row level security;
revoke all on owner_membership_private.add_attempts from public, anon, authenticated, service_role;

-- A usable owner is an admin member whose account is not pending deletion. Reads only; callers hold the business lock.
create function owner_membership_private.is_usable_owner(p_business uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.business_memberships m
    where m.business_id = p_business and m.user_id = p_user and m.role = 'admin'
      and not exists (select 1 from customer_lifecycle_private.accounts a where a.customer_id = m.user_id and a.state = 'deletion_pending'))
$$;
create function owner_membership_private.has_other_usable_owner(p_business uuid, p_excluding uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.business_memberships m
    where m.business_id = p_business and m.role = 'admin' and m.user_id is distinct from p_excluding
      and owner_membership_private.is_usable_owner(p_business, m.user_id))
$$;
-- Last four digits of an Auth phone (stored without the plus). Null when there is no phone.
create function owner_membership_private.phone_last4(p_user uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case when length(s.d) >= 4 then right(s.d, 4) end
  from (select regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g') d from auth.users u where u.id = p_user) s
$$;
revoke all on function owner_membership_private.is_usable_owner(uuid, uuid), owner_membership_private.has_other_usable_owner(uuid, uuid),
  owner_membership_private.phone_last4(uuid) from public, anon, authenticated, service_role;

-- 4a. list_owners ----------------------------------------------------------------------------------------------------------------
create function owner_membership_private.list_owners(p_business_slug text)
returns table (user_id uuid, display_name text, phone_last4 text, is_self boolean, added_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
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
create function public.list_owners(p_business_slug text)
returns table (user_id uuid, display_name text, phone_last4 text, is_self boolean, added_at timestamptz)
language sql stable security invoker set search_path = '' as $$ select * from owner_membership_private.list_owners(p_business_slug) $$;

-- 4b. list_owner_events (newest first; the limit is clamped to 1..100) -----------------------------------------------------------
create function owner_membership_private.list_owner_events(p_business_slug text, p_limit integer)
returns table (id bigint, action text, actor_name text, target_name text, target_phone_last4 text, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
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
create function public.list_owner_events(p_business_slug text, p_limit integer default 50)
returns table (id bigint, action text, actor_name text, target_name text, target_phone_last4 text, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$ select * from owner_membership_private.list_owner_events(p_business_slug, p_limit) $$;

-- 4c. remove_owner ---------------------------------------------------------------------------------------------------------------
create function owner_membership_private.remove_owner(p_business_slug text, p_user_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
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
create function public.remove_owner(p_business_slug text, p_user_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$ select owner_membership_private.remove_owner(p_business_slug, p_user_id) $$;

-- 4d. prepare_add_owner: the caller-side precheck the add-owner Edge Function runs BEFORE it creates any Auth user -------------------
-- Accepts a 10-digit Indian mobile (6-9 first), optionally with 0, 91 or +91 and spaces or dashes; returns it as +91XXXXXXXXXX.
-- Limits (admitted calls): 10 per owner and 30 per restaurant in the last hour. Refused calls are not counted (they roll back).
create function owner_membership_private.prepare_add_owner(p_business_slug text, p_phone text) returns jsonb
language plpgsql security definer set search_path = '' as $$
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
end $$;
create function public.prepare_add_owner(p_business_slug text, p_phone text) returns jsonb
language sql security invoker set search_path = '' as $$ select owner_membership_private.prepare_add_owner(p_business_slug, p_phone) $$;

-- 4e. complete_add_owner: trusted server code only, after the Edge Function created or found the Auth user ------------------------
-- The actor id comes from the Edge Function's verified JWT, never from request JSON. Idempotent: an existing owner is left exactly as
-- they are (name included) and no second audit row is written. The name is stored on the membership; profiles are never touched.
create function owner_membership_private.complete_add_owner(p_business_slug text, p_actor_id uuid, p_user_id uuid, p_display_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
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
create function public.complete_add_owner(p_business_slug text, p_actor_id uuid, p_user_id uuid, p_display_name text) returns jsonb
language sql security invoker set search_path = '' as $$
  select owner_membership_private.complete_add_owner(p_business_slug, p_actor_id, p_user_id, p_display_name) $$;

-- 5. Account deletion redacts the audit too -------------------------------------------------------------------------------------
-- Identical to the baseline function plus two statements; the return value still counts only order steps. Grants are kept by REPLACE.
create or replace function public.redact_owner_history_names(p_user_id uuid) returns integer
language plpgsql security definer set search_path = '' as $$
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

-- 6. Grants -------------------------------------------------------------------------------------------------------------------
revoke all on function
  owner_membership_private.list_owners(text), public.list_owners(text),
  owner_membership_private.list_owner_events(text, integer), public.list_owner_events(text, integer),
  owner_membership_private.remove_owner(text, uuid), public.remove_owner(text, uuid),
  owner_membership_private.prepare_add_owner(text, text), public.prepare_add_owner(text, text),
  owner_membership_private.complete_add_owner(text, uuid, uuid, text), public.complete_add_owner(text, uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function
  owner_membership_private.list_owners(text), public.list_owners(text),
  owner_membership_private.list_owner_events(text, integer), public.list_owner_events(text, integer),
  owner_membership_private.remove_owner(text, uuid), public.remove_owner(text, uuid),
  owner_membership_private.prepare_add_owner(text, text), public.prepare_add_owner(text, text)
  to authenticated;
grant execute on function
  owner_membership_private.complete_add_owner(text, uuid, uuid, text), public.complete_add_owner(text, uuid, uuid, text)
  to service_role;
