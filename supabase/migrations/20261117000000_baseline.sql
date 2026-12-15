-- Pre-release baseline (issue #131): the complete schema of glowing-palm-tree in one migration.
--
-- This replaces the 17 development migrations that preceded it. No migration for this application
-- has been applied to any persistent or shared database; until the first persistent deployment,
-- schema changes are folded into this file (see docs/RELEASE.md, "Migration policy"). After the
-- first deployment this file is frozen and later changes are forward-only migrations.
--
-- Sections, in dependency order:
--   1 extensions, schemas, types      6 triggers
--   2 tables and constraints          7 row-level security and policies
--   3 indexes                         8 grants and revokes
--   4 row-level security switches     9 realtime publication
--   5 functions                      10 storage bucket and policy
--
-- Not here on purpose: restaurant rows, kitchen points and delivery areas. They are data, not
-- schema, so a fresh project has none (checkout fails closed without a verified area). Trusted
-- setup supplies them; see docs/RELEASE.md. supabase/seed.sql holds demonstration data only.
--
-- The typed-address checkout (a free-text address plus a fresh phone fix) is deliberately absent:
-- place_order accepts saved addresses only, and orders carry no GPS-fix columns.

-- 1. Extensions, schemas, types ----------------------------------------------------------------
-- Tenant data is private by default. Service-role operations bypass RLS in Supabase.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
-- PostGIS may already be installed in another schema on an existing project; every use below
-- looks its schema up in pg_extension.
create extension if not exists postgis with schema extensions;

create schema menu_photo_private;
revoke all on schema menu_photo_private from public, anon, authenticated;

-- Only the invoker wrapper public.save_restaurant_settings is exposed over the API. The privileged
-- implementation stays in a schema outside the Data API, with explicit caller/session checks.
create schema restaurant_settings_private;
revoke all on schema restaurant_settings_private from public, anon, authenticated;
grant usage on schema restaurant_settings_private to authenticated;

-- Owner self-service follows the same private definer/public invoker boundary.
create schema owner_settings_private;
revoke all on schema owner_settings_private from public, anon, authenticated;
grant usage on schema owner_settings_private to authenticated;

-- Customer lifecycle internals are outside the Data API. The wrapper needs only join EXECUTE.
create schema customer_lifecycle_private;
revoke all on schema customer_lifecycle_private from public, anon, authenticated, service_role;
grant usage on schema customer_lifecycle_private to authenticated;

create type public.diet_classification as enum ('veg', 'non_veg', 'egg');
-- Owner code request log (#50). sent_owner means a code was authorised for an admin member of the
-- restaurant (provider_failed if the send then failed); non_owner means nothing was sent.
create type public.owner_login_outcome as enum ('non_owner', 'rate_limited', 'sent_owner', 'provider_failed');

-- 2. Tables and constraints --------------------------------------------------------------------
create table public.businesses (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null,
  delivery_fee_paise integer not null default 0 check (delivery_fee_paise >= 0),
  min_order_paise integer not null default 0 check (min_order_paise >= 0),
  is_demo boolean not null default false,
  -- ordering_enabled: developer-controlled "set up to take orders" switch. accepting_orders: the
  -- owner's open/closed switch (set_accepting_orders). Customers can order only when both are true.
  ordering_enabled boolean not null default false,
  accepting_orders boolean not null default false,
  service_area_source text,
  service_area_version text,
  service_area_verified_at timestamptz,
  -- Order numbers look like AMS-2026110001. The prefix is immutable once rows exist (trigger below).
  order_prefix text not null constraint business_order_prefix_format check (order_prefix ~ '^[A-Z][A-Z0-9]{1,9}$')
    constraint business_order_prefix_unique unique,
  -- Contact values are intentionally unconfigured until the owners supply them.
  contact_phone text check (contact_phone is null or contact_phone ~ '^\+[1-9][0-9]{7,14}$'),
  whatsapp_phone text check (whatsapp_phone is null or whatsapp_phone ~ '^\+91[6-9][0-9]{9}$'),
  -- Bumped by trigger when the owner-editable settings change, so an open settings form can detect staleness.
  settings_version integer not null default 1 check (settings_version > 0),
  created_at timestamptz not null default now()
);
do $$
declare spatial_schema text;
begin
  select n.nspname into strict spatial_schema from pg_catalog.pg_extension e
    join pg_catalog.pg_namespace n on n.oid = e.extnamespace where e.extname = 'postgis';
  execute format('alter table public.businesses add column service_area %I.geometry(MultiPolygon,4326)', spatial_schema);
  execute format('alter table public.businesses add constraint valid_service_area check (service_area is null or (not %I.st_isempty(service_area) and %I.st_isvalid(service_area)))', spatial_schema, spatial_schema);
  -- Restaurant kitchen point (WGS84) for "N km from the restaurant". Public, like the rest of the
  -- business row; null until trusted setup supplies it.
  execute format('alter table public.businesses add column kitchen_location %I.geometry(Point,4326)', spatial_schema);
  execute format('alter table public.businesses add constraint valid_kitchen_location check (kitchen_location is null or (not %1$I.st_isempty(kitchen_location) and %1$I.st_y(kitchen_location) between -90 and 90 and %1$I.st_x(kitchen_location) between -180 and 180))', spatial_schema);
end $$;
alter table public.businesses add constraint ordering_requires_verified_area check (
  not ordering_enabled or (service_area is not null and service_area_source is not null and
    length(trim(service_area_source)) > 0 and service_area_version is not null and
    length(trim(service_area_version)) > 0 and service_area_verified_at is not null)
);

-- Stable per-account serialization point, never removed by leave/rejoin (#52; reused by #51).
create table customer_lifecycle_private.accounts (
  customer_id uuid primary key references auth.users(id) on delete cascade,
  state text not null default 'active' check (state in ('active','deletion_pending'))
);
alter table customer_lifecycle_private.accounts enable row level security;
revoke all on customer_lifecycle_private.accounts from public, anon, authenticated, service_role;

-- Completed atomic leave receipts fence retries across explicit rejoins. No client table access.
create table customer_lifecycle_private.leave_requests (
  customer_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  business_id uuid not null references public.businesses(id),
  generation uuid not null,
  started_at timestamptz not null,
  completed_at timestamptz not null,
  primary key(customer_id,request_id)
);
alter table customer_lifecycle_private.leave_requests enable row level security;
revoke all on customer_lifecycle_private.leave_requests from public,anon,authenticated,service_role;

create table public.customer_businesses (
  customer_id uuid not null references auth.users(id) on delete cascade,
  business_id uuid not null references public.businesses(id),
  joined_at timestamptz not null default clock_timestamp(),
  generation uuid not null default gen_random_uuid(),
  state text not null default 'active' check (state in ('active','leave_pending','left')),
  primary key (customer_id,business_id)
);
alter table public.customer_businesses enable row level security;
revoke all on public.customer_businesses from public, anon, authenticated, service_role;
grant select on public.customer_businesses to authenticated;
create policy customer_businesses_own_read on public.customer_businesses for select to authenticated
  using (customer_id = (select auth.uid()));
-- No publication membership: deleted relationship IDs must not leak through realtime.

create table public.business_memberships (
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('admin')),
  created_at timestamptz not null default now(),
  -- Names exclude control, invisible spacing and bidi-override characters (ZWJ/ZWNJ stay allowed for Marathi).
  display_name text not null default 'Owner',
  primary key (business_id, user_id),
  constraint membership_display_name_valid check (
    display_name = btrim(display_name) and char_length(display_name) between 1 and 60
    and display_name !~ '[[:cntrl:]\u00A0\u00AD\u2000-\u200B\u200E\u200F\u2028-\u202F\u205F\u2060\u2066-\u2069\u3000\uFEFF]')
);

-- Categories are public catalog data; membership controls every owner mutation.
create table public.menu_categories (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id),
  name text not null check (name = btrim(name) and char_length(name) between 1 and 100),
  sort_order integer not null default 0,
  unique (business_id, name),
  unique (business_id, id)
);

create table public.menu_items (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id),
  name text not null, description text,
  price_paise integer not null check (price_paise > 0),
  available boolean not null default true, is_demo boolean not null default false,
  -- image_url is an immutable-version *bucket-relative* card path, never an arbitrary URL.
  image_url text, created_at timestamptz not null default now(),
  -- Owners classify dishes explicitly. Unknown setup data may remain NULL.
  diet public.diet_classification,
  is_featured boolean not null default false,
  sort_order integer not null default 0,
  category_id uuid not null,
  unique (business_id, id),
  constraint menu_items_category_business_fk foreign key (business_id, category_id)
    references public.menu_categories(business_id, id) on update restrict on delete restrict
);

-- Customer-owned saved addresses shared by both restaurant apps. No business_id: one customer's
-- addresses serve both apps. No PIN code. Text refuses control, zero-width and direction-override
-- characters (ZWJ/ZWNJ stay for Indic scripts).
create table public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  label text not null check (label in ('home','work','other')),
  custom_label text check (custom_label is null or (label = 'other' and length(custom_label) between 1 and 40 and custom_label !~ '[[:cntrl:]\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]')),
  house text not null check (length(house) between 1 and 120 and house !~ '[[:cntrl:]\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]'),
  street_area text not null check (length(street_area) between 1 and 200 and street_area !~ '[[:cntrl:]\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]'),
  landmark text check (landmark is null or (length(landmark) between 1 and 120 and landmark !~ '[[:cntrl:]\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]')),
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  location_source text not null check (location_source in ('gps','pin')),
  version integer not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Orders carry an immutable copy of the saved address they were placed with (address_* columns,
-- saved_address_id/version, no foreign key so deleting the address never alters the order) and the
-- phone's distance from that pin at order time (null when unknown) for the owners' flag, and the
-- restaurant's kitchen-to-pin distance at order time (null when the business has no kitchen point).
-- Like every other snapshot column, clients can read but never write them: orders has no client
-- INSERT/UPDATE grant, so only place_order (and the service role) can set kitchen_distance_m.
-- order_number is assigned by the assign_order_number trigger.
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id),
  customer_id uuid not null references auth.users(id),
  status text not null default 'placed' check (status in ('placed','accepted','preparing','out_for_delivery','delivered','cancelled')),
  version integer not null default 1 check (version > 0),
  customer_name text not null, customer_phone text not null, delivery_address_line text not null,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  subtotal_paise integer not null check (subtotal_paise >= 0),
  delivery_fee_paise integer not null check (delivery_fee_paise >= 0),
  total_paise integer not null check (total_paise = subtotal_paise + delivery_fee_paise),
  idempotency_key uuid not null, request_hash text not null,
  created_at timestamptz not null default now(),
  order_number text not null,
  address_label text check (address_label is null or address_label in ('home','work','other')),
  address_custom_label text,
  address_house text,
  address_street_area text,
  address_landmark text,
  address_location_source text check (address_location_source is null or address_location_source in ('gps','pin')),
  saved_address_id uuid,
  saved_address_version integer check (saved_address_version is null or saved_address_version > 0),
  placed_from_distance_m integer check (placed_from_distance_m is null or placed_from_distance_m >= 0),
  kitchen_distance_m integer check (kitchen_distance_m is null or kitchen_distance_m >= 0),
  unique (customer_id, business_id, idempotency_key), unique (business_id, id),
  constraint business_order_number_unique unique (business_id, order_number),
  constraint order_address_evidence check (saved_address_id is not null and saved_address_version is not null
    and address_label is not null and address_house is not null and address_street_area is not null
    and address_location_source is not null)
);
create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  menu_item_id uuid references public.menu_items(id),
  name text not null, unit_price_paise integer not null check (unit_price_paise > 0),
  quantity integer not null check (quantity > 0),
  line_total_paise bigint not null check (line_total_paise = unit_price_paise::bigint * quantity),
  diet public.diet_classification
);
create table public.order_status_history (
  id bigint generated always as identity primary key,
  order_id uuid not null references public.orders(id) on delete cascade,
  status text not null check (status in ('placed','accepted','preparing','out_for_delivery','delivered','cancelled')),
  changed_by uuid references auth.users(id), created_at timestamptz not null default now()
);
-- Owner-only snapshots of the acting owner's name live beside, not inside, order_status_history:
-- customers can read their own history rows, and RLS cannot hide individual columns per audience.
-- actor_id has no foreign key so a snapshot outlives the membership and the account;
-- redact_owner_history_names clears both identifier and name.
create table public.order_status_actors (
  history_id bigint primary key references public.order_status_history(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  actor_id uuid,
  actor_name text not null constraint order_status_actor_name_valid check (
    actor_name = btrim(actor_name) and char_length(actor_name) between 1 and 60
    and actor_name !~ '[[:cntrl:]\u00A0\u00AD\u2000-\u200B\u200E\u200F\u2028-\u202F\u205F\u2060\u2066-\u2069\u3000\uFEFF]')
);
create table public.order_number_counters (
  business_id uuid not null references public.businesses(id),
  year_month text not null check (year_month ~ '^[0-9]{4}(0[1-9]|1[0-2])$'),
  last_number bigint not null check (last_number > 0),
  primary key (business_id, year_month)
);
-- Internal terminal rejections prevent a stale tab from placing a rejected key.
-- No client table grants or policies: only the authenticated, scoped RPC writes it.
create table public.checkout_pricing_rejections (
  customer_id uuid not null references auth.users(id),
  business_id uuid not null references public.businesses(id),
  idempotency_key uuid not null,
  request_hash text not null,
  pricing jsonb not null,
  primary key(customer_id,business_id,idempotency_key)
);
-- Who changed the open/closed switch. businesses is publicly readable, so this is kept in an
-- owner-only log rather than on businesses itself.
create table public.accepting_orders_changes (
  id bigint generated always as identity primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  accepting_orders boolean not null,
  changed_by uuid references auth.users(id) on delete set null,
  changed_at timestamptz not null default now()
);
-- Session deletion (including logout) invalidates the corresponding token.
create table public.device_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  audience text not null check (audience in ('customer','admin')),
  token text not null check (length(trim(token)) > 0),
  created_at timestamptz not null default now(),
  session_id uuid references auth.sessions(id) on delete cascade,
  unique (business_id, audience, token)
);
create table public.notification_outbox (
  id uuid primary key default gen_random_uuid(),
  -- Completed push audit rows may be detached by leave; pending jobs are deleted first.
  device_token_id uuid references public.device_tokens(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  audience text not null check (audience in ('customer','admin')),
  attempts integer not null default 0 check (attempts between 0 and 5),
  available_at timestamptz not null default now(),
  lease_id uuid, lease_expires_at timestamptz,
  completed_at timestamptz, created_at timestamptz not null default now()
);
create table public.menu_photo_jobs (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id),
  item_id uuid not null, -- Kept after dish deletion so cleanup remains durable.
  actor_id uuid not null,
  expected_path text,
  state text not null default 'pending' check (state in ('pending','attached','cleanup','cleaning','cleaned')),
  due_at timestamptz not null default now() + interval '15 minutes',
  lease uuid,
  created_at timestamptz not null default now()
);

-- Customer inbox, independent of push consent, devices and delivery retries.
-- Each status can occur at most once in the order state machine.
create table public.customer_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  event_status text not null check (event_status in ('placed','accepted','preparing','out_for_delivery','delivered','cancelled')),
  title text not null,
  body text not null,
  read_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  constraint customer_notification_event_unique unique (user_id, order_id, event_status)
);

-- Security log of owner code requests (#50), for developers only: RLS is on, there is no policy and
-- no client grant, and the table is outside Realtime. It never holds a code, token or message body.
-- Rows are written only by claim_owner_code_attempt and kept 90 days (purge_expired_owner_login_attempts).
-- A deleted restaurant leaves its rows with business_id NULL; an unknown slug is logged with NULL too.
create table public.owner_login_attempts (
  id uuid primary key default gen_random_uuid(),
  phone text not null check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  business_id uuid references public.businesses(id) on delete set null,
  app text not null check (app ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(app) <= 64),
  ip inet,
  outcome public.owner_login_outcome not null,
  created_at timestamptz not null default clock_timestamp()
);

-- 3. Indexes -----------------------------------------------------------------------------------
create index memberships_user_idx on public.business_memberships(user_id, business_id);
create index menu_items_business_idx on public.menu_items(business_id);
create index menu_items_category_idx on public.menu_items(business_id, category_id);
create index customer_addresses_owner on public.customer_addresses (customer_id, updated_at desc);
create index orders_customer_idx on public.orders(customer_id, created_at desc);
create index orders_business_idx on public.orders(business_id, created_at desc);
create index order_items_order_idx on public.order_items(order_id);
create index order_history_order_idx on public.order_status_history(order_id);
create index order_status_actors_actor_idx on public.order_status_actors(actor_id) where actor_id is not null;
create index accepting_orders_changes_business on public.accepting_orders_changes (business_id, changed_at desc);
create index notification_outbox_ready_idx on public.notification_outbox(available_at) where completed_at is null;
create index customer_notifications_page on public.customer_notifications(user_id, business_id, created_at desc, id desc);
create index customer_notifications_expiry on public.customer_notifications(created_at);
create index menu_photo_cleanup_due on public.menu_photo_jobs(business_id, due_at)
where state in ('pending','cleanup','cleaning');
create index owner_login_attempts_phone on public.owner_login_attempts(phone, created_at desc);
create index owner_login_attempts_ip on public.owner_login_attempts(ip, created_at desc);
create index owner_login_attempts_business_sends on public.owner_login_attempts(business_id, created_at desc)
where outcome in ('sent_owner', 'provider_failed');
create index owner_login_attempts_expiry on public.owner_login_attempts(created_at);

-- 4. Row-level security: enabled on every table; policies are in section 7 -----------------------
alter table public.businesses enable row level security;
alter table public.business_memberships enable row level security;
alter table public.menu_categories enable row level security;
alter table public.menu_items enable row level security;
alter table public.customer_addresses enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.order_status_history enable row level security;
alter table public.order_status_actors enable row level security;
alter table public.order_number_counters enable row level security;
alter table public.checkout_pricing_rejections enable row level security;
alter table public.accepting_orders_changes enable row level security;
alter table public.device_tokens enable row level security;
alter table public.notification_outbox enable row level security;
alter table public.customer_notifications enable row level security;
alter table public.menu_photo_jobs enable row level security;
alter table public.owner_login_attempts enable row level security;

-- 5. Functions ---------------------------------------------------------------------------------
-- Definer functions expose only boolean membership/visibility, never membership rows.
create function public.is_business_admin(target_business uuid) returns boolean
language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.business_memberships m where m.business_id = target_business and m.user_id = auth.uid() and m.role = 'admin') $$;

