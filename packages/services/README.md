# Restaurant settings service (#60 backend)

Both businesses expose `getRestaurantSettings()` and `saveRestaurantSettings(input)`
through `createMarketServices`. The read also returns the developer-controlled `orderPrefix` and a `deliveryArea` status (`radius` from a `radius-<m>m` version, `verified`, or `unverified`) taken from the business row's status columns, never the polygon. These methods require the admin audience; server
authorization is always authoritative. Public `getBusiness()` includes
`contactPhone`, `whatsappPhone`, `settingsVersion` and the current fee/minimum;
existing business Realtime invalidations prompt consumers to refresh those values.

A save sends **all four fields** plus `expectedVersion` from the owner's last
read. Contact is required; WhatsApp is nullable. Indian national, trunk-prefixed,
`91` and `+91` phone formats normalize to E.164; WhatsApp accepts mobiles only.
Money uses whole integer paise (fee 0–100,000; minimum 0–1,000,000).
`restaurantAmountPaise(text, field)` parses rupees without rounding; malformed or
more-than-two-decimal values are refused. `RestaurantSettingsValidationError`
extends `ServiceError` with `code: INVALID_SETTINGS` and field-specific `fields`.

The save is bound to its initiating owner/session. `SETTINGS_CHANGED` requires
refreshing and reviewing the current settings; do not retry automatically with a
new version. `ADMIN_REQUIRED` means access/session no longer permits the write.
A failed or missing confirmation is not success: refresh to establish the stored
values before retrying. Reads may return a null contact until trusted setup or
the first valid owner save; saving requires a contact. Sample numbers are never
seeded by this change.

The API RPC is an invoker wrapper over a private-schema definer, with an active
session and locked current membership check. It can update only these four
columns, and uses the same business-row lock as checkout. Every settings update
advances the version, including a no-op save or trusted administrative edit;
open/closed changes do not. Clients gain no direct business UPDATE privileges.
Checkout retains its accepted-pricing/idempotency protocol; placed orders retain
their fee and total snapshots.

This is a backend/services slice. Restaurant-details screens and Help contact
wiring remain follow-up work; issue #60 must remain open. No remote project is
linked or deployed. At #131's baseline cutover, fold the settings migration into
the unapplied baseline and retain `tests/database/restaurant-settings.sql` plus
the sourced race suite for **both** PostGIS layouts. The tests use disposable
local databases and never contact a hosted project.

# Customer notification feed (#55 backend)

Customer services expose `listNotifications({ limit?, cursor? })`,
`markNotificationRead(id)`, `markAllNotificationsRead()` and
`getUnreadNotificationCount()`. Every call uses the configured restaurant and a
verified signed-in customer, and fences results on sign-out, identity change and
disposal. Admin-audience calls fail with `CUSTOMER_REQUIRED`; the database also
denies owners of the target restaurant, including dual-role identities.

Pages contain `notifications` and `nextCursor`, ordered newest first by timestamp
and UUID. The server reads one lookahead row; the service returns at most `limit`
(default 20, maximum 100). Pass the raw `createdAtISO`/`id` cursor back unchanged:
JavaScript Date conversion discards microseconds. Each notification exposes only
`id`, restaurant slug `businessId`, `orderId`, `eventStatus`, `title`, `body`,
`readAtISO` and `createdAtISO`; it contains no actor or owner data. All six order
statuses are supported. Reads/counts cover the last 30 days; listing does not
change read state. Mark-one returns false for missing/inaccessible/expired rows;
otherwise it returns true, including retries. Mark-all returns the number newly
read. Only `read_at` is client-writable; its timestamp is assigned by the server
and cannot be cleared or changed after it is set.

Malformed input uses `INVALID_NOTIFICATION_QUERY`; malformed server data uses
`INVALID_RESPONSE`. RPC denial uses `NOTIFICATION_ACCESS_DENIED`, and other RPC
or transport failures use `NOTIFICATION_REQUEST_FAILED`. Existing
`SIGN_IN_REQUIRED`, `SESSION_CHANGED`, `DISPOSED` and `DEMO_MODE` codes also apply.
There are no feed Realtime subscriptions. The trusted cleanup functions and later
lifecycle callers are described in `docs/RELEASE.md`; no scheduling is configured.

# Owner name self-service (#53 backend)

`getOwnerProfile()` is an admin-audience read of the current restaurant membership
and verified Auth user. It returns `{ displayName, phone }`. Phone is read-only,
comes only from Auth, and remains null when absent/empty; no email or restaurant
number is substituted. Both digit-only and leading-plus Auth phone forms are
preserved. Existing `getOwnerDisplayName()` screen callers remain compatible.

`setOwnerDisplayName(displayName)` returns the confirmed saved name. It sends only
`p_business_slug` and `p_display_name`, never a target user, phone, role or other
membership fields. Read/save operations bind to the initiating user and session;
a replacement login (even for the same user) or disposal rejects the result.
Matching-session token refresh is accepted, and the write pins that session's token.

