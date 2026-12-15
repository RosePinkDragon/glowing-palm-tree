-- Baseline part 2 of 6: tables (issue #368).
--
-- Tables with their columns, defaults, identity columns, primary keys and unique keys. Check and foreign-key constraints are in part 4.
--
-- Generated from supabase/migrations/20261117000000_baseline.sql
-- at commit a27e17047e7e57f0c88bc30b1634573523a24714.
-- Do not edit: once the baseline is frozen, later schema changes are forward-only migrations
-- (docs/RELEASE.md, "Migration policy"). Parts apply in file-name order, one transaction each:
--   1 extensions, schemas, types   2 tables and keys   3 functions   4 constraints, indexes, triggers, RLS, policies, publication
--   5 grants and revokes           6 seed data

-- Tables ------------------------------------------------------------------------------------------
CREATE TABLE public.offers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    business_id uuid NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    value integer,
    max_discount_paise integer,
    min_order_paise integer DEFAULT 0 NOT NULL,
    apply_mode text NOT NULL,
    code text,
    first_order_only boolean DEFAULT false NOT NULL,
    per_customer_limit integer,
    total_limit integer,
    starts_at timestamp with time zone,
    ends_at timestamp with time zone,
    window_from time without time zone,
    window_to time without time zone,
    window_days smallint[],
    paused boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL
);
ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_business_id_unique UNIQUE (business_id, id);
ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_pkey PRIMARY KEY (id);

