-- #45. Auth is the canonical phone store. These rows admit and rate-limit a change;
-- they never write auth.users, migrate an account ID, or store a verification code.
create schema phone_change_private;
revoke all on schema phone_change_private from public, anon, authenticated, service_role;

create table phone_change_private.attempts (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null,
  ip_digest bytea,
  destination_digest bytea,
  created_at timestamptz not null default clock_timestamp(),
  hook_at timestamptz,
  sent_at timestamptz
);
alter table phone_change_private.attempts enable row level security;
revoke all on phone_change_private.attempts from public, anon, authenticated, service_role;
create index phone_change_attempts_customer on phone_change_private.attempts(customer_id, created_at desc);
create index phone_change_attempts_ip on phone_change_private.attempts(ip_digest, created_at desc) where ip_digest is not null;
create index phone_change_attempts_destination on phone_change_private.attempts(destination_digest, hook_at desc) where destination_digest is not null;
create index phone_change_attempts_expiry on phone_change_private.attempts(created_at);

-- The Edge Function supplies server-verified claims, never a user or session from the request body.
-- Lock order: users, sessions, accounts, IP advisory lock, destination advisory lock, attempt rows.
create function phone_change_private.require_customer_session(p_user uuid, p_session uuid, p_current text)
returns void language plpgsql security definer set search_path = '' as $$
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
revoke all on function phone_change_private.require_customer_session(uuid,uuid,text) from public, anon, authenticated, service_role;

create function public.claim_customer_phone_change(p_user uuid, p_session uuid, p_current text, p_destination text, p_ip inet)
returns jsonb language plpgsql security definer set search_path = '' as $$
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
end $$;

-- Called only by the verified Send SMS hook, before provider delivery. No Auth row locks:
-- GoTrue calls the hook from inside its own transaction, before recording the pending code.
create function public.admit_customer_phone_change_sms(p_user uuid, p_current text, p_destination text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update phone_change_private.attempts a set hook_at=clock_timestamp()
    where a.customer_id=p_user and a.destination_digest=sha256(convert_to(p_destination, 'UTF8'))
      and a.created_at > clock_timestamp() - interval '30 seconds' and a.hook_at is null
      and exists (select 1 from auth.users where id=p_user and phone=p_current)
      and exists (select 1 from auth.sessions where id=a.session_id and user_id=p_user
        and (not_after is null or not_after > clock_timestamp()));
  return found;
end $$;

-- A successful Auth request is usable only when the signed hook consumed its admission.
-- Confirmation accepts only the most recent successful challenge, from the session that started it.
create function public.customer_phone_change_ready(p_user uuid, p_session uuid, p_current text, p_destination text, p_attempt uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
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

-- Run hourly from a trusted scheduler. The two-hour cutoff leaves every quota
-- and challenge window intact, even if nobody ever returns to this account.
create function public.purge_expired_customer_phone_change_attempts()
returns bigint language sql security definer set search_path = '' as $$
  with removed as (
    delete from phone_change_private.attempts where created_at < statement_timestamp() - interval '2 hours'
    returning 1
  )
  select count(*) from removed;
$$;
revoke all on function public.purge_expired_customer_phone_change_attempts() from public, anon, authenticated, service_role;
grant execute on function public.purge_expired_customer_phone_change_attempts() to service_role;

revoke all on function public.claim_customer_phone_change(uuid,uuid,text,text,inet) from public, anon, authenticated, service_role;
revoke all on function public.admit_customer_phone_change_sms(uuid,text,text) from public, anon, authenticated, service_role;
revoke all on function public.customer_phone_change_ready(uuid,uuid,text,text,uuid) from public, anon, authenticated, service_role;
grant execute on function public.claim_customer_phone_change(uuid,uuid,text,text,inet) to service_role;
grant execute on function public.admit_customer_phone_change_sms(uuid,text,text) to service_role;
grant execute on function public.customer_phone_change_ready(uuid,uuid,text,text,uuid) to service_role;
