-- Baseline part 4 of 6: constraints, indexes, triggers, row level security, policies and publication (issue #368).
--
-- Check and foreign-key constraints, indexes, triggers, row level security (enabled, with its policies), and Realtime publication membership.
--
-- Generated from supabase/migrations/20261117000000_baseline.sql
-- at commit a27e17047e7e57f0c88bc30b1634573523a24714.
-- Do not edit: once the baseline is frozen, later schema changes are forward-only migrations
-- (docs/RELEASE.md, "Migration policy"). Parts apply in file-name order, one transaction each:
--   1 extensions, schemas, types   2 tables and keys   3 functions   4 constraints, indexes, triggers, RLS, policies, publication
--   5 grants and revokes           6 seed data

-- Check constraints -------------------------------------------------------------------------------
ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offer_apply_mode_valid CHECK ((apply_mode = ANY (ARRAY['automatic'::text, 'code'::text]))),
    ADD CONSTRAINT offer_code_valid CHECK (COALESCE((((apply_mode = 'code'::text) AND (code ~ '^[A-Z0-9]{4,15}$'::text)) OR ((apply_mode = 'automatic'::text) AND (code IS NULL))), false)),
    ADD CONSTRAINT offer_dates_valid CHECK (((starts_at IS NULL) OR (ends_at IS NULL) OR (ends_at > starts_at))),
    ADD CONSTRAINT offer_dish_valid CHECK (((kind <> 'dish_price'::text) OR ((apply_mode = 'automatic'::text) AND (min_order_paise = 0)))),
    ADD CONSTRAINT offer_kind_valid CHECK ((kind = ANY (ARRAY['percent'::text, 'flat'::text, 'free_delivery'::text, 'dish_price'::text]))),
    ADD CONSTRAINT offer_max_discount_valid CHECK (((max_discount_paise IS NULL) OR ((kind = 'percent'::text) AND ((max_discount_paise >= 100) AND (max_discount_paise <= 100000))))),
    ADD CONSTRAINT offer_min_order_valid CHECK (((min_order_paise >= 0) AND (min_order_paise <= 1000000))),
    ADD CONSTRAINT offer_name_valid CHECK (((name = btrim(name)) AND (char_length(name) BETWEEN 3 AND 40) AND (name !~ '[[:cntrl:]]'::text))),
    ADD CONSTRAINT offer_per_customer_limit_valid CHECK (((per_customer_limit IS NULL) OR ((per_customer_limit >= 1) AND (per_customer_limit <= 99)))),
    ADD CONSTRAINT offer_total_limit_valid CHECK (((total_limit IS NULL) OR ((total_limit >= 1) AND (total_limit <= 100000)))),
    ADD CONSTRAINT offer_value_valid CHECK (COALESCE((((kind = 'percent'::text) AND ((value >= 1) AND (value <= 90))) OR ((kind = 'flat'::text) AND ((value >= 100) AND (value <= 100000))) OR ((kind = ANY (ARRAY['free_delivery'::text, 'dish_price'::text])) AND (value IS NULL))), false)),
    ADD CONSTRAINT offer_version_valid CHECK ((version > 0)),
    ADD CONSTRAINT offer_window_complete CHECK ((((window_from IS NULL) = (window_to IS NULL)) AND ((window_from IS NULL) = (window_days IS NULL)))),
    ADD CONSTRAINT offer_window_valid CHECK (((window_from IS NULL) OR ((window_from <> window_to) AND (cardinality(window_days) BETWEEN 1 AND 7) AND (window_days <@ ARRAY[(1)::smallint, (2)::smallint, (3)::smallint, (4)::smallint, (5)::smallint, (6)::smallint, (7)::smallint]))));

ALTER TABLE ONLY customer_lifecycle_private.accounts
    ADD CONSTRAINT accounts_deletion_requested_pending CHECK (((deletion_requested_at IS NULL) OR (state = 'deletion_pending'::text))),
    ADD CONSTRAINT accounts_state_check CHECK ((state = ANY (ARRAY['active'::text, 'deletion_pending'::text])));

ALTER TABLE ONLY customer_lifecycle_private.retention_settings
    ADD CONSTRAINT retention_settings_order_snapshot_retention_check CHECK ((order_snapshot_retention >= '1 day'::interval)),
    ADD CONSTRAINT retention_settings_singleton_check CHECK (singleton);

ALTER TABLE ONLY offers_private.owner_budget_audit
    ADD CONSTRAINT owner_budget_audit_customer_phone_last4_check CHECK ((customer_phone_last4 ~ '^[0-9]{4}$'::text)),
    ADD CONSTRAINT owner_budget_audit_used_before_check CHECK ((used_before >= 0));

ALTER TABLE ONLY performance_private.daily_counts
    ADD CONSTRAINT daily_counts_audience_check CHECK ((audience = ANY (ARRAY['customer'::text, 'admin'::text]))),
    ADD CONSTRAINT daily_counts_brand_check CHECK ((brand = ANY (ARRAY['ammu-sammu'::text, 'kokani-dine-inn'::text]))),
    ADD CONSTRAINT daily_counts_bucket_check CHECK (((bucket >= 0) AND (bucket <= 4))),
    ADD CONSTRAINT daily_counts_metric_check CHECK ((metric = ANY (ARRAY['app_start'::text, 'menu_load'::text, 'checkout_submit'::text]))),
    ADD CONSTRAINT daily_counts_observations_check CHECK ((observations > 0));

ALTER TABLE ONLY performance_private.rate_windows
    ADD CONSTRAINT rate_windows_accepted_check CHECK (((accepted >= 1) AND (accepted <= 12))),
    ADD CONSTRAINT rate_windows_rate_key_check CHECK ((rate_key ~ '^[0-9a-f]{64}$'::text));

ALTER TABLE ONLY performance_private.samples
    ADD CONSTRAINT samples_audience_check CHECK ((audience = ANY (ARRAY['customer'::text, 'admin'::text]))),
    ADD CONSTRAINT samples_brand_check CHECK ((brand = ANY (ARRAY['ammu-sammu'::text, 'kokani-dine-inn'::text]))),
    ADD CONSTRAINT samples_browser_family_check CHECK ((browser_family = ANY (ARRAY['chromium'::text, 'firefox'::text, 'safari'::text, 'other'::text]))),
    ADD CONSTRAINT samples_bucket_check CHECK (((bucket >= 0) AND (bucket <= 4))),
    ADD CONSTRAINT samples_check CHECK (((browser_major IS NULL) OR ((browser_family <> 'other'::text) AND ((browser_major >= 1) AND (browser_major <= 999))))),
    ADD CONSTRAINT samples_metric_check CHECK ((metric = ANY (ARRAY['app_start'::text, 'menu_load'::text, 'checkout_submit'::text]))),
    ADD CONSTRAINT samples_observations_check CHECK (((observations >= 1) AND (observations <= 100))),
    ADD CONSTRAINT samples_received_at_check CHECK ((received_at = date_trunc('hour'::text, received_at, 'UTC'::text)));

ALTER TABLE ONLY public.business_memberships
    ADD CONSTRAINT business_memberships_role_check CHECK ((role = 'admin'::text)),
    ADD CONSTRAINT membership_display_name_valid CHECK (((display_name = btrim(display_name)) AND (char_length(display_name) BETWEEN 1 AND 120) AND (display_name !~ '[[:cntrl:] ­ -​‎‏ -  ⁠⁦-⁩　﻿]'::text)));

ALTER TABLE ONLY public.businesses
    ADD CONSTRAINT business_opening_hours_valid CHECK ((((opens_at IS NULL) AND (closes_at IS NULL)) OR ((opens_at IS NOT NULL) AND (closes_at IS NOT NULL) AND (opens_at >= '00:00:00'::time without time zone) AND (opens_at < '24:00:00'::time without time zone) AND (closes_at >= '00:00:00'::time without time zone) AND (closes_at < '24:00:00'::time without time zone) AND (EXTRACT(second FROM opens_at) = (0)::numeric) AND (EXTRACT(second FROM closes_at) = (0)::numeric) AND (opens_at <> closes_at) AND ((opens_at < closes_at) OR (closes_at = '00:00:00'::time without time zone))))),
    ADD CONSTRAINT business_order_prefix_format CHECK ((order_prefix ~ '^[A-Z][A-Z0-9]{1,9}$'::text)),
    ADD CONSTRAINT businesses_contact_phone_check CHECK (((contact_phone IS NULL) OR (contact_phone ~ '^\+[1-9][0-9]{7,14}$'::text))),
    ADD CONSTRAINT businesses_delivery_fee_paise_check CHECK ((delivery_fee_paise >= 0)),
    ADD CONSTRAINT businesses_min_order_paise_check CHECK ((min_order_paise >= 0)),
    ADD CONSTRAINT businesses_settings_version_check CHECK ((settings_version > 0)),
    ADD CONSTRAINT businesses_slug_check CHECK ((slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text)),
    ADD CONSTRAINT businesses_whatsapp_phone_check CHECK (((whatsapp_phone IS NULL) OR (whatsapp_phone ~ '^\+91[6-9][0-9]{9}$'::text))),
    ADD CONSTRAINT ordering_requires_verified_area CHECK (((NOT ordering_enabled) OR ((service_area IS NOT NULL) AND (service_area_source IS NOT NULL) AND (length(TRIM(BOTH FROM service_area_source)) > 0) AND (service_area_version IS NOT NULL) AND (length(TRIM(BOTH FROM service_area_version)) > 0) AND (service_area_verified_at IS NOT NULL))));

ALTER TABLE ONLY public.customer_addresses
    ADD CONSTRAINT customer_addresses_check CHECK (((custom_label IS NULL) OR ((label = 'other'::text) AND (length(custom_label) BETWEEN 1 AND 40) AND (custom_label !~ '[[:cntrl:]\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]'::text)))),
    ADD CONSTRAINT customer_addresses_house_check CHECK (((length(house) BETWEEN 1 AND 120) AND (house !~ '[[:cntrl:]\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]'::text))),
    ADD CONSTRAINT customer_addresses_label_check CHECK ((label = ANY (ARRAY['home'::text, 'work'::text, 'other'::text]))),
    ADD CONSTRAINT customer_addresses_landmark_check CHECK (((landmark IS NULL) OR ((length(landmark) BETWEEN 1 AND 120) AND (landmark !~ '[[:cntrl:]\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]'::text)))),
    ADD CONSTRAINT customer_addresses_latitude_check CHECK (((latitude >= ('-90'::integer)::double precision) AND (latitude <= (90)::double precision))),
    ADD CONSTRAINT customer_addresses_location_source_check CHECK ((location_source = ANY (ARRAY['gps'::text, 'pin'::text]))),
    ADD CONSTRAINT customer_addresses_longitude_check CHECK (((longitude >= ('-180'::integer)::double precision) AND (longitude <= (180)::double precision))),
    ADD CONSTRAINT customer_addresses_street_area_check CHECK (((length(street_area) BETWEEN 1 AND 200) AND (street_area !~ '[[:cntrl:]\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]'::text))),
    ADD CONSTRAINT customer_addresses_version_check CHECK ((version > 0));

ALTER TABLE ONLY public.customer_businesses
    ADD CONSTRAINT customer_businesses_state_check CHECK ((state = ANY (ARRAY['active'::text, 'leave_pending'::text, 'left'::text])));

ALTER TABLE ONLY public.device_tokens
    ADD CONSTRAINT device_tokens_audience_check CHECK ((audience = ANY (ARRAY['customer'::text, 'admin'::text]))),
    ADD CONSTRAINT device_tokens_token_check CHECK ((length(TRIM(BOTH FROM token)) > 0));

ALTER TABLE ONLY public.menu_categories
    ADD CONSTRAINT menu_categories_name_check CHECK (((name = btrim(name)) AND (char_length(name) BETWEEN 1 AND 100)));

ALTER TABLE ONLY public.menu_items
    ADD CONSTRAINT menu_items_price_paise_check CHECK ((price_paise > 0));

ALTER TABLE ONLY public.menu_photo_jobs
    ADD CONSTRAINT menu_photo_jobs_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'attached'::text, 'cleanup'::text, 'cleaning'::text, 'cleaned'::text])));

