import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { profilesUnavailable } from './otp-login.mjs';

// #247: after customer sign-out nothing personal stays on the device, in both brands. Real customer exports and the installed SDK, synthetic HTTP only.
// 1. Online: a cart, saved addresses, a remembered own name and an order attempt whose response was lost; sign-out looks the attempt up on the server
//    (read-only: no order is ever placed by it), then storage holds no personal key and the consent record is kept; a reload shows no cart.
//    Run twice: the lost request had reached the server, and it had not.
// 2. Offline: the lookup fails, so the prompt appears with "Stay signed in" focused; Stay keeps everything; "Sign out" clears everything.
// 3. The login expires (nothing cleaned): the same person keeps the cart and attempt; a DIFFERENT account signing in clears the first account's data (each keeps its consent).
const api = 'https://market-fixture.supabase.co';
const userId = '48400000-0000-4000-8000-000000000001';
const orderId = '48400000-0000-4000-8000-000000000002';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'checkout@example.test', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: userId, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: 'checkout-fixture', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user };
const addressId = n => `48500000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// The phone sits at HOME. WORK is ~3.2 km north of it; AAI's place is far away and outside the area.
const HOME = { latitude: 17.719, longitude: 73.397 };
const north = metres => ({ latitude: HOME.latitude + metres / 111_195, longitude: HOME.longitude });
const seed = () => [
  { id: addressId(1), label: 'home', custom_label: null, house: 'Flat 3', street_area: 'Sai Krupa Apartments, Bharne Naka', landmark: null, ...HOME, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', in_area: true, distance_m: 1200 },
  { id: addressId(2), label: 'work', custom_label: null, house: 'Shop 12', street_area: 'Station Road', landmark: 'near ST stand', ...north(3200), location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', in_area: true, distance_m: 2800 },
  { id: addressId(3), label: 'other', custom_label: 'Aai\'s place', house: 'Pawar Wadi', street_area: 'Bahadur Shaikh Naka', landmark: 'Chiplun', latitude: 17.5, longitude: 73.5, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', in_area: false, distance_m: 34000 },
];
const visible = locator => locator.filter({ visible: true });
const consentValue = JSON.stringify({ analytics: false, crashReports: false, push: false });
const personalPattern = /^market:(cart|checkout|own-name|leave|last-user):/;
const secrets = ['Rohan Sawant', '9876543210', 'Flat 3', 'Sai Krupa', 'Bharne Naka'];
const shots = process.env.SIGNOUT_SHOTS ?? 'dist/browser';
await mkdir(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const server = await serveWeb(`apps/${slug}-customer/dist/web`);
    const businessId = `48600000-0000-4000-8000-00000000000${brand + 1}`;
    const business = { id: businessId, slug, name: brand ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
    const item = { id: '48700000-0000-4000-8000-000000000001', name: 'Checkout fixture meal', description: 'Synthetic fixture', category_id: '48800000-0000-4000-8000-000000000001', menu_categories: { name: 'Meals', sort_order: 0 }, price_paise: 10000, available: true, is_demo: false, is_featured: false, sort_order: 0, image_url: null };
    const lastUserKey = `market:last-user:${slug}`, consentKey = `market:preferences:v2:${slug}:customer:${userId}`, ownNameKey = `market:own-name:${userId}`, sessionKey = `market:${encodeURIComponent(api)}:${slug}:customer`;
    const newScenario = async () => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { ...HOME, accuracy: 12 } });
      const errors = [], orders = [];
      const fixture = { rows: seed(), mode: 'placed', placed: null, logouts: 0, offline: false, lookups: [], account: { user, session }, tokenMode: 'ok' };
      // Seeded once per tab (window.name survives a reload; the blank first page cannot hold storage), so a reload after sign-out really starts signed out.
      await context.addInitScript(({ values }) => { if (!location.protocol.startsWith('http') || window.name === 'seeded247') return; window.name = 'seeded247'; for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value); },
        { values: { [sessionKey]: JSON.stringify(session), [ownNameKey]: 'Rohan Sawant', [consentKey]: consentValue } });
      await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
        const data = JSON.parse(String(message)), array = Array.isArray(data);
        const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
        const changes = (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 }));
        if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) { const response = { status: 'ok', response: { postgres_changes: changes } }; socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response })); }
      }));
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.hostname === '127.0.0.1') return route.fallback();
        if (url.origin !== api) { errors.push(`third-party request ${url.origin}`); return route.abort(); }
        if (fixture.offline) return route.abort('internetdisconnected'); // blocked network: routed responses would otherwise still arrive
        const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        const method = request.method();
        if (url.pathname === '/auth/v1/token') return fixture.tokenMode === 'expired' ? json({ code: 'refresh_token_not_found', error: 'invalid_grant', error_description: 'Invalid Refresh Token: Refresh Token Not Found' }, 400) : json(fixture.account.session);
        if (url.pathname === '/auth/v1/user') return json(fixture.account.user);
        if (url.pathname === '/auth/v1/logout') { fixture.logouts++; return route.fulfill({ status: 204 }); }
        if (url.pathname === '/rest/v1/businesses') return json(business);
        if (url.pathname === '/rest/v1/menu_items') return json([item]);
        if (url.pathname === '/rest/v1/menu_categories') return json([{ id: item.category_id, name: 'Meals', sort_order: 0 }]);
        if (url.pathname === '/rest/v1/orders' && url.searchParams.has('idempotency_key')) { // the read-only attempt lookup
          fixture.lookups.push(url.searchParams.get('idempotency_key').replace(/^eq\./, ''));
          return json(fixture.placed ? [{ id: orderId, status: 'placed' }] : []);
        }
        if (url.pathname === '/rest/v1/orders') return json(url.searchParams.has('id') ? fixture.placed : fixture.placed ? [fixture.placed] : []);
        const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
        if (url.pathname === '/rest/v1/rpc/customer_notification_unread_count') return json(0);
        if (url.pathname === '/rest/v1/rpc/list_addresses') return json(fixture.rows);
        if (url.pathname === '/rest/v1/rpc/place_order') {
          const body = request.postDataJSON(); orders.push(body);
          if (fixture.mode === 'dropped') { fixture.mode = 'placed'; return route.abort('failed'); } // never reached the server
          const terms = body.p_accepted_pricing;
          fixture.placed ??= { id: orderId, business_id: businessId, customer_id: userId, status: 'placed', version: 1, created_at: new Date().toISOString(), subtotal_paise: terms.subtotal_paise, delivery_fee_paise: terms.delivery_fee_paise, total_paise: terms.total_paise, customer_name: body.p_delivery.name, customer_phone: body.p_delivery.phone, delivery_address_line: 'Flat 3, Sai Krupa Apartments, Bharne Naka', order_items: terms.lines.map(line => ({ menu_item_id: line.menu_item_id, diet: null, name: item.name, quantity: line.quantity, unit_price_paise: line.unit_price_paise, line_total_paise: line.line_total_paise })), order_status_history: [] };
          if (fixture.mode === 'lost') { fixture.mode = 'placed'; return route.abort('failed'); } // committed; the response was lost
          return json({ outcome: 'placed', id: orderId });
        }
        if (url.pathname === '/rest/v1/profiles') return profilesUnavailable(route);
        errors.push(`unexpected request ${method} ${url.pathname}`); return route.abort();
      });
      const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
      const visible = locator => locator.filter({ visible: true });
      const button = name => visible(page.getByRole('button', { name, exact: true }));
      const text = value => visible(page.getByText(value, { exact: true }));
      const cartLink = () => visible(page.getByRole('button', { name: /^Cart \(/ }));
      // Everything this origin stores: every localStorage and sessionStorage entry, and the contents of every IndexedDB database.
      const dump = () => page.evaluate(async () => {
        const entries = store => Object.fromEntries(Object.keys(store).map(key => [key, store.getItem(key)]));
        const databases = (await indexedDB.databases?.().catch(() => [])) ?? [], indexed = {};
        for (const { name } of databases) {
          if (!name) continue;
          indexed[name] = await new Promise(resolve => { const open = indexedDB.open(name); open.onerror = () => resolve('unreadable'); open.onsuccess = () => {
            const db = open.result, stores = [...db.objectStoreNames]; if (!stores.length) { db.close(); return resolve({}); }
            const out = {}; const tx = db.transaction(stores, 'readonly');
            for (const storeName of stores) { const all = tx.objectStore(storeName).getAll(); all.onsuccess = () => { out[storeName] = all.result; }; }
            tx.oncomplete = () => { db.close(); resolve(out); }; tx.onerror = () => { db.close(); resolve('unreadable'); }; } });
        }
        return { local: entries(localStorage), session: entries(sessionStorage), indexed };
      });
      /** The keys that hold personal data. An emptied, ownerless cart record is how the app represents "no cart", so it is not personal. */
      const personalKeys = data => Object.entries({ ...data.local, ...data.session }).filter(([key, value]) => {
        if (key.startsWith('market:cart:')) { const cart = JSON.parse(value); return cart.ownerId !== null || cart.lines.length > 0; }
        return personalPattern.test(key);
      }).map(([key]) => key).sort();
      const toCart = async () => {
        await page.goto(server.url, { waitUntil: 'networkidle' });
        if (!(await cartLink().count())) await button('Add to cart').first().click();
        await cartLink().click(); await text('Delivery details').waitFor();
        await visible(page.getByLabel('Name', { exact: true })).fill('Rohan Sawant'); await visible(page.getByLabel('Mobile number', { exact: true })).fill('9876543210');
        await text('Deliver to Home').waitFor().catch(async e => { console.log(errors, JSON.stringify(await dump()).slice(0,600)); throw e; });
      };
      const lostAttempt = async (mode = 'lost') => { await toCart(); fixture.mode = mode; await button('Place order').click(); await button('Retry order recovery').waitFor(); await page.waitForFunction(key => !!localStorage.getItem(key), lastUserKey); };
      const openLogout = async () => {
        await page.goto(server.url, { waitUntil: 'networkidle' });
        await button('Account').click(); await button('Account options').click();
      };
      return { context, page, errors, orders, fixture, button, text, cartLink, dump, personalKeys, lostAttempt, openLogout, toCart };
    };
    const expectNoPersonalData = (data, label) => {
      assert.deepEqual(data.personalKeys, [], `${label}: no personal keys`);
      const blob = JSON.stringify({ ...data.dump, local: Object.fromEntries(Object.entries(data.dump.local).filter(([key]) => key !== sessionKey)) });
      for (const secret of secrets) assert.ok(!blob.includes(secret), `${label}: storage does not hold ${secret}`);
      assert.equal(data.dump.local[sessionKey], undefined, `${label}: the session is gone`);
      assert.equal(data.dump.local[consentKey], consentValue, `${label}: the consent record is kept, unchanged`);
    };
    // The session and the order attempt are both gone: the sign-out finished (the app stays on the menu; it does not show the sign-in screen).
    const signedOut = s => s.page.waitForFunction(keys => keys.every(key => !localStorage.getItem(key)), [sessionKey, `market:checkout:${slug}`, ownNameKey]);
    const snapshot = async s => { const dump = await s.dump(); return { dump, personalKeys: s.personalKeys(dump) }; };
    try {
      // 1. Online sign-out, whether or not the lost request had reached the server.
      for (const reached of [true, false]) {
        const s = await newScenario();
        await s.lostAttempt(reached ? 'lost' : 'dropped');
        const before = await snapshot(s);
        console.log(`${slug} before sign-out (request ${reached ? 'reached' : 'did not reach'} the server), personal keys: ${before.personalKeys.join(', ')}`);
        assert.deepEqual(before.personalKeys, [`market:cart:${slug}`, `market:checkout:${slug}`, lastUserKey, ownNameKey].sort(), 'the cart, the order attempt, the last account and the own name are stored');
        assert.equal(s.orders.length, 1);
        await s.openLogout(); // reloads: the attempt and the cart survive a reload (the same person after a login expiry)
        assert.ok((await snapshot(s)).personalKeys.includes(`market:checkout:${slug}`));
        await s.button('Log out').first().click();
        await signedOut(s);
        const after = await snapshot(s);
        console.log(`${slug} after online sign-out, all keys: ${[...Object.keys(after.dump.local), ...Object.keys(after.dump.session)].join(', ')}`);
        assert.equal(s.orders.length, 1, 'sign-out never places an order: the one request from checkout is the only one');
        assert.deepEqual(s.fixture.lookups, [s.orders[0].p_idempotency_key], 'it looked the attempt up once, read-only, by its idempotency key');
        expectNoPersonalData(after, 'after sign-out');
        await s.page.reload({ waitUntil: 'networkidle' });
        const reloaded = await snapshot(s);
        expectNoPersonalData(reloaded, 'after reload');
        assert.equal(await s.cartLink().count(), 0, 'no cart after the reload');
        await visible(s.page.getByRole('button', { name: 'Account', exact: true })).click(); await visible(s.page.getByRole('heading', { name: 'Sign in', exact: true })).first().waitFor();
        const shown = await s.page.locator('body').innerText();
        for (const secret of secrets) assert.ok(!shown.includes(secret), `signed out after the reload: the page does not show ${secret}`);
        assert.deepEqual(s.errors, [], 'no unexpected requests or page errors');
        await s.context.close();
      }
      // 2. Offline sign-out.
      {
        const s = await newScenario();
        await s.lostAttempt();
        const before = await snapshot(s);
        await s.openLogout();
        await s.context.setOffline(true); s.fixture.offline = true;
        await s.button('Log out').first().click();
        const question = visible(s.page.getByRole('heading', { name: 'An order you just placed may still be processing. Sign out anyway?', exact: true }));
        await question.first().waitFor();
        await s.page.screenshot({ path: `${shots}/${slug}-signout-offline.png` });
        const stay = s.button('Stay signed in');
        await stay.waitFor();
        await s.page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Stay signed in' || document.activeElement?.getAttribute('aria-label') === 'Stay signed in');
        await stay.click(); await question.first().waitFor({ state: 'hidden' });
        const stayed = await snapshot(s);
        assert.deepEqual(stayed.personalKeys, before.personalKeys, 'Stay signed in keeps the cart, the attempt and the own name');
        assert.ok(stayed.dump.local[sessionKey], 'Stay signed in keeps the session');
        assert.equal(s.fixture.logouts, 0);
        // Staying closes the drawer like any finished action; open it again and sign out for real.
        await s.button('Account').click(); await s.button('Account options').click(); await s.button('Log out').first().click();
        await question.first().waitFor();
        await s.button('Sign out').click();
        await signedOut(s);
        const after = await snapshot(s);
        expectNoPersonalData(after, 'after offline sign-out');
        await s.context.setOffline(false); s.fixture.offline = false;
        await s.page.reload({ waitUntil: 'networkidle' });
        expectNoPersonalData(await snapshot(s), 'after offline sign-out and reload');
        assert.equal(await s.cartLink().count(), 0, 'no cart after the reload');
        assert.deepEqual(s.errors.filter(error => !/Failed to fetch|internet/i.test(error)), [], 'no unexpected requests or page errors');
        await s.context.close();
      }
      // 3. The login expires and nothing is cleaned: the same person keeps the cart and the attempt; a different account signing in clears the first account's data.
      {
        const s = await newScenario();
        await s.lostAttempt();
        await s.page.reload({ waitUntil: 'networkidle' });
        assert.ok((await snapshot(s)).personalKeys.includes(`market:checkout:${slug}`), 'the same person signing in again keeps the pending attempt');
        // The login expires: the refresh is refused (400), so the app is signed out by the server's side, with nothing cleaned.
        s.fixture.tokenMode = 'expired';
        await s.page.evaluate(key => { const value = JSON.parse(localStorage.getItem(key)); value.expires_at = Math.floor(Date.now() / 1000) - 60; localStorage.setItem(key, JSON.stringify(value)); }, sessionKey);
        await s.page.reload({ waitUntil: 'networkidle' });
        await s.page.waitForFunction(key => !localStorage.getItem(key), sessionKey);
        const expired = await snapshot(s);
        console.log(`${slug} after the login expired, personal keys: ${expired.personalKeys.join(', ')}`);
        for (const key of [`market:checkout:${slug}`, ownNameKey, lastUserKey]) assert.ok(expired.personalKeys.includes(key), `the login expiry is not a sign-out: ${key} is kept for the same person`);
        assert.equal(expired.dump.local[lastUserKey], userId, 'the last account is still the first one');
        s.fixture.tokenMode = 'ok';
        // The cart is emptied on expiry (it was before this PR; the owner accepted that, tracked separately): the record is gone or an empty one without an owner.
        const expiredCart = JSON.parse(expired.dump.local[`market:cart:${slug}`] ?? 'null');
        assert.ok(expiredCart === null || (expiredCart.lines.length === 0 && expiredCart.ownerId === null), 'the cart is emptied when the login expires');
        // The same person signs back in: the attempt and the name are still there and nothing is cleared.
        await s.page.evaluate(([key, value]) => localStorage.setItem(key, value), [sessionKey, JSON.stringify(session)]);
        await s.page.reload({ waitUntil: 'networkidle' });
        await s.page.waitForFunction(key => !!localStorage.getItem(key), sessionKey);
        const again = await snapshot(s);
        for (const key of [`market:checkout:${slug}`, ownNameKey, lastUserKey]) assert.ok(again.personalKeys.includes(key), `the same account signing back in keeps ${key}`);
        assert.equal(again.dump.local[lastUserKey], userId);
        const userB = { ...user, id: '48400000-0000-4000-8000-0000000000b2', email: 'second@example.test' };
        const sessionB = { ...session, access_token: `${part({ alg: 'HS256' })}.${part({ sub: userB.id, aud: 'authenticated', role: 'authenticated', session_id: userB.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: 'checkout-fixture-b', user: userB };
        s.fixture.account = { user: userB, session: sessionB };
        await s.page.evaluate(([key, value]) => localStorage.setItem(key, value), [sessionKey, JSON.stringify(sessionB)]); // B signs in on the same device
        await s.page.reload({ waitUntil: 'networkidle' });
        await s.page.waitForFunction(([key, id]) => localStorage.getItem(key) === id, [lastUserKey, userB.id]);
        const data = await snapshot(s);
        assert.deepEqual(data.personalKeys.filter(key => key !== lastUserKey && !key.startsWith('market:cart:')), [], 'the first account\'s attempt and own name are gone');
        const cart = JSON.parse(data.dump.local[`market:cart:${slug}`] ?? 'null'); assert.ok(cart === null || (cart.lines.length === 0 && [null, userB.id].includes(cart.ownerId)), 'the first account\'s cart is gone (at most the new account\'s empty one)');
        assert.equal(data.dump.local[consentKey], consentValue, 'the first account keeps its own consent record');
        const blob = JSON.stringify({ ...data.dump, local: Object.fromEntries(Object.entries(data.dump.local).filter(([key]) => key !== sessionKey)) });
        for (const secret of secrets) assert.ok(!blob.includes(secret), `the first account's ${secret} is gone`);
        assert.equal(s.orders.length, 1, 'no order was placed by any of this');
        assert.deepEqual(s.errors, [], 'no unexpected requests or page errors');
        await s.context.close();
      }
      console.log(`PASS: ${slug} sign-out clears the cart, attempt and own name (online: looked up read-only, never placed; offline: asked, Stay keeps, Sign out clears); a different account signing in clears the first one's data; consent kept`);
    } finally { await server.close(); }
  }
} finally { await browser.close(); }
