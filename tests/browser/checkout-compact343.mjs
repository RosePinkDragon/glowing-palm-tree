import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { answerProfile, cartReady } from './otp-login.mjs';

// #343 compact checkout, both brands: one-line address, "Ordering for" (Me by default, Someone else reveals the receiver fields), items first,
// the bill collapsed to one "To pay" line, one pinned bar, and everything above the fold at 390 x 844 for three items. Real customer exports,
// deterministic synthetic HTTP. Set SS343_DIR to also save screenshots (390 and 1280).
const api = 'https://market-fixture.supabase.co';
const userId = '34300000-0000-4000-8000-000000000001';
const orderId = '34300000-0000-4000-8000-000000000002';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'compact343@example.test', phone: '919876543210', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: userId, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: 'fixture', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user };
const addressId = n => `34310000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (n, label, house, area, extra) => ({ id: addressId(n), label, custom_label: label === 'other' ? 'Aai\'s place' : null, house, street_area: area, landmark: null, latitude: 17.719, longitude: 73.397, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', is_default: false, in_area: true, distance_m: 1200, ...extra });
const seed = (defaultN = 2) => [
  row(1, 'home', 'Flat 3', 'Sai Krupa Apartments, Bharne Naka', { is_default: defaultN === 1 }),
  row(2, 'work', 'Shop 12', 'Station Road', { is_default: defaultN === 2, distance_m: 2800 }),
  row(3, 'other', 'Pawar Wadi', 'Bahadur Shaikh Naka', { is_default: defaultN === 3, in_area: false, distance_m: 34000 }),
];
const shotDir = process.env.SS343_DIR;
if (shotDir) await mkdir(shotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const server = await serveWeb(`apps/${slug}-customer/dist/web`);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const errors = [], orders = [];
    const businessId = `34320000-0000-4000-8000-00000000000${brand + 1}`;
    const business = { id: businessId, slug, name: brand ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
    const dish = (n, name, price) => ({ id: `34330000-0000-4000-8000-00000000000${n}`, name, description: 'Synthetic fixture', category_id: '34340000-0000-4000-8000-000000000001', menu_categories: { name: 'Meals', sort_order: 0 }, price_paise: price, available: true, is_demo: false, is_featured: false, sort_order: n, image_url: null });
    const items = [dish(1, 'Compact fixture meal', 10000), dish(2, 'Compact fixture curry', 12000), dish(3, 'Compact fixture bread', 3000)];
    const fixture = { rows: seed(), placed: null };
    await context.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: `market:${encodeURIComponent(api)}:${slug}:customer`, value: session });
    await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
      const data = JSON.parse(String(message)), array = Array.isArray(data);
      const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
      const changes = (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 }));
      if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) { const response = { status: 'ok', response: { postgres_changes: changes } }; socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response })); }
    }));
    const profileState = { mode: 'live', names: { [userId]: 'Asha Patil' }, reads: [], writes: [], failWrites: null, delay: 0 };
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.hostname === '127.0.0.1') return route.fallback();
      assert.equal(url.origin, api, 'no third-party requests');
      const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (url.pathname === '/auth/v1/token') return json(session);
      if (url.pathname === '/auth/v1/user') return json(user);
      if (url.pathname === '/rest/v1/businesses') return json(business);
      if (url.pathname === '/rest/v1/menu_items') return json(items);
      if (url.pathname === '/rest/v1/menu_categories') return json([{ id: items[0].category_id, name: 'Meals', sort_order: 0 }]);
      if (url.pathname === '/rest/v1/orders') return json(url.searchParams.has('id') ? fixture.placed : fixture.placed ? [fixture.placed] : []);
      const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
      if (url.pathname === '/rest/v1/rpc/list_addresses') return json(fixture.rows);
      if (url.pathname === '/rest/v1/rpc/place_order') {
        const body = request.postDataJSON(); orders.push(body);
        const terms = body.p_accepted_pricing;
        fixture.placed ??= { id: orderId, business_id: businessId, customer_id: userId, status: 'placed', version: 1, created_at: new Date().toISOString(), subtotal_paise: terms.subtotal_paise, delivery_fee_paise: terms.delivery_fee_paise, total_paise: terms.total_paise, customer_name: body.p_delivery.name, customer_phone: body.p_delivery.phone, delivery_address_line: 'Flat 3, Sai Krupa Apartments, Bharne Naka', order_items: terms.lines.map(line => ({ menu_item_id: line.menu_item_id, diet: null, name: items.find(entry => entry.id === line.menu_item_id)?.name ?? 'Dish', quantity: line.quantity, unit_price_paise: line.unit_price_paise, line_total_paise: line.line_total_paise })), order_status_history: [] };
        return json({ outcome: 'placed', id: orderId });
      }
      if (url.pathname === '/rest/v1/profiles') return answerProfile(profileState, route);
      throw new Error(`Unexpected request ${request.method()} ${url.pathname}`);
    });
    const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
    const visible = locator => locator.filter({ visible: true });
    const button = name => visible(page.getByRole('button', { name, exact: true }));
    const text = value => visible(page.getByText(value, { exact: true }));
    const radio = name => visible(page.getByRole('radio', { name, exact: true }));
    const box = async locator => { const found = await locator.boundingBox(); assert.ok(found, 'element has a box'); return found; };
    let shots = 0;
    const shot = async state => {
      if (!shotDir) return; shots++;
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 }); await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: `${shotDir}/${slug}-${shots}-${state}-${width}.png` });
      }
      await page.setViewportSize({ width: 390, height: 844 });
    };
    const toCart = async () => {
      await page.goto(server.url, { waitUntil: 'networkidle' });
      if (!(await page.getByRole('button', { name: /^Cart \(\d/ }).filter({ visible: true }).count())) for (let n = 0; n < 3; n++) await button('Add to cart').first().click();
      await visible(page.getByRole('button', { name: /^Cart \(/ })).click(); await cartReady(page);
    };
    try {
      await toCart();
      assert.equal(await visible(page.getByRole('button', { name: /^Remove one / })).count(), 3, 'three different dishes are in the cart');

      // 1. The compact cart at 390 x 844: nothing about the receiver, one address line, items, one bill line, one pinned bar.
      await text('Deliver to Work').waitFor();
      assert.equal(await page.getByText('Delivery details').count(), 0, 'no Delivery details card');
      assert.equal(await page.getByText('Inside our delivery area').count(), 0, 'the in-area strip is gone: the app only speaks up when something is wrong');
      assert.equal(await page.getByLabel('Name', { exact: true }).count() + await page.getByLabel('Mobile number', { exact: true }).count(), 0, 'with "Me" no receiver field is shown');
      assert.equal(await radio('Me').getAttribute('aria-checked'), 'true', '"Me" is the default');
      const addressText = visible(page.getByText('Shop 12, Station Road', { exact: false }));
      await addressText.waitFor(); await text('2.8 km').waitFor(); await text('Work').waitFor(); // the visible title, not only the screen-reader text
      assert.ok((await box(addressText)).height <= 26, 'the address is one line (ellipsis, not wrapping)');
      assert.equal(await page.getByText('Make this my default address').count(), 0, 'the default address needs no default checkbox');
      const bill = button(/^To pay ₹/);
      assert.equal(await bill.getAttribute('aria-expanded'), 'false', 'the bill starts collapsed');
      assert.equal(await text('Delivery fee').count(), 0, 'the breakdown is hidden while collapsed');
      await text('Cash on delivery').waitFor();
      const place = button('Place order');
      assert.match(await place.innerText(), /^Place order · ₹\d+$/, 'the pinned bar button carries the amount');
      assert.equal(await place.getAttribute('aria-describedby'), 'place-order-amount', 'the amount is its accessible description');
      assert.match(await page.locator('[id="place-order-amount"]').textContent(), /^To pay ₹\d+, cash on delivery$/);
      const viewport = 844, address = await box(addressText), more = await box(button(/^Add more (items|dishes)$/)), toPay = await box(bill), bar = await box(place), cod = await box(text('Cash on delivery'));
      assert.ok(address.y + address.height < 200, 'the address line is near the top');
      assert.ok(more.y + more.height <= viewport, 'three items and Add more items are inside the first viewport');
      assert.ok(toPay.y + toPay.height <= bar.y, 'the bill line is inside the first viewport and not covered by the pinned bar');
      assert.ok(bar.y + bar.height <= viewport && cod.y + cod.height <= viewport && Math.abs((cod.y + cod.height / 2) - (bar.y + bar.height / 2)) < 30, 'Cash on delivery and Place order share one pinned bar inside the viewport');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no horizontal overflow');
      await shot('default-compact');

      // 2. The bill expands to the existing breakdown and collapses again.
      await bill.click();
      assert.equal(await bill.getAttribute('aria-expanded'), 'true');
      await text('Delivery fee').waitFor(); await text('₹250').waitFor(); await text('₹20').waitFor();
      await text('This is the final amount. You pay it in cash when the food arrives. Any price changes need your OK before you order.').waitFor();
      await shot('bill-expanded');
      await bill.click(); await visible(page.getByText('Delivery fee', { exact: true })).waitFor({ state: 'hidden' });

      // 3. A chosen address that is not the default: the checkbox sits directly under the one-line address.
      await button('Change delivery address').click(); await visible(page.getByRole('radio', { name: /^Home/ })).click(); await button('Deliver to Home').click();
      await text('Deliver to Home').waitFor(); await text('Home').waitFor();
      const checkbox = visible(page.getByRole('checkbox', { name: 'Make this my default address', exact: true }));
      await checkbox.waitFor();
      const line = await box(visible(page.getByText('Flat 3, Sai Krupa Apartments, Bharne Naka', { exact: false }))), tick = await box(checkbox);
      assert.ok(tick.y >= line.y + line.height && tick.y - (line.y + line.height) < 24, 'the default checkbox is directly under the address line');
      await shot('non-default-address');

      // 4. "Someone else" reveals the receiver fields; a name and a valid mobile are required; the order carries them.
      await radio('Someone else').click();
      const name = visible(page.getByLabel('Recipient name', { exact: true })), mobile = visible(page.getByLabel('Recipient mobile number', { exact: true }));
      await name.waitFor(); await mobile.waitFor(); await shot('someone-else');
      await place.click(); await visible(page.getByText('Check the delivery details', { exact: false })).first().waitFor(); assert.equal(orders.length, 0, 'empty receiver details are refused');
      await name.fill('Ravi Kadam'); await mobile.fill('12345'); await place.click(); await visible(page.getByText('Check the delivery details', { exact: false })).first().waitFor(); await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))); assert.equal(orders.length, 0, 'an invalid mobile is refused');
      await mobile.fill('9000011111'); await place.click();
      await text('We couldn\'t confirm where you are').waitFor(); await button('Yes, place order').click(); // the no-location confirmation is unchanged
      await page.waitForURL(/\/orders\//);
      assert.deepEqual({ name: orders[0].p_delivery.name, phone: orders[0].p_delivery.phone }, { name: 'Ravi Kadam', phone: '+919000011111' });

      // 5. A default outside this restaurant's area is flagged and the customer must choose: the warning stays.
      fixture.rows = seed(3); fixture.placed = null; orders.length = 0;
      await page.evaluate(key => localStorage.removeItem(`market:checkout:${key}`), slug);
      await toCart();
      await text('Your default address is outside our delivery area').waitFor();
      await button('Choose delivery address').waitFor();
      assert.equal(await page.getByText(/^Deliver to /).count(), 0, 'nothing is chosen silently');
      await button('Choose a delivery address').waitFor(); await shot('outside-area');

      // 6. The longest custom label (40 characters) cannot push the distance and Change out of the card.
      const long = 'Grandmother Sulochana Pawar Wadi house X'; assert.equal(long.length, 40);
      fixture.rows = [row(4, 'other', 'Flat 9', 'Station Road, Khed', { is_default: true, custom_label: long })]; fixture.placed = null; orders.length = 0;
      await page.evaluate(key => localStorage.removeItem(`market:checkout:${key}`), slug); await toCart();
      await text(`Deliver to ${long}`).waitFor(); await text('1.2 km').waitFor();
      const change = await box(button('Change delivery address'));
      assert.ok(change.x >= 0 && change.x + change.width <= 390, 'Change stays inside a 390 px viewport');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'a long label does not overflow the row');
      await shot('long-label');

      // 7. Below the minimum order: Cash on delivery stays in the bar next to the subtotal and the blocked button, all inside 390 px.
      business.min_order_paise = 30000; fixture.rows = seed(2); await page.evaluate(key => localStorage.removeItem(`market:checkout:${key}`), slug);
      await toCart();
      await button(/^Add ₹\d+ more to order$/).waitFor(); await text('Cash on delivery').waitFor(); await text(brand ? 'Dishes' : 'Items').last().waitFor();
      const [cashBox, mainBox] = [await box(text('Cash on delivery')), await box(button(/^Add ₹\d+ more to order$/))];
      assert.ok(cashBox.x + cashBox.width <= mainBox.x && mainBox.x + mainBox.width <= 390 && mainBox.y + mainBox.height <= 844, 'the bar fits at 390 px without overlap');
      await shot('minimum-order'); business.min_order_paise = 0;
      assert.deepEqual(errors, []);
      console.log(`PASS: ${slug} compact checkout (#343): one-line address, Me by default, Someone else fields, collapsed bill, pinned bar, first-viewport layout, outside-area warning`);
    } catch (error) { if (shotDir) await page.screenshot({ path: `${shotDir}/${slug}-failure.png` }).catch(() => {}); throw error; }
    finally { await context.close(); await server.close(); }
  }
} finally { await browser.close(); }