ALTER TABLE ONLY public.notification_outbox
    ADD CONSTRAINT notification_outbox_attempts_check CHECK (((attempts >= 0) AND (attempts <= 5))),
    ADD CONSTRAINT notification_outbox_audience_check CHECK ((audience = ANY (ARRAY['customer'::text, 'admin'::text])));

ALTER TABLE ONLY public.offer_dishes
    ADD CONSTRAINT offer_dishes_price_valid CHECK ((special_price_paise >= 0));

ALTER TABLE ONLY public.offer_redemptions
    ADD CONSTRAINT offer_redemptions_discount_nonnegative CHECK ((discount_paise >= 0)),
    ADD CONSTRAINT offer_redemptions_scope_valid CHECK ((scope = ANY (ARRAY['order'::text, 'dish'::text])));

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_dish_discount_nonnegative CHECK ((dish_discount_paise >= 0)),
    ADD CONSTRAINT order_items_dish_offer_snapshot CHECK (COALESCE((((dish_offer_id IS NULL) AND (dish_offer_name IS NULL) AND (dish_offer_kind IS NULL) AND (dish_offer_price_paise IS NULL) AND (dish_discount_paise = 0)) OR ((dish_offer_id IS NOT NULL) AND (dish_offer_name IS NOT NULL) AND (dish_offer_kind = 'dish_price'::text) AND (dish_offer_price_paise IS NOT NULL) AND (dish_offer_price_paise >= 0) AND (dish_offer_price_paise < unit_price_paise) AND (dish_discount_paise = (((unit_price_paise - dish_offer_price_paise))::bigint * quantity)))), false)),
    ADD CONSTRAINT order_items_line_total_matches CHECK ((line_total_paise = (((unit_price_paise)::bigint * quantity) - dish_discount_paise))),
    ADD CONSTRAINT order_items_quantity_check CHECK ((quantity > 0)),
    ADD CONSTRAINT order_items_unit_price_paise_check CHECK ((unit_price_paise > 0));

