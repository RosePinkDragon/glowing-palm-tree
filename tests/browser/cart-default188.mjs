import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { profilesUnavailable, cartReady } from './otp-login.mjs';

// #188 slice B (cart): which saved address the cart starts with (the phone's address within 500 m when location is ALREADY allowed, else the
// default, flagged when it is outside this restaurant's area), the Default pill in the picker, and "Make this my default address" at checkout,
// in both brands. Real customer exports and the installed SDK, with deterministic synthetic HTTP.
const api = 'https://market-fixture.supabase.co';
const userId = '18840000-0000-4000-8000-000000000001';
const orderId = '18840000-0000-4000-8000-000000000002';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'cartdefault@example.test', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: userId, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: 'fixture', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user };
const addressId = n => `18850000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Home is where the phone is; Work (the default in most cases) is 3.2 km north; Aai's place is outside the area.
const HOME = { latitude: 17.719, longitude: 73.397 };
const north = (point, metres) => ({ latitude: point.latitude + metres / 111_195, longitude: point.longitude });
const row = (n, label, house, area, point, extra) => ({ id: addressId(n), label, custom_label: label === 'other' ? 'Aai\'s place' : null, house, street_area: area, landmark: null, ...point, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', is_default: false, in_area: true, distance_m: 1200, ...extra });
const seed = (defaultN = 2) => [
  row(1, 'home', 'Flat 3', 'Sai Krupa Apartments, Bharne Naka', HOME, { is_default: defaultN === 1 }),
  row(2, 'work', 'Shop 12', 'Station Road', north(HOME, 3200), { is_default: defaultN === 2, distance_m: 2800 }),
  row(3, 'other', 'Pawar Wadi', 'Bahadur Shaikh Naka', { latitude: 17.5, longitude: 73.5 }, { is_default: defaultN === 3, in_area: false, distance_m: 34000 }),
];
const shotDir = process.env.SS188_DIR;
if (shotDir) await mkdir(shotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const server = await serveWeb(`apps/${slug}-customer/dist/web`);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const errors = [], orders = [], calls = [];
    const businessId = `18860000-0000-4000-8000-00000000000${brand + 1}`;
    const business = { id: businessId, slug, name: brand ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
    const item = { id: '18870000-0000-4000-8000-000000000001', name: 'Cart default fixture meal', description: 'Synthetic fixture', category_id: '18880000-0000-4000-8000-000000000001', menu_categories: { name: 'Meals', sort_order: 0 }, price_paise: 10000, available: true, is_demo: false, is_featured: false, sort_order: 0, image_url: null };
    const fixture = { rows: seed(), failDefault: false, placed: null };
    await context.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: `market:${encodeURIComponent(api)}:${slug}:customer`, value: session });
    // Counts every location request the page makes, and can make the phone answer late (localStorage slowGeo) to check a late fix changes nothing.
    await context.addInitScript(() => {
      window.__geo = { asked: 0, late: 0 };
      const real = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
      navigator.geolocation.getCurrentPosition = (ok, fail, options) => {
        window.__geo.asked++;
        if (localStorage.getItem('slowGeo')) real(position => setTimeout(() => { window.__geo.late++; ok(position); }, 2500), fail, options);
        else real(ok, fail, options);
      };
    });
    await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
      const data = JSON.parse(String(message)), array = Array.isArray(data);
      const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
      const changes = (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 }));
      if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) { const response = { status: 'ok', response: { postgres_changes: changes } }; socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response })); }
    }));
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.hostname === '127.0.0.1') return route.fallback();
      assert.equal(url.origin, api, 'no third-party requests');
      const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      const method = request.method();
      if (url.pathname === '/auth/v1/token') return json(session);
      if (url.pathname === '/auth/v1/user') return json(user);
      if (url.pathname === '/rest/v1/businesses') return json(business);
      if (url.pathname === '/rest/v1/menu_items') return json([item]);
      if (url.pathname === '/rest/v1/menu_categories') return json([{ id: item.category_id, name: 'Meals', sort_order: 0 }]);
      if (url.pathname === '/rest/v1/orders') return json(url.searchParams.has('id') ? fixture.placed : fixture.placed ? [fixture.placed] : []);
      const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
      if (url.pathname === '/rest/v1/rpc/list_addresses') return json(fixture.rows);
      if (url.pathname === '/rest/v1/rpc/set_default_address') {
        const id = request.postDataJSON().p_address_id; calls.push(`default:${id}`);
        if (fixture.failDefault) return json({ message: 'Default fixture unavailable' }, 400);
        for (const entry of fixture.rows) entry.is_default = entry.id === id;
        return json(null, 204);
      }
      if (url.pathname === '/rest/v1/rpc/place_order') {
        const body = request.postDataJSON(); orders.push(body); calls.push(`order:${body.p_delivery.address_id}`);
        const terms = body.p_accepted_pricing;
        fixture.placed ??= { id: orderId, business_id: businessId, customer_id: userId, status: 'placed', version: 1, created_at: new Date().toISOString(), subtotal_paise: terms.subtotal_paise, delivery_fee_paise: terms.delivery_fee_paise, total_paise: terms.total_paise, customer_name: body.p_delivery.name, customer_phone: body.p_delivery.phone, delivery_address_line: 'Flat 3, Sai Krupa Apartments, Bharne Naka', order_items: terms.lines.map(line => ({ menu_item_id: line.menu_item_id, diet: null, name: item.name, quantity: line.quantity, unit_price_paise: line.unit_price_paise, line_total_paise: line.line_total_paise })), order_status_history: [] };
        return json({ outcome: 'placed', id: orderId });
      }
      if (url.pathname === '/rest/v1/profiles') return profilesUnavailable(route);
      throw new Error(`Unexpected cart request ${method} ${url.pathname}`);
    });
    const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
    const visible = locator => locator.filter({ visible: true });
    const button = name => visible(page.getByRole('button', { name, exact: true }));
    const text = value => visible(page.getByText(value, { exact: true }));
    const checkbox = () => visible(page.getByRole('checkbox', { name: 'Make this my default address', exact: true }));
    const radio = name => visible(page.getByRole('radio', { name: new RegExp(`^${name}`) }));
    const cartLink = () => visible(page.getByRole('button', { name: /^Cart \(/ }));
    let shotCount = 0;
    const shot = async state => {
      if (!shotDir) return; shotCount++;
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 }); await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: `${shotDir}/${slug}-${shotCount}-${state}-${width}.png`, fullPage: state !== 'default-failed' });
      }
      await page.setViewportSize({ width: 390, height: 844 });
    };
    const reset = async () => { await page.evaluate(key => { localStorage.removeItem(`market:checkout:${key}`); localStorage.removeItem('slowGeo'); }, slug); fixture.placed = null; orders.length = 0; calls.length = 0; };
    const toCart = async () => {
      await page.goto(server.url, { waitUntil: 'networkidle' });
      if (!(await cartLink().count())) await button('Add to cart').first().click();
      await cartLink().click(); await cartReady(page);
      await visible(page.getByLabel('Name', { exact: true })).fill('Rohan Sawant'); await visible(page.getByLabel('Mobile number', { exact: true })).fill('9876543210');
    };
    const asked = () => page.evaluate(() => window.__geo.asked);
    const place = async () => { await button('Place order').click(); await page.waitForURL(/\/orders\//); };
    try {
      // 1. No location permission: the default (Work, not the first in the list) is preselected, and location was never even requested.
      await page.goto(server.url, { waitUntil: 'networkidle' }); await button('Add to cart').first().click();
      await toCart(); await text('Deliver to Work').waitFor(); assert.equal(await page.getByText('Inside our delivery area').count(), 0, 'no in-area strip: the app only speaks up when something is wrong'); await text('Shop 12, Station Road').waitFor(); assert.equal(await page.getByText('outside our delivery area').count() + await button('Choose delivery address').count(), 0, 'a chosen in-area address shows no warning and no Choose');
      assert.equal(await asked(), 0, 'opening the cart never asks for location');
      assert.equal(await checkbox().count(), 0, 'no checkbox when the default itself is chosen');
      await shot('default-preselected');
      // The picker marks the default, once, with the pill.
      await button('Change delivery address').click(); await radio('Work').waitFor();
      assert.equal(await text('Default').count(), 1, 'exactly one Default pill in the picker');
      await radio('Work').getByText('Default', { exact: true }).waitFor(); assert.equal(await radio('Home').getByText('Default', { exact: true }).count(), 0);
      assert.equal(await radio('Work').getAttribute('aria-checked'), 'true'); await shot('picker-default-pill');
      // Deliver here changes this order only: the checkbox appears and no default is set by choosing.
      await radio('Home').click(); await button('Deliver to Home').click(); await text('Deliver to Home').waitFor();
      assert.equal(await checkbox().getAttribute('aria-checked'), 'false', 'unticked by default');
      assert.deepEqual(calls, [], 'choosing an address in the cart sets nothing');
      await shot('non-default-checkbox');
      // Space and Enter each toggle once; changing the address resets the tick; going back to the default hides the checkbox.
      await checkbox().focus();
      // The tick lands a moment after the key press, so poll for the expected value, then wait briefly and read it again: a double toggle would flip it back.
      const tickIs = async (want, message) => {
        let got;
        for (const end = Date.now() + 5000; Date.now() < end;) { got = await checkbox().getAttribute('aria-checked'); if (got === want) break; await page.waitForTimeout(50); }
        assert.equal(got, want, message);
        await page.waitForTimeout(150); assert.equal(await checkbox().getAttribute('aria-checked'), want, message + ' (and stays)');
      };
      await page.keyboard.press(' '); await tickIs('true', 'Space ticks');
      await page.keyboard.press(' '); await tickIs('false', 'Space unticks, no double toggle');
      await page.keyboard.press('Enter'); await tickIs('true', 'Enter ticks');
      await button('Change delivery address').click(); await radio('Work').click(); await button('Deliver to Work').click(); await text('Deliver to Work').waitFor();
      assert.equal(await checkbox().count(), 0); await button('Change delivery address').click(); await radio('Home').click(); await button('Deliver to Home').click();
      await text('Deliver to Home').waitFor(); assert.equal(await checkbox().getAttribute('aria-checked'), 'false', 'the tick is reset when the selection changes');

      // 2. Permission already granted and the phone within 500 m of Home (in area, not the default): Home is preselected, without any prompt.
      await context.grantPermissions(['geolocation']); await context.setGeolocation({ ...north(HOME, 120), accuracy: 12 });
      await reset(); await toCart(); await text('Deliver to Home').waitFor(); assert.equal(await checkbox().getAttribute('aria-checked'), 'false');
      // 3. Phone farther than 500 m from every deliverable address: the default.
      await context.setGeolocation({ ...north(HOME, 1500), accuracy: 12 });
      await reset(); await toCart(); await text('Deliver to Work').waitFor(); assert.equal(await checkbox().count(), 0);
      // 4. A late location result never changes what the customer can see: the phone answers after 2.5 s, long after the default showed.
      await context.setGeolocation({ ...HOME, accuracy: 12 });
      await reset(); await page.evaluate(() => localStorage.setItem('slowGeo', '1')); await toCart(); await text('Deliver to Work').waitFor();
      await page.waitForFunction(() => window.__geo.late > 0, null, { timeout: 15000 });
      await text('Deliver to Work').waitFor(); assert.equal(await text('Deliver to Home').count(), 0, 'the late fix did not swap the address');
      await reset(); await context.clearPermissions();

      // 5. The default is outside this restaurant's area: flagged, nothing chosen for the customer, and Place order asks.
      fixture.rows = seed(3); await toCart();
      await text('Your default address is outside our delivery area').waitFor(); await text('Outside delivery area').waitFor();
      assert.equal(await page.getByText(/^Deliver to /).count(), 0, 'the out-of-area default is not silently swapped for another address');
      assert.equal(await checkbox().count(), 0); await button('Choose a delivery address').waitFor();
      await button('Place order').or(button('Choose a delivery address')).first().click();
      await text('Choose a delivery address first.').waitFor(); assert.equal(orders.length, 0, 'nothing is ordered until the customer chooses');
      await radio('Home').click(); await button('Deliver to Home').click(); await text('Deliver to Home').waitFor(); await checkbox().waitFor();
      // The same flag for a phone at Home: nearby deliverable addresses still win over an out-of-area default.
      await context.grantPermissions(['geolocation']); await context.setGeolocation({ ...HOME, accuracy: 12 });
      await reset(); await toCart(); await text('Deliver to Home').waitFor();

      // 6. Ticked and ordered: exactly one setDefaultAddress, after the order. Unticked: none.
      fixture.rows = seed(2); await reset(); await toCart(); await text('Deliver to Home').waitFor(); await place();
      assert.deepEqual(calls, [`order:${addressId(1)}`], 'unticked: the order is placed and no default is set');
      await reset(); await toCart(); await text('Deliver to Home').waitFor(); await checkbox().click(); await place();
      for (let wait = 0; wait < 50 && calls.length < 2; wait++) await page.waitForTimeout(100);
      assert.deepEqual(calls, [`order:${addressId(1)}`, `default:${addressId(1)}`], 'one default call, after the successful order');
      assert.equal(fixture.rows.find(entry => entry.is_default).id, addressId(1)); assert.equal(fixture.rows[0].version, 1, 'a default change never touches the address version');

      // 7. Setting the default fails: the order stands, a quiet note says so, and nothing is retried.
      fixture.rows = seed(2); fixture.failDefault = true; await reset(); await toCart(); await text('Deliver to Home').waitFor(); await checkbox().click(); await place();
      const note = page.getByRole('status').filter({ hasText: 'We couldn\'t make that address your default' });
      await note.waitFor(); await shot('default-failed');
      await page.waitForTimeout(600); assert.deepEqual(calls, [`order:${addressId(1)}`, `default:${addressId(1)}`], 'the order was placed once and the default was tried once, not retried');
      assert.equal(await page.getByRole('alert').count(), 0, 'the failed default is not shown as an error');
      assert.deepEqual(errors, []);
      console.log(`PASS: ${slug} cart preselection (default, within 500 m, late fix ignored, out-of-area default flagged), Default pill, make-default checkbox (Space/Enter) and order-first default`);
    } catch (error) { if (shotDir) await page.screenshot({ path: `${shotDir}/${slug}-failure.png` }).catch(() => {}); throw error; }
    finally { await context.close(); await server.close(); }
  }
} finally { await browser.close(); }
