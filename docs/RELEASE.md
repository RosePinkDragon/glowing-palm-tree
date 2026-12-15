# Release setup

This repository does not create provider projects, configure credentials, or deploy the apps. Never commit private credentials or send them in chat. Public client configuration can be entered in Vercel's environment settings. Complete and verify the provider and launch steps below before accepting real orders.

## Web launch runbook (owner)

This is the ordered checklist for a web launch on your own Supabase project and Vercel. Work top to bottom; later steps depend on earlier ones. Agents never deploy, link a Supabase project or run `npm run supabase:config-push -- --db --project-ref <project-ref>`: you run the commands below from a trusted machine. See [Native release](#native-release) for the separate native launch. Anything marked **confirm in dashboard** is not defined by this repository.

Before you start: the customer and owners' WhatsApp sign-in screens (#50 slices B and C) are on `main`; deploy from a `main` commit that includes them, because the apps cannot sign in without them.

Bootstrap hosted Auth in the dashboard before running either promotion command. Set `SUPABASE_PROJECT_REF` and `SUPABASE_ACCESS_TOKEN` in the environment on a trusted machine. For config promotion, also set `SUPABASE_AUTH_CAPTCHA_SECRET` and `SUPABASE_AUTH_HOOK_SEND_SMS_SECRET` to the real dashboard secrets. The wrapper derives the Send SMS URL from the checked project ref. App CI checks the committed configuration without credentials. Local fixtures are in the [appendix](#appendix-local-development-fixtures-212).

### 1. Create the Supabase project and push the database

Wait for #368 to finish and confirm the migration policy is frozen on `main` before starting this step.

1. In the Supabase dashboard create a new, empty project. Note the project ref, the Project URL (**Connect**) and the publishable (or legacy `anon`) key (**Project Settings → API Keys**). Never use or expose the service-role key in Vercel.
2. From a trusted machine: `supabase login`, then `supabase link --project-ref <project-ref>`. Check the printed ref is the new project and not another one (the two `dukan-dar` projects are unrelated Prisma databases and must never be linked).
3. Set up the hosted Auth settings in step 4 before the migration preflight. Deploy the Send SMS function in step 2 before enabling its hook. Then run `npm run supabase:config-push -- --db --project-ref <project-ref>`. On an empty project this applies the reviewed migration history from `main`, starting with the recorded baseline. Do not use `supabase/seed.sql`; it is demonstration data. Unverified CLI behavior: the CLI may complain that `SUPABASE_AUTH_CAPTCHA_SECRET` (or another `env()` value in `supabase/config.toml`) is not set; if so, export a placeholder value for that one command only. `db push` and `functions deploy` do not push Auth config.
4. Create the two businesses and set kitchen points and the 12 km delivery radius with the SQL in [Supabase and launch data](#supabase-and-launch-data), step 5. `order_prefix` cannot be changed afterwards. Leave `ordering_enabled` false until the staging checks in step 9 pass, then enable ordering per business (**confirm in dashboard** or SQL editor; this is the existing owner setting).
5. Migrations are now forward-only. Add any later schema change as a new timestamped file under the [migration policy](#migration-policy).

### 2. Deploy the Edge Functions

From the same linked machine (if the CLI complains about a missing `env()` value such as `SUPABASE_AUTH_CAPTCHA_SECRET`, export a placeholder for the command only; unverified CLI behavior, and `functions deploy` does not push Auth config):

```
supabase functions deploy request-owner-code
supabase functions deploy send-sms-hook
supabase functions deploy change-phone
supabase functions deploy menu-photos --use-docker
```

For login, deploy `request-owner-code` and `send-sms-hook`. For phone change, apply the #45 database migration first, deploy the updated `send-sms-hook` second, and deploy `change-phone` third. Complete the phone confirmation and purge checks in steps 5a and 8 before exposing the flow. `menu-photos` is required because owners use it to upload dish photos (`packages/services`); run `deno install --frozen` in `supabase/functions/menu-photos` first as its README describes, then deploy it with Docker bundling: Docker must be running, because API-only bundling drops the static `magick.wasm` (`static_files` in `supabase/config.toml`) and the function would fail. The flag is `--use-docker` (check `supabase functions deploy --help` for the Docker bundling flag on your CLI version). `dispatch-notifications` is not part of the web launch (step 5). Their `verify_jwt = false` settings come from `supabase/config.toml` and each function authenticates itself.

### 3. Secrets (names only)

Set from a trusted machine with `supabase secrets set --env-file <untracked file>`. Never commit the file, paste values in chat, or put them in Vercel.

| Secret | Function | Required |
| --- | --- | --- |
| `SEND_SMS_HOOK_SECRET` | `send-sms-hook` | Yes. Value comes from step 4 (`v1,whsec_...`); set it in the same sitting as enabling the hook |
| `MSG91_AUTH_KEY` | `send-sms-hook` | Yes |
| `MSG91_WHATSAPP_NUMBER` | `send-sms-hook` | Yes |
| `MSG91_TEMPLATE_NAME` | `send-sms-hook` | Yes |
| `MSG91_TEMPLATE_NAMESPACE` | `send-sms-hook` | Yes |
| `MSG91_TEMPLATE_LANGUAGE` | `send-sms-hook` | Optional, default `en` |
| `TURNSTILE_SECRET_KEY` | `request-owner-code` | Yes; without it every owner code request gets a 503 |
| `OWNER_CODE_RESPONSE_MS` | `request-owner-code` | Optional, default 2000 |
| `OWNER_CODE_CAPTCHA` | `request-owner-code` | Never on hosted; local development only |

Not part of the web launch (native push is tracked in #54): the Firebase secrets `FCM_SERVICE_ACCOUNT` and `NOTIFICATION_DISPATCH_SECRET` for `dispatch-notifications`. Do not set them for this launch.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are read by the functions too; the platform supplies them to deployed functions (**confirm in dashboard** under Edge Functions → Secrets). The provider accounts (Meta business verification, MSG91 WhatsApp authentication template with copy-code button, Cloudflare Turnstile widget for the four production domains) take days; see [WhatsApp provider setup](#provider-setup-do-first-approvals-take-days).

### 4. Hosted Auth settings (dashboard only)

1. Authentication → Hooks → **Send SMS**: use `https://<project-ref>.supabase.co/functions/v1/send-sms-hook`, generate the secret and store it as `SEND_SMS_HOOK_SECRET` immediately; enable the hook in that same sitting.
2. Authentication → Providers → **Phone**: enable and require phone confirmations (automatic phone confirmation off); SMS OTP expiry **600** seconds, length 6, resend interval (`max_frequency`) **30** seconds. Keep the project SMS rate limit modest. Then Authentication → Sign In / Providers → **Email**: turn it **off** (and keep **Phone** on); `config.toml` sets `[auth.email] enable_signup = false` and `npm run check:hosted-auth:live` fails if the email provider is on.
3. Authentication → Bot and Abuse Protection: enable CAPTCHA with **Turnstile** and the secret, at the same time as setting `EXPO_PUBLIC_TURNSTILE_SITE_KEY` in all four Vercel projects (step 7). If only one side is set, every login-code request fails.
4. Authentication → URL Configuration: Site URL and the four exact production domain roots as Redirect URLs, no broad wildcards.

### 5. Push notifications: not part of the web launch

Not part of the web launch (native push is tracked in #54). Do not deploy `dispatch-notifications`, set its Firebase secrets or configure a scheduler for this launch. For later reference, the push setup is described in [Firebase, analytics, and notifications](#firebase-analytics-and-notifications): deploy `dispatch-notifications`, set `FCM_SERVICE_ACCOUNT` and `NOTIFICATION_DISPATCH_SECRET`, and configure a trusted scheduler (**confirm in dashboard**; none is provided by this repository).

### 6. Production owner accounts

Create each owner with a phone number (Authentication → Users → Add user with the phone, confirmed; or `auth.admin.createUser({ phone: '+91XXXXXXXXXX', phone_confirm: true })` from a trusted machine), then add the membership in the SQL editor. Use the real numbers only there; never in the repository.

```sql
insert into public.business_memberships (business_id, user_id, role, display_name)
select b.id, u.id, 'admin', 'Owner' from public.businesses b, auth.users u
where b.slug = 'ammu-sammu' and u.phone = '<digits with country code, no plus>';
```

Repeat with `b.slug = 'kokani-dine-inn'` for the other business.

### 7. Four Vercel projects

Import the repository four times with the Vercel GitHub integration (no deploy token needed). Each project takes the settings below; the commands come from each app's `vercel.json`, so confirm they appear in the project and do not override them.

| Vercel project | Root Directory | Build command (from `vercel.json`) | Rewrites |
| --- | --- | --- | --- |
| Ammu Sammu customer | `apps/ammu-sammu-customer` | `cd ../.. && npm run build:web --workspace ammu-sammu-customer` | `/cart`, `/orders`, `/orders/:id`, `/account`, `/login`, `/addresses`, `/help`, `/privacy`, `/terms` to `/index.html` |
| Ammu Sammu admin | `apps/ammu-sammu-admin` | `cd ../.. && npm run build:web --workspace ammu-sammu-admin` | none (root page) |
| Kokani Dine Inn customer | `apps/kokani-dine-inn-customer` | `cd ../.. && npm run build:web --workspace kokani-dine-inn-customer` | same as the Ammu customer app |
| Kokani Dine Inn admin | `apps/kokani-dine-inn-admin` | `cd ../.. && npm run build:web --workspace kokani-dine-inn-admin` | none (root page) |

For all four: Framework Preset **Other**, Node.js **24.x**, Production Branch `main`, install command `cd ../.. && npm ci`, output directory `dist/web`, and **Include source files outside of the Root Directory in the Build Step** enabled. The rewrites and the `Cache-Control: public, max-age=0, must-revalidate` header for `/firebase-messaging-worker.js` already live in the `vercel.json` files; add nothing in the dashboard.

Environment variables (Production; public values only, the same for all four unless noted):

| Variable | Value |
| --- | --- |
| `EXPO_PUBLIC_SUPABASE_URL` | Project URL from step 1 |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Publishable key from step 1 |
| `EXPO_PUBLIC_TURNSTILE_SITE_KEY` | Turnstile site key. Must be set in all four Vercel projects and Supabase Auth CAPTCHA (Turnstile) enabled together, at the same time. If only one side is set, every login-code request fails |
| `EXPO_PUBLIC_FIREBASE_API_KEY`, `_PROJECT_ID`, `_MESSAGING_SENDER_ID`, `_APP_ID`, `_MEASUREMENT_ID`, `_ANALYTICS_STREAM_VERIFIED` | Part of the web launch (step 7a): each app uses its own Firebase web app config. Set `_ANALYTICS_STREAM_VERIFIED=true` only after Enhanced Measurement is confirmed off for that app's stream; until then analytics stays unavailable |
| `EXPO_PUBLIC_FIREBASE_VAPID_KEY` | Not part of the web launch (step 5); leave unset |
| `EXPO_PUBLIC_SENTRY_DSN`, `EXPO_PUBLIC_SENTRY_RELEASE` | Error reports (step 7b). Leave the DSN unset to switch error reports off. `_RELEASE` is optional, for example a short commit id |
| `EXPO_PUBLIC_WEB_BASE_PATH` | Leave blank (or `/`) |

`EXPO_PUBLIC_EAS_PROJECT_ID` is not used for web. Variables are baked in at build time, so redeploy after changing any. Add each project's production domain to the Supabase redirect URLs (step 4) and to the Turnstile widget. You trigger the deploys; agents do not.

### 7a. Firebase analytics (part of the web launch)

Usage analytics (Google Analytics through Firebase) starts when a signed-in user switches on **Usage analytics**. The separate **Crash reports** setting controls Sentry (step 7b). Both settings are off by default. Push notifications, the VAPID key and `dispatch-notifications` stay out of the launch (step 5).

1. In the Firebase console create one project and register four web apps, one per Vercel project (**Project settings → General → Your apps**). Copy each web app's public config into that Vercel project: `EXPO_PUBLIC_FIREBASE_API_KEY`, `_PROJECT_ID`, `_MESSAGING_SENDER_ID`, `_APP_ID`, and `_MEASUREMENT_ID` (the measurement ID is in the same config once Google Analytics is linked to the project). Firebase client config is public.
2. Enhanced Measurement verification: for each web app open Google Analytics → Admin → Data streams → the web stream and turn **Enhanced Measurement** off, including every automatically collected option. Check that it is off for the actual stream of each of the four apps, and only then set `EXPO_PUBLIC_FIREBASE_ANALYTICS_STREAM_VERIFIED=true` in that app's Vercel project. The code cannot see this console setting; leave the flag `false` until you have verified it.
3. Redeploy each project (variables are baked in at build time). On a deployed domain, sign in, switch on **Usage analytics** in Account (customers) or Settings (owners) and use the app. Analytics events `menu_view`, `ordering_started` and `order_completed` carry brand and audience as their app-supplied fields. Confirm them in Google Analytics → Admin → DebugView or Reports → Realtime.
4. Each choice applies per signed-in account on the current device. The two choices are stored under a new versioned key (`market:preferences:v2:<slug>:<audience>:<uid>`). On first read with no v2 record, a saved choice from the former combined switch is read once from the old key and carried over to both new settings; after that the old key is never read again. A tab opened before the update and still running the combined switch writes only the old key, so it cannot turn anything on in the new settings. The remaining gap is withdrawal: switching consent off in such a stale tab writes only the old key and does not withdraw the new consent. After the update, refresh every open tab once so that withdrawals take effect. Delete account and leave restaurant remove both keys. Firebase Analytics and Firebase Cloud Messaging use Firebase installation IDs when their respective settings are enabled. Include those IDs and the consent paths in #195. Record the owner and legal review decision there on whether the app needs a server-side consent record with a timestamp and policy version.

### 7b. Sentry error reports (part of the web launch)

Sentry records uncaught errors, unhandled promise rejections and screens that fail to render, only for people who switched on **Crash reports** and only when a DSN is set. The app sends an allowlisted error class, generated bundle stack locations, the configured release and a fixed message. Known app codes include the code and use a reviewed template such as `Delivery unavailable for **** at ****.` Other errors use `Error details removed`.

1. In Sentry (free plan is enough) create one project with the **Browser JavaScript** platform. Copy its DSN (**Settings → Client Keys (DSN)**). A DSN is public client configuration.
2. Set `EXPO_PUBLIC_SENTRY_DSN` to that DSN in all four Vercel projects. Optionally set `EXPO_PUBLIC_SENTRY_RELEASE` (for example a short commit id) so errors can be tied to a deploy.
3. In the Sentry project settings turn on **Data Scrubbing** and **Use Default Scrubbers** under **Settings → Security & Privacy**. Enable **Prevent Storing of IP Addresses** if the plan supports it and record the project setting in the release evidence.
4. Redeploy, switch on **Crash reports** on a deployed domain, and trigger a test error containing a synthetic name and address. Confirm the event has stack locations and the expected fixed message, with zero synthetic values in the event. Verify IP storage on that test event and record the result with the project setting.
5. Withdrawal: switching the setting off closes the Sentry client; no further reports are sent.

Locally, run `TELEMETRY_BRAND=ammu-sammu node scripts/check-telemetry-privacy.mjs --negative-control` and repeat with `TELEMETRY_BRAND=kokani-dine-inn`. Each command builds a customer export with synthetic provider configuration. Set `TELEMETRY_WEB_ROOT=apps/<brand>-customer/dist/web` to reuse that same fixture export. The ordinary CI web builds have different provider settings. Set `TELEMETRY_GTAG_DIR` to a directory containing local `gtag.js` and `destination.js` copies for test measurement ID `G-FIXTURE247` to reuse the same Google scripts across runs. With the directory unset, the script downloads the public copies before opening the intercepted browser.

### 7c. Where to watch server-side speed and errors (Supabase)

Use these Supabase dashboard views for server-side timing and errors:

- **Reports** (left menu): the **API** report shows request volume, response times and error rates for REST and Auth; the **Database** report shows load and slow queries; **Edge Functions** reports invocations, errors and execution time for `request-owner-code`, `send-sms-hook`, `change-phone`, and `menu-photos`.
- **Logs** (left menu): **API Gateway** and **Postgres** logs for failing requests (filter on status 4xx/5xx), **Edge Functions** logs per function (**Edge Functions → the function → Logs**) for what a function printed, and **Auth** logs for sign-in problems.

Report names can differ by plan and dashboard version (**confirm in dashboard**). Check them on launch day after the first real orders.

### 7d. App-controlled performance collector (#339)

The `performance-collector` Edge Function accepts an anonymous JSON POST with exactly
`version` (1), `brand` (`ammu-sammu` or `kokani-dine-inn`), `audience` (`customer` or
`admin`), `browserFamily` (`chromium`, `firefox`, `safari` or `other`), `browserMajor`
(an integer from 1 to 999 or null, always null for `other`), and `samples`. Each sample
has exactly `metric` (`app_start`, `menu_load` or `checkout_submit`), `bucket` (an index
from 0 to 4), and a positive integer `count`. The bucket boundaries, in milliseconds,
are [0, 100), [100, 300), [300, 1000), [1000, 3000) and [3000, ∞). A request is capped at
4,096 body bytes, 20 entries and 100 observations in total. Unknown fields fail validation,
including user and order IDs, raw URLs, screen size, timezone and raw User-Agent.

The function admits up to 12 valid batches per IPv4 address or IPv6 /64 per
fixed UTC 15-minute window. IPv4-mapped IPv6 addresses share the IPv4 budget.
CORS deliberately permits any origin for this anonymous endpoint. Preflight
allows the `Content-Type` header, and POST bodies must be JSON. Rate limiting
applies to browser and non-browser callers.

Before enabling intake, verify on the hosted ingress that Cloudflare overwrites
`cf-connecting-ip` and that no alternate route can bypass that ingress. The
function refuses ingestion when the trusted address is missing. Record the
verification in the launch checklist. [Hosted ingress check #295](https://github.com/RosePinkDragon/glowing-palm-tree/issues/295)

Set `PERFORMANCE_RATE_LIMIT_SECRET` in the target Supabase project's Edge Function
Secrets settings only after the ingress and cleanup gates pass. Generate a dedicated
random value from at least 32 bytes of entropy, for example with
`openssl rand -hex 32`. Store it in the project secret manager and keep it out of app
configuration, repository files and logs. Rotate it on suspected disclosure or
during an environment or ownership change that requires credential rotation.
Rotation changes the rate keys, so plan routine rotation for a quiet window because
active budgets reset. The function sends only the validated batch and the keyed
network digest to Postgres. The digest lives in a separate rate-limit table.

The detail table stores the UTC receipt hour and validated fields. Each accepted
batch also updates UTC daily histogram counts by brand, audience, metric and
bucket. The response acknowledges admission after the database transaction.
Resubmitting a previously accepted batch counts it again.

Set up the hourly cleanup using the project's trusted scheduler. With pg_cron
enabled, run this in the dashboard SQL editor as the project database owner:

```sql
select cron.schedule('purge-performance-samples', '53 * * * *',
  $$select public.purge_performance_samples()$$);

select runs.end_time
from cron.job_run_details as runs
join cron.job as job using (jobid)
where job.jobname = 'purge-performance-samples' and runs.status = 'succeeded'
order by runs.end_time desc
limit 1;
```

If the query returns no rows, wait for the next `:53` run and re-run the check.
To exercise cleanup immediately, run `select public.purge_performance_samples();`
once, then re-run the check after the scheduled job. The cron history records the
scheduled run separately.

**Do not enable intake until `cron.job_run_details` shows a successful run of
`purge-performance-samples`.** The job deletes details once their entire UTC
receipt hour is at least 14 days old, and removes rate-limit keys after a
one-window grace period. Daily counts are retained. Monitor recent job results
and the oldest receipt hour in `performance_private.samples`. The same
service-role RPC can be invoked manually to recover from a failure. Local database
tests exercise the expiry boundary with synthetic rows and check that retained
counts survive. Run `tests/database/run.sh` against its disposable local containers,
`deno test --node-modules-dir=none supabase/functions/performance-collector/handler_test.ts`, and
`deno check --node-modules-dir=none supabase/functions/performance-collector/index.ts`.

Before rollout, confirm which ingress, Edge Function, API and database logs (and
log drains) retain IP, User-Agent, Referer, request URLs, headers or request bodies.
Record who can access those logs, retention by plan and destination, what can be
disabled or redacted, and how deletion and processor disclosures apply. Check with
synthetic traffic on the intended platform before enabling telemetry. Application
table retention does not configure platform logging. [Privacy review #195](https://github.com/RosePinkDragon/glowing-palm-tree/issues/195)

The web client is inert by default. Enable
`EXPO_PUBLIC_PERFORMANCE_COLLECTOR_ENABLED=true` only after the hosted ingress,
secret and scheduled cleanup checks above. Before enabling it, align the Usage
analytics disclosure with app-owned timing collection and record in #195 whether
existing Google Analytics choices require renewed consent. The client then follows the signed-in user's **Usage analytics** choice. It
times menu reads and checkout submissions that begin and finish during the same
consent period, including failed operations. Timings are grouped into the
collector's fixed buckets. The payload contains the schema version, brand,
audience, browser family and major version, metric, bucket and count. The client uses an anonymous POST
with an omitted referrer. The endpoint is derived from the origin of
`EXPO_PUBLIC_SUPABASE_URL`. If you use a custom Supabase domain, add that origin to
`connect-src` in each app's `vercel.json`. Native builds leave collection off.

The browser keeps at most one pending batch and one send or retry in memory.
It flushes a pending batch after one minute, drops excess observations when
that batch is full, and gives each request five seconds. A 429, a server error
or a network failure can schedule retries after fixed delays of 30 seconds and
then 60 seconds. The client does not read `Retry-After` and the collector does not
send it. There is intentionally no `pagehide` handler or `sendBeacon` flush.
Sessions that end before the first flush at about 60 seconds report no samples.
Withdrawal clears the batches and timers and aborts the active request. A new
grant begins with an empty queue. The client checks the locally saved consent
revision before observing or sending, so another tab's withdrawal and renewed
grant invalidate the old batch even before its storage event is handled. A
request already accepted by the collector may still contribute to its counts.

Local tests use synthetic fixtures and a fake clock to verify the exact wire
schema and caps, zero collection before consent, cancellation of pending sends
and retries, rejection of late callbacks after withdrawal and renewed consent,
and bounded handling of unavailable intake. The database suite checks that a
batched histogram produces the expected daily counts and that the detail rows
expire. The two brand telemetry journeys in `scripts/check-telemetry-privacy.mjs`
intercept the collector to check zero requests before opt-in and a consented
checkout histogram. Their withdrawal check is a negative test for additional
requests after opt-out. The client unit tests exercise withdrawal with a queued
batch and with a request in flight. Run `npm test --workspace @market/notifications` for those tests.

Hosted behavior is unverified. Before rollout, use a synthetic account and
intercept collector requests from each configured web app. Confirm zero requests
with the flag off, with **Usage analytics** off, and with only **Crash reports**
on. While opted in, trigger a menu read or synthetic checkout and inspect the
POST after one minute. Check that the body matches the shared schema and caps
and that the request carries zero account credentials or page referrer. Check
for zero user IDs, order IDs, URLs, screen size or timezone in the body.
Withdraw first with a pending batch and then with a delayed response or pending
retry. Verify that no old observations send after withdrawal or renewed
consent. Record the results in the owner launch checklist. [Hosted verification #295](https://github.com/RosePinkDragon/glowing-palm-tree/issues/295)

- [ ] Confirm the hosted ingress overwrites `cf-connecting-ip` and every route to
  the function passes through that ingress.
- [ ] Record the first successful scheduled `purge-performance-samples` run from
  `cron.job_run_details` before enabling intake.
- [ ] With the rollout gates met, confirm one real opted-in web request reaches
  the hosted collector and returns `204`.

### 8. Purges (retention)

The following purge functions are callable by `service_role` (and by `postgres` in the SQL editor):

- `public.purge_expired_owner_login_attempts()` removes `owner_login_attempts` rows older than 90 days.
- `public.purge_expired_customer_phone_change_attempts()` removes all phone-change attempts older than two hours, including accounts that never return. Schedule it hourly before enabling phone change.

The customer notification feed purge was dropped with the feed (#306, see [Dropped: customer notification feed](#dropped-customer-notification-feed-306)). If you scheduled a `purge-customer-notifications` pg_cron job on a project, remove it with `select cron.unschedule('purge-customer-notifications');` before applying that migration.

Account deletion (#51) adds a separate trusted purge: `public.purge_deleted_customer_order_snapshots()` blanks customer details on orders of deleted accounts once the retention period (a setting, default 365 days) has passed. It also replaces the order's stored checkout request data (`idempotency_key` = the order id, `request_hash` = `purged:<order id>`; both columns are NOT NULL), per migration `20261201160000_purge_order_request_data.sql` (now folded into the baseline, #368). Its schedule and setting are in [Customer account deletion](#customer-account-deletion-51-slice-1-database-and-services).

To use pg_cron, enable it in Database → Extensions or Integrations and **confirm in dashboard** that jobs run as `postgres`:

```sql
create extension if not exists pg_cron;
select cron.schedule('purge-owner-login-attempts', '17 3 * * *', $$select public.purge_expired_owner_login_attempts()$$);
select cron.schedule('purge-customer-phone-change-attempts', '7 * * * *', $$select public.purge_expired_customer_phone_change_attempts()$$);
```

Manual fallback for owner login attempts, run now and then (monthly is plenty) in the SQL editor. Schedule the phone-change purge hourly using pg_cron or another trusted scheduler.

```sql
select public.purge_expired_owner_login_attempts();
```

Each purge returns the number of rows removed.

After scheduling, confirm each job is active and its latest run succeeded. Record the date and result in the release evidence. If using the manual fallback, record each manual run instead.

```sql
select distinct on (job.jobname) job.jobname, job.active, run.status, run.end_time
from cron.job job
left join cron.job_run_details run on run.jobid = job.jobid
where job.jobname in ('purge-owner-login-attempts')
order by job.jobname, run.start_time desc nulls last;
```

### 9. Post-deploy staging checks

Do these on the deployed domains before enabling ordering for real customers. Use real numbers only on your own devices.

1. Request a code as a tester from a known network, then in the SQL editor run `select ip, outcome, created_at from public.owner_login_attempts order by created_at desc limit 5;`. The `ip` must be non-null and equal the tester's real public address. If it is null, record it as a launch follow-up (the per-IP limit is not running).
2. A customer code arrives on WhatsApp and logs in a new number.
3. An owner's number receives a code in the owners' app; a non-owner number sees the identical screen and no message appears in the MSG91 log.
4. A number that is not on WhatsApp gets the "could not deliver" error (customer only).
5. CAPTCHA works: with it on, a request without a valid token is refused and a normal one succeeds.
5a. Verify hosted Auth once on the authorized project in [#295](https://github.com/RosePinkDragon/glowing-palm-tree/issues/295). In the dashboard confirm that there are **no test OTP numbers**, **CAPTCHA is on** with the real Turnstile secret, and the Site URL and redirect URLs are the intended HTTPS production domains. Confirm that **Send SMS** is the only enabled Auth hook, points to `https://<project-ref>.supabase.co/functions/v1/send-sms-hook`, and has a secret matching the function's `SEND_SMS_HOOK_SECRET`. Use `npm run check:hosted-auth:live` for the read-only check and `npm run supabase:config-push -- --project-ref <project-ref>` for config promotion. Use the wrapper's `--db` variant for migrations. Record who checked, when, and the project ref in the owner evidence for #295, #64 and #15. Record secret presence only.

   **Owner launch checklist for phone change (#45).** Confirm in the authorized project that Phone confirmations are on and automatic phone confirmation is off. With automatic confirmation on, a direct `PUT /auth/v1/user {phone}` replaces the number immediately without a code, bypassing the application function and Send SMS hook. Record the dashboard setting and the live check result (`sms_autoconfirm: false`). On an authorized staging project with a synthetic customer, confirm that a direct update cannot change the stored phone before code verification. Check that ordinary OTP sign-in works with a pending change, and that the signed change-hook payload names the new recipient in `sms.phone` and sends only to that number. Record the result without copying a phone number, code, or signed hook payload.

   The Management API must return `sms_test_otp`, `security_captcha_enabled`, `security_captcha_provider`, `security_captcha_secret`, `site_url`, `uri_allow_list`, `hook_send_sms_uri`, and `hook_send_sms_secrets`, plus the integers `sms_otp_exp`, `sms_max_frequency` and `rate_limit_sms_sent` (null means unset), plus the booleans `sms_autoconfirm`, `external_email_enabled`, `external_phone_enabled`, and `disable_signup` (email and password login was removed in #50: `external_email_enabled` must be false, and null fails because the email provider defaults on; `disable_signup` must not be true and `external_phone_enabled` must not be false, so a new number can still create its account). It must also return `hook_<name>_enabled` for `send_sms`, `custom_access_token`, `mfa_verification_attempt`, `password_verification_attempt`, `send_email`, `before_user_created`, and `after_user_created`. Missing fields, wrong types, and unrecognized `hook_` fields block promotion. Null means unset. An unset test OTP setting is safe, and unset hook flags count as disabled. `sms_autoconfirm` must explicitly be false. The Site URL must be HTTPS, `sms_otp_exp` must be set and at most 600 seconds, `sms_max_frequency` must be set and at least 30 seconds, `rate_limit_sms_sent` may be unset but not above 30 per hour (the same rules apply to `otp_expiry`, `max_frequency` and `rate_limit.sms_sent` in config.toml), and CAPTCHA and Send SMS must be enabled and have their required settings present. Secret checks accept a nonempty redacted value. Confirm in #295 whether the API returns redacted or absent secret values for the authorized project, and verify the configured secrets match in the dashboard and function settings. Record field names and presence only.

6. Place an order end to end on each brand (Ammu Sammu and Kokani Dine Inn): sign in, add to cart, checkout inside the delivery area, see it in that brand's admin app, move it through the order statuses. Confirm an address outside 12 km is refused.
7. Inspect `/firebase-messaging-worker.js` on each domain for the revalidating `Cache-Control` header.
8. For each brand, an owner uploads a dish photo in the owners' app and it appears on the customer menu.
8a. Dish photo sizes (#310, #322). The `menu-photos` function re-encodes every upload to a 960 px `detail.webp` and a 320 px `card.webp` with orientation applied and metadata stripped. It stores no original. The `menu-images` bucket accepts WebP up to 1 MiB. Web and native owner apps shrink large photos to at most 1280 px and about 300 KB before upload to save time on weak networks. Small non-JPEG files can be sent unchanged. Native compression adds Expo Image Manipulator and requires a [full native build](#build-a-release-candidate) for Android and iOS. As a one-off check before launch, run this in the SQL editor on the production project. The query should return no rows.

   ```sql
   select name, (metadata->>'size')::int as bytes
   from storage.objects
   where bucket_id = 'menu-images'
     and (name !~ '/(card|detail)\.webp$' or (metadata->>'size')::int > 1048576);
   ```

   Any row is a photo that did not come through the function, for example one uploaded by hand during setup. Open that dish in the owners' app, choose **Replace photo** (or **Choose another photo**) and upload the photo again. The function re-encodes it and queues the old files for cleanup; then use **Retry photo cleanup** in the owner menu.
9. With both privacy settings and push off, confirm the browser sends zero Firebase Analytics or Sentry requests. Enable **Usage analytics** and complete a test checkout. Under the tightened CSP (#247), confirm in Network that a `/g/collect` hit sends successfully and check that the corresponding event appears in Google Analytics Realtime. Confirm a test error sends nothing to Sentry. Turn analytics off and confirm queued sends stop and the browser clears its `_ga` cookies. Enable **Crash reports**, send a test error and confirm Sentry receives it and Analytics receives no requests. Turn crash reports off and confirm no queued reports go out. Verify that checkout makes zero requests to `firebaselogging.googleapis.com` and `firebaselogging-pa.googleapis.com`.
9a. On each of the four deployed sites, open DevTools, enable **Preserve log** in Console and Network, and reload. Confirm the document CSP blocks direct requests to Google Tag Manager and the `google-tag-loader.js` worker response has its own CSP allowing only the public tag script fetch. If Google samples a diagnostic request in the page, confirm Network marks it as blocked. Investigate CSP violations that affect the checks below.
   - Sign in through Turnstile on both customer sites and both owner sites.
   - On each customer site, allow location at checkout and confirm the browser supplies a location. Check that menu photos load on the customer sites and dish photo previews load on the owner sites.
   - After opting in to **Usage analytics** and **Crash reports** on each site, confirm analytics and a test error send successfully. On deployments with web push enabled, also grant notification permission, confirm the worker registers and receive a test notification.
10. Then enable `ordering_enabled` for each business and report the live URLs only after this browser verification.

### 10. Rollback

- Web: in Vercel, promote the previous good deployment of the affected project (Deployments → previous → Promote / Instant Rollback; **confirm in dashboard**). Environment variable changes need a redeploy.
- Stop orders without rolling anything back by setting `ordering_enabled` (and `accepting_orders`) to false for the business.
- Database: forward-only. Never edit or reset the baseline or a database holding real data; fix problems with a new timestamped migration, applied with `npm run supabase:config-push -- --db --project-ref <project-ref>`.
- Login: if codes fail after a settings change, check the hook secret still matches `SEND_SMS_HOOK_SECRET`, CAPTCHA and site key agree, and the Auth logs; fix the setting rather than disabling protections.
- Secrets: rotate an exposed secret in its provider first, then re-set it with `supabase secrets set`.

## Reference: web, four Vercel projects

Connect the GitHub repository using the Vercel GitHub integration and import it four times, one project per row. Select a Vercel plan appropriate for the intended commercial use; review [Vercel's plan terms](https://vercel.com/pricing) before choosing. This setup uses the integration, so no `VERCEL_TOKEN` or GitHub Actions deployment secret is needed.

| Project / app | Root Directory |
| --- | --- |
| Ammu Sammu customer | `apps/ammu-sammu-customer` |
| Ammu Sammu admin | `apps/ammu-sammu-admin` |
| Kokani Dine Inn customer | `apps/kokani-dine-inn-customer` |
| Kokani Dine Inn admin | `apps/kokani-dine-inn-admin` |

For each import, set Framework Preset to **Other**, Node.js Version to **24.x**, Production Branch to `main`, and enable **Include source files outside of the Root Directory in the Build Step** in the Root Directory settings. The app's `vercel.json` supplies the install command `cd ../.. && npm ci`, build command `cd ../.. && npm run build:web --workspace <app>` (with that app's workspace name), and output directory `dist/web` relative to the app root. Confirm these settings in the project before deploying. Use a separate domain or Vercel project domain for each app; leave `EXPO_PUBLIC_WEB_BASE_PATH` blank or set it to `/`.

In each project's Settings → Environment Variables, set the public values from `.env.example` for the appropriate environment before building. Apply production values to Production; use a separate staging provider project and values for Preview where possible. Public variables are embedded in the exported client. Each app receives the same Supabase URL and publishable key for the intended environment and its own Firebase web app configuration. `EXPO_PUBLIC_EAS_PROJECT_ID` is for EAS, not required for a web deployment. Redeploy after changing build-time variables. The integration deploys `main` to production and can create preview deployments for branches and pull requests. Restrict previews and only allow trusted preview URLs in authentication settings.

The export places `firebase-messaging-worker.js` at the same-origin root. The configuration requires revalidation of this worker so updates can reach browsers. Keep the customer apps' route rewrites in `vercel.json` so direct navigation and reloads on `/cart`, `/orders`, `/orders/:id`, `/account`, and `/login` serve the exported app. The admin apps use the root page. After deployment, open each domain, verify its callback, and inspect the root worker response and its `Cache-Control` header. Report a live URL only after deployment and browser verification.

## GitHub branch protection

A repository administrator should open GitHub **Settings → Branches** (branch protection rules) or **Settings → Rules → Rulesets** and protect `main`: require pull requests, require passing checks (`Delivery policy`, `policy` and `ci`; `ci` is the one always-running App CI check that passes when jobs were skipped as unneeded and fails if any needed job failed, so the individual `quality`, `export`, `build`, `suites`, `postgis-rls` and `dispatcher` jobs need not be listed), require branches to be up to date before merging, and disallow force pushes. Select the intended check sources where available and consult [the repository workflow](WORKFLOW.md) for enforcement limits and review policy. These protections are account settings and are not established by this repository.

A formal GitHub approval requires a distinct eligible reviewer; agent review reports or PR comments are not GitHub approvals, and the PR author cannot approve their own PR. Arrange an eligible reviewer before requiring formal approval or CODEOWNERS review so the rule is workable.

## Supabase and launch data

1. Create one Supabase project for the intended environment. In the dashboard, use **Connect** for the Project URL and **Project Settings → API Keys** for the publishable key (the legacy `anon` key also works). Set `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_ANON_KEY` in all four Vercel projects. These are public client values; never expose the service-role key.
2. From a trusted machine, authenticate the Supabase CLI, link the intended project with `supabase link --project-ref <project-ref>`, review the target and migrations, then run `npm run supabase:config-push -- --db --project-ref <project-ref>`. On a fresh project this applies the baseline, which is split into six ordered parts (`supabase/migrations/20261117000000_baseline_extensions_and_types.sql` to `20261117000500_baseline_seed_data.sql`, #368), one transaction per file. It creates the schema and no data: no restaurant, menu, kitchen point or delivery area rows. Both businesses share this database; verify row-level security and cross-business isolation with appropriate accounts. `supabase/seed.sql` is demonstration data, not a production catalog or verified boundary; don't use it as launch data. Keep business and menu `is_demo` flags consistent with real, reviewed data. (If the CLI complains that `SUPABASE_AUTH_CAPTCHA_SECRET` or another `env()` value is missing, export a placeholder for that command only; unverified CLI behavior, and this command does not push Auth config.)
3. Configure **Supabase Auth** and its implemented sign-in method. In Authentication → URL Configuration, add the four exact production domain roots to Redirect URLs; add only current trusted preview roots if previews need authentication. A separate staging project is preferable for previews. Set the Site URL appropriately and verify sign-in and callback on each app. Avoid broad preview wildcards.
4. Through a trusted administrative database setup, create the appropriate `business_memberships` for authenticated admin users and verify each admin can access only their business. Do not distribute service credentials to clients.
5. Create the real launch restaurant rows, then confirm each business's delivery area before enabling ordering. A fresh project has no restaurant rows, so checkout fails closed until trusted setup supplies them. From a trusted administrative connection (the Supabase SQL editor runs as `postgres`), insert the minimal rows. Only `slug`, `name` and `order_prefix` have no default; `is_demo`, `ordering_enabled` and `accepting_orders` default to false and `id` is generated:

```sql
insert into public.businesses (slug, name, order_prefix, is_demo) values
  ('ammu-sammu', 'Ammu Sammu', 'AMS', false),
  ('kokani-dine-inn', 'Kokani Dine Inn', 'KDI', false);
-- Opening hours (#253), India time; 00:00 as the closing time is midnight. The migration sets these only for rows that
-- already exist when it runs, so on a fresh project run them after the insert above (owners edit them later).
update public.businesses set opens_at = time '11:00', closes_at = time '00:00' where slug = 'kokani-dine-inn' and opens_at is null;
update public.businesses set opens_at = time '09:00', closes_at = time '19:30' where slug = 'ammu-sammu' and opens_at is null;
```

**Warning: `order_prefix` is immutable.** It must match `^[A-Z][A-Z0-9]{1,9}$` (two to ten characters, an uppercase letter first, then uppercase letters or digits) and be unique. It becomes the start of every order number (for example `AMS-2026110001`), and a database trigger rejects any later change to it. Choose it once and carefully; the apps, tests and seed use `AMS` and `KDI`. Do not insert a row with a placeholder prefix. Also set contact phone numbers, delivery fee and minimum order through the owner settings or a trusted update, and leave `ordering_enabled` false until the delivery area below is set.

The owner's delivery decision (16 Nov 2026) is 12 km around each restaurant's kitchen point. After the rows exist, run this as a trusted role for each Khed restaurant (kitchen points supplied by the owner on 16 Nov 2026 from Google Maps pins; longitude first):

```sql
update public.businesses set kitchen_location = extensions.st_setsrid(extensions.st_makepoint(73.3944946, 17.7190154), 4326) where slug = 'ammu-sammu';
update public.businesses set kitchen_location = extensions.st_setsrid(extensions.st_makepoint(73.3988110, 17.7197215), 4326) where slug = 'kokani-dine-inn';
select public.set_delivery_radius('ammu-sammu', 12000, 'Owner decision 16 Nov 2026: deliver within 12 km of the kitchen');
select public.set_delivery_radius('kokani-dine-inn', 12000, 'Owner decision 16 Nov 2026: deliver within 12 km of the kitchen');
```

PostGIS schema: the SQL above uses `extensions.`, which is where Supabase installs PostGIS. Check with `select extnamespace::regnamespace from pg_extension where extname = 'postgis';`. If it returns `public` (PostGIS was already installed there), change `extensions.st_setsrid` and `extensions.st_makepoint` to `public.st_setsrid` and `public.st_makepoint` (or drop the prefix). `set_delivery_radius` looks up the schema itself and needs no change. `tests/database/saved-addresses.sql` runs these same statements against both layouts. The seed (`supabase/seed.sql`) sets the same kitchen points for the demonstration rows only and creates no delivery area. `set_delivery_radius` records the source, the version (`radius-12000m`) and the verification time; it does not change `ordering_enabled`. If a kitchen point is moved later, run `set_delivery_radius` again; the area does not follow it. For a new restaurant (for example in Dapoli), insert its row, set its `kitchen_location`, then run `select public.set_delivery_radius('<slug>', <metres>, '<who decided, and when>');`. A drawn boundary can still replace a circle by setting `service_area` and those three fields directly. Confirm actual menu items and prices, delivery fees, minimum orders, and cash-on-delivery terms with the businesses. Replace demo data, review `is_demo` and `ordering_enabled`, and test the server-enforced checkout and geographic boundary before enabling real orders.

## Migration policy

Issue #131 created the first baseline, and #15 froze it ahead of launch. The owner confirmed that no persistent project has applied the migration chain. For #368, `supabase/migration-policy.json` temporarily uses **pre-release-open** mode, so that the single folded baseline can be split into ordered parts (a PR that adds the part files):

```json
{ "mode": "pre-release-open", "baseline": null }
```

The unapplied chain was folded into one baseline file (#368, steps 1 to 4) and is now split into six ordered parts by kind, so no single file is huge. The 24 later migration files were appended to it in four contiguous steps, each its own PR under the 15-reviewable-file limit (there is no exemption), oldest file first, so the chain was valid and equivalent after every step. Each file's statements are kept in order and verbatim, except that the `begin;` and `commit;` lines of two files (`default_delivery_address`, `performance_collector`) are commented out so the baseline applies as one atomic transaction, under a `-- Folded from <file name> (#368)` header, so the history stays readable. Because the statements ran inside one baseline, a test cannot write data between two of them; the upgrade-only checks for the default-address and dish-offer migrations were dropped and every final-schema, security and race suite was kept. The split (this PR, which needs **pre-release-open** mode so that part files can be added) generates the parts from the final schema, not statement by statement: the old single file was applied to a scratch PostgreSQL 16/PostGIS database and the objects were read back with `pg_dump`, so each object appears once in its final form. The parts apply in file-name order, each in its own transaction: `20261117000000_baseline_extensions_and_types.sql` (extensions, schemas, enum types), `20261117000100_baseline_tables.sql` (tables, identity, primary and unique keys, PostGIS columns), `20261117000200_baseline_functions.sql` (all 110 functions), `20261117000300_baseline_constraints_indexes_triggers_policies.sql` (check and foreign keys, indexes, triggers, row-level security and policies, the Realtime publication), `20261117000400_baseline_grants.sql` (grants and revokes for `anon`, `authenticated` and `service_role`, column privileges) and `20261117000500_baseline_seed_data.sql` (the menu-photo bucket, the single retention row and the marked customer-relationship bootstrap). The result was compared with the old single file in both PostGIS layouts and three privilege environments (catalog fingerprints, `pg_dump`, effective privileges, data before and after `supabase/seed.sql`). A final PR restores **frozen** mode and records the final baseline version (the version of the last part, `20261117000500`, so that every later migration sorts after all six parts) and the squash merge commit before the first hosted push; the mode stays **pre-release-open** until then. The only differences found are two harmless ones: the order of entries inside privilege lists, and five columns whose `atthasmissing` flag is false because their tables were empty when the columns were added. Part 5 also revokes the private-schema functions from the API roles that hold no privilege on them, so they stay closed even where a database grants default privileges on new functions. Each part is applied in its own transaction: if a push stops part-way, fix the cause and re-run it before any use, because the grants in part 5 are not yet in place after parts 1 to 4. Local disposable PostgreSQL/PostGIS runs in tests do not count as applying the chain to a persistent project.

The mode lives in `supabase/migration-policy.json` and is checked by `npm run pr:preflight` (author-run before publishing; the mode is read from `main`, so a PR cannot loosen its own rules). The trusted `Delivery policy` CI check also applies this guard, reading the policy pinned to a resolved main commit rather than using the PR's proposed policy. Unprivileged App CI separately validates that the checked-in proposed file is a JSON object with a known mode and, for `frozen`, a baseline with a 14-digit `version` and a 40-character lowercase `commit`, so malformed configuration cannot poison later trusted runs. Each policy change takes effect once it merges into `main`.

| Mode | Meaning | Guard |
| --- | --- | --- |
| `pre-release-open` (current) | Squash not yet done; feature PRs may still add migration files. | Warns on added migration files. |
| `pre-release-baseline` | Fold unapplied schema changes into one baseline. | Fails when a PR adds a file under `supabase/migrations/`. Modifying the baseline and deleting migration files is allowed, which is all the #368 fold does, so it needs no `Migration-Policy-Override`. |
| `frozen` | Baseline applied or about to be applied to a persistent environment. Forward-only. | Fails when a PR modifies, deletes or renames an existing migration file, including the baseline. A new file must sit directly under the exact lowercase `supabase/migrations/` prefix (nested paths and other casings are rejected) and be named `<14-digit timestamp>_<name>.sql` (lowercase letters, digits, underscores). The timestamp must be a real UTC calendar date and time (month 13, day 32 or hour 99 is rejected), after the baseline version, and no more than one year ahead. The trusted check also verifies, through the GitHub API at the PR head, that `supabase/migrations/<baseline.version>_*.sql` exists and that `baseline.commit` exists and is an ancestor of the head (no checkout depth involved). No override. |

Repairing a bad policy: once frozen, a missing or malformed `baseline.version` or `baseline.commit` on `main` makes the trusted check fail for every PR, including the PR that would repair it. This is fail-closed by design, so the repair needs an owner/admin path, for example a direct fix on `main` by the repository owner.

Rules:

- Once the policy is frozen, change the schema only by adding a new timestamped migration. The owner applies it with `npm run supabase:config-push -- --db --project-ref <project-ref>` from a trusted machine.
- Never rewrite, reorder or delete applied migration history, and never reset a database holding real data to comply with this policy.
- The two `dukan-dar` Supabase projects are separate Prisma-managed databases. Never link, push to or otherwise change them. Verify the intended project ref and its migration history are new and empty before any database write.
- Use the checked wrapper for promotions (see the runbook).

Release-readiness gate after the push (runbook steps 1 and 9):

1. Verify seed and reference data, security (RLS, tenant isolation, grants, Supabase advisers), roles and memberships, the `menu-images` storage bucket, Realtime publications, and the critical flows (checkout, order transitions, notifications).
2. If the baseline push must be abandoned on a project that has received no real data, discard the project and create a new one; do not edit the baseline.

## Dropped: customer notification feed (#306)

The customer apps no longer have a notifications list; order status is shown on the order details page and in Your orders. Migration `20261209150000_drop_customer_notification_feed.sql` (now folded into the baseline, #368) drops everything the list alone used:

- table `public.customer_notifications` (with its policies, grants, indexes and unique constraint), the trigger `record_customer_notification` on `orders` and the table triggers `protect_customer_notification_read` and `require_active_session`;
- functions `record_customer_notification`, `protect_customer_notification_read`, `list_customer_notifications`, `mark_customer_notification_read`, `mark_all_customer_notifications_read`, `customer_notification_unread_count`, `purge_expired_customer_notifications` and `purge_customer_notifications`.

Why it is safe: only the removed trigger wrote the table and only the removed RPCs read it, and no client code calls them after #306. Push is untouched: the `queue_order_notification` trigger, `notification_outbox`, `device_tokens` and their functions stay (`tests/database/notifications.sql` still proves order updates queue push jobs). `leave_business` and `clear_account_active_data` are re-created in the same migration without their `purge_customer_notifications` call and otherwise unchanged (same lock order, definer rights and grants), so leaving a restaurant and deleting an account still clear everything else they cleared before. The migration uses no CASCADE, so an unexpected dependent object fails it instead of disappearing.

## Firebase, analytics, and notifications

1. Create one Firebase project for the environment and register four web apps, one per target. In Firebase Console → Project settings → General → Your apps, select each web app and copy its public config into the matching Vercel project's `EXPO_PUBLIC_FIREBASE_API_KEY`, `PROJECT_ID`, `MESSAGING_SENDER_ID`, and `APP_ID` variables. The prefix for each is `EXPO_PUBLIC_FIREBASE_`. Firebase client config is public; control access through provider settings and security rules. Supabase provides authentication for these apps.
2. For analytics, find the web app's measurement ID in its Firebase web config or Google Analytics → Admin → Data streams → the web stream, and set `EXPO_PUBLIC_FIREBASE_MEASUREMENT_ID`. In that same stream turn **Enhanced Measurement** off, verify it is off for the actual stream, and only then set `EXPO_PUBLIC_FIREBASE_ANALYTICS_STREAM_VERIFIED=true`. Leave it false until verified. Analytics and Sentry error reports require consent through the respective **Usage analytics** and **Crash reports** settings.
3. For web push, find or generate the public Web Push certificate key pair in Firebase Console → Project settings → Cloud Messaging → Web Push certificates and set its public key as `EXPO_PUBLIC_FIREBASE_VAPID_KEY`. Configure Firebase Cloud Messaging for the project. Verify permission, token registration, and delivery on each deployed origin.
4. Deploy `dispatch-notifications` with the Supabase CLI from a trusted machine after linking the correct project: `supabase functions deploy dispatch-notifications`. In Firebase Console → Project settings → Service accounts, choose **Generate new private key** on a trusted machine. Upload the resulting JSON as the Supabase Edge Function secret `FCM_SERVICE_ACCOUNT` (it contains `project_id`, `client_email`, and `private_key`), and store a strong `NOTIFICATION_DISPATCH_SECRET` of at least 32 characters in Supabase Edge Function secrets. The function also uses Supabase's server-side `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Keep these private values out of chat, GitHub, and Vercel frontend variables. Configure a trusted scheduler to POST to the deployed function URL with `Authorization: Bearer <NOTIFICATION_DISPATCH_SECRET>`; the function checks that secret and has JWT verification disabled specifically for this endpoint. Verify scheduling and delivery without exposing the secret. See [function notes](../supabase/functions/dispatch-notifications/README.md).

## WhatsApp one-time-code login (#50, backend)

Customers and owners sign in with a mobile number and a 6-digit code sent as a WhatsApp authentication message.
This section covers the backend and provider setup; the customer and owner screens ship separately (#50 slices B and C),
and Android autofill follows with the first native build. Nothing here creates a provider account or deploys anything.

**Existing email accounts start fresh.** The email-and-password accounts made before launch are pre-release fixtures, so
there is no migration. Production owners are created with their phone number at deploy (see below). The password reset and recovery flow
were removed in #50. The service and apps use phone-code sign-in. Password-backed session setup lives in a Node
test fixture.

**How it fits together.** Customers call Supabase Auth (`signInWithOtp`, then `verifyOtp` with type `sms`). Auth generates
the code and posts it to the `send-sms-hook` Edge Function, which verifies the signed request and sends the template
through MSG91. Owners never call Auth for a code: the owners' app calls `request-owner-code`, which checks the number
against `business_memberships` for that restaurant and asks Auth to send a code (without creating a user) only for an admin
member. Every other request to that endpoint is logged and answered identically (the endpoint's own response; see the cooldown
limit under Rate limits below for what Auth's resend timer can still reveal). A verified code only matters to an owner if the account
is an admin member: access still comes from `business_memberships`, checked on the server.

### Provider setup (do first; approvals take days)

1. Meta Business verification for the Indian business, and a WhatsApp Business number registered to that business, so codes
   to Indian numbers are billed at the domestic authentication rate.
2. In MSG91, connect the WhatsApp Business account and note the integrated WhatsApp number.
3. Create an **authentication** template in Meta (through MSG91) with the code in the body and the **copy code** button, so iOS and
   web users get one-tap copy. For Android one-tap autofill the template also needs the app's package name and signature hash;
   add them when the native build exists (a template edit is re-reviewed by Meta). Write down the exact template name,
   namespace and language code once approved. The function sends the code to the body variable and the button.
4. Cloudflare Turnstile: create a widget for the four production domains. The **site key** is public: set it as
   `EXPO_PUBLIC_TURNSTILE_SITE_KEY` in all four Vercel projects and redeploy (the screens, slices B and C, send a token as `captchaToken`
   only when this variable is set). The **secret key** goes in both places below. The two sides must agree: with the site key set,
   enable CAPTCHA in Auth and set `TURNSTILE_SECRET_KEY`; with no site key the screens send no token, so CAPTCHA must stay off in
   Auth (as it is in the local overlay `supabase/config.local.toml`, not in the committed config) or every code request is refused.

### Secrets (names only; never in git, chat or a Vercel frontend variable)

Set these as Supabase Edge Function secrets from a trusted machine (`supabase secrets set --env-file <untracked file>`):

| Secret | Used by | Value |
| --- | --- | --- |
| `SEND_SMS_HOOK_SECRET` | `send-sms-hook` | The hook secret the dashboard generates (`v1,whsec_...`) |
| `MSG91_AUTH_KEY` | `send-sms-hook` | MSG91 auth key |
| `MSG91_WHATSAPP_NUMBER` | `send-sms-hook` | The integrated WhatsApp number, digits with country code |
| `MSG91_TEMPLATE_NAME` | `send-sms-hook` | Approved template name |
| `MSG91_TEMPLATE_NAMESPACE` | `send-sms-hook` | Template namespace shown by MSG91/Meta |
| `MSG91_TEMPLATE_LANGUAGE` | `send-sms-hook` | Optional template language code, default `en` |
| `TURNSTILE_SECRET_KEY` | `request-owner-code` | Turnstile secret. **Required in production, together with the site key.** The function fails closed: without it every request gets a 503 and a fixed log line |
| `OWNER_CODE_CAPTCHA` | `request-owner-code` | Local development only: `off` skips the CAPTCHA check when no secret is set. Put it only in the untracked local env file passed to `supabase functions serve`; never set it on a hosted project |
| `OWNER_CODE_RESPONSE_MS` | `request-owner-code` | Optional fixed response time, default 2000, kept between 500 and 8000 |

### Enable it (hosted project)

1. Deploy: `supabase functions deploy send-sms-hook` and `supabase functions deploy request-owner-code` (both have JWT verification
   off in `supabase/config.toml`; each authenticates itself). If the CLI complains that `SUPABASE_AUTH_CAPTCHA_SECRET` or another
   `env()` value is missing, export a placeholder for that command only (unverified CLI behavior; this command does not push Auth config).
2. Authentication → **Hooks** → Send SMS: use `https://<project-ref>.supabase.co/functions/v1/send-sms-hook`, generate the secret, and store it as `SEND_SMS_HOOK_SECRET`.
   **Enable the hook and store the secret in the same sitting**: a hook that is enabled before the function has its secret (or a secret
   that no longer matches) makes every code request fail. Auth signs every call (Standard Webhooks) and the function rejects anything unsigned or older than five minutes.
3. Authentication → Providers → **Phone**: enable it. No SMS provider is needed with the hook. Set **SMS OTP expiry to 600**
   seconds (10 minutes; the default is far longer), length 6, and the resend interval (minimum time between codes, `max_frequency`) to **30 seconds**, the cooldown the screens show by default. Leave the project SMS rate
   limit modest (`auth.rate_limit.sms_sent`); it also caps WhatsApp spend on the customer path.
   Also in Authentication → Sign In / Providers, turn **Email off** and keep **Phone on**: email and password login is removed (#50), and the live check (`external_email_enabled` must be false) fails otherwise.
4. Authentication → **Bot and Abuse Protection**: enable CAPTCHA with Turnstile and the same secret (only together with
   `EXPO_PUBLIC_TURNSTILE_SITE_KEY`, see provider setup step 4). The customer screens send a token with each code request. Auth skips its own CAPTCHA check for the service-role call that `request-owner-code`
   makes, because that function has already verified the token itself.
5. `supabase/config.toml` carries the same settings in a production-safe form (OTP expiry 600, resend interval 30 seconds, CAPTCHA on with
   `env(SUPABASE_AUTH_CAPTCHA_SECRET)`, no test numbers, and only the Send SMS hook enabled with an environment-provided URL and secret). The local-only values (two fictional test numbers that skip the hook
   and accept `123456`, CAPTCHA off, Send SMS disabled) are in `supabase/config.local.toml` and reach only a generated, git-ignored local
   workdir. Configure hosted Auth in the dashboard and use the checked wrapper for promotion. For local functions, put
   `OWNER_CODE_CAPTCHA=off` (or a Turnstile test secret) in the untracked env file.
6. Verify on staging before launch: a customer code arrives and logs in a new number; a number that is not on WhatsApp gets the
   "could not deliver" error (customer only); an owner's number receives a code from the owners' app; a non-owner's number
   gets the identical screen and **no message appears in the MSG91 log**; response times look alike. If owners never receive a
   code, check the Auth logs for a CAPTCHA refusal of the service-role call. Also request a code as a tester from a known
   network and check that `select ip, outcome, created_at from public.owner_login_attempts order by created_at desc limit 5;` shows an
   `ip` that is non-null and equals the tester's real public address. If it is null, the per-IP limit is not running (only
   Cloudflare's `cf-connecting-ip` is trusted): record it as a launch follow-up rather than relying on that limit.

### Production owners

Create each owner with their phone number, then add the membership. In Authentication → Users, **Add user** with the phone and
confirm it, or call `auth.admin.createUser({ phone: '+91XXXXXXXXXX', phone_confirm: true })` from a trusted machine. Supabase stores
the number without the plus sign. Then, from a trusted connection:

```sql
insert into public.business_memberships (business_id, user_id, role, display_name)
select b.id, u.id, 'admin', 'Owner' from public.businesses b, auth.users u
where b.slug = 'ammu-sammu' and u.phone = '919876543210';
```

An owner who already has a customer account on the same number is the same user; adding the membership is all that is needed.

### Rate limits and the security log

`public.claim_owner_code_attempt` (service role only) decides ownership, applies the limits and writes the log in one call, under
advisory locks in the order IP, phone, restaurant (it takes no row locks on users, sessions, accounts or businesses, so the
lifecycle lock order above is unaffected). Limits count admitted requests, owners and non-owners alike: 3 per phone per 15 minutes
and 10 per day, 10 per IP address per hour, and 30 sends per restaurant per hour to cap cost. Refused requests are logged but never
extend a lockout. The only trusted client address is Cloudflare's `cf-connecting-ip`; `x-real-ip` and `x-forwarded-for` are ignored
because a caller can forge them. When no trusted address is present the row's `ip` is NULL and the per-IP limit is skipped (the phone,
restaurant and CAPTCHA limits still apply); verify this on staging as described above.

**Accepted risk: lockout.** A sustained attacker with working CAPTCHA tokens can keep an owner's number refused for *new* sign-ins
for up to a day or more, because the per-phone daily quota refills only as the attacker's own admitted attempts age out. Owners who
are already signed in keep working. Accepted for launch; a follow-up should add a recovery path (for example a trusted override).

**Accepted risk: cooldown oracle.** The identical response is a property of the `request-owner-code` endpoint only. Supabase Auth keeps a
per-user resend timestamp that the endpoint cannot hide: a caller with two CAPTCHA solves can ask the owners' endpoint for a number and
then immediately make the public customer-flow request to Auth for the same number; Auth answers with its "request again after N
seconds" refusal only if a code was just sent, which happens only for an owner. That tells an owner's number apart, and it also
sends a WhatsApp message to the owner (and the customer-flow request itself sends one to any stranger's number, at our cost).
Accepted for launch; the CAPTCHA, the limits above and the project SMS limit are the only mitigations.

**Owner resend cooldown.** An owner who asks again inside Auth's 30-second resend interval is consumed silently (the endpoint still
answers normally), so the owners' screen (50-C) must enforce its own 30-second cooldown between requests.

`public.owner_login_attempts` records phone, restaurant, app, IP address and outcome (`non_owner`, `rate_limited`, `sent_owner`,
`provider_failed`), never a code or token. RLS is on with no policy and no client grant; only developers using the service role or the SQL editor
can read it. It is not in Realtime. Entries older than 90 days are removed by `select public.purge_expired_owner_login_attempts();`,
executable only by `service_role`. **There is no pg_cron installation or schedule in the repository**: the owner arranges regular invocation (daily is enough; runbook step 8 has an optional snippet and a manual fallback) and verifies it before claiming the 90-day retention is live.

Known limit: Supabase Auth's own `signInWithOtp` is public, so someone could request a customer-flow code for an owner's number
directly. It is bounded by CAPTCHA, the 30-second resend interval and the project SMS limit, and it never grants access
(an owner session needs an admin membership), but it is not covered by the table above.

## Native release

Native builds use a separate EAS project per target. The identifiers in `config/app-targets.json` are:

| App | iOS bundle ID and Android package |
| --- | --- |
| `ammu-sammu-customer` | `com.rosepinkdragon.ammusammu.customer` |
| `ammu-sammu-admin` | `com.rosepinkdragon.ammusammu.admin` |
| `kokani-dine-inn-customer` | `com.rosepinkdragon.kokanidineinn.customer` |
| `kokani-dine-inn-admin` | `com.rosepinkdragon.kokanidineinn.admin` |

### Owner setup

1. Set up Apple Developer, Google Play Console and Expo accounts. Reserve the identifiers above, create the store listings, and set up signing credentials in EAS. Keep platform credentials in the provider's credential store.
2. Create and link a separate Expo project for each app. In GitHub, create the `release` environment with the owner as required reviewer, disable bypass and restrict deployments to the `main` branch. Leave **Prevent self-review** off if a sole owner dispatches and approves builds. If you enable it, arrange a second person to dispatch or approve.
3. Set `EXPO_TOKEN` as a secret on `release`. Set the environment variable `EAS_PROJECT_ID` to a JSON object keyed by the app names above, with each app mapped to its own Expo project UUID. Set `EXPO_OWNER` on that environment if needed. The workflow passes the selected UUID as `EXPO_PUBLIC_EAS_PROJECT_ID`.
4. After checking the reviewer and branch protections, set the repository variable `NATIVE_RELEASE_ENABLED=true`. The [owner checklist #295](https://github.com/RosePinkDragon/glowing-palm-tree/issues/295) tracks these steps and the first live build.

App CI audits the isolated EAS lockfile alongside the workspace lockfile. Dependabot checks `.github/tools/eas` weekly. Before changing the CLI or its overrides, follow the [release tool audit and offline checks](npm-dependency-audit.md#native-release-tool). Keep installation separate from the step that receives the release token.

### Build a release candidate

- Use **Actions → Manual EAS Build**. The existing [manual-eas-build.yml](../.github/workflows/manual-eas-build.yml) is the build workflow. It has a manual dispatch trigger. Pick an app, Android, iOS or both, and profile `preview` for internal distribution or `production` for a store build. The profile names match the channels in each app's `eas.json`.
- Start with `dry-run`. It checks the workspace, profile and native source fingerprint with no Expo network access or credentials. PR CI runs the same offline check with `bash .github/scripts/native-build-offline.sh verify-all` on its Linux runner. The offline fingerprint is computed without `EXPO_PUBLIC_EAS_PROJECT_ID` and `EXPO_OWNER`, so it differs from the project-linked fingerprint EAS computes. The protected build job uses the validated dispatch commit and does not recompute the offline fingerprint.
- To request a build, dispatch from `main` with mode `build`. Supply `expected_fingerprint` from a dry-run for the selected app and platform, then approve the protected job. The fingerprint covers native sources and is shared by preview and production. Verify the dispatch commit and profile separately. The workflow reports missing or mismatched fingerprints, requests from another ref, and builds disabled by the repository variable as failures. The build profiles use EAS remote versioning with automatic build-number increments.
- The GitHub [build job](../.github/workflows/manual-eas-build.yml) allows up to 60 minutes, including setup and the CLI wait. The timeout stops the CLI. An EAS build already started can continue, so check its status in EAS before retrying. Verify the result and record the commit, app, platform, profile, fingerprint, store version and build number.

### Submit to internal testing

1. Set up submission credentials in EAS for the selected app and store. For iOS, set the `release` environment variable `ASC_APP_IDS` to a JSON object keyed by app name, with each listed App Store Connect app ID as a string. The job applies the selected public ID to its temporary checkout for the submit command and restores the file afterward. Use App Store Connect to manage internal TestFlight groups. For Android, configure the Play service account in EAS and complete any first-upload requirement in Play Console on the internal testing track.
2. Use **Actions → Manual EAS Internal Submit**. Choose the app and one platform. Copy the EAS build UUID and its full source commit SHA from a finished `production` profile build. Start with `dry-run` to validate the inputs and committed submit profile offline. In PR CI, `bash .github/scripts/native-build-offline.sh verify-submit-all` verifies the committed settings for every app and platform.
3. Dispatch from `main` in `submit` mode and approve the `release` job. The job checks the exact EAS project, app identifier, platform, finished status, `production` build profile, store distribution and simulator flag. It checks that the recorded EAS build commit matches the supplied SHA and is an ancestor of the approved `main` commit. The owner still verifies the store version, build number and artifact in EAS. The `internal-testing` profile uploads to TestFlight on iOS and to the Play internal testing track on Android. The owner manages TestFlight groups and production promotion in the stores.
4. Check the result in EAS and then in TestFlight or Play Console. Record the build ID, build commit, store version and build number. The workflow leaves duplicate build-number enforcement to the stores, where rejection has yet to be verified. Check EAS and the store before retrying because a queued submission may continue after a timeout. GitHub keeps one pending run per app and platform concurrency group. A newer dispatch can replace that pending run while the active run continues.

### Publish an OTA update

1. In each Expo project's EAS Build `preview` and `production` environments, set the plain-text `EXPO_PUBLIC_EAS_PROJECT_ID` to the same project UUID as in GitHub's `EAS_PROJECT_ID` mapping. Set the same `EXPO_OWNER` there if you use it in GitHub. The EAS build worker reevaluates the app config, so it needs these values to configure the project update URL and Expo's `fingerprint` runtime policy. Build and install a fresh native build from `main` and keep its completed build UUID for each destination you plan to update.
2. In the GitHub `release` environment, set `OTA_PUBLIC_CONFIG` to a JSON object keyed by app and then by channel (`preview` or `production`). Match the public values from `.env.example` used by the corresponding EAS Build environment. The job allow-lists setting names and validates only the Supabase values, requiring an HTTPS `EXPO_PUBLIC_SUPABASE_URL` and a publishable `EXPO_PUBLIC_SUPABASE_ANON_KEY`. The owner verifies the other `EXPO_PUBLIC_*` values against EAS Build because the job cannot compare them with that environment. Use the separate `EAS_PROJECT_ID` mapping for project IDs. Never put private keys in `OTA_PUBLIC_CONFIG`. The protected job uses the same public snapshot to compute the runtime and bundle the update.
3. Use **Actions → Manual EAS OTA Update**. Pick the app, one platform, the existing channel and the completed build UUID. Start with the default `dry-run`. It checks the inputs and resolves the native runtime with a fixture project ID and networking disabled. Checking the real build and runtime requires the protected job. PR CI runs `bash .github/scripts/native-build-offline.sh verify-update-all`.
4. Dispatch from `main` in `publish` mode and approve the `release` job. The job checks that the build is finished and from the approved `main` history, and that its project, app identifier, platform, profile and channel match. The SDK-computed runtime must match both the recorded runtime and fingerprint for that build. If either is missing or differs, run a full native build for the destination and use its UUID. An approved request with matching fingerprints publishes to the selected channel and platform.
5. Check the result in EAS and on a device using the target build. Record the commit, update group, channel, platform and build UUID. Check EAS before retrying a failed or timed-out publish. GitHub keeps one pending run per app, channel and platform concurrency group and may replace it with a newer request.
6. After a bad OTA update, open a revert PR to `main`. Once it merges, publish from the corrected `main` for the affected destination using the same dry-run and approval process. For immediate recovery, the owner can run `eas update:rollback` manually for the affected update group or use `eas update:republish` to restore a known-good group for the same channel and compatible runtime. Verify recovery on a device and record the restored group. See [Expo's rollback guide](https://docs.expo.dev/eas-update/rollbacks/).

### Record a release tag

After the release succeeds, open **Actions → Manual Release Tag**. Choose `staging` for a preview build or preview OTA. Choose `prod` after a successful internal store submission or production OTA. Select the app, enter the full released source commit SHA and the successful Actions run ID from its URL. For a submission use the EAS build SHA checked by the submit workflow. For a preview build or OTA use the successful dispatch SHA. Confirm store promotion separately in the store consoles.

Use `details` to record the version and build number shown in EAS for each platform in the source run, for example `{"android":{"version":"0.1.0","build":"1"}}`. For OTA, record the compatible build's values. The annotation stores these values under `ownerReported`. The job validates their format and relies on the owner to verify them against EAS. A production submit run represents one platform and gets its own tag. Start in `dry-run` to validate the record offline. Then dispatch from `main` in `tag` mode, confirm that the release succeeded and approve the protected `release` job. The job checks the source commit is on the approved `main` history and the matching live app workflow step actually succeeded.

App tags use `release/<env>_<brand>_<audience>_<yy.mm.dd>.<seq>`, for example `release/prod_ammu-sammu_customer_26.12.12.1`. The date comes from the successful live step’s completion time in India Standard Time, including when the tag is recorded later. The parser validates the calendar date using a two-digit year and accepts any year in that format. The sequence starts at one for each destination and date, advances from existing tags, and rejects gaps or duplicates. The `release-tags` concurrency group serializes tag jobs. A source run can be tagged once, even if it is rerun on a later date. Check its annotation before retrying an interrupted dispatch. The workflow creates refs atomically and leaves existing tags in place.

#### Record a backend release

After the owner confirms the migration apply or Edge Function deploys on the intended project, select `backend` in the same workflow, choose `staging` or `prod`, and use the applied `main` commit. Leave `source_run` empty. In `details`, list the exact applied SQL filenames under `migrations` and the deployed Edge Function directory names under `functions`. Each list allows up to 100 entries. Use an empty array for an area with no deploys. Set `appliedAt` to the actual UTC completion time in `YYYY-MM-DDTHH:mm:ssZ` format. It must be at or after the source commit’s Git committer time, within 30 days of that time, and no later than the tag job’s current time. The backend tag uses the apply date in India Standard Time. Confirm success and approve the protected job. It verifies that the recorded files exist at the given commit, then annotates `release/<env>_backend_<yy.mm.dd>.<seq>` with the exact migration and function lists. Run this step after the separately approved backend deploy. Tagging itself records the release in GitHub.

Register the four native identifiers with Firebase when native integration is implemented; native push currently requires additional provider integration, development builds, and APNs/FCM setup. Do not commit native provider files or private credentials. See [notification notes](../packages/notifications/README.md).

### Customer relationship foundation (#52, PR A)

Checkout enrolls a never-linked customer in the same transaction under the account lock;
no client join call is required for a first order. A retained `left` marker distinguishes a
completed leave from never linked. Checkout refuses `left` and `leave_pending`, including
replays, without changing the generation. Explicit `services.joinBusiness()` may reactivate
`left` with a fresh generation/timestamp; pending leave still blocks join. PR B must keep
the `left` row and never delete it: auto-enrollment cannot distinguish a deleted relationship
from a never-linked customer. Active replays preserve the existing order, relationship
generation and timestamp. Enrollment is inserted only immediately before a new order,
after all pricing checks. Pricing rejections and both replay paths never insert or change
a relationship. Exceptions roll enrollment back with the order. Corrected pricing retries
use a fresh idempotency key; the original rejected key remains terminal. Existing orders
backfill the earliest customer/business timestamp at baseline bootstrap only; never rerun
backfill after leave becomes available.

`customer_lifecycle_private.accounts` is the durable per-user lock/state row, created
lazily or by backfill and removed only with the Auth account. The full lock order is
**users KEY SHARE → sessions SHARE (where validated) → accounts FOR UPDATE → business
→ advisory checkout key → address/menu/order rows**. `lock_account` takes users KEY SHARE
before touching accounts, and join takes users KEY SHARE before validating/locking the
session. This prevents inversion against Auth deletion cascading through sessions/accounts. The owner-budget advisory key (`owner-budget:actor:<uid>`, #216) is private to `owner_order_budget`, taken after sessions and before accounts and the business; that is safe because nothing else takes it.
The existing checkout authentication contract is unchanged; join validates the live session.
Account `deletion_pending` blocks both paths. History remains readable through existing RLS.

Active sessions (#213): the checkout, order and owner RPCs call `customer_lifecycle_private.require_active_session`
(first lock in the order above). Direct authenticated writes (menu items and categories, offers, saved addresses and profiles) check `session_rls_private.require_active_session()` before matching target rows or running row triggers and again in their
RLS policies. The STABLE lookup takes no row locks. A sign-out that commits after the lookup can still overlap an in-flight direct write. Both checks raise
42501 `invalid session` with detail `INVALID_SESSION`, which services map to `SIGN_IN_REQUIRED`. `device_tokens` has the same write
checks ready for a future grant. Clients currently write tokens through RPCs.

Cost of the session lookup (#213, criterion 6). `tests/database/active-session-perf.sql` (part of `run.sh`, about a second) asserts, with 20 000 users and sessions, that
`auth.sessions` has a primary key on `id`, and that the lookups of both helpers (`id = ? and user_id = ? and not_after` with and without `FOR SHARE`, the `users` KEY SHARE and the
pending-deletion check on `accounts`) are index scans and not Seq Scans, as literal and as generic plans. The EXPLAINed queries are fragments of the helper bodies, and the suite fails
if a helper's text no longer contains them. It asserts no timing, so noise cannot fail it; it prints the timings as notices.
Re-run: `tests/database/run.sh`, or against any migrated and seeded local database `psql -X -v ON_ERROR_STOP=1 -d <db> -f tests/database/active-session-perf.sql` (after `fixture.sql`, the migrations, `seed.sql` and `helpers.sql`).
Measured on 2 Dec 2026 (PostgreSQL 16.15, shared Linux machine, four runs, 20 002 sessions): the JWT read alone 3.2 to 3.3 us; `session_rls_private.require_active_session()` 12.8 to 14.0 us per call;
`customer_lifecycle_private.require_active_session()` (users KEY SHARE and sessions FOR SHARE) 9.5 to 9.9 us per call. One direct `menu_items` UPDATE as `authenticated` costs 114 to 130 us with no session check at all
(trigger disabled and policy conjuncts removed, the pre-#213 state) and 165 to 181 us as it is now (statement trigger `guard_direct_write`, which calls the helper once, plus the policy conjunct in USING and in WITH CHECK),
so the checks add about 35 to 67 us per statement. Keeping the trigger and removing only the conjuncts gave 132 to 147 us, so the conjuncts alone are about 18 to 49 us. Conclusion: the lookup is a few primary-key probes, tens of
microseconds on a statement or RPC that already costs milliseconds and a network round trip, so no cache or extra index is warranted. Limits: the local `auth.sessions` is the test fixture (primary key only). The hosted Auth schema is expected to
keep the same primary key; confirm it before the first real deploy with `select indexdef from pg_indexes where schemaname = 'auth' and tablename = 'sessions'`. Numbers are observations on one machine, not budgets.

PR B, only after A merges, supplies the leave request/receipt, last-business and active-order
checks and cleanup. Its order transitions must share
this account lock before locking orders. It must preserve order snapshots and shared saved
addresses, fence old retries by generation, and document the device-local cart/preferences
cleanup and local sign-out handoff. PR A exposes no leave or pending-state mutation API;
its pending-state tests use trusted fixtures. Admin memberships/tokens are unaffected.

### Leave a restaurant (#52, PR B)

`leaveBusiness({requestId,generation})` calls the public invoker/private definer RPC.
Persist the UUID request ID and relationship generation before sending; retry those same
values after a timeout/lost response. A request ID is scoped to its customer and cannot be
reused for another business/generation. The completed receipt records the original server
cutoff. Replaying it after rejoin returns that receipt without executing cleanup again.
A new request with an old generation is rejected. No implicit rejoin is allowed from leave.

Leave holds users → sessions → accounts → business locks, checks non-final orders and
another active relationship, then atomically marks pending, removes only customer tokens
and pending push jobs for this business, marks the retained row left, and saves its receipt. Admin tokens and
memberships, other businesses, shared addresses and all order/history snapshots remain.
Completed push audit rows are retained with their removed token reference set null. Token
rows are locked in ID order before jobs. The dispatcher unregistered path also locks the
token first, then rechecks the job/lease, matching registration/rotation/delete cascades.
Failure rolls the entire transaction back, including pending state and cleanup; there is
no externally committed half-finished stage. Concurrent operations wait, then re-check.
Future multi-transaction lifecycle work must preserve the same lock/state/generation rules.

`transition_order` acquires the customer's lifecycle lock before business/order locks.
Thus a non-final transition still blocks leave; a committed final transition is included
in the leave cutoff. Customer token registration uses the same lock and
refuses pending/left relationships; admin registration remains independent. Work already
handed to an external push provider cannot be recalled; removing its job invalidates later
lease completion and destination lookup. No external provider or Auth deletion is called.

A receipt confirms server cleanup only. Its `localCleanup` handoff identifies business,
generation and request. Client delivery must clear only that generation's cart/preferences
and use local sign-out after confirmation; never let an old receipt clear a later rejoin.
Local storage cannot be cleared by SQL. This backend slice does not wire screens/device
cleanup, and does not claim those steps or full #52 are complete. Keep the left row forever
until account deletion; only explicit join replaces its generation.

## Customer profile (#45, slice 1: database and services)

Added by the migration `20261126150000_customer_profiles.sql`, now folded into the baseline (#368). `public.profiles` holds one
`full_name` per Auth account (primary key `user_id`, `ON DELETE CASCADE`), shared by both restaurant apps; phone comes from Auth and orders keep
their own name/phone snapshots. `full_name` is trimmed, 1 to 120 characters (CHECK), matching `place_order` and the shared TypeScript validator.

- Access: RLS on (not forced, like the rest of the schema). Authenticated users have own-row SELECT, INSERT and UPDATE policies
  (`user_id = auth.uid()`); INSERT and UPDATE also require an active Auth session (`session_rls_private.require_active_session()`, #213 slice B).
  There is no DELETE grant or policy. anon has no privilege. Restaurant owners, admins and members have no policy: they see no profile.
- Writes are column-granted: clients may set `full_name` only. `user_id` defaults to `auth.uid()` (so PostgREST's `on_conflict=user_id` upsert
  never names a user), and a trigger refuses any change of `user_id` and maintains `created_at`/`updated_at`.
- Initialization: no backfill and no row at sign-up. No name is stored server-side today, so a profile is created on its first save and a missing
  row means "no name yet". Never derive one from `user_metadata` or an order's `customer_name`.
- Lock order: unchanged. The table takes no advisory or lifecycle lock; the only interaction is the FK to `auth.users` (KEY SHARE, first in the order)
  and its cascade.
- Services: `getProfile()` (null before the first save) and `saveProfile({ fullName })` for the signed-in customer; stale results after sign-out, an
  account switch or disposal are refused with `SESSION_CHANGED`. Errors: `PROFILE_INVALID_NAME`, `SIGN_IN_REQUIRED`, `PROFILE_REQUEST_FAILED`.
  No UI uses them yet (slice 2).

## Checkout budget support (#216)

Owners can check and reset a customer's budget themselves (below). Use the SQL editor or the service role only for support cases the app cannot handle, after verifying the owner's request and that the order belongs to their restaurant. Use the internal customer ID from that order. `public.manage_order_budget(slug, customer_id)` returns the current `used`, `limit` and last `reset_at` values for that customer and restaurant. Pass `true` as the third argument to reset the budget.

```sql
select public.manage_order_budget('ammu-sammu', '<customer-uuid>'::uuid);
select public.manage_order_budget('ammu-sammu', '<customer-uuid>'::uuid, true);
```

The 50-order rolling window counts cancelled orders. A reset starts a fresh budget for that customer and restaurant and preserves orders and replay keys. Resetting an account while deletion is pending returns SQLSTATE `PT409` with detail `ACCOUNT_LIFECYCLE_PENDING`. Create live orders through checkout so the order time is recorded under the same account lock as the reset. The budget uses the recorded order time for privileged imports. New checkout snapshots store the recipient phone as `+91` plus ten digits. Existing order snapshots keep their original format.

**Limit (3 Dec decision):** 50 new orders per customer per restaurant per rolling hour, set only in `offers_private.order_budget_limit()` (migration `20261203120000_owner_order_budget.sql`, now folded into the baseline, #368, which replaced the 20 from #275). Enforcement, `manage_order_budget` and the owner screen all read that function; change the number there and in a new migration, nowhere else. No app copy states the number (the owners' screen shows the server's `limit`).

**Owner check and reset (#216, criterion 5).** In the owners' app, Settings > Customer order limit. The owner types the number the customer signs in with, sees `ending 3210 · 12 of 50 orders in the last hour` and, if it helps, resets it behind a confirmation. Server: `public.owner_check_order_budget(slug, phone)` and `public.owner_reset_order_budget(slug, phone)` (authenticated only; invoker wrappers over one private SECURITY DEFINER function with `search_path=''`; anon and service_role have no grant). They reuse `manage_order_budget` for the count and the reset.

- **No account-existence oracle:** the customer is found only among customers linked (`customer_businesses.state = 'active'`) to the caller's restaurant and not pending deletion. An unknown number, another restaurant's customer, one who left and one being deleted all return exactly `{"found": false}`. A non-owner, another restaurant's owner, a customer and an unknown slug all get `42501 OWNER_ACCESS_REQUIRED`. The answer holds only `used`, `limit`, `window_resets_at` (when the oldest counted order leaves the hour) and `phone_last4`: no name, id or full phone. Checkout denial still sends no notification, inserts no order and says only `order submission limit reached`.
- **Rate limit:** 30 lookups (checks and resets, found or not) per owner per hour in `offers_private.owner_budget_attempts`; the 31st gets `PT429 RATE_LIMITED` and is not counted. Rows older than a day are deleted by the owner's next call.
- **Audit:** `offers_private.owner_budget_audit` (RLS on, no grants) gets one row per reset: restaurant, owner, customer, the customer's last four digits and how many slots were used. It goes with the customer's account (cascade); the owner is cleared if their account is deleted. Read it in the SQL editor.
- **Lock order:** users KEY SHARE, sessions SHARE, the owner's advisory lock, then (reset only) the customer's `accounts` row FOR UPDATE (as checkout), the business FOR KEY SHARE and the owner's membership FOR SHARE, re-checked under the locks before any answer (found or not), then the reset row inside `manage_order_budget`. An owner who is refused (not an owner, another restaurant, pending deletion, removed while waiting) gets the same `OWNER_ACCESS_REQUIRED` for every number, so the answer never depends on who is a customer. The account lock stays ahead of the membership lock because deleting an owner who is also this customer takes accounts and then memberships. `remove_owner` (business FOR NO KEY UPDATE, then memberships FOR UPDATE) can only make a reset wait or refuse it, and `complete_add_owner` and `request_account_deletion` take the same accounts-first order, so there is no cycle. Tested in `checkout-budget-reset-race.sh` (reset vs live checkout, and reset vs removal of the owner).
- **Error codes** (`detail`): `OWNER_ACCESS_REQUIRED`, `INVALID_SESSION`, `INVALID_PHONE`, `RATE_LIMITED`. Services: `checkOrderBudget(phone)` and `resetOrderBudget(phone)` resolve `null` when not found and throw `OrderBudgetError` otherwise.
- **Hosted check** (staging, test phones only): an owner of restaurant A looks up a customer of A (found), of B only (not found, same as a random number) and resets A's; the customer can order again; the 31st lookup in an hour is refused; `owner_budget_audit` shows the reset with four digits.

## Owner management (#59, slices C1 and C2)

Slice C1 added the migration `20261201143000_owner_membership.sql`, now folded into the baseline (#368). Slice C2 adds the `add-owner` Edge Function and the services methods (`listOwners`, `listOwnerEvents`, `addOwner`, `removeOwner`). The screen is slice C3.

- **Names:** `business_memberships.display_name` and `order_status_actors.actor_name` now allow 1-120 characters (the snapshot must match, because status changes copy the owner's name). The owners' name field and the services check enforce 120 from slice C2.
- **Audit:** `owner_membership_events` (RLS on, no grants) records each add or remove with actor, target name and only the last four digits of the target's phone. Owners read it through `list_owner_events(slug, limit)`. Account deletion (`redact_owner_history_names`) replaces the deleted account's names with "Former owner", clears its ids and last four digits.
- **Functions** (private SECURITY DEFINER, `search_path=''`, behind public invoker wrappers): `list_owners`, `list_owner_events`, `remove_owner`, `prepare_add_owner` (authenticated) and `complete_add_owner` (service_role only). Removal revokes owner access, admin device tokens and unsent push jobs for that restaurant only; customer sign-in, other restaurants and sessions stay.
- **Lock order:** `remove_owner` takes users, sessions, the business row FOR NO KEY UPDATE, then the restaurant's admin memberships. `complete_add_owner` takes the target's `accounts` row FOR SHARE (so a pending deletion cannot slip in) before the business row. `request_account_deletion` is unchanged and compatible.
- **Error codes** (`detail`): `OWNER_ACCESS_REQUIRED`, `INVALID_SESSION`, `INVALID_TARGET`, `INVALID_PHONE`, `INVALID_DISPLAY_NAME`, `INVALID_REQUEST`, `CANNOT_REMOVE_SELF`, `LAST_USABLE_OWNER`, `ALREADY_OWNER`, `TARGET_PENDING_DELETION`, `TARGET_NOT_OWNER`, `TARGET_NOT_FOUND`, `RATE_LIMITED`.
- **Who can add an owner:** any current owner can add any 10-digit mobile number. The app doesn't verify that the number belongs to the person named; that person becomes an owner the next time they sign in with that number's code. Owners should only add numbers they've confirmed with the person. The audit trail (who added whom, and when) is the record.
- **Orphan Auth users:** if `add-owner` creates an Auth user and `complete_add_owner` then fails, the function leaves that user in place (it never deletes users: it cannot prove the user is unused, and a concurrent add of the same number would lose its membership to the cascade). The orphan is a phone-confirmed Auth user with no membership; it is harmless, and adding the same number again re-uses it. Find any later with `select id, created_at from auth.users u where u.phone = '<number without +>' and not exists (select 1 from public.business_memberships m where m.user_id = u.id)` and delete it in the dashboard only if it also has no customer data.

### Add-owner Edge Function (#59 slice C2)

`supabase/functions/add-owner` ([notes](../supabase/functions/add-owner/README.md)). The owner's session token calls it; it validates the name (1 to 120 characters) before any Auth call, runs `prepare_add_owner` as the caller, creates or finds the phone-confirmed Auth user with the service role, then runs `complete_add_owner`. It answers `{ ok: true }` only.

1. **Deploy** after the C1 migration is applied: `supabase functions deploy add-owner`. `verify_jwt = false` comes from `config.toml` (so the browser's CORS preflight passes); the handler refuses any request without a bearer token and the database verifies the token.
2. **Secrets:** none to set. It uses `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY`, which Supabase provides to every function.
3. **Limits** (in `prepare_add_owner`): 10 additions per owner and 30 per restaurant per hour; over the limit the function answers 429 `rate_limited`.
4. **Auth user lookup:** the Auth admin API has no phone filter, so for an already-registered number the function pages through users (1000 a page, at most 50 pages). Revisit if a project grows past 50,000 Auth users.
5. **Hosted checks** (a staging project, two test phones, never real numbers in the repository):
   - an owner adds a new number: `{ ok: true }`, a new `auth.users` row with a confirmed phone, an `owner_membership_events` row with `added` and only the last four digits, and the new owner receives a code in the owners' app (this depends on #50 and #64 for live delivery);
   - adding the same number again answers `already_owner` and changes nothing;
   - adding a number that already has a customer account re-uses that user (no second `auth.users` row);
   - a name of 121 characters or with a control character answers `invalid_display_name` and no `auth.users` row appears;
   - a request without a token answers 401, and a customer token answers `owner_access_required`;
   - the 11th addition within an hour answers `rate_limited`;
   - the function logs show fixed words only (no phone, id or name);
   - the owner removes the new owner: they can no longer sign in to the owners' app, and their customer sign-in still works.

## Customer account deletion (#51, slice 1: database and services)

Added by the migration `20261126210000_account_deletion.sql`, now folded into the baseline (#368) after `20261126200000_opening_hours.sql`, the order they were written in. Database and services only: no screens, no web page (slice 2); the Edge Function that removes Auth users is described below. Nothing here touches a remote project.

**What `public.request_account_deletion()` does** (customers only; invoker wrapper over a private SECURITY DEFINER function, `search_path=''`; one transaction, so it either does everything or nothing). Lock order: users KEY SHARE, sessions SHARE (the active-session check), the account row FOR UPDATE, then each owned restaurant FOR NO KEY UPDATE in id order (the same per-restaurant owner lock #59 reuses), then token, order and other rows. `place_order`, `join_business`, `leave_business`, token registration and `transition_order` take the same account lock, so an order cannot slip in while deletion starts.

- Refused, changing nothing: a dead session (`INVALID_SESSION`), an order that is not delivered or cancelled (`PT409`, `ACCOUNT_HAS_ACTIVE_ORDER`), and being the only usable owner of any restaurant (`PT409`, `ONLY_OWNER`). A co-owner whose own account is already pending does not count as another owner.
- Removed at once: profile, saved addresses, device tokens and their pending push jobs (completed audit rows keep a null token reference), restaurant relationships, leave requests, offer code attempts, pricing-rejection replay rows, the owner membership, and the owner's name on past order history ("Former owner"; `changed_by` set null).
- Kept for the restaurants: orders with their items and history, and offer redemptions, all with `customer_id` null. `orders.customer_id`, `offer_redemptions.customer_id` and `order_status_history.changed_by` are now `ON DELETE SET NULL`, so even a direct `delete from auth.users` no longer fails. Owners still see these orders (the RLS policy tests `customer_id = auth.uid()`, which is never true for null); no customer does.
- The account is marked `deletion_pending` with `deletion_requested_at`. A pending account is refused by checkout, join, leave, token registration and every RLS write behind the active-session helper (`PT409`, `ACCOUNT_LIFECYCLE_PENDING`), so signing in again with the same phone cannot recreate a profile, address or order. Calling it again returns the same confirmation and changes nothing.

**Auth user removal (the one step SQL cannot do).** SQL cannot call GoTrue's admin API, and whether the SECURITY DEFINER owner may delete from `auth.users` on a hosted project cannot be shown by local tests (they run as superuser). So the RPC leaves the `auth.users` row and the trusted `finish-account-deletions` Edge Function removes it (next section). `public.list_accounts_pending_auth_deletion(limit)` (service_role only) lists who is waiting, oldest first. Removing the user cascades the leftover account row and sessions and signs the person out everywhere; their orders stay, unlinked. The person is already unable to do anything while pending. **Manual fallback** (function not deployed, or it keeps failing): remove each listed user from the dashboard (Authentication, Users, Delete user) or with `auth.admin.deleteUser` and the service-role key from a trusted machine, after running `select public.prepare_account_auth_deletion('<id>');` in the SQL editor (the final cleanup; it answers `pending`) and afterwards `select public.complete_account_auth_deletion('<id>', null);` (records the completion; it answers `true`). **Before the first real deploy, confirm** that the admin delete succeeds for a user who has orders (it should, because of `SET NULL`), and that `FOR KEY SHARE` on `auth.users` works for the definer owner (see the #51 comments).

### Finish account deletions (Edge Function, #51 slice 2a)

Migration `20261126220000_finish_account_deletions.sql` (now folded into the baseline, #368) adds two service_role-only RPCs and a private completion table; the function is `supabase/functions/finish-account-deletions` ([notes](../supabase/functions/finish-account-deletions/README.md)). Nothing is deployed or scheduled by the repository.

1. **Secret.** Generate at least 32 random characters on a trusted machine and store them as a function secret: `supabase secrets set FINISH_ACCOUNT_DELETIONS_SECRET=<value>`. Never put it in chat, GitHub or a frontend variable. Use the exact value in Vault and in the function secret. The function reads it at startup, so redeploy after rotation. A trailing newline changes the value and causes HTTP 401 responses. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided to the function by Supabase. Optional: `FINISH_ACCOUNT_DELETIONS_BATCH` (accounts per page, 1 to 50, default 20).
2. **Deploy** after the migration is applied: `supabase functions deploy finish-account-deletions` (JWT verification is off in `config.toml`; the handler checks the secret first and answers 401 to anything else, including when the secret is missing or short).
3. **Schedule** it daily using pg_cron and pg_net or any trusted scheduler. The pg_cron schedule below runs at 03:47 UTC. Enable the extensions and store the secret in Vault so it is absent from the job text. Replace both placeholders before running the snippet. Avoid saving any query containing the real `vault.create_secret` call in SQL Editor history or saved queries. If the editor retains query text, run that statement from a trusted SQL client with history disabled.

   ```sql
   create extension if not exists pg_cron;
   create extension if not exists pg_net;
   create extension if not exists supabase_vault with schema vault;

   select vault.create_secret('<same function secret>', 'finish_account_deletions_secret');

   select cron.schedule('finish-account-deletions', '47 3 * * *', $job$
     select net.http_post(
       url := 'https://<project-ref>.supabase.co/functions/v1/finish-account-deletions',
       headers := jsonb_build_object(
         'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'finish_account_deletions_secret')
       ),
       timeout_milliseconds := 120000
     );
   $job$);
   ```

   Confirm the HTTP response in pg_net or Edge Function logs. A successful cron run only confirms the request was queued. An account already in progress can finish after the 120-second HTTP timeout. Raising the finisher's time budget in code above 120 seconds makes overrunning the pg_net timeout more likely. A manual run sends the same POST with the same Authorization header.

   **Rotation.** Between scheduled runs, update Vault first. Use a trusted SQL client with history disabled for the new value.

   ```sql
   select vault.update_secret(id, '<new function secret>')
   from vault.secrets
   where name = 'finish_account_deletions_secret';
   ```

   Then set `FINISH_ACCOUNT_DELETIONS_SECRET` to the same new value and redeploy the Edge Function. Confirm the next POST succeeds.
4. **What a run does.** For each pending account, oldest first, in pages of 20. After five pages or 100 seconds it starts no further accounts. The account already in progress can finish beyond that deadline, and a later run resumes any remaining work. For each account, `prepare_account_auth_deletion` repeats the active-data cleanup under the account lock and refuses an account that is not pending; then the Auth admin API deletes the user (a 404 means already gone and counts as done); then `complete_account_auth_deletion` confirms the `auth.users` row is gone and records the completion (`customer_lifecycle_private.account_deletion_completions`: the random account id and two timestamps, no personal data). Everything is idempotent, so a lost response or a rerun is safe. A failure on one account is counted and the others continue. The answer is JSON counts only (`listed`, `deleted`, `already_gone`, `skipped`, `failed`, `complete`): status 200, 500 when any account failed, 503 when the list could not be read. Logs hold fixed words only, never ids, phone numbers or tokens.
5. **Daily check.** Both of these should stay empty or recent: `select count(*), min(requested_at) from public.list_accounts_pending_auth_deletion(1000);` (alert when the oldest is more than two days old) and the function's logs (Edge Functions, Logs) for `failed`. Completions: `select count(*), max(completed_at) from customer_lifecycle_private.account_deletion_completions;`. A future status endpoint must authorize access to the request identifier before checking the completion record.

**Late writes and the finisher.** The RLS active-session helper takes no lock, so a profile, address or relationship written at the very moment of deletion can land after the first pass and survive on the pending account. Calling `request_account_deletion()` again removes it (the repeat call re-runs the cleanup), and the trusted finisher (the Edge Function, through `prepare_account_auth_deletion`) repeats the same cleanup immediately before deleting the Auth user. The Auth user's removal also cascades `profiles`, `customer_addresses` and the other user-keyed tables.

**Data that outlives the request until the Auth user is removed or purged.** The Auth system tables (identities with the phone, sessions, audit log entries) still hold the person until the Auth user is deleted, and `owner_login_attempts.phone` keeps a number for up to 90 days (section 8 purge). Run the finisher promptly and set an SLA or an alert on accounts that stay in `list_accounts_pending_auth_deletion()` for more than a day or two (for example a daily check that the list is empty or its oldest `requested_at` is recent).

**Retention (placeholder pending the lawyer, #195; DPDP Rule 8(3)).** When the link is cut (by the RPC or by the foreign key action) a trigger stamps `orders.customer_deleted_at`; the retention clock runs from that stamp, per order. `public.purge_deleted_customer_order_snapshots()` (service_role and the SQL editor only; returns the number purged) blanks the name, phone, address line and parts, saved-address reference, latitude, longitude and both distances of orders that are delivered or cancelled and whose stamp is older than the period, once (an order still in progress is never purged, however old, so a customer removed by a direct Auth delete cannot lose details the owner still needs; the owner can finish such an order), and stamps `customer_pii_purged_at`. Amounts, items, status, order number and times stay. CHECK constraints keep those fields required for every order that is not purged, and require them blank on a purged one.

- The period is one row: `customer_lifecycle_private.retention_settings.order_snapshot_retention`, default `365 days`, read at purge time, so changing it needs no code or migration. Change it in the SQL editor: `update customer_lifecycle_private.retention_settings set order_snapshot_retention = interval '540 days';` (it must be at least 1 day). A longer period holds orders back; a shorter one makes older ones due on the next run.
- Schedule it like the other purges in section 8 (see "Delete-account page, purge schedule and Play Console" below; nothing is scheduled by this change, so retention is not live until you do): `select cron.schedule('purge-deleted-customer-order-snapshots', '37 3 * * *', $$select public.purge_deleted_customer_order_snapshots()$$);` or run `select public.purge_deleted_customer_order_snapshots();` in the SQL editor now and then.
- The issue's "scrub immediately and keep permanently" plan was replaced by the owner's 26 Nov decision. The lawyer must still confirm which fields fall under rule 8(3), and what GST and income-tax record keeping needs; both the period and the field list live in one place each (the setting and the function).

### Delete-account page, purge schedule and Play Console (#51 slices A2 and A4)

Each customer site serves a public page at `/delete-account` (no login wall; both `vercel.json` files rewrite it to the app). Signed out it names the restaurant, what is deleted and what is kept, and asks for a WhatsApp code with `create_user:false`, so it never creates an account and shows the same "code sent" screen for an unknown number and for a known number inside Auth's resend cooldown. Signed in it runs the same confirm flow as the app and ends with "Your account is being deleted…" and "This completes within about a day" (the finisher runs daily; there is no status lookup).

1. **Play Console, Data safety, account deletion URL**, one per app:
   - Ammu Sammu: `https://<ammu-sammu-customer-domain>/delete-account`
   - Kokani Dine Inn: `https://<kokani-dine-inn-customer-domain>/delete-account`

   Replace the placeholders with each brand's production customer domain and open both URLs in a private window first.
2. **Schedule the purge** (retention is not live until this is done), after the sections above are in place:

   ```sql
   create extension if not exists pg_cron;
   select cron.schedule('purge-deleted-customer-order-snapshots', '37 3 * * *', $$select public.purge_deleted_customer_order_snapshots()$$);
   ```

3. **Daily check** (record the date and result in the release evidence; the latest run of each job must be `succeeded`):

   ```sql
   select distinct on (job.jobname) job.jobname, job.active, run.status, run.return_message, run.end_time
   from cron.job job
   left join cron.job_run_details run on run.jobid = job.jobid
   where job.jobname in ('purge-deleted-customer-order-snapshots', 'finish-account-deletions')
   order by job.jobname, run.start_time desc nulls last;
   ```

   For `finish-account-deletions` this only shows that the request was queued; also use the pending-list check in step 5 above.
4. **Launch check, the hosted answer for an unknown number.** The page relies on Auth refusing an unknown number with `create_user:false`. On the hosted project, with a number that has no account (and a valid CAPTCHA token if CAPTCHA is on), run `curl -si -X POST 'https://<project-ref>.supabase.co/auth/v1/otp' -H 'apikey: <publishable key>' -H 'Content-Type: application/json' -d '{"phone":"+91<unregistered number>","create_user":false,"gotrue_meta_security":{"captcha_token":"<token>"}}'`. Confirm it is **HTTP 422** with an `error_code` of `otp_disabled` and message "Signups not allowed for otp" (the app also accepts `signup_disabled` and 404 `user_not_found`). Record the exact body in the release evidence. If it differs, the page would show an error for unknown numbers: fix `isSignupRefusal` before launch. Then confirm no user was created (`select count(*) from auth.users where phone = '91<number>';` is 0), and that the page shows the normal code screen for that number. The raw API still tells 200 from 422 to anyone with the public key; that is inherent to Supabase phone auth and belongs in the privacy notes (#195), as does the small response-time difference (an unknown number sends no WhatsApp message).

**Services:** `requestAccountDeletion()` returns `{ customerId, state: 'deletion_pending', requestedAtISO }`. Errors: `ACCOUNT_HAS_ACTIVE_ORDER`, `ONLY_OWNER`, `SIGN_IN_REQUIRED`, `SESSION_CHANGED`, `CUSTOMER_REQUIRED`, `INVALID_RESPONSE`, `ACCOUNT_DELETION_FAILED`. A success only means the server finished: the screen must then sign out and clear device-local data (cart, preferences) itself. Retrying after a lost response is safe. Because the whole deletion is one transaction there are no half-finished stages to resume; the only later stage (removing the Auth user) is retried by listing what is still pending.

## Offers and discounts (#182, slice A: database and pricing)

Added by the migration `20261120070000_offers_and_pricing.sql`, now folded into the baseline (#368); the folded statements now live in the final-schema baseline parts. This slice is the
database and the services only: no owner or customer screens (slices B and C), and no dish-level offers (slice D, see [Dish-level offers](#dish-level-offers-database-and-pricing-182-slice-d1); it widens the `kind` check). Nothing here is applied to a remote project by agents.

- `public.offers` (per restaurant) holds order-level offers: `percent` (1 to 90), `flat` (Rs 1 to Rs 1,000) and `free_delivery`,
  `automatic` or by `code`. Owners (admin members) manage their own restaurant's rows through RLS; nobody else has table access.
  Once an offer has been redeemed its terms are locked by a trigger (name, end date and `paused` stay editable). Offers are never deleted: owners pause, resume or end them, and clients have no DELETE grant or policy.
  A code is stored upper case and is unique among the restaurant's not-ended offers. Daily windows are evaluated in Asia/Kolkata.
- Customers never list codes. `public.list_active_offers(slug)` (also for signed-out visitors) returns active automatic offers only,
  with no code, limit or count. `public.check_offer_code(slug, code)` checks one code. `public.quote_order(slug, items, code)` returns the
  server's quote (there was no server-side quote before; the client built one and `place_order` compared it). `public.place_order`
  gained an optional `p_offer_code`; the six-argument form remains for clients built before offers.
- One order-level offer per order: a valid code if sent (never silently replaced), else the best eligible automatic offer (largest
  discount; ties go to the earliest created, then the lowest id). Minimums are checked against the pre-discount subtotal. Uses count
  only non-cancelled orders (`offer_redemptions` joined to `orders`), so cancelling an order gives its use back with no extra code.
- The quote has exactly its old keys when no offer applies. With an offer it adds `discount_paise` and `offer` (`id`, `name`, `code`,
  `kind`); `orders.total_paise = subtotal_paise + delivery_fee_paise - discount_paise` and the order keeps the offer snapshot. An offer
  that stops applying between quote and place returns the outcome `offer_changed` (with a `reason` and the new `pricing`) and the key is
  terminal, like `pricing_changed`; replays return the stored order. A malformed offer id in the accepted pricing is just reason `changed`.
  When the code lookup at place time is rate limited, the outcome is `offer_changed` with reason `rate_limited` and `retry_after_seconds`;
  the wait is stored with the rejection so a replay returns it unchanged, the key stays terminal (retry after the wait with a fresh key),
  and the services raise `OFFER_RATE_LIMITED` (with `retryAfterSeconds` and the repriced cart) rather than `OFFER_CHANGED`. The request hash includes the normalised code only when one is sent.
- Code lookups are rate limited per customer: 10 rejected lookups in 10 minutes (`offers_private.code_attempts`; only rejected lookups
  are logged, so lookups that find an applicable code are not counted; limited lookups are not logged either, so they never extend the wait). `check_offer_code`, `quote_order` and
  `place_order` all use the same limit, so none of them can be used to guess codes.
- Lock order, extending the checkout order above: **users KEY SHARE, sessions SHARE, accounts FOR UPDATE, business SHARE, advisory
  checkout key, advisory code-attempt key (customer; only when a code is sent), advisory offer keys in ascending id order, then
  address/menu/order rows**. Without a code, every not-ended automatic offer of the restaurant is locked and only those are considered.
  The account lock already serialises one customer's orders (per-customer limits and first order only); the offer locks cover the total
  limit across customers. `quote_order` and `check_offer_code` take only the code-attempt key. Cancelling takes no offer lock.
  An owner's UPDATE of an offer takes the same offer key inside the trigger (before it checks for redemptions), so the edit lock
  cannot be beaten by a first redemption in flight: the edit waits for the open checkout, then sees the redemption and is refused. For a
  single-offer UPDATE it holds only that key and the offer row lock, and checkout's foreign keys take KEY SHARE, which that lock does not
  conflict with, so they cannot form a cycle. That claim is for UPDATE only: a statement that edits several offers locks their keys in
  scan order, so either side of a bulk UPDATE racing a checkout can be chosen as the deadlock victim (SQLSTATE 40P01). Slice B must edit one
  offer per statement. Offers are never deleted (there is no DELETE grant, policy or trigger): a DELETE locks the row FOR UPDATE before any
  trigger runs, which conflicts with checkout's KEY SHARE and made the checkout a deadlock victim.
- `orders.offer_id` is a composite foreign key `(business_id, offer_id)` to `offers (business_id, id)`, so an order can only name an offer
  of its own restaurant.
- Offer tables are not in any Realtime publication. `tests/database/offers.sql` and `offers-races.sh` cover the above.

### Offers, owners' app (#182, slice B)

Screens and services, plus one later migration: no customer screens, no dish-level offers. Owners reach **Offers** from Settings.

- `listOffers` reads the restaurant's `offers`, then usage in one call to `offer_usage_stats` (migration `20261125000000_offer_usage_stats.sql`, #186, now folded into the baseline, #368):
  a security-invoker aggregate per offer, so RLS still means only an owner sees any rows, backed by the index `offer_redemptions (business_id, offer_id)`. Uses and
  "given" count non-cancelled orders only. Terms are shown locked once ANY redemption exists, even on a since-cancelled order, because that is what the
  trigger locks on. Status is derived as ended, used up, paused, scheduled, active, in that order.
- Writes (`createOffer`, `updateOffer`, `pauseOffer`, `resumeOffer`, `endOffer`) each touch exactly one offer per statement, are guarded by `version = expectedVersion`
  (no row back is `OFFER_STALE`, or `OFFER_MISSING` if the offer is gone), and retry once on 40P01 or 40001. There is no delete method; DELETE is revoked.
- Error codes: a check violation becomes an `OfferValidationError` with the field named by the constraint; PT409 `OFFER_LOCKED` is `OFFER_LOCKED`; 23505 is `OFFER_CODE_TAKEN`.
- Ending sends `ends_at = 'now'`, so the database clock decides, not the phone's. An offer that has not started also has its start cleared, since an end cannot precede it.
- Times are typed and shown in India time (`YYYY-MM-DD HH:MM`). `tests/browser/owner-offers182.mjs` runs in the `inbox-leave` shard.

### Offers, customer cart (#182, slice C)

- Signed in, the cart is priced by the server: `quote_order` (debounced) supplies the discount, offer and nudge, and `capturePricing` copies the server's `discount_paise` and `offer` into the accepted pricing. Without them `place_order` answers `pricing_changed` for every cart an automatic offer applies to.
- A refused code is dropped and never re-sent (each rejected lookup counts toward 10 per 10 minutes). The saved attempt keeps the code, so recovery replays the same request. `OFFER_CHANGED` / `OFFER_RATE_LIMITED` release the spent attempt, show the reason and repriced total, and wait for another tap on Place order.
- Signed-out visitors see the active automatic offer on the menu and in the cart ("Sign in to apply"); there is no code entry. Order receipts and the owners' order details show the discount; "Collect in cash" is the discounted `total_paise`.

### Dish-level offers, database and pricing (#182, slice D1)

Added by the migration `20261215120000_dish_offers.sql`, now folded into the baseline (#368), so it is part of the first migration push and nothing has to be applied separately before the services or screens of slices D2 to D4 ship. Database only: no client, services or screen change. Nothing here is applied to a remote project by agents. Owner decisions are recorded on #182 (14 Dec 2026).

- **Scope.** The only dish kind is `dish_price`: a special price (Rs 0 up to but excluding the dish's current menu price) on chosen dishes, with the usual daily window and weekdays in India time, start and end, total uses, uses per customer and first order only. It is automatic only (no code) and has no minimum order (the `offers` check requires `apply_mode = 'automatic'` and `min_order_paise = 0`). `bogo` stays refused. `list_active_offers` only gained a kind filter, so clients built before dish offers never see a dish offer; they have `public.list_active_dish_offers(slug)` (signed-out callers allowed; never codes, counts or per-customer/total limits).
- **Tables.** `public.offer_dishes (offer_id, business_id, menu_item_id, special_price_paise)`: composite foreign keys to `offers (business_id, id)` and `menu_items (business_id, id)`, so a row can never cross restaurants. The menu foreign key is `ON DELETE RESTRICT`: a dish that is in an offer cannot be deleted; the owner marks it unavailable instead. Owners read their own rows; **no client can write the table**. `order_items` gained `dish_discount_paise` and the dish offer snapshot (`dish_offer_id`, `_name`, `_kind`, `_price_paise`) with checks that forge nothing: `unit_price_paise` stays the menu price and `line_total_paise = unit * quantity - dish_discount_paise`. `orders` gained `dish_discount_paise`; `orders.subtotal_paise` is now the **effective** subtotal (after special prices), so `total = subtotal + delivery fee - discount` is unchanged and `discount_paise` and the `offer_*` snapshot stay order-level only. No existing row is reinterpreted. `offer_redemptions` now allows one row per distinct offer per order (`scope` `order` or `dish`, plus the redemption's own `discount_paise`, backfilled from the order for existing rows; at most one `order` row per order); `offer_usage_stats` keeps its output keys and sums that column.
- **Owner writes.** `public.save_offer_dishes(offer_id, expected_version, dishes)` replaces the set atomically (1 to 50 dishes, each `{menu_item_id, special_price_paise}`; the offer must be a dish offer of the caller's restaurant). It is refused with `PT409` `OFFER_LOCKED` once the offer has any redemption, `40001` when the offer's version moved, and `22023` (detail `DISH_COUNT`, `DISH_INVALID`, `DISH_DUPLICATE`, `DISH_NOT_FOUND`, `PRICE_NOT_BELOW_MENU`, `NOT_DISH_OFFER`) for bad input. It bumps the offer's version. An offer that has dishes cannot change kind.
- **Pricing.** `offers_private.apply_dish_offers` runs after `price_items` (untouched) in both `quote_order` and `place_order`, with one clock reading. Per line, the candidates are the automatic dish offers that pass `evaluate` (paused, ended, not started, window, used up, first order only, per-customer limit) and name the dish with a special price **below** its current menu price; the lowest special price wins (ties: earliest created, then lowest id), never combined. If the owner later raises or lowers the menu price, the offer simply stops applying when the special price is no longer below it.
- **Coupon rule (Swiggy style).** Dishes that received a special price are left out of order-level offers. Percent and flat discounts, an order-level offer's minimum order, and the choice of the best automatic offer all use the **eligible** subtotal (lines with no dish offer); the discount never exceeds it. The restaurant's own minimum order counts the whole cart at the **effective** prices. A cart where every dish has a special price gets no percent or flat discount; free delivery still applies when its own minimum is met (a minimum of 0 always is). A cart with no dish offer has eligible = effective, so it prices exactly as before.
- **Quote and order shape.** A cart **without** a dish offer returns exactly the old keys, values and request hash. When a dish offer applies, the dish line gains `dish_discount_paise` and `dish_offer {id, name, kind, price_paise}` (its `line_total_paise` is the price paid), and the pricing gains `dish_discount_paise`; the placed order and its replay gain `dish_discount_paise` only when it is above 0. An accepted pricing that names a dish offer no longer applied on that line returns `offer_changed` with that offer's reason (for example `outside_window`, `paused`, `used_up`), or `changed` when the id is not one of the restaurant's dish offers (malformed ids included, never a cast error); a price-only change (the menu price moved, a better offer took the line) stays `pricing_changed`. **Old clients:** a client built before this slice validates `line_total_paise = unit_price_paise * quantity`, so it rejects a quote that contains a dish offer. That is fail-closed (no wrong price is shown or placed), and D2 adds the new validators. **Do not create any dish offer on a project before D2 and D4 are both released.** There is no owner screen for dish offers yet, so only SQL can create one; the owner offers services in `packages/services` still validate `offers.kind` against the three order-level kinds until D4, so an owner screen would fail closed on a project that holds a dish offer, and old customer clients reject its quote as above.
- **Lock order** (extends the offers order above): users KEY SHARE, sessions SHARE, accounts FOR UPDATE, business SHARE, advisory checkout key, advisory code-attempt key (only when a code is sent), **advisory offer keys in ascending id order** (now every not-ended automatic offer, dish offers included, plus the code offer when a code is sent, in one pass), then address, menu and order rows. `save_offer_dishes` takes users, sessions, the offer's advisory key, the offer row FOR NO KEY UPDATE and the dishes' menu rows FOR SHARE, the same offer-key-before-menu order as checkout. A checkout in flight holds the offer key, so a dish edit waits for it and is then refused; an edit in flight makes the checkout wait and then reprice (`pricing_changed`). The menu foreign key is RESTRICT because a cascading trigger that took the advisory key would invert this order.
- **Tests.** `tests/database/offers-dish.sql` (in `run.sh`) and `tests/database/offers-dish-races.sh` (sourced by `run.sh` after the slice A races): limits under contention, a dish edit against a first redemption in flight in both directions, a dish offer locked together with an order-level offer and a code (a deadlock would fail a session), cancel then reuse, and customers who send a valid code still getting the dish offer. `offers-dish.sql` also covers a valid code plus a dish line, the rejected-code fallback (eligible subtotal) and one offer on two lines (one redemption). 

## Opening hours (#253, slice 1: database and services)

No screens in this slice; one migration (`20261126200000_opening_hours.sql`, now folded into the baseline, #368), services and core helpers.

- `businesses.opens_at` and `closes_at` are `time(0)` in India time (Asia/Kolkata), whole minutes, one window per day. Both null means no hours (open all day), which is also what the seed and every fresh restaurant row has until set. The window is `[opens_at, closes_at)`: opening inclusive, closing exclusive. `closes_at = 00:00` means midnight at the end of the day (Kokani Dine Inn is 11:00 to 00:00); `24:00` is never stored (the owner RPC turns it into 00:00; the check rejects it). The check also rejects half a window, an empty window (`opens_at = closes_at`) and a window that crosses midnight into the next day.
- The migration sets Kokani Dine Inn 11:00 to 00:00 and Ammu Sammu 09:00 to 19:30 only where both columns are null and the row exists; for a fresh project see the SQL in [Supabase and launch data](#supabase-and-launch-data), step 5.
- `public.business_open_at(opens, closes, at)` is the pure window test; `public.business_open_now(business_id, at default now())` reads the business (unknown means closed). Both are readable by guests.
- Enforcement is `offers_private.price_items`, which `quote_order` and `place_order` both call. `place_order` reaches it only after its replay and stored-rejection lookups, so an order already placed still replays outside hours, and the owner's switch (`accepting_orders`, #58) is checked first. Outside hours it raises SQLSTATE `PT409` (HTTP 409, like the switch) with DETAIL `OUTSIDE_HOURS` and HINT the opening time as `HH:MM`; nothing is written and the idempotency key is not consumed. Services raise `OutsideHoursError` (code `NOT_ACCEPTING_ORDERS`, `reason: 'OUTSIDE_HOURS'`, `opensAt`, `opensAtLabel`) from both `quoteOrder` and `placeOrder`.
- Owners edit hours with `public.save_opening_hours(slug, opens, closes, expected_version)` (services: `saveOpeningHours`), a separate RPC so `save_restaurant_settings` keeps its signature. It uses the same checks and lock order as `save_restaurant_settings` (users KEY SHARE, sessions SHARE through `require_active_session`, the business row FOR NO KEY UPDATE, the owner's membership FOR SHARE), the same `settings_version`, and the version trigger now also fires on `opens_at` and `closes_at`, so an open settings form and an open hours form each go stale when the other saves (`SETTINGS_CHANGED`). Both null clears the hours. Checkout holds the business row FOR SHARE, so a checkout in flight finishes before an edit lands. No new lock.
- `tests/database/opening-hours.sql` runs last in the shared-fixture chain. The transaction clock cannot be faked, so boundaries are proven on `business_open_at` with explicit instants and enforcement with windows built around the current India time (checked for every minute of the day).

## Appendix: local development fixtures (#212)

The committed `supabase/config.toml` is what any tool reading this repository sees, so it carries only production-safe values. Local fixtures
live in `supabase/config.local.toml`: test numbers `919999900001` and `919999900002` that accept `123456` and skip the hook, CAPTCHA off, and the
Send SMS disabled. To run the local stack with them:

1. Put `SUPABASE_AUTH_HOOK_SEND_SMS_SECRET=v1,whsec_<base64>` in `supabase/.env.local` (git-ignored). Pass the same value as `SEND_SMS_HOOK_SECRET` to `supabase functions serve --env-file`.
2. `npm run supabase:local-config` merges the overlay over the committed file into `.supabase-local/supabase/config.toml` (git-ignored, with a "GENERATED, LOCAL ONLY" header) and links `migrations`, `functions`, `seed.sql` and `.env.local` beside it.
3. `supabase start --workdir .supabase-local` (confirm your CLI supports `--workdir` with `supabase start --help`; unverified here, and CI does not run the CLI).

Never link or push the generated workdir. `npm run check:hosted-auth` runs in App CI and fails if the committed config: has entries in
`[auth.sms.test_otp]`; does not enable CAPTCHA with `env(SUPABASE_AUTH_CAPTCHA_SECRET)`; enables any hook other than Send SMS, or omits the enabled Send SMS hook with its target-specific
URI and secret references; sets `site_url` or `additional_redirect_urls` to a non-https, localhost, 127.x or `host.docker.internal` value; or uses TOML
this strict checker does not understand (multi-line or single-quoted strings, inline tables, dotted keys, `[[arrays]]`, duplicates, reserved names).
The committed check inspects the file only; the live check inspects the target Auth settings. Manual verification is covered by launch
step 5a. It is a required merge gate only once branch protection (#215) is configured.

### Customer phone change (#45)

In the apps this is **Change number** on Edit profile (both restaurants, customers
only). The customer enters the new number; when the server answers
`reauthentication_required` the screen first asks for a WhatsApp code to the
current number (a fresh login), then sends the new number its code by itself.
Resending waits 30 seconds on screen; a rate limit is explained as three codes in
15 minutes. Cancel leaves the number unchanged and asks first only if something
was typed.

The customer signs in again with a code to the current number before calling
`services.auth.startPhoneChange(newPhone)`. The Edge Function checks that the
current session used OTP less than five minutes ago, the JWT phone still matches
Auth, and the session still belongs to that account. The code for the new number
uses the same signed Send SMS hook and WhatsApp template as login.
`services.auth.confirmPhoneChange(newPhone, code)` uses Auth's `phone_change`
verification and installs the session returned for the same user. The change
sends no notification to the old number. Verification retains the user ID, so
profiles, saved addresses, restaurant links, and order ownership follow the
account across both apps. Stored order phones remain historical snapshots. Other
devices keep their normal Supabase session and refresh behavior.

**Before exposing the flow:** deploy the forward migration and both updated Edge
Functions together. Phone confirmations must be enabled in Auth
(`phone_autoconfirm: false` from `/auth/v1/settings`), and Phone must be enabled
with Email disabled. The Edge Function fails closed when these settings differ.
Keep the signed Send SMS hook enabled and hosted fixed test OTPs disabled.
The documented OTP hook payload identifies the recipient as `user.phone`; the
current upstream GoTrue phone confirmation code also populates `sms.phone`
with the actual recipient. The hook uses the explicit recipient to authorize a
send to the new number. A disposable GoTrue v2.199.0 instance confirmed the
recipient fields for login, login during a pending change, and a change request,
and confirmed that `phone_change` verification keeps the same user ID. That run
used a synthetic SQL hook. Signed HTTP fixtures cover a login payload that omits
`sms.phone`. Hosted Auth's actual payload and WhatsApp delivery still need the
staging check in step 5a. Local fixed-OTP fixtures skip the hook.

**Availability disclosure:** a freshly authenticated customer can distinguish an
occupied number from an available one. The Edge Function charges every lookup,
including collisions, against three starts per customer and twelve per trusted
Cloudflare IP per 15 minutes. A destination can incur up to three admitted
provider attempts per hour across all accounts, including failed or uncertain
sends. An admitted send has a 30-second cooldown. The availability RPCs are
service-role only. The destination and IP use unsalted SHA-256 matching keys:
numbers and IPv4 addresses are enumerable, so treat the records as sensitive.
Schedule the hourly purge in step 8 to remove rows older than two hours, even
when a customer never returns. The signed SMS hook refuses a
phone-change send without an admission. Supabase Auth's own user-update route
still applies its native duplicate check before the hook, with its own gateway
limits. The application rate limit covers the application endpoint.
