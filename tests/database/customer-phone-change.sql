begin;
insert into auth.users(id,phone) values
 ('45000000-0000-4000-8000-000000000001','916000000041'),
 ('45000000-0000-4000-8000-000000000002','916000000042'),
 ('45000000-0000-4000-8000-000000000003','916000000043');
insert into auth.sessions(id,user_id) values ('45000000-0000-4000-8000-000000000004','45000000-0000-4000-8000-000000000001');
insert into auth.sessions(id,user_id,not_after)
values ('45000000-0000-4000-8000-000000000005','45000000-0000-4000-8000-000000000001',clock_timestamp() - interval '1 minute');
insert into public.business_memberships(business_id,user_id,role)
  select id,'45000000-0000-4000-8000-000000000002','admin' from public.businesses where slug='ammu-sammu';
insert into public.profiles(user_id,full_name) values ('45000000-0000-4000-8000-000000000001','Fixture Customer');
insert into public.customer_businesses(customer_id,business_id)
  select '45000000-0000-4000-8000-000000000001',id from public.businesses where slug in ('ammu-sammu','kokani-dine-inn');

select public.test_assert(not has_function_privilege('authenticated','public.claim_customer_phone_change(uuid,uuid,text,text,inet)','execute')
  and not has_function_privilege('anon','public.claim_customer_phone_change(uuid,uuid,text,text,inet)','execute')
  and not has_function_privilege('authenticated','public.admit_customer_phone_change_sms(uuid,text,text)','execute')
  and not has_function_privilege('authenticated','public.customer_phone_change_ready(uuid,uuid,text,text,uuid)','execute')
  and not has_function_privilege('authenticated','public.purge_expired_customer_phone_change_attempts()','execute'),
  'the client cannot query availability, admit an OTP, or confirm an attempt');
set local role service_role;
do $$
declare
  customer uuid := '45000000-0000-4000-8000-000000000001';
  second_customer uuid := '45000000-0000-4000-8000-000000000003';
  other_session uuid := '45000000-0000-4000-8000-000000000004';
  session_id uuid := auth.implicit_session(customer);
  current_phone text := '916000000041';
  destination text := '916000000044';
  ip inet := '192.0.2.45';
  attempt uuid;
  invalid_session uuid;
  invalid_phone text;
begin
  begin
    perform public.claim_customer_phone_change(customer,auth.implicit_session(second_customer),current_phone,destination,ip);
    raise exception 'foreign session accepted';
  exception when insufficient_privilege then null;
  end;
  invalid_session := '45000000-0000-4000-8000-000000000005';
  begin
    perform public.claim_customer_phone_change(customer,invalid_session,current_phone,destination,ip);
    raise exception 'expired session accepted';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.claim_customer_phone_change(customer,session_id,'916000000049',destination,ip);
    raise exception 'stale current phone accepted';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.claim_customer_phone_change('45000000-0000-4000-8000-000000000002',
      auth.implicit_session('45000000-0000-4000-8000-000000000002'),'916000000042',destination,ip);
    raise exception 'owner account accepted by the customer endpoint';
  exception when insufficient_privilege then null;
  end;
  foreach invalid_phone in array array[null,'91600000004','6000000044','+916000000044','915000000044']::text[] loop
    begin
      perform public.claim_customer_phone_change(customer,session_id,current_phone,invalid_phone,ip);
      raise exception 'invalid destination accepted';
    exception when invalid_parameter_value then null;
    end;
  end loop;
  perform public.test_assert(public.claim_customer_phone_change(customer,session_id,current_phone,'916000000042',ip)->>'outcome'='number_in_use', 'existing phone refused');
  perform public.test_assert(public.claim_customer_phone_change(customer,session_id,current_phone,current_phone,ip)->>'outcome'='same_number', 'same number refused');
  attempt := (public.claim_customer_phone_change(customer,session_id,current_phone,destination,ip)->>'attempt_id')::uuid;
  perform public.test_assert(attempt is not null, 'the free number was admitted');
  perform public.test_assert(not public.customer_phone_change_ready(customer,session_id,current_phone,destination,attempt), 'an unsent challenge cannot be recorded as sent');
  perform public.test_assert(not public.admit_customer_phone_change_sms(customer,current_phone,'916000000045'), 'hook refuses any unapproved number');
  perform public.test_assert(public.admit_customer_phone_change_sms(customer,current_phone,destination), 'hook accepts the admitted change once');
  perform public.test_assert(not public.admit_customer_phone_change_sms(customer,current_phone,destination), 'hook rejects replay');
  perform public.test_assert(public.customer_phone_change_ready(customer,session_id,current_phone,destination,attempt), 'a delivered hook can finish the start');
  perform public.test_assert(not public.customer_phone_change_ready(customer,other_session,current_phone,destination,null), 'even a live session of the same customer cannot confirm another session challenge');
  perform public.test_assert(public.customer_phone_change_ready(customer,session_id,current_phone,destination,null), 'the initiating session can verify the sent destination');
  perform public.test_assert(public.claim_customer_phone_change(second_customer,auth.implicit_session(second_customer),'916000000043',destination,ip)->>'outcome'='rate_limited', 'overlapping destinations cannot create two pending Auth challenges');
  perform public.test_assert(public.claim_customer_phone_change(customer,session_id,current_phone,'916000000049',ip)->>'outcome'='rate_limited', 'same and duplicate attempts used the user quota');
