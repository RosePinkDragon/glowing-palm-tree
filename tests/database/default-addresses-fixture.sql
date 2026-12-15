-- Customers and saved addresses for default-addresses.sql and default-addresses-races.sh (#188). run.sh applies this after the migrations,
-- the seed and helpers.sql. The migration history is folded into the baseline (#368), so there is no moment "before the migration" to
-- write legacy rows at; the suite checks the default-address behaviour (preference, oldest address with the lowest ID as tie-breaker,
-- promotion on delete) on these rows. Synthetic data only.
insert into auth.users(id) values
  ('18800000-0000-4000-8000-000000000001'), ('18800000-0000-4000-8000-000000000002'),
  ('18800000-0000-4000-8000-000000000003');

-- The first two addresses share a creation timestamp. Insert the lower ID second
-- so a backfill or promotion must apply the explicit tie-breaker.
insert into public.customer_addresses(id,customer_id,label,house,street_area,latitude,longitude,location_source) values
  ('18810000-0000-4000-8000-000000000003','18800000-0000-4000-8000-000000000001','work','Tie','Fixture Road',2,2,'pin'),
  ('18810000-0000-4000-8000-000000000002','18800000-0000-4000-8000-000000000001','home','Backfilled','Fixture Road',0.4,0.4,'pin'),
  ('18810000-0000-4000-8000-000000000004','18800000-0000-4000-8000-000000000002','home','Other customer','Fixture Road',0.4,0.4,'pin');
insert into public.customer_addresses(id,customer_id,label,house,street_area,latitude,longitude,location_source) values
  ('18810000-0000-4000-8000-000000000001','18800000-0000-4000-8000-000000000001','other','Newer','Fixture Road',0.4,0.4,'pin');
