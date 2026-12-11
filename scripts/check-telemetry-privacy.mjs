import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright';
import { serveWeb } from './serve-web.mjs';
import { offerRpcMock } from '../tests/browser/offer-mocks.mjs';
import { otpSignIn, profilesUnavailable } from '../tests/browser/otp-login.mjs';
import { MAX_BYTES, parsePerformanceBatch } from '../supabase/functions/_shared/performance.ts';

const api = 'https://market-fixture.supabase.co';
const performancePath = '/functions/v1/performance-collector';
const performanceBatches = [];
let performanceRequests = 0;
const firebaseAppId = '1:247000000001:web:2470000000000000000001';
const measurementId = 'G-FIXTURE247';
const sentryHost = 'o1.ingest.sentry.io';
const release = 'telemetry-fixture-release';
const tagHost = 'www.googletagmanager.com';
const brand = process.env.TELEMETRY_BRAND || 'ammu-sammu';
assert.ok(['ammu-sammu', 'kokani-dine-inn'].includes(brand), 'TELEMETRY_BRAND must be a customer brand');
const app = `${brand}-customer`;
const negativeControl = process.argv.includes('--negative-control');
// Run node scripts/check-telemetry-privacy.mjs to build and test the configured fixture.
// TELEMETRY_WEB_ROOT=apps/ammu-sammu-customer/dist/web reuses that export on later runs.
// The standard App CI web-builds artifact lacks the synthetic telemetry configuration.
// TELEMETRY_GTAG_DIR can reuse a local gtag.js copy for G-FIXTURE247.
const existingWebRoot = process.env.TELEMETRY_WEB_ROOT;
const existingTagDirectory = process.env.TELEMETRY_GTAG_DIR;
// Fetch deployment-independent Google code before opening Chromium. Provider requests made by
// the browser are fulfilled from these local bytes and never forwarded.
const tagScript = existingTagDirectory ? readFileSync(join(existingTagDirectory, 'gtag.js')) :
  execFileSync('curl', ['--fail', '--silent', '--show-error', '--retry', '2', '--max-time', '20',
    `https://${tagHost}/gtag/js?id=${measurementId}`], { maxBuffer: 2 * 1024 * 1024 });
assert.ok(tagScript.includes(measurementId), 'gtag.js must configure the synthetic GA stream');
// Only this browser shard rebuilds with provider fixtures. Other shards use the standard unconfigured artifact.
if (!existingWebRoot) execFileSync(process.execPath, ['scripts/export-web.mjs', app], {
  stdio: 'inherit',
  env: {
    ...process.env,
    EXPO_PUBLIC_SUPABASE_URL: api,
    EXPO_PUBLIC_PERFORMANCE_COLLECTOR_ENABLED: 'true',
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
    EXPO_PUBLIC_SENTRY_RELEASE: release,
  },
});

const orderId = '24700000-0000-4000-8000-000000000002';
const canaries = {
  'English name': 'Asha Patil',
  'lowercase name': 'asha patil',
  'partial name': 'Patil',
  'Devanagari name': 'आशा पाटील',
  'address': '12 Mango Lane, Fixture East',
  'international phone': '+919865432718',
  'local phone': '9865432718',
  'order UUID': orderId,
  'query canary': 'zq7x-private-fixture-279',
};
const user = { id: '24700000-0000-4000-8000-000000000001', aud: 'authenticated', role: 'authenticated',
  email: 'telemetry@example.test', phone: canaries['international phone'].slice(1),
  app_metadata: {}, user_metadata: {}, identities: [] };
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: user.id, aud: 'authenticated', role: 'authenticated',
  session_id: user.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: 'fixture', expires_in: 3600, token_type: 'bearer', user };