create function public.can_view_order(target_order uuid) returns boolean
language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.orders o where o.id = target_order and (o.customer_id = auth.uid() or public.is_business_admin(o.business_id))) $$;

-- Trigger functions.
-- Even an administrator of both tenants cannot transfer an existing menu item.
create function public.prevent_menu_business_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.business_id is distinct from old.business_id then
    raise exception 'menu item business cannot be changed';
  end if;
  return new;
end $$;

-- USING/WITH CHECK alone permits an owner of both businesses to transfer a row.
create function public.prevent_category_business_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.business_id is distinct from old.business_id then
    raise exception 'category business cannot be changed' using errcode = '22023';
  end if;
  return new;
end $$;

-- New client-created dishes require classification, even when marked as samples.
-- Trusted bootstrap roles may insert unclassified examples (all migrations then seed).
-- Keeping an existing unknown dish unchanged is allowed; a known mark cannot be erased.
create function public.require_menu_diet() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.diet is null then
    if (tg_op = 'INSERT' and current_user in ('anon', 'authenticated')) or
       (tg_op = 'UPDATE' and old.diet is not null) then
      raise exception 'diet classification required' using errcode='22023';
    end if;
  end if;
  return new;
end $$;

-- Prefix changes require a controlled migration which explicitly disables the trigger guard, so
-- previously issued numbers cannot silently change meaning.
create function public.protect_order_prefix() returns trigger language plpgsql set search_path='' as $$
begin
  if new.order_prefix is distinct from old.order_prefix then
    raise exception 'order prefix is immutable; use a controlled migration' using errcode='22023';
  end if;
  return new;
end $$;

-- Allocate only when an order is actually inserted: pricing rejections and idempotency replays never
-- reach this trigger. SECURITY INVOKER: no new privileged API; place_order already runs as the owner.
create function public.assign_order_number() returns trigger language plpgsql set search_path='' as $$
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

-- Keeps settings_version in step with owner-editable settings, including trusted administrative edits.
-- Unrelated updates (including accepting_orders) do not invalidate an open settings form.
create function restaurant_settings_private.bump_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.settings_version := old.settings_version + 1;
  return new;
end $$;

-- Normalise text, keep identity fixed, and bump the version on every edit so a checkout opened on an
-- older version is refused rather than silently changed.
create function public.prepare_customer_address() returns trigger language plpgsql set search_path = '' as $$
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

-- These templates deliberately contain no customer/owner/actor data.
create function public.record_customer_notification() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then return new; end if;
  insert into public.customer_notifications(user_id,business_id,order_id,event_status,title,body)
  values(new.customer_id,new.business_id,new.id,new.status,'Order update',case new.status
    when 'placed' then 'Your order was placed.'
    when 'accepted' then 'Your order was accepted.'
    when 'preparing' then 'Your order is being prepared.'
    when 'out_for_delivery' then 'Your order is out for delivery.'
    when 'delivered' then 'Your order was delivered.'
    when 'cancelled' then 'Your order was cancelled.' end)
  on conflict on constraint customer_notification_event_unique do nothing;
  return new;
end $$;

-- A client can only mark read. It cannot choose a timestamp or turn read back off.
create function public.protect_customer_notification_read() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.read_at := case when old.read_at is not null then old.read_at
    when new.read_at is not null then clock_timestamp() else null end;
  return new;
end $$;

-- The API overfetches one row to make a deterministic next cursor without a count query.
create function public.list_customer_notifications(p_business_slug text, p_limit integer default 20,
  p_before_created_at timestamptz default null, p_before_id uuid default null)
returns setof public.customer_notifications language plpgsql stable security definer set search_path = '' as $$
declare caller uuid := auth.uid(); business uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  if p_limit is null or p_limit not between 1 and 100 or
    (p_before_created_at is null) <> (p_before_id is null) or
    (p_before_created_at is not null and not isfinite(p_before_created_at)) then
    raise exception 'invalid notification page' using errcode='22023';
  end if;
  select id into business from public.businesses where slug=p_business_slug;
  if business is null then raise exception 'invalid restaurant' using errcode='22023'; end if;
  return query select n.* from public.customer_notifications n
    where n.user_id=caller and n.business_id=business and not public.is_business_admin(business)
      and n.created_at >= now()-interval '30 days'
      and (p_before_created_at is null or (n.created_at,n.id) < (p_before_created_at,p_before_id))
    order by n.created_at desc,n.id desc limit p_limit+1;
end $$;

create function public.mark_customer_notification_read(p_business_slug text, p_notification_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); business uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  if p_notification_id is null then raise exception 'notification required' using errcode='22023'; end if;
  select id into business from public.businesses where slug=p_business_slug;
  if business is null then raise exception 'invalid restaurant' using errcode='22023'; end if;
  update public.customer_notifications set read_at=coalesce(read_at,clock_timestamp())
    where id=p_notification_id and user_id=caller and business_id=business
      and not public.is_business_admin(business) and created_at >= now()-interval '30 days';
  return found;
end $$;

create function public.mark_all_customer_notifications_read(p_business_slug text)
returns integer language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); business uuid; changed integer;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  select id into business from public.businesses where slug=p_business_slug;
  if business is null then raise exception 'invalid restaurant' using errcode='22023'; end if;
  update public.customer_notifications set read_at=clock_timestamp()
    where user_id=caller and business_id=business and not public.is_business_admin(business)
      and read_at is null and created_at >= now()-interval '30 days';
  get diagnostics changed = row_count;
  return changed;
end $$;

create function public.customer_notification_unread_count(p_business_slug text)
returns integer language plpgsql stable security definer set search_path = '' as $$
declare caller uuid := auth.uid(); business uuid; unread integer;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  select id into business from public.businesses where slug=p_business_slug;
  if business is null then raise exception 'invalid restaurant' using errcode='22023'; end if;
  select count(*)::integer into unread from public.customer_notifications
    where user_id=caller and business_id=business and not public.is_business_admin(business)
      and read_at is null and created_at >= now()-interval '30 days';
  return unread;
end $$;

-- Trusted callers only. No scheduler/pg_cron is installed or configured by this baseline.
create function public.purge_expired_customer_notifications()
returns integer language plpgsql security definer set search_path = '' as $$
declare removed integer;
begin
  delete from public.customer_notifications where created_at < now()-interval '30 days';
  get diagnostics removed = row_count;
  return removed;
end $$;

-- Future #51/#52 stages supply their durable start cutoff while holding the shared lifecycle
-- lock. A retry cannot erase a later rejoin's rows. NULL business means account-wide cleanup.
create function public.purge_customer_notifications(p_user_id uuid,p_business_id uuid,p_created_before timestamptz)
returns integer language plpgsql security definer set search_path = '' as $$
declare removed integer;
begin
  if p_user_id is null or p_created_before is null or not isfinite(p_created_before) or p_created_before > clock_timestamp() then
    raise exception 'customer and cleanup cutoff required' using errcode='22023';
  end if;
  delete from public.customer_notifications where user_id=p_user_id
    and (p_business_id is null or business_id=p_business_id) and created_at <= p_created_before;
  get diagnostics removed = row_count;
  return removed;
end $$;

create function public.queue_order_notification() returns trigger
language plpgsql security definer set search_path = '' as $$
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

-- A trigger must access the private ledger even when an owner deletes a dish.
create function menu_photo_private.track_photo() returns trigger
language plpgsql security definer set search_path = '' as $$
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

-- Public RPCs.
create function public.register_device_token(p_business_slug text, p_audience text, p_token text)
returns void language plpgsql security definer set search_path = '' as $$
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

create function public.unregister_device_token(p_business_slug text, p_audience text, p_token text)
returns void language plpgsql security definer set search_path = '' as $$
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

-- Checkout. Orders are placed only for a saved address (customer_addresses row plus
-- address_id/address_version); the phone fix in p_location is optional and only measures
-- the distance the order was placed from. The exact accepted-pricing quote is required.
-- Internal only: callers derive identity themselves; clients cannot choose a lock target.
-- Lock order: users KEY SHARE, sessions SHARE (join), accounts UPDATE, business SHARE,
-- checkout advisory key, address/menu/order rows. Users first also serializes Auth cascades.
-- Future leave/status paths must take account before order rows; never reverse this order.
create function customer_lifecycle_private.lock_account(p_customer uuid)
returns void language plpgsql security definer set search_path = '' as $$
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

create function customer_lifecycle_private.join_business(p_business_slug text)
returns jsonb language plpgsql security definer set search_path = '' as $$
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

create function public.join_business(p_business_slug text)
returns jsonb language sql security invoker set search_path = '' as $$
  select customer_lifecycle_private.join_business(p_business_slug)
$$;
revoke all on function customer_lifecycle_private.lock_account(uuid),
  customer_lifecycle_private.join_business(text), public.join_business(text) from public, anon, authenticated, service_role;
grant execute on function customer_lifecycle_private.join_business(text), public.join_business(text) to authenticated;

-- All destructive work and the receipt commit together. An exception rolls pending state,
-- cleanup and receipt back. Retrying a completed ID returns its original cutoff/generation.
create function customer_lifecycle_private.leave_business(p_business_slug text,p_request_id uuid,p_generation uuid)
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
    -- clock_timestamp after serialization includes final-transition feed rows committed before us.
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
    perform public.purge_customer_notifications(caller,business,cutoff);
    -- Never delete: absence means never linked to auto-enrollment. Keep the generation tombstone.
    update public.customer_businesses set state='left' where customer_id=caller and business_id=business;
    insert into customer_lifecycle_private.leave_requests(customer_id,request_id,business_id,generation,started_at,completed_at)
      values(caller,p_request_id,business,p_generation,cutoff,clock_timestamp()) returning * into request;
  end if;
  return jsonb_build_object('customer_id',caller,'business_id',business,'request_id',request.request_id,
    'generation',request.generation,'started_at',request.started_at,'completed_at',request.completed_at,'state','left');
end $$;
create function public.leave_business(p_business_slug text,p_request_id uuid,p_generation uuid)
returns jsonb language sql security invoker set search_path='' as $$
  select customer_lifecycle_private.leave_business(p_business_slug,p_request_id,p_generation)