CREATE TABLE customer_lifecycle_private.account_deletion_completions (
    customer_id uuid NOT NULL,
    requested_at timestamp with time zone,
    completed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
ALTER TABLE ONLY customer_lifecycle_private.account_deletion_completions
    ADD CONSTRAINT account_deletion_completions_pkey PRIMARY KEY (customer_id);

CREATE TABLE customer_lifecycle_private.accounts (
    customer_id uuid NOT NULL,
    state text DEFAULT 'active'::text NOT NULL,
    deletion_requested_at timestamp with time zone
);
ALTER TABLE ONLY customer_lifecycle_private.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (customer_id);

CREATE TABLE customer_lifecycle_private.address_default_preferences (
    customer_id uuid NOT NULL,
    address_id uuid NOT NULL
);
ALTER TABLE ONLY customer_lifecycle_private.address_default_preferences
    ADD CONSTRAINT address_default_preferences_pkey PRIMARY KEY (customer_id);

CREATE TABLE customer_lifecycle_private.leave_requests (
    customer_id uuid NOT NULL,
    request_id uuid NOT NULL,
    business_id uuid NOT NULL,
    generation uuid NOT NULL,
    started_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone NOT NULL
);
ALTER TABLE ONLY customer_lifecycle_private.leave_requests
    ADD CONSTRAINT leave_requests_pkey PRIMARY KEY (customer_id, request_id);

CREATE TABLE customer_lifecycle_private.retention_settings (
    singleton boolean DEFAULT true NOT NULL,
    order_snapshot_retention interval DEFAULT '365 days'::interval NOT NULL
);
ALTER TABLE ONLY customer_lifecycle_private.retention_settings
    ADD CONSTRAINT retention_settings_pkey PRIMARY KEY (singleton);

CREATE TABLE offers_private.code_attempts (
    id bigint NOT NULL,
    customer_id uuid NOT NULL,
    business_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
ALTER TABLE ONLY offers_private.code_attempts
    ADD CONSTRAINT code_attempts_pkey PRIMARY KEY (id);
ALTER TABLE offers_private.code_attempts ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME offers_private.code_attempts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE offers_private.order_budget_resets (
    customer_id uuid NOT NULL,
    business_id uuid NOT NULL,
    reset_at timestamp with time zone NOT NULL
);
ALTER TABLE ONLY offers_private.order_budget_resets
    ADD CONSTRAINT order_budget_resets_pkey PRIMARY KEY (customer_id, business_id);

CREATE TABLE offers_private.owner_budget_attempts (
    id bigint NOT NULL,
    actor_id uuid NOT NULL,
    business_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
ALTER TABLE ONLY offers_private.owner_budget_attempts
    ADD CONSTRAINT owner_budget_attempts_pkey PRIMARY KEY (id);
ALTER TABLE offers_private.owner_budget_attempts ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME offers_private.owner_budget_attempts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE offers_private.owner_budget_audit (
    id bigint NOT NULL,
    business_id uuid NOT NULL,
    actor_id uuid,
    customer_id uuid NOT NULL,
    customer_phone_last4 character(4) NOT NULL,
    used_before integer NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
ALTER TABLE ONLY offers_private.owner_budget_audit
    ADD CONSTRAINT owner_budget_audit_pkey PRIMARY KEY (id);
ALTER TABLE offers_private.owner_budget_audit ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME offers_private.owner_budget_audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE owner_membership_private.add_attempts (
    id bigint NOT NULL,
    actor_id uuid NOT NULL,
    business_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
ALTER TABLE ONLY owner_membership_private.add_attempts
    ADD CONSTRAINT add_attempts_pkey PRIMARY KEY (id);
ALTER TABLE owner_membership_private.add_attempts ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME owner_membership_private.add_attempts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE performance_private.daily_counts (
    day date NOT NULL,
    brand text NOT NULL,
    audience text NOT NULL,
    metric text NOT NULL,
    bucket integer NOT NULL,
    observations bigint NOT NULL
);
ALTER TABLE ONLY performance_private.daily_counts
    ADD CONSTRAINT daily_counts_pkey PRIMARY KEY (day, brand, audience, metric, bucket);

CREATE TABLE performance_private.rate_windows (
    window_start timestamp with time zone NOT NULL,
    rate_key text NOT NULL,
    accepted integer NOT NULL
);
ALTER TABLE ONLY performance_private.rate_windows
    ADD CONSTRAINT rate_windows_pkey PRIMARY KEY (window_start, rate_key);

CREATE TABLE performance_private.samples (
    received_at timestamp with time zone NOT NULL,
    brand text NOT NULL,
    audience text NOT NULL,
    browser_family text NOT NULL,
    browser_major integer,
    metric text NOT NULL,
    bucket integer NOT NULL,
    observations integer NOT NULL
);

CREATE TABLE phone_change_private.attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid NOT NULL,
    session_id uuid NOT NULL,
    ip_digest bytea,
    destination_digest bytea,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    hook_at timestamp with time zone,
    sent_at timestamp with time zone
);
ALTER TABLE ONLY phone_change_private.attempts
    ADD CONSTRAINT attempts_pkey PRIMARY KEY (id);

CREATE TABLE public.accepting_orders_changes (
    id bigint NOT NULL,
    business_id uuid NOT NULL,
    accepting_orders boolean NOT NULL,
    changed_by uuid,
    changed_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.accepting_orders_changes
    ADD CONSTRAINT accepting_orders_changes_pkey PRIMARY KEY (id);
ALTER TABLE public.accepting_orders_changes ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.accepting_orders_changes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.business_memberships (
    business_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    display_name text DEFAULT 'Owner'::text NOT NULL
);
ALTER TABLE ONLY public.business_memberships
    ADD CONSTRAINT business_memberships_pkey PRIMARY KEY (business_id, user_id);

CREATE TABLE public.businesses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    delivery_fee_paise integer DEFAULT 0 NOT NULL,
    min_order_paise integer DEFAULT 0 NOT NULL,
    is_demo boolean DEFAULT false NOT NULL,
    ordering_enabled boolean DEFAULT false NOT NULL,
    accepting_orders boolean DEFAULT false NOT NULL,
    service_area_source text,
    service_area_version text,
    service_area_verified_at timestamp with time zone,
    order_prefix text NOT NULL,
    contact_phone text,
    whatsapp_phone text,
    settings_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
-- PostGIS columns. PostGIS may live in `extensions` (created by part 1) or already be installed in another schema, so the
-- geometry type is looked up in pg_extension instead of being written with a fixed schema. The columns keep their position in the table.
DO $$
DECLARE spatial_schema text;
BEGIN
  SELECT n.nspname INTO STRICT spatial_schema FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis';
  EXECUTE format('ALTER TABLE public.businesses ADD COLUMN service_area %I.geometry(MultiPolygon,4326)', spatial_schema);
  -- Restaurant kitchen point (WGS84) for "N km from the restaurant". Public, like the rest of the business row; null until trusted setup supplies it.
  EXECUTE format('ALTER TABLE public.businesses ADD COLUMN kitchen_location %I.geometry(Point,4326)', spatial_schema);
END $$;
ALTER TABLE ONLY public.businesses
    ADD COLUMN opens_at time(0) without time zone,
    ADD COLUMN closes_at time(0) without time zone;
ALTER TABLE ONLY public.businesses
    ADD CONSTRAINT business_order_prefix_unique UNIQUE (order_prefix);
ALTER TABLE ONLY public.businesses
    ADD CONSTRAINT businesses_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.businesses
    ADD CONSTRAINT businesses_slug_key UNIQUE (slug);

CREATE TABLE public.checkout_pricing_rejections (
    customer_id uuid NOT NULL,
    business_id uuid NOT NULL,
    idempotency_key uuid NOT NULL,
    request_hash text NOT NULL,
    pricing jsonb NOT NULL,
    offer_reason text,
    offer_retry_after integer
);
ALTER TABLE ONLY public.checkout_pricing_rejections
    ADD CONSTRAINT checkout_pricing_rejections_pkey PRIMARY KEY (customer_id, business_id, idempotency_key);

CREATE TABLE public.customer_addresses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    customer_id uuid DEFAULT auth.uid() NOT NULL,
    label text NOT NULL,
    custom_label text,
    house text NOT NULL,
    street_area text NOT NULL,
    landmark text,
    latitude double precision NOT NULL,
    longitude double precision NOT NULL,
    location_source text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.customer_addresses
    ADD CONSTRAINT customer_addresses_customer_id_id_key UNIQUE (customer_id, id);
ALTER TABLE ONLY public.customer_addresses
    ADD CONSTRAINT customer_addresses_pkey PRIMARY KEY (id);

CREATE TABLE public.customer_businesses (
    customer_id uuid NOT NULL,
    business_id uuid NOT NULL,
    joined_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    generation uuid DEFAULT gen_random_uuid() NOT NULL,
    state text DEFAULT 'active'::text NOT NULL
);
ALTER TABLE ONLY public.customer_businesses
    ADD CONSTRAINT customer_businesses_pkey PRIMARY KEY (customer_id, business_id);

CREATE TABLE public.device_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    business_id uuid NOT NULL,
    audience text NOT NULL,
    token text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    session_id uuid
);
ALTER TABLE ONLY public.device_tokens
    ADD CONSTRAINT device_tokens_business_id_audience_token_key UNIQUE (business_id, audience, token);
ALTER TABLE ONLY public.device_tokens
    ADD CONSTRAINT device_tokens_pkey PRIMARY KEY (id);

CREATE TABLE public.menu_categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    business_id uuid NOT NULL,
    name text NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL
);
ALTER TABLE ONLY public.menu_categories
    ADD CONSTRAINT menu_categories_business_id_id_key UNIQUE (business_id, id);
ALTER TABLE ONLY public.menu_categories
    ADD CONSTRAINT menu_categories_business_id_name_key UNIQUE (business_id, name);
ALTER TABLE ONLY public.menu_categories
    ADD CONSTRAINT menu_categories_pkey PRIMARY KEY (id);

CREATE TABLE public.menu_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    business_id uuid NOT NULL,
    name text NOT NULL,
    description text,
    price_paise integer NOT NULL,
    available boolean DEFAULT true NOT NULL,
    is_demo boolean DEFAULT false NOT NULL,
    image_url text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    diet public.diet_classification,
    is_featured boolean DEFAULT false NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    category_id uuid NOT NULL
);
ALTER TABLE ONLY public.menu_items
    ADD CONSTRAINT menu_items_business_id_id_key UNIQUE (business_id, id);
ALTER TABLE ONLY public.menu_items
    ADD CONSTRAINT menu_items_pkey PRIMARY KEY (id);

CREATE TABLE public.menu_photo_jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    business_id uuid NOT NULL,
    item_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    expected_path text,
    state text DEFAULT 'pending'::text NOT NULL,
    due_at timestamp with time zone DEFAULT (now() + '00:15:00'::interval) NOT NULL,
    lease uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.menu_photo_jobs
    ADD CONSTRAINT menu_photo_jobs_pkey PRIMARY KEY (id);

CREATE TABLE public.notification_outbox (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    device_token_id uuid,
    order_id uuid NOT NULL,
    audience text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    available_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_id uuid,
    lease_expires_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.notification_outbox
    ADD CONSTRAINT notification_outbox_pkey PRIMARY KEY (id);

CREATE TABLE public.offer_dishes (
    offer_id uuid NOT NULL,
    business_id uuid NOT NULL,
    menu_item_id uuid NOT NULL,
    special_price_paise integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.offer_dishes
    ADD CONSTRAINT offer_dishes_pkey PRIMARY KEY (offer_id, menu_item_id);

CREATE TABLE public.offer_redemptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    offer_id uuid NOT NULL,
    order_id uuid NOT NULL,
    customer_id uuid,
    business_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    scope text DEFAULT 'order'::text NOT NULL,
    discount_paise integer DEFAULT 0 NOT NULL
);
ALTER TABLE ONLY public.offer_redemptions
    ADD CONSTRAINT offer_redemptions_one_per_order_offer UNIQUE (order_id, offer_id);
ALTER TABLE ONLY public.offer_redemptions
    ADD CONSTRAINT offer_redemptions_pkey PRIMARY KEY (id);

CREATE TABLE public.order_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid NOT NULL,
    menu_item_id uuid,
    name text NOT NULL,
    unit_price_paise integer NOT NULL,
    quantity integer NOT NULL,
    line_total_paise bigint NOT NULL,
    diet public.diet_classification,
    dish_discount_paise integer DEFAULT 0 NOT NULL,
    dish_offer_id uuid,
    dish_offer_name text,
    dish_offer_kind text,
    dish_offer_price_paise integer
);
ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_pkey PRIMARY KEY (id);

CREATE TABLE public.order_number_counters (
    business_id uuid NOT NULL,
    year_month text NOT NULL,
    last_number bigint NOT NULL
);
ALTER TABLE ONLY public.order_number_counters
    ADD CONSTRAINT order_number_counters_pkey PRIMARY KEY (business_id, year_month);

CREATE TABLE public.order_status_actors (
    history_id bigint NOT NULL,
    business_id uuid NOT NULL,
    actor_id uuid,
    actor_name text NOT NULL
);
ALTER TABLE ONLY public.order_status_actors
    ADD CONSTRAINT order_status_actors_pkey PRIMARY KEY (history_id);

CREATE TABLE public.order_status_history (
    id bigint NOT NULL,
    order_id uuid NOT NULL,
    status text NOT NULL,
    changed_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.order_status_history
    ADD CONSTRAINT order_status_history_pkey PRIMARY KEY (id);
ALTER TABLE public.order_status_history ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.order_status_history_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    business_id uuid NOT NULL,
    customer_id uuid,
    status text DEFAULT 'placed'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    customer_name text,
    customer_phone text,
    delivery_address_line text,
    latitude double precision,
    longitude double precision,
    subtotal_paise integer NOT NULL,
    delivery_fee_paise integer NOT NULL,
    total_paise integer NOT NULL,
    idempotency_key uuid NOT NULL,
    request_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    order_number text NOT NULL,
    address_label text,
    address_custom_label text,
    address_house text,
    address_street_area text,
    address_landmark text,
    address_location_source text,
    saved_address_id uuid,
    saved_address_version integer,
    placed_from_distance_m integer,
    kitchen_distance_m integer,
    discount_paise integer DEFAULT 0 NOT NULL,
    offer_id uuid,
    offer_name text,
    offer_code text,
    offer_kind text,
    customer_deleted_at timestamp with time zone,
    customer_pii_purged_at timestamp with time zone,
    dish_discount_paise integer DEFAULT 0 NOT NULL
);
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT business_order_number_unique UNIQUE (business_id, order_number);
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_business_id_id_key UNIQUE (business_id, id);
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_customer_id_business_id_idempotency_key_key UNIQUE (customer_id, business_id, idempotency_key);
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);

CREATE TABLE public.owner_login_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    phone text NOT NULL,
    business_id uuid,
    app text NOT NULL,
    ip inet,
    outcome public.owner_login_outcome NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
ALTER TABLE ONLY public.owner_login_attempts
    ADD CONSTRAINT owner_login_attempts_pkey PRIMARY KEY (id);

CREATE TABLE public.owner_membership_events (
    id bigint NOT NULL,
    business_id uuid NOT NULL,
    action text NOT NULL,
    actor_id uuid,
    actor_name text NOT NULL,
    target_id uuid,
    target_name text NOT NULL,
    target_phone_last4 character(4),
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
ALTER TABLE ONLY public.owner_membership_events
    ADD CONSTRAINT owner_membership_events_pkey PRIMARY KEY (id);
ALTER TABLE public.owner_membership_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.owner_membership_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.profiles (
    user_id uuid DEFAULT auth.uid() NOT NULL,
    full_name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_pkey PRIMARY KEY (user_id);
