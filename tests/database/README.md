Run `tests/database/run.sh` with Docker available. It creates a disposable PostgreSQL 17/PostGIS 3.5 Alpine container, with no published port, and removes it on exit. It exercises the migration and seed with both fresh and existing PostGIS installations, real PostgreSQL roles and RLS. The small `auth` fixture supplies the Supabase authentication interface; it does not replace database policies or SQL execution. Full Supabase Auth and Realtime integration require a separate local stack test.

The seed is demonstration data (it uses the order prefixes `AMS` and `KDI`; real launch rows are created as described in `docs/RELEASE.md` step 5). Both businesses have ordering disabled and no service area. A trusted operator must supply and verify a real boundary, source and version before enabling orders. Location coordinates do not establish physical presence. The eventual checkout and status transition RPCs must enforce server pricing, idempotency, location and transition rules; this migration deliberately grants no direct client order writes.

The run applies every file in `supabase/migrations` (the pre-release baseline, #131, split by #368 into six ordered parts generated from the final schema: extensions and types, tables, functions, constraints/indexes/triggers/policies, grants and seed data; the later migrations were folded into it by #368, so there is no moment between two migrations at which to write legacy rows, and the upgrade-only checks of the old default-address and dish-offer migrations were dropped) once per PostGIS layout: `all_fresh` (a fresh install) and `all_existing` (PostGIS already in `public`). It then applies `seed.sql`, `helpers.sql` and `default-addresses-fixture.sql` (customers and saved addresses for the default-address suite and races) and runs every suite and the concurrent races against that schema. Suites that share `final-fixture.sql` (isolation, checkout, notifications, notification-routing, accepting-orders, pricing) run in that order. Orders are always placed through a saved address (`customer_addresses` row plus `address_id`/`address_version`) with the exact accepted-pricing quote from `test_quote`. There is no upgrade path to test before the first persistent deployment; after it, add upgrade checks for each forward-only migration.

The customer notification feed (`customer_notifications`, its RPCs and the order trigger) was dropped by #306. `leave-business.sql` asserts the objects are gone and that the order push trigger remains, and `notifications.sql` still proves order updates queue `notification_outbox` rows. `leave-business.sql`, `account-deletion.sql` and their race suites still check that leaving a restaurant and deleting an account clear the same other data as before.

`owner-display-name.sql` verifies the private definer/public invoker boundary,
minimal grants, self/restaurant scope, active sessions, the unchanged Unicode
name constraint and immutable history snapshots. `owner-display-name-races.sh`
observes real PostgreSQL lock waits in both rename/transition orderings, then
checks persisted step names. It also races membership revocation and session
expiry against a waiting rename. Both suites run in the final-schema pass for
both PostGIS layouts; they do not contact a remote project.

`owner-login.sql` covers the owner code request log and `claim_owner_code_attempt` (#50): no client grants, RLS without policy,
outside Realtime, no column that could hold a code or token, ownership by admin membership and full phone number (the restaurant,
unknown or missing slug, plus-sign handling), input validation, every rate limit and its sliding window (per phone 15 minutes and
day, per IP, null addresses, per restaurant sends), the log growth cap, provider-failure marking, restaurant deletion, and the trusted
90-day purge. The races in `run.sh` fire simultaneous claims from real sessions (eight for one number, fourteen for one address,
six owners against the restaurant cap) and require exactly the permitted number to pass, then hold one claim open and observe a
second blocked behind it. No pg_cron or remote project is involved.

`offers.sql` (#182 slice A) covers offers and order discounts: every constraint, RLS and grants (owners manage their own restaurant's
offers; signed-out visitors see only active automatic offers and never a code, limit or count; customers have no table access), the
acceptance examples, pricing rules, place-time changes (`offer_changed`), exact replay with the code in the request hash, the code rate
limit, the Asia/Kolkata daily window and cancellation giving a use back. `offers-races.sh` observes the real offer lock wait for the last
use, races six orders for two uses (automatic and code), and races one customer's two orders against a per-customer limit and first order
only, plus a concurrent identical request. Both run in the final-schema pass for both PostGIS layouts.

`offers-dish.sql` (#182 slice D1) covers dish-level special prices: the `offer_dishes` table (RLS, no client writes, composite keys, the RESTRICT menu key), the offers
checks for `dish_price`, the owner's `save_offer_dishes` (version, lock after use, caps, other restaurant's dishes), the issue's happy-hour example with
explicit instants (IST and UTC day edges, past-midnight windows, weekdays, Kokani late hours), Rs 0 and not-cheaper special prices, the owner changing a menu
price, two offers on one dish, the coupon rule (eligible and effective subtotals for percent, flat, free delivery and codes, minimum-order boundaries, the
restaurant minimum on the whole cart), the quote shape (a cart without a dish offer keeps exactly the old keys), the order lines and redemptions, forged line
checks, stale and fabricated `dish_offer` in the accepted pricing, limits and cancellation, and `list_active_dish_offers`. `offers-dish-races.sh` races the last
dish use, six orders for two uses, per-customer and first-order limits, a dish edit against a first redemption in flight (both directions), a dish offer locked
together with an order-level offer and a code, cancel then reuse, and customers who send a valid code still getting the dish offer.

`owner-membership.sql` (#59 slice C1) covers the owner list, audit and add/remove functions: grants (authenticated-only, service_role-only completion), scope (customers and other restaurants' owners refused), self-removal, the last usable owner, token and job revocation for one restaurant only, idempotent add, a pending target, last-four-digit audit, the add rate limit, deletion redaction and the 120-character name. `owner-membership-races.sh` races two owners removing each other, a removal against the other owner's account deletion, an add against a removal of the same user in both orders, and an add against the target's deletion, synchronised on real lock waits.
