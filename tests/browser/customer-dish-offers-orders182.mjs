import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { profilesUnavailable, cartReady } from './otp-login.mjs';

// #182 slice D3b: dish special prices on placed orders, shown from the order SNAPSHOT. Real built exports of both brands (customer and owner), synthetic HTTP only.
// 1) the order page of a delivered order (struck menu total, offer chip, "You saved", Item total / Special prices / Discount (offer) / total, saved = special + discount),
//    390 and 320 px, 2) the same with a 34-character unbroken offer name, an 80-character dish name and a free dish, 3) an order in progress, 4) order history cards,
//    5) Help & support's order summary, 6) an order without a dish discount is drawn as before,
//    7) reorder adds the dishes at the CURRENT menu price and special (never the old special), 8) the owner's order details: menu and special price, offer name, dish discount,
//    and a bill that reconciles. A snapshot that does not add up never gets this far (the service mapping refuses it); its fallback is covered by unit tests. Every request the fixture does not know fails the journey.
const api = 'https://market-fixture.supabase.co';
const shots = process.env.DISH_OFFER_ORDER_SHOTS ?? 'dist/browser';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const userId = '182d3b00-0000-4000-8000-000000000001', addressId = '182d3b00-0000-4000-8000-000000000003';
const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'dish-orders@example.test', user_metadata: {}, app_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: userId, exp: Math.floor(Date.now() / 1000) + 86400 * 3 })}.fixture`, refresh_token: 'dish-orders-fixture', expires_in: 86400 * 3, expires_at: Math.floor(Date.now() / 1000) + 86400 * 3, token_type: 'bearer', user };
const HOME = { latitude: 17.719, longitude: 73.397 };
const address = { id: addressId, label: 'home', custom_label: null, house: 'Flat 3', street_area: 'Sai Krupa Apartments, Bharne Naka', landmark: null, ...HOME, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', in_area: true, distance_m: 1200 };
const id = n => `182d3b00-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const category = { id: '182d3b00-0000-4000-8000-000000000011', name: 'Meals', sort_order: 0 };
const CHICKEN = id(1), DAL = id(2), RAITA = id(3);
const names = { [CHICKEN]: 'Butter chicken', [DAL]: 'Dal tadka', [RAITA]: 'Cucumber raita' };
const LONG_DISH = 'Hyderabadi dum biryani slow cooked with saffron, fried onions and a side of mint raita'.slice(0, 80);
const LONG_OFFER = 'SuperLongUnbrokenOfferNameNoGaps12', LONG_ORDER_OFFER = 'OrderDiscountOfferNameUnbroken1x';
assert.equal(LONG_DISH.length, 80); assert.equal(LONG_OFFER.length, 34); assert.equal(LONG_ORDER_OFFER.length, 32);
const offerId = n => `182d3b00-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const fee = 2000;
const only = process.argv.find(arg => arg.startsWith('--brand='))?.slice('--brand='.length);
const visible = locator => locator.filter({ visible: true });
const money = paise => `₹${(paise / 100).toLocaleString('en-IN')}`;
const spaced = text => text.replace(/\s+/g, ' ').trim();

/** A placed order as the database stores it (slice D1 rules): unit price is the MENU price, line total = unit x qty - dish discount, subtotal is the effective subtotal. */
function orderRow({ n, status = 'delivered', lines, offer = null, discount = 0, brand, businessId, nameOf = {} }) {
  const items = lines.map(({ item, qty, special, unit }) => {
    const dishDiscount = special ? (unit - special.price) * qty : 0;
    return { menu_item_id: item, diet: null, name: nameOf[item] ?? names[item], quantity: qty, unit_price_paise: unit, line_total_paise: unit * qty - dishDiscount,
      ...(special ? { dish_offer_id: special.id, dish_offer_name: special.name, dish_offer_kind: 'dish_price', dish_offer_price_paise: special.price, dish_discount_paise: dishDiscount } : {}) };
  });
  const subtotal = items.reduce((sum, line) => sum + line.line_total_paise, 0), dish = items.reduce((sum, line) => sum + (line.dish_discount_paise ?? 0), 0);
  return { id: id(50 + n), order_number: `${brand}-2026120${n}`, business_id: businessId, customer_id: userId, status, version: 1, created_at: `2026-12-0${n}T10:00:00Z`, subtotal_paise: subtotal, delivery_fee_paise: fee, total_paise: subtotal + fee - discount,
    discount_paise: discount, ...(dish ? { dish_discount_paise: dish } : {}), ...(offer ? { offer_id: offer.id, offer_name: offer.name, offer_code: null, offer_kind: 'percent' } : {}),
    customer_name: 'Rohan Sawant', customer_phone: '9876543210', delivery_address_line: 'Flat 3, Sai Krupa Apartments, Bharne Naka', latitude: HOME.latitude, longitude: HOME.longitude,
    order_items: items, order_status_history: [{ status: 'placed', created_at: `2026-12-0${n}T10:00:00Z` }] };
}

/** The server's quote for a reorder cart: special prices only (no offers or coupons in this journey). */
function quote(items, special, prices) {
  const lines = []; let subtotal = 0, dishDiscount = 0;
  for (const { menu_item_id: itemId, quantity } of items) {
    const unit = prices[itemId], on = special[itemId];
    if (on) { const discount = (unit - on.price) * quantity; lines.push({ menu_item_id: itemId, quantity, unit_price_paise: unit, line_total_paise: unit * quantity - discount, dish_discount_paise: discount, dish_offer: { id: on.id, name: on.name, kind: 'dish_price', price_paise: on.price } }); dishDiscount += discount; subtotal += unit * quantity - discount; }
    else { lines.push({ menu_item_id: itemId, quantity, unit_price_paise: unit, line_total_paise: unit * quantity }); subtotal += unit * quantity; }
  }
  return { lines, ...(dishDiscount ? { dish_discount_paise: dishDiscount } : {}), delivery_fee_paise: fee, min_order_paise: 0, subtotal_paise: subtotal, total_paise: subtotal + fee };
}

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir(shots, { recursive: true });
const errors = [];
/** `within` limits the check to one subtree (the owner's details panel sits over the order list, whose filter bar scrolls sideways by design). */
const noOverflow = async (page, what, within = 'body') => {
  const wide = await page.evaluate(root => {
    const limit = innerWidth + 1;
    const over = Array.from(document.querySelectorAll(`${root} *`)).filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > limit && !node.closest('[aria-hidden="true"]'); }).slice(0, 3).map(node => `${node.tagName} ${node.textContent?.slice(0, 40)}`);
    const box = document.querySelector(root);
    return { scroll: root === 'body' ? Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) : box.scrollWidth, inner: root === 'body' ? innerWidth : box.clientWidth, over };
  }, within);
  assert.ok(wide.scroll <= wide.inner, `${what}: no horizontal overflow (${wide.scroll} > ${wide.inner})`);
  assert.deepEqual(wide.over, [], `${what}: nothing sticks out past the right edge`);
};
/** No control is smaller than 44 px, apart from the app header's existing 30 px "Go back" arrow, which this slice does not touch. D3b adds no control. */
const targetsBigEnough = async (page, what) => {
  const small = await page.evaluate(() => Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"]')).filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.height < 44 || r.width < 44) && !node.closest('[aria-hidden="true"]') && node.getAttribute('aria-label') !== 'Go back'; }).map(node => `${node.getAttribute('aria-label') ?? node.textContent?.slice(0, 30)} ${Math.round(node.getBoundingClientRect().width)}x${Math.round(node.getBoundingClientRect().height)}`));
  assert.deepEqual(small, [], `${what}: touch targets are at least 44 px`);
};
try {
  for (const [index, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    if (only && only !== slug) continue;
    const brand = index ? 'KDI' : 'AMS', brandName = index ? 'Kokani Dine Inn' : 'Ammu Sammu';
    const customer = await serveWeb(`apps/${slug}-customer/dist/web`);
    const owner = await serveWeb(`apps/${slug}-admin/dist/web`);
    const businessId = `182d3b00-0000-4000-8000-00000000000${index + 4}`;
    const happy = { id: offerId(1), name: 'Happy hour', price: 19900 }, longSpecial = { id: offerId(2), name: LONG_OFFER, price: 19900 }, freeRaita = { id: offerId(3), name: 'Free raita day', price: 0 };
    const launch = { id: offerId(9), name: 'Launch offer' }, longOffer = { id: offerId(8), name: LONG_ORDER_OFFER };
    const common = { brand, businessId };
    // A: delivered, 2 x Butter chicken at a special + Dal tadka, automatic 20% on the regular Rs 300: item 800, special -102, discount -60, delivery 20, total 658.
    const A = orderRow({ ...common, n: 1, lines: [{ item: CHICKEN, qty: 2, unit: 25000, special: happy }, { item: DAL, qty: 1, unit: 30000 }], offer: launch, discount: 6000 });
    // B: delivered, an 80-character dish at a special with a 34-character unbroken offer name, a free raita, and a 32-character order offer name.
    const B = orderRow({ ...common, n: 2, lines: [{ item: CHICKEN, qty: 1, unit: 25000, special: longSpecial }, { item: RAITA, qty: 1, unit: 10000, special: freeRaita }], offer: longOffer, discount: 1500, nameOf: { [CHICKEN]: LONG_DISH } });
    // C: in progress, one special and one regular dish, and the 32-character order offer name: Rs 150 off.
    const C = orderRow({ ...common, n: 3, status: 'accepted', lines: [{ item: CHICKEN, qty: 1, unit: 25000, special: happy }, { item: DAL, qty: 1, unit: 30000 }], offer: longOffer, discount: 1500 });
    // D: delivered, no dish special at all, with an order discount.
    const D = orderRow({ ...common, n: 4, lines: [{ item: DAL, qty: 1, unit: 30000 }], offer: launch, discount: 3000 });
    // E: cancelled, one special line and nothing charged: the offer use is given back, so no screen may say "You saved".
    const E = orderRow({ ...common, n: 5, status: 'cancelled', lines: [{ item: CHICKEN, qty: 1, unit: 25000, special: happy }], offer: null, discount: 0 });
    const all = [E, D, C, B, A];
    const fx = { orders: all, special: {}, listing: [], menuPrices: { [CHICKEN]: 26000, [DAL]: 30000, [RAITA]: 10000 }, quotes: [], unexpected: [] };
    const dish = (itemId, n) => ({ id: itemId, name: names[itemId], description: 'Synthetic fixture', category_id: category.id, menu_categories: { name: category.name, sort_order: 0 }, price_paise: fx.menuPrices[itemId], available: true, is_demo: false, is_featured: false, sort_order: n, image_url: null });
    const business = () => ({ id: businessId, slug, name: brandName, delivery_fee_paise: fee, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true, contact_phone: '+919876543210' });

    /** Customer or owner page: every request answered by this fixture; anything else is recorded and fails the journey. */
    const open = async ({ width = 390, app = 'customer' } = {}) => {
      const context = await browser.newContext({ viewport: { width, height: 844 }, serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { ...HOME, accuracy: 12 }, timezoneId: 'Asia/Kolkata' });
      for (const audience of app === 'owner' ? ['customer', 'admin'] : ['customer']) await context.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: `market:${encodeURIComponent(api)}:${slug}:${audience}`, value: session });
      await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
        const data = JSON.parse(String(message)), array = Array.isArray(data);
        const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
        if (!['phx_join', 'heartbeat', 'phx_leave'].includes(event)) return;
        const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, i) => ({ ...change, id: i + 1 })) } };
        socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
      }));
      const home = app === 'owner' ? owner : customer;
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === home.url) return route.fallback();
        const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        if (url.origin !== api) { fx.unexpected.push(`${request.method()} ${url.origin}`); return route.abort(); }
        const path = url.pathname;
        if (path === '/auth/v1/token') return json(session);
        if (path === '/auth/v1/user') return json(user);
        if (path === '/rest/v1/businesses') return json(business());
        if (path === '/rest/v1/business_memberships') return json({ role: 'admin' });
        if (path === '/rest/v1/menu_items') return json(app === 'owner' ? [] : [dish(CHICKEN, 1), dish(DAL, 2), dish(RAITA, 3)]);
        if (path === '/rest/v1/menu_categories') return json(app === 'owner' ? [] : [category]);
        if (path === '/rest/v1/customer_businesses') return json([]);
        if (path === '/rest/v1/orders') {
          const wanted = url.searchParams.get('id');
          if (wanted) return json(fx.orders.find(row => row.id === wanted.replace(/^eq\./, '')) ?? null);
          return json(fx.orders);
        }
        if (path === '/rest/v1/rpc/list_addresses') return json([address]);
        if (path === '/rest/v1/rpc/list_active_dish_offers') return json(fx.listing);
        if (path === '/rest/v1/rpc/list_active_offers') return json([]);
        if (path === '/rest/v1/profiles') return profilesUnavailable(route);
        if (path === '/rest/v1/rpc/quote_order') { const body = request.postDataJSON(); fx.quotes.push(body); return json({ outcome: 'quoted', pricing: quote(body.p_items, fx.special, fx.menuPrices), offer_error: null, nudge: null }); }
        fx.unexpected.push(`${request.method()} ${path}`);
        return json({ message: `Unexpected dish orders fixture ${path}` }, 404);
      });
      const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
      return { context, page, group: label => visible(page.getByRole('group', { name: label, exact: true })), text: value => visible(page.getByText(value, { exact: true })) };
    };
    const line = (name, qty, unit, special, total) => `${name}: Was ${spokenOf(unit)}, now ${special === 0 ? 'free' : spokenOf(special)} each × ${qty} = ${money(total)}`;
    function spokenOf(paise) { return `${(paise / 100).toLocaleString('en-IN')} rupees`; }
    const shot = (page, name, width) => page.screenshot({ path: `${shots}/${slug}-dish-orders-${name}-${width}.png`, fullPage: true });
    const itemLabel = index ? 'Dishes' : 'Item total';
    /** A bill row is its label and its value side by side, and nothing else: some element reading `label` sits in a row that reads exactly `label value`. */
    const billRow = (page, label, value) => page.waitForFunction(({ label, value }) => Array.from(document.querySelectorAll('*')).some(node => {
      if (node.children.length || node.textContent.trim() !== label || !node.getClientRects().length) return false;
      for (let row = node, i = 0; row && i < 3; row = row.parentElement, i++) if (row.innerText.replace(/\s+/g, ' ').trim() === `${label} ${value}`) return true;
      return false;
    }), { label, value });

    for (const width of [390, 320]) {
      const k = await open({ width }); const { page, group, text } = k;
      // 1) A: the delivered order page.
      await page.goto(`${customer.url}/orders/${A.id}`, { waitUntil: 'networkidle' });
      const chickenA = group(`${line('Butter chicken', 2, 25000, 19900, 39800)}. You saved ₹102`);
      await chickenA.waitFor();
      assert.match(await chickenA.getByText('₹500', { exact: true }).evaluate(node => getComputedStyle(node).textDecorationLine), /line-through/, 'the menu total is struck');
      assert.doesNotMatch(await chickenA.getByText('₹398', { exact: true }).evaluate(node => getComputedStyle(node).textDecorationLine), /line-through/, 'the total charged is not struck');
      await chickenA.getByText('Happy hour', { exact: true }).waitFor();
      await chickenA.getByText('You saved ₹102', { exact: true }).waitFor();
      assert.equal(await group('1 × Dal tadka').count(), 1, 'a regular line keeps its plain label');
      await billRow(page, itemLabel, '₹800'); await billRow(page, 'Special prices', '−₹102'); await billRow(page, 'Delivery', '₹20'); await billRow(page, 'Discount (Launch offer)', '−₹60');
      await text('You saved ₹162').waitFor();
      assert.equal(await page.getByText('₹658', { exact: true }).count() > 0, true, 'the total charged');
      await noOverflow(page, `${slug} ${width} order A`); await targetsBigEnough(page, `${slug} ${width} order A`);
      await shot(page, 'status-delivered', width);

      // 2) B: long names and a free dish.
      await page.goto(`${customer.url}/orders/${B.id}`, { waitUntil: 'networkidle' });
      const longLine = group(`${LONG_DISH}: Was 250 rupees, now 199 rupees each × 1 = ₹199. You saved ₹51`);
      await longLine.waitFor();
      await longLine.getByText(LONG_OFFER, { exact: true }).waitFor();
      await group('Cucumber raita: Was 100 rupees, now free each × 1 = ₹0. You saved ₹100').waitFor();
      await billRow(page, itemLabel, '₹350'); await billRow(page, 'Special prices', '−₹151');
      await text(`Discount (${LONG_ORDER_OFFER})`).waitFor();
      await text('You saved ₹166').waitFor();
      await noOverflow(page, `${slug} ${width} order B`); await targetsBigEnough(page, `${slug} ${width} order B`);
      await shot(page, 'status-long', width);

      // 3) C: in progress. The details list shows the chip and what the special saved, and the two savings rows.
      await page.goto(`${customer.url}/orders/${C.id}`, { waitUntil: 'networkidle' });
      await group('Butter chicken: Was 250 rupees, now 199 rupees each × 1 = ₹199. You saved ₹51').waitFor();
      await text('Happy hour').first().waitFor();
      await visible(page.getByText('Special prices', { exact: true })).locator('xpath=..').getByText('−₹51', { exact: true }).waitFor();
      await visible(page.getByText('You saved', { exact: true })).locator('xpath=..').getByText('₹66', { exact: true }).waitFor();
      await text(`Discount (${LONG_ORDER_OFFER})`).waitFor();
      await group('1 × Dal tadka').waitFor();
      await noOverflow(page, `${slug} ${width} order C`); await targetsBigEnough(page, `${slug} ${width} order C`);
      await shot(page, 'status-active', width);

      // 4) History cards.
      await page.goto(`${customer.url}/orders`, { waitUntil: 'networkidle' });
      await group(`${line('Butter chicken', 2, 25000, 19900, 39800)}. You saved ₹102`).waitFor();
      await visible(page.getByText('You saved ₹162', { exact: true })).waitFor();
      await visible(page.getByText('You saved ₹166', { exact: true })).waitFor();
      await visible(page.getByText('You saved ₹66', { exact: true })).waitFor();
            assert.equal(await visible(page.getByText(/^You saved/)).count(), 7, 'A: line + card, B: two lines + card, C: line + card; D has nothing');
      assert.equal(await visible(page.getByText('1 × Dal tadka · ₹300', { exact: true })).count(), 3, 'regular lines read as before (A, C and D)');
      await noOverflow(page, `${slug} ${width} history`); await targetsBigEnough(page, `${slug} ${width} history`);
      await group(`${line('Butter chicken', 2, 25000, 19900, 39800)}. You saved ₹102`).scrollIntoViewIfNeeded();
      await shot(page, 'history', width);

      // 5) Help & support, for the order in progress.
      await page.goto(`${customer.url}/help?id=${C.id}`, { waitUntil: 'networkidle' });
      await group('Butter chicken: Was 250 rupees, now 199 rupees each × 1 = ₹199. You saved ₹51').waitFor();
      await text('You saved ₹66').waitFor();
      await text('Total: ₹504').waitFor();
      await noOverflow(page, `${slug} ${width} support`); await targetsBigEnough(page, `${slug} ${width} support`);
      await shot(page, 'support', width);

      // 5b) E, cancelled: the special line keeps its price and chip but claims no saving, on the order page and in history (help lists lines only for the order in progress).
      await page.goto(`${customer.url}/orders/${E.id}`, { waitUntil: 'networkidle' });
      await group('Butter chicken: Was 250 rupees, now 199 rupees each × 1 = ₹199').waitFor();
      await visible(page.getByText('Happy hour', { exact: true })).first().waitFor();
      await visible(page.getByText(/cancelled/i)).first().waitFor();
      assert.equal(await visible(page.getByText(/^You saved/)).count(), 0, 'a cancelled order saved nothing (order page)');
      assert.equal(await page.getByRole('group', { name: /You saved/ }).count(), 0, 'nor in the spoken labels');
      await noOverflow(page, `${slug} ${width} cancelled`);

      // 6) D has no dish special: no new row, label or chip anywhere on its page.
      await page.goto(`${customer.url}/orders/${D.id}`, { waitUntil: 'networkidle' });
      await group('1 × Dal tadka').waitFor();
      await billRow(page, 'Discount (Launch offer)', '−₹30');
      for (const word of ['Item total', 'Special prices', 'You saved', 'Happy hour', 'Dishes']) assert.equal(await visible(page.getByText(new RegExp(`^${word}`))).count(), 0, `order D has no "${word}"`);
      assert.equal(await page.getByText(/Was .* now/).count(), 0);

      await k.context.close();
    }

    // 7) Reorder from A: the cart gets the CURRENT menu price (Rs 260) and the CURRENT special (Rs 175), never the old Rs 199.
    for (const current of [{ id: offerId(4), name: 'Lunch deal', price: 17500 }, null]) {
      fx.special = current ? { [CHICKEN]: current } : {}; fx.listing = current ? [{ id: current.id, name: current.name, kind: 'dish_price', first_order_only: false, ends_at: null, window: null, dishes: [{ menu_item_id: CHICKEN, special_price_paise: current.price }] }] : [];
      const k = await open(); const { page, group } = k;
      await page.goto(`${customer.url}/orders/${A.id}`, { waitUntil: 'networkidle' });
      await visible(page.getByRole('button', { name: `Order this again for order ${A.order_number}`, exact: true })).click();
      await visible(page.getByText(/Reorder added to your cart at current menu prices/)).waitFor();
      await cartReady(page);
      if (current) {
        await group('Butter chicken: Was 260 rupees, now 175 rupees each × 2 = ₹350. You save ₹170').waitFor();
        await visible(page.getByText('Lunch deal', { exact: true })).waitFor();
      } else {
        await group('Butter chicken: ₹260 × 2 = ₹520').waitFor();
        assert.equal(await visible(page.getByText('Lunch deal')).count(), 0);
      }
      assert.equal(await visible(page.getByText('Happy hour')).count(), 0, 'the old special is not copied');
      assert.equal(await visible(page.getByText(/199/)).count(), 0, 'the old special price is not copied');
      assert.equal(await group('Dal tadka: ₹300 × 1 = ₹300').count(), 1);
      await noOverflow(page, `${slug} reorder`);
      if (current) await shot(page, 'reorder-cart', 390);
      await k.context.close();
    }
    fx.special = {}; fx.listing = [];

    // 8) The owner's order details.
    const ownerOrders = [orderRow({ ...common, n: 6, status: 'placed', lines: [{ item: CHICKEN, qty: 2, unit: 25000, special: happy }, { item: DAL, qty: 1, unit: 30000 }], offer: launch, discount: 6000 }),
      orderRow({ ...common, n: 7, status: 'placed', lines: [{ item: CHICKEN, qty: 1, unit: 25000, special: longSpecial }, { item: RAITA, qty: 1, unit: 10000, special: freeRaita }], offer: longOffer, discount: 1500, nameOf: { [CHICKEN]: LONG_DISH } }),
      orderRow({ ...common, n: 8, status: 'placed', lines: [{ item: DAL, qty: 2, unit: 30000 }], offer: launch, discount: 3000 })];
    for (const width of [390, 320]) {
      fx.orders = ownerOrders;
      const k = await open({ width, app: 'owner' }); const { page, group, text } = k;
      await page.goto(owner.url, { waitUntil: 'networkidle' });
      const panel = () => page.getByRole('dialog').first();
      const openDetails = async order => { await visible(page.getByRole('button', { name: `Details for ${order.order_number}`, exact: true })).click(); await panel().getByText(`Order ${order.order_number}`).first().waitFor(); };
      const back = () => page.getByRole('button', { name: 'Back', exact: true }).click();
      const [oa, ob, oc] = ownerOrders;
      await openDetails(oa);
      const view = panel();
      const mine = label => view.getByRole('group', { name: label, exact: true });
      const chicken = mine('2 × Butter chicken: menu ₹250 each, special ₹199 each, offer Happy hour. Dish discount ₹102. Line total ₹398');
      await chicken.waitFor();
      for (const value of ['Menu ₹250 each · Special ₹199 each', 'Happy hour', 'Dish discount −₹102', '₹500', '₹398']) await chicken.getByText(value, { exact: true }).waitFor();
      assert.match(await chicken.getByText('₹500', { exact: true }).evaluate(node => getComputedStyle(node).textDecorationLine), /line-through/);
      for (const [label, value] of [['Item total (menu prices)', '₹800'], ['Special prices', '−₹102'], ['Subtotal', '₹698'], ['Delivery', '₹20'], ['Discount (Launch offer)', '−₹60'], ['Collect in cash', '₹658']]) await billRow(page, label, value);
      assert.equal(800 - 102, 698); assert.equal(698 + 20 - 60, 658);
      assert.equal(await view.getByText('Items', { exact: true }).count(), 1, 'a special order has the three reconciling rows instead of an "Items" row (the one match is the section heading)');
      assert.equal(await mine('1 × Dal tadka').count(), 0, 'the regular line is a plain row, not a special group');
      await noOverflow(page, `${slug} ${width} owner A`, '[role="dialog"]'); await targetsBigEnough(page, `${slug} ${width} owner A`);
      await shot(page, 'owner-details', width);
      await back();

      await openDetails(ob);
      await mine(`1 × ${LONG_DISH}: menu ₹250 each, special ₹199 each, offer ${LONG_OFFER}. Dish discount ₹51. Line total ₹199`).waitFor();
      await mine('1 × Cucumber raita: menu ₹100 each, special free, offer Free raita day. Dish discount ₹100. Line total ₹0').waitFor();
      await view.getByText('Menu ₹100 each · Special Free', { exact: true }).waitFor();
      await view.getByText(`Discount (${LONG_ORDER_OFFER})`, { exact: true }).waitFor();
      await noOverflow(page, `${slug} ${width} owner B`, '[role="dialog"]'); await targetsBigEnough(page, `${slug} ${width} owner B`);
      await shot(page, 'owner-long', width);
      await back();

      await openDetails(oc);
      await billRow(page, 'Items', '₹600');
      for (const word of ['Item total (menu prices)', 'Special prices', 'Subtotal', 'Dish discount', 'Happy hour']) assert.equal(await view.getByText(word).count(), 0, `a plain order has no "${word}"`);
      await back();
      await k.context.close();
    }
    fx.orders = all;
    assert.deepEqual(fx.unexpected, [], `${slug}: no request outside the fixture`);
    await customer.close?.(); await owner.close?.();
  }
  assert.deepEqual(errors, [], 'no page errors');
} finally {
  await browser.close();
}
