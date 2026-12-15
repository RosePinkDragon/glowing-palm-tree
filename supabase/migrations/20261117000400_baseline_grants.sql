-- Baseline part 5 of 6: grants and revokes (issue #368).
--
-- Privileges for the platform roles anon, authenticated and service_role. A role is listed only where the baseline changes what a freshly created object gives it.
--
-- Generated from supabase/migrations/20261117000000_baseline.sql
-- at commit a27e17047e7e57f0c88bc30b1634573523a24714.
-- Do not edit: once the baseline is frozen, later schema changes are forward-only migrations
-- (docs/RELEASE.md, "Migration policy"). Parts apply in file-name order, one transaction each:
--   1 extensions, schemas, types   2 tables and keys   3 functions   4 constraints, indexes, triggers, RLS, policies, publication
--   5 grants and revokes           6 seed data

-- Schemas -----------------------------------------------------------------------------------------
GRANT USAGE ON SCHEMA customer_lifecycle_private TO authenticated;

REVOKE ALL ON SCHEMA menu_photo_private FROM PUBLIC, anon, authenticated, service_role;

GRANT USAGE ON SCHEMA offers_private TO anon, authenticated;

GRANT USAGE ON SCHEMA owner_membership_private TO authenticated, service_role;

GRANT USAGE ON SCHEMA owner_settings_private TO authenticated;

REVOKE ALL ON SCHEMA performance_private FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON SCHEMA phone_change_private FROM PUBLIC, anon, authenticated, service_role;

GRANT USAGE ON SCHEMA restaurant_settings_private TO authenticated;

GRANT USAGE ON SCHEMA session_rls_private TO authenticated;

-- Tables and sequences ----------------------------------------------------------------------------
REVOKE ALL ON TABLE
    customer_lifecycle_private.account_deletion_completions,
    customer_lifecycle_private.accounts,
    customer_lifecycle_private.address_default_preferences,
    customer_lifecycle_private.leave_requests,
    customer_lifecycle_private.retention_settings
    FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE
    offers_private.code_attempts,
    offers_private.order_budget_resets,
    offers_private.owner_budget_attempts,
    offers_private.owner_budget_audit
    FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE owner_membership_private.add_attempts FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE
    performance_private.daily_counts,
    performance_private.rate_windows,
    performance_private.samples
    FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE phone_change_private.attempts FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON TABLE
    public.accepting_orders_changes,
    public.business_memberships,
    public.device_tokens,
    public.offer_dishes,
    public.offer_redemptions,
    public.offers,
    public.order_items,
    public.orders
    FROM anon, authenticated, service_role;
GRANT SELECT ON TABLE
    public.accepting_orders_changes,
    public.business_memberships,
    public.device_tokens,
    public.offer_dishes,
    public.offer_redemptions,
    public.offers,
    public.order_items,
    public.orders
    TO authenticated;
GRANT ALL ON TABLE
    public.accepting_orders_changes,
    public.business_memberships,
    public.device_tokens,
    public.offer_dishes,
    public.offer_redemptions,
    public.offers,
    public.order_items,
    public.orders
    TO service_role;

REVOKE ALL ON TABLE public.businesses FROM anon, authenticated, service_role;
GRANT SELECT ON TABLE public.businesses TO anon, authenticated;
GRANT ALL ON TABLE public.businesses TO service_role;

REVOKE ALL ON TABLE public.checkout_pricing_rejections FROM anon, authenticated;

REVOKE ALL ON TABLE public.customer_addresses FROM anon, authenticated, service_role;
GRANT SELECT, DELETE ON TABLE public.customer_addresses TO authenticated;
GRANT ALL ON TABLE public.customer_addresses TO service_role;

REVOKE ALL ON TABLE public.customer_businesses FROM anon, authenticated, service_role;
GRANT SELECT ON TABLE public.customer_businesses TO authenticated;

REVOKE ALL ON TABLE public.menu_categories FROM anon, authenticated, service_role;
GRANT SELECT ON TABLE public.menu_categories TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.menu_categories TO authenticated;
GRANT ALL ON TABLE public.menu_categories TO service_role;

REVOKE ALL ON TABLE public.menu_items FROM anon, authenticated, service_role;
GRANT SELECT ON TABLE public.menu_items TO anon;
GRANT SELECT, DELETE ON TABLE public.menu_items TO authenticated;
GRANT ALL ON TABLE public.menu_items TO service_role;

REVOKE ALL ON TABLE
    public.menu_photo_jobs,
    public.notification_outbox,
    public.order_status_actors,
    public.order_status_history
    FROM anon, authenticated, service_role;
GRANT ALL ON TABLE
    public.menu_photo_jobs,
    public.notification_outbox,
    public.order_status_actors,
    public.order_status_history
    TO service_role;

REVOKE ALL ON TABLE public.order_number_counters FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.order_number_counters TO service_role;

GRANT SELECT, USAGE ON SEQUENCE public.order_status_history_id_seq TO service_role;

REVOKE ALL ON TABLE public.owner_login_attempts FROM anon, authenticated, service_role;
GRANT SELECT ON TABLE public.owner_login_attempts TO service_role;

REVOKE ALL ON TABLE public.owner_membership_events FROM anon, authenticated, service_role;

REVOKE ALL ON TABLE public.profiles FROM anon, authenticated;
GRANT SELECT ON TABLE public.profiles TO authenticated;

-- Functions ---------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
    customer_lifecycle_private.clear_account_active_data(uuid,timestamp with time zone),
    customer_lifecycle_private.lock_account(uuid),
    customer_lifecycle_private.order_snapshot_retention(),
    customer_lifecycle_private.require_active_session(uuid),
    customer_lifecycle_private.stamp_customer_deleted()
    FROM PUBLIC;

REVOKE ALL ON FUNCTION
    customer_lifecycle_private.join_business(text),
    customer_lifecycle_private.leave_business(text,uuid,uuid),
    customer_lifecycle_private.request_account_deletion()
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    customer_lifecycle_private.join_business(text),
    customer_lifecycle_private.leave_business(text,uuid,uuid),
    customer_lifecycle_private.request_account_deletion()
    TO authenticated;

REVOKE ALL ON FUNCTION menu_photo_private.track_photo() FROM PUBLIC;

REVOKE ALL ON FUNCTION
    offers_private.apply_dish_offers(uuid,uuid,jsonb,timestamp with time zone,uuid[]),
    offers_private.build_quote(integer,integer,bigint,jsonb,jsonb),
    offers_private.enforce_order_budget(),
    offers_private.evaluate(public.offers,uuid,bigint,bigint,timestamp with time zone),
    offers_private.guard_offer(),
    offers_private.lock_offers(uuid,uuid,text),
    offers_private.order_budget_count(uuid,uuid,timestamp with time zone),
    offers_private.order_budget_limit(),
    offers_private.price_items(uuid,jsonb,boolean),
    offers_private.resolve(uuid,uuid,text,bigint,bigint,uuid[]),
    offers_private.window_open(public.offers,timestamp with time zone)
    FROM PUBLIC;

REVOKE ALL ON FUNCTION
    offers_private.check_offer_code(text,text),
    offers_private.owner_order_budget(text,text,boolean),
    offers_private.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb,text),
    offers_private.quote_order(text,jsonb,text),
    offers_private.save_offer_dishes(uuid,integer,jsonb)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    offers_private.check_offer_code(text,text),
    offers_private.owner_order_budget(text,text,boolean),
    offers_private.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb,text),
    offers_private.quote_order(text,jsonb,text),
    offers_private.save_offer_dishes(uuid,integer,jsonb)
    TO authenticated;