const business = { id: '24700000-0000-4000-8000-000000000003', slug: brand, name: brand === 'ammu-sammu' ? 'Ammu Sammu' : 'Kokani Dine Inn',
  delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
const category = { id: '24700000-0000-4000-8000-000000000004', name: 'Meals', sort_order: 0 };
const item = { id: '24700000-0000-4000-8000-000000000005', name: 'Fixture meal', description: 'Synthetic meal',
  category_id: category.id, menu_categories: category, price_paise: 10000, available: true, is_demo: false, sort_order: 0 };
const home = { latitude: 17.719, longitude: 73.397 };
const address = { id: '24700000-0000-4000-8000-000000000006', label: 'home', house: canaries.address, street_area: 'Fixture road',
  ...home, location_source: 'pin', version: 1, updated_at: '2026-11-27T00:00:00Z', in_area: true, distance_m: 1200 };
const authToken = { token: 'fixture-installation-auth-token', expiresIn: '604800s' };
let placed;
const loggingHosts = new Set(['firebaselogging.googleapis.com', 'firebaselogging-pa.googleapis.com']);
const firebaseHosts = new Set(['firebase.googleapis.com', 'firebaseinstallations.googleapis.com',
  'firebaseremoteconfig.googleapis.com', 'fcmregistrations.googleapis.com', ...loggingHosts]);
const isGoogleAnalytics = host => host === 'google-analytics.com' || host.endsWith('.google-analytics.com') ||
  host === 'analytics.google.com' || host.endsWith('.analytics.google.com');
const isGoogleTag = host => host === 'googletagmanager.com' || host.endsWith('.googletagmanager.com');
const isSentryIngest = host => /(?:^|\.)ingest(?:\.[a-z]+)?\.sentry\.io$/.test(host);
const isGoogleCollect = url => /^\/g\/(?:s\/)?collect$/.test(url.pathname) &&
  (isGoogleAnalytics(url.hostname) || url.hostname === 'www.google.com');
const isProvider = url => firebaseHosts.has(url.hostname) || isGoogleAnalytics(url.hostname) ||
  isGoogleTag(url.hostname) || isGoogleCollect(url) || isSentryIngest(url.hostname);
const normalizeEscapes = value => value.replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase());
const formEncode = value => new URLSearchParams({ v: value }).toString().slice(2);
const canaryForms = Object.entries(canaries).map(([label, value]) => {
  const bytes = Buffer.from(value);
  const base64 = bytes.toString('base64');
  return [label, new Set([value, encodeURIComponent(value), formEncode(value), base64,
    base64.replace(/=+$/, ''), bytes.toString('base64url'), encodeURIComponent(base64)].map(normalizeEscapes))];
});
const loggingRequests = [], sentryEvents = [], providerRequests = [], unexpected = [], leaks = [];
const analyticsEvents = new Set();
const diagnosticRequests = [], controlLeaks = [];
let controlProbes = [];
let analyticsReports = 0;
let tagGate;

function inspect(detectedLeaks, host, field, value) {
  const normalized = normalizeEscapes(value);
  for (const [label, forms] of canaryForms) {
    if ([...forms].some(form => normalized.includes(form))) detectedLeaks.push({ host, field, label });
  }
}

function decodeBody(request, headers) {
  const body = request.postDataBuffer();
  if (!body?.length) return Buffer.alloc(0);
  switch (headers['content-encoding']?.toLowerCase()) {
    case undefined: case 'identity': return body;
    case 'gzip': return gunzipSync(body);
    case 'deflate': return inflateSync(body);
    case 'br': return brotliDecompressSync(body);
    default: throw new Error('Unsupported telemetry content encoding');
  }
}

function inspectEnvelope(bytes, inspectField) {
  let offset = 0;
  function readLine() {
    const newline = bytes.indexOf(10, offset);
    const end = newline === -1 ? bytes.length : newline;
    const value = bytes.subarray(offset, end).toString('utf8');
    offset = Math.min(end + 1, bytes.length);
    return value;
  }
  const envelope = JSON.parse(readLine());
  inspectField('envelope header', JSON.stringify(envelope));
  while (offset < bytes.length) {
    const item = JSON.parse(readLine());
    inspectField('envelope item header', JSON.stringify(item));
    let payload;
    if (item.length === undefined) payload = readLine();
    else {
      assert.ok(Number.isSafeInteger(item.length) && item.length >= 0 && offset + item.length <= bytes.length,
        'valid Sentry envelope byte length');
      payload = bytes.subarray(offset, offset + item.length).toString('utf8');
      offset += item.length;
      if (offset < bytes.length) assert.equal(bytes[offset++], 10, 'Sentry envelope item delimiter');
    }
    const parsed = JSON.parse(payload);
    inspectField(`envelope ${item.type}`, JSON.stringify(parsed));
    sentryEvents.push({ envelope, item, event: parsed });
  }
}

