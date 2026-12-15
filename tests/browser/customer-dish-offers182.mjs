import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { profilesUnavailable, cartReady } from './otp-login.mjs';

// #182 slice D3a-1b: dish special prices on the customer menu. Real built exports of both brands, synthetic HTTP only.
// a) the menu row (struck price, special, chip, spoken label, "Free", nothing for an equal price, an 80-character name, a long offer name, no overflow, no motion);
// b) the dish sheet ("You save", the Add total) while the cart STORES menu prices and shows the special as an estimate (D3a-2); c) the fake clock moving a window edge with no new request;
// d) a failing or empty listing; e) demo mode; f) first-order-only specials for a customer who has ordered; g) featured dishes (the Ammu special card, the Kokani
// signature carousel); h) the refresh lifecycle on a fake clock: one request per burst of events, the 30 s gap, a hidden tab, the 5-minute timer, a stale answer.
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
const dish = (n, name, price, featured = false) => ({ id: id(n), name, description: 'Synthetic fixture', category_id: category.id, menu_categories: { name: category.name, sort_order: 0 }, price_paise: price, available: true, is_demo: false, is_featured: featured, sort_order: n, image_url: null });
const dishes = [dish(1, longName, 25000), dish(2, 'Free fixture dessert', 12000, true), dish(3, 'Equal fixture soup', 15000)];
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
    const fx = { offers: listing, mode: 'list', calls: 0, answered: 0, ordersAnswered: 0, orders: [], demo: false, menu: dishes, hold: false, release: null };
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
          case '/rest/v1/menu_items': return json(fx.menu);
          case '/rest/v1/menu_categories': return json([category]);
          case '/rest/v1/customer_businesses': return json([]);
          case '/rest/v1/orders': { const reply = await json(url.searchParams.has('id') ? fx.orders[0] ?? null : fx.orders); fx.ordersAnswered++; return reply; }
          case '/rest/v1/rpc/list_addresses': return json([]);
          case '/rest/v1/rpc/list_active_offers': return json([]);
          case '/rest/v1/rpc/quote_order': return json({ outcome: 'quoted', pricing: null, offer_error: null, nudge: null });
          case '/rest/v1/profiles': return profilesUnavailable(route);
          case '/rest/v1/rpc/list_active_dish_offers':
            fx.calls++;
            if (fx.hold) { fx.hold = false; const body = fx.offers; await new Promise(resolve => { fx.release = resolve; }); fx.answered++; return json(body); } // answered late, on demand
            fx.answered++;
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
    const reset = (patch = {}) => { Object.assign(fx, { offers: listing, mode: 'list', calls: 0, answered: 0, ordersAnswered: 0, orders: [], demo: false, menu: dishes, hold: false, release: null }, patch); };
    const until = async (check, what) => { for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 50)); if (!check()) assert.fail(typeof what === 'function' ? await what() : what); };
    /** The answer has reached the page and been drawn: a short wait on the page's own clock, after the response itself is known to be sent. */
    /** Jump the page's clock by `ms`, firing due timers once (the laptop-lid case), and check that the page really reads the later time: Playwright's jump is sometimes dropped, so ask again if it was. For the steps that only need the later time, not a fired timer, use `shift`. */
    const jump = async (page, ms) => {
      const before = await page.evaluate(() => Date.now());
      for (let attempt = 0; attempt < 4; attempt++) {
        await page.clock.fastForward(ms);
        for (let i = 0; i < 25; i++) { if (await page.evaluate(() => Date.now()) >= before + ms) return; await new Promise(resolve => setTimeout(resolve, 20)); }
      }
      assert.fail(`the clock jumped ${ms} ms`);
    };
    /** Set the page's clock `ms` later by an absolute time: asking again can never add up (a repeated jump by an amount could land twice and move the clock by 2 x ms), so it is repeated until the page reads the time. No timer fires. */
    const shift = async (page, ms) => {
      const target = (await page.evaluate(() => Date.now())) + ms;
      for (let attempt = 0; attempt < 20; attempt++) {
        await page.clock.setSystemTime(target);
        for (let i = 0; i < 25; i++) { if (await page.evaluate(() => Date.now()) >= target) return; await new Promise(resolve => setTimeout(resolve, 20)); }
      }
      assert.fail(`the clock was set ${ms} ms later`);
    };
    /** Let `ms` of the page's time pass, running every timer that falls due in it (a timer that is due is always run, unlike a jump). */
    const run = async (page, ms) => {
      const before = await page.evaluate(() => Date.now());
      await page.clock.runFor(ms);
      for (let i = 0; i < 250 && await page.evaluate(() => Date.now()) < before + ms; i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(await page.evaluate(() => Date.now()) >= before + ms, `the clock ran ${ms} ms`);
    };
    const settle = page => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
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
      const phrase = /could not|went wrong|try again|retry|refresh/i; // the app's own error wording, never a dish name
      assert.doesNotMatch(text, phrase, `${what}: no error UI (${text.match(new RegExp('.{0,30}' + phrase.source + '.{0,30}', 'i'))?.[0]})`);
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
      const free = group('Was 120 rupees, now free'); await free.first().waitFor();
      assert.equal(await free.count(), 2, 'the featured dish shows its special in the feature band and in the menu');
      assert.match(await free.first().innerText(), /Free/); assert.match(await free.first().innerText(), /₹120/);
      // The featured band (Ammu: Today's special card, Kokani: the signature carousel) shows the special too, with its offer chip.
      const band = page.locator('#featured-menu');
      await band.getByRole('group', { name: 'Was 120 rupees, now free', exact: true }).waitFor();
      assert.equal(await band.getByRole('group', { name: /^Was / }).count(), 1, 'one special in the featured band');
      assert.equal(await band.getByText('Free dessert', { exact: true }).count(), 1, 'its offer chip');
      // The dish with no offer shows its plain price and no group.
      await row('Equal fixture soup').waitFor();
      assert.equal(await anySpecial().count(), 3, 'the long-named dish once, the featured free dish twice (band and menu)');
      assert.ok(await visible(page.getByText('₹150', { exact: true })).count() >= 1, 'a dish with no special keeps its menu price');
      assert.equal(await page.getByRole('group', { name: /now 150 rupees/ }).count(), 0);
      assert.equal(fx.calls, 1, 'one listing request on load');
      // Reduced motion: the setting is on and nothing in the special groups is animated or transitioning.
      assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), true);
      const motion = await page.evaluate(() => Array.from(document.querySelectorAll('[role="group"]')).filter(node => /^Was /.test(node.getAttribute('aria-label') ?? '')).flatMap(node => [node, ...node.querySelectorAll('*')]).map(node => ({ animations: node.getAnimations().length, animation: getComputedStyle(node).animationName, transition: getComputedStyle(node).transitionDuration })));
      assert.ok(motion.length > 0 && motion.every(item => item.animations === 0 && item.animation === 'none' && /^0s(, 0s)*$/.test(item.transition)), `nothing animated: ${JSON.stringify(motion.find(item => item.animations || item.animation !== 'none' || !/^0s(, 0s)*$/.test(item.transition)))}`);
      await noOverflow(page, `${slug} ${width} menu`);
      if (width === 390) await page.screenshot({ path: `${shots}/${slug}-dish-specials-menu-390.png`, fullPage: true });

      // b) The dish sheet: savings and the Add total follow the quantity, and the cart stores menu prices (it shows the special as an estimate, D3a-2).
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
      // D3a-2: the cart shows what the server will charge (here the quote fixture answers nothing, so the estimate from the special on screen): Rs 398, the menu total struck.
      await visible(page.getByText('₹398', { exact: true })).first().waitFor();
      assert.equal(await visible(page.getByText('₹500', { exact: true })).count(), 1, 'the menu total is shown struck, once');
      const stored = await page.evaluate(() => Object.entries({ ...localStorage }).concat(Object.entries({ ...sessionStorage })).map(([key, value]) => `${key}=${value}`).join('\n'));
      assert.doesNotMatch(stored, /19900|specialPrice|special_price|Happy|Free dessert|dish_offer/, 'specials are never stored');
      assert.match(stored, /25000/, 'the cart stored the menu price (the cart shows the special as an estimate)');
      await context.close();
    }

    // c) The fake clock: 17:59:30 with a window ending at 18:00 (the server lists only offers open now). The special goes at the edge with no new request and does not
    // come back without one; a new offer that opens appears at the next refresh (the page shown again), not by itself.
    {
      reset({ offers: [offer(3, 'Happy hour', [[1, 19900]], { window: { from: '14:00', to: '18:00', days: everyDay } })] });
      const { context, page, group, row, anySpecial } = await open({ clock: '17:59:30' });
      const special = group('Was 250 rupees, now 199 rupees'); await special.waitFor();
      assert.equal(fx.calls, 1);
      await jump(page, 60_000);
      await special.waitFor({ state: 'hidden' });
      await visible(page.getByText('₹250', { exact: true })).first().waitFor();
      assert.equal(await page.getByRole('group', { name: /^Was / }).count(), 0, 'the plain menu price is back');
      await jump(page, 5_000); await settle(page);
      assert.equal(await anySpecial().count(), 0, 'it does not come back by itself');
      assert.equal(fx.calls, 1, 'the window edge needs no new request');
      // An offer that opens later shows at the next refresh: the page is shown again after the 30 s gap.
      fx.offers = [offer(4, 'Evening treat', [[1, 15000]], { window: { from: '18:00', to: '23:00', days: everyDay } })];
      await jump(page, 30_000);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await group('Was 250 rupees, now 150 rupees').waitFor();
      assert.equal(fx.calls, 2, 'one more request, from the page being focused');
      await context.close();
    }

    // d) A failing or empty listing: menu prices, no error UI.
    for (const mode of ['fail', 'empty']) {
      reset({ mode });
      const { context, page, row, anySpecial } = await open();
      await row(longName).waitFor();
      await until(() => fx.answered >= 1, `${mode}: the listing was asked for and answered`); await settle(page);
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
      await until(() => fx.answered >= 1, 'the listing was answered'); await settle(page);
      assert.equal(await anySpecial().count(), 0, 'a special equal to the menu price shows nothing');
      await visible(page.getByText('₹150', { exact: true })).first().waitFor();
      await noErrorUi(page, 'equal price');
      await context.close();
    }

    // e) Demo mode never asks for or shows a special.
    {
      reset({ demo: true });
      const { context, page, row, anySpecial } = await open();
      await row(longName).waitFor(); await settle(page);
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
      await until(() => fx.ordersAnswered >= 1, 'the order list was read'); await settle(fresh.page);
      assert.equal(await fresh.anySpecial().count(), 1, 'a customer with no order still sees it');
      await fresh.context.close();

      reset({ offers: first, orders: [placed('cancelled')] });
      const cancelled = await open({ signedIn: true });
      await cancelled.group('Was 250 rupees, now 199 rupees').waitFor();
      await until(() => fx.ordersAnswered >= 1, 'the order list was read'); await settle(cancelled.page);
      assert.equal(await cancelled.anySpecial().count(), 1, 'a cancelled order does not count (the server rule)');
      await cancelled.context.close();

      reset({ offers: first, orders: [placed('placed')] });
      const ordered = await open({ signedIn: true });
      await ordered.row(longName).waitFor();
      await until(() => fx.ordersAnswered >= 1, 'the order list was read');
      for (let i = 0; i < 600 && await ordered.anySpecial().count(); i++) await new Promise(resolve => setTimeout(resolve, 50)); // up to 30 s: a loaded runner answers the order list late
      await settle(ordered.page);
      assert.equal(await ordered.anySpecial().count(), 0, `a customer who has ordered no longer sees a first-order special (order reads ${fx.ordersAnswered}, listing calls ${fx.calls})`);
      await ordered.context.close();
    }

    // f2) A cheaper first-order offer must not hide an everyday offer on the same dish for a customer who has ordered: they get the everyday price, a new customer the cheaper one.
    {
      const both = [offer(7, 'First order treat', [[1, 10000]], { first_order_only: true }), offer(8, 'Everyday price', [[1, 15000]])];
      reset({ offers: both });
      const fresh = await open({ signedIn: true });
      await fresh.group('Was 250 rupees, now 100 rupees').waitFor();
      await until(() => fx.ordersAnswered >= 1, 'the order list was read'); await settle(fresh.page);
      assert.equal(await fresh.anySpecial().count(), 1, 'no order yet: the cheaper first-order price');
      await fresh.context.close();

      reset({ offers: both, orders: [placed('delivered')] });
      const ordered = await open({ signedIn: true });
      await ordered.group('Was 250 rupees, now 150 rupees').waitFor();
      await until(() => fx.ordersAnswered >= 1, 'the order list was read'); await settle(ordered.page);
      assert.equal(await ordered.group('Was 250 rupees, now 150 rupees').count(), 1, 'ordered: the everyday price still shows');
      assert.equal(await ordered.page.getByRole('group', { name: /now 100 rupees/ }).count(), 0, 'and never the first-order price');
      await ordered.context.close();
    }

    // h) The refresh lifecycle, on a fake clock. Offers with no window and no end, so no edge timer is involved.
    const burst = page => page.evaluate(() => { for (let i = 0; i < 10; i++) { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('online')); } });
    // A page the runner keeps in the background can report `document.hidden` true: for the "shown again" event say explicitly that it is shown, as a real tab that comes to the front is.
    const send = (page, event) => page.evaluate(name => {
      if (name === 'visibilitychange') { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event(name)); } else window.dispatchEvent(new Event(name));
    }, event);
    const state = page => page.evaluate(() => ({ hidden: document.hidden, now: Date.now() }));
    const hide = (page, hidden) => page.evaluate(value => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => value }); document.dispatchEvent(new Event('visibilitychange')); }, hidden);
    {
      reset({ offers: [offer(9, 'Always on', [[1, 19900]])] });
      const { context, page, group } = await open();
      await group('Was 250 rupees, now 199 rupees').waitFor(); await until(() => fx.answered >= 1, 'first answer');
      assert.equal(fx.calls, 1, 'one request on load (the menu being read again is not a new menu)');
      await burst(page); await burst(page); await burst(page); await settle(page);
      assert.equal(fx.calls, 1, '30 focus, visibility and online events within 30 s of the load: still one request');
      // Each trigger asks again once the 30 s gap has passed, and the events right after that request are inside the new gap. Counted from what the server has seen so far, so a slow runner that makes the page ask once more cannot move the numbers the next steps rely on (the exact once-only rule is covered by shouldStartRefresh's unit tests).
      for (const event of ['online', 'visibilitychange', 'focus']) {
        await page.waitForLoadState('networkidle');
        const before = fx.calls;
        await shift(page, 31_000); await send(page, event);
        // The page may still be taking in the previous answer (a request in flight is never doubled), so the first event can be ignored for that reason: say it again, without moving the clock, only while no new request has reached the server.
        for (let i = 0; i < 15 && fx.calls <= before; i++) { await new Promise(resolve => setTimeout(resolve, 1000)); if (fx.calls <= before) await send(page, event); }
        await until(() => fx.calls > before, async () => `${event} asks again after 31 s (calls ${fx.calls}, answered ${fx.answered}, page ${JSON.stringify(await state(page))})`); await until(() => fx.answered >= fx.calls, 'answered');
        const asked = fx.calls;
        await send(page, 'focus'); await burst(page); await settle(page);
        assert.equal(fx.calls, asked, `${event}: the events right after the new request are inside the gap`);
      }
      const base = fx.calls;
      // A tab hidden for ten minutes does not poll; being shown again asks once.
      await hide(page, true); await run(page, 600_000); await settle(page);
      assert.equal(fx.calls, base, 'hidden for 10 minutes: no request');
      await hide(page, false); await until(() => fx.calls >= 5, 'shown again asks');
      await settle(page); assert.equal(fx.calls, base + 1);
      await context.close();
    }
    {
      // The 5-minute timer, on a visible page: nothing at 4 minutes, one request at 5.
      reset({ offers: [offer(9, 'Always on', [[1, 19900]])] });
      const { context, page, group } = await open();
      await group('Was 250 rupees, now 199 rupees').waitFor(); await until(() => fx.answered >= 1, 'first answer');
      await run(page, 240_000); await settle(page);
      assert.equal(fx.calls, 1, 'nothing at 4 minutes');
      await run(page, 65_000); await until(() => fx.calls >= 2, 'the 5-minute timer asks');
      await until(() => fx.answered >= 2, 'answered'); await settle(page);
      assert.equal(fx.calls, 2, 'exactly one request');
      await context.close();
    }
    {
      // Without a timer firing, the clock still decides: the window closed while the page slept, and focusing it inside the 30 s gap hides the special with no request.
      reset({ offers: [offer(10, 'Closing soon', [[1, 19900]], { window: { from: '14:00', to: '17:59', days: everyDay } })] });
      const { context, page, group, anySpecial } = await open({ clock: '17:58:50' });
      await group('Was 250 rupees, now 199 rupees').waitFor(); await until(() => fx.answered >= 1, 'first answer');
      await page.clock.setSystemTime(ist('17:59:05')); // the clock moves, no timer runs
      await send(page, 'focus');
      for (let i = 0; i < 40 && await anySpecial().count(); i++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(await anySpecial().count(), 0, 'the special is gone on the next look at the page');
      assert.equal(fx.calls, 1, 'with no new request');
      await context.close();
    }
    {
      // An answer that arrives late is ignored: a changed menu asks again, and the newer answer stays.
      reset({ offers: [offer(11, 'Alpha', [[1, 19900]])], hold: true });
      const { context, page, group, anySpecial } = await open();
      await until(() => fx.calls >= 1, 'the first request is held');
      fx.offers = [offer(12, 'Beta', [[1, 10000]])];
      fx.menu = [dishes[0], dishes[1], { ...dishes[2], price_paise: 16000 }]; // a different menu: the dishes' prices changed
      await send(page, 'online'); // the menu is read again
      await group('Was 250 rupees, now 100 rupees').waitFor();
      assert.equal(fx.calls, 2, 'the new menu asked once more');
      fx.release(); await until(() => fx.answered >= 2, 'the late answer was sent'); await settle(page);
      assert.equal(await anySpecial().count(), 1, 'the late answer changed nothing');
      assert.equal(await group('Was 250 rupees, now 100 rupees').count(), 1, 'the newer answer stays');
      await context.close();
    }
    await server.close?.();
  }
  assert.deepEqual(errors, [], 'no page errors');
} finally {
  await browser.close();
}
