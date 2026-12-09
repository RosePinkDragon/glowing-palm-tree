import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { openAccountSettings } from './drawer.mjs';
import { otpSignIn, profileFixture } from './otp-login.mjs';

// #45: per-device consent is unchanged across the two restaurant apps. One customer, signed in to both apps in one browser (one origin, so one
// localStorage): switching Usage analytics or Crash reports in Account settings of one app, even while the other is open, changes nothing in the
// other, live (storage events reach it) and after a reload. Each app keeps its own record under market:preferences:v2:<slug>:customer:<user>.
const api = 'https://market-fixture.supabase.co';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const slugs = ['ammu-sammu', 'kokani-dine-inn'];
const user = { id: '45000000-0000-4000-8000-0000000000c4', aud: 'authenticated', role: 'authenticated', email: 'u-c4@example.test', phone: '919876543210', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = () => ({ access_token: `${part({ alg: 'HS256' })}.${part({ sub: user.id, aud: 'authenticated', role: 'authenticated', session_id: user.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: user.id, expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const servers = await Promise.all(slugs.map(slug => serveWeb(`apps/${slug}-customer/dist/web`)));
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' }), brandOf = new Map(), errors = [];
const businesses = slugs.map((slug, brand) => ({ id: `45300000-0000-4000-8000-00000000000${brand + 1}`, slug, name: brand ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true }));
await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
  const data = JSON.parse(String(message)), array = Array.isArray(data);
  const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
  const changes = (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 }));
  if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) { const response = { status: 'ok', response: { postgres_changes: changes } }; socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response })); }
}));
await context.route('**/*', async route => {
  const request = route.request(), url = new URL(request.url()), brand = brandOf.get(request.frame().page()) ?? 0;
  if (url.origin === servers[0].url) return route.fulfill({ response: await context.request.get(servers[brand].url + url.pathname + url.search) }); // one origin, the page's own export
  assert.equal(url.origin, api, 'no third-party requests');
  const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
  if (url.pathname === '/auth/v1/token') return json(session());
  if (url.pathname === '/auth/v1/user') return json(user);
  if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, body: '' });
  if (url.pathname === '/rest/v1/businesses') return json(businesses[brand]);
  if (url.pathname === '/rest/v1/menu_items' || url.pathname === '/rest/v1/menu_categories' || url.pathname === '/rest/v1/orders' || url.pathname === '/rest/v1/customer_businesses') return json([]);
  const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
  throw new Error(`Unexpected request ${request.method()} ${url.pathname}`);
});
const names = {};
const open = async brand => {
  const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message)); brandOf.set(page, brand);
  const profiles = profileFixture(page); profiles.mode = 'live'; profiles.names = names; names[user.id] = 'Asha Patil';
  await page.goto(servers[0].url, { waitUntil: 'networkidle' }); return page;
};
const visible = locator => locator.filter({ visible: true });
const waitReady = (page, name, checked) => page.getByRole('switch', { name, exact: true, checked }).and(page.locator('[aria-busy="false"]:not([aria-disabled="true"])')).waitFor();
const stored = (page, slug) => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), `market:preferences:v2:${slug}:customer:${encodeURIComponent(user.id)}`);
// The record is written a moment after the switch moves, so wait for the stored value instead of reading it once.
const recordIs = async (page, slug, analytics, crashReports) => {
  await page.waitForFunction(([key, expected]) => { const value = JSON.parse(localStorage.getItem(key) ?? 'null'); return !!value && value.analytics === expected[0] && value.crashReports === expected[1]; }, [`market:preferences:v2:${slug}:customer:${encodeURIComponent(user.id)}`, [analytics, crashReports]]);
};
const settings = async page => { await openAccountSettings(page); await page.getByRole('switch', { name: 'Usage analytics', exact: true }).waitFor(); };
try {
  const [a, b] = slugs;
  const pageA = await open(0); await visible(pageA.getByRole('button', { name: 'Account', exact: true })).click(); await otpSignIn(pageA, { email: user.email });
  const pageB = await open(1); await visible(pageB.getByRole('button', { name: 'Account', exact: true })).click(); await otpSignIn(pageB, { email: user.email });
  await settings(pageA); await settings(pageB);
  for (const [page, label] of [[pageA, a], [pageB, b]]) { await waitReady(page, 'Usage analytics', false); await waitReady(page, 'Crash reports', false); assert.equal((await stored(page, label))?.analytics ?? false, false, `${label} starts with analytics off`); }
  // Turning both switches on in the first app, while the second is open, never moves the second (the storage event for the first app's key is not its own).
  await pageA.getByRole('switch', { name: 'Usage analytics', exact: true }).click(); await waitReady(pageA, 'Usage analytics', true);
  await pageA.getByRole('switch', { name: 'Crash reports', exact: true }).click(); await waitReady(pageA, 'Crash reports', true);
  await pageA.getByText('Crash report preference saved.', { exact: true }).filter({ visible: true }).waitFor();
  await recordIs(pageA, a, true, true);
  assert.notEqual((await stored(pageB, b))?.analytics, true, `${b} record is untouched`); assert.notEqual((await stored(pageB, b))?.crashReports, true);
  await waitReady(pageB, 'Usage analytics', false); await waitReady(pageB, 'Crash reports', false);
  await pageB.reload({ waitUntil: 'networkidle' }); await settings(pageB);
  await waitReady(pageB, 'Usage analytics', false); await waitReady(pageB, 'Crash reports', false);
  // The reverse: the second app turns only Usage analytics on, then the first turns it off; each keeps its own choice.
  await pageB.getByRole('switch', { name: 'Usage analytics', exact: true }).click(); await waitReady(pageB, 'Usage analytics', true); await waitReady(pageB, 'Crash reports', false);
  await waitReady(pageA, 'Usage analytics', true); await waitReady(pageA, 'Crash reports', true);
  await pageA.getByRole('switch', { name: 'Usage analytics', exact: true }).click(); await waitReady(pageA, 'Usage analytics', false); await waitReady(pageA, 'Crash reports', true);
  await waitReady(pageB, 'Usage analytics', true); await waitReady(pageB, 'Crash reports', false);
  await recordIs(pageA, a, false, true);
  await recordIs(pageB, b, true, false);
  // Reloading either app reads back only its own record.
  for (const [page, expected] of [[pageA, [false, true]], [pageB, [true, false]]]) {
    await page.reload({ waitUntil: 'networkidle' }); await settings(page); await waitReady(page, 'Usage analytics', expected[0]); await waitReady(page, 'Crash reports', expected[1]);
  }
  assert.deepEqual(errors, []);
  console.log(`PASS: ${a} and ${b} keep separate consent: switches in one app never change the other, live or after a reload`);
} finally { await context.close(); await Promise.all(servers.map(server => server.close())); await browser.close(); }