$$;
revoke all on function customer_lifecycle_private.leave_business(text,uuid,uuid),public.leave_business(text,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function customer_lifecycle_private.leave_business(text,uuid,uuid),public.leave_business(text,uuid,uuid) to authenticated;

create function public.place_order(p_business_slug text, p_items jsonb, p_delivery jsonb, p_location jsonb, p_idempotency_key uuid, p_accepted_pricing jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := auth.uid(); b public.businesses%rowtype; existing public.orders%rowtype;
  item jsonb; menu public.menu_items%rowtype; item_id uuid; qty integer;
  subtotal bigint := 0; total bigint; order_id uuid := gen_random_uuid(); request_digest text;
  crypto_schema text; rejected public.checkout_pricing_rejections%rowtype; quote jsonb; quote_lines jsonb := '[]'::jsonb; seen uuid[] := array[]::uuid[];
  addr public.customer_addresses%rowtype; spatial_schema text; covered boolean;
  phone_lat double precision; phone_lon double precision; phone_at timestamptz; phone_distance double precision; kitchen_distance double precision;
begin
  if caller is null or p_idempotency_key is null then raise exception 'authentication and idempotency key required' using errcode='22023'; end if;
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
  -- The digest covers address_id/address_version inside p_delivery.
  execute format('select pg_catalog.encode(%I.digest($1, ''sha256''), ''hex'')', crypto_schema)
    into request_digest using jsonb_build_object('business',p_business_slug,'items',p_items,'delivery',p_delivery,'location',p_location,'accepted_pricing',p_accepted_pricing)::text;
  -- Serialize even simultaneous first attempts before checking the unique key.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(caller::text || ':' || b.id::text || ':' || p_idempotency_key::text, 0));
  -- Replays come first: a retry returns the original order even if the saved
  -- address was edited or deleted afterwards.
  select * into existing from public.orders where customer_id=caller and business_id=b.id and idempotency_key=p_idempotency_key;
  if found then
    if existing.request_hash <> request_digest then raise exception 'idempotency key reused with different request' using errcode='22023'; end if;
    return jsonb_build_object('outcome','placed','id',existing.id,'order_number',existing.order_number,'business_id',existing.business_id,'status',existing.status,'version',existing.version,'subtotal_paise',existing.subtotal_paise,'delivery_fee_paise',existing.delivery_fee_paise,'total_paise',existing.total_paise,'created_at',existing.created_at);
  end if;
  select * into rejected from public.checkout_pricing_rejections where customer_id=caller and business_id=b.id and idempotency_key=p_idempotency_key;
  if found then
    if rejected.request_hash <> request_digest then raise exception 'idempotency key reused with different request' using errcode='22023'; end if;
    return jsonb_build_object('outcome','pricing_changed','pricing',rejected.pricing);
  end if;
  if not b.accepting_orders then
    -- PT409: PostgREST answers HTTP 409 rather than a server error.
    raise exception 'restaurant is not accepting orders' using errcode='PT409';
  end if;
  if jsonb_typeof(p_delivery) is distinct from 'object' or
     coalesce(length(trim(p_delivery->>'name')),0) not between 1 and 120 or
     coalesce(length(trim(p_delivery->>'phone')),0) not between 1 and 40 or
     not (p_delivery ? 'address_id') or p_delivery ? 'address_line' or
     coalesce(p_delivery->>'address_id','') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' or
     coalesce(p_delivery->>'address_version','') !~ '^[1-9][0-9]{0,8}$' then
    raise exception 'invalid delivery details' using errcode='22023';
  end if;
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
  if jsonb_typeof(p_items) is distinct from 'array' then raise exception 'invalid items' using errcode='22023'; end if;
  if jsonb_array_length(p_items) not between 1 and 20 then raise exception 'invalid items' using errcode='22023'; end if;
  for item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(item) is distinct from 'object' or coalesce(item->>'menu_item_id','') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' or
      coalesce(item->>'quantity','') !~ '^[1-9][0-9]?$' then raise exception 'invalid item' using errcode='22023'; end if;
    item_id := (item->>'menu_item_id')::uuid; qty := (item->>'quantity')::integer;
    if qty > 10 or item_id = any(seen) then raise exception 'invalid item quantity or duplicate' using errcode='22023'; end if;
    seen := array_append(seen,item_id);
    select * into menu from public.menu_items where id=item_id and business_id=b.id and available for share;
    if not found then raise exception 'item unavailable' using errcode='22023'; end if;
    subtotal := subtotal + menu.price_paise::bigint * qty;
    quote_lines := quote_lines || jsonb_build_array(jsonb_build_object('menu_item_id',menu.id,'quantity',qty,'unit_price_paise',menu.price_paise,'line_total_paise',menu.price_paise::bigint*qty));
  end loop;
  total := subtotal + b.delivery_fee_paise;
  quote := jsonb_build_object('lines',quote_lines,'delivery_fee_paise',b.delivery_fee_paise,'min_order_paise',b.min_order_paise,'subtotal_paise',subtotal,'total_paise',total);
  if total > 2147483647 then raise exception 'invalid order total' using errcode='22023'; end if;
  if p_accepted_pricing is distinct from quote then
    -- A changed quote creates no order. Replaying its key remains a rejection,
    -- even if menu prices later return to the previously accepted values.
    insert into public.checkout_pricing_rejections(customer_id,business_id,idempotency_key,request_hash,pricing)
      values(caller,b.id,p_idempotency_key,request_digest,quote);
    return jsonb_build_object('outcome','pricing_changed','pricing',quote);
  end if;
  if subtotal < b.min_order_paise or total > 2147483647 then raise exception 'invalid order total' using errcode='22023'; end if;
  -- Enroll only when creating a new order, after all normal-return replay/rejection paths.
  -- Still under the account lock; failure of the order transaction rolls this back too.
  insert into public.customer_businesses(customer_id,business_id) values(caller,b.id) on conflict do nothing;
  insert into public.orders(id,business_id,customer_id,customer_name,customer_phone,delivery_address_line,latitude,longitude,
    address_label,address_custom_label,address_house,address_street_area,address_landmark,address_location_source,
    saved_address_id,saved_address_version,placed_from_distance_m,kitchen_distance_m,subtotal_paise,delivery_fee_paise,total_paise,idempotency_key,request_hash)
  values(order_id,b.id,caller,trim(p_delivery->>'name'),trim(p_delivery->>'phone'),
    concat_ws(', ',addr.house,addr.street_area,addr.landmark),addr.latitude,addr.longitude,
    addr.label,addr.custom_label,addr.house,addr.street_area,addr.landmark,addr.location_source,
    addr.id,addr.version,round(phone_distance)::integer,round(kitchen_distance)::integer,subtotal::integer,b.delivery_fee_paise,total::integer,p_idempotency_key,request_digest)
  returning * into existing;
  for item in select value from jsonb_array_elements(p_items) loop
    select * into strict menu from public.menu_items where id=(item->>'menu_item_id')::uuid;
    qty := (item->>'quantity')::integer;
    insert into public.order_items(order_id,menu_item_id,name,unit_price_paise,quantity,line_total_paise,diet)
      values(order_id,menu.id,menu.name,menu.price_paise,qty,menu.price_paise::bigint*qty,menu.diet);
  end loop;
  insert into public.order_status_history(order_id,status,changed_by) values(order_id,'placed',caller);
  return jsonb_build_object('outcome','placed','id',existing.id,'order_number',existing.order_number,'business_id',existing.business_id,'status',existing.status,'version',existing.version,'subtotal_paise',existing.subtotal_paise,'delivery_fee_paise',existing.delivery_fee_paise,'total_paise',existing.total_paise,'created_at',existing.created_at);
end $$;

-- Restaurant settings: the privileged implementation lives outside the Data API; the invoker wrapper
-- is the only exposed entry point. No businesses UPDATE grants exist for clients.
create function restaurant_settings_private.save_settings(
  p_business_slug text, p_contact_phone text, p_whatsapp_phone text,
  p_delivery_fee_paise numeric, p_min_order_paise numeric, p_expected_version integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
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
end $$;

create function public.save_restaurant_settings(
  p_business_slug text, p_contact_phone text, p_whatsapp_phone text,
  p_delivery_fee_paise numeric, p_min_order_paise numeric, p_expected_version integer
) returns jsonb language sql security invoker set search_path = '' as $$
  select restaurant_settings_private.save_settings(p_business_slug, p_contact_phone, p_whatsapp_phone,
    p_delivery_fee_paise, p_min_order_paise, p_expected_version)
$$;

-- The caller can rename only their own membership in this restaurant. No direct table writes
-- are granted. The existing name constraint remains the validation source of truth.
create function owner_settings_private.set_display_name(p_business_slug text, p_display_name text)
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
    raise exception 'Enter a trimmed owner name of 1 to 60 characters without control or invisible characters.' using errcode='22023', detail='displayName';
  end if;
  begin
    update public.business_memberships set display_name=p_display_name
      where business_id=business and user_id=caller and role='admin' returning * into member;
  exception when check_violation then
    get stacked diagnostics failed_constraint = constraint_name;
    if failed_constraint <> 'membership_display_name_valid' then raise; end if;
    raise exception 'Enter a trimmed owner name of 1 to 60 characters without control or invisible characters.' using errcode='22023', detail='displayName';
  end;
  return jsonb_build_object('business_id',member.business_id,'user_id',member.user_id,'display_name',member.display_name);
end $$;

create function public.set_owner_display_name(p_business_slug text, p_display_name text)
returns jsonb language sql security invoker set search_path = '' as $$
  select owner_settings_private.set_display_name(p_business_slug,p_display_name)
$$;

-- Owners change the open/closed switch only through this function; clients have no direct update
-- grant on businesses. The business row is locked, so an order and a closing at the same moment
-- are serialized: the order is either placed before the close or refused.
create function public.set_accepting_orders(p_business_slug text, p_accepting boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); b public.businesses%rowtype;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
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

create function public.transition_order(p_order_id uuid, p_status text, p_expected_version integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; caller uuid := auth.uid(); actor text; step bigint; target_customer uuid; target_business uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform 1 from auth.users where id=caller for key share;
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
  select customer_id,business_id into target_customer,target_business from public.orders where id=p_order_id;
  if not found or not public.is_business_admin(target_business) then raise exception 'order unavailable' using errcode='42501'; end if;
  perform customer_lifecycle_private.lock_account(target_customer);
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

create function public.reorder_menu_items(p_business_slug text, p_category_id uuid, p_item_ids uuid[])
returns integer language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); business uuid; seen uuid[]; wanted uuid[];
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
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

create function public.reorder_menu_categories(p_business_slug text, p_category_ids uuid[])
returns integer language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); business uuid; seen uuid[]; wanted uuid[];
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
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

-- Owners' daily cash and order summary. Days run midnight to midnight, India time.
create function public.daily_summary(p_business_slug text, p_date date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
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

-- SECURITY DEFINER (PostGIS may live in a schema callers cannot use), so the caller filter is explicit.
create function public.list_addresses(p_business_slug text)
returns table (id uuid, label text, custom_label text, house text, street_area text, landmark text,
  latitude double precision, longitude double precision, location_source text, version integer,
  updated_at timestamptz, in_area boolean, distance_m integer)
language plpgsql stable security definer set search_path = '' as $$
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
      case when $4 is null then null else round(%1$I.st_distance($4::%1$I.geography, p.point))::integer end
    from public.customer_addresses a
    cross join lateral (select %1$I.st_setsrid(%1$I.st_makepoint(a.longitude, a.latitude), 4326)::%1$I.geography as point) p
    where a.customer_id = $1
    order by a.updated_at desc, a.id
  $q$, ns) using auth.uid(), area_ok, b.service_area, b.kitchen_location;
end $$;

-- Notification queue: service-role only.
create function public.claim_notification_jobs(p_limit integer default 20)
returns table(job_id uuid, lease_id uuid) language plpgsql security definer set search_path = '' as $$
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

create function public.notification_destination(p_job_id uuid, p_lease_id uuid)
returns text language sql security definer set search_path = '' as $$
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

create function public.finish_notification_job(p_job_id uuid, p_lease_id uuid, p_result text)
returns boolean language plpgsql security definer set search_path = '' as $$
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

create function public.notification_delivery(p_job_id uuid, p_lease_id uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  with checked as materialized (
    select public.notification_destination(p_job_id,p_lease_id) as token
  )
  select jsonb_build_object('token',checked.token,
    'order_id',case when q.audience='customer' then q.order_id else null end)
  from checked cross join public.notification_outbox q
  where q.id=p_job_id and q.lease_id=p_lease_id and checked.token is not null
$$;

-- Redaction path for account deletion (#51).
create function public.redact_owner_history_names(p_user_id uuid) returns integer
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
  return redacted;
end $$;

-- Menu photo RPCs: server-only and SECURITY INVOKER. The actor comes from Auth.getUser, never request JSON.
create function public.menu_photo_business(p_actor uuid, p_slug text) returns uuid
language plpgsql security invoker set search_path='' as $$
declare business uuid;
begin
  select b.id into business from public.businesses b join public.business_memberships m on m.business_id=b.id
  where b.slug=p_slug and m.user_id=p_actor and m.role='admin' for share of m;
  if business is null then raise exception 'Admin access required' using errcode='42501'; end if;
  return business;
end $$;

create function public.reserve_menu_photo(p_actor uuid,p_slug text,p_item uuid,p_expected text) returns jsonb
language plpgsql security invoker set search_path='' as $$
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

create function public.attach_menu_photo(p_actor uuid,p_slug text,p_job uuid) returns text
language plpgsql security invoker set search_path='' as $$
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

create function public.remove_menu_photo(p_actor uuid,p_slug text,p_item uuid,p_expected text) returns void
language plpgsql security invoker set search_path='' as $$
declare business uuid; current_path text;
begin
  business:=public.menu_photo_business(p_actor,p_slug);
  select image_url into current_path from public.menu_items where id=p_item and business_id=business for update;
  if not found then raise exception 'Dish no longer exists' using errcode='P0002'; end if;
  if current_path is null then return; end if; -- Safe retry after a lost response.
  if current_path is distinct from p_expected then raise exception 'Photo changed. Reload before retrying.' using errcode='40001'; end if;
  update public.menu_items set image_url=null where id=p_item and business_id=business;
end $$;

create function public.claim_menu_photo_cleanup(p_actor uuid,p_slug text) returns jsonb
language plpgsql security invoker set search_path='' as $$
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

create function public.finish_menu_photo_cleanup(p_actor uuid,p_slug text,p_job uuid,p_lease uuid) returns void
language plpgsql security invoker set search_path='' as $$
declare business uuid;
begin
  business:=public.menu_photo_business(p_actor,p_slug);
  update public.menu_photo_jobs set state='cleaned',lease=null where id=p_job and business_id=business and lease=p_lease and state='cleaning';
end $$;

-- Trusted setup only: replaces a restaurant's service_area with a circle around its kitchen point.
create function public.set_delivery_radius(p_business_slug text, p_radius_m integer, p_source text)
returns void language plpgsql security definer set search_path = '' as $$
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
end $$;

-- Owner code requests (#50). Called only by the request-owner-code Edge Function (service role).
-- One call decides three things atomically: is this phone an admin member of the restaurant, may this
-- request proceed under the rate limits, and the log row. Limits count admitted requests (every
-- outcome except rate_limited), owners and non-owners alike, so a flood cannot extend its own lockout:
--   per phone: 3 per 15 minutes and 10 per 24 hours   per IP address: 10 per hour (skipped when no trusted
--   address is supplied: the ip is then stored NULL and only the other limits apply)
--   per restaurant: 30 sends (sent_owner or provider_failed) per hour, a cap on WhatsApp cost
-- The caller must send a code only when is_owner and allowed are both true, and must answer every other
-- case exactly as it answers that one. attempt_id is NULL only when a rate_limited row was not logged
-- because that IP (or, with no address, that phone) already has 50 such rows in the hour (bounds log growth under a flood).
-- Concurrency: advisory transaction locks serialise requests per IP, phone and restaurant, always taken
-- in that order (the IP lock only with an address), so concurrent calls cannot both pass a limit. No row locks are taken on users, sessions,
-- accounts or businesses (the log insert's foreign key takes only a KEY SHARE on the restaurant row),
-- so the customer lifecycle lock order (users, sessions, accounts, business, advisory, rows) is unaffected.
-- Supabase Auth stores phone numbers without the leading plus sign.
create function public.claim_owner_code_attempt(p_phone text, p_business_slug text, p_ip text, p_app text)
returns table (attempt_id uuid, is_owner boolean, allowed boolean)
language plpgsql security definer set search_path = '' as $$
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
end $$;

-- The Edge Function calls this when the provider refuses an authorised send. The attempt still counts
-- against the limits (the provider may have sent it).
create function public.mark_owner_code_failed(p_attempt_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update public.owner_login_attempts set outcome = 'provider_failed' where id = p_attempt_id and outcome = 'sent_owner';
  return found;
end $$;

-- Trusted callers only. No scheduler/pg_cron is installed or configured by this baseline.
create function public.purge_expired_owner_login_attempts()
returns integer language plpgsql security definer set search_path = '' as $$
declare removed integer;
begin
  delete from public.owner_login_attempts where created_at < now() - interval '90 days';
  get diagnostics removed = row_count;
  return removed;
end $$;

-- 6. Triggers ----------------------------------------------------------------------------------
create trigger menu_business_immutable before update on public.menu_items
for each row execute function public.prevent_menu_business_change();
create trigger category_business_immutable before update on public.menu_categories
for each row execute function public.prevent_category_business_change();
create trigger menu_diet_required before insert or update on public.menu_items
for each row execute function public.require_menu_diet();
create trigger menu_photo_tracking before insert or update of image_url,id or delete on public.menu_items
for each row execute function menu_photo_private.track_photo();
create trigger business_order_prefix_immutable before update of order_prefix on public.businesses
  for each row execute function public.protect_order_prefix();
create trigger assign_order_number before insert or update of order_number,business_id,created_at on public.orders
  for each row execute function public.assign_order_number();
create trigger prepare_customer_address before insert or update on public.customer_addresses
  for each row execute function public.prepare_customer_address();
create trigger restaurant_settings_version before update of contact_phone, whatsapp_phone, delivery_fee_paise, min_order_paise
  on public.businesses for each row execute function restaurant_settings_private.bump_version();
create trigger queue_order_notification after insert or update of status on public.orders
for each row execute function public.queue_order_notification();
create trigger record_customer_notification after insert or update of status on public.orders
for each row execute function public.record_customer_notification();
create trigger protect_customer_notification_read before update of read_at on public.customer_notifications
for each row execute function public.protect_customer_notification_read();

-- 7. Row-level security policies ---------------------------------------------------------------
create policy businesses_public on public.businesses for select to anon, authenticated using (true);
create policy memberships_self on public.business_memberships for select to authenticated using (user_id = auth.uid());
create policy menu_public on public.menu_items for select to anon, authenticated using (true);
create policy menu_admin_insert on public.menu_items for insert to authenticated with check (public.is_business_admin(business_id));
create policy menu_admin_update on public.menu_items for update to authenticated using (public.is_business_admin(business_id)) with check (public.is_business_admin(business_id));
create policy menu_admin_delete on public.menu_items for delete to authenticated using (public.is_business_admin(business_id));
create policy categories_public on public.menu_categories for select to anon, authenticated using (true);
create policy categories_admin_insert on public.menu_categories for insert to authenticated
  with check (public.is_business_admin(business_id));
create policy categories_admin_update on public.menu_categories for update to authenticated
  using (public.is_business_admin(business_id)) with check (public.is_business_admin(business_id));
create policy categories_admin_delete on public.menu_categories for delete to authenticated
  using (public.is_business_admin(business_id));
create policy customer_addresses_own_select on public.customer_addresses for select to authenticated using (customer_id = auth.uid());
create policy customer_addresses_own_insert on public.customer_addresses for insert to authenticated with check (customer_id = auth.uid());
create policy customer_addresses_own_update on public.customer_addresses for update to authenticated using (customer_id = auth.uid()) with check (customer_id = auth.uid());
create policy customer_addresses_own_delete on public.customer_addresses for delete to authenticated using (customer_id = auth.uid());
create policy orders_visible on public.orders for select to authenticated using (customer_id = auth.uid() or public.is_business_admin(business_id));
create policy order_items_visible on public.order_items for select to authenticated using (public.can_view_order(order_id));
create policy order_history_visible on public.order_status_history for select to authenticated using (public.can_view_order(order_id));
create policy order_status_actors_owner on public.order_status_actors for select to authenticated
  using (public.is_business_admin(business_id));
create policy accepting_orders_changes_admin on public.accepting_orders_changes for select to authenticated
  using (public.is_business_admin(business_id));
create policy devices_self on public.device_tokens for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid() and (audience = 'customer' or public.is_business_admin(business_id)));
-- Membership never grants inbox access, including when an owner also places a customer order.
create policy customer_notifications_own_select on public.customer_notifications for select to authenticated
  using (user_id=auth.uid() and not public.is_business_admin(business_id) and created_at >= now()-interval '30 days');
create policy customer_notifications_own_read on public.customer_notifications for update to authenticated
  using (user_id=auth.uid() and not public.is_business_admin(business_id) and created_at >= now()-interval '30 days')
  with check (user_id=auth.uid() and not public.is_business_admin(business_id) and created_at >= now()-interval '30 days');
-- order_number_counters, checkout_pricing_rejections, notification_outbox and menu_photo_jobs have
-- no policy: only trusted functions and the service role touch them.

-- 8. Grants and revokes (least privilege) ------------------------------------------------------
-- Tables. Clients get only what is listed; the service role is trusted. Rows are written by
-- SECURITY DEFINER functions, never directly by clients.
revoke all on public.businesses, public.business_memberships, public.menu_categories, public.menu_items,
  public.orders, public.order_items, public.order_status_history, public.device_tokens,
  public.accepting_orders_changes from anon, authenticated;
revoke all on public.customer_addresses, public.order_status_actors, public.order_number_counters,
  public.checkout_pricing_rejections, public.notification_outbox, public.menu_photo_jobs,
  public.customer_notifications from public, anon, authenticated;
grant select, update(read_at) on public.customer_notifications to authenticated;
-- The owner login log is developer-readable only; rows are written by the definer function above.
revoke all on public.owner_login_attempts from public, anon, authenticated, service_role;
grant select on public.owner_login_attempts to service_role;
grant select on public.businesses, public.menu_categories, public.menu_items to anon, authenticated;
grant select on public.business_memberships, public.orders, public.order_items, public.device_tokens,
  public.accepting_orders_changes to authenticated;
grant insert, update, delete on public.menu_categories to authenticated;
-- Customers keep status and time only; the acting account id is not exposed. Owner names are in
-- order_status_actors, readable by owners only.
grant select (id, order_id, status, created_at) on public.order_status_history to authenticated;
grant select (history_id, actor_name) on public.order_status_actors to authenticated;
-- menu_items: image_url is writable only through the photo RPCs, never by clients.
grant delete on public.menu_items to authenticated;
grant insert(id,business_id,name,description,category_id,price_paise,available,is_demo,diet,is_featured,sort_order,created_at),
      update(id,business_id,name,description,category_id,price_paise,available,is_demo,diet,is_featured,sort_order,created_at)
on public.menu_items to authenticated;
-- customer_id, version and timestamps are not writable: the default and trigger own them.
grant select, delete on public.customer_addresses to authenticated;
grant insert (label, custom_label, house, street_area, landmark, latitude, longitude, location_source),
  update (label, custom_label, house, street_area, landmark, latitude, longitude, location_source)
  on public.customer_addresses to authenticated;
grant all on public.businesses, public.business_memberships, public.menu_categories, public.menu_items,
  public.customer_addresses, public.orders, public.order_items, public.order_status_history,
  public.order_status_actors, public.accepting_orders_changes, public.device_tokens,
  public.notification_outbox, public.menu_photo_jobs, public.customer_notifications to service_role;
-- The counters only need what the SECURITY INVOKER numbering trigger does for trusted maintenance inserts.
grant select, insert, update on public.order_number_counters to service_role;
grant usage, select on sequence public.order_status_history_id_seq to service_role;

-- Functions. Default privileges grant EXECUTE broadly, so revoke everything, then grant explicitly.
revoke all on function owner_settings_private.set_display_name(text,text), public.set_owner_display_name(text,text)
  from public, anon, authenticated, service_role;
grant execute on function owner_settings_private.set_display_name(text,text), public.set_owner_display_name(text,text)
  to authenticated;
revoke all on function public.record_customer_notification(), public.protect_customer_notification_read(),
  public.list_customer_notifications(text,integer,timestamptz,uuid), public.mark_customer_notification_read(text,uuid),
  public.mark_all_customer_notifications_read(text), public.customer_notification_unread_count(text),
  public.purge_expired_customer_notifications(), public.purge_customer_notifications(uuid,uuid,timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.list_customer_notifications(text,integer,timestamptz,uuid),
  public.mark_customer_notification_read(text,uuid), public.mark_all_customer_notifications_read(text),
  public.customer_notification_unread_count(text) to authenticated;
grant execute on function public.purge_expired_customer_notifications(),
  public.purge_customer_notifications(uuid,uuid,timestamptz) to service_role;
revoke all on function
  public.is_business_admin(uuid), public.can_view_order(uuid),
  public.register_device_token(text,text,text), public.unregister_device_token(text,text,text),
  public.set_accepting_orders(text,boolean), public.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb),
  public.transition_order(uuid,text,integer), public.reorder_menu_items(text,uuid,uuid[]),
  public.reorder_menu_categories(text,uuid[]), public.daily_summary(text,date), public.list_addresses(text),
  public.claim_notification_jobs(integer), public.notification_destination(uuid,uuid),
  public.finish_notification_job(uuid,uuid,text), public.notification_delivery(uuid,uuid),
  public.redact_owner_history_names(uuid), public.set_delivery_radius(text,integer,text),
  public.menu_photo_business(uuid,text), public.reserve_menu_photo(uuid,text,uuid,text),
  public.attach_menu_photo(uuid,text,uuid), public.remove_menu_photo(uuid,text,uuid,text),
  public.claim_menu_photo_cleanup(uuid,text), public.finish_menu_photo_cleanup(uuid,text,uuid,uuid),
  public.prevent_menu_business_change(), public.prevent_category_business_change(), public.require_menu_diet(),
  public.protect_order_prefix(), public.assign_order_number(), public.prepare_customer_address(),
  public.queue_order_notification(), menu_photo_private.track_photo(),
  restaurant_settings_private.bump_version(), restaurant_settings_private.save_settings(text,text,text,numeric,numeric,integer),
  public.save_restaurant_settings(text,text,text,numeric,numeric,integer)
  from public, anon, authenticated;
-- Signed-in customers and owners (each function checks the caller itself).
grant execute on function
  public.is_business_admin(uuid), public.can_view_order(uuid),
  public.register_device_token(text,text,text), public.unregister_device_token(text,text,text),
  public.set_accepting_orders(text,boolean), public.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb),
  public.transition_order(uuid,text,integer), public.reorder_menu_items(text,uuid,uuid[]),
  public.reorder_menu_categories(text,uuid[]), public.daily_summary(text,date), public.list_addresses(text),
  restaurant_settings_private.save_settings(text,text,text,numeric,numeric,integer),
  public.save_restaurant_settings(text,text,text,numeric,numeric,integer)
  to authenticated;
-- Trusted server code only (the notification dispatcher, the menu-photos Edge Function, setup and account deletion).
grant execute on function
  public.claim_notification_jobs(integer), public.notification_destination(uuid,uuid),
  public.finish_notification_job(uuid,uuid,text), public.notification_delivery(uuid,uuid),
  public.redact_owner_history_names(uuid), public.set_delivery_radius(text,integer,text),
  public.menu_photo_business(uuid,text), public.reserve_menu_photo(uuid,text,uuid,text),
  public.attach_menu_photo(uuid,text,uuid), public.remove_menu_photo(uuid,text,uuid,text),
  public.claim_menu_photo_cleanup(uuid,text), public.finish_menu_photo_cleanup(uuid,text,uuid,uuid)
  to service_role;
-- Owner login: trusted server code only (the request-owner-code Edge Function and a scheduled purge).
revoke all on function public.claim_owner_code_attempt(text,text,text,text), public.mark_owner_code_failed(uuid),
  public.purge_expired_owner_login_attempts() from public, anon, authenticated, service_role;
grant execute on function public.claim_owner_code_attempt(text,text,text,text), public.mark_owner_code_failed(uuid),
  public.purge_expired_owner_login_attempts() to service_role;

-- 9. Realtime publication ----------------------------------------------------------------------
-- Add only when Supabase's publication exists; publication does not bypass RLS. Customers, including
-- guests, follow open/closed changes and menu/category changes live; orders and history reach their
-- owners and customers through RLS. customer_addresses is deliberately NOT published: Supabase does not
-- apply RLS to DELETE events, which would tell every subscriber other customers' address ids.
-- customer_notifications is also deliberately excluded: feed IDs and events stay private.
do $$
declare table_name text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach table_name in array array['businesses', 'menu_categories', 'menu_items', 'order_status_history', 'orders'] loop
      if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = table_name) then
        execute format('alter publication supabase_realtime add table public.%I', table_name);
      end if;
    end loop;
  end if;
end $$;

-- 10. Storage ----------------------------------------------------------------------------------
-- Public serving, but *all* writes pass through the decoding Edge Function.
insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('menu-images', 'menu-images', true, 1048576, array['image/webp']);
-- No INSERT/UPDATE/DELETE policy: clients (including owners) cannot bypass decoding.
create policy menu_images_public_read on storage.objects for select to anon, authenticated
using (bucket_id = 'menu-images');

-- BEGIN CUSTOMER RELATIONSHIP BACKFILL
-- Baseline-only bootstrap from historical orders. Preserve earliest evidence and existing generations.
-- This is migration SQL, not an exposed/retryable endpoint; never run again after customers can leave.
insert into customer_lifecycle_private.accounts(customer_id)
  select distinct customer_id from public.orders on conflict do nothing;
insert into public.customer_businesses(customer_id,business_id,joined_at)
  select customer_id,business_id,min(created_at) from public.orders group by customer_id,business_id
  on conflict do nothing;
-- END CUSTOMER RELATIONSHIP BACKFILL

-- Folded from 20261120070000_offers_and_pricing.sql (#368)
-- Offers and order discounts (#182, slice A: database and pricing). Forward-only: the baseline is frozen.
--
-- Order-level offers only (percent off, flat off, free delivery), automatic or by code. Dish-level
-- offers (dish_price, bogo) are slice D and add their own columns and a wider `kind` check then.
--
-- The server is the source of truth: public.quote_order and public.place_order price the cart and pick at
-- most ONE offer. place_order keeps its accepted-pricing contract and idempotency/replay rules; a cart with no
-- offer produces exactly the quote it produced before, so clients that know nothing about offers keep working.
--
-- Lock order (extends the checkout order in docs/RELEASE.md):
--   users KEY SHARE -> sessions SHARE -> accounts FOR UPDATE -> business SHARE -> advisory checkout key
--   -> advisory code-attempt key (customer, only when a code is sent) -> advisory offer keys (ascending id)
--   -> address/menu/order rows.
-- quote_order and check_offer_code take only the customer's code-attempt key (and nothing else), so they cannot
-- join a cycle. Cancelling an order takes no offer lock: it can only free a use.

-- 1. Schema ---------------------------------------------------------------------------------------
create schema offers_private;
revoke all on schema offers_private from public, anon, authenticated, service_role;
grant usage on schema offers_private to anon, authenticated;

-- 2. Tables ---------------------------------------------------------------------------------------
create table public.offers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null constraint offer_name_valid check (name = btrim(name) and char_length(name) between 3 and 40 and name !~ '[[:cntrl:]]'),
  kind text not null constraint offer_kind_valid check (kind in ('percent','flat','free_delivery')),
  -- percent: whole percent. flat: paise. free_delivery: no value.
  value integer,
  max_discount_paise integer,
  min_order_paise integer not null default 0,
  apply_mode text not null constraint offer_apply_mode_valid check (apply_mode in ('automatic','code')),
  -- Stored upper case (trigger); case-insensitive for customers.
  code text,
  first_order_only boolean not null default false,
  per_customer_limit integer,
  total_limit integer,
  starts_at timestamptz,
  ends_at timestamptz,
  -- Optional daily window in Asia/Kolkata. window_from > window_to runs past midnight and belongs to the
  -- weekday it starts on. Weekdays are ISO: 1 = Monday ... 7 = Sunday.
  window_from time,
  window_to time,
  window_days smallint[],
  paused boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version integer not null default 1 constraint offer_version_valid check (version > 0),
  -- coalesce: a NULL check result would pass, so a missing value or code must evaluate to false.
  constraint offer_value_valid check (coalesce(
    (kind = 'percent' and value between 1 and 90)
    or (kind = 'flat' and value between 100 and 100000)
    or (kind = 'free_delivery' and value is null), false)),
  constraint offer_max_discount_valid check (max_discount_paise is null or (kind = 'percent' and max_discount_paise between 100 and 100000)),
  constraint offer_min_order_valid check (min_order_paise between 0 and 1000000),
  constraint offer_code_valid check (coalesce(
    (apply_mode = 'code' and code ~ '^[A-Z0-9]{4,15}$') or (apply_mode = 'automatic' and code is null), false)),
  constraint offer_per_customer_limit_valid check (per_customer_limit is null or per_customer_limit between 1 and 99),
  constraint offer_total_limit_valid check (total_limit is null or total_limit between 1 and 100000),
  constraint offer_dates_valid check (starts_at is null or ends_at is null or ends_at > starts_at),
  constraint offer_window_complete check ((window_from is null) = (window_to is null) and (window_from is null) = (window_days is null)),
  constraint offer_window_valid check (window_from is null or (window_from <> window_to
    and cardinality(window_days) between 1 and 7 and window_days <@ array[1,2,3,4,5,6,7]::smallint[])),
  -- Lets offer_redemptions and orders prove the offer belongs to the same restaurant.
  constraint offers_business_id_unique unique (business_id, id)
);
create index offers_business_code_idx on public.offers (business_id, code) where code is not null;
create index offers_business_mode_idx on public.offers (business_id, apply_mode);

-- One row per order that used an offer. A use counts only while its order is not cancelled, so cancelling an
-- order gives the use back with no extra bookkeeping. Customers have no access; owners read their own rows.
create table public.offer_redemptions (
  id uuid primary key default gen_random_uuid(),
  offer_id uuid not null,
  order_id uuid not null constraint offer_redemptions_one_per_order unique,
  customer_id uuid not null references auth.users(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint offer_redemptions_offer_fk foreign key (business_id, offer_id) references public.offers (business_id, id),
  constraint offer_redemptions_order_fk foreign key (business_id, order_id) references public.orders (business_id, id) on delete cascade
);
create index offer_redemptions_offer_idx on public.offer_redemptions (offer_id);
create index offer_redemptions_customer_idx on public.offer_redemptions (customer_id, business_id);

-- Rejected code lookups, per customer, for the rate limit (lookups that find an applicable code are not logged).
-- Outside the Data API; written only by definer functions.
create table offers_private.code_attempts (
  id bigint generated always as identity primary key,
  customer_id uuid not null references auth.users(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp()
);
create index code_attempts_customer_idx on offers_private.code_attempts (customer_id, created_at);
alter table offers_private.code_attempts enable row level security;
revoke all on table offers_private.code_attempts from public, anon, authenticated, service_role;

-- 3. Orders: the discount and a snapshot of the offer ---------------------------------------------
alter table public.orders drop constraint orders_check;
alter table public.orders
  add column discount_paise integer not null default 0 constraint orders_discount_nonnegative check (discount_paise >= 0),
  add column offer_id uuid,
  add column offer_name text,
  add column offer_code text,
  add column offer_kind text constraint orders_offer_kind_valid check (offer_kind is null or offer_kind in ('percent','flat','free_delivery'));
alter table public.orders
  add constraint orders_offer_fk foreign key (business_id, offer_id) references public.offers (business_id, id),
  add constraint orders_total_matches check (total_paise = subtotal_paise + delivery_fee_paise - discount_paise),
  add constraint orders_total_nonnegative check (total_paise >= 0),
  add constraint orders_offer_snapshot check (
    (offer_id is null and offer_name is null and offer_code is null and offer_kind is null and discount_paise = 0)
    or (offer_id is not null and offer_name is not null and offer_kind is not null and discount_paise > 0)),
  add constraint orders_free_delivery_discount check (offer_kind is distinct from 'free_delivery' or discount_paise = delivery_fee_paise);
-- A rejected key replays as the same outcome: offer_reason is set when the rejection was an offer change, and
-- offer_retry_after (seconds) when that reason is rate_limited.
alter table public.checkout_pricing_rejections add column offer_reason text, add column offer_retry_after integer;

-- 4. Triggers -------------------------------------------------------------------------------------
-- Normalises the code, bumps version/updated_at, keeps identity fixed, locks terms once an offer has been used
-- (name, end date and paused stay editable) and keeps a code unique among the restaurant's not-ended offers.
-- UPDATE first takes the offer's advisory key, the one checkout holds while it redeems the offer, so an edit either
-- waits for an in-flight first redemption and then sees it (and is refused), or commits before checkout looks. The edit
-- holds only that key and the offer row lock (a non-key UPDATE lock), and checkout's foreign keys take KEY SHARE, which
-- that lock does not conflict with, so a single-offer UPDATE and a checkout cannot form a cycle. A statement that edits
-- several offers locks their keys in scan order, so either side of such a race can be chosen as a deadlock victim
-- (40P01): edit one offer per statement.
-- Offers are never deleted: owners pause, resume or end them. There is no DELETE grant or policy for clients, and no
-- DELETE trigger, because a DELETE locks the row FOR UPDATE before any trigger runs and that conflicts with checkout's
-- KEY SHARE, which would make the checkout a deadlock victim.
create function offers_private.guard_offer() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    perform pg_advisory_xact_lock(hashtextextended('offer:' || old.id::text, 0));
  end if;
  if new.code is not null then new.code := upper(btrim(new.code)); end if;
  if tg_op = 'UPDATE' then
    if new.id <> old.id or new.business_id <> old.business_id then
      raise exception 'offer identity is immutable' using errcode = '22023';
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
create trigger offers_guard before insert or update on public.offers
  for each row execute function offers_private.guard_offer();

-- 5. Pricing helpers (private) --------------------------------------------------------------------
-- Is the daily window open at p_now (evaluated in Asia/Kolkata)? No window means always open.
create function offers_private.window_open(o public.offers, p_now timestamptz) returns boolean
language plpgsql immutable set search_path = '' as $$
declare local_ts timestamp := p_now at time zone 'Asia/Kolkata'; t time; dow integer; prev integer;
begin
  if o.window_from is null then return true; end if;
  t := local_ts::time; dow := extract(isodow from local_ts)::integer; prev := case when dow = 1 then 7 else dow - 1 end;
  if o.window_from < o.window_to then
    return dow = any(o.window_days) and t >= o.window_from and t < o.window_to;
  end if;
  return (dow = any(o.window_days) and t >= o.window_from) or (prev = any(o.window_days) and t < o.window_to);
end $$;

-- Why an offer does or does not apply, and what it takes off. reason is null when it applies. Uses count only
-- non-cancelled orders. p_customer null skips the customer checks; p_subtotal null skips min order and amount.
-- Runs with the privileges of the definer function that calls it.
create function offers_private.evaluate(o public.offers, p_customer uuid, p_subtotal bigint, p_fee bigint, p_now timestamptz)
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
  if reason is null and p_subtotal is not null then
    if p_subtotal < o.min_order_paise then
      reason := 'min_order'; shortfall := o.min_order_paise - p_subtotal;
    else
      d := case o.kind
        when 'percent' then least(p_subtotal * o.value / 100, coalesce(o.max_discount_paise, p_subtotal))
        when 'flat' then least(o.value::bigint, p_subtotal)
        else p_fee end;
      if d <= 0 then reason := 'no_benefit'; else discount := d; end if;
    end if;
  end if;
  return next;
end $$;

-- Takes the locks for place_order and returns the offers it may consider. With a code: the customer's code-attempt
-- key, then that offer. Without: every not-ended automatic offer, in ascending id order. place_order only considers
-- the returned ids, so an offer created after this call can never be used unlocked.
create function offers_private.lock_offers(p_business uuid, p_customer uuid, p_code text) returns uuid[]
language plpgsql security definer set search_path = '' as $$
declare ids uuid[]; one uuid; now_ts timestamptz := clock_timestamp();
begin
  if p_code is not null then
    perform pg_advisory_xact_lock(hashtextextended('offer-code:' || p_customer::text, 0));
    ids := array(select o.id from public.offers o where o.business_id = p_business and o.code = p_code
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

-- Picks the offer for a cart. p_code null: the best eligible automatic offer (largest discount; ties go to the
-- earliest created, then the lowest id). p_code set: only that code is considered, never silently replaced by an
-- automatic offer. Returns {offer, discount_paise, error, nudge}. Failed code lookups are rate limited per customer:
-- 10 rejected lookups in 10 minutes. A lookup is rejected unless the code exists and applies (a cart below the
-- offer's minimum is not a rejection); only rejected lookups are logged. Rate-limited lookups are not logged either,
-- so they never extend the wait.
-- Every code failure RETURNS (never raises) so its log row commits; nothing after this call raises on a hit only.
create function offers_private.resolve(p_business uuid, p_customer uuid, p_code text, p_subtotal bigint, p_fee bigint, p_allowed uuid[])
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

-- Validates and prices the cart lines. Messages and SQLSTATEs are the ones place_order always used.
-- p_lock takes FOR SHARE on the menu rows (checkout); the quote reads them without locks.
create function offers_private.price_items(p_business uuid, p_items jsonb, p_lock boolean)
returns table (subtotal bigint, lines jsonb) language plpgsql security definer set search_path = '' as $$
declare item jsonb; menu public.menu_items%rowtype; item_id uuid; qty integer; seen uuid[] := array[]::uuid[];
begin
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
      select * into menu from public.menu_items where id = item_id and business_id = p_business and available for share;
    else
      select * into menu from public.menu_items where id = item_id and business_id = p_business and available;
    end if;
    if not found then raise exception 'item unavailable' using errcode = '22023'; end if;
    subtotal := subtotal + menu.price_paise::bigint * qty;
    lines := lines || jsonb_build_array(jsonb_build_object('menu_item_id', menu.id, 'quantity', qty, 'unit_price_paise', menu.price_paise, 'line_total_paise', menu.price_paise::bigint * qty));
  end loop;
  return next;
end $$;

-- The quote place_order compares with the accepted pricing. With no offer it has exactly the keys it always had.
create function offers_private.build_quote(p_fee integer, p_min integer, p_subtotal bigint, p_lines jsonb, p_resolution jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('lines', p_lines, 'delivery_fee_paise', p_fee, 'min_order_paise', p_min, 'subtotal_paise', p_subtotal,
    'total_paise', p_subtotal + p_fee - (p_resolution->>'discount_paise')::bigint)
    || case when p_resolution->'offer' = 'null'::jsonb then '{}'::jsonb
       else jsonb_build_object('discount_paise', (p_resolution->>'discount_paise')::bigint, 'offer', p_resolution->'offer') end
$$;

-- 6. Customer RPCs (private definer, public invoker wrapper) --------------------------------------
-- Active automatic offers, readable by anyone including signed-out visitors. Never codes, limits or counts.
create function offers_private.list_active_offers(p_business_slug text) returns jsonb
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
    where o.business_id = b and o.apply_mode = 'automatic' and not o.paused
      and (o.starts_at is null or o.starts_at <= now_ts) and (o.ends_at is null or o.ends_at > now_ts)
      and offers_private.window_open(o, now_ts)
      and (o.total_limit is null or (select count(*) from public.offer_redemptions r join public.orders x on x.id = r.order_id
            where r.offer_id = o.id and x.status <> 'cancelled') < o.total_limit)), '[]'::jsonb);
end $$;
create function public.list_active_offers(p_business_slug text) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select offers_private.list_active_offers(p_business_slug)
$$;

-- Does this code apply for this customer at this restaurant? Rate limited. The cart minimum is checked by the quote.
create function offers_private.check_offer_code(p_business_slug text, p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); b uuid; r jsonb; o public.offers%rowtype;
begin
  if caller is null then raise exception 'authentication required' using errcode = '42501'; end if;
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
create function public.check_offer_code(p_business_slug text, p_code text) returns jsonb
language sql security invoker set search_path = '' as $$
  select offers_private.check_offer_code(p_business_slug, p_code)
$$;

-- The server's quote for a cart: what place_order will compare with the accepted pricing. A code that does not
-- apply is reported in offer_error and the cart is priced without it (as the best automatic offer would apply).
create function offers_private.quote_order(p_business_slug text, p_items jsonb, p_offer_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); b public.businesses%rowtype; priced record; r jsonb; code text; offer_error jsonb;
begin
  if caller is null then raise exception 'authentication required' using errcode = '42501'; end if;
  if p_offer_code is not null and char_length(p_offer_code) > 64 then raise exception 'invalid offer code' using errcode = '22023'; end if;
  code := nullif(upper(btrim(p_offer_code)), '');
  select * into b from public.businesses where slug = p_business_slug;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  select * into priced from offers_private.price_items(b.id, p_items, false);
  r := offers_private.resolve(b.id, caller, code, priced.subtotal, b.delivery_fee_paise, null);
  if r->'error' <> 'null'::jsonb then
    offer_error := r->'error';
    r := offers_private.resolve(b.id, caller, null, priced.subtotal, b.delivery_fee_paise, null);
  end if;
  return jsonb_build_object('outcome', 'quoted',
    'pricing', offers_private.build_quote(b.delivery_fee_paise, b.min_order_paise, priced.subtotal, priced.lines, r),
    'offer_error', offer_error, 'nudge', r->'nudge');
end $$;
create function public.quote_order(p_business_slug text, p_items jsonb, p_offer_code text default null) returns jsonb
language sql security invoker set search_path = '' as $$
  select offers_private.quote_order(p_business_slug, p_items, p_offer_code)
$$;

-- 7. Checkout --------------------------------------------------------------------------------------
-- The previous definer place_order is replaced by the private implementation below. The six-argument
-- public signature stays as a wrapper so clients built before offers keep working unchanged.
drop function public.place_order(text, jsonb, jsonb, jsonb, uuid, jsonb);

create function offers_private.place_order(p_business_slug text, p_items jsonb, p_delivery jsonb, p_location jsonb, p_idempotency_key uuid, p_accepted_pricing jsonb, p_offer_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  caller uuid := auth.uid(); b public.businesses%rowtype; existing public.orders%rowtype;
  menu public.menu_items%rowtype; item jsonb; qty integer;
  priced record; subtotal bigint; total bigint; order_id uuid := gen_random_uuid(); request_digest text;
  crypto_schema text; rejected public.checkout_pricing_rejections%rowtype; quote jsonb;
  addr public.customer_addresses%rowtype; spatial_schema text; covered boolean;
  phone_lat double precision; phone_lon double precision; phone_at timestamptz; phone_distance double precision; kitchen_distance double precision;
  offer_code text; locked uuid[]; resolution jsonb; code_error jsonb; discount bigint; offer jsonb; change_reason text; previous_reason text; retry_after integer;
begin
  if caller is null or p_idempotency_key is null then raise exception 'authentication and idempotency key required' using errcode='22023'; end if;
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
      'total_paise',existing.total_paise,'created_at',existing.created_at);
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
     coalesce(length(trim(p_delivery->>'phone')),0) not between 1 and 40 or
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
  subtotal := priced.subtotal;
  resolution := offers_private.resolve(b.id, caller, offer_code, subtotal, b.delivery_fee_paise, locked);
  if resolution->'error' <> 'null'::jsonb then
    -- The code no longer applies. Never drop it silently: refuse with the reason and the cart priced without it,
    -- which is exactly what a retry without the code will compute. (resolve returned, so its attempt log commits.)
    code_error := resolution->'error';
    resolution := offers_private.resolve(b.id, caller, null, subtotal, b.delivery_fee_paise, null);
  end if;
  discount := (resolution->>'discount_paise')::bigint;
  offer := resolution->'offer';
  total := subtotal + b.delivery_fee_paise - discount;
  quote := offers_private.build_quote(b.delivery_fee_paise, b.min_order_paise, subtotal, priced.lines, resolution);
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
          cross join lateral offers_private.evaluate(o, caller, subtotal, b.delivery_fee_paise, clock_timestamp()) e
          where o.id = (p_accepted_pricing->'offer'->>'id')::uuid and o.business_id = b.id;
      end if;
      change_reason := coalesce(previous_reason, 'changed');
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
    saved_address_id,saved_address_version,placed_from_distance_m,kitchen_distance_m,subtotal_paise,delivery_fee_paise,discount_paise,total_paise,
    offer_id,offer_name,offer_code,offer_kind,idempotency_key,request_hash)
  values(order_id,b.id,caller,trim(p_delivery->>'name'),trim(p_delivery->>'phone'),
    concat_ws(', ',addr.house,addr.street_area,addr.landmark),addr.latitude,addr.longitude,
    addr.label,addr.custom_label,addr.house,addr.street_area,addr.landmark,addr.location_source,
    addr.id,addr.version,round(phone_distance)::integer,round(kitchen_distance)::integer,subtotal::integer,b.delivery_fee_paise,discount::integer,total::integer,
    (offer->>'id')::uuid,offer->>'name',offer->>'code',offer->>'kind',p_idempotency_key,request_digest)
  returning * into existing;
  if jsonb_typeof(offer) = 'object' then
    insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id) values(existing.offer_id,existing.id,caller,b.id);
  end if;
  for item in select value from jsonb_array_elements(p_items) loop
    select * into strict menu from public.menu_items where id=(item->>'menu_item_id')::uuid;
    qty := (item->>'quantity')::integer;
    insert into public.order_items(order_id,menu_item_id,name,unit_price_paise,quantity,line_total_paise,diet)
      values(order_id,menu.id,menu.name,menu.price_paise,qty,menu.price_paise::bigint*qty,menu.diet);
  end loop;
  insert into public.order_status_history(order_id,status,changed_by) values(order_id,'placed',caller);
  return jsonb_build_object('outcome','placed','id',existing.id,'order_number',existing.order_number,'business_id',existing.business_id,'status',existing.status,'version',existing.version,'subtotal_paise',existing.subtotal_paise,'delivery_fee_paise',existing.delivery_fee_paise,'discount_paise',existing.discount_paise,
    'offer',case when existing.offer_id is null then null else jsonb_build_object('id',existing.offer_id,'name',existing.offer_name,'code',existing.offer_code,'kind',existing.offer_kind) end,
    'total_paise',existing.total_paise,'created_at',existing.created_at);
end $$;
create function public.place_order(p_business_slug text, p_items jsonb, p_delivery jsonb, p_location jsonb, p_idempotency_key uuid, p_accepted_pricing jsonb, p_offer_code text)
returns jsonb language sql security invoker set search_path = '' as $$
  select offers_private.place_order(p_business_slug, p_items, p_delivery, p_location, p_idempotency_key, p_accepted_pricing, p_offer_code)
$$;
create function public.place_order(p_business_slug text, p_items jsonb, p_delivery jsonb, p_location jsonb, p_idempotency_key uuid, p_accepted_pricing jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select offers_private.place_order(p_business_slug, p_items, p_delivery, p_location, p_idempotency_key, p_accepted_pricing, null)
$$;

-- 8. Row-level security ---------------------------------------------------------------------------
alter table public.offers enable row level security;
alter table public.offer_redemptions enable row level security;
-- Owners (admin members) manage their own restaurant's offers. Nobody else can read or write the table:
-- customers get active automatic offers through list_active_offers and check a code through check_offer_code.
create policy offers_admin_select on public.offers for select to authenticated using (public.is_business_admin(business_id));
create policy offers_admin_insert on public.offers for insert to authenticated with check (public.is_business_admin(business_id));
create policy offers_admin_update on public.offers for update to authenticated
  using (public.is_business_admin(business_id)) with check (public.is_business_admin(business_id));
create policy offer_redemptions_admin_select on public.offer_redemptions for select to authenticated using (public.is_business_admin(business_id));
-- No Realtime: neither table is added to supabase_realtime.

-- 9. Grants ----------------------------------------------------------------------------------------
revoke all on public.offers, public.offer_redemptions from public, anon, authenticated;
grant select on public.offers, public.offer_redemptions to authenticated;
-- id, version and the timestamps are owned by defaults and the trigger.
grant insert (business_id, name, kind, value, max_discount_paise, min_order_paise, apply_mode, code, first_order_only,
    per_customer_limit, total_limit, starts_at, ends_at, window_from, window_to, window_days, paused),
  update (name, kind, value, max_discount_paise, min_order_paise, apply_mode, code, first_order_only,
    per_customer_limit, total_limit, starts_at, ends_at, window_from, window_to, window_days, paused)
  on public.offers to authenticated;
grant all on public.offers, public.offer_redemptions to service_role;

-- Default privileges grant EXECUTE broadly: revoke everything, then grant explicitly.
revoke all on function
  offers_private.guard_offer(), offers_private.window_open(public.offers, timestamptz),
  offers_private.evaluate(public.offers, uuid, bigint, bigint, timestamptz), offers_private.lock_offers(uuid, uuid, text),
  offers_private.resolve(uuid, uuid, text, bigint, bigint, uuid[]), offers_private.price_items(uuid, jsonb, boolean),
  offers_private.build_quote(integer, integer, bigint, jsonb, jsonb),
  offers_private.list_active_offers(text), public.list_active_offers(text),
  offers_private.check_offer_code(text, text), public.check_offer_code(text, text),
  offers_private.quote_order(text, jsonb, text), public.quote_order(text, jsonb, text),
  offers_private.place_order(text, jsonb, jsonb, jsonb, uuid, jsonb, text),
  public.place_order(text, jsonb, jsonb, jsonb, uuid, jsonb, text), public.place_order(text, jsonb, jsonb, jsonb, uuid, jsonb)
  from public, anon, authenticated, service_role;
-- Signed-out visitors may list active automatic offers.
grant execute on function offers_private.list_active_offers(text), public.list_active_offers(text) to anon, authenticated;
-- Signed-in customers (each function checks the caller itself).
grant execute on function
  offers_private.check_offer_code(text, text), public.check_offer_code(text, text),
  offers_private.quote_order(text, jsonb, text), public.quote_order(text, jsonb, text),
  offers_private.place_order(text, jsonb, jsonb, jsonb, uuid, jsonb, text),
  public.place_order(text, jsonb, jsonb, jsonb, uuid, jsonb, text), public.place_order(text, jsonb, jsonb, jsonb, uuid, jsonb)
  to authenticated;

-- Folded from 20261125000000_offer_usage_stats.sql (#368)
-- Run as the caller so the redemptions and orders policies filter every row.
create function public.offer_usage_stats(p_business_id uuid, p_offer_id uuid default null)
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
      coalesce(sum(o.discount_paise) filter (where o.status <> 'cancelled'), 0) as discount_given_paise
    from public.offer_redemptions r
    join public.orders o on o.business_id = r.business_id and o.id = r.order_id
    where r.business_id = p_business_id and (p_offer_id is null or r.offer_id = p_offer_id)
    group by r.offer_id
  ) s;
$$;
revoke all on function public.offer_usage_stats(uuid, uuid) from public, anon;
grant execute on function public.offer_usage_stats(uuid, uuid) to authenticated;

-- Lets the aggregate find one restaurant's redemptions without scanning every restaurant's (#186 review).
create index offer_redemptions_business_offer_idx on public.offer_redemptions (business_id, offer_id);

-- Folded from 20261126000000_active_session_checks.sql (#368)
-- Active-session authorization for checkout and owner write RPCs (#213, slice A).
--
-- A JWT stays cryptographically valid until it expires, even after sign-out or revocation deleted its
-- auth.sessions row. The functions below already authorize by auth.uid() and business membership; this
-- migration also requires that the JWT's session_id names a present, unexpired session of the caller,
-- exactly as save_restaurant_settings, set_owner_display_name, device-token registration and join/leave
-- business already do. Missing, malformed, foreign, deleted and expired sessions raise SQLSTATE 42501
-- 'invalid session' with detail INVALID_SESSION.
--
-- Lock order (unchanged, see docs/RELEASE.md): users KEY SHARE -> sessions SHARE -> accounts -> business
-- -> advisory -> rows. The helper is the first lock every caller takes, so it cannot invert that order.
-- Sessions are locked FOR SHARE, as in the existing checks: a sign-out (DELETE) or a revoking update
-- must wait for the in-flight write to commit, so a write can never be ordered after the revocation
-- that should have stopped it. (FOR KEY SHARE would also block a DELETE, but the repository documents
-- and tests "sessions SHARE"; one mode keeps every path comparable.) A token refresh updates the row and
-- waits only for the length of one short transaction.
--
-- Each function below is the current definition (baseline, or offers_and_pricing for checkout) with exactly
-- one added statement: the call to require_active_session right after its existing caller check.
-- Not changed here (slice B): direct table writes allowed by row-level security.

create function customer_lifecycle_private.require_active_session(p_caller uuid)
returns void language plpgsql security definer set search_path = '' as $$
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
-- Internal only: called from SECURITY DEFINER functions (which run as the owner); no client or service role
-- may call it directly, and a caller cannot choose another user to check.
revoke all on function customer_lifecycle_private.require_active_session(uuid) from public, anon, authenticated, service_role;



-- Checkout (private implementation; the public place_order wrappers call it and are unchanged).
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
      'total_paise',existing.total_paise,'created_at',existing.created_at);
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
     coalesce(length(trim(p_delivery->>'phone')),0) not between 1 and 40 or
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
  subtotal := priced.subtotal;
  resolution := offers_private.resolve(b.id, caller, offer_code, subtotal, b.delivery_fee_paise, locked);
  if resolution->'error' <> 'null'::jsonb then
    -- The code no longer applies. Never drop it silently: refuse with the reason and the cart priced without it,
    -- which is exactly what a retry without the code will compute. (resolve returned, so its attempt log commits.)
    code_error := resolution->'error';
    resolution := offers_private.resolve(b.id, caller, null, subtotal, b.delivery_fee_paise, null);
  end if;
  discount := (resolution->>'discount_paise')::bigint;
  offer := resolution->'offer';
  total := subtotal + b.delivery_fee_paise - discount;
  quote := offers_private.build_quote(b.delivery_fee_paise, b.min_order_paise, subtotal, priced.lines, resolution);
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
          cross join lateral offers_private.evaluate(o, caller, subtotal, b.delivery_fee_paise, clock_timestamp()) e
          where o.id = (p_accepted_pricing->'offer'->>'id')::uuid and o.business_id = b.id;
      end if;
      change_reason := coalesce(previous_reason, 'changed');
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
    saved_address_id,saved_address_version,placed_from_distance_m,kitchen_distance_m,subtotal_paise,delivery_fee_paise,discount_paise,total_paise,
    offer_id,offer_name,offer_code,offer_kind,idempotency_key,request_hash)
  values(order_id,b.id,caller,trim(p_delivery->>'name'),trim(p_delivery->>'phone'),
    concat_ws(', ',addr.house,addr.street_area,addr.landmark),addr.latitude,addr.longitude,
    addr.label,addr.custom_label,addr.house,addr.street_area,addr.landmark,addr.location_source,
    addr.id,addr.version,round(phone_distance)::integer,round(kitchen_distance)::integer,subtotal::integer,b.delivery_fee_paise,discount::integer,total::integer,
    (offer->>'id')::uuid,offer->>'name',offer->>'code',offer->>'kind',p_idempotency_key,request_digest)
  returning * into existing;
  if jsonb_typeof(offer) = 'object' then
    insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id) values(existing.offer_id,existing.id,caller,b.id);
  end if;
  for item in select value from jsonb_array_elements(p_items) loop
    select * into strict menu from public.menu_items where id=(item->>'menu_item_id')::uuid;
    qty := (item->>'quantity')::integer;
    insert into public.order_items(order_id,menu_item_id,name,unit_price_paise,quantity,line_total_paise,diet)
      values(order_id,menu.id,menu.name,menu.price_paise,qty,menu.price_paise::bigint*qty,menu.diet);
  end loop;
  insert into public.order_status_history(order_id,status,changed_by) values(order_id,'placed',caller);
  return jsonb_build_object('outcome','placed','id',existing.id,'order_number',existing.order_number,'business_id',existing.business_id,'status',existing.status,'version',existing.version,'subtotal_paise',existing.subtotal_paise,'delivery_fee_paise',existing.delivery_fee_paise,'discount_paise',existing.discount_paise,
    'offer',case when existing.offer_id is null then null else jsonb_build_object('id',existing.offer_id,'name',existing.offer_name,'code',existing.offer_code,'kind',existing.offer_kind) end,
    'total_paise',existing.total_paise,'created_at',existing.created_at);
end $$;


-- Owners: open/closed switch.
create or replace function public.set_accepting_orders(p_business_slug text, p_accepting boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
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


-- Owners: order status transitions.
create or replace function public.transition_order(p_order_id uuid, p_status text, p_expected_version integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; caller uuid := auth.uid(); actor text; step bigint; target_customer uuid; target_business uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  perform 1 from auth.users where id=caller for key share;
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
  select customer_id,business_id into target_customer,target_business from public.orders where id=p_order_id;
  if not found or not public.is_business_admin(target_business) then raise exception 'order unavailable' using errcode='42501'; end if;
  perform customer_lifecycle_private.lock_account(target_customer);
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


-- Owners: menu reordering.
create or replace function public.reorder_menu_items(p_business_slug text, p_category_id uuid, p_item_ids uuid[])
returns integer language plpgsql security definer set search_path = '' as $$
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


create or replace function public.reorder_menu_categories(p_business_slug text, p_category_ids uuid[])
returns integer language plpgsql security definer set search_path = '' as $$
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

-- Customers: notification read markers.
create or replace function public.mark_customer_notification_read(p_business_slug text, p_notification_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); business uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  if p_notification_id is null then raise exception 'notification required' using errcode='22023'; end if;
  select id into business from public.businesses where slug=p_business_slug;
  if business is null then raise exception 'invalid restaurant' using errcode='22023'; end if;
  update public.customer_notifications set read_at=coalesce(read_at,clock_timestamp())
    where id=p_notification_id and user_id=caller and business_id=business
      and not public.is_business_admin(business) and created_at >= now()-interval '30 days';
  return found;
end $$;

create or replace function public.mark_all_customer_notifications_read(p_business_slug text)
returns integer language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); business uuid; changed integer;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  select id into business from public.businesses where slug=p_business_slug;
  if business is null then raise exception 'invalid restaurant' using errcode='22023'; end if;
  update public.customer_notifications set read_at=clock_timestamp()
    where user_id=caller and business_id=business and not public.is_business_admin(business)
      and read_at is null and created_at >= now()-interval '30 days';
  get diagnostics changed = row_count;
  return changed;
end $$;

-- Folded from 20261126010000_active_session_rls.sql (#368)
-- Active-session authorization for direct writes through row-level security (#213, slice B).
--
-- Slice A made the checkout and owner write RPCs refuse a JWT whose Auth session is gone or expired. Clients can also
-- write four tables directly, with RLS as the only gate: menu_items and menu_categories (insert/update/delete), offers
-- (insert/update), customer_addresses (insert/update/delete) and customer_notifications (update of read_at). This
-- migration adds the same requirement to exactly those write policies. SELECT policies are untouched.
--
-- RLS cannot take row locks, and a policy expression must be cheap, so this predicate is a plain STABLE lookup. It does
-- NOT lock auth.sessions or auth.users, and so adds nothing to the lock order (users -> sessions -> accounts -> business
-- -> advisory -> rows, docs/RELEASE.md). The consequence, accepted: a sign-out that commits while a direct write is in
-- flight is not waited for, exactly as for any plain read-then-write; the next statement is refused. The RPCs keep their
-- locking check (customer_lifecycle_private.require_active_session).
--
-- The predicate answers only for the caller's own session (it takes no argument; it reads auth.uid() and the JWT's
-- session_id), so it cannot be used to probe another user's sessions. It returns true or raises 42501 'invalid session'
-- with detail INVALID_SESSION, the same error the RPCs raise, so PostgREST reports an inactive session on an INSERT, an
-- UPDATE or a DELETE identically, and the app can tell it apart from an ordinary RLS refusal (which is a bare 42501
-- on INSERT and zero rows on UPDATE/DELETE).
-- A session id must be the canonical hyphenated UUID Auth issues; anything else is refused (never an error from a cast).

create schema session_rls_private;
revoke all on schema session_rls_private from public, anon, authenticated, service_role;
-- Policies run as the caller, so only the signed-in role needs to resolve and execute the predicate.
grant usage on schema session_rls_private to authenticated;

create function session_rls_private.require_active_session() returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare claim text := auth.jwt()->>'session_id';
begin
  if auth.uid() is not null and claim ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform 1 from auth.sessions s
      where s.id = claim::uuid and s.user_id = auth.uid() and (s.not_after is null or s.not_after > clock_timestamp());
    if found then return true; end if;
  end if;
  raise exception 'invalid session' using errcode = '42501', detail = 'INVALID_SESSION';
end $$;
revoke all on function session_rls_private.require_active_session() from public, anon, authenticated, service_role;
grant execute on function session_rls_private.require_active_session() to authenticated;

-- Each policy below is the existing one with ONE added conjunct. The sub-select makes the planner evaluate the
-- predicate once per statement instead of once per row.

-- menu_items (baseline)
drop policy menu_admin_insert on public.menu_items;
drop policy menu_admin_update on public.menu_items;
drop policy menu_admin_delete on public.menu_items;
create policy menu_admin_insert on public.menu_items for insert to authenticated
  with check (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()));
create policy menu_admin_update on public.menu_items for update to authenticated
  using (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()))
  with check (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()));
create policy menu_admin_delete on public.menu_items for delete to authenticated
  using (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()));

-- menu_categories (baseline)
drop policy categories_admin_insert on public.menu_categories;
drop policy categories_admin_update on public.menu_categories;
drop policy categories_admin_delete on public.menu_categories;
create policy categories_admin_insert on public.menu_categories for insert to authenticated
  with check (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()));
create policy categories_admin_update on public.menu_categories for update to authenticated
  using (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()))
  with check (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()));
create policy categories_admin_delete on public.menu_categories for delete to authenticated
  using (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()));

