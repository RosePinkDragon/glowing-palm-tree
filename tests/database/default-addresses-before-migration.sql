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