REVOKE ALL ON FUNCTION
    offers_private.list_active_dish_offers(text),
    offers_private.list_active_offers(text)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    offers_private.list_active_dish_offers(text),
    offers_private.list_active_offers(text)
    TO anon, authenticated;

REVOKE ALL ON FUNCTION owner_membership_private.complete_add_owner(text,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION owner_membership_private.complete_add_owner(text,uuid,uuid,text) TO service_role;

REVOKE ALL ON FUNCTION
    owner_membership_private.has_other_usable_owner(uuid,uuid),
    owner_membership_private.is_usable_owner(uuid,uuid),
    owner_membership_private.phone_last4(uuid)
    FROM PUBLIC;

REVOKE ALL ON FUNCTION
    owner_membership_private.list_owner_events(text,integer),
    owner_membership_private.list_owners(text),
    owner_membership_private.prepare_add_owner(text,text),
    owner_membership_private.remove_owner(text,uuid)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    owner_membership_private.list_owner_events(text,integer),
    owner_membership_private.list_owners(text),
    owner_membership_private.prepare_add_owner(text,text),
    owner_membership_private.remove_owner(text,uuid)
    TO authenticated;

REVOKE ALL ON FUNCTION owner_settings_private.set_display_name(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION owner_settings_private.set_display_name(text,text) TO authenticated;

REVOKE ALL ON FUNCTION phone_change_private.require_customer_session(uuid,uuid,text) FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.admit_customer_phone_change_sms(uuid,text,text),
    public.attach_menu_photo(uuid,text,uuid),
    public.claim_customer_phone_change(uuid,uuid,text,text,inet),
    public.claim_menu_photo_cleanup(uuid,text),
    public.claim_notification_jobs(integer),
    public.claim_owner_code_attempt(text,text,text,text),
    public.complete_account_auth_deletion(uuid,timestamp with time zone),
    public.complete_add_owner(text,uuid,uuid,text),
    public.customer_phone_change_ready(uuid,uuid,text,text,uuid),
    public.finish_menu_photo_cleanup(uuid,text,uuid,uuid),
    public.finish_notification_job(uuid,uuid,text),
    public.list_accounts_pending_auth_deletion(integer),
    public.manage_order_budget(text,uuid,boolean),
    public.mark_owner_code_failed(uuid),
    public.menu_photo_business(uuid,text),
    public.notification_delivery(uuid,uuid),
    public.notification_destination(uuid,uuid),
    public.prepare_account_auth_deletion(uuid),
    public.purge_deleted_customer_order_snapshots(),
    public.purge_expired_customer_phone_change_attempts(),
    public.purge_expired_owner_login_attempts(),
    public.purge_performance_samples(),
    public.record_performance_batch(text,jsonb),
    public.redact_owner_history_names(uuid),
    public.remove_menu_photo(uuid,text,uuid,text),
    public.reserve_menu_photo(uuid,text,uuid,text),
    public.set_delivery_radius(text,integer,text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
    public.admit_customer_phone_change_sms(uuid,text,text),
    public.attach_menu_photo(uuid,text,uuid),
    public.claim_customer_phone_change(uuid,uuid,text,text,inet),
    public.claim_menu_photo_cleanup(uuid,text),
    public.claim_notification_jobs(integer),
    public.claim_owner_code_attempt(text,text,text,text),
    public.complete_account_auth_deletion(uuid,timestamp with time zone),
    public.complete_add_owner(text,uuid,uuid,text),
    public.customer_phone_change_ready(uuid,uuid,text,text,uuid),
    public.finish_menu_photo_cleanup(uuid,text,uuid,uuid),
    public.finish_notification_job(uuid,uuid,text),
    public.list_accounts_pending_auth_deletion(integer),
    public.manage_order_budget(text,uuid,boolean),
    public.mark_owner_code_failed(uuid),
    public.menu_photo_business(uuid,text),
    public.notification_delivery(uuid,uuid),
    public.notification_destination(uuid,uuid),
    public.prepare_account_auth_deletion(uuid),
    public.purge_deleted_customer_order_snapshots(),
    public.purge_expired_customer_phone_change_attempts(),
    public.purge_expired_owner_login_attempts(),
    public.purge_performance_samples(),
    public.record_performance_batch(text,jsonb),
    public.redact_owner_history_names(uuid),
    public.remove_menu_photo(uuid,text,uuid,text),
    public.reserve_menu_photo(uuid,text,uuid,text),
    public.set_delivery_radius(text,integer,text)
    TO service_role;

REVOKE ALL ON FUNCTION
    public.assign_order_number(),
    public.prepare_customer_address(),
    public.prevent_category_business_change(),
    public.prevent_menu_business_change(),
    public.protect_order_prefix(),
    public.queue_order_notification(),
    public.require_menu_diet()
    FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION
    public.business_open_at(time without time zone,time without time zone,timestamp with time zone),
    public.business_open_now(uuid,timestamp with time zone)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
    public.business_open_at(time without time zone,time without time zone,timestamp with time zone),
    public.business_open_now(uuid,timestamp with time zone)
    TO anon, authenticated;

REVOKE ALL ON FUNCTION
    public.can_view_order(uuid),
    public.daily_summary(text,date),
    public.is_business_admin(uuid),
    public.offer_usage_stats(uuid,uuid),
    public.register_device_token(text,text,text),
    public.reorder_menu_categories(text,uuid[]),
    public.reorder_menu_items(text,uuid,uuid[]),
    public.save_opening_hours(text,time without time zone,time without time zone,integer),
    public.save_restaurant_settings(text,text,text,numeric,numeric,integer),
    public.set_accepting_orders(text,boolean),
    public.transition_order(uuid,text,integer),
    public.unregister_device_token(text,text,text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
    public.can_view_order(uuid),
    public.daily_summary(text,date),
    public.is_business_admin(uuid),
    public.offer_usage_stats(uuid,uuid),
    public.register_device_token(text,text,text),
    public.reorder_menu_categories(text,uuid[]),
    public.reorder_menu_items(text,uuid,uuid[]),
    public.save_opening_hours(text,time without time zone,time without time zone,integer),
    public.save_restaurant_settings(text,text,text,numeric,numeric,integer),
    public.set_accepting_orders(text,boolean),
    public.transition_order(uuid,text,integer),
    public.unregister_device_token(text,text,text)
    TO authenticated;

REVOKE ALL ON FUNCTION
    public.check_offer_code(text,text),
    public.join_business(text),
    public.leave_business(text,uuid,uuid),
    public.list_addresses(text),
    public.list_owner_events(text,integer),
    public.list_owners(text),
    public.owner_check_order_budget(text,text),
    public.owner_reset_order_budget(text,text),
    public.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb),
    public.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb,text),
    public.prepare_add_owner(text,text),
    public.quote_order(text,jsonb,text),
    public.remove_owner(text,uuid),
    public.request_account_deletion(),
    public.save_offer_dishes(uuid,integer,jsonb),
    public.set_default_address(uuid),
    public.set_owner_display_name(text,text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
    public.check_offer_code(text,text),
    public.join_business(text),
    public.leave_business(text,uuid,uuid),
    public.list_addresses(text),
    public.list_owner_events(text,integer),
    public.list_owners(text),
    public.owner_check_order_budget(text,text),
    public.owner_reset_order_budget(text,text),
    public.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb),
    public.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb,text),
    public.prepare_add_owner(text,text),
    public.quote_order(text,jsonb,text),
    public.remove_owner(text,uuid),
    public.request_account_deletion(),
    public.save_offer_dishes(uuid,integer,jsonb),
    public.set_default_address(uuid),
    public.set_owner_display_name(text,text)
    TO authenticated;

REVOKE ALL ON FUNCTION
    public.list_active_dish_offers(text),
    public.list_active_offers(text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
    public.list_active_dish_offers(text),
    public.list_active_offers(text)
    TO anon, authenticated;

REVOKE ALL ON FUNCTION public.prepare_profile() FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION restaurant_settings_private.bump_version() FROM PUBLIC;

REVOKE ALL ON FUNCTION
    restaurant_settings_private.save_opening_hours(text,time without time zone,time without time zone,integer),
    restaurant_settings_private.save_settings(text,text,text,numeric,numeric,integer)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    restaurant_settings_private.save_opening_hours(text,time without time zone,time without time zone,integer),
    restaurant_settings_private.save_settings(text,text,text,numeric,numeric,integer)
    TO authenticated;

REVOKE ALL ON FUNCTION session_rls_private.guard_direct_write() FROM PUBLIC;

REVOKE ALL ON FUNCTION session_rls_private.require_active_session() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION session_rls_private.require_active_session() TO authenticated;

-- Column privileges -------------------------------------------------------------------------------
GRANT INSERT (custom_label, house, label, landmark, latitude, location_source, longitude, street_area),
      UPDATE (custom_label, house, label, landmark, latitude, location_source, longitude, street_area)
    ON TABLE public.customer_addresses TO authenticated;

GRANT INSERT (available, business_id, category_id, created_at, description, diet, id, is_demo, is_featured, name,
        price_paise, sort_order),
      UPDATE (available, business_id, category_id, created_at, description, diet, id, is_demo, is_featured, name,
        price_paise, sort_order)
    ON TABLE public.menu_items TO authenticated;

GRANT INSERT (apply_mode, business_id, code, ends_at, first_order_only, kind, max_discount_paise, min_order_paise,
        name, paused, per_customer_limit, starts_at, total_limit, value, window_days, window_from,
        window_to),
      UPDATE (apply_mode, code, ends_at, first_order_only, kind, max_discount_paise, min_order_paise, name,
        paused, per_customer_limit, starts_at, total_limit, value, window_days, window_from, window_to)
    ON TABLE public.offers TO authenticated;

GRANT SELECT (actor_name, history_id)
    ON TABLE public.order_status_actors TO authenticated;

GRANT SELECT (created_at, id, order_id, status)
    ON TABLE public.order_status_history TO authenticated;

GRANT INSERT (full_name),
      UPDATE (full_name)
    ON TABLE public.profiles TO authenticated;

-- Private-schema functions: also revoke from the API roles that hold no privilege on them ---------------
-- A no-op where no default privileges exist; closes them where default privileges grant EXECUTE on new functions.
REVOKE ALL ON FUNCTION customer_lifecycle_private.clear_account_active_data(uuid,timestamp with time zone) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION customer_lifecycle_private.join_business(text) FROM anon, service_role;
REVOKE ALL ON FUNCTION customer_lifecycle_private.leave_business(text,uuid,uuid) FROM anon, service_role;
REVOKE ALL ON FUNCTION customer_lifecycle_private.lock_account(uuid) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION customer_lifecycle_private.order_snapshot_retention() FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION customer_lifecycle_private.request_account_deletion() FROM anon, service_role;
REVOKE ALL ON FUNCTION customer_lifecycle_private.require_active_session(uuid) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION customer_lifecycle_private.stamp_customer_deleted() FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION menu_photo_private.track_photo() FROM anon, authenticated;
REVOKE ALL ON FUNCTION offers_private.apply_dish_offers(uuid,uuid,jsonb,timestamp with time zone,uuid[]) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.build_quote(integer,integer,bigint,jsonb,jsonb) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.check_offer_code(text,text) FROM anon, service_role;
REVOKE ALL ON FUNCTION offers_private.enforce_order_budget() FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.evaluate(offers,uuid,bigint,bigint,timestamp with time zone) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.guard_offer() FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.list_active_dish_offers(text) FROM service_role;
REVOKE ALL ON FUNCTION offers_private.list_active_offers(text) FROM service_role;
REVOKE ALL ON FUNCTION offers_private.lock_offers(uuid,uuid,text) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.order_budget_count(uuid,uuid,timestamp with time zone) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.order_budget_limit() FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.owner_order_budget(text,text,boolean) FROM anon, service_role;
REVOKE ALL ON FUNCTION offers_private.place_order(text,jsonb,jsonb,jsonb,uuid,jsonb,text) FROM anon, service_role;
REVOKE ALL ON FUNCTION offers_private.price_items(uuid,jsonb,boolean) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.quote_order(text,jsonb,text) FROM anon, service_role;
REVOKE ALL ON FUNCTION offers_private.resolve(uuid,uuid,text,bigint,bigint,uuid[]) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION offers_private.save_offer_dishes(uuid,integer,jsonb) FROM anon, service_role;
REVOKE ALL ON FUNCTION offers_private.window_open(offers,timestamp with time zone) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION owner_membership_private.complete_add_owner(text,uuid,uuid,text) FROM anon, authenticated;
REVOKE ALL ON FUNCTION owner_membership_private.has_other_usable_owner(uuid,uuid) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION owner_membership_private.is_usable_owner(uuid,uuid) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION owner_membership_private.list_owner_events(text,integer) FROM anon, service_role;
REVOKE ALL ON FUNCTION owner_membership_private.list_owners(text) FROM anon, service_role;
REVOKE ALL ON FUNCTION owner_membership_private.phone_last4(uuid) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION owner_membership_private.prepare_add_owner(text,text) FROM anon, service_role;
REVOKE ALL ON FUNCTION owner_membership_private.remove_owner(text,uuid) FROM anon, service_role;
REVOKE ALL ON FUNCTION owner_settings_private.set_display_name(text,text) FROM anon, service_role;
REVOKE ALL ON FUNCTION phone_change_private.require_customer_session(uuid,uuid,text) FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION restaurant_settings_private.bump_version() FROM anon, authenticated;
REVOKE ALL ON FUNCTION restaurant_settings_private.save_opening_hours(text,time without time zone,time without time zone,integer) FROM anon;
REVOKE ALL ON FUNCTION restaurant_settings_private.save_settings(text,text,text,numeric,numeric,integer) FROM anon;
REVOKE ALL ON FUNCTION session_rls_private.guard_direct_write() FROM anon, authenticated, service_role;
REVOKE ALL ON FUNCTION session_rls_private.require_active_session() FROM anon, service_role;