-- offers (offers_and_pricing; there is no delete policy or grant)
drop policy offers_admin_insert on public.offers;
drop policy offers_admin_update on public.offers;
create policy offers_admin_insert on public.offers for insert to authenticated
  with check (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()));
create policy offers_admin_update on public.offers for update to authenticated
  using (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()))
  with check (public.is_business_admin(business_id) and (select session_rls_private.require_active_session()));

-- customer_addresses (baseline)
drop policy customer_addresses_own_insert on public.customer_addresses;
drop policy customer_addresses_own_update on public.customer_addresses;
drop policy customer_addresses_own_delete on public.customer_addresses;
create policy customer_addresses_own_insert on public.customer_addresses for insert to authenticated
  with check (customer_id = auth.uid() and (select session_rls_private.require_active_session()));
create policy customer_addresses_own_update on public.customer_addresses for update to authenticated
  using (customer_id = auth.uid() and (select session_rls_private.require_active_session()))
  with check (customer_id = auth.uid() and (select session_rls_private.require_active_session()));
create policy customer_addresses_own_delete on public.customer_addresses for delete to authenticated
  using (customer_id = auth.uid() and (select session_rls_private.require_active_session()));

-- customer_notifications: update of read_at (baseline; the only column grant is read_at)
drop policy customer_notifications_own_read on public.customer_notifications;
create policy customer_notifications_own_read on public.customer_notifications for update to authenticated
  using (user_id=auth.uid() and not public.is_business_admin(business_id) and created_at >= now()-interval '30 days'
    and (select session_rls_private.require_active_session()))
  with check (user_id=auth.uid() and not public.is_business_admin(business_id) and created_at >= now()-interval '30 days'
    and (select session_rls_private.require_active_session()));

