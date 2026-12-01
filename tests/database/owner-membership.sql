\set ON_ERROR_STOP on
-- Owners add and remove other owners (#59 slice C1). Self-contained; everything rolls back.
-- Users: 1 A, 2 B, 3 C own Ammu Sammu (B also owns Kokani Dine Inn); 4 D owns Kokani Dine Inn only; 5 is a customer;
-- 6 T is added later; 7 P is pending deletion; 8 U gets a 120-character name; 9 X has no phone.
begin;
create function public.om_user(n integer) returns uuid language sql immutable as $$ select ('59000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid $$;
-- Run the statement as role r (and user n when not null); it must fail with this SQLSTATE and detail.
create function public.om_fails(r text, n integer, stmt text, state text, what text) returns void language plpgsql as $$
declare d text; m text;
begin
  perform set_config('request.jwt.claim.sub', coalesce(public.om_user(n)::text,''), false);
  perform set_config('request.jwt.claims','',false);
  execute format('set local role %I', r);
  begin execute stmt; reset role; raise exception 'accepted: %', stmt;
  exception when others then
    get stacked diagnostics d = pg_exception_detail; m = sqlerrm; reset role;
    if sqlstate = state and coalesce(d,'') = coalesce(what,'') then return; end if;
    raise exception 'expected % / % but got % / % (%) for %', state, what, sqlstate, d, m, stmt;
  end;
end $$;
create function public.om_as(n integer) returns void language plpgsql as $$ begin
  perform set_config('request.jwt.claim.sub', public.om_user(n)::text, false); perform set_config('request.jwt.claims','',false); end $$;

delete from public.business_memberships;
insert into auth.users(id,phone) values
 (public.om_user(1),'919800000001'),(public.om_user(2),'919800000002'),(public.om_user(3),'919800000003'),(public.om_user(4),'919800000004'),
 (public.om_user(5),'919800000005'),(public.om_user(6),'919812345678'),(public.om_user(7),'919800000007'),(public.om_user(8),'919800000008'),(public.om_user(9),null);
insert into public.business_memberships(business_id,user_id,role,display_name,created_at) values
 ('10000000-0000-4000-8000-000000000001',public.om_user(1),'admin','Owner A','2026-01-01'),
 ('10000000-0000-4000-8000-000000000001',public.om_user(2),'admin','Owner B','2026-01-02'),
 ('10000000-0000-4000-8000-000000000001',public.om_user(3),'admin','Owner C','2026-01-03'),
 ('10000000-0000-4000-8000-000000000002',public.om_user(2),'admin','Owner B Kokani','2026-01-04'),
 ('10000000-0000-4000-8000-000000000002',public.om_user(4),'admin','Owner D','2026-01-05');

-- Grants and shape --------------------------------------------------------------------------------------------------------------
do $$ declare f text; t text; begin
  foreach f in array array['public.list_owners(text)','owner_membership_private.list_owners(text)','public.list_owner_events(text,integer)','owner_membership_private.list_owner_events(text,integer)',
      'public.remove_owner(text,uuid)','owner_membership_private.remove_owner(text,uuid)','public.prepare_add_owner(text,text)','owner_membership_private.prepare_add_owner(text,text)'] loop
    perform public.test_assert(has_function_privilege('authenticated',f,'execute') and not has_function_privilege('anon',f,'execute') and not has_function_privilege('service_role',f,'execute'),'authenticated-only '||f);
  end loop;
  foreach f in array array['public.complete_add_owner(text,uuid,uuid,text)','owner_membership_private.complete_add_owner(text,uuid,uuid,text)'] loop
    perform public.test_assert(has_function_privilege('service_role',f,'execute') and not has_function_privilege('authenticated',f,'execute') and not has_function_privilege('anon',f,'execute'),'service_role-only '||f);
  end loop;
  foreach f in array array['owner_membership_private.is_usable_owner(uuid,uuid)','owner_membership_private.has_other_usable_owner(uuid,uuid)','owner_membership_private.phone_last4(uuid)'] loop
    perform public.test_assert(not has_function_privilege('authenticated',f,'execute') and not has_function_privilege('anon',f,'execute') and not has_function_privilege('service_role',f,'execute'),'helper has no client grant '||f);
  end loop;
  foreach f in array array['public.list_owners(text)','public.list_owner_events(text,integer)','public.remove_owner(text,uuid)','public.prepare_add_owner(text,text)','public.complete_add_owner(text,uuid,uuid,text)'] loop
    perform public.test_assert(not (select prosecdef from pg_proc where oid=f::regprocedure) and (select proconfig @> array['search_path=""'] from pg_proc where oid=f::regprocedure),'invoker wrapper with empty path '||f);
  end loop;
  foreach f in array array['owner_membership_private.list_owners(text)','owner_membership_private.list_owner_events(text,integer)','owner_membership_private.remove_owner(text,uuid)','owner_membership_private.prepare_add_owner(text,text)','owner_membership_private.complete_add_owner(text,uuid,uuid,text)'] loop
    perform public.test_assert((select prosecdef and proconfig @> array['search_path=""'] from pg_proc where oid=f::regprocedure),'definer with empty path '||f);
  end loop;
  foreach t in array array['public.owner_membership_events','owner_membership_private.add_attempts'] loop
    perform public.test_assert((select relrowsecurity from pg_class where oid=t::regclass),'RLS on '||t);
    perform public.test_assert(not has_table_privilege('anon',t,'select,insert,update,delete') and not has_table_privilege('authenticated',t,'select') and not has_table_privilege('authenticated',t,'insert')
      and not has_table_privilege('authenticated',t,'update') and not has_table_privilege('authenticated',t,'delete') and not has_table_privilege('service_role',t,'select') and not has_table_privilege('service_role',t,'insert'),'no direct grants on '||t);
  end loop;
  perform public.test_assert(not has_schema_privilege('anon','owner_membership_private','usage'),'anon has no private schema usage');
  perform public.test_assert((select array_agg(column_name::text order by ordinal_position) from information_schema.columns where table_schema='public' and table_name='owner_membership_events')
    = array['id','business_id','action','actor_id','actor_name','target_id','target_name','target_phone_last4','created_at'],'audit has no column that could hold a full phone');
  perform public.test_assert((select count(*)=0 from pg_publication_tables where tablename in ('owner_membership_events','add_attempts')),'audit is outside Realtime');
end $$;
select public.om_fails('authenticated',1,'select * from public.owner_membership_events','42501',null);
select public.om_fails('authenticated',1,$$select public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(6),'Nope')$$,'42501',null);
select public.om_fails('anon',null,$$select * from public.list_owners('ammu-sammu')$$,'42501',null);

-- list_owners / list_owner_events scoping -----------------------------------------------------------------------------------------
select public.om_as(1); set local role authenticated;
select public.test_assert((select count(*)=3 and count(*) filter (where is_self)=1 and bool_and(is_self = (user_id=public.om_user(1))) from public.list_owners('ammu-sammu')),'owner lists the three owners, self marked');
select public.test_assert((select array_agg(display_name order by added_at) = array['Owner A','Owner B','Owner C'] and array_agg(phone_last4 order by added_at) = array['0001','0002','0003'] from public.list_owners('ammu-sammu')),'names and last four digits, oldest first');
select public.test_assert(not exists(select 1 from public.list_owners('ammu-sammu') x where to_jsonb(x)::text ~ '98[0-9]{8}'),'no full phone in the list');
select public.test_assert((select count(*)=0 from public.list_owner_events('ammu-sammu',10)),'no events yet');
reset role;
select public.om_fails('authenticated',5,$$select * from public.list_owners('ammu-sammu')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',4,$$select * from public.list_owners('ammu-sammu')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',4,$$select * from public.list_owner_events('ammu-sammu',10)$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',5,$$select * from public.list_owner_events('ammu-sammu',10)$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',1,$$select * from public.list_owners('no-such-restaurant')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',1,$$select * from public.list_owners(null)$$,'42501','OWNER_ACCESS_REQUIRED');
-- A dead session is refused with the stable code.
update auth.sessions set not_after = now() - interval '1 minute' where user_id = public.om_user(3);
select public.om_fails('authenticated',3,$$select * from public.list_owners('ammu-sammu')$$,'42501','INVALID_SESSION');
select public.om_fails('authenticated',3,$$select public.remove_owner('ammu-sammu',public.om_user(2))$$,'42501','INVALID_SESSION');
update auth.sessions set not_after = null where user_id = public.om_user(3);

-- remove_owner ---------------------------------------------------------------------------------------------------------------------
-- B's tokens and jobs: admin at Ammu Sammu (must go), customer at Ammu Sammu and admin at Kokani (must stay).
insert into public.orders(id,business_id,customer_id,status,customer_name,customer_phone,delivery_address_line,latitude,longitude,address_label,address_house,address_street_area,address_location_source,saved_address_id,saved_address_version,subtotal_paise,delivery_fee_paise,total_paise,idempotency_key,request_hash)
 values ('59000000-0000-4000-9000-000000000001','10000000-0000-4000-8000-000000000001',public.om_user(5),'placed','Customer','9800000005','Line',19.03,73.02,'home','House','Road','pin',gen_random_uuid(),1,100,0,100,gen_random_uuid(),'om-hash');
insert into public.device_tokens(id,user_id,business_id,audience,token) values
 ('59000000-0000-4000-d000-000000000001',public.om_user(2),'10000000-0000-4000-8000-000000000001','admin','b-admin-ammu'),
 ('59000000-0000-4000-d000-000000000002',public.om_user(2),'10000000-0000-4000-8000-000000000001','customer','b-customer-ammu'),
 ('59000000-0000-4000-d000-000000000003',public.om_user(2),'10000000-0000-4000-8000-000000000002','admin','b-admin-kokani'),
 ('59000000-0000-4000-d000-000000000004',public.om_user(3),'10000000-0000-4000-8000-000000000001','admin','c-admin-ammu');
insert into public.notification_outbox(id,device_token_id,order_id,audience,completed_at) values
 ('59000000-0000-4000-e000-000000000001','59000000-0000-4000-d000-000000000001','59000000-0000-4000-9000-000000000001','admin',null),
 ('59000000-0000-4000-e000-000000000002','59000000-0000-4000-d000-000000000001','59000000-0000-4000-9000-000000000001','admin',now()),
 ('59000000-0000-4000-e000-000000000003','59000000-0000-4000-d000-000000000002','59000000-0000-4000-9000-000000000001','customer',null),
 ('59000000-0000-4000-e000-000000000004','59000000-0000-4000-d000-000000000003','59000000-0000-4000-9000-000000000001','admin',null),
 ('59000000-0000-4000-e000-000000000005','59000000-0000-4000-d000-000000000004','59000000-0000-4000-9000-000000000001','admin',null);
-- A name B already put on past order history.
insert into public.order_status_history(order_id,status,changed_by) values ('59000000-0000-4000-9000-000000000001','accepted',public.om_user(2));
insert into public.order_status_actors(history_id,business_id,actor_id,actor_name)
 select id,'10000000-0000-4000-8000-000000000001',public.om_user(2),'Owner B' from public.order_status_history where order_id='59000000-0000-4000-9000-000000000001' and changed_by=public.om_user(2);

select public.om_fails('authenticated',1,$$select public.remove_owner('ammu-sammu',public.om_user(1))$$,'PT409','CANNOT_REMOVE_SELF');
select public.om_fails('authenticated',1,$$select public.remove_owner('ammu-sammu',null)$$,'22023','INVALID_TARGET');
select public.om_fails('authenticated',1,$$select public.remove_owner('ammu-sammu',public.om_user(5))$$,'PT404','TARGET_NOT_OWNER');
select public.om_fails('authenticated',1,$$select public.remove_owner('ammu-sammu',public.om_user(4))$$,'PT404','TARGET_NOT_OWNER');
select public.om_fails('authenticated',5,$$select public.remove_owner('ammu-sammu',public.om_user(2))$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',4,$$select public.remove_owner('ammu-sammu',public.om_user(2))$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',1,$$select public.remove_owner('no-such-restaurant',public.om_user(2))$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('anon',null,$$select public.remove_owner('ammu-sammu',public.om_user(2))$$,'42501',null);
select public.test_assert((select count(*)=3 from public.business_memberships where business_id='10000000-0000-4000-8000-000000000001') and not exists(select 1 from public.owner_membership_events),'refusals changed nothing and wrote no audit');

select public.om_as(1); set local role authenticated;
select public.test_assert((public.remove_owner('ammu-sammu',public.om_user(2))->>'removed')::boolean,'A removes B');
reset role;
select public.test_assert(not exists(select 1 from public.business_memberships where business_id='10000000-0000-4000-8000-000000000001' and user_id=public.om_user(2)),'B is no longer an Ammu Sammu owner');
select public.test_assert(exists(select 1 from public.business_memberships where business_id='10000000-0000-4000-8000-000000000002' and user_id=public.om_user(2)),'B is still a Kokani owner');
select public.test_assert(exists(select 1 from auth.users where id=public.om_user(2)),'B keeps the account');
select public.test_assert((select count(*)=3 from public.device_tokens where token in ('b-customer-ammu','b-admin-kokani','c-admin-ammu')) and not exists(select 1 from public.device_tokens where token='b-admin-ammu'),'only B''s Ammu Sammu admin token is gone');
select public.test_assert((select array_agg(id::text order by id) = array['59000000-0000-4000-e000-000000000002','59000000-0000-4000-e000-000000000003','59000000-0000-4000-e000-000000000004','59000000-0000-4000-e000-000000000005'] from public.notification_outbox),'unsent job for the removed token is gone; completed audit, customer and other-restaurant jobs stay');
select public.test_assert((select device_token_id is null from public.notification_outbox where id='59000000-0000-4000-e000-000000000002'),'completed push audit row loses its token reference');
select public.test_assert((select a.actor_name='Owner B' and a.actor_id=public.om_user(2) from public.order_status_actors a where a.business_id='10000000-0000-4000-8000-000000000001'),'past order history keeps the removed owner''s name');
select public.test_assert((select count(*)=1 and bool_and(action='removed' and actor_id=public.om_user(1) and actor_name='Owner A' and target_id=public.om_user(2) and target_name='Owner B' and target_phone_last4='0002' and business_id='10000000-0000-4000-8000-000000000001') from public.owner_membership_events),'one audit row with the last four digits');
select public.om_fails('authenticated',2,$$select * from public.list_owners('ammu-sammu')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',2,$$select * from public.list_owner_events('ammu-sammu',5)$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',2,$$select public.remove_owner('ammu-sammu',public.om_user(1))$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',1,$$select public.remove_owner('ammu-sammu',public.om_user(2))$$,'PT404','TARGET_NOT_OWNER');

-- prepare_add_owner ----------------------------------------------------------------------------------------------------------------
select public.om_as(1); set local role authenticated;
select public.test_assert(public.prepare_add_owner('ammu-sammu','98123 45678')=jsonb_build_object('business_id','10000000-0000-4000-8000-000000000001','actor_id',public.om_user(1),'phone','+919812345678'),'plain 10 digits normalise to +91');
select public.test_assert((public.prepare_add_owner('ammu-sammu','+91 98123-45678')->>'phone')='+919812345678' and (public.prepare_add_owner('ammu-sammu','09812345678')->>'phone')='+919812345678' and (public.prepare_add_owner('ammu-sammu','919812345678')->>'phone')='+919812345678','+91, 91 and 0 prefixes normalise');
reset role;
select public.om_fails('authenticated',1,format($f$select public.prepare_add_owner('ammu-sammu',%L)$f$,p),'22023','INVALID_PHONE') from unnest(array[null,'','12345','5123456789','98123456789','+1 9812345678','abcdefghij','98123456781234567890123456789012345']::text[]) p;
select public.om_fails('authenticated',1,$$select public.prepare_add_owner('ammu-sammu','9800000003')$$,'PT409','ALREADY_OWNER');
select public.om_fails('authenticated',5,$$select public.prepare_add_owner('ammu-sammu','9812345678')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',4,$$select public.prepare_add_owner('ammu-sammu','9812345678')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('anon',null,$$select public.prepare_add_owner('ammu-sammu','9812345678')$$,'42501',null);
select public.test_assert((select count(*)=4 and not exists(select 1 from owner_membership_private.add_attempts a where to_jsonb(a)::text like '%9812345678%') from owner_membership_private.add_attempts where actor_id=public.om_user(1)),'admitted calls are counted and keep no phone');
-- Rate limit: ten admitted per owner per hour (D has made none); refused calls are not counted.
select public.om_as(4); set local role authenticated;
do $$ declare i integer; begin
  for i in 1..10 loop perform public.prepare_add_owner('kokani-dine-inn','9812345678'); end loop;
  begin perform public.prepare_add_owner('kokani-dine-inn','9812345678'); raise exception 'eleventh call accepted';
  exception when sqlstate 'PT429' then null; end;
end $$;
reset role;
select public.test_assert((select count(*)=10 from owner_membership_private.add_attempts where actor_id=public.om_user(4)),'only admitted calls were counted');
select public.om_fails('authenticated',4,$$select public.prepare_add_owner('kokani-dine-inn','9812345678')$$,'PT429','RATE_LIMITED');
update owner_membership_private.add_attempts set created_at=created_at-interval '2 hours' where actor_id=public.om_user(4);

-- complete_add_owner (service_role) ---------------------------------------------------------------------------------------------------
insert into customer_lifecycle_private.accounts(customer_id,state) values (public.om_user(7),'deletion_pending');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(7),'Pending')$$,'PT409','TARGET_PENDING_DELETION');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(5),public.om_user(6),'Not Owner')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(4),public.om_user(6),'Other Restaurant')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(1),gen_random_uuid(),'Nobody')$$,'PT404','TARGET_NOT_FOUND');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(6),null)$$,'22023','INVALID_DISPLAY_NAME');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(6),'')$$,'22023','INVALID_DISPLAY_NAME');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(6),repeat('a',121))$$,'22023','INVALID_DISPLAY_NAME');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(6),' padded')$$,'22023','INVALID_DISPLAY_NAME');
select public.om_fails('service_role',null,$$select public.complete_add_owner('no-such-restaurant',public.om_user(1),public.om_user(6),'Name')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('service_role',null,$$select public.complete_add_owner(null,public.om_user(1),public.om_user(6),'Name')$$,'22023','INVALID_REQUEST');
select public.test_assert(not exists(select 1 from public.business_memberships where user_id in (public.om_user(5),public.om_user(6),public.om_user(7))) and not exists(select 1 from public.owner_membership_events where action='added'),'refused adds change nothing');

set local role service_role;
select public.test_assert((public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(6),'Owner T')->>'added')::boolean,'T is added');
select public.test_assert(not (public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(6),'Different Name')->>'added')::boolean,'a second add changes nothing');
select public.test_assert(not (public.complete_add_owner('ammu-sammu',public.om_user(3),public.om_user(1),'Renamed A')->>'added')::boolean,'adding an existing owner is a no-op');
reset role;
select public.test_assert((select display_name='Owner T' and role='admin' from public.business_memberships where business_id='10000000-0000-4000-8000-000000000001' and user_id=public.om_user(6)),'the first name wins; a retry never overwrites');
select public.test_assert((select display_name='Owner A' from public.business_memberships where business_id='10000000-0000-4000-8000-000000000001' and user_id=public.om_user(1)),'an existing owner''s name is untouched');
select public.test_assert(not exists(select 1 from public.profiles where user_id=public.om_user(6)),'no profile is created or changed');
select public.test_assert((select count(*)=1 and bool_and(actor_id=public.om_user(1) and actor_name='Owner A' and target_id=public.om_user(6) and target_name='Owner T' and target_phone_last4='5678') from public.owner_membership_events where action='added'),'exactly one add audit with the last four digits');
select public.test_assert(not exists(select 1 from public.owner_membership_events e where to_jsonb(e)::text like '%9812345678%' or to_jsonb(e)::text like '%919812345678%'),'no full phone anywhere in the audit');
-- A target without a phone stores a null last4 (X is added to Kokani by D).
set local role service_role;
select public.complete_add_owner('kokani-dine-inn',public.om_user(4),public.om_user(9),'Owner X');
reset role;
select public.test_assert((select target_phone_last4 is null from public.owner_membership_events where target_id=public.om_user(9)),'no phone means no last4');

