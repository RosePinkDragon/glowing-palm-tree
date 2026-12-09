begin;
insert into auth.users(id,phone) values
 ('45000000-0000-4000-8000-000000000001','916000000041'),
 ('45000000-0000-4000-8000-000000000002','916000000042'),
 ('45000000-0000-4000-8000-000000000003','916000000043');
insert into auth.sessions(id,user_id) values ('45000000-0000-4000-8000-000000000004','45000000-0000-4000-8000-000000000001');
insert into public.profiles(user_id,full_name) values ('45000000-0000-4000-8000-000000000001','Fixture Customer');
insert into public.customer_businesses(customer_id,business_id)
  select '45000000-0000-4000-8000-000000000001',id from public.businesses where slug in ('ammu-sammu','kokani-dine-inn');

select public.test_assert(not has_function_privilege('authenticated','public.claim_customer_phone_change(uuid,uuid,text,text,inet)','execute')
  and not has_function_privilege('anon','public.claim_customer_phone_change(uuid,uuid,text,text,inet)','execute')
  and not has_function_privilege('authenticated','public.admit_customer_phone_change_sms(uuid,text,text)','execute')
  and not has_function_privilege('authenticated','public.customer_phone_change_ready(uuid,uuid,text,text,uuid)','execute'),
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
begin
  begin
    perform public.claim_customer_phone_change(customer,auth.implicit_session(second_customer),current_phone,destination,ip);
    raise exception 'foreign session accepted';
  exception when insufficient_privilege then null;
  end;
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
select public.test_assert((select phone='916000000041' from auth.users where id='45000000-0000-4000-8000-000000000001'), 'starting never changes the phone');
-- The Auth provider verifies the code then updates its own canonical row. The local Auth fixture models that write.
update auth.users set phone='916000000044' where id='45000000-0000-4000-8000-000000000001';
select public.test_assert((select full_name='Fixture Customer' from public.profiles where user_id='45000000-0000-4000-8000-000000000001')
 and (select count(*)=2 from public.customer_businesses where customer_id='45000000-0000-4000-8000-000000000001'),
 'the Auth user ID continues to own the profile and both restaurant links after the canonical phone changes');
rollback;