ALTER TABLE ONLY public.order_number_counters
    ADD CONSTRAINT order_number_counters_last_number_check CHECK ((last_number > 0)),
    ADD CONSTRAINT order_number_counters_year_month_check CHECK ((year_month ~ '^[0-9]{4}(0[1-9]|1[0-2])$'::text));

ALTER TABLE ONLY public.order_status_actors
    ADD CONSTRAINT order_status_actor_name_valid CHECK (((actor_name = btrim(actor_name)) AND (char_length(actor_name) BETWEEN 1 AND 120) AND (actor_name !~ '[[:cntrl:] ­ -​‎‏ -  ⁠⁦-⁩　﻿]'::text)));

ALTER TABLE ONLY public.order_status_history
    ADD CONSTRAINT order_status_history_status_check CHECK ((status = ANY (ARRAY['placed'::text, 'accepted'::text, 'preparing'::text, 'out_for_delivery'::text, 'delivered'::text, 'cancelled'::text])));

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_address_label_check CHECK (((address_label IS NULL) OR (address_label = ANY (ARRAY['home'::text, 'work'::text, 'other'::text])))),
    ADD CONSTRAINT orders_address_location_source_check CHECK (((address_location_source IS NULL) OR (address_location_source = ANY (ARRAY['gps'::text, 'pin'::text])))),
    ADD CONSTRAINT orders_customer_link CHECK ((((customer_id IS NOT NULL) AND (customer_deleted_at IS NULL)) OR ((customer_id IS NULL) AND (customer_deleted_at IS NOT NULL)))),
    ADD CONSTRAINT orders_delivery_fee_paise_check CHECK ((delivery_fee_paise >= 0)),
    ADD CONSTRAINT orders_discount_nonnegative CHECK ((discount_paise >= 0)),
    ADD CONSTRAINT orders_dish_discount_nonnegative CHECK ((dish_discount_paise >= 0)),
    ADD CONSTRAINT orders_free_delivery_discount CHECK (((offer_kind IS DISTINCT FROM 'free_delivery'::text) OR (discount_paise = delivery_fee_paise))),
    ADD CONSTRAINT orders_kitchen_distance_m_check CHECK (((kitchen_distance_m IS NULL) OR (kitchen_distance_m >= 0))),
    ADD CONSTRAINT orders_latitude_check CHECK (((latitude >= ('-90'::integer)::double precision) AND (latitude <= (90)::double precision))),
    ADD CONSTRAINT orders_longitude_check CHECK (((longitude >= ('-180'::integer)::double precision) AND (longitude <= (180)::double precision))),
    ADD CONSTRAINT orders_offer_kind_valid CHECK (((offer_kind IS NULL) OR (offer_kind = ANY (ARRAY['percent'::text, 'flat'::text, 'free_delivery'::text])))),
    ADD CONSTRAINT orders_offer_snapshot CHECK ((((offer_id IS NULL) AND (offer_name IS NULL) AND (offer_code IS NULL) AND (offer_kind IS NULL) AND (discount_paise = 0)) OR ((offer_id IS NOT NULL) AND (offer_name IS NOT NULL) AND (offer_kind IS NOT NULL) AND (discount_paise > 0)))),
    ADD CONSTRAINT orders_placed_from_distance_m_check CHECK (((placed_from_distance_m IS NULL) OR (placed_from_distance_m >= 0))),
    ADD CONSTRAINT orders_purge_after_deletion CHECK (((customer_pii_purged_at IS NULL) OR ((customer_id IS NULL) AND (customer_pii_purged_at >= customer_deleted_at)))),
    ADD CONSTRAINT orders_saved_address_version_check CHECK (((saved_address_version IS NULL) OR (saved_address_version > 0))),
    ADD CONSTRAINT orders_snapshot_blank_when_purged CHECK (((customer_pii_purged_at IS NULL) OR ((customer_name IS NULL) AND (customer_phone IS NULL) AND (delivery_address_line IS NULL) AND (latitude IS NULL) AND (longitude IS NULL) AND (address_label IS NULL) AND (address_custom_label IS NULL) AND (address_house IS NULL) AND (address_street_area IS NULL) AND (address_landmark IS NULL) AND (address_location_source IS NULL) AND (saved_address_id IS NULL) AND (saved_address_version IS NULL) AND (placed_from_distance_m IS NULL) AND (kitchen_distance_m IS NULL)))),
    ADD CONSTRAINT orders_snapshot_required CHECK (((customer_pii_purged_at IS NOT NULL) OR ((customer_name IS NOT NULL) AND (customer_phone IS NOT NULL) AND (delivery_address_line IS NOT NULL) AND (latitude IS NOT NULL) AND (longitude IS NOT NULL) AND (saved_address_id IS NOT NULL) AND (saved_address_version IS NOT NULL) AND (address_label IS NOT NULL) AND (address_house IS NOT NULL) AND (address_street_area IS NOT NULL) AND (address_location_source IS NOT NULL)))),
    ADD CONSTRAINT orders_status_check CHECK ((status = ANY (ARRAY['placed'::text, 'accepted'::text, 'preparing'::text, 'out_for_delivery'::text, 'delivered'::text, 'cancelled'::text]))),
    ADD CONSTRAINT orders_subtotal_paise_check CHECK ((subtotal_paise >= 0)),
    ADD CONSTRAINT orders_total_matches CHECK ((total_paise = ((subtotal_paise + delivery_fee_paise) - discount_paise))),
    ADD CONSTRAINT orders_total_nonnegative CHECK ((total_paise >= 0)),
    ADD CONSTRAINT orders_version_check CHECK ((version > 0));