-- 120-character names -----------------------------------------------------------------------------------------------------------
set local role service_role;
select public.test_assert((public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(8),repeat('n',120))->>'added')::boolean,'a 120-character name is accepted');
reset role;
select public.test_assert((select char_length(target_name)=120 from public.owner_membership_events where target_id=public.om_user(8)),'the audit keeps the 120-character name');
select public.om_as(8); set local role authenticated;
select public.test_assert(public.set_owner_display_name('ammu-sammu',repeat(chr(128512),120))->>'display_name'=repeat(chr(128512),120),'rename to 120 characters');
do $$ begin
  begin perform public.set_owner_display_name('ammu-sammu',repeat('a',121)); raise exception 'accepted 121';
  exception when invalid_parameter_value then null; end;
end $$;
reset role;
insert into public.order_status_history(order_id,status,changed_by) values ('59000000-0000-4000-9000-000000000001','preparing',public.om_user(8));
insert into public.order_status_actors(history_id,business_id,actor_id,actor_name)
 select id,'10000000-0000-4000-8000-000000000001',public.om_user(8),repeat('n',120) from public.order_status_history where changed_by=public.om_user(8);
do $$ begin
  begin insert into public.order_status_actors(history_id,business_id,actor_name) select id,'10000000-0000-4000-8000-000000000001',repeat('n',121) from public.order_status_history where changed_by=public.om_user(2); raise exception 'accepted 121';
  exception when check_violation then null; end;
  begin insert into public.business_memberships(business_id,user_id,role,display_name) values ('10000000-0000-4000-8000-000000000001',public.om_user(7),'admin',repeat('a',121)); raise exception 'accepted 121';
  exception when check_violation then null; end;
