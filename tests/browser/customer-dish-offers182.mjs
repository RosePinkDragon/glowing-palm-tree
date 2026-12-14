import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { profilesUnavailable, cartReady } from './otp-login.mjs';

// #182 slice D3a-1b: dish special prices on the customer menu. Real built exports of both brands, synthetic HTTP only.
// a) the menu row (struck price, special, chip, spoken label, "Free", nothing for an equal price, an 80-character name, a long offer name, no overflow, no motion);
// b) the dish sheet ("You save", the Add total) while the cart keeps menu prices; c) the fake clock moving a window edge with no new request;
// d) a failing or empty listing; e) demo mode; f) first-order-only specials for a customer who has ordered.
const api = 'https://market-fixture.supabase.co';
const shots = process.env.DISH_OFFER_SHOTS ?? 'dist/browser';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const userId = '182d3a00-0000-4000-8000-000000000001', orderId = '182d3a00-0000-4000-8000-000000000002';
const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'dish-offers@example.test', user_metadata: {}, app_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: '182d3a00-0000-4000-8000-000000000003', exp: Math.floor(Date.now() / 1000) + 86400 * 3 })}.fixture`, refresh_token: 'dish-offers-fixture', expires_in: 86400 * 3, expires_at: Math.floor(Date.now() / 1000) + 86400 * 3, token_type: 'bearer', user };
const ist = (clock, day = '2026-12-02') => Date.parse(`${day}T${clock}+05:30`);
const visible = locator => locator.filter({ visible: true });
const longName = 'Grand coastal seafood platter with prawns, surmai, bombil, kokum curry and rice.';
const longOffer = 'Extra long happy hour special offer name';
assert.equal(longName.length, 80); assert.equal(longOffer.length, 40);
const id = n => `182d3a00-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const category = { id: '182d3a00-0000-4000-8000-000000000011', name: 'Meals', sort_order: 0 };
const dish = (n, name, price) => ({ id: id(n), name, description: 'Synthetic fixture', category_id: category.id, menu_categories: { name: category.name, sort_order: 0 }, price_paise: price, available: true, is_demo: false, is_featured: false, sort_order: n, image_url: null });
const dishes = [dish(1, longName, 25000), dish(2, 'Free fixture dessert', 12000), dish(3, 'Equal fixture soup', 15000)];
const everyDay = [1, 2, 3, 4, 5, 6, 7];
const offer = (n, name, rows, extra = {}) => ({ id: `182d3a00-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`, name, kind: 'dish_price', first_order_only: false, ends_at: null, window: null, dishes: rows.map(([item, paise]) => ({ menu_item_id: id(item), special_price_paise: paise })), ...extra });
const listing = [offer(1, longOffer, [[1, 19900]]), offer(2, 'Free dessert', [[2, 0]])];

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir(shots, { recursive: true });
const errors = [];
try {
  for (const [index, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const server = await serveWeb(`apps/${slug}-customer/dist/web`);
    const businessId = `182d3a00-0000-4000-8000-00000000000${index + 4}`;
    const fx = { offers: listing, mode: 'list', calls: 0, orders: [], demo: false };
    const business = () => ({ id: businessId, slug, name: index ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: fx.demo, ordering_enabled: true, accepting_orders: true });
    const placed = status => ({ id: orderId, business_id: businessId, customer_id: userId, status, version: 1, created_at: '2026-12-01T06:30:00Z', subtotal_paise: 25000, delivery_fee_paise: 2000, total_paise: 27000, customer_name: 'Synthetic customer', customer_phone: '9876543210', delivery_address_line: 'Flat 3, Bharne Naka', order_items: [{ menu_item_id: id(1), diet: null, name: longName, quantity: 1, unit_price_paise: 25000, line_total_paise: 25000 }], order_status_history: [] });
    /** A fresh page. `clock` is an India time on 2 Dec 2026 (the fake clock keeps running); `mode` and `offers` are set on `fx` before calling. */
    const open = async ({ width = 390, signedIn = false, clock = '12:00:00', reducedMotion = 'reduce' } = {}) => {
      const context = await browser.newContext({ viewport: { width, height: 844 }, serviceWorkers: 'block', reducedMotion });
      if (signedIn) await context.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: `market:${encodeURIComponent(api)}:${slug}:customer`, value: session });
      await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
        const data = JSON.parse(String(message)), array = Array.isArray(data);
        const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
        if (!['phx_join', 'heartbeat', 'phx_leave'].includes(event)) return;
        const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, i) => ({ ...change, id: i + 1 })) } };
        socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
      }));
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === server.url) return route.fallback();
        assert.equal(url.origin, api, 'no unconfigured third-party calls');
        const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        switch (url.pathname) {
          case '/auth/v1/token': return json(session);
          case '/auth/v1/user': return json(user);
          case '/rest/v1/businesses': return json(business());
          case '/rest/v1/menu_items': return json(dishes);
          case '/rest/v1/menu_categories': return json([category]);
          case '/rest/v1/customer_businesses': return json([]);
          case '/rest/v1/orders': return json(url.searchParams.has('id') ? fx.orders[0] ?? null : fx.orders);
          case '/rest/v1/rpc/list_addresses': return json([]);
          case '/rest/v1/rpc/list_active_offers': return json([]);
          case '/rest/v1/rpc/quote_order': return json({ outcome: 'quoted', pricing: null, offer_error: null, nudge: null });
          case '/rest/v1/profiles': return profilesUnavailable(route);
          case '/rest/v1/rpc/list_active_dish_offers':
            fx.calls++;
            if (fx.mode === 'fail') return json({ code: 'XX000', message: 'fixture listing failure', details: null, hint: null }, 500);
            return json(fx.mode === 'empty' ? [] : fx.offers);
          default: throw new Error(`Unexpected dish offer fixture ${request.method()} ${url.pathname}`);
        }
      });
      const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
      await page.clock.install({ time: ist(clock) });
      await page.goto(server.url, { waitUntil: 'domcontentloaded' });
      return { context, page, group: label => visible(page.getByRole('group', { name: label, exact: true })), row: name => visible(page.getByRole('button', { name: `View details for ${name}`, exact: true })), anySpecial: () => page.getByRole('group', { name: /^Was .*, now / }) };
    };
    const reset = (patch = {}) => { Object.assign(fx, { offers: listing, mode: 'list', calls: 0, orders: [], demo: false }, patch); };
    const noOverflow = async (page, what) => {
      const wide = await page.evaluate(() => {
        const limit = innerWidth + 1;
        const over = Array.from(document.querySelectorAll('body *')).filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > limit && !node.closest('[aria-hidden="true"]'); }).slice(0, 3).map(node => `${node.tagName} ${node.textContent?.slice(0, 40)}`);
        return { scroll: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), inner: innerWidth, over };
      });
      assert.ok(wide.scroll <= wide.inner, `${what}: no horizontal overflow (${wide.scroll} > ${wide.inner})`);
      assert.deepEqual(wide.over, [], `${what}: nothing sticks out past the right edge`);
    };
    const noErrorUi = async (page, what) => {
      const text = await page.evaluate(() => document.body.innerText);
      assert.doesNotMatch(text, /could not|something went wrong|error|failed|unavailable/i, `${what}: no error UI (${text.match(/.{0,30}(could not|something went wrong|error|failed|unavailable).{0,30}/i)?.[0]})`);
      assert.equal(await page.getByRole('alert').count(), 0, `${what}: no alert`);
    };

    // a) The menu, signed out, at 390 and 320 px, with reduced motion.
    for (const width of [390, 320]) {
      reset();
      const { context, page, group, row, anySpecial } = await open({ width });
      const special = group('Was 250 rupees, now 199 rupees');
      await special.waitFor();
      assert.equal(await special.count(), 1, `${slug} ${width}: one special on the long-named dish`);
      const text = await special.innerText();
      assert.match(text, /₹250/); assert.match(text, /₹199/);
      const struck = await special.getByText('₹250', { exact: true }).evaluate(node => getComputedStyle(node).textDecorationLine);
      assert.match(struck, /line-through/, 'the menu price is struck');
      const plain = await special.getByText('₹199', { exact: true }).evaluate(node => getComputedStyle(node).textDecorationLine);
      assert.doesNotMatch(plain, /line-through/, 'the special price is not struck');
      // The offer chip sits in the price group (stacked menu) or under the carta row: either way one truncated line that never sticks out of the screen or its group.
      const chipText = visible(page.getByText(longOffer, { exact: true }));
      assert.equal(await chipText.count(), 1, `${slug} ${width}: the offer chip shows the offer name once`);
      const chip = await chipText.evaluate(node => { const group = node.closest('[role="group"]')?.getBoundingClientRect(), box = node.getBoundingClientRect(), style = getComputedStyle(node); return { within: box.right <= (group ? Math.min(group.right, innerWidth) : innerWidth) + 1, whiteSpace: style.whiteSpace, ellipsis: style.textOverflow, height: box.height }; });
      assert.ok(chip.within, 'chip stays inside its row and the screen'); assert.equal(chip.whiteSpace, 'nowrap'); assert.equal(chip.ellipsis, 'ellipsis'); assert.ok(chip.height < 30, 'one line');
      // Free: "Free" and the spoken "free".
      const free = group('Was 120 rupees, now free'); await free.waitFor();
      assert.match(await free.innerText(), /Free/); assert.match(await free.innerText(), /₹120/);
      // The dish with no offer shows its plain price and no group.
      await row('Equal fixture soup').waitFor();
      assert.equal(await anySpecial().count(), 2, 'exactly the two specials');
      assert.ok(await visible(page.getByText('₹150', { exact: true })).count() >= 1, 'a dish with no special keeps its menu price');
      assert.equal(await page.getByRole('group', { name: /now 150 rupees/ }).count(), 0);
      assert.equal(fx.calls, 1, 'one listing request on load');
      // Reduced motion: the setting is on and nothing in the special groups is animated or transitioning.
      assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), true);
      const motion = await page.evaluate(() => Array.from(document.querySelectorAll('[role="group"]')).filter(node => /^Was /.test(node.getAttribute('aria-label') ?? '')).flatMap(node => [node, ...node.querySelectorAll('*')]).map(node => ({ animations: node.getAnimations().length, animation: getComputedStyle(node).animationName, transition: getComputedStyle(node).transitionDuration })));
      assert.ok(motion.length > 0 && motion.every(item => item.animations === 0 && item.animation === 'none' && /^0s(, 0s)*$/.test(item.transition)), `nothing animated: ${JSON.stringify(motion.find(item => item.animations || item.animation !== 'none' || !/^0s(, 0s)*$/.test(item.transition)))}`);
      await noOverflow(page, `${slug} ${width} menu`);
      if (width === 390) await page.screenshot({ path: `${shots}/${slug}-dish-specials-menu-390.png`, fullPage: true });

      // b) The dish sheet: savings and the Add total follow the quantity, and the cart keeps menu prices.
      await row(longName).click();
      const dialog = page.getByRole('dialog'); await dialog.waitFor();
      await dialog.getByText('You save ₹51', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Increase quantity', exact: true }).click();
      await dialog.getByText('You save ₹102', { exact: true }).waitFor();
      const add = dialog.getByRole('button', { name: /^Add · /, exact: false });
      await add.filter({ hasText: 'Add · ₹398' }).waitFor();
      assert.ok(await dialog.getByRole('group', { name: 'Was 250 rupees, now 199 rupees' }).count() >= 1, 'the sheet price has the spoken label');
      await noOverflow(page, `${slug} ${width} sheet`);
      if (width === 390) await page.screenshot({ path: `${shots}/${slug}-dish-specials-sheet-390.png` });
      await add.click(); await dialog.waitFor({ state: 'hidden' });
      await visible(page.getByRole('button', { name: /^Cart \(2\)/ })).click(); await cartReady(page);
      await visible(page.getByText('₹500', { exact: true })).first().waitFor();
      assert.equal(await visible(page.getByText('₹398')).count(), 0, 'the cart does not use the special price');
      assert.equal(await visible(page.getByText('₹199')).count(), 0, 'no special price in the cart');
      const stored = await page.evaluate(() => Object.entries({ ...localStorage }).concat(Object.entries({ ...sessionStorage })).map(([key, value]) => `${key}=${value}`).join('\n'));
      assert.doesNotMatch(stored, /19900|specialPrice|special_price|Happy|Free dessert|dish_offer/, 'specials are never stored');
      assert.match(stored, /25000/, 'the cart stored the menu price');
      await context.close();
    }

    // c) The fake clock: 17:59:30 with a window ending at 18:00. The special goes at the edge, with no new request; a window about to open comes the same way.
    {
      reset({ offers: [offer(3, 'Happy hour', [[1, 19900]], { window: { from: '14:00', to: '18:00', days: everyDay } })] });
      const { context, page, group, row } = await open({ clock: '17:59:30' });
      const special = group('Was 250 rupees, now 199 rupees'); await special.waitFor();
      assert.equal(fx.calls, 1);
      await page.clock.fastForward(60_000);
      await special.waitFor({ state: 'hidden' });
      await visible(page.getByText('₹250', { exact: true })).first().waitFor();
      assert.equal(await page.getByRole('group', { name: /^Was / }).count(), 0, 'the plain menu price is back');
      assert.equal(fx.calls, 1, 'the window edge needs no new request');
      await context.close();

      reset({ offers: [offer(4, 'Happy hour', [[1, 19900]], { window: { from: '12:00', to: '18:00', days: everyDay } })] });
      const early = await open({ clock: '11:59:30' });
      await early.row(longName).waitFor();
      for (let i = 0; i < 50 && !fx.calls; i++) await early.page.waitForTimeout(100);
      await early.page.waitForTimeout(300); // the answer is in and the edge timer is set before the clock jumps
      assert.equal(fx.calls, 1);
      assert.equal(await early.anySpecial().count(), 0, 'before the window opens: menu price');
      await early.page.clock.fastForward(60_000);
      await early.group('Was 250 rupees, now 199 rupees').waitFor();
      assert.equal(fx.calls, 1, 'opening needs no new request either');
      await early.context.close();
    }

    // d) A failing or empty listing: menu prices, no error UI.
    for (const mode of ['fail', 'empty']) {
      reset({ mode });
      const { context, page, row, anySpecial } = await open();
      await row(longName).waitFor();
      for (let i = 0; i < 50 && !fx.calls; i++) await page.waitForTimeout(100);
      assert.ok(fx.calls >= 1, `${mode}: the listing was asked for`);
      await page.waitForTimeout(500);
      assert.equal(await anySpecial().count(), 0, `${mode}: menu prices only`);
      await visible(page.getByText('₹250', { exact: true })).first().waitFor();
      await noErrorUi(page, mode);
      await visible(page.getByRole('button', { name: 'Add to cart', exact: true })).first().click(); // browsing and ordering still work
      await visible(page.getByRole('button', { name: /^Cart \(1\)/ })).waitFor();
      await context.close();
    }
    // A special that is not below the menu price is no special: the listing is refused as a whole and the menu shows menu prices.
    {
      reset({ offers: [offer(5, 'Same price', [[3, 15000]])] });
      const { context, page, row, anySpecial } = await open();
      await row('Equal fixture soup').waitFor();
      for (let i = 0; i < 50 && !fx.calls; i++) await page.waitForTimeout(100);
      await page.waitForTimeout(500);
      assert.equal(await anySpecial().count(), 0, 'a special equal to the menu price shows nothing');
      await visible(page.getByText('₹150', { exact: true })).first().waitFor();
      await noErrorUi(page, 'equal price');
      await context.close();
    }

    // e) Demo mode never asks for or shows a special.
    {
      reset({ demo: true });
      const { context, page, row, anySpecial } = await open();
      await row(longName).waitFor();
      await page.waitForTimeout(800);
      assert.equal(fx.calls, 0, 'demo: no listing request');
      assert.equal(await anySpecial().count(), 0, 'demo: no special');
      await context.close();
    }

    // f) First-order-only: shown while there is no order, hidden once the customer has one that is not cancelled, still shown after a cancelled one.
    {
      const first = [offer(6, 'First order treat', [[1, 19900]], { first_order_only: true })];
      reset({ offers: first });
      const fresh = await open({ signedIn: true });
      await fresh.group('Was 250 rupees, now 199 rupees').waitFor();
      await fresh.page.waitForTimeout(800);
      assert.equal(await fresh.anySpecial().count(), 1, 'a customer with no order still sees it');
      await fresh.context.close();

      reset({ offers: first, orders: [placed('cancelled')] });
      const cancelled = await open({ signedIn: true });
      await cancelled.group('Was 250 rupees, now 199 rupees').waitFor();
      await cancelled.page.waitForTimeout(800);
      assert.equal(await cancelled.anySpecial().count(), 1, 'a cancelled order does not count (the server rule)');
      await cancelled.context.close();

      reset({ offers: first, orders: [placed('placed')] });
      const ordered = await open({ signedIn: true });
      await ordered.row(longName).waitFor();
      for (let i = 0; i < 100 && await ordered.anySpecial().count(); i++) await ordered.page.waitForTimeout(100);
      await ordered.page.waitForTimeout(500);
      assert.equal(await ordered.anySpecial().count(), 0, 'a customer who has ordered no longer sees a first-order special');
      await ordered.context.close();
    }
    await server.close?.();
  }
  assert.deepEqual(errors, [], 'no page errors');
} finally {
  await browser.close();
}
