// Per-brand owner shell, diet marks, pending-order privacy, featured dishes and category management (#209: split out of smoke.mjs).
// Run one restaurant with --brand=ammu-sammu or --brand=kokani-dine-inn (journeys.json lists each separately); --categories runs only the category section.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { otpSignIn, profilesUnavailable } from './otp-login.mjs';
import { openAccountSettings } from './drawer.mjs';
import { origin, businessId, userId, itemId, orderId, user, part, session, business, item, launchBrowser, dishHeadingsFor, focused, checkConsentSwitches } from './smoke-fixtures.mjs';

const categoriesOnly = process.argv.includes('--categories');
const selectedBrand = process.argv.find(arg => arg.startsWith('--brand='))?.slice(8);
const account = openAccountSettings; // #304: waits for the drawer and for the settings button to stop moving
const signIn = async page => { await otpSignIn(page, { email: user.email }); await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor(); };
// The order the owner screens list as history: the row smoke's customer journey saved (a placed order of the fixture customer), with its items replaced per brand below.
const savedOrder = { order_number: 'AMS-2026110001', id: orderId, business_id: businessId, customer_id: userId, status: 'placed', version: 1, subtotal_paise: 15000, delivery_fee_paise: 2000, total_paise: 17000, customer_name: 'Test Customer', customer_phone: '9876543210', delivery_address_line: 'Flat 3, Bharne Naka', created_at: new Date().toISOString(), order_items: [], order_status_history: [{ status: 'placed', created_at: new Date().toISOString() }] };
const browser = await launchBrowser();
try {
await mkdir('dist/browser', { recursive: true });
  // The real exports for each brand render the same accessible shapes everywhere.
  for (const slug of ['ammu-sammu', 'kokani-dine-inn']) {
    if (selectedBrand && slug !== selectedBrand) continue;
    const customer = await serveWeb(`apps/${slug}-customer/dist/web`);
    const owner = await serveWeb(`apps/${slug}-admin/dist/web`);
    const dietContext = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    try {
      const dietErrors = [], dietWrites = [];
      const otherUser = { ...user, id: '30000000-0000-4000-8000-000000000043', email: 'other-diet-account@example.test' };
      let activeUser = user;
      const sessionFor = selected => {
        const jwt = part({ alg: 'HS256', typ: 'JWT' }) + '.' + part({ sub: selected.id, aud: 'authenticated', role: 'authenticated', session_id: '80000000-0000-4000-8000-000000000001', exp: Math.floor(Date.now()/1000)+3600 }) + '.fixture';
        return { ...session, user: selected, access_token: jwt };
      };
      const labels = ['Vegetarian', 'Contains egg', 'Non-vegetarian'];
      let dishes = ['veg', 'egg', 'non_veg', null].map((diet, index) => ({ ...item, id: `20000000-0000-4000-8000-00000000004${index}`, name: `Diet fixture ${index + 1}`, diet }));
      let groups = [{ id: item.category_id, name: 'Meals', sort_order: 0 }];
      let failCategorySave = true, categoryDeleteRace = true;
      const categoryWrites = [], reorderCalls = [];
      let categoryReloadGate = null, failCategoryReload = false;
      const joined = dish => ({ ...dish, menu_categories: groups.find(group => group.id === dish.category_id) });
      const historical = { ...savedOrder, order_number: `${slug === 'ammu-sammu' ? 'AMS' : 'KDI'}-2026110001`, status: 'placed', business_id: businessId, order_items: dishes.map(dish => ({ menu_item_id: dish.id, name: dish.name, diet: dish.diet, quantity: 1, unit_price_paise: dish.price_paise, line_total_paise: dish.price_paise })) };
      await dietContext.addInitScript(({ slug, session }) => {
        if (localStorage.getItem('diet-fixture-initialized')) return;
        localStorage.setItem('diet-fixture-initialized', 'yes');
        for (const audience of ['customer', 'admin']) localStorage.setItem(`market:https%3A%2F%2Fmarket-fixture.supabase.co:${slug}:${audience}`, JSON.stringify(session));
      }, { slug, session });
      await dietContext.routeWebSocket(/.*/, socket => {
        if (new URL(socket.url()).origin !== 'wss://market-fixture.supabase.co') throw new Error('Unexpected diet fixture socket: ' + socket.url());
        socket.onMessage(message => {
          const data = JSON.parse(String(message)), array = Array.isArray(data);
          const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
          const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((value, index) => ({ ...value, id: index + 1 })) } };
          if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
        });
      });
      await dietContext.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.hostname === '127.0.0.1') return route.fallback();
        if (url.origin !== origin) throw new Error('Unexpected diet fixture external request: ' + url.href);
        const json = value => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
        const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
        if (url.pathname === '/auth/v1/user') return json(activeUser);
        if (url.pathname === '/auth/v1/token') { activeUser = request.postDataJSON().email === otherUser.email ? otherUser : user; return json(sessionFor(activeUser)); }
        if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, body: '' });
        if (url.pathname === '/rest/v1/businesses') return json({ ...business, slug, name: slug === 'ammu-sammu' ? 'Ammu Sammu' : 'Kokani Dine Inn', accepting_orders: true });
        if (url.pathname === '/rest/v1/business_memberships') return json({ role: 'admin' });
        if (url.pathname === '/rest/v1/orders') return json(url.searchParams.has('id') ? (historical.id === url.searchParams.get('id')?.slice(3) ? historical : null) : historical.customer_id === activeUser.id ? [historical] : []);
        if (url.pathname === '/rest/v1/menu_categories') {
          const method = request.method(), id = url.searchParams.get('id')?.replace('eq.', '');
          if (method === 'GET') {
            if (categoryReloadGate) { const gate = categoryReloadGate; categoryReloadGate = null; gate.requested(); await gate.wait; }
            if (failCategoryReload) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Category reload failed' }) });
            return json([...groups].sort((a,b) => a.sort_order-b.sort_order || a.name.localeCompare(b.name)));
          }
          assert.equal(url.searchParams.get('business_id'), method === 'POST' ? null : `eq.${businessId}`);
          const values = method === 'DELETE' ? {} : request.postDataJSON();
          categoryWrites.push({ method, values, id });
          const fail = (code, message, status = 409) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code, message }) });
          if (method === 'DELETE') {
            if (categoryDeleteRace || dishes.some(dish => dish.category_id === id)) { categoryDeleteRace = false; return fail('23503', 'In use'); }
            groups = groups.filter(group => group.id !== id); return json({ id });
          }
          if (failCategorySave) { failCategorySave = false; return fail('SYNTHETIC', 'Category save failed. Retry.', 500); }
          if (groups.some(group => group.id !== id && group.name === values.name)) return fail('23505', 'Duplicate name');
          const row = { ...values, id: id ?? `14300000-0000-4000-8000-00000000000${groups.length + 1}` };
          groups = method === 'POST' ? [...groups,row] : groups.map(group => group.id === id ? row : group);
          return json(row);
        }
        if (url.pathname === '/rest/v1/rpc/reorder_menu_items' || url.pathname === '/rest/v1/rpc/reorder_menu_categories') {
          const body = request.postDataJSON(); reorderCalls.push(body);
          if (body.p_item_ids) dishes = dishes.map(dish => body.p_item_ids.includes(dish.id) ? { ...dish, sort_order: body.p_item_ids.indexOf(dish.id) } : dish);
          else groups = groups.map(group => ({ ...group, sort_order: body.p_category_ids.indexOf(group.id) }));
          return json((body.p_item_ids ?? body.p_category_ids).length);
        }
        if (url.pathname === '/rest/v1/menu_items') {
          if (request.method() === 'GET') return json(dishes.map(joined));
          const values = request.postDataJSON(); dietWrites.push(values);
          const id = url.searchParams.get('id')?.replace('eq.', '');
          dishes = dishes.map(dish => dish.id === id ? { ...dish, ...values } : dish);
          return json(joined(dishes.find(dish => dish.id === id)));
        }
        if (url.pathname === '/rest/v1/rpc/list_addresses') return json([]); // signed-in carts read saved addresses (#48)
        if (url.pathname === '/rest/v1/customer_businesses') return json([]);
        if (url.pathname === '/rest/v1/profiles') return profilesUnavailable(route); // checkout reads the profile (#45): unavailable here
        throw new Error('Unhandled diet fixture: ' + request.method() + ' ' + url.pathname);
      });
      const page = await dietContext.newPage(); page.on('pageerror', error => dietErrors.push(error.message));
      const adminPage = await dietContext.newPage(); adminPage.on('pageerror', error => dietErrors.push(error.message));
      const dialog = adminPage.getByRole('dialog');
      const marks = page => page.getByRole('img', { name: /^(Vegetarian|Contains egg|Non-vegetarian)$/ });
      const assertMarks = async page => {
        await marks(page).nth(2).waitFor(); // networkidle can fire before the menu fetch starts on a loaded runner (#304): wait for the marks, then count
        for (const label of labels) assert.equal(await page.getByRole('img', { name: label, exact: true }).count(), 1);
        assert.equal(await marks(page).count(), 3, 'the unclassified fourth dish has no mark');
      };
      if (!categoriesOnly) {
      await page.goto(customer.url, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Add to cart', exact: true }).first().waitFor();
      await account(page);
      await checkConsentSwitches(page);
      await page.goto(customer.url, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Add to cart', exact: true }).first().waitFor();
      await assertMarks(page);
      const shapes = await marks(page).evaluateAll(nodes => nodes.map(node => {
        const square = getComputedStyle(node.firstElementChild), shape = getComputedStyle(node.firstElementChild.firstElementChild);
        return { squareWidth: square.width, squareHeight: square.height, border: square.borderTopStyle, width: shape.width, height: shape.height, radius: shape.borderRadius, triangle: shape.borderBottomWidth, left: shape.borderLeftColor };
      }));
      for (const shape of shapes) { assert.equal(shape.squareWidth, shape.squareHeight); assert.equal(shape.border, 'solid'); }
      assert.equal(shapes[0].width, shapes[0].height, 'veg is a circle');
      assert.notEqual(shapes[1].width, shapes[1].height, 'egg is an oval');
      const compact = true; // the photo-grid cards and a la carte rows (#39) use the shape-only mark
      assert.equal(shapes[2].width, compact ? '8px' : '12px', 'triangle width is the two transparent side borders'); assert.equal(shapes[2].triangle, compact ? '8px' : '11px'); assert.equal(shapes[2].left, 'rgba(0, 0, 0, 0)', 'non-veg is a triangle');
      await page.setViewportSize({ width: 390, height: 2400 });
      await page.screenshot({ path: `dist/browser/${slug}-diet-menu-mobile.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      // Cards and rows (#39) swap their Add button for a stepper once added, so the next Add is always the first.
      for (let index = 0; index < dishes.length; index++) await page.getByRole('button', { name: 'Add to cart', exact: true }).nth(0).click();
      await page.getByRole('button', { name: /^Cart \(/ }).click();
      await page.getByRole('heading', { name: slug === 'ammu-sammu' ? 'Checkout' : 'Your order', exact: true }).waitFor(); await assertMarks(page);
      await page.reload({ waitUntil: 'networkidle' }); await assertMarks(page);
      await page.setViewportSize({ width: 390, height: 2400 });
      await page.screenshot({ path: `dist/browser/${slug}-diet-checkout-mobile.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      // Catalog changes affect the draft, but past orders use the stored diet.
      dishes[0] = { ...dishes[0], diet: 'egg' };
      await page.goto(customer.url + '/orders', { waitUntil: 'networkidle' });
      await page.getByRole('heading', { name: 'Your orders', exact: true }).waitFor(); await assertMarks(page);
      await page.screenshot({ path: `dist/browser/${slug}-diet-history-mobile.png`, fullPage: true });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: `dist/browser/${slug}-diet-history-desktop.png`, fullPage: true });
      // An uncertain attempt displays its own immutable dish classification.
      const attempt = { pricing: { lines: [{ menu_item_id: itemId, quantity: 2, unit_price_paise: 15123, line_total_paise: 30246 }], delivery_fee_paise: 2000, min_order_paise: 0, subtotal_paise: 30246, total_paise: 32246 }, version: 2, businessId: slug, userId, idempotencyKey: '63000000-0000-4000-8000-000000000043', lines: [{ item: { id: itemId, businessId: slug, name: `${slug} private pending dish`, description: '', category: 'Meals', categoryId: '14300000-0000-4000-8000-000000000001', categorySortOrder: 0, pricePaise: 15123, isAvailable: true, isDemo: false, diet: 'veg' }, quantity: 2 }], delivery: { name: 'Synthetic', phone: '123' }, savedAddress: { id: '48200000-0000-4000-8000-000000000001', version: 1 }, location: { latitude: 0.5, longitude: 0.5, accuracy: 10, capturedAtISO: '2026-11-14T00:00:00Z' } };
      await page.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: `market:checkout:${slug}`, value: JSON.stringify(attempt) });
      await page.goto(customer.url + '/cart', { waitUntil: 'networkidle' });
      await page.getByText('Order awaiting confirmation', { exact: true }).filter({ visible: true }).waitFor();
      const privateLine = `2 × ${slug} private pending dish · ₹302.46`;
      await page.getByText(privateLine, { exact: true }).filter({ visible: true }).waitFor();
      assert.equal(await page.getByRole('img', { name: 'Vegetarian', exact: true }).count(), 1, 'only frozen attempt retains the old mark');
      assert.equal(await page.evaluate(key => localStorage.getItem(key), `market:checkout:${slug}`), JSON.stringify(attempt));
      await adminPage.goto(owner.url, { waitUntil: 'networkidle' });
      // Each owners' app shows only its own logo and fonts, with a bottom tab bar at phone and desktop widths.
      const brands = { 'ammu-sammu': { name: 'Ammu Sammu', heading: 'Eczar_600SemiBold' }, 'kokani-dine-inn': { name: 'Kokani Dine Inn', heading: 'TiroDevanagariMarathi_400Regular' } };
      const brand = brands[slug], other = Object.values(brands).find(value => value !== brand);
      const sections = adminPage.getByRole('navigation', { name: 'Owner sections' });
      await sections.waitFor();
      assert.equal(await adminPage.getByRole('img', { name: brand.name, exact: true }).count(), 1);
      assert.equal(await adminPage.getByRole('img', { name: other.name }).count(), 0);
      const title = adminPage.getByRole('heading', { name: 'Orders', exact: true });
      await adminPage.waitForFunction(family => [...document.querySelectorAll('[role=heading]')].some(node => getComputedStyle(node).fontFamily.includes(family)), brand.heading);
      const families = await adminPage.evaluate(() => [...document.fonts].map(font => font.family.replace(/"/g, '')));
      assert.ok(families.includes(brand.heading));
      assert.equal(families.includes(other.heading), false, 'the other restaurant fonts are never loaded');
      assert.match(await title.evaluate(node => getComputedStyle(node).fontFamily), new RegExp(brand.heading));
      for (const [width, height] of [[390, 844], [1440, 900]]) {
        await adminPage.setViewportSize({ width, height });
        const bar = await sections.boundingBox();
        assert.ok(Math.abs(bar.y + bar.height - height) <= 1, 'tab bar is fixed to the bottom');
        assert.ok(bar.width <= 600 && Math.abs(bar.x + bar.width / 2 - width / 2) <= 1, 'tab bar is centred');
        for (const box of await sections.getByRole('button').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))) assert.ok(box.width >= 48 && box.height >= 48, 'tab targets are at least 48px');
        await adminPage.screenshot({ path: `dist/browser/${slug}-owner-tabs-${width}.png` });
      }
      await adminPage.setViewportSize({ width: 390, height: 844 });
      console.log(`PASS: ${slug} owner shell brand logo/fonts isolation and responsive bottom tabs`);
      await sections.getByRole('button', { name: 'Settings', exact: true }).click();
      await checkConsentSwitches(adminPage, true);
      await sections.getByRole('button', { name: /^Orders(?:,|$)/ }).click();
      console.log(`PASS: ${slug} customer and owner analytics and crash-report switches work independently`);
      await adminPage.getByRole('button', { name: `Details for ${historical.order_number}`, exact: true }).click();
      await assertMarks(adminPage);
      await adminPage.getByRole('button', { name: 'Back', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Menu', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Edit Diet fixture 4', exact: true }).click();
      await dialog.getByText('Not classified yet. No diet mark is shown to customers.', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Non-vegetarian', exact: true }).focus(); await adminPage.keyboard.press('Enter');
      assert.equal(await dialog.getByRole('button', { name: 'Non-vegetarian', exact: true }).getAttribute('aria-pressed'), 'true');
      await adminPage.setViewportSize({ width: 390, height: 1400 });
      await adminPage.screenshot({ path: `dist/browser/${slug}-diet-owner-mobile.png`, fullPage: true });
      await adminPage.setViewportSize({ width: 390, height: 844 });
      await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
      await adminPage.getByText('Dish saved.', { exact: true }).waitFor();
      assert.equal(dietWrites.at(-1).diet, 'non_veg');
      await adminPage.setViewportSize({ width: 1440, height: 900 });
      await adminPage.screenshot({ path: `dist/browser/${slug}-diet-owner-desktop.png`, fullPage: true });
      // The business-keyed recovery blocker survives a lost login (cold guest); its private detail is visible only to the account that submitted the immutable
      // attempt. Signing out clears it after a read-only lookup (#247), so nothing of A's is left for B or for A's next sign-in.
      const savedAttempt = JSON.stringify(attempt);
      const assertPrivateHidden = async ({ pending = true } = {}) => {
        // Positive state first, so the zero counts below cannot pass on a page that has not rendered (#304).
        if (pending) await page.getByText('Order awaiting confirmation', { exact: true }).filter({ visible: true }).waitFor();
        else await page.waitForFunction(key => localStorage.getItem(key) === null, `market:checkout:${slug}`);
        assert.equal(await page.getByText(privateLine, { exact: true }).filter({ visible: true }).count(), 0);
        assert.equal(await page.getByText(`${slug} private pending dish`, { exact: false }).filter({ visible: true }).count(), 0);
        assert.equal(await page.getByRole('img', { name: 'Vegetarian', exact: true }).count(), 0);
        if (pending) assert.equal(await page.evaluate(key => localStorage.getItem(key), `market:checkout:${slug}`), savedAttempt);
        else assert.equal(await page.getByText('Order awaiting confirmation', { exact: true }).filter({ visible: true }).count(), 0);
      };
      // Cold guest restore has no auth record, while the old attempt remains.
      await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith('market:https')) localStorage.removeItem(key); });
      await page.goto(customer.url + '/account', { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Get code', exact: true }).waitFor();
      await assertPrivateHidden();
      await page.goto(customer.url, { waitUntil: 'networkidle' });
      await page.getByRole('img', { name: 'Contains egg', exact: true }).first().waitFor(); // #304: networkidle can precede the menu fetch under load
      assert.ok(await page.getByRole('img', { name: 'Contains egg', exact: true }).count() > 0, 'public menu marks stay visible to guests');
      await assertPrivateHidden();
      await page.goto(customer.url + '/account', { waitUntil: 'networkidle' });
      await signIn(page);
      await page.getByText(privateLine, { exact: true }).filter({ visible: true }).waitFor();
      assert.equal(await page.getByRole('img', { name: 'Vegetarian', exact: true }).count(), 1);
      assert.equal(await page.evaluate(key => localStorage.getItem(key), `market:checkout:${slug}`), savedAttempt);
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.getByRole('button', { name: 'Get code', exact: true }).waitFor();
      await assertPrivateHidden({ pending: false });
      await otpSignIn(page, { email: otherUser.email });
      await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
      await assertPrivateHidden({ pending: false });
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await page.getByRole('button', { name: 'Get code', exact: true }).waitFor();
      await signIn(page);
      await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
      await assertPrivateHidden({ pending: false });
      console.log(`PASS: ${slug} cold guest cannot see pending order details; matching A restores them; after sign-out nothing of A's is left for B or A`);
      // Owner merchandising persists, sorts deterministically and appears publicly only while available.
      const featureLabel = slug === 'ammu-sammu' ? "Today's special" : 'Signature dish';
      const featureHeading = slug === 'ammu-sammu' ? "Today's special" : 'Signature dishes';
      // Ordering is by Move up/down (#102): put Diet fixture 4 first in Meals.
      await adminPage.getByRole('button', { name: 'Reorder Diet fixture 4', exact: true }).click();
      for (const position of [3, 2, 1]) {
        await adminPage.getByRole('button', { name: 'Move Diet fixture 4 up', exact: true }).click();
        await adminPage.getByText(`Diet fixture 4 moved to position ${position} of 4 in Meals.`, { exact: true }).waitFor();
      }
      assert.deepEqual(reorderCalls.at(-1).p_item_ids, ['20000000-0000-4000-8000-000000000043', '20000000-0000-4000-8000-000000000040', '20000000-0000-4000-8000-000000000041', '20000000-0000-4000-8000-000000000042']);
      await adminPage.getByRole('button', { name: 'Edit Diet fixture 4', exact: true }).click();
      await dialog.getByRole('switch', { name: featureLabel, exact: true }).click();
      await adminPage.setViewportSize({ width: 390, height: 1500 });
      await adminPage.screenshot({ path: `dist/browser/${slug}-featured-owner-mobile.png`, fullPage: true });
      await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
      await adminPage.getByText('Dish saved.', { exact: true }).waitFor();
      assert.equal(dietWrites.at(-1).is_featured, true); assert.equal(dietWrites.at(-1).sort_order, 0, 'an edit keeps the moved position');
      await adminPage.reload({ waitUntil: 'networkidle' });
      await adminPage.getByRole('button', { name: 'Menu', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Edit Diet fixture 4', exact: true }).click();
      assert.equal(await dialog.getByRole('switch', { name: featureLabel, exact: true }).isChecked(), true);
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      // Deliberately return unsorted rows: the public UI establishes its own stable order.
      dishes[0] = { ...dishes[0], is_featured: true, available: false, sort_order: -10 };
      await page.evaluate(key => localStorage.removeItem(key), `market:checkout:${slug}`);
      await page.goto(customer.url, { waitUntil: 'networkidle' });
      await page.getByRole('heading', { name: featureHeading, exact: true }).waitFor();
      const featured = page.locator('#featured-menu');
      assert.equal(await featured.getByRole('heading', { name: 'Diet fixture 4', exact: true }).count(), 1);
      assert.equal(await featured.getByRole('heading', { name: 'Diet fixture 1', exact: true }).count(), 0);
      const grid = page.locator('#regular-menu');
      await grid.getByRole('heading', dishHeadingsFor(slug)).nth(3).waitFor(); // all four dishes rendered before the order is read (#304)
      assert.deepEqual(await grid.getByRole('heading', dishHeadingsFor(slug)).allTextContents(), ['Diet fixture 1', 'Diet fixture 4', 'Diet fixture 2', 'Diet fixture 3']);
      const cartButton = page.getByRole('button', { name: /^Cart \(/ });
      const beforeCount = await cartButton.count() ? Number((await cartButton.textContent()).match(/\d+/)[0]) : 0;
      await featured.getByRole('button', { name: 'Add to cart', exact: true }).click();
      await page.getByRole('button', { name: `Cart (${beforeCount + 1}) · View cart`, exact: true }).waitFor();
      await page.setViewportSize({ width: 390, height: 2400 });
      await page.screenshot({ path: `dist/browser/${slug}-featured-menu-mobile.png`, fullPage: true });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: `dist/browser/${slug}-featured-menu-desktop.png`, fullPage: true });
      dishes[1] = { ...dishes[1], name: 'Same name', description: 'Tie first' };
      dishes[2] = { ...dishes[2], name: 'Same name', description: 'Tie second' };
      dishes.reverse();
      await page.reload({ waitUntil: 'networkidle' });
      // networkidle's 500 ms quiet window can close before a CPU-starved page has parsed the bundle and started the menu fetch (#304): wait until both
      // "Same name" dishes are rendered, then read the order.
      await page.locator('#regular-menu').getByRole('heading', { name: 'Same name', level: slug === 'ammu-sammu' ? 3 : 4, exact: true }).nth(1).waitFor();
      // Photo-grid cards (Ammu Sammu, #39) omit the description; the tie order itself is covered by the sortMenuItems unit test.
      if (slug !== 'ammu-sammu') assert.deepEqual(await page.locator('#regular-menu').getByText(/^Tie /).allTextContents(), ['Tie first', 'Tie second']);
      assert.equal(await page.locator('#regular-menu').getByRole('heading', { name: 'Same name', level: slug === 'ammu-sammu' ? 3 : 4, exact: true }).count(), 2);
      // No available featured item means there is no heading or empty section.
      dishes = dishes.map(dish => ({ ...dish, is_featured: !dish.available }));
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#regular-menu').getByRole('heading', dishHeadingsFor(slug)).first().waitFor(); // render first, so the absence checks below are not vacuous (#304)
      assert.equal(await page.locator('#featured-menu').count(), 0);
      assert.equal(await page.getByRole('heading', { name: featureHeading, exact: true }).count(), 0);
      console.log(`PASS: ${slug} owner featured/order validation and persistence, stable public order, unavailable exclusion and empty section hiding`);
      } else {
        await adminPage.goto(owner.url, { waitUntil: 'networkidle' });
        await adminPage.getByRole('button', { name: 'Menu', exact: true }).click();
        await page.goto(customer.url, { waitUntil: 'networkidle' });
      }
      // Categories use independent IDs, with a real category named All.
      const categoriesButton = adminPage.getByRole('button', { name: 'Manage categories', exact: true });
      await categoriesButton.click(); await focused(adminPage, 'Categories');
      await adminPage.getByRole('button', { name: 'Add category', exact: true }).click();
      await focused(adminPage, 'Add category');
      await dialog.getByLabel('Category name', { exact: true }).fill('Z First');
      await dialog.getByRole('button', { name: 'Save category', exact: true }).click();
      await dialog.getByText(/Category save failed/).waitFor();
      assert.equal(await dialog.getByLabel('Category name', { exact: true }).inputValue(), 'Z First');
      await dialog.getByRole('button', { name: 'Save category', exact: true }).click();
      await adminPage.getByText('Category saved.', { exact: true }).waitFor();
      await focused(adminPage, 'Categories');
      assert.equal(categoryWrites.at(-1).values.sort_order, 1, 'new categories are added last');
      await adminPage.getByRole('button', { name: 'Move category Z First up', exact: true }).click();
      await adminPage.getByText('Z First moved to position 1 of 2.', { exact: true }).waitFor();
      assert.equal(reorderCalls.at(-1).p_category_ids[0], groups.find(group => group.name === 'Z First').id);
      await adminPage.getByRole('button', { name: 'Rename category Z First', exact: true }).click();
      await dialog.getByLabel('Category name', { exact: true }).fill('Meals');
      await dialog.getByRole('button', { name: 'Save category', exact: true }).click();
      await dialog.getByText('A category with this name already exists. Choose another name.', { exact: true }).waitFor();
      await dialog.getByLabel('Category name', { exact: true }).fill('All');
      await dialog.getByRole('button', { name: 'Save category', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Rename category All', exact: true }).waitFor();
      await adminPage.getByRole('button', { name: 'Done', exact: true }).click(); await focused(adminPage, 'Manage categories');
      await adminPage.getByRole('button', { name: 'Edit Diet fixture 4', exact: true }).click();
      await dialog.getByRole('button', { name: 'Category: Meals', exact: true }).click();
      await dialog.getByRole('button', { name: 'All', exact: true }).click();
      await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
      await adminPage.getByText('Dish saved.', { exact: true }).waitFor();
      assert.equal(dietWrites.at(-1).category_id, groups.find(group => group.name === 'All').id);
      assert.equal(dietWrites.at(-1).category, undefined, 'dish saves contain only category ID');
      await categoriesButton.click();
      assert.equal(await adminPage.getByRole('button', { name: 'Delete category All', exact: true }).isDisabled(), true);
      await adminPage.setViewportSize({ width: 390, height: 1500 });
      await adminPage.screenshot({ path: `dist/browser/${slug}-categories-owner-mobile.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 1100 });
      await page.reload({ waitUntil: 'networkidle' });
      const allDishes = page.getByRole('button', { name: 'All dishes', exact: true });
      const realAll = page.getByRole('button', { name: 'All', exact: true });
      await realAll.waitFor();
      await page.locator('#regular-menu').getByRole('heading', dishHeadingsFor(slug)).nth(3).waitFor(); // #304: read the list only once it has rendered
      const listed = await page.locator('#regular-menu').getByRole('heading', dishHeadingsFor(slug)).allTextContents();
      assert.deepEqual(listed, categoriesOnly ? ['Diet fixture 4','Diet fixture 1','Diet fixture 2','Diet fixture 3'] : ['Diet fixture 4','Diet fixture 1','Same name','Same name']);
      await realAll.click();
      assert.equal(await realAll.getAttribute('aria-pressed'), 'true');
      // Since #39 the chips jump to the section and keep every dish listed.
      assert.deepEqual(await page.locator('#regular-menu').getByRole('heading', dishHeadingsFor(slug)).allTextContents(), listed);
      await page.screenshot({ path: `dist/browser/${slug}-category-all-mobile.png`, fullPage: true });
      await allDishes.click(); 
      assert.equal(await page.locator('#regular-menu').getByRole('heading', dishHeadingsFor(slug)).count(), 4);
      await adminPage.getByRole('button', { name: 'Add category', exact: true }).click();
      await dialog.getByLabel('Category name', { exact: true }).fill('Temporary');
      await dialog.getByRole('button', { name: 'Save category', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Delete category Temporary', exact: true }).click();
      await dialog.getByRole('button', { name: 'Confirm delete category', exact: true }).click();
      await dialog.getByText('Move all dishes to another category before deleting this category.', { exact: true }).waitFor();
      let reloadRequested, releaseReload;
      const reloadStarted = new Promise(resolve => { reloadRequested = resolve; });
      categoryReloadGate = { requested: () => reloadRequested(), wait: new Promise(resolve => { releaseReload = resolve; }) };
      await dialog.getByRole('button', { name: 'Confirm delete category', exact: true }).click();
      await reloadStarted;
      await adminPage.getByText('Loading menu', { exact: true }).waitFor();
      assert.equal(await adminPage.getByText('Category deleted.', { exact: true }).count(), 0, 'success waits for the category reload');
      assert.equal(await adminPage.getByRole('button', { name: 'Deleting…', exact: true }).count(), 1, 'held reload keeps the confirmation busy');
      releaseReload();
      await adminPage.getByText('Category deleted.', { exact: true }).waitFor();
      assert.equal(await adminPage.getByRole('button', { name: 'Rename category Temporary', exact: true }).count(), 0);
      await focused(adminPage, 'Categories');
      // A committed deletion followed by a failed refresh must not announce success
      // or repeat the DELETE when the owner retries loading the catalog.
      await adminPage.getByRole('button', { name: 'Add category', exact: true }).click();
      await dialog.getByLabel('Category name', { exact: true }).fill('Reload failure');
      await dialog.getByRole('button', { name: 'Save category', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Delete category Reload failure', exact: true }).click();
      failCategoryReload = true;
      await dialog.getByRole('button', { name: 'Confirm delete category', exact: true }).click();
      await adminPage.getByText(/Could not load categories: Category reload failed/).waitFor();
      assert.equal(await adminPage.getByText('Category deleted.', { exact: true }).count(), 0);
      const deletesBeforeRetry = categoryWrites.filter(write => write.method === 'DELETE').length;
      failCategoryReload = false;
      await adminPage.getByRole('button', { name: 'Retry loading menu', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Rename category Reload failure', exact: true }).waitFor({ state: 'hidden' });
      assert.equal(categoryWrites.filter(write => write.method === 'DELETE').length, deletesBeforeRetry);
      await adminPage.getByRole('button', { name: 'Done', exact: true }).click(); await focused(adminPage, 'Manage categories');
      console.log(`PASS: ${slug} deletion waits for reload, restores focus, and reload failure retries without duplicate deletion`);
      assert.ok(categoryWrites.every(write => write.method !== 'PATCH' || write.values.business_id === undefined));
      console.log(`PASS: ${slug} category create/rename/order/picker, duplicate and retry errors, in-use restriction/race, keyboard focus and real All filter`);
      // Signing out from Settings returns this brand's owners' app to its branded sign-in without tabs.
      const ownerName = slug === 'ammu-sammu' ? 'Ammu Sammu' : 'Kokani Dine Inn';
      const ownerSections = adminPage.getByRole('navigation', { name: 'Owner sections' });
      await adminPage.setViewportSize({ width: 390, height: 844 });
      await ownerSections.getByRole('button', { name: 'Settings', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Log out', exact: true }).click();
      await adminPage.getByRole('button', { name: 'Get code', exact: true }).waitFor();
      assert.equal(await ownerSections.count(), 0, 'signed-out owners see no tabs');
      await adminPage.getByRole('heading', { name: `${ownerName} kitchen`, exact: true }).waitFor();
      await adminPage.getByText(`This app is for ${ownerName}'s owners. Customers order from the ${ownerName} app.`, { exact: true }).filter({ visible: true }).waitFor();
      assert.equal(await adminPage.getByRole('img', { name: ownerName }).count(), 0, 'the logo is decorative beside the restaurant name');
      console.log(`PASS: ${slug} owner sign-out shows the branded signed-out state without tabs`);
      assert.deepEqual(dietErrors, []);
      if (!categoriesOnly) console.log(`PASS: ${slug} accessible diet shapes, unknown mark absence, menu/cart/reload/history/frozen attempt and owner keyboard classification`);
    } finally { await dietContext.close(); await customer.close(); await owner.close(); }
  }
} finally { await browser.close(); }
