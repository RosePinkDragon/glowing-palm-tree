-- Baseline part 1 of 6: extensions, schemas and types (issue #368).
--
-- Extensions, the application schemas, and enum types. No roles are created: anon, authenticated and service_role come from the platform.
--
-- Generated from supabase/migrations/20261117000000_baseline.sql
-- at commit a27e17047e7e57f0c88bc30b1634573523a24714.
-- Do not edit: once the baseline is frozen, later schema changes are forward-only migrations
-- (docs/RELEASE.md, "Migration policy"). Parts apply in file-name order, one transaction each:
--   1 extensions, schemas, types   2 tables and keys   3 functions   4 constraints, indexes, triggers, RLS, policies, publication
--   5 grants and revokes           6 seed data

-- Extensions --------------------------------------------------------------------------------------
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
-- PostGIS may already be installed in another schema on an existing project; every use below
-- looks its schema up in pg_extension.
create extension if not exists postgis with schema extensions;

-- Schemas -----------------------------------------------------------------------------------------
CREATE SCHEMA customer_lifecycle_private;
CREATE SCHEMA menu_photo_private;
CREATE SCHEMA offers_private;
CREATE SCHEMA owner_membership_private;
CREATE SCHEMA owner_settings_private;
CREATE SCHEMA performance_private;
CREATE SCHEMA phone_change_private;
CREATE SCHEMA restaurant_settings_private;
CREATE SCHEMA session_rls_private;

-- Types -------------------------------------------------------------------------------------------
CREATE TYPE public.diet_classification AS ENUM (
    'veg',
    'non_veg',
    'egg'
);

CREATE TYPE public.owner_login_outcome AS ENUM (
    'non_owner',
    'rate_limited',
    'sent_owner',
    'provider_failed'
);
