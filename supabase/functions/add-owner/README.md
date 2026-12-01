An owner adds another owner to their restaurant (#59, slice C2). The owners' app calls it through `packages/services` (`addOwner`).

Request: `POST` with the owner's own session token (`Authorization: Bearer <access token>`) and JSON `{ "slug", "phone", "name" }`. Response: `{ "ok": true }` and nothing else (no user id, no phone), or `{ "ok": false, "error": "<code>" }`.

Authentication: `verify_jwt` is off in `supabase/config.toml` only so that the browser's CORS preflight (which carries no token) can reach the handler. A request without a bearer token is refused with 401 before any work, and `prepare_add_owner` runs with the caller's token, so PostgREST verifies the JWT and the database checks the active session and the owner's membership. The actor id given to `complete_add_owner` comes from `prepare_add_owner` (the caller's `auth.uid()`), never from the request.

Flow:

1. Validate the name (trimmed spaces, 1 to 120 code points, no control or invisible characters, no lone surrogates). A bad name stops here, before any Auth call, so it cannot leave an orphan Auth user.
2. `prepare_add_owner(slug, phone)` as the caller: owner check, phone normalised to `+91XXXXXXXXXX`, already-owner check, and the per-owner and per-restaurant hourly limits.
3. Service role: create the Auth user with `phone_confirm: true` (so the owner can sign in with a code). If the phone is already registered, find that user (the admin API has no phone filter, so it pages through users, 1000 a page, at most 50 pages; looked up twice to cover a just-created race) and re-use it.
4. `complete_add_owner(slug, actor, user, name)` as the service role: re-checks under locks, refuses a target pending deletion, inserts the membership and the audit row. It is idempotent: an existing owner is left unchanged.

Error codes (HTTP status): `unauthorized` (401), `invalid_request`, `invalid_phone`, `invalid_display_name` (400), `owner_access_required` (403), `target_not_found` (404), `already_owner`, `target_pending_deletion` (409), `rate_limited` (429), `method_not_allowed` (405), `unavailable` (503, for any outage or unexpected database answer). Server messages are never echoed. Logs are fixed strings only: no phone, id, name or token.

**Orphan Auth users (decision):** if step 4 fails after step 3 created a user, the function leaves that user in place and does not try to delete it. The user cannot be proven unused without a racing window (another owner may add the same number a moment later, and deleting the Auth user would cascade-delete that membership), and an unused phone-confirmed user is harmless: a retry of the same number re-uses it. See docs/RELEASE.md, "Owner management".

Tests: `deno test supabase/functions/add-owner/add_owner_test.ts` and `deno check supabase/functions/add-owner/index.ts` (the `dispatcher` CI job runs both).