end $$;

-- list_owners / list_owner_events after the changes ---------------------------------------------------------------------------------
select public.om_as(1); set local role authenticated;
select public.test_assert((select array_agg(display_name order by added_at,user_id) filter (where display_name in ('Owner A','Owner C','Owner T')) = array['Owner A','Owner C','Owner T'] and count(*)=4 from public.list_owners('ammu-sammu')),'list shows the new owners');
select public.test_assert((select array_agg(action order by created_at desc,id desc)=array['added','added','removed'] from public.list_owner_events('ammu-sammu',50)),'events are newest first and scoped to this restaurant (Kokani''s add is not listed)');
select public.test_assert((select count(*)=1 from public.list_owner_events('ammu-sammu',1)),'limit 1 returns one row');
select public.test_assert((select count(*)=1 from public.list_owner_events('ammu-sammu',-5)),'a limit below 1 is clamped to 1');
select public.test_assert((select count(*)=3 from public.list_owner_events('ammu-sammu',null)) and (select count(*)=3 from public.list_owner_events('ammu-sammu',100000)),'null and huge limits are clamped');
reset role;

-- Last usable owner: with U, T and C removed only A is left; a caller whose own account is pending cannot remove the other ---------------
select public.om_as(1); set local role authenticated;
select public.remove_owner('ammu-sammu',public.om_user(8)), public.remove_owner('ammu-sammu',public.om_user(6));
reset role;
select public.test_assert((select count(*)=2 from public.business_memberships where business_id='10000000-0000-4000-8000-000000000001'),'A and C remain');
insert into customer_lifecycle_private.accounts(customer_id,state) values (public.om_user(1),'deletion_pending') on conflict (customer_id) do update set state='deletion_pending';
select public.om_fails('authenticated',1,$$select public.remove_owner('ammu-sammu',public.om_user(3))$$,'PT409','LAST_USABLE_OWNER');
select public.om_fails('service_role',null,$$select public.complete_add_owner('ammu-sammu',public.om_user(1),public.om_user(6),'By Pending')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.om_fails('authenticated',1,$$select public.prepare_add_owner('ammu-sammu','9812345678')$$,'42501','OWNER_ACCESS_REQUIRED');
select public.test_assert((select count(*)=2 from public.business_memberships where business_id='10000000-0000-4000-8000-000000000001'),'the refused removal changed nothing');
update customer_lifecycle_private.accounts set state='active' where customer_id=public.om_user(1);
-- C (usable) may remove A: C itself remains.
select public.om_as(3); set local role authenticated;
select public.test_assert((public.remove_owner('ammu-sammu',public.om_user(1))->>'removed')::boolean,'a usable caller may remove the other owner');
reset role;
select public.om_fails('authenticated',3,$$select public.remove_owner('ammu-sammu',public.om_user(3))$$,'PT409','CANNOT_REMOVE_SELF');

-- Account deletion redacts the audit ---------------------------------------------------------------------------------------------------
-- Rebuild: C owns; C adds T; T removes nobody else, so make T act (remove C's co-owner A is gone) -> C adds A back, T removes A, then T deletes.
set local role service_role;
select public.complete_add_owner('ammu-sammu',public.om_user(3),public.om_user(6),'Owner T Again');
select public.complete_add_owner('ammu-sammu',public.om_user(3),public.om_user(1),'Owner A Again');
reset role;
select public.om_as(6); set local role authenticated;
select public.remove_owner('ammu-sammu',public.om_user(1));
reset role;
select public.test_assert((select count(*)>=3 from public.owner_membership_events where actor_id=public.om_user(6) or target_id=public.om_user(6)),'T appears in the audit as actor and target');
select public.om_as(6); set local role authenticated;
select public.request_account_deletion();
reset role;
select public.test_assert(not exists(select 1 from public.owner_membership_events where actor_id=public.om_user(6) or target_id=public.om_user(6)),'no audit row still names T by id');
select public.test_assert(not exists(select 1 from public.owner_membership_events where actor_name in ('Owner T','Owner T Again') or target_name in ('Owner T','Owner T Again')),'T''s names are gone from the audit');
select public.test_assert((select count(*)>=3 and count(*) filter (where actor_name='Former owner')>=1 and count(*) filter (where target_name='Former owner' and target_phone_last4 is null)>=2 from public.owner_membership_events where business_id='10000000-0000-4000-8000-000000000001' and 'Former owner' in (actor_name,target_name)),'T is "Former owner" with no digits, as actor and as target');
select public.test_assert(exists(select 1 from public.owner_membership_events where target_name='Owner B' and target_phone_last4='0002' and actor_name='Owner A'),'other people''s rows are untouched');
-- The deleted account's membership is gone and the usable-owner rule held (C remains).
select public.test_assert((select array_agg(user_id)=array[public.om_user(3)] from public.business_memberships where business_id='10000000-0000-4000-8000-000000000001'),'C is the one remaining owner');
-- Parity with request_account_deletion's own rule: the sole owner cannot delete.
select public.om_fails('authenticated',3,$$select public.request_account_deletion()$$,'PT409','ONLY_OWNER');
rollback;