-- Folded from 20261126030910_checkout_phone_order_budget.sql (#368)
-- Preserve the active-session implementation and lock order; only the recipient phone predicate changes.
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
      'total_paise',existing.total_paise,'created_at',existing.created_at);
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
  subtotal := priced.subtotal;
  resolution := offers_private.resolve(b.id, caller, offer_code, subtotal, b.delivery_fee_paise, locked);
  if resolution->'error' <> 'null'::jsonb then
    -- The code no longer applies. Never drop it silently: refuse with the reason and the cart priced without it,
    -- which is exactly what a retry without the code will compute. (resolve returned, so its attempt log commits.)
    code_error := resolution->'error';
    resolution := offers_private.resolve(b.id, caller, null, subtotal, b.delivery_fee_paise, null);
  end if;
  discount := (resolution->>'discount_paise')::bigint;
  offer := resolution->'offer';
  total := subtotal + b.delivery_fee_paise - discount;
  quote := offers_private.build_quote(b.delivery_fee_paise, b.min_order_paise, subtotal, priced.lines, resolution);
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
          cross join lateral offers_private.evaluate(o, caller, subtotal, b.delivery_fee_paise, clock_timestamp()) e
          where o.id = (p_accepted_pricing->'offer'->>'id')::uuid and o.business_id = b.id;
      end if;
      change_reason := coalesce(previous_reason, 'changed');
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
    saved_address_id,saved_address_version,placed_from_distance_m,kitchen_distance_m,subtotal_paise,delivery_fee_paise,discount_paise,total_paise,
    offer_id,offer_name,offer_code,offer_kind,idempotency_key,request_hash)
  values(order_id,b.id,caller,trim(p_delivery->>'name'),trim(p_delivery->>'phone'),
    concat_ws(', ',addr.house,addr.street_area,addr.landmark),addr.latitude,addr.longitude,
    addr.label,addr.custom_label,addr.house,addr.street_area,addr.landmark,addr.location_source,
    addr.id,addr.version,round(phone_distance)::integer,round(kitchen_distance)::integer,subtotal::integer,b.delivery_fee_paise,discount::integer,total::integer,
    (offer->>'id')::uuid,offer->>'name',offer->>'code',offer->>'kind',p_idempotency_key,request_digest)
  returning * into existing;
  if jsonb_typeof(offer) = 'object' then
    insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id) values(existing.offer_id,existing.id,caller,b.id);
  end if;
  for item in select value from jsonb_array_elements(p_items) loop
    select * into strict menu from public.menu_items where id=(item->>'menu_item_id')::uuid;
    qty := (item->>'quantity')::integer;
    insert into public.order_items(order_id,menu_item_id,name,unit_price_paise,quantity,line_total_paise,diet)
      values(order_id,menu.id,menu.name,menu.price_paise,qty,menu.price_paise::bigint*qty,menu.diet);
  end loop;
  insert into public.order_status_history(order_id,status,changed_by) values(order_id,'placed',caller);
  return jsonb_build_object('outcome','placed','id',existing.id,'order_number',existing.order_number,'business_id',existing.business_id,'status',existing.status,'version',existing.version,'subtotal_paise',existing.subtotal_paise,'delivery_fee_paise',existing.delivery_fee_paise,'discount_paise',existing.discount_paise,
    'offer',case when existing.offer_id is null then null else jsonb_build_object('id',existing.offer_id,'name',existing.offer_name,'code',existing.offer_code,'kind',existing.offer_kind) end,
    'total_paise',existing.total_paise,'created_at',existing.created_at);
