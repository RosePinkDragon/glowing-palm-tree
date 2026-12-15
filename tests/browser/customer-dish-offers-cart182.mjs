import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { profilesUnavailable, cartReady } from './otp-login.mjs';

// #182 slice D3a-2: dish special prices in the customer cart and checkout. Real built exports of both brands, synthetic HTTP only.
// The quote_order / place_order fixture below implements the slice D1 rules: a special price is the best price per dish; a dish on a special is left out of
// order-level offers and coupons (percent and flat work on the ELIGIBLE subtotal, a coupon's minimum counts it too); the restaurant's own minimum counts the
// whole cart at the price charged; total = effective subtotal + delivery - order discount. place_order compares the accepted pricing key for key.
// 1) mixed cart: bill breakdown and a successful place with no revised-pricing screen (390 and 320 px); 2) all-special cart + coupon: no-benefit text (390, 320);
// 3) the nudge and a coupon minimum count only regular-price dishes; 4) restaurant minimum at special prices, and when the quote drops the special;
// 5) a special ending between quote and place: its own message, the valid code kept, the second tap places; 6) pricing_changed shows "was -> now";
// 7) a failing quote shows the estimate, then the server revises it; 8) a quote without the special the menu showed: the note; 9) a window edge on a fake clock re-quotes;
// 10) signed out: the estimate.
const api = 'https://market-fixture.supabase.co';
const shots = process.env.DISH_OFFER_CART_SHOTS ?? 'dist/browser';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const userId = '182d3c00-0000-4000-8000-000000000001', orderId = '182d3c00-0000-4000-8000-000000000002', addressId = '182d3c00-0000-4000-8000-000000000003';
const autoId = '182d3c00-0000-4000-8000-0000000000a1', flatId = '182d3c00-0000-4000-8000-0000000000a2', bigId = '182d3c00-0000-4000-8000-0000000000a3';
const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'dish-cart@example.test', user_metadata: {}, app_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: userId, exp: Math.floor(Date.now() / 1000) + 86400 * 3 })}.fixture`, refresh_token: 'dish-cart-fixture', expires_in: 86400 * 3, expires_at: Math.floor(Date.now() / 1000) + 86400 * 3, token_type: 'bearer', user };
const HOME = { latitude: 17.719, longitude: 73.397 };
const address = { id: addressId, label: 'home', custom_label: null, house: 'Flat 3', street_area: 'Sai Krupa Apartments, Bharne Naka', landmark: null, ...HOME, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', in_area: true, distance_m: 1200 };
const ist = (clock, day = '2026-12-02') => Date.parse(`${day}T${clock}+05:30`);
const id = n => `182d3c00-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const category = { id: '182d3c00-0000-4000-8000-000000000011', name: 'Meals', sort_order: 0 };
const CHICKEN = id(1), DAL = id(2), RAITA = id(3);
const prices = { [CHICKEN]: 25000, [DAL]: 30000, [RAITA]: 10000 }, names = { [CHICKEN]: 'Butter chicken', [DAL]: 'Dal tadka', [RAITA]: 'Cucumber raita' };
const dish = (itemId, n) => ({ id: itemId, name: names[itemId], description: 'Synthetic fixture', category_id: category.id, menu_categories: { name: category.name, sort_order: 0 }, price_paise: prices[itemId], available: true, is_demo: false, is_featured: false, sort_order: n, image_url: null });
const menu = [dish(CHICKEN, 1), dish(DAL, 2), dish(RAITA, 3)];
const everyDay = [1, 2, 3, 4, 5, 6, 7];
const offerId = n => `182d3c00-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const listed = (n, name, rows, extra = {}) => ({ id: offerId(n), name, kind: 'dish_price', first_order_only: false, ends_at: null, window: null, dishes: rows.map(([item, paise]) => ({ menu_item_id: item, special_price_paise: paise })), ...extra });
const happy = { id: offerId(1), name: 'Happy hour', price: 19900 };
const autoOffer = { id: autoId, name: 'Launch offer', code: null, kind: 'percent' };
const codes = { SAVE50: { offer: { id: flatId, name: 'Flat 50', code: 'SAVE50', kind: 'flat' }, minPaise: 0, amountPaise: 5000 }, SAVE100: { offer: { id: bigId, name: 'Flat 100', code: 'SAVE100', kind: 'flat' }, minPaise: 40000, amountPaise: 10000 } };
const fee = 2000;
// `--brand=ammu-sammu` runs one brand (for a quick look); with no argument both run, as in CI.
const only = process.argv.find(arg => arg.startsWith('--brand='))?.slice('--brand='.length);
const visible = locator => locator.filter({ visible: true });
const trace = (...parts) => { if (process.env.JOURNEY_TRACE) console.log(...parts); };

/** The server's quote (slice D1): `special` maps dish -> the special price in force on the server now. */
function priceCart(items, code, special, minPaise) {
  const lines = []; let subtotal = 0, eligible = 0, dishDiscount = 0;
  for (const { menu_item_id: itemId, quantity } of items) {
    const unit = prices[itemId], on = special[itemId];
    if (on) {
      const discount = (unit - on.price) * quantity;
      lines.push({ menu_item_id: itemId, quantity, unit_price_paise: unit, line_total_paise: unit * quantity - discount, dish_discount_paise: discount, dish_offer: { id: on.id, name: on.name, kind: 'dish_price', price_paise: on.price } });
      dishDiscount += discount; subtotal += unit * quantity - discount;
    } else { lines.push({ menu_item_id: itemId, quantity, unit_price_paise: unit, line_total_paise: unit * quantity }); eligible += unit * quantity; subtotal += unit * quantity; }
  }
  let offer = null, discount = 0, offerError = null, nudge = null;
  const automatic = () => { // 20% up to Rs 100 on an ELIGIBLE subtotal of Rs 300 or more
    if (eligible >= 30000) { offer = autoOffer; discount = Math.min(Math.floor(eligible * 20 / 100), 10000); } else nudge = { offer_id: autoId, name: 'Launch offer', kind: 'percent', value: 20, shortfall_paise: 30000 - eligible };
  };
  const coupon = code ? codes[code] : null;
  if (code && !coupon) { offerError = { reason: 'not_found' }; automatic(); }
  else if (coupon && eligible < coupon.minPaise) { offerError = { reason: 'min_order', shortfall_paise: coupon.minPaise - eligible }; automatic(); }
  else if (coupon) {
    const saved = Math.min(coupon.amountPaise, eligible);
    if (saved <= 0) { offerError = { reason: 'no_benefit' }; automatic(); } else { offer = coupon.offer; discount = saved; }
  } else automatic();
  const pricing = { lines, ...(dishDiscount ? { dish_discount_paise: dishDiscount } : {}), delivery_fee_paise: fee, min_order_paise: minPaise, subtotal_paise: subtotal, total_paise: subtotal + fee - discount, ...(offer ? { discount_paise: discount, offer } : {}) };
  return { pricing, offerError, nudge };
}

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir(shots, { recursive: true });
const errors = [];
try {
  for (const [index, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    if (only && only !== slug) continue;
    const server = await serveWeb(`apps/${slug}-customer/dist/web`);
    const businessId = `182d3c00-0000-4000-8000-00000000000${index + 4}`;
    const fx = { listing: [], special: {}, min: 0, quotes: [], orders: [], placed: null, mode: 'placed', quoteMode: 'ok', hold: null, pricingChanged: 0, lists: 0 };
    const reset = (patch = {}) => Object.assign(fx, { listing: [listed(1, happy.name, [[CHICKEN, happy.price]])], special: { [CHICKEN]: happy }, min: 0, quotes: [], orders: [], placed: null, mode: 'placed', quoteMode: 'ok', hold: null, pricingChanged: 0, lists: 0 }, patch);
    const holdNextQuote = () => { let release, arrived; const promise = new Promise(r => { release = r; }), seen = new Promise(r => { arrived = r; }); fx.hold = { promise, arrived }; return { release, seen }; };
    const until = async (check, what) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 50)); assert.ok(check(), what); };
    const business = () => ({ id: businessId, slug, name: index ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: fee, min_order_paise: fx.min, is_demo: false, ordering_enabled: true, accepting_orders: true });

    /** A fresh signed-in (or signed-out) page. `clock` (an India time on 2 Dec 2026) installs a fake clock that keeps running. */
    const open = async ({ width = 390, signedIn = true, clock = null } = {}) => {
      const context = await browser.newContext({ viewport: { width, height: 844 }, serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { ...HOME, accuracy: 12 } });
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
        const path = url.pathname;
        if (path === '/auth/v1/token') return json(session);
        if (path === '/auth/v1/user') return json(user);
        if (path === '/rest/v1/businesses') return json(business());
        if (path === '/rest/v1/menu_items') return json(menu);
        if (path === '/rest/v1/menu_categories') return json([category]);
        if (path === '/rest/v1/customer_businesses') return json([]);
        if (path === '/rest/v1/orders') return json(url.searchParams.has('id') ? fx.placed : fx.placed ? [fx.placed] : []);
        if (path === '/rest/v1/rpc/list_addresses') return json([address]);
        if (path === '/rest/v1/rpc/list_active_dish_offers') return json(fx.listing);
        if (path === '/rest/v1/rpc/list_active_offers') { fx.lists++; return json([{ id: autoId, name: 'Launch offer', kind: 'percent', value: 20, max_discount_paise: 10000, min_order_paise: 30000, first_order_only: false, ends_at: null, window: null }]); }
        if (path === '/rest/v1/profiles') return profilesUnavailable(route);
        if (path === '/rest/v1/rpc/quote_order') {
          const body = request.postDataJSON(); fx.quotes.push(body); trace('quote', fx.quotes.length, Date.now(), JSON.stringify(body.p_items.map(i => i.quantity)), body.p_offer_code ?? '');
          if (fx.quoteMode === 'fail') return json({ message: 'quote exploded' }, 500);
          const q = priceCart(body.p_items, body.p_offer_code, fx.special, fx.min);
          if (fx.hold) { const held = fx.hold; fx.hold = null; held.arrived(); await held.promise; }
          return json({ outcome: 'quoted', pricing: q.pricing, offer_error: q.offerError, nudge: q.nudge });
        }
        if (path === '/rest/v1/rpc/place_order') {
          const body = request.postDataJSON(); fx.orders.push(body);
          const accepted = body.p_accepted_pricing, dishAccepted = accepted.lines.some(line => line.dish_offer);
          if (fx.mode === 'expire') { // the special price ended between the quote and now: slice D1 answers offer_changed with the dish offer's reason and the repriced quote
            fx.mode = 'placed'; fx.special = {};
            const q = priceCart(body.p_items, body.p_offer_code, fx.special, fx.min);
            if (dishAccepted) return json({ outcome: 'offer_changed', reason: 'outside_window', pricing: q.pricing });
          }
          if (fx.mode === 'moved') { fx.mode = 'placed'; fx.special = { [CHICKEN]: { ...happy, price: 15000 } }; return json({ outcome: 'pricing_changed', pricing: priceCart(body.p_items, body.p_offer_code, fx.special, fx.min).pricing }); }
          if (fx.mode === 'dropped') { fx.mode = 'placed'; fx.special = {}; return json({ outcome: 'pricing_changed', pricing: priceCart(body.p_items, body.p_offer_code, fx.special, fx.min).pricing }); }
          const q = priceCart(body.p_items, body.p_offer_code, fx.special, fx.min);
          try { assert.deepEqual(accepted, q.pricing); } catch { fx.pricingChanged++; return json({ outcome: 'pricing_changed', pricing: q.pricing }); }
          const p = q.pricing;
          fx.placed ??= { id: orderId, business_id: businessId, customer_id: userId, status: 'placed', version: 1, created_at: new Date().toISOString(), subtotal_paise: p.subtotal_paise, delivery_fee_paise: p.delivery_fee_paise, total_paise: p.total_paise,
            discount_paise: p.discount_paise ?? 0, ...(p.dish_discount_paise ? { dish_discount_paise: p.dish_discount_paise } : {}), ...(p.offer ? { offer_id: p.offer.id, offer_name: p.offer.name, offer_code: p.offer.code, offer_kind: p.offer.kind } : {}),
            customer_name: body.p_delivery.name, customer_phone: body.p_delivery.phone, delivery_address_line: 'Flat 3, Sai Krupa Apartments, Bharne Naka',
            order_items: p.lines.map(line => ({ menu_item_id: line.menu_item_id, diet: null, name: names[line.menu_item_id], quantity: line.quantity, unit_price_paise: line.unit_price_paise, line_total_paise: line.line_total_paise,
              ...(line.dish_offer ? { dish_offer_id: line.dish_offer.id, dish_offer_name: line.dish_offer.name, dish_offer_kind: 'dish_price', dish_offer_price_paise: line.dish_offer.price_paise, dish_discount_paise: line.dish_discount_paise } : {}) })), order_status_history: [] };
          return json({ outcome: 'placed', id: orderId, ...(p.dish_discount_paise ? { dish_discount_paise: p.dish_discount_paise } : {}), ...(p.discount_paise ? { discount_paise: p.discount_paise } : {}) });
        }
        throw new Error(`Unexpected dish cart fixture ${request.method()} ${path}`);
      });
      const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
      if (clock) await page.clock.install({ time: ist(clock) });
      await page.goto(server.url, { waitUntil: 'networkidle' });
      const button = name => visible(page.getByRole('button', { name, exact: true })), text = value => visible(page.getByText(value, { exact: true }));
      const kit = {
        context, page, button, text, lastQuote: () => fx.quotes.at(-1),
        group: label => visible(page.getByRole('group', { name: label, exact: true })),
        /** Adds `quantity` of a dish from its sheet (the menu rows only say "Add to cart"). */
        addDish: async (name, quantity = 1) => {
          await visible(page.getByRole('button', { name: `View details for ${name}`, exact: true })).click();
          const dialog = page.getByRole('dialog'); await dialog.waitFor();
          for (let i = 1; i < quantity; i++) await dialog.getByRole('button', { name: 'Increase quantity', exact: true }).click();
          await dialog.getByRole('button', { name: /^Add · /, exact: false }).click(); await dialog.waitFor({ state: 'hidden' });
        },
        openCart: async () => {
          await visible(page.getByRole('button', { name: /^Cart \(/ })).click(); await cartReady(page);
          if (signedIn) { await visible(page.getByLabel('Name', { exact: true })).fill('Rohan Sawant'); await visible(page.getByLabel('Mobile number', { exact: true })).fill('9876543210'); await text('Deliver to Home').waitFor(); }
        },
        apply: async code => { if (await button('Have a code?').count()) await button('Have a code?').click(); await visible(page.getByLabel('Offer code', { exact: true })).fill(code); await button('Apply').click(); },
        openBill: async () => { const toggle = visible(page.getByRole('button', { name: /^To pay ₹/ })); if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click(); },
        placeText: async () => (await button('Place order').innerText()).replace(/\s+/g, ' '),
        noOverflow: async what => {
          const wide = await page.evaluate(() => {
            const limit = innerWidth + 1;
            const over = Array.from(document.querySelectorAll('body *')).filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > limit && !node.closest('[aria-hidden="true"]'); }).slice(0, 3).map(node => `${node.tagName} ${node.textContent?.slice(0, 40)}`);
            return { scroll: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), inner: innerWidth, over };
          });
          assert.ok(wide.scroll <= wide.inner, `${what}: no horizontal overflow (${wide.scroll} > ${wide.inner})`);
          assert.deepEqual(wide.over, [], `${what}: nothing sticks out past the right edge`);
        },
      };
      return kit;
    };
    /** Jump the page's clock by `ms` ONCE, then wait (up to 15 s) until the page reads the later time. Never repeated: a second jump after a slow answer would add a second, legitimate request. */
    const jump = async (page, ms) => {
      const before = await page.evaluate(() => Date.now());
      await page.clock.fastForward(ms);
      for (let i = 0; i < 750 && await page.evaluate(() => Date.now()) < before + ms; i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(await page.evaluate(() => Date.now()) >= before + ms, `the page clock reads ${ms} ms later`);
    };
    const settle = page => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
    /** A bill row is its label and its value side by side, and nothing else. */
    const billRow = async (page, label, value) => {
      const row = visible(page.getByText(label, { exact: true })).locator('xpath=..').filter({ hasText: value }).first(); // "Dishes" is also a card heading
      await row.waitFor();
      assert.equal((await row.innerText()).replace(/\s+/g, ' ').trim(), `${label} ${value}`);
    };
    const mixedCart = async k => { await k.addDish('Butter chicken', 2); await k.addDish('Dal tadka'); await k.openCart(); };

    trace(slug, 'scenario 1');
    // 1) A mixed cart: 2 x Butter chicken (Rs 250, special Rs 199) + Dal tadka (Rs 300), the automatic 20% offer on the eligible Rs 300 only.
    //    Item total 800, special prices -102, discount -60, delivery 20, to pay 658.
    for (const width of [390, 320]) {
      reset();
      const k = await open({ width }); const { page, text, button } = k;
      await mixedCart(k);
      const line = k.group('Butter chicken: Was 250 rupees, now 199 rupees each × 2 = ₹398. You save ₹102');
      await line.waitFor();
      assert.equal(await line.count(), 1, `${slug} ${width}: the special line has the spoken was/now label`);
      await text('₹199 each').waitFor();
      assert.match(await line.getByText('₹500', { exact: true }).evaluate(node => getComputedStyle(node).textDecorationLine), /line-through/, 'the menu total is struck');
      assert.doesNotMatch(await line.getByText('₹398', { exact: true }).evaluate(node => getComputedStyle(node).textDecorationLine), /line-through/, 'the total charged is not struck');
      await line.getByText('Happy hour', { exact: true }).waitFor();
      await text('You save ₹102').waitFor();
      assert.equal(await k.group('Dal tadka: ₹300 × 1 = ₹300').count(), 1, 'a regular dish is drawn as before');
      await text('Offer applied: Launch offer').waitFor();
      await text('Saves ₹60 on regular-price dishes').waitFor();
      await text('Special-price dishes aren\'t included in coupons.').waitFor();
      await text('You saved ₹162').waitFor();
      assert.match(await k.placeText(), /Place order · ₹658$/);
      await k.openBill();
      await billRow(page, index ? 'Dishes' : 'Item total', '₹800');
      await billRow(page, 'Special prices', '−₹102');
      await billRow(page, 'Discount (Launch offer)', '−₹60');
      await billRow(page, 'Delivery fee', '₹20');
      assert.equal(fx.quotes.at(-1).p_offer_code, null);
      await k.noOverflow(`${slug} ${width} cart`);
      if (width === 390) await page.screenshot({ path: `${shots}/${slug}-dish-cart-mixed-390.png`, fullPage: true });
      if (width === 320) await page.screenshot({ path: `${shots}/${slug}-dish-cart-mixed-320.png`, fullPage: true });
      if (width === 390) {
        await button('Place order').click(); await page.waitForURL(/\/orders\//);
        assert.equal(fx.pricingChanged, 0, 'the server accepted the pricing as sent');
        assert.equal(await page.getByText('Review revised order').count(), 0, 'no revised-pricing screen');
        assert.equal(fx.orders.length, 1);
        const sent = fx.orders[0].p_accepted_pricing;
        assert.deepEqual([sent.subtotal_paise, sent.dish_discount_paise, sent.discount_paise, sent.total_paise], [69800, 10200, 6000, 65800]);
        assert.equal(sent.lines[0].dish_offer.price_paise, 19900); assert.equal(sent.lines[0].unit_price_paise, 25000, 'the menu price stays the unit price');
      }
      await k.context.close();
    }

    trace(slug, 'scenario 2');
    // 2) An all-special cart: no percent discount, a nudge for regular-price dishes, and a coupon that would save nothing says why.
    for (const width of [390, 320]) {
      reset();
      const k = await open({ width }); const { page, text } = k;
      await k.addDish('Butter chicken', 2); await k.openCart();
      await text('You save ₹102').waitFor(); await text('You saved ₹102').waitFor();
      assert.equal(await page.getByText(/^Offer applied/).count(), 0, 'an all-special cart gets no percent discount');
      await text('Add ₹300 more of regular-price dishes to get 20% off').waitFor();
      assert.match(await k.placeText(), /Place order · ₹418$/, '398 + 20 delivery');
      await k.apply('save50');
      await text('Special-price dishes aren\'t included in coupons, so this code wouldn\'t save anything here.').waitFor();
      assert.equal(k.lastQuote().p_offer_code, 'SAVE50');
      assert.equal(await page.getByText('Code SAVE50').count(), 0, 'the refused code is dropped');
      await text('Special-price dishes aren\'t included in coupons.').waitFor();
      await page.waitForTimeout(900);
      assert.equal(fx.quotes.filter(q => q.p_offer_code === 'SAVE50').length, 1, 'the refused code is never re-sent');
      assert.match(await k.placeText(), /Place order · ₹418$/);
      await k.noOverflow(`${slug} ${width} all-special`);
      if (width === 390) await page.screenshot({ path: `${shots}/${slug}-dish-cart-all-special-390.png`, fullPage: true });
      await k.context.close();
    }

    trace(slug, 'scenario 3');
    // 3) The nudge and a coupon's minimum count the regular-price dishes only: Rs 398 of special + Rs 100 regular is Rs 498, yet only Rs 100 is eligible.
    {
      reset();
      const k = await open(); const { page, text, button } = k;
      await k.addDish('Butter chicken', 2); await k.addDish('Cucumber raita'); await k.openCart();
      await text('Add ₹200 more of regular-price dishes to get 20% off').waitFor();
      assert.equal(await page.getByText(/^Offer applied/).count(), 0, 'Rs 498 of dishes in the cart, but not eligible');
      await k.apply('save100');
      await text('Add ₹300 more of regular-price dishes to use this code').waitFor(); await text('Code SAVE100').waitFor();
      assert.equal(await button('Place order').isDisabled(), true, 'ordering waits while the code is short of its minimum');
      await button(/^Add more (dishes|items)$/).click();
      await k.addDish('Dal tadka'); await k.openCart();
      await text('Offer applied: Flat 100').waitFor();
      await text('Saves ₹100 on regular-price dishes').waitFor();
      assert.equal(await page.getByText(/more of regular-price dishes to use this code/).count(), 0, 'the shortfall goes once the eligible dishes reach Rs 400');
      assert.equal(k.lastQuote().p_offer_code, 'SAVE100', 'the kept code was re-sent');
      assert.match(await k.placeText(), /Place order · ₹718$/, '398 + 100 + 300 + 20 - 100');
      await k.context.close();
    }

    trace(slug, 'scenario 4');
    // 4) The restaurant's minimum (Rs 220) counts the whole cart at the price charged. One Butter chicken is Rs 250 at the menu price but Rs 199 on its special.
    {
      reset({ min: 22000, listing: [listed(1, happy.name, [[CHICKEN, happy.price]]), listed(2, 'Raita deal', [[RAITA, 1000]])] });
      fx.special = { [CHICKEN]: happy, [RAITA]: { id: offerId(2), name: 'Raita deal', price: 1000 } };
      const k = await open(); const { page, text, button } = k;
      await k.addDish('Butter chicken'); await k.openCart();
      await text('Add ₹21 more to order.').waitFor();
      assert.equal(await button('Add ₹21 more to order').isDisabled(), true, 'blocked at the special price');
      await text('Cucumber raita · ₹10').waitFor(); // the suggestion is priced at its special too
      await text('Dal tadka · ₹300').waitFor();
      // ... and ranked by it: at Rs 10 the raita no longer closes the Rs 21 gap, so the Dal comes first (at its menu price Rs 100 it would come first).
      const shown = await page.evaluate(() => document.body.innerText);
      assert.ok(shown.indexOf('Dal tadka · ₹300') < shown.indexOf('Cucumber raita · ₹10'), 'the dish that closes the gap is suggested first');
      await page.waitForTimeout(600); assert.equal(fx.orders.length, 0);
      await button('Add one Butter chicken').click();
      await button('Place order').waitFor(); assert.equal(await button('Place order').isDisabled(), false, 'Rs 398 meets the minimum');
      assert.equal(await page.getByText('Add ₹21 more to order.').count(), 0);
      await k.context.close();

      // The quote leaves the special out (it does not apply to this order): the minimum is met at the menu price, which is what is charged.
      reset({ min: 22000, special: {} });
      const second = await open();
      await second.addDish('Butter chicken'); await second.openCart();
      await second.button('Place order').waitFor();
      assert.equal(await second.button('Place order').isDisabled(), false, 'allowed once the quote prices it at Rs 250');
      assert.equal(await second.page.getByText('Add ₹21 more to order.').count(), 0);
      await second.text('The special price on Butter chicken isn\'t available on this order.').waitFor();
      await second.context.close();

      // No special anywhere: exactly the menu price.
      reset({ min: 22000, listing: [], special: {} });
      const plain = await open();
      await plain.addDish('Butter chicken'); await plain.openCart();
      await plain.text('₹250 each').waitFor(); assert.equal(await plain.button('Place order').isDisabled(), false);
      assert.equal(await plain.page.getByText(/^You save ₹|isn't available on this order/).count(), 0);
      await plain.context.close();
    }

    trace(slug, 'scenario 5');
    // 5) The special price ends between the quote and the order. Nothing is ordered; the valid code stays; the message names the dish; the second tap places.
    {
      reset();
      const k = await open(); const { page, text, button } = k;
      await mixedCart(k);
      await text('Offer applied: Launch offer').waitFor();
      await k.apply('save50'); await text('Offer applied: Flat 50').waitFor(); await text('Code SAVE50').waitFor();
      assert.match(await k.placeText(), /Place order · ₹668$/, '698 + 20 - 50');
      const quotesBefore = fx.quotes.length;
      fx.mode = 'expire'; await button('Place order').click();
      await text('Special price ended: Butter chicken is back to ₹250. Your total is now ₹770. Tap Place order to confirm.').waitFor();
      assert.equal(await page.evaluate(key => localStorage.getItem(key), `market:checkout:${slug}`), null, 'the spent attempt is released');
      await text('Code SAVE50').waitFor(); await text('Offer applied: Flat 50').waitFor();
      assert.equal(await page.getByText(/^Your offer changed/).count(), 0, 'the dish special has its own message');
      assert.match(await k.placeText(), /Place order · ₹770$/);
      await page.waitForTimeout(1200); assert.equal(fx.orders.length, 1, 'never placed for the customer'); assert.equal(fx.quotes.length, quotesBefore, 'the kept code is not looked up again');
      await text('The special price on Butter chicken isn\'t available on this order.').waitFor();
      await page.screenshot({ path: `${shots}/${slug}-dish-cart-ended-390.png`, fullPage: true });
      await button('Place order').click(); await page.waitForURL(/\/orders\//);
      assert.equal(fx.orders.length, 2); assert.notEqual(fx.orders[1].p_idempotency_key, fx.orders[0].p_idempotency_key, 'a fresh key');
      assert.equal(fx.orders[1].p_offer_code, 'SAVE50', 'the valid code goes with the second order');
      assert.deepEqual([fx.orders[1].p_accepted_pricing.total_paise, fx.orders[1].p_accepted_pricing.discount_paise, fx.orders[1].p_accepted_pricing.dish_discount_paise], [77000, 5000, undefined]);
      assert.equal(fx.pricingChanged, 0);
      await k.context.close();
    }

    trace(slug, 'scenario 6');
    // 6) pricing_changed: the special price moved from Rs 199 to Rs 150. The revised screen shows the price charged per portion, was -> now.
    {
      reset();
      const k = await open(); const { page, text, button } = k;
      await k.addDish('Butter chicken', 2); await k.openCart();
      await text('You save ₹102').waitFor();
      fx.mode = 'moved'; await button('Place order').click();
      await text('Review revised order').waitFor();
      await text('Unit price: ₹199 → ₹150').waitFor(); await text('Line total: ₹398 → ₹300').waitFor();
      await text('Subtotal: ₹398 → ₹300').waitFor(); await text('Total: ₹418 → ₹320').waitFor();
      assert.equal(await page.getByText(/^Special price/).count(), 0, 'the same special: no note');
      await page.screenshot({ path: `${shots}/${slug}-dish-cart-revised-390.png`, fullPage: true });
      await button('Accept revised total and place order').click(); await page.waitForURL(/\/orders\//);
      assert.equal(fx.orders.length, 2); assert.equal(fx.orders[1].p_accepted_pricing.total_paise, 32000); assert.equal(fx.orders[1].p_accepted_pricing.lines[0].dish_offer.price_paise, 15000);
      assert.equal(fx.pricingChanged, 0);
      await k.context.close();

      // A revision that drops the special says so (the server answers offer_changed for an ended offer; pricing_changed is still a valid answer).
      reset();
      const dropped = await open();
      await dropped.addDish('Butter chicken', 2); await dropped.openCart(); await dropped.text('You save ₹102').waitFor();
      fx.mode = 'dropped'; await dropped.button('Place order').click();
      await dropped.text('Unit price: ₹199 → ₹250').waitFor(); await dropped.text('Special price ended').waitFor();
      await dropped.text('Line total: ₹398 → ₹500').waitFor();
      await dropped.context.close();
    }

    trace(slug, 'scenario 7');
    // 7) The quote fails: the cart shows the estimate from the specials on screen, an order goes out at menu prices and the server revises it.
    {
      reset({ quoteMode: 'fail' });
      const k = await open(); const { page, text, button } = k;
      await mixedCart(k);
      await until(() => fx.quotes.length >= 1, 'a quote was tried');
      await text('You save ₹102').waitFor();
      await page.waitForTimeout(500);
      assert.equal(await page.getByText(/^Offer applied/).count(), 0, 'no quote, no order offer shown');
      assert.match(await k.placeText(), /Place order · ₹718$/, 'the estimate: 698 + 20 (the 20% offer needs the server)');
      await button('Place order').click();
      await text('Review revised order').waitFor();
      assert.equal(fx.orders[0].p_accepted_pricing.total_paise, 82000, 'sent at menu prices');
      await text('Unit price: ₹250 → ₹199').waitFor(); await text('Special price: Happy hour').waitFor();
      await text('Total: ₹820 → ₹658').waitFor();
      await k.context.close();
    }

    trace(slug, 'scenario 8');
    // 8) The quote does not apply the special the menu showed (first order only, limit reached): menu price, a note, and a normal order.
    {
      reset({ special: {} });
      const k = await open(); const { page, text, button } = k;
      await mixedCart(k);
      await text('The special price on Butter chicken isn\'t available on this order.').waitFor();
      await text('₹250 each').waitFor();
      assert.equal(await page.getByText(/^You save ₹/).count(), 0, 'no saving without the special');
      assert.match(await k.placeText(), /Place order · ₹720$/, '800 + 20 - 100 (20% of 800, capped)');
      await k.openBill();
      assert.equal(await page.getByText('Special prices', { exact: true }).count(), 0);
      await billRow(page, 'Discount', '−₹100');
      await button('Place order').click(); await page.waitForURL(/\/orders\//);
      assert.equal(await page.getByText('Review revised order').count(), 0); assert.equal(fx.pricingChanged, 0);
      assert.equal(fx.orders[0].p_accepted_pricing.dish_discount_paise, undefined); assert.equal(fx.orders[0].p_accepted_pricing.lines.some(line => line.dish_offer), false);
      await k.context.close();
    }

    trace(slug, 'scenario 9');
    // 9) A window edge on a fake clock: the special ends at 18:00 on the page, the cart is quoted again (Place order says so), and the new quote has no special.
    {
      reset({ listing: [listed(3, 'Happy hour', [[CHICKEN, happy.price]], { window: { from: '14:00', to: '18:00', days: everyDay } })] });
      const k = await open({ clock: '17:59:00' }); const { page, text, button } = k;
      await mixedCart(k);
      await text('Offer applied: Launch offer').waitFor(); // the quote for the whole cart (both dishes) is in
      await page.waitForTimeout(800);
      const before = fx.quotes.length;
      fx.special = {}; // the server's window has ended too
      const held = holdNextQuote();
      await jump(page, 90_000);
      await Promise.race([held.seen, new Promise((_, reject) => setTimeout(() => reject(new Error('the cart was not quoted again when the special ended')), 15000))]);
      assert.equal(fx.quotes.length, before + 1, 'one new quote when the special ended');
      await button('Updating your offer…').waitFor();
      assert.equal(await button('Updating your offer…').isDisabled(), true);
      assert.equal(await page.getByText('You save ₹102').count(), 0, 'the special is gone from the cart while the new quote is on its way');
      held.release();
      await button('Place order').waitFor(); assert.match(await k.placeText(), /Place order · ₹720$/);
      await text('₹250 each').waitFor();
      assert.equal(await page.getByText(/isn't available on this order/).count(), 0, 'no note: the menu no longer shows it either');
      await k.context.close();
    }

    trace(slug, 'scenario 10');
    // 10) Signed out: the estimate from the specials on screen, and nothing is quoted.
    {
      reset();
      const k = await open({ signedIn: false }); const { page, text, button } = k;
      await k.addDish('Butter chicken', 2); await k.openCart();
      await text('You save ₹102').waitFor(); await text('₹398').first().waitFor();
      await button('Sign in to apply').waitFor();
      await page.waitForTimeout(500);
      assert.equal(fx.quotes.length, 0, 'a signed-out cart is not quoted');
      await k.context.close();
    }
    await server.close?.();
  }
  assert.deepEqual(errors, [], 'no page errors');
} finally {
  await browser.close();
}
