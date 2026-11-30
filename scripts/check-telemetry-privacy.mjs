import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { serveWeb } from './serve-web.mjs';
import { offerRpcMock } from '../tests/browser/offer-mocks.mjs';
import { otpSignIn, profilesUnavailable } from '../tests/browser/otp-login.mjs';

const api = 'https://market-fixture.supabase.co';
const firebaseAppId = '1:247000000001:web:2470000000000000000001';
const measurementId = 'G-FIXTURE247';
const sentryHost = 'o1.ingest.sentry.io';
const existingWebRoot = process.env.TELEMETRY_WEB_ROOT;
// Only this browser shard rebuilds with provider fixtures. Other shards use the standard unconfigured artifact.
if (!existingWebRoot) execFileSync(process.execPath, ['scripts/export-web.mjs', 'ammu-sammu-customer'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    EXPO_PUBLIC_SUPABASE_URL: api,
    EXPO_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture_only',
    EXPO_PUBLIC_TURNSTILE_SITE_KEY: '',
    EXPO_PUBLIC_FIREBASE_API_KEY: 'telemetry-fixture-api-key',
    EXPO_PUBLIC_FIREBASE_PROJECT_ID: 'telemetry-fixture',
    EXPO_PUBLIC_FIREBASE_APP_ID: firebaseAppId,
    EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: '247000000001',
    EXPO_PUBLIC_FIREBASE_MEASUREMENT_ID: measurementId,
    EXPO_PUBLIC_FIREBASE_ANALYTICS_STREAM_VERIFIED: 'true',
    EXPO_PUBLIC_FIREBASE_VAPID_KEY: '',
    EXPO_PUBLIC_SENTRY_DSN: `https://telemetryfixture@${sentryHost}/1`,
  },
});

const user = { id: '24700000-0000-4000-8000-000000000001', aud: 'authenticated', role: 'authenticated',
  email: 'telemetry@example.test', phone: '919876543210', app_metadata: {}, user_metadata: {}, identities: [] };
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: user.id, aud: 'authenticated', role: 'authenticated',
  session_id: user.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: 'fixture', expires_in: 3600, token_type: 'bearer', user };
