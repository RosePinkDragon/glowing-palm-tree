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
