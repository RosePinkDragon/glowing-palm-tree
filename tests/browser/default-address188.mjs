import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { profilesUnavailable } from './otp-login.mjs';

// #188 slice B (list and forms): the Default badge, "Set as default" on edit and add, and the saved-but-not-default failure, in both brands.
// Real customer exports and the installed SDK, with deterministic synthetic HTTP.
const api = 'https://market-fixture.supabase.co';
const userId = '18800000-0000-4000-8000-000000000001';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'defaults@example.test', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: userId, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: 'fixture', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user };
const addressId = n => `18820000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const seed = () => [
  { id: addressId(1), label: 'home', custom_label: null, house: 'Flat 3', street_area: 'Sai Krupa Apartments, Bharne Naka', landmark: 'Khed 415709', latitude: 17.72, longitude: 73.39, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', is_default: true, in_area: true, distance_m: 1200 },
  { id: addressId(2), label: 'work', custom_label: null, house: 'Shop 12', street_area: 'Station Road', landmark: 'near ST stand', latitude: 17.73, longitude: 73.4, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', is_default: false, in_area: true, distance_m: 2800 },
  { id: addressId(3), label: 'other', custom_label: 'Aai\'s place', house: 'Pawar Wadi', street_area: 'Bahadur Shaikh Naka', landmark: 'Chiplun', latitude: 17.5, longitude: 73.5, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', is_default: false, in_area: false, distance_m: 34000 },
];
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir('dist/browser', { recursive: true });
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const server = await serveWeb(`apps/${slug}-customer/dist/web`);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const errors = [], writes = [];
    const businessId = `18830000-0000-4000-8000-00000000000${brand + 1}`;
    const business = { id: businessId, slug, name: brand ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
    const fixture = { rows: seed(), conflict: false, limit: false, failList: false, failDefault: false, defaults: [], order: [], listCalls: 0, nextId: 10 };
    await context.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: `market:${encodeURIComponent(api)}:${slug}:customer`, value: session });
    await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
      const data = JSON.parse(String(message)), array = Array.isArray(data);
      const [join, ref, topic, event] = array ? data : [data.join_ref, data.ref, data.topic, data.event];
      if (event === 'phx_join' || event === 'heartbeat' || event === 'phx_leave') socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', { status: 'ok', response: { postgres_changes: [] } }] : { join_ref: join, ref, topic, event: 'phx_reply', payload: { status: 'ok', response: { postgres_changes: [] } } }));
    }));
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.hostname === '127.0.0.1') return route.fallback();
      assert.equal(url.origin, api, 'no third-party requests');
      const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
      const method = request.method();
      if (url.pathname === '/auth/v1/token') return json(session);
      if (url.pathname === '/auth/v1/user') return json(user);
      if (url.pathname === '/rest/v1/businesses') return json(business);
      if (url.pathname === '/rest/v1/menu_items' || url.pathname === '/rest/v1/menu_categories' || url.pathname === '/rest/v1/orders') return json([]);
      if (url.pathname === '/rest/v1/rpc/list_addresses') {
        assert.equal(request.postDataJSON().p_business_slug, slug, 'distance and area are for this restaurant');
        fixture.listCalls++; if (fixture.failList) return json({ message: 'Address list fixture unavailable' }, 400);
        return json(fixture.rows);
      }
      if (url.pathname === '/rest/v1/rpc/set_default_address') {
        const id = request.postDataJSON().p_address_id; fixture.defaults.push(id); fixture.order.push('default');
        if (fixture.failDefault) return json({ message: 'Default fixture unavailable' }, 400);
        for (const item of fixture.rows) item.is_default = item.id === id;
        return json(null, 204);
      }
      if (url.pathname === '/rest/v1/customer_addresses') {
        if (method === 'POST') {
          const body = request.postDataJSON(); writes.push({ method, body });
          if (fixture.limit) return json({ code: '23514', message: 'saved address limit reached' }, 400);
          const row = { ...body, id: addressId(fixture.nextId++), version: 1, is_default: fixture.rows.length === 0, updated_at: new Date().toISOString(), in_area: true, distance_m: 900 };
          fixture.rows.push(row); return json({ id: row.id, version: 1 }, 201);
        }
        const id = url.searchParams.get('id')?.slice(3), version = url.searchParams.get('version')?.slice(3);
        const row = fixture.rows.find(item => item.id === id);
        if (method === 'PATCH') {
          writes.push({ method, id, version, body: request.postDataJSON() }); fixture.order.push('save');
          if (fixture.conflict || !row || String(row.version) !== version) return json([]);
          Object.assign(row, request.postDataJSON(), { version: row.version + 1 }); return json([{ id, version: row.version }]);
        }
        if (method === 'DELETE') { writes.push({ method, id }); fixture.rows = fixture.rows.filter(item => item.id !== id); return route.fulfill({ status: 204, body: '' }); }
      }
      if (url.pathname === '/rest/v1/profiles') return profilesUnavailable(route); // the drawer reads the profile (#45): unavailable here
      throw new Error(`Unexpected addresses request ${method} ${url.pathname}`);
    });
    const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
    // Owner review screenshots (both widths) are written only when SS188_DIR is set.
    const shotDir = process.env.SS188_DIR; let shotCount = 0;
    const shot = async state => {
      if (!shotDir) return; shotCount++;
      for (const width of [390, 1280]) { await page.setViewportSize({ width, height: width === 390 ? 844 : 900 }); await page.evaluate(() => document.fonts.ready); await page.screenshot({ path: `${shotDir}/${slug}-${shotCount}-${state}-${width}.png`, fullPage: state === 'list' }); }
      await page.setViewportSize({ width: 390, height: 844 });
    };
    const visible = locator => locator.filter({ visible: true });
    const button = name => visible(page.getByRole('button', { name, exact: true }));
    const text = value => visible(page.getByText(value, { exact: true }));
    const row = title => visible(page.getByRole('heading', { name: title, exact: true }));
    const badge = title => row(title).locator('xpath=..').getByText('Default', { exact: true });
    const checkbox = () => visible(page.getByRole('checkbox', { name: 'Set as default', exact: true }));
    const saves = () => writes.filter(write => write.method !== 'DELETE');
    try {
      await page.goto(server.url, { waitUntil: 'networkidle' });
      await button('Account').click(); await button('Saved addresses').click();
      // The default is badged in the list, and only one address is.
      await row('Home').waitFor(); await badge('Home').waitFor();
      assert.equal(await text('Default').count(), 1, 'exactly one Default badge');
      assert.equal(await badge('Work').count(), 0);
      await shot('list');
      // Edit the default: no tick, just a note. Edit a non-default: an unticked checkbox.
      await button('Options for Home').click(); await button('Edit address').click();
      await visible(page.getByRole('heading', { name: 'Edit address', exact: true })).waitFor();
      await text('This is your default address.').waitFor(); assert.equal(await checkbox().count(), 0);
      await button('Close').click(); await button('Save address').waitFor({ state: 'hidden' });
      await button('Options for Work').click(); await button('Edit address').click();
      await checkbox().waitFor(); assert.equal(await checkbox().getAttribute('aria-checked'), 'false', 'unticked by default');
      // Keyboard: Space toggles once per press (react-native-web only presses on Enter for this role), and Enter toggles once too.
      await checkbox().focus();
      await page.keyboard.press(' '); assert.equal(await checkbox().getAttribute('aria-checked'), 'true', 'Space ticks');
      await page.keyboard.press(' '); assert.equal(await checkbox().getAttribute('aria-checked'), 'false', 'Space unticks, no double toggle');
      await page.keyboard.press('Enter'); assert.equal(await checkbox().getAttribute('aria-checked'), 'true', 'Enter ticks');
      // Only the tick changed and setting the default fails: nothing was saved, so the form stays open with the error and never says "saved".
      fixture.failDefault = true; await button('Save address').click();
      await visible(page.getByText(/Could not set the default address/)).waitFor();
      await visible(page.getByRole('heading', { name: 'Edit address', exact: true })).waitFor();
      assert.equal(await page.getByText(/Address saved|Address updated/).count(), 0, 'no false "saved" claim');
      assert.deepEqual(fixture.defaults, [addressId(2)]); assert.deepEqual(saves(), []);
      // Only the default changes: no address write, so the address version is untouched.
      fixture.failDefault = false; await button('Save address').click(); await text('Default address updated.').waitFor();
      await badge('Work').waitFor(); await badge('Home').waitFor({ state: 'hidden' });
      assert.deepEqual(fixture.defaults, [addressId(2), addressId(2)]); assert.deepEqual(saves(), [], 'setting the default alone does not rewrite the address');
      fixture.defaults.length = 0;
      // Add with the tick, but setting the default fails: the address is saved, never lost, and a retry is offered.
      await button('Add address').click(); await visible(page.getByRole('heading', { name: 'Add address', exact: true })).waitFor();
      await context.grantPermissions(['geolocation']); await context.setGeolocation({ latitude: 17.7219, longitude: 73.3904, accuracy: 12 });
      await button('Use my current location').click(); await text('Delivery pin set from your phone\'s location.').waitFor();
      await visible(page.getByLabel('House, flat or floor', { exact: true })).fill('Flat 7');
      await visible(page.getByLabel('Street and area', { exact: true })).fill('Market Road');
      await checkbox().click(); await shot('add-set-default');
      fixture.failDefault = true; await button('Save address').click();
      await text('Address saved, but we couldn\'t set it as your default. Your default is unchanged.').waitFor();
      await row('Home').first().waitFor();
      assert.equal(saves().length, 1, 'the address was saved once'); assert.equal(fixture.rows.length, 4);
      await badge('Work').waitFor(); await shot('default-failed');
      const created = fixture.rows[3].id; assert.deepEqual(fixture.defaults, [created]);
      // A retry that fails again is announced again (the alert is rebuilt), and the address is still not saved twice.
      await button('Try setting default again').click();
      await visible(page.getByRole('alert').filter({ hasText: 'Tried again, but it still failed.' })).waitFor();
      assert.deepEqual(fixture.defaults, [created, created]); assert.equal(saves().length, 1);
      fixture.failDefault = false; await button('Try setting default again').click();
      await text('Default address updated.').waitFor();
      assert.deepEqual(fixture.defaults, [created, created, created]); assert.equal(saves().length, 1, 'retrying does not save the address again');
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Default address updated.', 'focus moves to the confirmation, not lost');
      await badge('Work').waitFor({ state: 'hidden' }); assert.equal(await text('Default').count(), 1);
      // Details changed and ticked: both calls, the address first, then the default.
      fixture.defaults.length = 0; fixture.order.length = 0; writes.length = 0;
      await button('Options for Work').click(); await button('Edit address').click();
      await visible(page.getByLabel('House, flat or floor', { exact: true })).fill('Shop 15'); await checkbox().click();
      await button('Save address').click(); await text('Address updated. It is now your default.').waitFor();
      assert.deepEqual(fixture.order, ['save', 'default']); assert.deepEqual(fixture.defaults, [addressId(2)]); await badge('Work').waitFor();
      // The very first address becomes the default by itself, so the form offers no tick.
      fixture.rows = []; await page.reload({ waitUntil: 'networkidle' });
      await text('No saved addresses yet').waitFor(); await button('Add address').click();
      await visible(page.getByRole('heading', { name: 'Add address', exact: true })).waitFor(); assert.equal(await checkbox().count(), 0);
      // A list that failed to load is not an empty list: Add is not offered, so a customer with addresses never gets the first-address case.
      await button('Close').click(); fixture.failList = true; await page.reload({ waitUntil: 'networkidle' });
      await visible(page.getByText(/Address list fixture unavailable/)).waitFor(); assert.equal(await button('Add address').isDisabled(), true);
      assert.deepEqual(errors, []);
      console.log(`PASS: ${slug} Default badge, set as default on edit (no address rewrite) and add, default-failed retry keeps the address, no tick for a first address`);
    } catch (error) { if (shotDir) await page.screenshot({ path: `${shotDir}/${slug}-failure.png` }).catch(() => {}); throw error; }
    finally { await context.close(); await server.close(); }
  }
} finally { await browser.close(); }