end $$;
reset role;
insert into auth.users(id, phone)
  select ('45000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, '916000000' || lpad(i::text, 3, '0')
  from generate_series(100,112) i;
set local role service_role;
do $$
declare actor uuid; i int;
begin
  for i in 100..112 loop
    actor := ('45000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid;
    perform public.test_assert(public.claim_customer_phone_change(actor,auth.implicit_session(actor),
      '916000000' || lpad(i::text, 3, '0'),'916000000042','192.0.2.46')->>'outcome'
      = case when i=112 then 'rate_limited' else 'number_in_use' end, 'collision lookups share the IP quota across accounts');
  end loop;
end $$;
reset role;

insert into auth.users(id,phone)
  select ('45000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, '916000000' || lpad(i::text, 3, '0')
    from generate_series(201,206) i;
do $$
declare
  customer uuid := '45000000-0000-4000-8000-000000000201';
  other_customer uuid := '45000000-0000-4000-8000-000000000202';
  session_id uuid := auth.implicit_session(customer);
  phone text := '916000000201';
  destination text := '916000000209';
  attempt uuid;
begin
  attempt := (public.claim_customer_phone_change(customer,session_id,phone,destination,null)->>'attempt_id')::uuid;
  update phone_change_private.attempts set created_at=clock_timestamp() - interval '29 seconds' where id=attempt;
  perform public.test_assert(public.claim_customer_phone_change(customer,session_id,phone,'916000000208',null)->>'outcome'='rate_limited',
    'the customer cooldown still applies at 29 seconds');
  perform public.test_assert(public.admit_customer_phone_change_sms(customer,phone,destination), 'the send admission is still live at 29 seconds');
  perform public.test_assert(public.customer_phone_change_ready(customer,session_id,phone,destination,attempt), 'the send can be recorded');
  update phone_change_private.attempts set created_at=clock_timestamp() - interval '30 seconds' where id=attempt;
  perform public.test_assert(public.claim_customer_phone_change(customer,session_id,phone,'916000000208',null)->>'outcome'='allowed',
    'the customer cooldown expires at 30 seconds');
  update phone_change_private.attempts set sent_at=clock_timestamp() - interval '9 minutes 59 seconds' where id=attempt;
  perform public.test_assert(public.customer_phone_change_ready(customer,session_id,phone,destination,null), 'confirmation is live just before 10 minutes');
  update phone_change_private.attempts set sent_at=clock_timestamp() - interval '10 minutes' where id=attempt;
  perform public.test_assert(not public.customer_phone_change_ready(customer,session_id,phone,destination,null), 'confirmation expires at 10 minutes');
  update phone_change_private.attempts set hook_at=clock_timestamp() - interval '10 minutes 59 seconds' where id=attempt;
  perform public.test_assert(public.claim_customer_phone_change(other_customer,auth.implicit_session(other_customer),'916000000202',destination,null)->>'outcome'='rate_limited',
    'the destination remains reserved just before 11 minutes');
  update phone_change_private.attempts set hook_at=clock_timestamp() - interval '11 minutes' where id=attempt;
  attempt := (public.claim_customer_phone_change(other_customer,auth.implicit_session(other_customer),'916000000202',destination,null)->>'attempt_id')::uuid;
  perform public.test_assert(attempt is not null, 'the destination reservation expires at 11 minutes');
  update phone_change_private.attempts set created_at=clock_timestamp() - interval '30 seconds' where id=attempt;
  perform public.test_assert(not public.admit_customer_phone_change_sms(other_customer,'916000000202',destination), 'the send admission expires at 30 seconds');
end $$;

do $$
declare
  destination text := '916000000210';
  actor uuid;
  phone text;
  attempt uuid;
  stale_id uuid;
  i int;
begin
  for i in 203..205 loop
    actor := ('45000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid;
    phone := '916000000' || lpad(i::text, 3, '0');
    attempt := (public.claim_customer_phone_change(actor,auth.implicit_session(actor),phone,destination,null)->>'attempt_id')::uuid;
    perform public.test_assert(attempt is not null and public.admit_customer_phone_change_sms(actor,phone,destination), 'each of three sends can be admitted');
    if i=203 then stale_id := attempt; end if;
    update phone_change_private.attempts set created_at=clock_timestamp() - (i-202) * interval '12 minutes',
      hook_at=clock_timestamp() - (i-202) * interval '12 minutes' where id=attempt;
  end loop;
  actor := '45000000-0000-4000-8000-000000000206';
  perform public.test_assert(public.claim_customer_phone_change(actor,auth.implicit_session(actor),'916000000206',destination,null)->>'outcome'='rate_limited',
    'a fourth account cannot trigger another provider send to the same number within an hour');
  update phone_change_private.attempts set created_at=clock_timestamp() - interval '1 hour', hook_at=clock_timestamp() - interval '1 hour'
    where id=stale_id;
  perform public.test_assert(public.claim_customer_phone_change(actor,auth.implicit_session(actor),'916000000206',destination,null)->>'outcome'='allowed',
    'the destination cap releases a slot at one hour');
  perform public.test_assert(public.purge_expired_customer_phone_change_attempts()=0, 'purge preserves all recent attempts');
  update phone_change_private.attempts set created_at=clock_timestamp() - interval '2 hours 1 second' where id=stale_id;
  perform public.test_assert(public.purge_expired_customer_phone_change_attempts()=1, 'purge counts the inactive customer’s stale attempt');
  perform public.test_assert(not exists(select 1 from phone_change_private.attempts where id=stale_id), 'purge removes the row regardless of customer activity');
end $$;

select public.test_assert((select phone='916000000041' from auth.users where id='45000000-0000-4000-8000-000000000001'), 'starting never changes the phone');
-- The Auth provider verifies the code then updates its own canonical row. The local Auth fixture models that write.
update auth.users set phone='916000000044' where id='45000000-0000-4000-8000-000000000001';
select public.test_assert((select full_name='Fixture Customer' from public.profiles where user_id='45000000-0000-4000-8000-000000000001')
 and (select count(*)=2 from public.customer_businesses where customer_id='45000000-0000-4000-8000-000000000001'),
 'the Auth user ID continues to own the profile and both restaurant links after the canonical phone changes');
rollback;