async function inspectProviderRequest(request, url, detectedLeaks) {
  const host = url.hostname;
  const headers = await request.allHeaders();
  const inspectField = (field, value) => inspect(detectedLeaks, host, field, value);
  const priorLeaks = detectedLeaks.length;
  inspectField('URL', request.url());
  for (const [name, value] of url.searchParams) {
    inspectField('decoded URL parameter name', name);
    inspectField('decoded URL parameter value', value);
  }
  if (detectedLeaks === leaks && leaks.length > priorLeaks && isGoogleTag(host)) console.error('Google tag request endpoint and parameter names', url.pathname, [...url.searchParams.keys()]);
  for (const [name, value] of Object.entries(headers)) {
    inspectField('header name', name);
    inspectField(`header ${name}`, value);
  }
  const bytes = decodeBody(request, headers);
  const body = bytes.toString('utf8');
  inspectField('body', body);
  if (isSentryIngest(host) && /\/envelope\/?$/.test(url.pathname) && body) inspectEnvelope(bytes, inspectField);
  else if (/application\/json/i.test(headers['content-type'] ?? '') && body) {
    inspectField('decoded JSON', JSON.stringify(JSON.parse(body)));
  }
  const analytics = isGoogleCollect(url);
  const bodyParams = analytics || /application\/x-www-form-urlencoded/i.test(headers['content-type'] ?? '')
    ? body.split('\n').filter(Boolean).map(line => new URLSearchParams(line)) : [];
  for (const params of bodyParams) {
    for (const [name, value] of params) {
      inspectField('decoded body parameter name', name);
      inspectField('decoded body parameter value', value);
    }
  }
  if (analytics && isGoogleAnalytics(host)) {
    for (const params of [url.searchParams, ...bodyParams]) {
      const event = params.get('en');
      if (event && (params.get('tid') ?? url.searchParams.get('tid')) === measurementId) analyticsEvents.add(event);
    }
  }
}

function assertNoLeaks(detectedLeaks = leaks) {
  assert.deepEqual(detectedLeaks, [], 'telemetry canary leaked to a provider');
}
// Exercise the observed diagnostic, its script fallback, and non-collect paths on both GA host families.
const diagnosticProbes = [
  { host: tagHost, path: '/td', directive: 'connect-src' },
  { host: tagHost, path: '/td', directive: 'img-src' },
  { host: tagHost, path: '/gtag/js', directive: 'connect-src' },
  { host: tagHost, path: '/gtag/js', directive: 'script-src-elem' },
  ...['region1.google-analytics.com', 'region1.analytics.google.com'].flatMap(host => [
    { host, path: '/td', directive: 'connect-src' },
    { host, path: '/td', directive: 'img-src' },
  ]),
];
function createDiagnosticProbes(pageUrl) {
  return diagnosticProbes.map(({ host, path, directive }, index) => {
    const url = new URL(`https://${host}${path}`);
    url.searchParams.set('dl', pageUrl);
    if (path === '/gtag/js') url.searchParams.set('is_td', '1');
    url.searchParams.set('fixture_probe', String(index));
    return { url: url.href, directive };
  });
}

async function probeDiagnostics(page, probes) {
  await page.evaluate(async probes => {
    window.diagnosticViolations = [];
    document.addEventListener('securitypolicyviolation', event => {
      if (event.disposition === 'enforce') {
        window.diagnosticViolations.push({ url: event.blockedURI, directive: event.effectiveDirective });
      }
    });
    await Promise.all(probes.map(({ url, directive }) => {
      if (directive === 'connect-src') return fetch(url, { mode: 'no-cors' }).catch(() => {});
      return new Promise(resolve => {
        const element = document.createElement(directive === 'img-src' ? 'img' : 'script');
        element.onload = element.onerror = () => {
          element.remove();
          resolve();
        };
        element.src = url;
        document.body.append(element);
      });
    }));
  }, probes);
}

// Load a real application error class in the test context without adding a fixture hook to the app.
const fixtureErrors = buildSync({ entryPoints: ['packages/core/src/domain.ts'], bundle: true,
  format: 'iife', globalName: 'telemetryFixtureErrors', write: false }).outputFiles[0].text;