ALTER TABLE ONLY public.owner_login_attempts
    ADD CONSTRAINT owner_login_attempts_app_check CHECK (((app ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (char_length(app) <= 64))),
    ADD CONSTRAINT owner_login_attempts_phone_check CHECK ((phone ~ '^\+[1-9][0-9]{6,14}$'::text));

ALTER TABLE ONLY public.owner_membership_events
    ADD CONSTRAINT owner_event_actor_name_valid CHECK (((actor_name = btrim(actor_name)) AND (char_length(actor_name) BETWEEN 1 AND 120) AND (actor_name !~ '[[:cntrl:] ­ -​‎‏ -  ⁠⁦-⁩　﻿]'::text))),
    ADD CONSTRAINT owner_event_target_name_valid CHECK (((target_name = btrim(target_name)) AND (char_length(target_name) BETWEEN 1 AND 120) AND (target_name !~ '[[:cntrl:] ­ -​‎‏ -  ⁠⁦-⁩　﻿]'::text))),
    ADD CONSTRAINT owner_membership_events_action_check CHECK ((action = ANY (ARRAY['added'::text, 'removed'::text]))),
    ADD CONSTRAINT owner_membership_events_target_phone_last4_check CHECK ((target_phone_last4 ~ '^[0-9]{4}$'::text));

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_full_name_trimmed_check CHECK (((char_length(btrim(full_name)) BETWEEN 1 AND 120) AND (full_name = btrim(full_name))));

-- PostGIS geometry checks (the functions live in the schema that holds PostGIS, see part 2).
DO $$
DECLARE spatial_schema text;
BEGIN
  SELECT n.nspname INTO STRICT spatial_schema FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis';
  EXECUTE format('ALTER TABLE public.businesses ADD CONSTRAINT valid_service_area CHECK (service_area IS NULL OR (NOT %1$I.st_isempty(service_area) AND %1$I.st_isvalid(service_area)))', spatial_schema);
  EXECUTE format('ALTER TABLE public.businesses ADD CONSTRAINT valid_kitchen_location CHECK (kitchen_location IS NULL OR (NOT %1$I.st_isempty(kitchen_location) AND %1$I.st_y(kitchen_location) BETWEEN -90 AND 90 AND %1$I.st_x(kitchen_location) BETWEEN -180 AND 180))', spatial_schema);
END $$;

-- Foreign keys ------------------------------------------------------------------------------------
ALTER TABLE ONLY customer_lifecycle_private.accounts
    ADD CONSTRAINT accounts_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY customer_lifecycle_private.address_default_preferences
    ADD CONSTRAINT address_default_preferences_customer_id_address_id_fkey FOREIGN KEY (customer_id, address_id) REFERENCES public.customer_addresses(customer_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY customer_lifecycle_private.leave_requests
    ADD CONSTRAINT leave_requests_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id);

ALTER TABLE ONLY customer_lifecycle_private.leave_requests
    ADD CONSTRAINT leave_requests_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY offers_private.code_attempts
    ADD CONSTRAINT code_attempts_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY offers_private.code_attempts
    ADD CONSTRAINT code_attempts_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY offers_private.order_budget_resets
    ADD CONSTRAINT order_budget_resets_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY offers_private.order_budget_resets
    ADD CONSTRAINT order_budget_resets_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY offers_private.owner_budget_attempts
    ADD CONSTRAINT owner_budget_attempts_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY offers_private.owner_budget_attempts
    ADD CONSTRAINT owner_budget_attempts_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY offers_private.owner_budget_audit
    ADD CONSTRAINT owner_budget_audit_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY offers_private.owner_budget_audit
    ADD CONSTRAINT owner_budget_audit_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY offers_private.owner_budget_audit
    ADD CONSTRAINT owner_budget_audit_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY owner_membership_private.add_attempts
    ADD CONSTRAINT add_attempts_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY owner_membership_private.add_attempts
    ADD CONSTRAINT add_attempts_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY phone_change_private.attempts
    ADD CONSTRAINT attempts_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.accepting_orders_changes
    ADD CONSTRAINT accepting_orders_changes_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.accepting_orders_changes
    ADD CONSTRAINT accepting_orders_changes_changed_by_fkey FOREIGN KEY (changed_by) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.business_memberships
    ADD CONSTRAINT business_memberships_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.business_memberships
    ADD CONSTRAINT business_memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.checkout_pricing_rejections
    ADD CONSTRAINT checkout_pricing_rejections_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id);