const orderId = '24700000-0000-4000-8000-000000000002';
const business = { id: '24700000-0000-4000-8000-000000000003', slug: 'ammu-sammu', name: 'Ammu Sammu',
  delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
const category = { id: '24700000-0000-4000-8000-000000000004', name: 'Meals', sort_order: 0 };
const item = { id: '24700000-0000-4000-8000-000000000005', name: 'Fixture meal', description: 'Synthetic meal',
  category_id: category.id, menu_categories: category, price_paise: 10000, available: true, is_demo: false, sort_order: 0 };
const home = { latitude: 17.719, longitude: 73.397 };
const address = { id: '24700000-0000-4000-8000-000000000006', label: 'home', house: 'Flat 3', street_area: 'Fixture road',
  ...home, location_source: 'pin', version: 1, updated_at: '2026-11-27T00:00:00Z', in_area: true, distance_m: 1200 };
const authToken = { token: 'fixture-installation-auth-token', expiresIn: '604800s' };
let placed;
const loggingHosts = new Set(['firebaselogging.googleapis.com', 'firebaselogging-pa.googleapis.com']);
const loggingRequests = [], sentryEvents = [], providerRequests = [], unexpected = [];
const server = await serveWeb(existingWebRoot || 'apps/ammu-sammu-customer/dist/web');
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 },
    permissions: ['geolocation'], geolocation: { ...home, accuracy: 10 } });
  await context.routeWebSocket(/.*/, socket => {
    if (new URL(socket.url()).origin !== api.replace('https:', 'wss:')) {
      unexpected.push(socket.url());
      socket.close();
      return;
    }
    socket.onMessage(message => {
      const data = JSON.parse(String(message));
      const [join, ref, topic, event, payload] = Array.isArray(data) ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
      if (['phx_join', 'phx_leave', 'heartbeat'].includes(event)) {
        const changes = (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 }));
        const response = { status: 'ok', response: { postgres_changes: changes } };
        socket.send(JSON.stringify(Array.isArray(data) ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
      }
    });
  });
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === new URL(server.url).origin) return route.fallback();
    const json = value => route.fulfill({ json: value, headers: { 'access-control-allow-origin': '*' } });
    if (url.origin === api) {
      const offers = offerRpcMock(url, json);
      if (offers) return offers;
      switch (url.pathname) {
        case '/auth/v1/token': return json(session);
        case '/auth/v1/user': return json(user);
        case '/rest/v1/businesses': return json(business);
        case '/rest/v1/menu_categories': return json([category]);
        case '/rest/v1/menu_items': return json([item]);
        case '/rest/v1/customer_businesses': return json([]);
        case '/rest/v1/profiles': return profilesUnavailable(route);
        case '/rest/v1/rpc/customer_notification_unread_count': return json(0);
        case '/rest/v1/rpc/list_addresses': return json([address]);
        case '/rest/v1/orders': return json(url.searchParams.has('id') ? placed : placed ? [placed] : []);
        case '/rest/v1/rpc/place_order': {
          const body = request.postDataJSON(), terms = body.p_accepted_pricing;
          placed = { id: orderId, business_id: business.id, customer_id: user.id, status: 'placed', version: 1,
            created_at: '2026-11-27T00:00:00Z', subtotal_paise: terms.subtotal_paise, delivery_fee_paise: terms.delivery_fee_paise,
            total_paise: terms.total_paise, customer_name: body.p_delivery.name, customer_phone: body.p_delivery.phone,
            delivery_address_line: 'Flat 3, Fixture road', order_items: terms.lines.map(line => ({ menu_item_id: line.menu_item_id,
              diet: null, name: item.name, quantity: line.quantity, unit_price_paise: line.unit_price_paise, line_total_paise: line.line_total_paise })),
            order_status_history: [] };
          return json({ outcome: 'placed', id: orderId });
        }
      }
    }
    if (['firebase.googleapis.com', 'firebaseinstallations.googleapis.com', 'firebaseremoteconfig.googleapis.com',
      'www.googletagmanager.com', sentryHost].includes(url.hostname) || loggingHosts.has(url.hostname)) {
      providerRequests.push(url.hostname);
      if (loggingHosts.has(url.hostname)) loggingRequests.push(`${url.hostname}${url.pathname}`);
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: {
        'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '',
      } });
      if (url.hostname === 'firebase.googleapis.com') return json({ appId: firebaseAppId, measurementId });
      if (url.hostname === 'firebaseinstallations.googleapis.com') {
        return json(url.pathname.endsWith(':generate') ? authToken : {
          fid: 'c247000000000000000001', refreshToken: 'fixture-installation-refresh', authToken,
        });
      }
      if (url.hostname === 'firebaseremoteconfig.googleapis.com') {
        return json({ entries: { fpr_enabled: 'true', fpr_vc_trace_sampling_rate: '1', fpr_vc_network_request_sampling_rate: '1' } });
      }
      if (url.hostname === 'www.googletagmanager.com') {
        // The real Firebase adapter queues GA commands. This local tag stand-in supplies the two cookies to clear.
        return route.fulfill({ contentType: 'application/javascript', body: "document.cookie = '_ga=fixture; path=/'; document.cookie = '_ga_FIXTURE247=fixture; path=/';" });
      }
      if (url.hostname === sentryHost) sentryEvents.push(request.postData());
      return json({});
    }
    unexpected.push(`${request.method()} ${url.origin}${url.pathname}`);
    return route.abort();
  });

  const page = await context.newPage();
  const visible = locator => locator.filter({ visible: true });
  const button = name => visible(page.getByRole('button', { name, exact: true }));
  const message = value => visible(page.getByText(value, { exact: true }));
  const openAccount = async () => {
    await button('Account').click();
    if (await button('Account settings').count()) await button('Account settings').click();
  };
  const hasEvent = name => page.waitForFunction(eventName => window.dataLayer?.some(entry => entry[0] === 'event' && entry[1] === eventName), name);
  const sendFixtureError = () => page.evaluate(() => {
    const error = new Error('Synthetic test error for Asha Patil');
    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }));
  });
  await page.goto(server.url);
  await openAccount();
  await otpSignIn(page);
  await button('Sign out').waitFor();
  assert.deepEqual(providerRequests, [], 'consent starts off');
  await page.clock.install();
  await button('Turn analytics on').click();
  await message('Analytics is on.').waitFor();
  await hasEvent('app_open');
  await page.waitForFunction(() => document.cookie.includes('_ga_FIXTURE247='));
  const firstError = page.waitForRequest(request => new URL(request.url()).hostname === sentryHost && request.method() === 'POST');
  await sendFixtureError();
  await page.clock.runFor(250);
  await firstError;

  await page.goto(server.url, { waitUntil: 'networkidle' });
  await hasEvent('app_open');
  await button('Add to cart').click();
  await visible(page.getByRole('button', { name: /^Cart \(/ })).click();
  await visible(page.getByLabel('Name', { exact: true })).fill('Asha Patil');
  await message('Deliver to Home').waitFor();
  await button('Place order').click();
  await page.waitForURL(`**/orders/${orderId}`);
  assert.ok(placed, 'checkout reached the order write');
  await hasEvent('order_completed');
  // Firebase Performance used periodic dispatch. Advance more than two dispatch intervals after a completed checkout.
  await page.clock.runFor(25_000);
  assert.deepEqual(loggingRequests, [], 'checkout with consent on must send zero Firebase Performance logging requests');
  assert.equal(sentryEvents.length, 1, 'only the fixture error reached Sentry');
  assert.match(sentryEvents[0], /Error details removed/);
  assert.doesNotMatch(sentryEvents[0], /Asha Patil/);

  await openAccount();
  await button('Turn analytics off').click();
  await message('Analytics is off.').waitFor();
  assert.equal((await context.cookies(server.url)).some(cookie => /^_ga(?:_|$)/.test(cookie.name)), false, 'withdrawal clears analytics cookies');
  const providerCount = providerRequests.length;
  await sendFixtureError();
  await page.clock.runFor(25_000);
  assert.equal(providerRequests.length, providerCount, 'no new provider requests after withdrawal');
  assert.deepEqual(unexpected, []);
  console.log('PASS: opted-in checkout sends zero Firebase Performance requests, and withdrawal clears analytics cookies and stops new reports');
} finally {
  await browser?.close();
  await server.close();
}