const vercel = JSON.parse(readFileSync(`apps/${app}/vercel.json`, 'utf8'));
const webRoot = existingWebRoot || `apps/${app}/dist/web`;
const server = await serveWeb(webRoot, {
  firstLaunch: true,
  headers: path => Object.fromEntries(vercel.headers.filter(rule => rule.source.startsWith('/(')
    ? new RegExp(`^${rule.source}$`).test(path) : rule.source === path)
    .flatMap(rule => rule.headers.map(({ key, value }) => [key, value]))),
});
let browser, headerless;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 },
    permissions: ['geolocation'], geolocation: { ...home, accuracy: 10 } });
  await context.addInitScript({ content: `${fixtureErrors}\nglobalThis.telemetryFixtureErrors = telemetryFixtureErrors;` });
  await context.addInitScript(({ origin, brand }) => {
    if (location.origin === origin) localStorage.setItem(`market:welcome:${brand}`, '1');
  }, { origin: server.url, brand });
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
    if (url.origin === server.url || url.origin === headerless?.url) return route.fallback();
    const json = value => route.fulfill({ json: value, headers: { 'access-control-allow-origin': '*' } });
    if (url.origin === api) {
      if (url.pathname === performancePath) {
        performanceRequests++;
        assert.equal(url.href, api + performancePath);
        assert.ok(['POST', 'OPTIONS'].includes(request.method()));
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type' };
        if (request.method() === 'POST') {
          const headers = await request.allHeaders();
          assert.equal(headers['content-type'], 'application/json');
          for (const name of ['authorization', 'apikey', 'cookie', 'referer']) assert.equal(headers[name], undefined, name);
          const body = request.postData();
          assert.ok(body && Buffer.byteLength(body) <= MAX_BYTES, 'collector POST respects the byte cap');
          const batch = request.postDataJSON();
          const validated = parsePerformanceBatch(batch);
          assert.ok(validated, 'collector POST matches the shared contract');
          assert.deepEqual(validated, batch);
          assert.equal(validated.brand, brand);
          assert.equal(validated.audience, 'customer');
          inspect(leaks, url.hostname, 'performance body', body);
          performanceBatches.push(batch);
        }
        return route.fulfill({ status: 204, headers: cors });
      }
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
        case '/rest/v1/rpc/list_addresses': return json([address]);
        case '/rest/v1/orders': return json(url.searchParams.has('id') ? placed : placed ? [placed] : []);
        case '/rest/v1/rpc/place_order': {
          const body = request.postDataJSON(), terms = body.p_accepted_pricing;
          placed = { id: orderId, business_id: business.id, customer_id: user.id, status: 'placed', version: 1,
            created_at: '2026-11-27T00:00:00Z', subtotal_paise: terms.subtotal_paise, delivery_fee_paise: terms.delivery_fee_paise,
            total_paise: terms.total_paise, customer_name: body.p_delivery.name, customer_phone: body.p_delivery.phone,
            saved_address_id: body.p_delivery.address_id,
            delivery_address_line: `${address.house}, ${address.street_area}`, order_items: terms.lines.map(line => ({ menu_item_id: line.menu_item_id,
              diet: null, name: item.name, quantity: line.quantity, unit_price_paise: line.unit_price_paise, line_total_paise: line.line_total_paise })),
            order_status_history: [] };
          return json({ outcome: 'placed', id: orderId });
        }
      }
    }
    if (isProvider(url)) {
      providerRequests.push(url.hostname);
      if (isGoogleCollect(url)) analyticsReports++;
      if (loggingHosts.has(url.hostname)) loggingRequests.push(`${url.hostname}${url.pathname}`);
      try {
        const detectedLeaks = controlProbes.some(probe => probe.url === url.href) ? controlLeaks : leaks;
        await inspectProviderRequest(request, url, detectedLeaks);
        if (url.searchParams.has('fixture_probe')) diagnosticRequests.push(url.href);
      } catch (error) {
        await route.abort();
        throw new Error(`Could not inspect ${request.method()} telemetry request to ${url.hostname} (${error.name})`);
      }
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
      if (url.hostname === tagHost && url.pathname === '/gtag/js' && url.searchParams.get('id') === measurementId) {
        if (tagGate) {
          tagGate.requested.resolve();
          await tagGate.resume.promise;
        }
        return route.fulfill({ contentType: 'application/javascript', body: tagScript,
          headers: { 'access-control-allow-origin': '*' } });
      }
      return json({});
    }
    unexpected.push(`${request.method()} ${url.origin}${url.pathname}`);
    return route.abort();
  });

  const page = await context.newPage();
  await page.clock.install();
  const visible = locator => locator.filter({ visible: true });
  const button = name => visible(page.getByRole('button', { name, exact: true }));
  const choice = name => visible(page.getByRole('switch', { name, exact: true }));
  const message = value => visible(page.getByText(value, { exact: true }));
  const openAccount = async () => {
    await button('Account').click();
    if (await button('Account settings').count()) await button('Account settings').click();
  };
  const hasEvent = name => page.waitForFunction(eventName => window.dataLayer?.some(entry => entry[0] === 'event' && entry[1] === eventName), name);
  const sendFixtureError = (phase, coded = false) => page.evaluate(({ text, coded }) => {
    const error = coded
      ? new window.telemetryFixtureErrors.DomainValidationError('INVALID_DELIVERY_DETAILS', text, { address: text })
      : Object.assign(new Error(text), { code: 'INVALID_DELIVERY_DETAILS' });
    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }));
  }, { text: `Synthetic ${phase} error: ${Object.values(canaries).join(' | ')}`, coded });
  const expectSentryEvent = async (phase, coded) => {
    await Promise.all([
      page.waitForResponse(response => isSentryIngest(new URL(response.url()).hostname) && response.request().method() === 'POST'),
      sendFixtureError(phase, coded),
    ]);
  };
  await page.goto(server.url);
  await openAccount();
  await otpSignIn(page, { phone: canaries['local phone'] });
  await button('Sign out').waitFor();
  await page.goto(server.url);
  await button('Add to cart').waitFor();
  await page.waitForLoadState('networkidle');
  await page.clock.runFor(65_000);
  assert.deepEqual(providerRequests, [], 'signed-in browsing before opt-in makes zero telemetry requests');
  assert.equal(performanceRequests, 0, 'the enabled collector makes zero requests before opt-in');
  await openAccount();
  await choice('Usage analytics').waitFor();
  assert.equal(await choice('Usage analytics').isChecked(), false);
  assert.equal(await choice('Crash reports').isChecked(), false);
  await Promise.all([
    page.waitForResponse(response => isGoogleCollect(new URL(response.url())) && analyticsEvents.has('app_open')),
    choice('Usage analytics').click(),
  ]);
  await message('Usage analytics is on.').waitFor();
  await hasEvent('app_open');
  await page.waitForFunction(() => document.cookie.includes('_ga_FIXTURE247='));
  await sendFixtureError('with usage analytics only');
  await page.clock.runFor(5_000);
  assert.equal(providerRequests.some(isSentryIngest), false, 'analytics-only consent makes zero Sentry requests');
  assert.equal(await choice('Crash reports').isChecked(), false);
  await choice('Crash reports').click();
  await message('Crash report preference saved.').waitFor();

  await page.goto(server.url, { waitUntil: 'domcontentloaded' });
  await hasEvent('app_open');
  await button('Add to cart').click();
  await visible(page.getByRole('button', { name: /^Cart \(/ })).click();
  await visible(page.getByLabel('Name', { exact: true })).fill(canaries['English name']);
  await message('Deliver to Home').waitFor();
  // Let the real tag flush the checkout event before navigating off the document.
  await Promise.all([
    page.waitForResponse(response => isGoogleCollect(new URL(response.url())) && analyticsEvents.has('order_completed')),
    button('Place order').click(),
  ]);
  await page.waitForURL(`**/orders/${orderId}`);
  assert.ok(placed, 'checkout reached the order write');
  assert.equal(placed.customer_name, canaries['English name']);
  assert.equal(placed.customer_phone, canaries['international phone']);
  assert.equal(placed.saved_address_id, address.id);
  await Promise.all([
    page.waitForResponse(response => response.url() === api + performancePath && response.request().method() === 'POST'),
    page.clock.runFor(61_000),
  ]);
  assert.ok(performanceBatches.some(batch => batch.samples.some(sample => sample.metric === 'checkout_submit')),
    'consented checkout produces a coarse performance histogram');
  await expectSentryEvent('after checkout');
  const orderUrl = new URL(`/orders/${orderId}`, server.url);
  orderUrl.searchParams.set('canary', canaries['query canary']);
  await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return isGoogleAnalytics(url.hostname) && isGoogleCollect(url) && url.searchParams.get('tid') === measurementId &&
        response.frame().url() === orderUrl.href;
    }),
    page.goto(orderUrl.href, { waitUntil: 'domcontentloaded' }),
  ]);
  await hasEvent('app_open');
  assert.equal(page.url(), orderUrl.href, 'the error runs on the exact order URL with the canary query');
  await expectSentryEvent('on the order page', true);
  const blockedProbes = createDiagnosticProbes(page.url());
  await probeDiagnostics(page, blockedProbes);
  await page.waitForFunction(probes => probes.every(({ url, directive }) =>
    window.diagnosticViolations.some(violation => violation.url === url && violation.directive === directive)),
  blockedProbes, { timeout: 5_000 });
  assert.deepEqual(diagnosticRequests, [], 'CSP blocked each diagnostics probe before a provider request');
  assertNoLeaks();
  console.log(`PASS: ${brand} deployment CSP blocks each diagnostics probe carrying the order URL`);
  // Firebase Performance used periodic dispatch. Advance more than two dispatch intervals after a completed checkout.
  await page.clock.runFor(25_000);
  assertNoLeaks();
  assert.deepEqual(loggingRequests, [], 'checkout with consent on must send zero Firebase Performance logging requests');
  assert.equal(sentryEvents.length, 2, 'both fixture errors reached Sentry');
  const [unknown, coded] = sentryEvents;
  for (const { envelope, item, event } of sentryEvents) {
    assert.deepEqual(Object.keys(envelope).sort(), ['event_id', 'sent_at']);
    assert.equal(envelope.event_id, event.event_id);
    assert.ok(Number.isFinite(Date.parse(envelope.sent_at)));
    assert.deepEqual(item, { type: 'event' });
    assert.equal(event.release, release);
    assert.equal(event.platform, 'javascript');
    assert.equal(event.timestamp, Date.parse(envelope.sent_at) / 1000);
    assert.deepEqual(event.sdk, { name: 'sentry.javascript.browser', version: '11.14.0', settings: { infer_ip: 'never' } });
    assert.deepEqual(Object.keys(event).sort(), event.tags
      ? ['event_id', 'exception', 'platform', 'release', 'sdk', 'tags', 'timestamp']
      : ['event_id', 'exception', 'platform', 'release', 'sdk', 'timestamp']);
  }
  assert.deepEqual(unknown.event.exception.values[0], { type: 'Error', value: 'Error details removed' });
  assert.deepEqual(coded.event.tags, { error_code: 'INVALID_DELIVERY_DETAILS' });
  assert.deepEqual(coded.event.exception.values[0], { type: 'DomainValidationError', value: 'Delivery details invalid for **** at ****.' });

  await openAccount();
  await choice('Crash reports').click();
  await message('Crash reports are off.').waitFor();
  assert.equal(await choice('Usage analytics').isChecked(), true, 'withdrawing crash reports leaves analytics enabled');
  await sendFixtureError('after withdrawing crash reports only');
  await page.clock.runFor(5_000);
  assert.equal(sentryEvents.length, 2, 'withdrawing crash reports stops later Sentry events');
  await choice('Crash reports').click();
  await message('Crash report preference saved.').waitFor();
  const [menuResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/rest/v1/menu_items'),
    page.evaluate(() => window.dispatchEvent(new Event('online'))),
  ]);
  await menuResponse.finished();
  await choice('Usage analytics').click();
  await message('Usage analytics is off.').waitFor();
  const sentPerformance = performanceRequests;
  await page.clock.runFor(65_000);
  assert.equal(performanceRequests, sentPerformance, 'withdrawal stops pending performance sends');
  console.log(`PASS: ${brand} collector batches opted-in checkout and cancels pending sends on withdrawal`);
  assert.equal((await context.cookies(server.url)).some(cookie => /^_ga(?:_|$)/.test(cookie.name)), false, 'withdrawal clears analytics cookies');
  assert.equal(await choice('Crash reports').isChecked(), true, 'withdrawing analytics leaves crash reporting enabled');
  const crashOnlyStart = providerRequests.length;
  await page.goto(server.url, { waitUntil: 'networkidle' });
  await button('Add to cart').waitFor();
  await page.clock.runFor(5_000);
  await expectSentryEvent('with crash reports only');
  await page.clock.runFor(25_000);
  assert.ok(providerRequests.length > crashOnlyStart);
  assert.ok(providerRequests.slice(crashOnlyStart).every(isSentryIngest), 'crash-only consent makes zero analytics requests');
  assertNoLeaks();
  await openAccount();
  await choice('Crash reports').click();
  await message('Crash reports are off.').waitFor();
  assert.equal(await choice('Usage analytics').isChecked(), false);
  assert.equal(await choice('Crash reports').isChecked(), false);
  const providerCount = providerRequests.length;
  await sendFixtureError('after withdrawal');
  await page.clock.runFor(25_000);
  assert.equal(providerRequests.length, providerCount, 'no new provider requests after withdrawal');
  assertNoLeaks();

  // Withdraw while the real tag is still loading and check that no report is sent.
  await page.goto(server.url, { waitUntil: 'networkidle' });
  await openAccount();
  const seen = analyticsReports;
  tagGate = { requested: Promise.withResolvers(), resume: Promise.withResolvers() };
  try {
    await Promise.all([
      Promise.race([
        tagGate.requested.promise,
        delay(10_000, undefined, { ref: false }).then(() => { throw new Error('Google tag loader request did not start within 10 seconds'); }),
      ]),
      choice('Usage analytics').click(),
    ]);
    await choice('Usage analytics').click();
    await message('Usage analytics is off.').waitFor();
  } finally {
    tagGate.resume.resolve();
    tagGate = undefined;
  }
  await page.clock.runFor(25_000);
  assert.equal(analyticsReports, seen, 'cancelling tag startup sends no analytics reports');
  assertNoLeaks();
  console.log(`PASS: ${brand} analytics-only, crash-reports-only and both-off modes isolate providers, retain the fixed error template and never send Firebase Performance`);
  // Serve the same export and order path on a fresh origin without deployment headers.
  headerless = await serveWeb(webRoot, { firstLaunch: true });
  const control = await context.newPage();
  try {
    const controlUrl = new URL(orderUrl.pathname + orderUrl.search, headerless.url);
    const response = await control.goto(controlUrl.href, { waitUntil: 'domcontentloaded' });
    assert.equal(response.headers()['content-security-policy'], undefined);
    assert.equal(control.url(), controlUrl.href);
    controlProbes = createDiagnosticProbes(controlUrl.href);
    await probeDiagnostics(control, controlProbes);
    assert.deepEqual(diagnosticRequests.toSorted(), controlProbes.map(({ url }) => url).toSorted(),
      'without CSP, every diagnostics probe carrying the order URL reached the intercepted provider');
    assert.throws(() => assertNoLeaks(controlLeaks), /telemetry canary leaked to a provider/);
    for (const host of new Set(diagnosticProbes.map(probe => probe.host))) {
      for (const label of ['order UUID', 'query canary']) {
        assert.ok(controlLeaks.some(leak => leak.host === host && leak.field === 'decoded URL parameter value' && leak.label === label),
          `headerless control must detect the ${label} sent to ${host}`);
      }
    }
    console.log(`PASS: ${brand} headerless control detected the order URL in diagnostics on all three hosts`);
  } finally {
    await control.close();
  }
  assertNoLeaks();

  if (negativeControl) {
    await page.evaluate(async ({ host, label, pathCanary, headerCanary }) => {
      const response = await fetch(`https://${host}/api/1/envelope/`, {
        method: 'POST',
        body: ['{}', '{"type":"event"}', JSON.stringify({ message: label })].join('\n'),
      });
      if (!response.ok) throw new Error('Local Sentry fixture rejected the negative control');
      const collect = await fetch(`https://region1.analytics.google.com/g/collect?fixture=${encodeURIComponent(pathCanary)}`,
        { headers: { 'content-language': headerCanary } });
      if (!collect.ok) throw new Error('Local Google Analytics fixture rejected the negative control');
    }, { host: sentryHost, label: Buffer.from(canaries['Devanagari name']).toString('base64'),
      pathCanary: canaries['query canary'], headerCanary: canaries['lowercase name'] });
    assert.throws(assertNoLeaks, /telemetry canary leaked to a provider/);
    assert.ok(leaks.some(leak => leak.host === sentryHost && leak.field === 'envelope event' && leak.label === 'Devanagari name'));
    assert.ok(leaks.some(leak => leak.host === 'region1.analytics.google.com' && leak.field === 'URL' && leak.label === 'query canary'));
    assert.ok(leaks.some(leak => leak.host === 'region1.analytics.google.com' && leak.field === 'header content-language' && leak.label === 'lowercase name'));
    console.log('PASS: negative control detected canaries in a Sentry envelope and Google Analytics URL and header');
  }
  assert.deepEqual(unexpected, []);
} finally {
  await browser?.close();
  await headerless?.close();
  await server.close();
}