ALTER TABLE ONLY public.checkout_pricing_rejections
    ADD CONSTRAINT checkout_pricing_rejections_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.customer_addresses
    ADD CONSTRAINT customer_addresses_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.customer_businesses
    ADD CONSTRAINT customer_businesses_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id);

ALTER TABLE ONLY public.customer_businesses
    ADD CONSTRAINT customer_businesses_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.device_tokens
    ADD CONSTRAINT device_tokens_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.device_tokens
    ADD CONSTRAINT device_tokens_session_id_fkey FOREIGN KEY (session_id) REFERENCES auth.sessions(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.device_tokens
    ADD CONSTRAINT device_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.menu_categories
    ADD CONSTRAINT menu_categories_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id);

ALTER TABLE ONLY public.menu_items
    ADD CONSTRAINT menu_items_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id);

ALTER TABLE ONLY public.menu_items
    ADD CONSTRAINT menu_items_category_business_fk FOREIGN KEY (business_id, category_id) REFERENCES public.menu_categories(business_id, id) ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE ONLY public.menu_photo_jobs
    ADD CONSTRAINT menu_photo_jobs_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id);

ALTER TABLE ONLY public.notification_outbox
    ADD CONSTRAINT notification_outbox_device_token_id_fkey FOREIGN KEY (device_token_id) REFERENCES public.device_tokens(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.notification_outbox
    ADD CONSTRAINT notification_outbox_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.offer_dishes
    ADD CONSTRAINT offer_dishes_menu_fk FOREIGN KEY (business_id, menu_item_id) REFERENCES public.menu_items(business_id, id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.offer_dishes
    ADD CONSTRAINT offer_dishes_offer_fk FOREIGN KEY (business_id, offer_id) REFERENCES public.offers(business_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.offer_redemptions
    ADD CONSTRAINT offer_redemptions_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.offer_redemptions
    ADD CONSTRAINT offer_redemptions_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.offer_redemptions
    ADD CONSTRAINT offer_redemptions_offer_fk FOREIGN KEY (business_id, offer_id) REFERENCES public.offers(business_id, id);

ALTER TABLE ONLY public.offer_redemptions
    ADD CONSTRAINT offer_redemptions_order_fk FOREIGN KEY (business_id, order_id) REFERENCES public.orders(business_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_dish_offer_id_fkey FOREIGN KEY (dish_offer_id) REFERENCES public.offers(id);

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_menu_item_id_fkey FOREIGN KEY (menu_item_id) REFERENCES public.menu_items(id);

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.order_number_counters
    ADD CONSTRAINT order_number_counters_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id);

ALTER TABLE ONLY public.order_status_actors
    ADD CONSTRAINT order_status_actors_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.order_status_actors
    ADD CONSTRAINT order_status_actors_history_id_fkey FOREIGN KEY (history_id) REFERENCES public.order_status_history(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.order_status_history
    ADD CONSTRAINT order_status_history_changed_by_fkey FOREIGN KEY (changed_by) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.order_status_history
    ADD CONSTRAINT order_status_history_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id);

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_offer_fk FOREIGN KEY (business_id, offer_id) REFERENCES public.offers(business_id, id);

ALTER TABLE ONLY public.owner_login_attempts
    ADD CONSTRAINT owner_login_attempts_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.owner_membership_events
    ADD CONSTRAINT owner_membership_events_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.owner_membership_events
    ADD CONSTRAINT owner_membership_events_business_id_fkey FOREIGN KEY (business_id) REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.owner_membership_events
    ADD CONSTRAINT owner_membership_events_target_id_fkey FOREIGN KEY (target_id) REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

-- Indexes -----------------------------------------------------------------------------------------
CREATE INDEX code_attempts_customer_idx ON offers_private.code_attempts USING btree (customer_id, created_at);

CREATE INDEX owner_budget_attempts_actor ON offers_private.owner_budget_attempts USING btree (actor_id, created_at DESC);

CREATE INDEX owner_budget_attempts_business ON offers_private.owner_budget_attempts USING btree (business_id);

CREATE INDEX owner_budget_audit_actor ON offers_private.owner_budget_audit USING btree (actor_id) WHERE (actor_id IS NOT NULL);

CREATE INDEX owner_budget_audit_business ON offers_private.owner_budget_audit USING btree (business_id, created_at DESC);

CREATE INDEX owner_budget_audit_customer ON offers_private.owner_budget_audit USING btree (customer_id);

CREATE INDEX owner_membership_add_attempts_actor ON owner_membership_private.add_attempts USING btree (actor_id, created_at DESC);

CREATE INDEX owner_membership_add_attempts_business ON owner_membership_private.add_attempts USING btree (business_id, created_at DESC);

CREATE INDEX samples_received_at_idx ON performance_private.samples USING btree (received_at);

CREATE INDEX phone_change_attempts_customer ON phone_change_private.attempts USING btree (customer_id, created_at DESC);

CREATE INDEX phone_change_attempts_destination ON phone_change_private.attempts USING btree (destination_digest, hook_at DESC) WHERE (destination_digest IS NOT NULL);

CREATE INDEX phone_change_attempts_expiry ON phone_change_private.attempts USING btree (created_at);

CREATE INDEX phone_change_attempts_ip ON phone_change_private.attempts USING btree (ip_digest, created_at DESC) WHERE (ip_digest IS NOT NULL);

CREATE INDEX accepting_orders_changes_business ON public.accepting_orders_changes USING btree (business_id, changed_at DESC);

CREATE INDEX customer_addresses_owner ON public.customer_addresses USING btree (customer_id, updated_at DESC);

CREATE INDEX memberships_user_idx ON public.business_memberships USING btree (user_id, business_id);

CREATE INDEX menu_items_business_idx ON public.menu_items USING btree (business_id);

CREATE INDEX menu_items_category_idx ON public.menu_items USING btree (business_id, category_id);

CREATE INDEX menu_photo_cleanup_due ON public.menu_photo_jobs USING btree (business_id, due_at) WHERE (state = ANY (ARRAY['pending'::text, 'cleanup'::text, 'cleaning'::text]));

CREATE INDEX notification_outbox_ready_idx ON public.notification_outbox USING btree (available_at) WHERE (completed_at IS NULL);

CREATE INDEX offer_dishes_menu_item_idx ON public.offer_dishes USING btree (business_id, menu_item_id);

CREATE INDEX offer_redemptions_business_offer_idx ON public.offer_redemptions USING btree (business_id, offer_id);

CREATE INDEX offer_redemptions_customer_idx ON public.offer_redemptions USING btree (customer_id, business_id);

CREATE INDEX offer_redemptions_offer_idx ON public.offer_redemptions USING btree (offer_id);

CREATE UNIQUE INDEX offer_redemptions_one_order_scope ON public.offer_redemptions USING btree (order_id) WHERE (scope = 'order'::text);

CREATE INDEX offers_business_code_idx ON public.offers USING btree (business_id, code) WHERE (code IS NOT NULL);

CREATE INDEX offers_business_mode_idx ON public.offers USING btree (business_id, apply_mode);

CREATE INDEX order_history_order_idx ON public.order_status_history USING btree (order_id);

CREATE INDEX order_items_order_idx ON public.order_items USING btree (order_id);

CREATE INDEX order_status_actors_actor_idx ON public.order_status_actors USING btree (actor_id) WHERE (actor_id IS NOT NULL);

CREATE INDEX orders_business_idx ON public.orders USING btree (business_id, created_at DESC);

CREATE INDEX orders_checkout_budget_idx ON public.orders USING btree (customer_id, business_id, created_at DESC);

CREATE INDEX orders_customer_idx ON public.orders USING btree (customer_id, created_at DESC);

CREATE INDEX orders_purge_due_idx ON public.orders USING btree (customer_deleted_at) WHERE ((customer_pii_purged_at IS NULL) AND (customer_id IS NULL));

CREATE INDEX owner_login_attempts_business_sends ON public.owner_login_attempts USING btree (business_id, created_at DESC) WHERE (outcome = ANY (ARRAY['sent_owner'::public.owner_login_outcome, 'provider_failed'::public.owner_login_outcome]));

CREATE INDEX owner_login_attempts_expiry ON public.owner_login_attempts USING btree (created_at);

CREATE INDEX owner_login_attempts_ip ON public.owner_login_attempts USING btree (ip, created_at DESC);

CREATE INDEX owner_login_attempts_phone ON public.owner_login_attempts USING btree (phone, created_at DESC);

CREATE INDEX owner_membership_events_actor ON public.owner_membership_events USING btree (actor_id) WHERE (actor_id IS NOT NULL);

CREATE INDEX owner_membership_events_business ON public.owner_membership_events USING btree (business_id, created_at DESC, id DESC);

CREATE INDEX owner_membership_events_target ON public.owner_membership_events USING btree (target_id) WHERE (target_id IS NOT NULL);

-- Triggers ----------------------------------------------------------------------------------------
CREATE TRIGGER a0_checkout_order_budget BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION offers_private.enforce_order_budget();

CREATE TRIGGER assign_order_number BEFORE INSERT OR UPDATE OF order_number, business_id, created_at ON public.orders FOR EACH ROW EXECUTE FUNCTION public.assign_order_number();

CREATE TRIGGER business_order_prefix_immutable BEFORE UPDATE OF order_prefix ON public.businesses FOR EACH ROW EXECUTE FUNCTION public.protect_order_prefix();

CREATE TRIGGER category_business_immutable BEFORE UPDATE ON public.menu_categories FOR EACH ROW EXECUTE FUNCTION public.prevent_category_business_change();

CREATE TRIGGER menu_business_immutable BEFORE UPDATE ON public.menu_items FOR EACH ROW EXECUTE FUNCTION public.prevent_menu_business_change();

CREATE TRIGGER menu_diet_required BEFORE INSERT OR UPDATE ON public.menu_items FOR EACH ROW EXECUTE FUNCTION public.require_menu_diet();

CREATE TRIGGER menu_photo_tracking BEFORE INSERT OR DELETE OR UPDATE OF image_url, id ON public.menu_items FOR EACH ROW EXECUTE FUNCTION menu_photo_private.track_photo();

CREATE TRIGGER offers_guard BEFORE INSERT OR UPDATE ON public.offers FOR EACH ROW EXECUTE FUNCTION offers_private.guard_offer();

CREATE TRIGGER prepare_customer_address BEFORE INSERT OR UPDATE ON public.customer_addresses FOR EACH ROW EXECUTE FUNCTION public.prepare_customer_address();

CREATE TRIGGER prepare_profile BEFORE INSERT OR UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.prepare_profile();

CREATE TRIGGER queue_order_notification AFTER INSERT OR UPDATE OF status ON public.orders FOR EACH ROW EXECUTE FUNCTION public.queue_order_notification();

CREATE TRIGGER require_active_session BEFORE INSERT OR DELETE OR UPDATE ON public.customer_addresses FOR EACH STATEMENT EXECUTE FUNCTION session_rls_private.guard_direct_write();

CREATE TRIGGER require_active_session BEFORE INSERT OR DELETE OR UPDATE ON public.device_tokens FOR EACH STATEMENT EXECUTE FUNCTION session_rls_private.guard_direct_write();

CREATE TRIGGER require_active_session BEFORE INSERT OR DELETE OR UPDATE ON public.menu_categories FOR EACH STATEMENT EXECUTE FUNCTION session_rls_private.guard_direct_write();

CREATE TRIGGER require_active_session BEFORE INSERT OR DELETE OR UPDATE ON public.menu_items FOR EACH STATEMENT EXECUTE FUNCTION session_rls_private.guard_direct_write();

CREATE TRIGGER require_active_session BEFORE INSERT OR UPDATE ON public.offers FOR EACH STATEMENT EXECUTE FUNCTION session_rls_private.guard_direct_write();

CREATE TRIGGER require_active_session BEFORE INSERT OR UPDATE ON public.profiles FOR EACH STATEMENT EXECUTE FUNCTION session_rls_private.guard_direct_write();

CREATE TRIGGER restaurant_settings_version BEFORE UPDATE OF contact_phone, whatsapp_phone, delivery_fee_paise, min_order_paise, opens_at, closes_at ON public.businesses FOR EACH ROW EXECUTE FUNCTION restaurant_settings_private.bump_version();

CREATE TRIGGER stamp_customer_deleted BEFORE UPDATE OF customer_id ON public.orders FOR EACH ROW EXECUTE FUNCTION customer_lifecycle_private.stamp_customer_deleted();

-- Row level security ------------------------------------------------------------------------------
ALTER TABLE customer_lifecycle_private.account_deletion_completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_lifecycle_private.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_lifecycle_private.leave_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_lifecycle_private.retention_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE offers_private.code_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE offers_private.order_budget_resets ENABLE ROW LEVEL SECURITY;
ALTER TABLE offers_private.owner_budget_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE offers_private.owner_budget_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE owner_membership_private.add_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE performance_private.daily_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE performance_private.rate_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE performance_private.samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone_change_private.attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accepting_orders_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkout_pricing_rejections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.device_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.menu_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.menu_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.menu_photo_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offer_dishes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offer_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_number_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_status_actors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.owner_login_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.owner_membership_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- Policies ----------------------------------------------------------------------------------------
CREATE POLICY accepting_orders_changes_admin ON public.accepting_orders_changes FOR SELECT TO authenticated USING (public.is_business_admin(business_id));

CREATE POLICY businesses_public ON public.businesses FOR SELECT TO anon, authenticated USING (true);

CREATE POLICY categories_admin_delete ON public.menu_categories FOR DELETE TO authenticated USING ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY categories_admin_insert ON public.menu_categories FOR INSERT TO authenticated WITH CHECK ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY categories_admin_update ON public.menu_categories FOR UPDATE TO authenticated USING ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session))) WITH CHECK ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY categories_public ON public.menu_categories FOR SELECT TO anon, authenticated USING (true);