`validateOwnerDisplayName(value)` mirrors the existing membership constraint:
already trimmed ASCII spaces, 1–120 Unicode code points, no prohibited controls,
invisible spacing or bidi characters. ZWJ/ZWNJ remain valid for Indic names.
It never strips disallowed characters to make a rejected name valid.
`INVALID_OWNER_NAME` identifies bad input. Lost owner access uses `ADMIN_REQUIRED`,
missing login uses `SIGN_IN_REQUIRED`, identity/session changes use
`SESSION_CHANGED`, malformed confirmations use `INVALID_RESPONSE`, and transport
failures use `OWNER_PROFILE_REQUEST_FAILED` / `OWNER_NAME_SAVE_FAILED`.

The public RPC is an invoker wrapper over a private definer with an empty search
path, active-session checks and a locked caller membership. Clients gain no direct
membership writes. Only the selected membership's display name changes. Existing
history snapshots retain the old name; subsequent steps snapshot the new name.
No Settings screen, phone/Auth writes, remote database operation or new migration
is included. Keep #53 open for its remaining screen and native-device acceptance.

## Phone-code login (#50)

`auth.requestCode(phone, captchaToken?, { createAccount? })` (customers; `createAccount: false` never creates a user and resolves like a sent code when Auth refuses an unknown number (422 `otp_disabled` "Signups not allowed for otp", `signup_disabled`, or 404 `user_not_found`) and when Auth answers a known number's resend cooldown (429 `over_sms_send_rate_limit`, "only request this after N seconds"), so neither shows whether the number has an account; every other failure keeps its normal mapping, #51) and `auth.requestOwnerCode(phone, captchaToken?)` (owners, through the
`request-owner-code` Edge Function) send a code; `auth.verifyCode(phone, code)` verifies it (`verifyOtp`, type `sms`). Failures are
`OtpError` (a `ServiceError`) with a fixed message and `code` exactly one of `WRONG_OR_EXPIRED_CODE`, `RESEND_COOLDOWN` (the wait
Auth states is `error.cause.retryAfterSeconds`), `NOT_ON_WHATSAPP` (customers only), `RATE_LIMITED` and `GENERIC` (which also covers a
failed CAPTCHA and a malformed number). The owner request
resolves identically for owners and non-owners and cannot report delivery. In the owners' app `verifyCode` keeps a session only for an
admin member of that restaurant; any other number fails as `WRONG_OR_EXPIRED_CODE`. An owner who requests again within 30 seconds is consumed silently by the server, so the owners' screen must enforce its own 30 s cooldown.
The owners' `verifyCode` verifies on a throwaway client and moves the session to the real client only for an admin member, so a
non-owner never reaches its storage or auth events. The email and password functions remain until the screens switch.

## Owner management (#59, slice C2)

`listOwners(slug)`, `listOwnerEvents(slug, limit = 50)`, `addOwner(slug, phone, name)` and `removeOwner(slug, userId)` are owners'-app methods (admin audience). `slug` must be the restaurant the service was created for (`BUSINESS_MISMATCH` otherwise); each call pins the signed-in owner's token and delivers nothing if the session changed. `addOwner` calls the `add-owner` Edge Function and resolves with nothing (no user id or phone comes back); it is safe to retry. Names are trimmed of spaces and limited to 120 characters.

Every failure is an `OwnerMembershipError` whose `code` is an `OwnerMembershipCode` and whose `retryable` flag is true for `RATE_LIMITED`, `NETWORK` and `UNAVAILABLE` only. Codes: `OWNER_ACCESS_REQUIRED`, `SIGN_IN_REQUIRED` (also for `INVALID_SESSION` and an expired token), `INVALID_TARGET`, `INVALID_PHONE`, `INVALID_DISPLAY_NAME`, `INVALID_REQUEST`, `CANNOT_REMOVE_SELF`, `LAST_USABLE_OWNER`, `ALREADY_OWNER`, `TARGET_PENDING_DELETION`, `TARGET_NOT_OWNER`, `TARGET_NOT_FOUND`, `RATE_LIMITED`, `NETWORK`, `UNAVAILABLE`, `INVALID_RESPONSE`. Messages are fixed owner-facing text; server messages are never shown. Wrong audience uses `ADMIN_REQUIRED`; a session change or disposal uses `SESSION_CHANGED` or `DISPOSED`.

`checkOrderBudget(phone)` and `resetOrderBudget(phone)` (#216) are owners'-app methods (admin audience, this restaurant only). They send a +91 phone to `owner_check_order_budget` / `owner_reset_order_budget` with the pinned owner token and resolve with `{ phoneLast4, used, limit, windowResetsAt }`, or `null` when no customer of this restaurant has that number (an unknown number and another restaurant's customer look the same). Failures are `OrderBudgetError` (`OWNER_ACCESS_REQUIRED`, `SIGN_IN_REQUIRED`, `INVALID_PHONE`, `RATE_LIMITED`, `NETWORK`, `UNAVAILABLE`, `INVALID_RESPONSE`) with fixed wording; `retryable` is true for `RATE_LIMITED`, `NETWORK` and `UNAVAILABLE`.