end $$;

-- Checkout already holds the caller's account row lock before reaching the order insert.
-- This trigger sorts before assign_order_number, so direct inserts lock the account before the order counter.
-- Reacquiring the account lock is a no-op for checkout and serializes privileged insert paths too.
-- Replayed keys return before INSERT, and all side effects roll back with a refused insert.
create index orders_checkout_budget_idx on public.orders(customer_id, business_id, created_at desc);

create function offers_private.enforce_order_budget() returns trigger
language plpgsql security definer set search_path = '' as $$
declare cutoff timestamptz;
begin
  perform customer_lifecycle_private.lock_account(new.customer_id);
  cutoff := pg_catalog.clock_timestamp() - interval '1 hour';
  if (select count(*) from public.orders o
      where o.customer_id = new.customer_id and o.business_id = new.business_id
        and o.created_at > cutoff) >= 20 then
    raise exception 'order submission limit reached' using errcode = 'PT429', detail = 'ORDER_RATE_LIMITED';
  end if;
  return new;
end $$;
revoke all on function offers_private.enforce_order_budget() from public, anon, authenticated, service_role;
create trigger a0_checkout_order_budget before insert on public.orders
for each row execute function offers_private.enforce_order_budget();

-- Folded from 20261126120000_refuse_sample_dishes.sql (#368)
-- #243: the server refused only unavailable dishes, so a sample (is_demo) dish marked available could be quoted and
-- ordered by any client calling the RPC directly. offers_private.price_items is the one place both
-- offers_private.quote_order and offers_private.place_order validate cart lines, so the refusal lives here and covers
-- both. A sample dish fails exactly like an unavailable one ('item unavailable', 22023), which the app already maps.
-- place_order replays an existing order before it prices anything, so an order placed earlier is still returned.
-- Body identical to 20261120070000_offers_and_pricing.sql except the two "and not is_demo" predicates. CREATE OR
-- REPLACE keeps the owner, the security definer setting, search_path and the grants (none for client roles).
create or replace function offers_private.price_items(p_business uuid, p_items jsonb, p_lock boolean)
returns table (subtotal bigint, lines jsonb) language plpgsql security definer set search_path = '' as $$
declare item jsonb; menu public.menu_items%rowtype; item_id uuid; qty integer; seen uuid[] := array[]::uuid[];
begin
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
end $$;

-- Folded from 20261126120100_refuse_demo_restaurants.sql (#368)
-- #245: shared pricing refuses demo restaurants. Existing orders replay before pricing.
create or replace function offers_private.price_items(p_business uuid, p_items jsonb, p_lock boolean)
returns table (subtotal bigint, lines jsonb) language plpgsql security definer set search_path = '' as $$
declare item jsonb; menu public.menu_items%rowtype; item_id uuid; qty integer; seen uuid[] := array[]::uuid[];
begin
  if exists (select 1 from public.businesses where id = p_business and is_demo) then
    raise exception 'demo restaurant cannot take orders' using errcode = '22023', detail = 'DEMO_RESTAURANT';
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
end $$;

-- Folded from 20261126150000_customer_profiles.sql (#368)
-- Customer profile shared by both restaurant apps (#45, slice 1: database).
--
-- One row per Auth account, holding the customer's full name. It is not per restaurant: a customer who signs in to
-- either app (each with its own session) reads and writes the same row. Phone comes from Auth and is not stored here.
-- Orders keep their own customer_name / customer_phone snapshots; this table never changes them.
--
-- Privacy. Only the owner of a row can see or change it. Restaurant owners, admins and business members get no policy
-- and no grant of their own: being an admin of a restaurant gives no access here. anon has no privilege at all and
-- service_role is unchanged (it bypasses RLS, as everywhere). Owner names in the owners' app come from the membership
-- (#59), not from profiles.
--
-- Account initialization / backfill. Profiles are created on first save: no name is stored anywhere server-side today
-- (the checkout's "Me" name lives only on the device, and auth user_metadata is not trusted), so there is nothing to
-- backfill and no row is created at sign-up. A missing row simply means "no name yet" (the app asks once per account).
-- Never invent a row from user_metadata or from an order's customer_name.
--
-- Writes. A client may set only full_name: INSERT and UPDATE are granted on that column alone, and user_id defaults to
-- auth.uid(), so a request cannot name another user or change the row's owner (a trigger also refuses it for any role).
-- That is what PostgREST's upsert (on_conflict=user_id) sends. There is no DELETE grant or policy; the row goes only with
-- the Auth account (ON DELETE CASCADE, which runs without RLS). Write policies require an active Auth session exactly as
-- the other direct writes do (#213 slice B, session_rls_private.require_active_session(), a lock-free STABLE lookup);
-- SELECT does not.
--
-- Lock order (docs/RELEASE.md): unchanged. The table takes no advisory or lifecycle lock and nothing locks it; its only
-- lock interaction is the FK to auth.users (KEY SHARE on the user row, the first lock in the order) and the cascade.
-- Row-level security is enabled but not forced, like the rest of the schema: the table owner (migrations, trusted
-- SECURITY DEFINER code) bypasses it.

create table public.profiles (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  full_name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint profiles_full_name_trimmed_check check (char_length(btrim(full_name)) between 1 and 120 and full_name = btrim(full_name))
);

alter table public.profiles enable row level security;

-- The row's owner, creation time and update time are managed here, not by clients.
create function public.prepare_profile() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now(); new.updated_at := new.created_at;
  else
    if new.user_id is distinct from old.user_id then raise exception 'profile owner is immutable' using errcode = '22023'; end if;
    new.created_at := old.created_at; new.updated_at := now();
  end if;
  return new;
end $$;
revoke all on function public.prepare_profile() from public, anon, authenticated, service_role;
create trigger prepare_profile before insert or update on public.profiles
  for each row execute function public.prepare_profile();

create policy profiles_own_select on public.profiles for select to authenticated using (user_id = auth.uid());
create policy profiles_own_insert on public.profiles for insert to authenticated
  with check (user_id = auth.uid() and (select session_rls_private.require_active_session()));
create policy profiles_own_update on public.profiles for update to authenticated
  using (user_id = auth.uid() and (select session_rls_private.require_active_session()))
  with check (user_id = auth.uid() and (select session_rls_private.require_active_session()));

revoke all on public.profiles from public, anon, authenticated;
grant select on public.profiles to authenticated;
grant insert (full_name) on public.profiles to authenticated;
grant update (full_name) on public.profiles to authenticated;

-- Folded from 20261126200000_opening_hours.sql (#368)
-- #253 slice 1: per-restaurant opening hours, owner-editable, enforced by the server.
--
-- Representation. businesses.opens_at / closes_at are wall-clock times in India time (Asia/Kolkata), minute precision,
-- one window per day. Both null means no hours are set and the restaurant is open all day. The window is
-- [opens_at, closes_at): opening is inclusive, closing is exclusive. A closing time of 00:00 means midnight at the END of
-- the day (so 11:00 to 00:00 is 11:00 to midnight); 24:00 is never stored (the owner RPC normalises it to 00:00 and the check
-- rejects it), so midnight has exactly one representation. Nothing crosses into the next day: a window needs
-- opens_at < closes_at, or closes_at = 00:00 with opens_at after 00:00. opens_at = closes_at is invalid.
--
-- Enforcement is in offers_private.price_items, which quote_order and place_order both call; place_order calls it only
-- after its idempotent-replay lookup, so a replay of an order already placed still returns outside hours. A closed
-- restaurant is refused with SQLSTATE PT409 (the same as the owner's open/closed switch, HTTP 409), DETAIL
-- 'OUTSIDE_HOURS' and HINT = the opening time as HH:MM. The switch (accepting_orders, #58) still applies within hours.
--
-- Lock order (docs/RELEASE.md): unchanged. save_opening_hours takes users KEY SHARE and sessions SHARE
-- (require_active_session), then the business row FOR NO KEY UPDATE, then the owner's membership FOR SHARE, exactly as
-- save_restaurant_settings. Checkout holds the business row FOR SHARE, so an hours edit waits for a checkout in flight
-- and a later checkout sees the new hours; the hours check reads the business row inside that lock. No new lock.

alter table public.businesses add column opens_at time(0), add column closes_at time(0);
alter table public.businesses add constraint business_opening_hours_valid check (
  (opens_at is null and closes_at is null) or (
    opens_at is not null and closes_at is not null
    and opens_at >= time '00:00' and opens_at < time '24:00' and closes_at >= time '00:00' and closes_at < time '24:00'
    and extract(second from opens_at) = 0 and extract(second from closes_at) = 0
    and opens_at <> closes_at and (opens_at < closes_at or closes_at = time '00:00')
  )
);

-- Owner decisions (26 Nov 2026), set only where nothing has been set. A fresh project has no restaurant rows when
-- migrations run; docs/RELEASE.md carries the same two statements for the trusted setup step.
update public.businesses set opens_at = time '11:00', closes_at = time '00:00'
  where slug = 'kokani-dine-inn' and opens_at is null and closes_at is null;
update public.businesses set opens_at = time '09:00', closes_at = time '19:30'
  where slug = 'ammu-sammu' and opens_at is null and closes_at is null;

-- Hours are owner-editable settings: they bump settings_version like the other four.
drop trigger restaurant_settings_version on public.businesses;
create trigger restaurant_settings_version before update of contact_phone, whatsapp_phone, delivery_fee_paise, min_order_paise, opens_at, closes_at
  on public.businesses for each row execute function restaurant_settings_private.bump_version();

-- Pure: is the instant p_at inside the window? Null hours mean always open.
create function public.business_open_at(p_opens time, p_closes time, p_at timestamptz)
returns boolean language sql stable set search_path = '' as $$
  select case when p_opens is null or p_closes is null then true
    else (p_at at time zone 'Asia/Kolkata')::time >= p_opens
      and ((p_at at time zone 'Asia/Kolkata')::time < p_closes or p_closes = time '00:00') end
$$;
-- A restaurant's hours at p_at (default now). Unknown restaurants are never open. Invoker rights: businesses is public.
create function public.business_open_now(p_business uuid, p_at timestamptz default now())
returns boolean language sql stable set search_path = '' as $$
  select coalesce((select public.business_open_at(b.opens_at, b.closes_at, p_at) from public.businesses b where b.id = p_business), false)
$$;

-- Owner edit. Same checks, order and optimistic concurrency as save_settings; the form sends both times, or both null
-- to clear the hours. '24:00' is accepted as midnight and stored as 00:00.
create function restaurant_settings_private.save_opening_hours(p_business_slug text, p_opens_at time, p_closes_at time, p_expected_version integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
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
create function public.save_opening_hours(p_business_slug text, p_opens_at time, p_closes_at time, p_expected_version integer)
returns jsonb language sql security invoker set search_path = '' as $$
  select restaurant_settings_private.save_opening_hours(p_business_slug, p_opens_at, p_closes_at, p_expected_version)
$$;

revoke all on function public.business_open_at(time,time,timestamptz), public.business_open_now(uuid,timestamptz),
  restaurant_settings_private.save_opening_hours(text,time,time,integer), public.save_opening_hours(text,time,time,integer)
  from public, anon, authenticated;
grant execute on function public.business_open_at(time,time,timestamptz), public.business_open_now(uuid,timestamptz) to anon, authenticated;
grant execute on function restaurant_settings_private.save_opening_hours(text,time,time,integer), public.save_opening_hours(text,time,time,integer) to authenticated;

-- Shared pricing (copied exactly from 20261126120100_refuse_demo_restaurants.sql); the ONLY change is the added
-- hours check directly after the demo check.
create or replace function offers_private.price_items(p_business uuid, p_items jsonb, p_lock boolean)
returns table (subtotal bigint, lines jsonb) language plpgsql security definer set search_path = '' as $$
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
end $$;

-- Folded from 20261126210000_account_deletion.sql (#368)
-- Customer account deletion (#51, slice 1: database and services; no screens).
--
-- Owner decision of 26 Nov 2026: the account closes at once and the active data goes at once (profile, saved addresses,
-- device tokens, notifications, restaurant links); past orders stay with the restaurant and a scheduled job blanks the
-- customer's name, phone, address and pin when the retention period ends. The period is a setting, 365 days as a
-- placeholder until the lawyer answers under #195 (DPDP Rules 2025, rule 8(3)). Nothing here depends on that answer.
--
-- 1. Auth user removal. SQL cannot call GoTrue's admin API, and whether the SECURITY DEFINER owner may DELETE from auth.users
--    on a hosted project cannot be shown by local tests (they run as superuser). So the RPC does everything except remove
--    the auth.users row: it marks the account deletion_pending (the unused state in customer_lifecycle_private.accounts),
--    stamps deletion_requested_at, and a trusted finisher (an Edge Function with the service role in a later slice, or the
--    SQL fallback in docs/RELEASE.md) removes the user. A pending account can do nothing: checkout, join, leave and
--    token registration already refuse it through lock_account, and the RLS session helper below now refuses it too, so
--    a fresh sign-in with the same phone can neither create a profile or address nor order. Removing the auth user then
--    cascades the remaining rows (accounts, sessions, leftovers) and signs the person out everywhere.
--    service_role lists what still waits for that step with list_accounts_pending_auth_deletion().
-- 2. Orders stay. orders.customer_id becomes nullable (ON DELETE SET NULL, so even a direct auth user delete cannot be
--    blocked or lose an order). A BEFORE UPDATE trigger stamps orders.customer_deleted_at the moment the link is cut, by
--    this RPC or by the foreign key action. The retention clock runs from that stamp, per order. offer_redemptions keeps
--    its rows too (customer_id set null) so an offer's usage counts stay right. checkout_pricing_rejections is only a
--    replay guard for a customer who no longer exists and its primary key contains customer_id, so it is deleted
--    (ON DELETE CASCADE) rather than nulled.
-- 3. Purge. purge_deleted_customer_order_snapshots() (service_role only) blanks the customer snapshot columns of orders
--    whose customer_deleted_at is older than the retention setting, once, and stamps customer_pii_purged_at. CHECK
--    constraints keep the snapshot columns required for every order that is not purged.
--
-- Lock order (docs/RELEASE.md): users KEY SHARE -> sessions SHARE -> accounts FOR UPDATE -> business (FOR NO KEY UPDATE for
-- an owner, the shared per-restaurant owner lock; #59 reuses it) -> advisory -> token, order and other rows. The same
-- accounts lock serializes the active-order check with checkout (place_order and transition_order take it first).

-- 1. Account state and retention setting -------------------------------------------------------
alter table customer_lifecycle_private.accounts
  add column deletion_requested_at timestamptz,
  add constraint accounts_deletion_requested_pending check (deletion_requested_at is null or state = 'deletion_pending');

-- One row, changed in one place: update customer_lifecycle_private.retention_settings set order_snapshot_retention = interval '...'.
create table customer_lifecycle_private.retention_settings (
  singleton boolean primary key default true check (singleton),
  order_snapshot_retention interval not null default interval '365 days' check (order_snapshot_retention >= interval '1 day')
);
insert into customer_lifecycle_private.retention_settings default values;
alter table customer_lifecycle_private.retention_settings enable row level security;
revoke all on customer_lifecycle_private.retention_settings from public, anon, authenticated, service_role;

-- A pending account is refused by every RLS write that requires an active session (profile and address inserts, owner
-- writes), with the error the lifecycle lock raises. SELECT policies do not call this helper and are unchanged.
create or replace function session_rls_private.require_active_session() returns boolean
language plpgsql stable security definer set search_path = '' as $$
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
end $$;

-- 2. Orders and records that outlive the account -----------------------------------------------
alter table public.orders drop constraint orders_customer_id_fkey;
alter table public.orders alter column customer_id drop not null;
alter table public.orders add constraint orders_customer_id_fkey foreign key (customer_id) references auth.users(id) on delete set null;
alter table public.orders
  add column customer_deleted_at timestamptz,
  add column customer_pii_purged_at timestamptz;
alter table public.orders alter column customer_name drop not null, alter column customer_phone drop not null,
  alter column delivery_address_line drop not null, alter column latitude drop not null, alter column longitude drop not null;
alter table public.orders drop constraint order_address_evidence;
alter table public.orders
  -- Linked to a customer, or anonymised with the time the link was cut; never both, never neither.
  add constraint orders_customer_link check ((customer_id is not null and customer_deleted_at is null) or (customer_id is null and customer_deleted_at is not null)),
  add constraint orders_purge_after_deletion check (customer_pii_purged_at is null or (customer_id is null and customer_pii_purged_at >= customer_deleted_at)),
  -- Until purged every snapshot stays required, exactly as before; a purged order carries none of them.
  add constraint orders_snapshot_required check (customer_pii_purged_at is not null or (customer_name is not null and customer_phone is not null
    and delivery_address_line is not null and latitude is not null and longitude is not null
    and saved_address_id is not null and saved_address_version is not null and address_label is not null and address_house is not null
    and address_street_area is not null and address_location_source is not null)),
  add constraint orders_snapshot_blank_when_purged check (customer_pii_purged_at is null or (customer_name is null and customer_phone is null
    and delivery_address_line is null and latitude is null and longitude is null and address_label is null and address_custom_label is null
    and address_house is null and address_street_area is null and address_landmark is null and address_location_source is null
    and saved_address_id is null and saved_address_version is null and placed_from_distance_m is null and kitchen_distance_m is null));
create index orders_purge_due_idx on public.orders (customer_deleted_at) where customer_pii_purged_at is null and customer_id is null;

-- The link is cut either by request_account_deletion or by the foreign key's SET NULL: stamp the time in both.
create function customer_lifecycle_private.stamp_customer_deleted() returns trigger language plpgsql set search_path = '' as $$
begin
  if old.customer_id is not null and new.customer_id is null and new.customer_deleted_at is null then
    new.customer_deleted_at := clock_timestamp();
  end if;
  return new;
end $$;
create trigger stamp_customer_deleted before update of customer_id on public.orders
  for each row execute function customer_lifecycle_private.stamp_customer_deleted();
revoke all on function customer_lifecycle_private.stamp_customer_deleted() from public, anon, authenticated, service_role;

alter table public.offer_redemptions drop constraint offer_redemptions_customer_id_fkey;
alter table public.offer_redemptions alter column customer_id drop not null;
alter table public.offer_redemptions add constraint offer_redemptions_customer_id_fkey foreign key (customer_id) references auth.users(id) on delete set null;

alter table public.checkout_pricing_rejections drop constraint checkout_pricing_rejections_customer_id_fkey;
alter table public.checkout_pricing_rejections add constraint checkout_pricing_rejections_customer_id_fkey foreign key (customer_id) references auth.users(id) on delete cascade;

-- order_status_history.changed_by also blocked the delete (an owner who is also deleting their account).
alter table public.order_status_history drop constraint order_status_history_changed_by_fkey;
alter table public.order_status_history add constraint order_status_history_changed_by_fkey foreign key (changed_by) references auth.users(id) on delete set null;

-- An anonymised order is always final, so no transition can reach it; but an owner's attempt would take the customer's
-- lifecycle lock first and fail on a null customer with a misleading authentication error. Same function as
-- 20261126000000_active_session_checks.sql with the lock made conditional, so the refusal is the ordinary 'invalid order transition'.
create or replace function public.transition_order(p_order_id uuid, p_status text, p_expected_version integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; caller uuid := auth.uid(); actor text; step bigint; target_customer uuid; target_business uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  perform 1 from auth.users where id=caller for key share;
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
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

-- The customer-owned active data, removed on the first request and again on every repeat (the RLS active-session helper takes no
-- lock, so a profile or address written at the very moment of deletion can land after the first pass; a repeat call or the
-- trusted finisher cleans it up). Idempotent. Called with the accounts lock held.
create function customer_lifecycle_private.clear_account_active_data(caller uuid, cutoff timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- Device tokens (every audience): lock in id order, keep completed push audit rows with the token reference removed, drop
  -- pending jobs with their tokens (same order as leave_business).
  perform d.id from public.device_tokens d where d.user_id = caller order by d.id for update;
  update public.notification_outbox q set device_token_id = null from public.device_tokens d
    where q.device_token_id = d.id and q.completed_at is not null and d.user_id = caller;
  delete from public.notification_outbox q using public.device_tokens d where q.device_token_id = d.id and q.completed_at is null and d.user_id = caller;
  delete from public.device_tokens where user_id = caller;
  perform public.purge_customer_notifications(caller, null, cutoff);

  delete from public.customer_addresses where customer_id = caller;
  delete from public.profiles where user_id = caller;
  delete from public.customer_businesses where customer_id = caller;
  delete from customer_lifecycle_private.leave_requests where customer_id = caller;
  delete from offers_private.code_attempts where customer_id = caller;
  delete from public.checkout_pricing_rejections where customer_id = caller;

end $$;
revoke all on function customer_lifecycle_private.clear_account_active_data(uuid, timestamptz) from public, anon, authenticated, service_role;

-- An order whose customer was removed by a direct auth.users delete can still be transitioned by the owner: the feed row has no
-- recipient, so skip it. Identical to the baseline function except for the one added line (guard on a null customer).
create or replace function public.record_customer_notification() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then return new; end if;
  if new.customer_id is null then return new; end if;
  insert into public.customer_notifications(user_id,business_id,order_id,event_status,title,body)
  values(new.customer_id,new.business_id,new.id,new.status,'Order update',case new.status
    when 'placed' then 'Your order was placed.'
    when 'accepted' then 'Your order was accepted.'
    when 'preparing' then 'Your order is being prepared.'
    when 'out_for_delivery' then 'Your order is out for delivery.'
    when 'delivered' then 'Your order was delivered.'
    when 'cancelled' then 'Your order was cancelled.' end)
  on conflict on constraint customer_notification_event_unique do nothing;
  return new;
end $$;

-- 3. The deletion request -----------------------------------------------------------------------
-- Everything commits together or nothing does. A second call (a retry after a lost response, or after signing in again with
-- the same phone) finds the account already pending and returns the same confirmation without doing anything.
create function customer_lifecycle_private.request_account_deletion() returns jsonb
language plpgsql security definer set search_path = '' as $$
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

create function public.request_account_deletion() returns jsonb
language sql security invoker set search_path = '' as $$ select customer_lifecycle_private.request_account_deletion() $$;
revoke all on function customer_lifecycle_private.request_account_deletion(), public.request_account_deletion()
  from public, anon, authenticated, service_role;
grant execute on function customer_lifecycle_private.request_account_deletion(), public.request_account_deletion() to authenticated;

-- 4. The trusted finisher's list and the retention purge (service_role and the SQL editor only) --
create function public.list_accounts_pending_auth_deletion(p_limit integer default 100)
returns table (customer_id uuid, requested_at timestamptz) language sql stable security definer set search_path = '' as $$
  select a.customer_id, a.deletion_requested_at from customer_lifecycle_private.accounts a
  where a.state = 'deletion_pending' and a.deletion_requested_at is not null
  order by a.deletion_requested_at, a.customer_id limit greatest(coalesce(p_limit, 100), 0)
$$;

create function customer_lifecycle_private.order_snapshot_retention() returns interval
language sql stable security definer set search_path = '' as $$
  select order_snapshot_retention from customer_lifecycle_private.retention_settings where singleton
$$;
revoke all on function customer_lifecycle_private.order_snapshot_retention() from public, anon, authenticated, service_role;

create function public.purge_deleted_customer_order_snapshots() returns integer
language plpgsql security definer set search_path = '' as $$
declare purged integer;
begin
  update public.orders set
    customer_name = null, customer_phone = null, delivery_address_line = null, latitude = null, longitude = null,
    address_label = null, address_custom_label = null, address_house = null, address_street_area = null, address_landmark = null,
    address_location_source = null, saved_address_id = null, saved_address_version = null, placed_from_distance_m = null, kitchen_distance_m = null,
    customer_pii_purged_at = clock_timestamp()
  where customer_id is null and customer_pii_purged_at is null and status in ('delivered', 'cancelled')
    and customer_deleted_at < clock_timestamp() - customer_lifecycle_private.order_snapshot_retention();
  get diagnostics purged = row_count;
  return purged;
end $$;
revoke all on function public.list_accounts_pending_auth_deletion(integer), public.purge_deleted_customer_order_snapshots()
  from public, anon, authenticated, service_role;
grant execute on function public.list_accounts_pending_auth_deletion(integer), public.purge_deleted_customer_order_snapshots() to service_role;

-- Folded from 20261126210100_remove_redundant_transition_user_lock.sql (#368)
-- #238: require_active_session already holds the caller's user lock.
create or replace function public.transition_order(p_order_id uuid, p_status text, p_expected_version integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.orders%rowtype; caller uuid := auth.uid(); actor text; step bigint; target_customer uuid; target_business uuid;
begin
  if caller is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  if not found then raise exception 'authentication required' using errcode='42501'; end if;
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

-- Folded from 20261126220000_finish_account_deletions.sql (#368)
-- Customer account deletion (#51, slice 2a: the trusted finisher's database side; no screens).
--
-- The finish-account-deletions Edge Function (service role) removes the Auth user of each account that
-- list_accounts_pending_auth_deletion() returns. Two service-role-only RPCs bracket the Auth admin call, because SQL cannot make it:
--   prepare_account_auth_deletion(id)   re-runs the active-data cleanup under the account lock, as docs/RELEASE.md asks, and says
--                                       whether the Auth user may now be deleted ('pending'), is already gone ('gone') or must NOT be
--                                       deleted because the account is not pending ('not_pending').
--   complete_account_auth_deletion(id, requested_at)  after the admin call: refuses unless the auth.users row is really gone, then
--                                       records the completion. Idempotent (a retry after a lost response changes nothing).
-- The accounts row cascades away with the Auth user, so completion is recorded in its own table. It holds the account's random id (the
-- primary key makes the call idempotent and lets a later status check ask "is this deletion finished") and two timestamps, no name,
-- phone or address, and nothing else links to that id any more (orders were unlinked by request_account_deletion or the foreign key).
-- Lock order as in docs/RELEASE.md: users KEY SHARE, then the accounts row FOR UPDATE, then the rows cleanup touches.

create table customer_lifecycle_private.account_deletion_completions (
  customer_id uuid primary key,
  requested_at timestamptz,
  completed_at timestamptz not null default clock_timestamp()
);
alter table customer_lifecycle_private.account_deletion_completions enable row level security;
revoke all on customer_lifecycle_private.account_deletion_completions from public, anon, authenticated, service_role;

create function public.prepare_account_auth_deletion(p_customer_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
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

create function public.complete_account_auth_deletion(p_customer_id uuid, p_requested_at timestamptz default null) returns boolean
language plpgsql security definer set search_path = '' as $$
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

revoke all on function public.prepare_account_auth_deletion(uuid), public.complete_account_auth_deletion(uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.prepare_account_auth_deletion(uuid), public.complete_account_auth_deletion(uuid, timestamptz) to service_role;

-- Folded from 20261127040000_require_offer_sessions.sql (#368)
-- #238: authorize offer lookups before pricing or logging a code attempt.
create or replace function offers_private.check_offer_code(p_business_slug text, p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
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

create or replace function offers_private.quote_order(p_business_slug text, p_items jsonb, p_offer_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare caller uuid := auth.uid(); b public.businesses%rowtype; priced record; r jsonb; code text; offer_error jsonb;
begin
  if caller is null then raise exception 'authentication required' using errcode = '42501'; end if;
  perform customer_lifecycle_private.require_active_session(caller);
  if p_offer_code is not null and char_length(p_offer_code) > 64 then raise exception 'invalid offer code' using errcode = '22023'; end if;
  code := nullif(upper(btrim(p_offer_code)), '');
  select * into b from public.businesses where slug = p_business_slug;
  if not found then raise exception 'business unavailable' using errcode = '22023'; end if;
  select * into priced from offers_private.price_items(b.id, p_items, false);
  r := offers_private.resolve(b.id, caller, code, priced.subtotal, b.delivery_fee_paise, null);
  if r->'error' <> 'null'::jsonb then
    offer_error := r->'error';
    r := offers_private.resolve(b.id, caller, null, priced.subtotal, b.delivery_fee_paise, null);
  end if;
  return jsonb_build_object('outcome', 'quoted',
    'pricing', offers_private.build_quote(b.delivery_fee_paise, b.min_order_paise, priced.subtotal, priced.lines, r),
    'offer_error', offer_error, 'nudge', r->'nudge');
end $$;

-- The helper itself rejects an absent user, and its successful PERFORM always sets FOUND.
create or replace function public.transition_order(p_order_id uuid, p_status text, p_expected_version integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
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

-- Folded from 20261127041500_checkout_budget_recovery.sql (#368)
-- New checkout snapshots use E.164. The original request digest continues to cover the caller's exact input.
-- Capture created_at after acquiring the account lock so a transaction started before a reset still counts afterwards.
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
      'total_paise',existing.total_paise,'created_at',existing.created_at);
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
  subtotal := priced.subtotal;
  resolution := offers_private.resolve(b.id, caller, offer_code, subtotal, b.delivery_fee_paise, locked);
  if resolution->'error' <> 'null'::jsonb then
    -- The code no longer applies. Never drop it silently: refuse with the reason and the cart priced without it,
    -- which is exactly what a retry without the code will compute. (resolve returned, so its attempt log commits.)
    code_error := resolution->'error';
    resolution := offers_private.resolve(b.id, caller, null, subtotal, b.delivery_fee_paise, null);
  end if;
  discount := (resolution->>'discount_paise')::bigint;
  offer := resolution->'offer';
  total := subtotal + b.delivery_fee_paise - discount;
  quote := offers_private.build_quote(b.delivery_fee_paise, b.min_order_paise, subtotal, priced.lines, resolution);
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
          cross join lateral offers_private.evaluate(o, caller, subtotal, b.delivery_fee_paise, clock_timestamp()) e
          where o.id = (p_accepted_pricing->'offer'->>'id')::uuid and o.business_id = b.id;
      end if;
      change_reason := coalesce(previous_reason, 'changed');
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
    saved_address_id,saved_address_version,placed_from_distance_m,kitchen_distance_m,subtotal_paise,delivery_fee_paise,discount_paise,total_paise,
    offer_id,offer_name,offer_code,offer_kind,idempotency_key,request_hash,created_at)
  values(order_id,b.id,caller,trim(p_delivery->>'name'),'+91' || pg_catalog.right(pg_catalog.regexp_replace(p_delivery->>'phone', '[[:space:]().-]', '', 'g'), 10),
    concat_ws(', ',addr.house,addr.street_area,addr.landmark),addr.latitude,addr.longitude,
    addr.label,addr.custom_label,addr.house,addr.street_area,addr.landmark,addr.location_source,
    addr.id,addr.version,round(phone_distance)::integer,round(kitchen_distance)::integer,subtotal::integer,b.delivery_fee_paise,discount::integer,total::integer,
    (offer->>'id')::uuid,offer->>'name',offer->>'code',offer->>'kind',p_idempotency_key,request_digest,pg_catalog.clock_timestamp())
  returning * into existing;
  if jsonb_typeof(offer) = 'object' then
    insert into public.offer_redemptions(offer_id,order_id,customer_id,business_id) values(existing.offer_id,existing.id,caller,b.id);
  end if;
  for item in select value from jsonb_array_elements(p_items) loop
    select * into strict menu from public.menu_items where id=(item->>'menu_item_id')::uuid;
    qty := (item->>'quantity')::integer;
    insert into public.order_items(order_id,menu_item_id,name,unit_price_paise,quantity,line_total_paise,diet)
      values(order_id,menu.id,menu.name,menu.price_paise,qty,menu.price_paise::bigint*qty,menu.diet);
  end loop;
  insert into public.order_status_history(order_id,status,changed_by) values(order_id,'placed',caller);
  return jsonb_build_object('outcome','placed','id',existing.id,'order_number',existing.order_number,'business_id',existing.business_id,'status',existing.status,'version',existing.version,'subtotal_paise',existing.subtotal_paise,'delivery_fee_paise',existing.delivery_fee_paise,'discount_paise',existing.discount_paise,
    'offer',case when existing.offer_id is null then null else jsonb_build_object('id',existing.offer_id,'name',existing.offer_name,'code',existing.offer_code,'kind',existing.offer_kind) end,
    'total_paise',existing.total_paise,'created_at',existing.created_at);
end $$;

-- One rolling-window cutoff per account and restaurant. Retain the order, status and accounting history on reset.
create table offers_private.order_budget_resets (
  customer_id uuid not null references auth.users(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  reset_at timestamptz not null,
  primary key (customer_id, business_id)
);
alter table offers_private.order_budget_resets enable row level security;
revoke all on table offers_private.order_budget_resets from public, anon, authenticated, service_role;

create function offers_private.order_budget_count(p_customer_id uuid, p_business_id uuid, p_now timestamptz)
returns bigint language sql stable set search_path = '' as $$
  select count(*) from public.orders o
  where o.customer_id = p_customer_id and o.business_id = p_business_id
    and o.created_at > greatest(p_now - interval '1 hour', (
      select r.reset_at from offers_private.order_budget_resets r
      where r.customer_id = p_customer_id and r.business_id = p_business_id
    ))
$$;
revoke all on function offers_private.order_budget_count(uuid, uuid, timestamptz) from public, anon, authenticated, service_role;

-- The existing BEFORE INSERT trigger still runs before order-number allocation.
create or replace function offers_private.enforce_order_budget() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform customer_lifecycle_private.lock_account(new.customer_id);
  if offers_private.order_budget_count(new.customer_id, new.business_id, pg_catalog.clock_timestamp()) >= 20 then
    raise exception 'order submission limit reached' using errcode = 'PT429', detail = 'ORDER_RATE_LIMITED';
  end if;
  return new;
end $$;

create function public.manage_order_budget(p_business_slug text, p_customer_id uuid, p_reset boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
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
  return jsonb_build_object('used', used_slots, 'limit', 20, 'reset_at', reset_time);
end $$;
revoke all on function public.manage_order_budget(text, uuid, boolean) from public, anon, authenticated, service_role;
grant execute on function public.manage_order_budget(text, uuid, boolean) to service_role;

-- Folded from 20261127055724_share_checkout_budget_limit.sql (#368)
-- Store the checkout limit here so enforcement and the support RPC report the same value.
create function offers_private.order_budget_limit() returns integer
language sql immutable set search_path = '' as $$
  select 20
$$;
revoke all on function offers_private.order_budget_limit() from public, anon, authenticated, service_role;

create or replace function offers_private.enforce_order_budget() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform customer_lifecycle_private.lock_account(new.customer_id);
  if offers_private.order_budget_count(new.customer_id, new.business_id, pg_catalog.clock_timestamp()) >= offers_private.order_budget_limit() then
    raise exception 'order submission limit reached' using errcode = 'PT429', detail = 'ORDER_RATE_LIMITED';
  end if;
  return new;
end $$;

create or replace function public.manage_order_budget(p_business_slug text, p_customer_id uuid, p_reset boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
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

-- Folded from 20261127083848_direct_write_session_guard.sql (#368)
-- Check direct API writes before row filtering and BEFORE ROW validation, even for zero target rows.
-- Keep the effective role so trusted SECURITY DEFINER routines and referential actions keep their own checks.
create function session_rls_private.guard_direct_write() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if current_user = 'authenticated' then
    perform session_rls_private.require_active_session();
  end if;
  return null;
end $$;
revoke all on function session_rls_private.guard_direct_write() from public, anon, authenticated, service_role;

create trigger require_active_session before insert or update or delete on public.menu_items
  for each statement execute function session_rls_private.guard_direct_write();
create trigger require_active_session before insert or update or delete on public.menu_categories
  for each statement execute function session_rls_private.guard_direct_write();
create trigger require_active_session before insert or update on public.offers
  for each statement execute function session_rls_private.guard_direct_write();
create trigger require_active_session before insert or update or delete on public.customer_addresses
  for each statement execute function session_rls_private.guard_direct_write();
create trigger require_active_session before update on public.customer_notifications
  for each statement execute function session_rls_private.guard_direct_write();
create trigger require_active_session before insert or update on public.profiles
  for each statement execute function session_rls_private.guard_direct_write();
create trigger require_active_session before insert or update or delete on public.device_tokens
  for each statement execute function session_rls_private.guard_direct_write();

-- Direct token writes still have no grants. If a grant is added, require the same session
-- predicate in addition to the existing devices_self ownership and audience checks.
create policy devices_active_session_insert on public.device_tokens as restrictive for insert to authenticated
  with check ((select session_rls_private.require_active_session()));
create policy devices_active_session_update on public.device_tokens as restrictive for update to authenticated
  using ((select session_rls_private.require_active_session()))
  with check ((select session_rls_private.require_active_session()));
create policy devices_active_session_delete on public.device_tokens as restrictive for delete to authenticated
  using ((select session_rls_private.require_active_session()));

-- Folded from 20261201143000_owner_membership.sql (#368)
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

-- Folded from 20261201160000_purge_order_request_data.sql (#368)
-- #51 final slice: the retention purge also clears the stored request data of an anonymised order.
--
-- orders.request_hash (a digest of the original checkout request: items, address, location) and orders.idempotency_key (the client's
-- checkout key) were kept after the purge (slice 1 review note). Both are NOT NULL and neither is in a CHECK, so they cannot be set to null
-- without weakening the table for every live order; a purged order gets values derived from its own id instead, which carry nothing from the
-- request: idempotency_key = the order's id, request_hash = 'purged:' || id.
--
-- Replay cannot break. Every replay lookup in place_order (and the pricing-rejection lookup) is "customer_id = caller and business_id and
-- idempotency_key", and a purged order has customer_id null, which equals nothing. The only unique index that holds the key is
-- (customer_id, business_id, idempotency_key); with customer_id null its rows are all distinct (NULLS DISTINCT), so no value can collide.
-- The customer is deleted and cannot replay in any case.
--
-- Same function as 20261126210000_account_deletion.sql with the two columns added: still service_role only, search_path '', final orders
-- only (delivered or cancelled), and the retention clock is customer_deleted_at against the one retention setting.
create or replace function public.purge_deleted_customer_order_snapshots() returns integer
language plpgsql security definer set search_path = '' as $$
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
revoke all on function public.purge_deleted_customer_order_snapshots() from public, anon, authenticated, service_role;
grant execute on function public.purge_deleted_customer_order_snapshots() to service_role;

-- Orders already purged by the earlier function keep their request data: clear it once, the same way.
update public.orders set idempotency_key = id, request_hash = 'purged:' || id::text
  where customer_pii_purged_at is not null and (idempotency_key <> id or request_hash <> 'purged:' || id::text);

-- Folded from 20261203120000_owner_order_budget.sql (#368)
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

-- Folded from 20261209150000_drop_customer_notification_feed.sql (#368)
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

-- Folded from 20261209151000_customer_phone_change.sql (#368)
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

-- Folded from 20261210120000_default_delivery_address.sql (#368)
-- begin; (left out in the baseline: the whole file already runs in one transaction, #368)

-- Keep the saved preference separate from address contents and their checkout version.
-- The composite foreign key prevents a preference from pointing to another customer's address.
alter table public.customer_addresses add unique (customer_id, id);
create table customer_lifecycle_private.address_default_preferences (
  customer_id uuid primary key,
  address_id uuid not null,
  foreign key (customer_id, address_id) references public.customer_addresses(customer_id, id) on delete cascade
);
revoke all on customer_lifecycle_private.address_default_preferences from public, anon, authenticated, service_role;

insert into customer_lifecycle_private.address_default_preferences(customer_id, address_id)
select distinct on (a.customer_id) a.customer_id, a.id
from public.customer_addresses a
order by a.customer_id, a.created_at, a.id;

-- The preferred row or the oldest remaining row (UUID breaks timestamp ties) is the
-- default in a single snapshot. This covers new address books and deletion of a
-- preferred row without updating addresses or racing to promote a second row.
drop function public.list_addresses(text);
create function public.list_addresses(p_business_slug text)
returns table (id uuid, label text, custom_label text, house text, street_area text, landmark text,
  latitude double precision, longitude double precision, location_source text, version integer,
  updated_at timestamptz, in_area boolean, distance_m integer, is_default boolean)
language plpgsql stable security definer set search_path = '' as $$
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
end $$;
revoke all on function public.list_addresses(text) from public, anon, authenticated, service_role;
grant execute on function public.list_addresses(text) to authenticated;

create function public.set_default_address(p_address_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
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
revoke all on function public.set_default_address(uuid) from public, anon, authenticated, service_role;
grant execute on function public.set_default_address(uuid) to authenticated;

-- commit; (left out in the baseline: the whole file already runs in one transaction, #368)

-- Folded from 20261210180000_performance_collector.sql (#368)
-- begin; (left out in the baseline: the whole file already runs in one transaction, #368)

create schema performance_private;
revoke all on schema performance_private from public, anon, authenticated, service_role;

create table performance_private.rate_windows (
  window_start timestamptz not null,
  rate_key text not null check (rate_key ~ '^[0-9a-f]{64}$'),
  accepted integer not null check (accepted between 1 and 12),
  primary key (window_start, rate_key)
);

create table performance_private.samples (
  received_at timestamptz not null check (received_at = date_trunc('hour', received_at, 'UTC')),
  brand text not null check (brand in ('ammu-sammu', 'kokani-dine-inn')),
  audience text not null check (audience in ('customer', 'admin')),
  browser_family text not null check (browser_family in ('chromium', 'firefox', 'safari', 'other')),
  browser_major integer check (browser_major is null or (browser_family <> 'other' and browser_major between 1 and 999)),
  metric text not null check (metric in ('app_start', 'menu_load', 'checkout_submit')),
  bucket integer not null check (bucket between 0 and 4),
  observations integer not null check (observations between 1 and 100)
);
create index on performance_private.samples (received_at);

create table performance_private.daily_counts (
  day date not null,
  brand text not null check (brand in ('ammu-sammu', 'kokani-dine-inn')),
  audience text not null check (audience in ('customer', 'admin')),
  metric text not null check (metric in ('app_start', 'menu_load', 'checkout_submit')),
  bucket integer not null check (bucket between 0 and 4),
  observations bigint not null check (observations > 0),
  primary key (day, brand, audience, metric, bucket)
);

alter table performance_private.rate_windows enable row level security;
alter table performance_private.samples enable row level security;
alter table performance_private.daily_counts enable row level security;
revoke all on all tables in schema performance_private from public, anon, authenticated, service_role;

create function public.record_performance_batch(p_rate_key text, p_batch jsonb) returns boolean
language plpgsql security definer set search_path = '' set lock_timeout = '5s'
as $$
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
$$;

create function public.purge_performance_samples() returns bigint
language plpgsql security definer set search_path = ''
as $$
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

revoke all on function public.record_performance_batch(text, jsonb), public.purge_performance_samples()
  from public, anon, authenticated, service_role;
grant execute on function public.record_performance_batch(text, jsonb), public.purge_performance_samples()
  to service_role;

-- commit; (left out in the baseline: the whole file already runs in one transaction, #368)

-- Folded from 20261215120000_dish_offers.sql (#368)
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
