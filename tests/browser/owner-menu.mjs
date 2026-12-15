import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { ownerOtpSignIn } from './otp-login.mjs';

// Owners' Menu and Edit dish (#102): search, availability switch, move/drag
// reordering with stale-order recovery, categories and the dish editor. Section 9 (#182 slice D4b): a dish that sits in an offer cannot
// be deleted; the editor says which offers hold it and offers "Mark unavailable instead", from a pre-check or from the server's refusal alone.
// Optional: --brand=kokani-dine-inn --screenshots=/tmp/review102
const selectedBrand = process.argv.find(arg => arg.startsWith('--brand='))?.slice(8);
const shots = process.argv.find(arg => arg.startsWith('--screenshots='))?.slice(14) ?? 'dist/browser';
if (selectedBrand) assert.ok(['ammu-sammu', 'kokani-dine-inn'].includes(selectedBrand), 'Unknown owner menu test brand');
const origin = 'https://market-fixture.supabase.co';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlS8AAAAASUVORK5CYII=', 'base64');
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const uuid = (prefix, n) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let browser;
try {
  await mkdir(shots, { recursive: true });
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    if (selectedBrand && selectedBrand !== slug) continue;
    const owner = await serveWeb(`apps/${slug}-admin/dist/web`);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const businessId = `10000000-0000-4000-8000-00000000000${brand + 1}`;
    const user = { id: `30000000-0000-4000-8000-00000000000${brand + 1}`, aud: 'authenticated', role: 'authenticated', email: 'owner@example.test', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
    const token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: user.id, role: 'authenticated', session_id: '80000000-0000-4000-8000-000000000001', exp: Math.floor(Date.now() / 1000) + 3600 })}.${part('fixture')}`;
    const session = { access_token: token, refresh_token: 'fixture', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user };
    const feature = brand ? 'Signature dish' : "Today's special";
    let categories = [{ id: uuid('15', 1), name: 'Thalis', sort_order: 0 }, { id: uuid('15', 2), name: 'Snacks', sort_order: 1 }, { id: uuid('15', 3), name: 'Sweets', sort_order: 2 }];
    const [thalis, snacks, sweets] = categories.map(category => category.id);
    let nextId = 10;
    const dish = (n, category_id, sort_order, name, values = {}) => ({ id: uuid('25', n), business_id: businessId, category_id, name, description: 'Neutral synthetic test description.', diet: 'veg', price_paise: 18000, available: true, is_demo: false, is_featured: false, sort_order, image_url: `${businessId}/${uuid('25', n)}/40000000-0000-4000-8000-000000000001/card.webp`, ...values });
    let dishes = [
      dish(1, thalis, 0, 'Fish thali', { diet: 'non_veg', is_featured: true, price_paise: 32000 }),
      dish(2, thalis, 1, 'Veg thali'),
      dish(3, thalis, 2, 'Chicken thali', { diet: 'non_veg', price_paise: 26000 }),
      dish(4, snacks, 0, 'Misal pav', { price_paise: 9000 }),
      dish(5, snacks, 1, 'Kanda poha', { is_demo: true, image_url: null, price_paise: 5000 }),
      dish(6, snacks, 2, 'Kothimbir vadi', { available: false, price_paise: 7000 }),
    ];
    const id = name => dishes.find(row => row.name === name).id;
    const rows = () => dishes.map(row => { const category = categories.find(entry => entry.id === row.category_id); return { ...row, menu_categories: { name: category.name, sort_order: category.sort_order } }; });
    const errors = [], external = [], patches = [], posts = [], deletes = [], reorders = [], categoryWrites = [];
    // Offers by dish (what the editor's pre-check reads), dishes the database refuses to delete (offer_dishes_menu_fk is RESTRICT), and what the fixture does to the pre-check.
    const offerRefs = new Map(), blockedDeletes = new Set(), hiddenUntilDelete = new Set(), unreadableAfterDelete = new Set(), deleteAttempts = [], offerReads = [], patchQueries = [], ordersBlocked = new Set(), otherBlocked = new Set();
    let menuLoads = 0, failPatch = false, staleNext = false, patchGate = null;
    await context.routeWebSocket(/.*/, socket => {
      if (new URL(socket.url()).origin !== 'wss://market-fixture.supabase.co') { external.push(socket.url()); socket.close(); return; }
      socket.onMessage(message => {
        const value = JSON.parse(String(message)), array = Array.isArray(value);
        const [join, ref, topic, event, payload] = array ? value : [value.join_ref, value.ref, value.topic, value.event, value.payload];
        if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) {
          const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, i) => ({ ...change, id: i + 1 })) } };
          socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
        }
      });
    });
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), method = req.method();
      if (url.origin === owner.url) return route.fallback();
      if (url.origin !== origin) { external.push(url.href); return route.abort(); }
      const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
      const rowId = () => url.searchParams.get('id')?.replace(/^eq\./, '');
      if (url.pathname === '/auth/v1/token') return json(session);
      if (url.pathname === '/auth/v1/user') return json(user);
      if (url.pathname === '/rest/v1/businesses') return json({ id: businessId, slug, name: brand ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true });
      if (url.pathname === '/rest/v1/business_memberships') return json({ role: 'admin' });
      if (url.pathname === '/rest/v1/orders') return json([]);
      if (url.pathname.startsWith('/storage/v1/object/public/menu-images/')) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
      if (url.pathname === '/rest/v1/menu_items') {
        if (method === 'GET') { menuLoads++; return json(rows()); }
        if (method !== 'POST') assert.equal(url.searchParams.get('business_id'), `eq.${businessId}`, 'owner writes stay inside the business');
        if (method === 'PATCH') {
          const values = req.postDataJSON(); patches.push({ id: rowId(), values }); patchQueries.push(Object.fromEntries(url.searchParams));
          if (patchGate) await patchGate.wait;
          if (failPatch) { failPatch = false; return json({ message: 'Fixture availability failure' }, 500); }
          dishes = dishes.map(row => row.id === rowId() ? { ...row, ...values } : row);
          return json(rows().find(row => row.id === rowId()));
        }
        if (method === 'POST') { const values = req.postDataJSON(); posts.push(values); const row = { image_url: null, ...values, id: uuid('25', nextId++) }; dishes.push(row); return json(rows().find(entry => entry.id === row.id)); }
        if (method === 'DELETE') {
          deleteAttempts.push(rowId());
          // Past orders keep a dish (order_items has no ON DELETE action); any other table is an unrelated refusal.
          if (ordersBlocked.has(rowId())) return json({ code: '23503', message: 'update or delete on table "menu_items" violates foreign key constraint "order_items_menu_item_id_fkey" on table "order_items"', details: 'Key (id)=(x) is still referenced from table "order_items".', hint: null }, 409);
          if (otherBlocked.has(rowId())) return json({ code: '23503', message: 'update or delete on table "menu_items" violates foreign key constraint "reviews_menu_item_id_fkey" on table "reviews"', details: null, hint: null }, 409);
          if (blockedDeletes.has(rowId())) return json({ code: '23503', message: 'update or delete on table "menu_items" violates foreign key constraint "offer_dishes_menu_fk" on table "offer_dishes"', details: 'Key (business_id, id)=(x, y) is still referenced from table "offer_dishes".', hint: null }, 409);
          deletes.push(rowId()); dishes = dishes.filter(row => row.id !== rowId()); return json({ id: rowId() });
        }
      }
      if (url.pathname === '/rest/v1/offer_dishes') {
        assert.equal(method, 'GET', 'the menu only reads which offers hold a dish'); assert.equal(url.searchParams.get('business_id'), `eq.${businessId}`);
        const dishId = url.searchParams.get('menu_item_id')?.replace(/^eq\./, ''); offerReads.push(dishId);
        if (unreadableAfterDelete.has(dishId) && deleteAttempts.includes(dishId)) return json({ code: 'XX000', message: 'Fixture offers unavailable', details: null, hint: null }, 500);
        if (hiddenUntilDelete.has(dishId) && !deleteAttempts.includes(dishId)) return json([]);
        return json((offerRefs.get(dishId) ?? []).map(offer => ({ menu_item_id: dishId, offers: offer })));
      }
      if (url.pathname === '/rest/v1/menu_categories') {
        if (method === 'GET') return json(categories);
        const values = method === 'DELETE' ? {} : req.postDataJSON(); categoryWrites.push({ method, id: rowId(), values });
        if (method === 'POST') { const row = { ...values, id: uuid('15', nextId++) }; delete row.business_id; categories.push(row); return json(row); }
        if (method === 'PATCH') { categories = categories.map(row => row.id === rowId() ? { ...row, ...values } : row); return json(categories.find(row => row.id === rowId())); }
        if (method === 'DELETE') { categories = categories.filter(row => row.id !== rowId()); return json({ id: rowId() }); }
      }
      if (url.pathname === '/rest/v1/rpc/reorder_menu_items' || url.pathname === '/rest/v1/rpc/reorder_menu_categories') {
        const body = req.postDataJSON(); reorders.push({ fn: url.pathname.slice(13), body });
        assert.equal(body.p_business_slug, slug);
        if (staleNext) { staleNext = false; return json({ code: '40001', message: 'menu changed', details: null, hint: null }, 409); }
        if (body.p_item_ids) dishes = dishes.map(row => body.p_item_ids.includes(row.id) ? { ...row, sort_order: body.p_item_ids.indexOf(row.id) } : row);
        else categories = categories.map(row => ({ ...row, sort_order: body.p_category_ids.indexOf(row.id) }));
        return json((body.p_item_ids ?? body.p_category_ids).length);
      }
      throw new Error(`Unhandled owner menu fixture: ${method} ${url.pathname}`);
    });
    // D4b fixtures: dishes added to the fixture before a reload. `hidden` dishes show no offers until the owner first tries to delete them (the dish joined an offer after the editor opened).
    let nextExtra = 30, nextOffer = 1;
    const widths = [390, 320];
    const longDish = width => `${width}`.padEnd(80, 'D'); // 80 characters, no spaces
    const longOffer = `Unbroken${'x'.repeat(32)}`; // 40 characters, no spaces
    const extraNames = width => ({ free: `Free dish ${width}`, one: `Lunch thali ${width}`, many: `Combo platter ${width}`, long: longDish(width), race: `Race dish ${width}`, unknown: `Race unknown ${width}`, off: `Off thali ${width}`, fail: `Fail dish ${width}`, dirty: `Dirty dish ${width}`,
      orders: `${width}`.padEnd(80, 'O'), both: `On orders and offers ${width}`, ordersOff: `Ordered off ${width}`, other: `Other refusal ${width}` });
    const manyOffers = ['Weekend thali', 'Lunch special', 'Festival feast', 'Monsoon deal', 'Family pack'];
    const addExtras = width => {
      const names = extraNames(width), add = (name, offers, values = {}) => {
        const row = dish(nextExtra++, snacks, 10 + nextExtra, name, { image_url: null, ...values }); dishes.push(row);
        if (offers.length) offerRefs.set(row.id, offers.map(offerName => ({ id: uuid('18', nextOffer++), name: offerName })));
        return row;
      };
      add(names.free, []); add(names.one, ['Lunch special']); add(names.many, manyOffers); add(names.long, [longOffer]);
      hiddenUntilDelete.add(add(names.race, ['Weekend thali', 'Lunch special']).id); blockedDeletes.add(id(names.race));
      hiddenUntilDelete.add(add(names.unknown, ['Lunch special']).id); unreadableAfterDelete.add(id(names.unknown)); blockedDeletes.add(id(names.unknown));
      // On past orders: the server only ever says so when asked to delete. `both` is also in offers and the database names order_items first.
      ordersBlocked.add(add(names.orders, []).id); hiddenUntilDelete.add(add(names.both, ['Lunch special', 'Weekend thali']).id); ordersBlocked.add(id(names.both));
      if (width === 390) { ordersBlocked.add(add(names.ordersOff, [], { available: false }).id); otherBlocked.add(add(names.other, []).id); }
      if (width === 390) { add(names.off, ['Lunch special'], { available: false }); add(names.fail, ['Lunch special']); add(names.dirty, ['Weekend thali']); }
      for (const name of [names.one, names.many, names.long, names.off, names.fail, names.dirty]) if (dishes.some(row => row.name === name)) blockedDeletes.add(id(name));
    };
    try {
      const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
      const cpuRate = Number(process.env.OWNER_MENU_CPU_RATE ?? 1);
      if (cpuRate !== 1) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
      await page.goto(owner.url, { waitUntil: 'networkidle' });
      await ownerOtpSignIn(page, { email: user.email });
      await page.getByRole('navigation', { name: 'Owner sections' }).getByRole('button', { name: 'Menu', exact: true }).click();
      const button = name => page.getByRole('button', { name, exact: true });
      const toggle = name => page.getByRole('switch', { name: `Available: ${name}`, exact: true });
      const text = value => page.getByText(value, { exact: true });
      const focused = name => page.waitForFunction(expected => (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent) === expected, name);
      const order = section => page.locator('[aria-label^="Edit "]').evaluateAll((nodes, ids) => nodes.map(node => node.getAttribute('aria-label').slice(5)).filter(name => ids.includes(name)), section);
      await button('Edit Fish thali').waitFor();

      // 1. Indicators, sections and summaries.
      assert.equal(await page.getByLabel('Search dishes', { exact: true }).getAttribute('placeholder'), 'Search 6 dishes');
      await page.getByRole('heading', { name: 'Thalis', exact: true }).waitFor();
      await text('3 dishes').waitFor(); await text('3 dishes · 1 off').waitFor(); await text('0 dishes').waitFor(); await text('No dishes in this category yet.').waitFor();
      assert.equal(await page.getByRole('img', { name: 'Non-vegetarian', exact: true }).count(), 2);
      assert.equal(await page.getByRole('img', { name: 'Vegetarian', exact: true }).count(), 4);
      await text('₹320').waitFor(); await text(feature).waitFor(); await text('Currently unavailable').waitFor(); await text('Sample').waitFor(); await text('No photo').waitFor();
      assert.equal(await toggle('Kothimbir vadi').isChecked(), false); assert.equal(await toggle('Fish thali').isChecked(), true);
      assert.equal(await page.getByLabel('Order within category').count(), 0);
      assert.deepEqual(await order(['Fish thali', 'Veg thali', 'Chicken thali']), ['Fish thali', 'Veg thali', 'Chicken thali']);
      await page.getByRole('heading', { name: 'Menu', exact: true }).waitFor();
      assert.equal(await button('Add dish').count(), 1, 'Add dish sits in the Menu header');
      // #114 p. 8: amber featured badge, subtly tinted unavailable row, brand heading face for categories.
      const paint = locator => locator.evaluate(el => { for (let node = el; node; node = node.parentElement) { const color = getComputedStyle(node).backgroundColor; if (color !== 'rgba(0, 0, 0, 0)') return color; } return ''; });
      assert.equal(await paint(page.getByText(feature, { exact: true }).first()), 'rgb(255, 241, 214)', 'featured badge is amber');
      assert.equal(await paint(button('Edit Kothimbir vadi')), brand ? 'rgb(243, 244, 236)' : 'rgb(247, 241, 236)', 'unavailable row is subtly tinted');
      assert.equal(await paint(button('Edit Veg thali')), 'rgb(255, 255, 255)', 'available rows stay white');
      const family = locator => locator.evaluate(el => getComputedStyle(el).fontFamily);
      assert.notEqual(await family(page.getByRole('heading', { name: 'Thalis', exact: true })), await family(text('Fish thali')), 'category headings use the brand heading face, dish names the body face');
      await page.screenshot({ path: `${shots}/${slug}-owner-menu.png` });
      await page.setViewportSize({ width: 390, height: 2000 }); await page.screenshot({ path: `${shots}/${slug}-owner-menu-full.png` }); await page.setViewportSize({ width: 390, height: 844 });

      // 2. Search by dish or category, empty result and clear.
      const search = page.getByLabel('Search dishes', { exact: true });
      await search.fill('VADI'); await text('1 dish matches “VADI”.').waitFor();
      assert.equal(await button('Edit Fish thali').count(), 0); assert.equal(await button('Edit Kothimbir vadi').count(), 1);
      assert.equal(await page.getByRole('heading', { name: 'Thalis', exact: true }).count(), 0);
      await text('Clear the search to change the order.').waitFor();
      assert.equal(await button('Reorder Kothimbir vadi').isDisabled(), true, 'filtered lists cannot be reordered');
      await search.fill('thalis'); await text('3 dishes match “thalis”.').waitFor();
      await search.fill('biryani'); await text('No matching dishes').waitFor();
      await page.getByRole('button', { name: 'Clear search' }).first().click(); await button('Edit Fish thali').waitFor();
      console.log(`PASS ${slug} owner menu: grouped sections, diet/price/featured/sample/unavailable indicators and search`);

      // 3. Availability: optimistic, disabled while saving, availability-only PATCH, rollback on failure.
      let release; patchGate = { wait: new Promise(resolve => { release = resolve; }) };
      await toggle('Fish thali').click();
      await eventually(() => patches.length === 1);
      assert.equal(await toggle('Fish thali').isChecked(), false); assert.equal(await toggle('Fish thali').isDisabled(), true);
      assert.equal(await text('Fish thali now shows as currently unavailable.').count(), 0, 'no success before the server confirms');
      patchGate = null; release();
      await text('Fish thali now shows as currently unavailable.').waitFor();
      assert.deepEqual(patches[0], { id: id('Fish thali'), values: { available: false } });
      assert.equal(await toggle('Fish thali').isDisabled(), false); await text('3 dishes · 1 off').first().waitFor();
      failPatch = true; await toggle('Veg thali').click();
      await page.getByText(/Could not switch off Veg thali: .*Fixture availability failure/).waitFor();
      await eventually(async () => await toggle('Veg thali').isChecked());
      await text('Not saved. Veg thali is still available.').waitFor(); // beside the switch, not only at the top
      assert.deepEqual(patches[1].values, { available: false }); assert.equal(dishes.find(row => row.name === 'Veg thali').available, true);
      await toggle('Fish thali').click(); await text('Fish thali is available to order.').waitFor();
      assert.deepEqual(patches[2].values, { available: true });
      // The shared switch toggles once per key press (Space and Enter) with a visible focus ring.
      await toggle('Fish thali').focus(); await page.keyboard.press('Space');
      await text('Fish thali now shows as currently unavailable.').waitFor(); await page.waitForTimeout(300);
      assert.equal(patches.length, 4, 'Space toggles exactly once'); assert.deepEqual(patches[3].values, { available: false });
      assert.notEqual(await toggle('Fish thali').evaluate(node => getComputedStyle(node).outlineStyle), 'none', 'focus is visible');
      await page.keyboard.press('Enter'); await text('Fish thali is available to order.').waitFor(); await page.waitForTimeout(300);
      assert.equal(patches.length, 5, 'Enter toggles exactly once'); assert.deepEqual(patches[4].values, { available: true });
      const switchBox = await toggle('Fish thali').boundingBox(); assert.ok(switchBox.width >= 48 && switchBox.height >= 48, 'switch target is at least 48px');
      console.log(`PASS ${slug} owner menu: availability switch is optimistic, disabled in flight, availability-only and rolls back on failure`);

      // 4. Move up/down with the accessible controls, then stale-order recovery.
      await button('Reorder Veg thali').click();
      await button('Move Veg thali up').click();
      await text('Veg thali moved to position 1 of 3 in Thalis.').waitFor();
      assert.deepEqual(reorders.at(-1), { fn: 'reorder_menu_items', body: { p_business_slug: slug, p_category_id: thalis, p_item_ids: [id('Veg thali'), id('Fish thali'), id('Chicken thali')] } });
      assert.deepEqual(await order(['Fish thali', 'Veg thali', 'Chicken thali']), ['Veg thali', 'Fish thali', 'Chicken thali']);
      await focused('Move Veg thali down');
      assert.equal(await button('Move Veg thali up').isDisabled(), true);
      const loadsBefore = menuLoads; staleNext = true;
      await button('Move Veg thali down').click();
      await page.getByText(/The menu was changed on another device, so this new order was not saved\. The latest menu is shown; arrange it again\./).waitFor();
      assert.ok(menuLoads > loadsBefore, 'stale order reloads the authoritative menu');
      assert.deepEqual(reorders.at(-1).body.p_item_ids, [id('Fish thali'), id('Veg thali'), id('Chicken thali')]);
      assert.deepEqual(await order(['Fish thali', 'Veg thali', 'Chicken thali']), ['Veg thali', 'Fish thali', 'Chicken thali'], 'server order shown again');
      await button('Dismiss').click();
      await button('Reorder Veg thali').click(); assert.equal(await button('Move Veg thali up').count(), 0, 'handle toggles the move controls');

      // 5. Drag the handle with a pointer: Chicken thali up two rows.
      const handle = button('Reorder Chicken thali');
      const box = await handle.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
      for (let step = 1; step <= 12; step++) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - step * 13);
      await page.mouse.up();
      await text('Chicken thali moved to position 1 of 3 in Thalis.').waitFor();
      assert.deepEqual(reorders.at(-1).body.p_item_ids, [id('Chicken thali'), id('Veg thali'), id('Fish thali')]);
      assert.equal(await button('Move Chicken thali up').count(), 0, 'a drag does not also toggle the move controls');
      console.log(`PASS ${slug} owner menu: move up/down and drag persist full category order; MENU_CHANGED reloads and explains`);

      // 6. Categories: reorder, rename, add at the end, delete only empty ones.
      await button('Manage categories').click(); await focused('Categories');
      assert.equal(await button('Delete category Thalis').isDisabled(), true);
      await button('Move category Snacks up').click(); await text('Snacks moved to position 1 of 3.').waitFor();
      assert.deepEqual(reorders.at(-1), { fn: 'reorder_menu_categories', body: { p_business_slug: slug, p_category_ids: [snacks, thalis, sweets] } });
      await focused('Move category Snacks down');
      await button('Rename category Sweets').click(); await focused('Rename category Sweets');
      await page.getByLabel('Category name', { exact: true }).fill('Desserts'); await button('Save category').click();
      await text('Category saved.').waitFor(); await focused('Categories');
      assert.deepEqual(categoryWrites.at(-1), { method: 'PATCH', id: sweets, values: { name: 'Desserts', sort_order: 2 } });
      await button('Add category').click(); await page.getByLabel('Category name', { exact: true }).fill(' '); await button('Save category').click();
      await text('Enter a name from 1 to 100 characters.').waitFor();
      await page.getByLabel('Category name', { exact: true }).fill('Drinks'); await button('Save category').click(); await text('Category saved.').waitFor();
      assert.deepEqual(categoryWrites.at(-1).values, { name: 'Drinks', sort_order: 3, business_id: businessId });
      await button('Delete category Drinks').click(); await button('Keep category').click(); await focused('Categories');
      await button('Delete category Drinks').click(); await button('Confirm delete category').click(); await text('Category deleted.').waitFor();
      assert.equal(categoryWrites.at(-1).method, 'DELETE');
      await button('Done').click(); await focused('Manage categories');
      assert.deepEqual(await page.getByRole('heading').allTextContents().then(all => all.filter(name => ['Thalis', 'Snacks', 'Desserts'].includes(name))), ['Snacks', 'Thalis', 'Desserts']);
      console.log(`PASS ${slug} owner menu: category reorder, rename, add-at-end, empty-only delete and focus return`);

      // 7. Edit dish: validation, category change joins the end, featured/sample, focus return.
      await button('Edit Fish thali').click(); await focused('Edit dish');
      const dialog = page.getByRole('dialog').last();
      await dialog.getByRole('button', { name: 'Change photo', exact: true }).waitFor();
      assert.equal(await dialog.getByLabel('Dish name', { exact: true }).inputValue(), 'Fish thali');
      assert.equal(await dialog.getByLabel('Price in rupees', { exact: true }).inputValue(), '320');
      assert.equal(await dialog.getByRole('button', { name: 'Non-vegetarian', exact: true }).getAttribute('aria-pressed'), 'true');
      assert.equal(await dialog.getByRole('switch', { name: 'Available to order', exact: true }).isChecked(), true);
      assert.equal(await dialog.getByRole('switch', { name: feature, exact: true }).isChecked(), true);
      assert.equal(await dialog.getByRole('switch', { name: 'Sample dish', exact: true }).count(), 0, 'owners cannot mark a dish as a sample (#201)');
      assert.equal(await dialog.getByRole('button', { name: 'Make this a real dish', exact: true }).count(), 0, 'a real dish has no sample action');
      assert.equal(await dialog.getByLabel(/order within|category order|^order$/i).count(), 0, 'no numeric order field');
      // #114 p. 9: lighter field outline, inset toggle dividers, Delete with a trash icon.
      assert.equal(await dialog.getByLabel('Dish name', { exact: true }).evaluate(el => getComputedStyle(el).borderTopColor), brand ? 'rgb(120, 141, 135)' : 'rgb(143, 124, 117)', 'field outline uses the lighter token');
      assert.equal(await dialog.locator('div[aria-hidden="true"]').evaluateAll(els => els.some(el => el.getBoundingClientRect().height === 1 && getComputedStyle(el).marginLeft === '16px')), true, 'toggle-row dividers are inset');
      assert.equal(await dialog.getByRole('button', { name: 'Delete this dish', exact: true }).locator('svg').count(), 1, 'Delete has a trash icon');
      assert.equal(await dialog.getByRole('button', { name: 'Close', exact: true }).count(), 1, 'the editor keeps its X close control');
      assert.ok((await dialog.getByRole('button', { name: 'Delete this dish', exact: true }).boundingBox()).height >= 44, 'Delete keeps a 44px target');
      await page.screenshot({ path: `${shots}/${slug}-owner-edit-dish.png` });
      await page.setViewportSize({ width: 390, height: 1400 }); await page.screenshot({ path: `${shots}/${slug}-owner-edit-dish-full.png` }); await page.setViewportSize({ width: 390, height: 844 });
      await dialog.getByLabel('Price in rupees', { exact: true }).fill('1.234'); await dialog.getByLabel('Dish name', { exact: true }).fill(' ');
      const patchesBefore = patches.length;
      await button('Save changes').click();
      await dialog.getByText('Enter a dish name.', { exact: true }).waitFor(); await dialog.getByText('Enter a positive amount up to 21,474,836.47 with up to two decimal places.', { exact: true }).waitFor();
      await page.waitForFunction(() => document.activeElement?.id === 'dish-name');
      assert.equal(patches.length, patchesBefore);
      await dialog.getByLabel('Dish name', { exact: true }).fill('Fish thali special'); await dialog.getByLabel('Price in rupees', { exact: true }).fill('345.5');
      await dialog.getByRole('button', { name: 'Category: Thalis', exact: true }).click();
      await dialog.getByRole('button', { name: 'Snacks', exact: true }).click(); await focused('Category: Snacks');
      await button('Save changes').click();
      await text('Dish saved.').waitFor(); await focused('Edit Fish thali special');
      assert.deepEqual(patches.at(-1), { id: id('Fish thali special'), values: { diet: 'non_veg', name: 'Fish thali special', description: 'Neutral synthetic test description.', category_id: snacks, price_paise: 34550, available: true, is_demo: false, is_featured: true, sort_order: 3 } });
      await button('Edit Misal pav').click(); await focused('Edit dish');
      await page.getByRole('dialog').last().getByRole('switch', { name: feature, exact: true }).click(); await button('Save changes').click(); await text('Dish saved.').waitFor();
      assert.equal(patches.at(-1).values.is_featured, true); assert.equal(patches.at(-1).values.sort_order, dishes.find(row => row.name === 'Misal pav').sort_order, 'an edit keeps its position');

      // 8. Add dish: diet required, placed at the end of its category; then delete with confirmation.
      await button('Add dish').click(); await focused('Add dish');
      const add = page.getByRole('dialog').last();
      await add.getByText('Save the dish first, then open it again to add a photo.', { exact: true }).waitFor();
      await add.getByLabel('Dish name', { exact: true }).fill('Prawn thali'); await add.getByLabel('Price in rupees', { exact: true }).fill('410');
      await add.getByRole('button', { name: 'Category: not chosen', exact: true }).click(); await add.getByRole('button', { name: 'Thalis', exact: true }).click();
      await page.evaluate(() => {
        window.__ownerMenuEvents = [];
        for (const type of ['focusin', 'keydown', 'keyup']) document.addEventListener(type, event => {
          window.__ownerMenuEvents.push({ type, id: event.target.id, label: event.target.getAttribute('aria-label'), key: event.key, time: performance.now() });
          if (window.__ownerMenuEvents.length > 40) window.__ownerMenuEvents.shift();
        }, true);
      });
      try {
        await button('Save dish').click(); await add.getByText('Choose a diet classification.', { exact: true }).waitFor();
        await add.getByText('Check the highlighted fields above.', { exact: true }).waitFor(); // next to Save
        assert.equal(posts.length, 0);
        // Validation schedules focus asynchronously; observe it before moving focus ourselves.
        await focused('Vegetarian');
        await add.getByRole('button', { name: 'Contains egg', exact: true }).focus(); await page.keyboard.press('Space');
        await page.waitForFunction(() => document.getElementById('dish-diet-egg')?.getAttribute('aria-pressed') === 'true');
      } catch (error) {
        const trace = await page.evaluate(() => ({ active: document.activeElement?.id, events: window.__ownerMenuEvents }));
        throw new Error(`${slug}: diet keyboard validation failed; focus/key events: ${JSON.stringify(trace)}`, { cause: error });
      }
      await button('Save dish').click();
      await text('Dish added. Open it again to add a photo.').waitFor(); await focused('Add dish');
      assert.deepEqual(posts[0], { diet: 'egg', name: 'Prawn thali', description: '', category_id: thalis, price_paise: 41000, available: true, is_demo: false, is_featured: false, sort_order: 2, business_id: businessId });
      const prawn = id('Prawn thali');
      await button('Edit Prawn thali').click(); await focused('Edit dish');
      await button('Delete this dish').click(); await focused('Delete Prawn thali?');
      await button('Keep dish').click(); await focused('Delete this dish');
      addExtras(390); // shown by the reload that follows the delete
      await button('Delete this dish').click(); await button('Delete dish').click();
      await text('Prawn thali deleted.').waitFor(); await focused('Search dishes');
      assert.deepEqual(deletes, [prawn]);
      assert.equal(deleteAttempts.length, 1, 'only the dish in no offer was ever sent to the database');
      assert.equal(await button('Edit Prawn thali').count(), 0);
      console.log(`PASS ${slug} owner menu: edit/add validation, category picker, featured "${feature}", no sample switch, saved position and delete confirmation`);

      // 9. A dish that sits in an offer cannot be deleted (#182 slice D4b): say which offers, offer "Mark unavailable instead", never a raw error.
      // The copy the owner reads, written out here on purpose (not imported), so changing the product's wording fails this journey.
      const dishDeleteCopy = { title: "Can't delete this dish", markUnavailable: 'Mark unavailable instead', keep: 'Keep the dish' };
      const quote = name => `“${name}”`;
      const nameList = names => names.length > 3 ? `${names.slice(0, 3).map(quote).join(', ')} and ${names.length - 3} more` : names.length === 1 ? quote(names[0]) : `${names.slice(0, -1).map(quote).join(', ')} and ${quote(names.at(-1))}`;
      const inOfferNote = names => `In ${names.length === 1 ? 'offer' : 'offers'}: ${nameList(names)}`;
      const dishInOfferMessage = (names, unavailable = false) => `This dish is part of ${names.length ? `the ${names.length === 1 ? 'offer' : 'offers'} ${nameList(names)}` : 'an offer'}, so it can't be deleted. ${unavailable ? 'It is already marked unavailable, so customers cannot order it.' : 'You can mark it unavailable instead.'}`;
      const markedUnavailableNote = name => `${name} is now marked unavailable. It stays in its offers; customers cannot order it.`;
      const rgb = value => value.match(/[\d.]+/g).map(Number);
      const luminance = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      const contrastOf = async locator => {
        const { color, backdrop } = await locator.evaluate(el => { let node = el; while (node && getComputedStyle(node).backgroundColor === 'rgba(0, 0, 0, 0)') node = node.parentElement; return { color: getComputedStyle(el).color, backdrop: node ? getComputedStyle(node).backgroundColor : 'rgb(255, 255, 255)' }; });
        const [a, b] = [luminance(rgb(color)), luminance(rgb(backdrop))].sort((x, y) => y - x); return (a + 0.05) / (b + 0.05);
      };
      const fits = async width => {
        const overflow = await page.getByRole('dialog').last().evaluate((root, w) => [root, ...root.querySelectorAll('*')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > w + 0.5 || r.left < -0.5); }).map(el => `${el.tagName} ${el.textContent?.slice(0, 30)} ${Math.round(el.getBoundingClientRect().left)}..${Math.round(el.getBoundingClientRect().right)}`), width);
        assert.deepEqual(overflow, [], `nothing in the panel leaves a ${width}px screen`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `the page does not scroll sideways at ${width}px`);
      };
      const heading = () => page.getByRole('dialog').last().getByRole('heading', { name: dishDeleteCopy.title, exact: true });
      const openEditorFor = async name => { await button(`Edit ${name}`).click(); await focused('Edit dish'); };
      const closeEditorX = async () => { await page.getByRole('dialog').last().getByRole('button', { name: 'Close', exact: true }).click(); await page.getByRole('heading', { name: 'Edit dish', exact: true }).waitFor({ state: 'detached' }); };
      const ordersMessage = (unavailable = false) => `This dish is on past orders, so it can't be deleted. ${unavailable ? 'It is already marked unavailable, so customers cannot order it.' : 'You can mark it unavailable instead: customers can no longer order it, and your order history keeps it.'}`;
      const blockedPanel = async (name, offers, { unavailable = false, orders = false } = {}) => {
        await heading().waitFor(); await focused(dishDeleteCopy.title);
        const reason = page.getByRole('dialog').last().getByText(orders ? ordersMessage(unavailable) : dishInOfferMessage(offers, unavailable), { exact: true });
        await reason.waitFor(); assert.ok(!/23503|constraint|offer_dishes|order_items|foreign key|relation/i.test(await page.getByRole('dialog').last().innerText()), 'never a raw database error');
        assert.equal(await page.getByRole('dialog').last().getByText(name, { exact: true }).count(), 1, 'the panel names the dish');
        assert.equal(await button('Delete dish').count(), 0, 'a blocked dish offers no delete');
        const keep = button(dishDeleteCopy.keep), mark = button(dishDeleteCopy.markUnavailable);
        assert.equal(await mark.count(), unavailable ? 0 : 1); assert.equal(await keep.count(), 1);
        for (const control of unavailable ? [keep] : [keep, mark]) { const box = await control.boundingBox(); assert.ok(box.height >= 44 && box.width >= 44, 'buttons are at least 44px'); }
        for (const target of [reason, page.getByRole('dialog').last().getByText(name, { exact: true }), ...(unavailable ? [] : [mark.getByText(dishDeleteCopy.markUnavailable)]), keep.getByText(dishDeleteCopy.keep)]) assert.ok(await contrastOf(target) >= 4.5, 'text contrast is at least 4.5');
        return { reason, keep, mark };
      };
      const keepTheDish = async () => { await button(dishDeleteCopy.keep).click(); await heading().waitFor({ state: 'detached' }); await focused('Delete this dish'); };
      const markUnavailable = async name => {
        const patchesBefore = patches.length, deletesBefore = deletes.length;
        await button(dishDeleteCopy.markUnavailable).click();
        await page.getByRole('status').filter({ hasText: markedUnavailableNote(name) }).waitFor();
        assert.equal(patches.length, patchesBefore + 1, 'one save'); assert.equal(patches.at(-1).id, id(name)); assert.equal(patches.at(-1).values.available, false, 'saved as unavailable');
        assert.equal(patches.at(-1).values.name, name, 'the normal dish save, not a special write'); assert.equal(patchQueries.at(-1).available, 'eq.true', 'the save is conditional on the dish as opened (version check)');
        assert.equal(deletes.length, deletesBefore, 'no dish was deleted'); assert.equal(dishes.find(row => row.name === name).available, false);
        await focused(`Edit ${name}`);
        assert.equal(await toggle(name).isChecked(), false); assert.equal(await button(`Edit ${name}`).getByText('Currently unavailable').count(), 1, 'the list shows it as unavailable');
      };
      for (const width of widths) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 700 });
        const names = extraNames(width), tag = `${slug}-d4b-${width}`;
        await button(`Edit ${names.one}`).waitFor();
        // A dish in no offer deletes exactly as before.
        await openEditorFor(names.free);
        const freeId = id(names.free); await eventually(() => offerReads.includes(freeId));
        assert.equal(await page.getByText(/^In offers?: /).count(), 0, 'no offer note on a dish in no offer');
        await button('Delete this dish').click(); await focused(`Delete ${names.free}?`);
        assert.equal(await button(dishDeleteCopy.markUnavailable).count(), 0);
        if (width === 390) addExtras(320); // shown by the reload that follows this delete
        await button('Delete dish').click(); await text(`${names.free} deleted.`).waitFor(); await focused('Search dishes');
        assert.ok(deletes.includes(freeId), 'a dish in no offer is deleted as before'); assert.ok(!blockedDeletes.has(freeId));

        // One offer, known before the owner presses Delete: the note, then the blocked panel, with no delete sent.
        const attempts = deleteAttempts.length;
        await openEditorFor(names.one); await text(inOfferNote(['Lunch special'])).waitFor();
        assert.ok(await contrastOf(text(inOfferNote(['Lunch special']))) >= 4.5, 'the note is readable');
        await button('Delete this dish').click();
        let panel = await blockedPanel(names.one, ['Lunch special']); await fits(width);
        await page.screenshot({ path: `${shots}/${tag}-blocked-1-offer.png` });
        assert.equal(deleteAttempts.length, attempts, 'a known offer blocks the delete before the database is asked');
        await keepTheDish(); assert.equal(patches.filter(patch => patch.id === id(names.one)).length, 0, 'Keep the dish changes nothing'); assert.equal(dishes.find(row => row.name === names.one).available, true);
        await button('Delete this dish').click(); await blockedPanel(names.one, ['Lunch special']);
        await markUnavailable(names.one);

        // Many offers: three names, then "and 2 more", in the order the owner would read them.
        const sorted = [...manyOffers].sort((a, b) => a.localeCompare(b));
        await openEditorFor(names.many); await text(inOfferNote(sorted)).waitFor();
        await button('Delete this dish').click(); await blockedPanel(names.many, sorted); await fits(width);
        await text(dishInOfferMessage(sorted)).waitFor(); assert.ok(dishInOfferMessage(sorted).includes('and 2 more'));
        await page.screenshot({ path: `${shots}/${tag}-blocked-many-offers.png` });
        await keepTheDish(); await closeEditorX();

        // An 80-character dish name and a 40-character unbroken offer name stay inside the screen.
        await openEditorFor(names.long); await text(inOfferNote([longOffer])).waitFor(); await fits(width);
        await page.getByRole('dialog').last().getByRole('button', { name: 'Delete this dish', exact: true }).scrollIntoViewIfNeeded();
        const [noteBox, switchBox, deleteBox] = await Promise.all([text(inOfferNote([longOffer])).boundingBox(), page.getByRole('dialog').last().getByRole('switch', { name: feature, exact: true }).boundingBox(), page.getByRole('dialog').last().getByRole('button', { name: 'Delete this dish', exact: true }).boundingBox()]);
        assert.ok(noteBox.y >= switchBox.y + switchBox.height && noteBox.y + noteBox.height <= deleteBox.y + 1, 'the note sits between the toggles and Delete this dish');
        await page.screenshot({ path: `${shots}/${tag}-editor-note-long.png` });
        await button('Delete this dish').click(); await blockedPanel(names.long, [longOffer]); await fits(width);
        await page.screenshot({ path: `${shots}/${tag}-blocked-long-names.png` });
        await keepTheDish(); await closeEditorX();

        // The race: the editor knew of no offer, then the server refuses. The error alone explains it, naming the offers; Delete dish was a real request.
        const raceId = id(names.race), raceOffers = ['Lunch special', 'Weekend thali'];
        await openEditorFor(names.race); await eventually(() => offerReads.includes(raceId));
        assert.equal(await page.getByText(/^In offers?: /).count(), 0, 'nothing known yet');
        await button('Delete this dish').click(); await focused(`Delete ${names.race}?`);
        await button('Delete dish').click();
        await eventually(() => deleteAttempts.includes(raceId)); assert.ok(!deletes.includes(raceId), 'the database kept the dish');
        await blockedPanel(names.race, raceOffers); await fits(width);
        await page.screenshot({ path: `${shots}/${tag}-blocked-race.png` });
        await keepTheDish(); await text(inOfferNote(raceOffers)).waitFor(); // learned from the refusal
        await button('Delete this dish').click(); await blockedPanel(names.race, raceOffers);
        await markUnavailable(names.race);

        // The race when the offers' names cannot be read: still blocked, still a way out, "an offer".
        const unknownId = id(names.unknown);
        await openEditorFor(names.unknown); await eventually(() => offerReads.includes(unknownId));
        await button('Delete this dish').click(); await focused(`Delete ${names.unknown}?`); await button('Delete dish').click();
        await blockedPanel(names.unknown, []); await fits(width);
        assert.equal(await page.getByRole('dialog').last().getByText(dishInOfferMessage([]), { exact: true }).count(), 1);
        assert.equal(await page.getByText(/^In offers?: /).count(), 0, 'no names to show');
        await keepTheDish(); await closeEditorX();
        assert.ok(!deletes.includes(unknownId));

        // Past orders keep the dish (80-character name): learned from the refusal alone, no offers involved, the same panel and the same way out.
        const ordersId = id(names.orders);
        await openEditorFor(names.orders); await eventually(() => offerReads.includes(ordersId));
        assert.equal(await page.getByText(/^In offers?: /).count(), 0, 'nothing is read about orders beforehand');
        await button('Delete this dish').click(); await focused(`Delete ${names.orders}?`); await button('Delete dish').click();
        await eventually(() => deleteAttempts.includes(ordersId)); assert.ok(!deletes.includes(ordersId), 'the database kept the dish');
        await blockedPanel(names.orders, [], { orders: true }); await fits(width);
        await page.screenshot({ path: `${shots}/${tag}-blocked-orders.png` });
        const attemptsOrders = deleteAttempts.length;
        await keepTheDish(); assert.equal(patches.filter(patch => patch.id === ordersId).length, 0, 'Keep the dish changes nothing');
        await button('Delete this dish').click(); await blockedPanel(names.orders, [], { orders: true });
        assert.equal(deleteAttempts.length, attemptsOrders, 'once refused, the editor does not ask the database again');
        await markUnavailable(names.orders);

        // On past orders and in offers: the offers are the reason given, with their names, whichever table the database names first.
        const bothId = id(names.both), bothOffers = ['Lunch special', 'Weekend thali'];
        await openEditorFor(names.both); await eventually(() => offerReads.includes(bothId));
        await button('Delete this dish').click(); await focused(`Delete ${names.both}?`); await button('Delete dish').click();
        await blockedPanel(names.both, bothOffers); await fits(width);
        assert.equal(await page.getByText('This dish is on past orders', { exact: false }).count(), 0, 'only the offers are given as the reason');
        await keepTheDish(); await closeEditorX();
        assert.ok(!deletes.includes(bothId));

        if (width === 390) {
          // Already unavailable: the reason is given, with nothing to offer but Keep.
          await openEditorFor(names.off); await text(inOfferNote(['Lunch special'])).waitFor();
          await button('Delete this dish').click(); await blockedPanel(names.off, ['Lunch special'], { unavailable: true });
          await keepTheDish(); await closeEditorX();
          // Marking fails: the panel gets out of the way and the error sits beside Save; nothing was deleted and the dish is unchanged.
          await openEditorFor(names.fail); await text(inOfferNote(['Lunch special'])).waitFor();
          await button('Delete this dish').click(); await blockedPanel(names.fail, ['Lunch special']);
          failPatch = true; const before = patches.length; await button(dishDeleteCopy.markUnavailable).click();
          await heading().waitFor({ state: 'detached' }); await text('Could not save dish').waitFor(); await focused('Delete this dish');
          assert.equal(patches.length, before + 1); assert.equal(dishes.find(row => row.name === names.fail).available, true); assert.ok(!deletes.includes(id(names.fail)));
          await closeEditorX();
          // Unsaved edits are saved together with the switch, and the panel says so.
          await openEditorFor(names.dirty); await text(inOfferNote(['Weekend thali'])).waitFor();
          await page.getByRole('dialog').last().getByLabel('Description (optional)', { exact: true }).fill('Changed before deleting.');
          await button('Delete this dish').click(); await blockedPanel(names.dirty, ['Weekend thali']);
          await text('Your other changes on this form are saved too.').waitFor();
          await markUnavailable(names.dirty); assert.equal(patches.at(-1).values.description, 'Changed before deleting.');
          // On past orders and already unavailable: the reason, with nothing to offer but Keep.
          await openEditorFor(names.ordersOff); await button('Delete this dish').click(); await focused(`Delete ${names.ordersOff}?`); await button('Delete dish').click();
          await blockedPanel(names.ordersOff, [], { orders: true, unavailable: true }); await keepTheDish(); await closeEditorX();
          // A refusal that is not about offers or orders is still the plain error in the confirm panel, not the blocked panel.
          await openEditorFor(names.other); await button('Delete this dish').click(); await focused(`Delete ${names.other}?`); await button('Delete dish').click();
          await text('Could not delete dish').waitFor(); assert.equal(await heading().count(), 0); assert.equal(await button(dishDeleteCopy.markUnavailable).count(), 0);
          await button('Keep dish').click(); await closeEditorX();
        }
        console.log(`PASS ${slug} owner menu at ${width}px: a dish in an offer cannot be deleted; offers named (1, many, long, race, unknown), past orders, "${dishDeleteCopy.markUnavailable}" saves it unavailable, "${dishDeleteCopy.keep}" changes nothing`);
      }
      // A category that still has dishes cannot be deleted (empty-only), so no dish in an offer can be orphaned that way either.
      await button('Manage categories').click(); await focused('Categories');
      assert.equal(await button('Delete category Snacks').isDisabled(), true, 'Snacks still has dishes'); assert.equal(await button('Delete category Thalis').isDisabled(), true);
      await button('Done').click(); await focused('Manage categories');
      assert.equal(deleteAttempts.filter(attempt => blockedDeletes.has(attempt)).length > 0, true);
      assert.deepEqual(deletes.filter(attempt => blockedDeletes.has(attempt) || ordersBlocked.has(attempt) || otherBlocked.has(attempt)), [], 'no dish that sits in an offer or is on past orders was ever deleted');
      assert.deepEqual(errors, []); assert.deepEqual(external, []);
    } finally { await context.close(); await owner.close(); }
  }
} finally { await browser?.close(); }
async function eventually(check) {
  for (let i = 0; i < 1200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); } // up to 30 s: a loaded runner answers the editor's three pre-check reads late
  assert.fail('Condition did not become true');
}
