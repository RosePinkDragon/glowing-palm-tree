-- Baseline part 6 of 6: seed data (issue #368).
--
-- Rows the schema needs to work (the storage bucket and the single retention setting) and the one-time customer relationship bootstrap. No restaurant, menu or customer data.
--
-- Generated from supabase/migrations/20261117000000_baseline.sql
-- at commit a27e17047e7e57f0c88bc30b1634573523a24714.
-- Do not edit: once the baseline is frozen, later schema changes are forward-only migrations
-- (docs/RELEASE.md, "Migration policy"). Parts apply in file-name order, one transaction each:
--   1 extensions, schemas, types   2 tables and keys   3 functions   4 constraints, indexes, triggers, RLS, policies, publication
--   5 grants and revokes           6 seed data

-- Storage bucket for menu photos ------------------------------------------------------------------
-- Public serving, but *all* writes pass through the decoding Edge Function.
insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('menu-images', 'menu-images', true, 1048576, array['image/webp']);

-- Retention setting -------------------------------------------------------------------------------
-- One row, changed in one place: update customer_lifecycle_private.retention_settings set order_snapshot_retention = interval '...'.
insert into customer_lifecycle_private.retention_settings default values;

-- Customer relationships --------------------------------------------------------------------------
-- BEGIN CUSTOMER RELATIONSHIP BACKFILL
-- Baseline-only bootstrap from historical orders. Preserve earliest evidence and existing generations.
-- This is migration SQL, not an exposed/retryable endpoint; never run again after customers can leave.
insert into customer_lifecycle_private.accounts(customer_id)
  select distinct customer_id from public.orders on conflict do nothing;
insert into public.customer_businesses(customer_id,business_id,joined_at)
  select customer_id,business_id,min(created_at) from public.orders group by customer_id,business_id
  on conflict do nothing;
-- END CUSTOMER RELATIONSHIP BACKFILL