CREATE POLICY customer_addresses_own_delete ON public.customer_addresses FOR DELETE TO authenticated USING (((customer_id = auth.uid()) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY customer_addresses_own_insert ON public.customer_addresses FOR INSERT TO authenticated WITH CHECK (((customer_id = auth.uid()) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY customer_addresses_own_select ON public.customer_addresses FOR SELECT TO authenticated USING ((customer_id = auth.uid()));

CREATE POLICY customer_addresses_own_update ON public.customer_addresses FOR UPDATE TO authenticated USING (((customer_id = auth.uid()) AND ( SELECT session_rls_private.require_active_session() AS require_active_session))) WITH CHECK (((customer_id = auth.uid()) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY customer_businesses_own_read ON public.customer_businesses FOR SELECT TO authenticated USING ((customer_id = ( SELECT auth.uid() AS uid)));

CREATE POLICY devices_active_session_delete ON public.device_tokens AS RESTRICTIVE FOR DELETE TO authenticated USING (( SELECT session_rls_private.require_active_session() AS require_active_session));

CREATE POLICY devices_active_session_insert ON public.device_tokens AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (( SELECT session_rls_private.require_active_session() AS require_active_session));

CREATE POLICY devices_active_session_update ON public.device_tokens AS RESTRICTIVE FOR UPDATE TO authenticated USING (( SELECT session_rls_private.require_active_session() AS require_active_session)) WITH CHECK (( SELECT session_rls_private.require_active_session() AS require_active_session));

CREATE POLICY devices_self ON public.device_tokens TO authenticated USING ((user_id = auth.uid())) WITH CHECK (((user_id = auth.uid()) AND ((audience = 'customer'::text) OR public.is_business_admin(business_id))));

CREATE POLICY memberships_self ON public.business_memberships FOR SELECT TO authenticated USING ((user_id = auth.uid()));

CREATE POLICY menu_admin_delete ON public.menu_items FOR DELETE TO authenticated USING ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY menu_admin_insert ON public.menu_items FOR INSERT TO authenticated WITH CHECK ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY menu_admin_update ON public.menu_items FOR UPDATE TO authenticated USING ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session))) WITH CHECK ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY menu_public ON public.menu_items FOR SELECT TO anon, authenticated USING (true);

CREATE POLICY offer_dishes_admin_select ON public.offer_dishes FOR SELECT TO authenticated USING (public.is_business_admin(business_id));

CREATE POLICY offer_redemptions_admin_select ON public.offer_redemptions FOR SELECT TO authenticated USING (public.is_business_admin(business_id));

CREATE POLICY offers_admin_insert ON public.offers FOR INSERT TO authenticated WITH CHECK ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY offers_admin_select ON public.offers FOR SELECT TO authenticated USING (public.is_business_admin(business_id));

CREATE POLICY offers_admin_update ON public.offers FOR UPDATE TO authenticated USING ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session))) WITH CHECK ((public.is_business_admin(business_id) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY order_history_visible ON public.order_status_history FOR SELECT TO authenticated USING (public.can_view_order(order_id));

CREATE POLICY order_items_visible ON public.order_items FOR SELECT TO authenticated USING (public.can_view_order(order_id));

CREATE POLICY order_status_actors_owner ON public.order_status_actors FOR SELECT TO authenticated USING (public.is_business_admin(business_id));

CREATE POLICY orders_visible ON public.orders FOR SELECT TO authenticated USING (((customer_id = auth.uid()) OR public.is_business_admin(business_id)));

CREATE POLICY profiles_own_insert ON public.profiles FOR INSERT TO authenticated WITH CHECK (((user_id = auth.uid()) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY profiles_own_select ON public.profiles FOR SELECT TO authenticated USING ((user_id = auth.uid()));

CREATE POLICY profiles_own_update ON public.profiles FOR UPDATE TO authenticated USING (((user_id = auth.uid()) AND ( SELECT session_rls_private.require_active_session() AS require_active_session))) WITH CHECK (((user_id = auth.uid()) AND ( SELECT session_rls_private.require_active_session() AS require_active_session)));

CREATE POLICY menu_images_public_read ON storage.objects FOR SELECT TO anon, authenticated USING ((bucket_id = 'menu-images'::text));

-- Realtime publication ----------------------------------------------------------------------------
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
