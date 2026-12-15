import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';

// #182 slice B: the owners' Offers screens, through each built brand's real admin export. Installed SDK, synthetic HTTP only
// (a small stateful stand-in for the offers and offer_redemptions tables); the realtime socket is answered with empty joins.
const api = 'https://market-fixture.supabase.co';
const shots = process.env.W182B_SHOTS || 'dist/browser';
const visible = locator => locator.filter({ visible: true });
const owner = { id: '18200000-0000-4000-8000-0000000000a1', email: 'owner@example.test', aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const session = user => ({ access_token: `${part({ alg: 'HS256' })}.${part({ sub: user.id, aud: 'authenticated', role: 'authenticated', session_id: user.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: user.id, expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user });
const actor = request => { try { return JSON.parse(Buffer.from(request.headers().authorization.replace('Bearer ', '').split('.')[1], 'base64url').toString()).sub; } catch { return null; } };
const lockedText = 'Terms are locked once an offer has been used. End it and create a new one to change them.';
const termColumns = ['kind', 'value', 'max_discount_paise', 'min_order_paise', 'apply_mode', 'code', 'first_order_only', 'per_customer_limit', 'total_limit', 'starts_at', 'window_from', 'window_to', 'window_days'];
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir(shots, { recursive: true });
const errors = [];
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const admin = await serveWeb(`apps/${slug}-admin/dist/web`);
    const name = brand ? 'Kokani Dine Inn' : 'Ammu Sammu', businessId = `18200000-0000-4000-8000-00000000000${brand + 1}`;
    const business = { id: businessId, slug, name, delivery_fee_paise: 3000, min_order_paise: 15000, is_demo: false, ordering_enabled: true, accepting_orders: true, contact_phone: '+919820044556', whatsapp_phone: '+919820044556', settings_version: 3, order_prefix: brand ? 'KDI' : 'AMS', service_area_source: 'owner survey', service_area_version: 'radius-2500m', service_area_verified_at: '2026-11-10T00:00:00Z' };
    let counter = 0;
    const idFor = () => `18200000-0000-4000-b000-${String(++counter).padStart(12, '0')}`;
    const make = over => ({ id: idFor(), business_id: businessId, name: 'Offer', kind: 'percent', value: 10, max_discount_paise: null, min_order_paise: 0, apply_mode: 'automatic', code: null, first_order_only: false, per_customer_limit: null, total_limit: null, starts_at: null, ends_at: null,
      window_from: null, window_to: null, window_days: null, paused: false, created_at: '2026-11-01T10:00:00+00:00', version: 1, offer_dishes: [], ...over });
    const db = [], redemptions = [], dayOrders = [], log = { posts: [], patches: [], deletes: 0, listReads: 0, dishSaves: [] };
    // The menu behind the dish offers (#182 D4a). `gone` and `price_paise` are changed by the journey to model a menu that moved under an open form.
    const dishId = n => `18200000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
    const longDish = 'Royal Hyderabadi dum biryani with saffron raita, boiled eggs, mirchi salan and gulab jamun'.slice(0, 80);
    const menuRow = (n, name, price, category, order, over = {}) => ({ id: dishId(n), name, description: 'Synthetic fixture', category_id: `18200000-0000-4000-8000-0000000002${String(order).padStart(2, '0')}`, menu_categories: { name: category, sort_order: order }, price_paise: price, available: true, is_demo: false, is_featured: false, sort_order: n, image_url: null, ...over });
    let menuFail = false, dishFail = null; // dishFail: 'server' answers the next save_offer_dishes with a 500, 'stale' with a version conflict
    const menuRows = [menuRow(1, 'Butter chicken', 25000, 'Mains', 1), menuRow(2, 'Dal fry', 15000, 'Mains', 1), menuRow(3, 'Gulab jamun', 8000, 'Sweets', 0), menuRow(4, 'Paneer tikka', 18000, 'Mains', 1, { available: false }), menuRow(5, longDish, 30000, 'Mains', 1)];
    let failList = true, failUsage = false;
    const open = async (viewport = { width: 390, height: 844 }, timezoneId = undefined) => {
      const context = await browser.newContext({ viewport, serviceWorkers: 'block', ...(timezoneId ? { timezoneId } : {}) });
      await context.addInitScript(({ slug, value }) => { localStorage.setItem(`market:https%3A%2F%2Fmarket-fixture.supabase.co:${slug}:admin`, JSON.stringify(value)); }, { slug, value: session(owner) });
      await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
        const data = JSON.parse(String(message)), array = Array.isArray(data);
        const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
        if (!['phx_join', 'heartbeat', 'phx_leave'].includes(event)) return;
        const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 })) } };
        socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
      }));
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname, q = url.searchParams, who = actor(request), method = request.method();
        if (url.origin === admin.url) return route.fallback();
        assert.equal(url.origin, api, 'no unconfigured third-party requests');
        const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        const fail = (code, message, status, details = null) => json({ code, message, details, hint: null }, status);
        if (path === '/auth/v1/token') return json(session(owner));
        if (path === '/auth/v1/user') return json(owner);
        if (path === '/rest/v1/businesses') return json(business);
        if (path === '/rest/v1/business_memberships') return json(who === owner.id ? { role: 'admin' } : null);
        if (path === '/rest/v1/menu_categories') return json([]);
        if (path === '/rest/v1/menu_items') return menuFail ? fail('XX000', 'menu unavailable', 500) : json(menuRows.filter(row => !row.gone));
        if (path === '/rest/v1/rpc/save_offer_dishes') {
          assert.equal(who, owner.id, 'only the owner saves dishes');
          const body = request.postDataJSON(); log.dishSaves.push(body);
          const found = db.find(o => o.id === body.p_offer_id && o.business_id === businessId);
          if (!found) return fail('42501', 'offer unavailable', 403);
          if (dishFail) { const kind = dishFail; dishFail = null; return kind === 'stale' ? fail('40001', 'offer changed; refresh before saving', 409) : fail('XX000', 'database unavailable', 500); }
          if (redemptions.some(r => r.offer_id === found.id)) return fail('PT409', 'offer terms are locked once it has been used', 409, 'OFFER_LOCKED');
          if (found.version !== body.p_expected_version) return fail('40001', 'offer changed; refresh before saving', 409);
          // What the SQL checks before it looks at any dish: the kind, 1 to 50 dishes, no repeats.
          if (found.kind !== 'dish_price') return fail('22023', 'only a dish offer has dishes', 400, 'NOT_DISH_OFFER');
          if (!Array.isArray(body.p_dishes) || body.p_dishes.length < 1 || body.p_dishes.length > 50) return fail('22023', 'choose between 1 and 50 dishes', 400, 'DISH_COUNT');
          if (new Set(body.p_dishes.map(d => d.menu_item_id)).size !== body.p_dishes.length) return fail('22023', 'duplicate dish', 400, 'DISH_DUPLICATE');
          for (const d of body.p_dishes) {
            const menu = menuRows.find(row => row.id === d.menu_item_id && !row.gone);
            if (!menu) return fail('22023', 'dish unavailable', 400, 'DISH_NOT_FOUND');
            if (d.special_price_paise >= menu.price_paise) return fail('22023', 'a special price must be below the menu price', 400, 'PRICE_NOT_BELOW_MENU');
          }
          found.offer_dishes = body.p_dishes.map(d => ({ ...d })); found.version++;
          return json({ offer_id: found.id, version: found.version, dishes: found.offer_dishes });
        }
        if (path === '/rest/v1/orders') {
          if (q.get('or') !== '(offer_id.not.is.null,dish_discount_paise.gt.0)') return json([]);
          // The Today card's read: this restaurant's non-cancelled orders that used an offer, inside one India-time day.
          assert.equal(q.get('business_id'), `eq.${businessId}`); assert.equal(q.get('status'), 'neq.cancelled');
          const [from, to] = q.getAll('created_at').map(value => value.replace(/^(gte|lt)\./, '')), after = q.get('id')?.replace('gt.', '');
          return json(dayOrders.filter(o => o.status !== 'cancelled' && o.created_at >= from && o.created_at < to && (!after || o.id > after)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, Number(q.get('limit'))));
        }
        if (path === '/rest/v1/rpc/daily_summary') { const date = request.postDataJSON().p_date ?? new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); return json({ date, collected_paise: 0, delivered_count: 0, outstanding_paise: 0, outstanding_count: 0, placed_count: 0, cancelled_count: 0, top_dishes: [] }); }
        if (path === '/rest/v1/rpc/offer_usage_stats') {
          if (failUsage) return fail('XX000', 'usage view unavailable', 500);
          const { p_business_id: business, p_offer_id: offer } = request.postDataJSON();
          assert.equal(business, businessId);
          // Mirrors the SQL aggregate (#186): one row per redeemed offer; cancelled orders give the use back but still lock the terms.
          const rows = new Map();
          for (const r of redemptions.filter(r => !offer || r.offer_id === offer)) {
            const row = rows.get(r.offer_id) ?? { offer_id: r.offer_id, uses: 0, discount_given_paise: 0, any_redemption: true };
            if (r.status !== 'cancelled') { row.uses++; row.discount_given_paise += r.discount; }
            rows.set(r.offer_id, row);
          }
          return json([...rows.values()]);
        }
        if (path === '/rest/v1/offers') {
          assert.equal(who, owner.id, 'only the owner reaches offers');
          if (method === 'DELETE') { log.deletes++; return fail('42501', 'permission denied for table offers', 403); }
          if (method === 'GET') {
            if (q.get('select') === 'id') { const found = db.find(o => o.id === q.get('id').replace('eq.', '')); return json(found ? { id: found.id } : null); }
            assert.equal(q.get('business_id'), `eq.${businessId}`);
            if (q.has('id')) return json(db.filter(o => o.id === q.get('id').replace('eq.', '')));
            log.listReads++;
            if (failList) { failList = false; return fail('XX000', 'database unavailable', 500); }
            return json([...db].sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)));
          }
          // The app derives Ended from its own page clock. A fake page clock (BROWSER_CLOCK_OFFSET_DAYS, #134) can trail this process by a few hundred ms under load, so the server's "now" is stamped 2 s back.
          const serverNow = () => new Date(Date.now() - 2000).toISOString();
          const body = request.postDataJSON(), live = code => code && db.some(o => o.code === code && (!o.ends_at || Date.parse(o.ends_at) > Date.now()));
          if (method === 'POST') {
            log.posts.push(body);
            if (live(body.code)) return fail('23505', 'code is already in use by another active or scheduled offer', 409);
            const row = make({ ...body, created_at: new Date().toISOString() }); db.push(row); return json(row, 201);
          }
          assert.equal(method, 'PATCH');
          log.patches.push({ query: Object.fromEntries(q), body });
          const found = db.find(o => o.id === q.get('id')?.replace('eq.', '') && o.business_id === q.get('business_id')?.replace('eq.', ''));
          if (!found || found.version !== Number(q.get('version')?.replace('eq.', ''))) return json([]);
          if (redemptions.some(r => r.offer_id === found.id) && termColumns.some(key => key in body && JSON.stringify(body[key]) !== JSON.stringify(found[key]))) return fail('PT409', 'offer terms are locked once it has been used', 409, 'OFFER_LOCKED');
          for (const [key, value] of Object.entries(body)) found[key] = value === 'now' ? serverNow() : value;
          found.version++; return json([found]);
        }
        throw new Error(`Unexpected fixture request ${method} ${path}`);
      });
      const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
      await page.goto(admin.url, { waitUntil: 'networkidle' });
      return { context, page };
    };
    const { context, page } = await open();
    try {
      const button = label => visible(page.getByRole('button', { name: label, exact: true }));
      const input = label => visible(page.getByLabel(label, { exact: true }));
      const text = label => visible(page.getByText(label, { exact: true }));
      const row = pattern => visible(page.getByRole('button', { name: pattern }));
      // Let the panel's fade finish so the screenshot is of the settled screen.
      const shot = async file => { await page.waitForTimeout(400); await page.screenshot({ path: `${shots}/${slug}-offers-${file}.png` }); };
      const gone = async locator => { await locator.first().waitFor({ state: 'hidden' }); };
      const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, 'no horizontal overflow');
      const targets = async () => {
        const small = await page.evaluate(() => [...document.querySelectorAll('[role=button], [role=radio], [role=checkbox], [role=switch], input, textarea')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; })
          .map(el => { const r = el.getBoundingClientRect(); return { label: el.getAttribute('aria-label') || el.textContent, w: Math.round(r.width), h: Math.round(r.height) }; }).filter(item => item.w < 44 || item.h < 44));
        assert.deepEqual(small, [], 'every control is at least 44px');
      };
      const openOffers = async () => { await button('Settings').click(); await button('Offers').click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor(); };
      const primary = brand ? 'rgb(22, 92, 84)' : 'rgb(168, 62, 50)';

      // ---- Error state with retry, then the empty state ----
      await openOffers();
      await text("Couldn't load offers").waitFor(); await text('Check your connection and try again.').waitFor();
      assert.equal(await visible(page.getByText(/database unavailable|Could not load/)).count(), 0, 'raw server text is never shown');
      await shot('error-390'); await noOverflow();
      await button('Try again').click(); await text('No offers yet').waitFor(); await button('Create an offer').waitFor();
      await shot('empty-390'); await noOverflow();
      assert.equal(await button('New offer').evaluate(el => getComputedStyle(el).backgroundColor), primary, 'the primary action uses the brand token');

      // ---- Create a percent offer: validation errors first, then a valid one ----
      await button('New offer').click(); await visible(page.getByRole('heading', { name: 'New offer' })).waitFor();
      await eventually(async () => await page.evaluate(() => document.activeElement?.tagName === 'H1')); // the panel has finished opening and moved focus to its heading
      await targets(); await noOverflow(); await shot('form-new-390');
      await input('Offer name').fill('ab'); await input('Discount percent').fill('95'); await input('Maximum discount (optional)').fill('5000'); await input('Minimum order (optional)').fill('20000');
      await input('Uses per customer (optional)').fill('0'); await input('Total uses (optional)').fill('100001'); await input('Starts (optional)').fill('2099-12-02T10:00'); await input('Ends (optional)').fill('2099-12-01T10:00');
      await button('Create offer').click();
      for (const message of ['Enter a name of 3 to 40 characters.', 'Enter a whole percent from 1 to 90.', 'Enter an amount from ₹1 to ₹1,000, or leave it empty.', 'Enter an amount from ₹0 to ₹10,000, or leave it empty.', 'Enter a number from 1 to 99, or leave it empty.', 'Enter a number from 1 to 100,000, or leave it empty.']) await text(message).waitFor();
      await text('The end must be after the start.').waitFor(); await text('Check the highlighted fields above.').waitFor();
      assert.equal(log.posts.length, 0, 'nothing is sent while any field is invalid');
      await eventually(async () => await page.evaluate(() => document.activeElement?.getAttribute('aria-label')) === 'Offer name'); // focus goes to the first invalid field
      for (const label of ['Offer name', 'Discount percent', 'Maximum discount (optional)', 'Minimum order (optional)', 'Uses per customer (optional)', 'Total uses (optional)', 'Ends (optional)']) {
        const field = input(label); assert.equal(await field.getAttribute('aria-invalid'), 'true', label);
        assert.match(await page.evaluate(ids => ids.split(' ').map(id => document.getElementById(id)?.textContent ?? '').join(' '), await field.getAttribute('aria-describedby')), /\w/, `${label}: the error is linked by id`);
      }
      await shot('form-errors-390');
      await input('Offer name').fill('Weekend 20'); await input('Discount percent').fill('20'); await input('Maximum discount (optional)').fill('100'); await input('Minimum order (optional)').fill('300');
      await input('Uses per customer (optional)').fill(''); await input('Total uses (optional)').fill(''); await input('Starts (optional)').fill(''); await input('Ends (optional)').fill('');
      assert.equal(await text('Enter a name of 3 to 40 characters.').count(), 0, 'a corrected field clears its error');
      // An end date that has already passed would save a dead offer: blocked, nothing sent.
      await input('Ends (optional)').fill('2020-01-01T00:00'); await button('Create offer').click(); await text('End must be in the future.').waitFor(); assert.equal(log.posts.length, 0);
      await input('Ends (optional)').fill('');
      await button('Create offer').click(); await text('Offer created.').waitFor();
      assert.deepEqual(log.posts, [{ business_id: businessId, name: 'Weekend 20', kind: 'percent', value: 20, max_discount_paise: 10000, min_order_paise: 30000, apply_mode: 'automatic', code: null, first_order_only: false, per_customer_limit: null, total_limit: null, starts_at: null, ends_at: null, window_from: null, window_to: null, window_days: null, paused: false }]);
      const weekend = row(/^Weekend 20, Active, 20% off up to ₹100, Automatic, 0 uses · ₹0 given$/); await weekend.waitFor();
      await visible(page.getByText(/20% off up to ₹100 · Automatic\s+0 uses · ₹0 given/)).waitFor(); await text('Active').first().waitFor(); await shot('list-created-390');

      // ---- Create a code offer: a duplicate code is refused on the field, then a unique one works ----
      db.push(make({ name: 'Existing code', kind: 'flat', value: 2500, apply_mode: 'code', code: 'SAVE50', created_at: '2026-11-02T10:00:00+00:00' }));
      db.push(make({ name: 'Future fest', kind: 'free_delivery', value: null, starts_at: '2099-01-01T00:00:00+00:00', created_at: '2026-11-03T10:00:00+00:00' }));
      await button('New offer').click(); await visible(page.getByRole('heading', { name: 'New offer' })).waitFor();
      await input('Offer name').fill('Dinner code'); await visible(page.getByRole('radio', { name: 'Flat ₹ off', exact: true })).click();
      assert.equal(await input('Maximum discount (optional)').count(), 0, 'max discount is for percent offers only');
      await input('Discount amount').fill('50'); await visible(page.getByRole('radio', { name: 'With a code', exact: true })).click();
      await input('Offer code').fill('save50');
      await visible(page.getByRole('switch', { name: 'First order only', exact: true })).click();
      await input('Uses per customer (optional)').fill('1'); await input('Total uses (optional)').fill('100');
      await input('Starts (optional)').fill('2099-12-01T18:00'); await input('Ends (optional)').fill('2100-01-31T23:59');
      await visible(page.getByRole('switch', { name: 'Happy hour window', exact: true })).click();
      await visible(page.getByRole('button', { name: 'Saturday', exact: true })).click(); await visible(page.getByRole('button', { name: 'Sunday', exact: true })).click();
      await targets(); await shot('form-code-390');
      await button('Create offer').click();
      await text('Another active or scheduled offer already uses this code.').waitFor();
      assert.equal(log.posts.length, 2); assert.equal(log.posts[1].code, 'SAVE50', 'the code is sent upper case');
      assert.equal(await input('Offer code').getAttribute('aria-invalid'), 'true'); assert.equal(await input('Offer name').inputValue(), 'Dinner code', 'the form is kept');
      await shot('form-duplicate-code-390');
      await input('Offer code').fill('dinner50'); await button('Create offer').click(); await text('Offer created.').waitFor();
      assert.deepEqual(log.posts[2], { business_id: businessId, name: 'Dinner code', kind: 'flat', value: 5000, max_discount_paise: null, min_order_paise: 0, apply_mode: 'code', code: 'DINNER50', first_order_only: true, per_customer_limit: 1, total_limit: 100,
        starts_at: '2099-12-01T12:30:00.000Z', ends_at: '2100-01-31T18:29:00.000Z', window_from: '15:00', window_to: '18:00', window_days: [1, 2, 3, 4, 5], paused: false });
      await row(/^Dinner code, Scheduled, ₹50 off, Code DINNER50, 0 uses · ₹0 given$/).waitFor(); await row(/^Future fest, Scheduled, Free delivery, Automatic/).waitFor();
      await text('Active and scheduled').waitFor();

      // ---- Pause, resume and end (with a confirmation sheet) ----
      await weekend.click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await shot('form-edit-390');
      await button('Pause offer').click(); await text('Offer paused.').waitFor();
      await row(/^Weekend 20, Paused/).waitFor(); await text('Paused').first().waitFor(); await shot('list-paused-390');
      const groupTitles = await page.evaluate(() => [...document.querySelectorAll('[role=heading][aria-level="2"]')].map(el => el.textContent));
      assert.deepEqual(groupTitles.filter(t => ['Active and scheduled', 'Paused', 'Ended'].includes(t)), ['Active and scheduled', 'Paused'], 'paused offers sit after the running ones');
      await row(/^Weekend 20, Paused/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor();
      assert.equal(await button('Pause offer').count(), 0); await button('Resume offer').click(); await text('Offer resumed.').waitFor(); await row(/^Weekend 20, Active/).waitFor();
      await row(/^Weekend 20, Active/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor();
      await button('End offer').click(); await visible(page.getByRole('heading', { name: 'End Weekend 20?' })).waitFor(); await shot('end-sheet-390');
      const patchesBefore = log.patches.length;
      await button('Keep offer').click(); await gone(page.getByRole('heading', { name: 'End Weekend 20?' })); assert.equal(log.patches.length, patchesBefore, 'keeping the offer sends nothing');
      await button('End offer').click(); await button('End offer now').click(); await text('Offer ended.').waitFor();
      await row(/^Weekend 20, Ended/).waitFor(); await text('Ended').first().waitFor(); await shot('list-ended-390');
      assert.deepEqual(log.patches.map(p => [p.body, p.query.version]), [[{ paused: true }, 'eq.1'], [{ paused: false }, 'eq.2'], [{ ends_at: 'now' }, 'eq.3']], 'one statement each, guarded by the loaded version');
      assert.ok(log.patches.every(p => /^eq\.18200000-/.test(p.query.id)), 'each statement names exactly one offer');
      await row(/^Weekend 20, Ended/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor();
      for (const label of ['Pause offer', 'Resume offer', 'End offer']) assert.equal(await button(label).count(), 0, `an ended offer cannot be ${label}`);
      // An ended offer is view only: its end date cannot quietly bring it back.
      await text('This offer has ended. Create a new one to run it again.').waitFor();
      assert.equal(await visible(page.getByRole('textbox')).count(), 0, 'no editable fields'); assert.equal(await visible(page.getByRole('radio')).count(), 0); assert.equal(await visible(page.getByRole('switch')).count(), 0);
      assert.equal(await button('Save changes').isDisabled(), true); await text('Weekend 20').first().waitFor();
      const patchesAtEnded = log.patches.length; await button('Save changes').click({ force: true, timeout: 1000 }).catch(() => {}); assert.equal(log.patches.length, patchesAtEnded, 'nothing can be sent'); await shot('form-ended-390');
      await button('Back').click(); await gone(page.getByRole('heading', { name: 'Edit offer' }));

      // ---- A used offer: terms are read-only, only the name and end date change ----
      const used = make({ name: 'Used deal', value: 10, min_order_paise: 20000, first_order_only: true, per_customer_limit: 2, total_limit: 50, apply_mode: 'code', code: 'USED10', created_at: '2026-11-04T10:00:00+00:00', window_from: '18:00:00', window_to: '22:30:00', window_days: [1, 3, 5] });
      db.push(used);
      redemptions.push({ id: 'r1', offer_id: used.id, status: 'delivered', discount: 2000 }, { id: 'r2', offer_id: used.id, status: 'placed', discount: 2000 }, { id: 'r3', offer_id: used.id, status: 'cancelled', discount: 9000 });
      await button('Back to Settings').click(); await button('Offers').click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor();
      await row(/^Used deal, Active, 10% off, Code USED10, 2 uses · ₹40 given$/).waitFor();
      await visible(page.getByText(/10% off · Code USED10\s+2 uses · ₹40 given/)).waitFor(); // the cancelled order gave its use and its amount back
      await row(/^Used deal, Active/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor();
      await text(lockedText).waitFor();
      for (const label of ['Discount percent', 'Offer code', 'Minimum order (optional)', 'Starts (optional)', 'Total uses (optional)']) assert.equal(await input(label).count(), 0, `${label} is not editable on a used offer`);
      assert.equal(await visible(page.getByRole('radio')).count(), 0); assert.equal(await visible(page.getByRole('switch')).count(), 0);
      for (const label of ['10% off', '₹200', 'Code USED10', 'Yes', '6:00 pm to 10:30 pm, Mon, Wed, Fri']) await text(label).first().waitFor();
      assert.equal(await visible(page.getByRole('textbox')).count(), 2, 'only the name and the end date are editable');
      await input('Offer name').waitFor(); await input('Ends (optional)').waitFor(); await button('Pause offer').waitFor(); await targets(); await shot('form-locked-390');
      const patchesBeforePast = log.patches.length; await input('Ends (optional)').fill('2020-01-01T00:00'); await button('Save changes').click(); await text('End must be in the future.').waitFor(); assert.equal(log.patches.length, patchesBeforePast, 'ending is the End action\'s job');
      await input('Offer name').fill('Used deal 2'); await input('Ends (optional)').fill('2100-01-01T00:00'); await button('Save changes').click(); await text('Offer saved.').waitFor();
      const lockedPatch = log.patches.at(-1);
      assert.deepEqual(lockedPatch.body, { name: 'Used deal 2', ends_at: '2099-12-31T18:30:00.000Z' }, 'only the name and end date are sent'); assert.deepEqual(Object.keys(lockedPatch.body).filter(key => termColumns.includes(key)), []);

      // ---- Another owner changed it first: stale, nothing overwritten, Reload shows the latest ----
      await row(/^Used deal 2, Active/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor();
      Object.assign(used, { name: 'Used deal remote', version: used.version + 1 });
      await input('Offer name').fill('Used deal local'); await button('Save changes').click();
      await text('Another owner changed this offer. Reload to see the latest.').waitFor();
      assert.equal(log.patches.at(-1).query.version, `eq.${used.version - 1}`, 'the stale version is what was sent'); assert.equal(used.name, 'Used deal remote', 'nothing was overwritten');
      assert.equal(await button('Save changes').isDisabled(), true, 'a stale form cannot be saved over the newer values'); await shot('form-stale-390');
      await button('Reload offer').click(); await text('Another owner changed this offer. Reload to see the latest.').waitFor({ state: 'hidden' });
      await eventually(async () => await input('Offer name').inputValue() === 'Used deal remote');
      await input('Offer name').fill('Used deal final'); await button('Save changes').click(); await text('Offer saved.').waitFor(); assert.equal(used.name, 'Used deal final');

      // ---- The offer is used while the owner is editing its terms: refused as locked, then shown locked ----
      const race = make({ name: 'Race deal', value: 15, created_at: '2026-11-05T10:00:00+00:00' }); db.push(race);
      await row(/^Weekend 20, Ended/).waitFor().catch(() => {}); await button('Back to Settings').click(); await button('Offers').click();
      await row(/^Race deal, Active/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor();
      assert.equal(await text(lockedText).count(), 0, 'an unused offer is editable');
      redemptions.push({ id: 'r4', offer_id: race.id, status: 'delivered', discount: 1500 });
      await input('Discount percent').fill('25'); await button('Save changes').click();
      await text(lockedText).waitFor(); assert.equal(race.value, 15); assert.equal(await button('Save changes').isDisabled(), true);
      await button('Reload offer').click(); await eventually(async () => await input('Discount percent').count() === 0);
      await text(lockedText).waitFor(); assert.equal(await text(lockedText).count(), 1, 'the banner is replaced by the locked terms');
      await button('Back').click(); await gone(page.getByRole('heading', { name: 'Edit offer' }));

      // ---- Usage cannot be read: the offers still list, and pause, resume and end keep working ----
      await button('Back to Settings').click(); failUsage = true; await button('Offers').click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor();
      await text("Usage couldn't be loaded, so counts are hidden. You can still pause, resume and end offers.").waitFor(); await button('Reload usage').waitFor();
      await row(/^Race deal, Active, 15% off, Automatic, Usage unavailable$/).waitFor(); await row(/^Used deal final, Active, 10% off, Code USED10, Usage unavailable$/).waitFor();
      assert.equal(await visible(page.getByText(/\d+ uses? · /)).count(), 0, 'no invented counts'); await shot('list-usage-unavailable-390');
      await row(/^Race deal, Active/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor();
      assert.equal(await text(lockedText).count(), 0, 'with usage unknown the terms are editable and the database decides');
      await button('Pause offer').click(); await text('Offer paused.').waitFor(); await row(/^Race deal, Paused, 15% off, Automatic, Usage unavailable$/).click();
      await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await button('Resume offer').click(); await text('Offer resumed.').waitFor();
      await row(/^Race deal, Active/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await input('Discount percent').fill('25'); await button('Save changes').click();
      await text(lockedText).waitFor(); assert.equal(race.value, 15, 'the database refused the edit of a used offer'); await button('Back').click(); await gone(page.getByRole('heading', { name: 'Edit offer' }));
      failUsage = false;

      // ---- The Today tab's Offers card: history from the orders' own snapshots, running offers for today ----
      await button('Back to Settings').click(); await button('Settings').waitFor();
      const created = new Date().toISOString(), snap = (id, over) => ({ id, status: 'delivered', created_at: created, offer_id: used.id, offer_name: 'Used deal (old name)', offer_code: 'USED10', offer_kind: 'percent', discount_paise: 2000, ...over });
      dayOrders.push(snap('t1', {}), snap('t2', { discount_paise: 3000 }), snap('t3', { offer_id: db[0].id, offer_name: 'Weekend 20', offer_code: null, offer_kind: 'free_delivery', discount_paise: 3000, status: 'placed' }), snap('t4', { discount_paise: 9000, status: 'cancelled' }));
      await button('Today').click(); await text('CASH').waitFor();
      const card = visible(page.getByRole('button', { name: 'Offers', exact: true }));
      await card.waitFor(); await text('Code USED10 · 2 uses · ₹50 given').waitFor(); await text('Automatic · 1 use · ₹30 given').waitFor();
      await text('₹80 given across 3 orders').waitFor(); // the cancelled order's ₹90 is not counted
      await text('Used deal (old name)').waitFor(); // the order's own snapshot, not the live offer's current name
      await text('Code SAVE50 · Running · no uses yet').waitFor(); await text('Automatic · Running · no uses yet').first().waitFor(); // active offers nobody used today
      assert.equal(await text('Future fest').count(), 0, 'a scheduled offer is not running'); assert.equal(await text('Dinner code').count(), 0);
      await noOverflow(); await shot('today-offers-390');
      await page.setViewportSize({ width: 1280, height: 800 }); await noOverflow(); await shot('today-offers-1280'); await page.setViewportSize({ width: 390, height: 844 });
      // An earlier day with nothing used.
      await button('Yesterday').click(); await text('No offers used on this day').waitFor(); assert.equal(await text('Code SAVE50 · Running · no uses yet').count(), 0, 'running offers are for today only'); await shot('today-offers-empty-day-390');
      // Today with nothing running and nothing used: a way to create one.
      const paused = db.filter(o => !o.paused); for (const o of paused) o.paused = true; const keep = dayOrders.splice(0);
      await visible(page.getByRole('group', { name: 'Choose a day' }).getByRole('button', { name: /^Today,/ })).click();
      await text('No offers running').waitFor(); await shot('today-offers-none-390');
      await button('Create an offer').click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor();
      for (const o of paused) o.paused = false; dayOrders.push(...keep); // Back remounts Today, which reads the day again
      await button('Back to Today').click(); await text('CASH').waitFor();
      // Tapping the card header opens Offers, and Back comes home to Today.
      await text('₹80 given across 3 orders').waitFor();
      await card.click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor(); await button('Back to Today').click(); await text('CASH').waitFor();
      await button('Settings').click(); await button('Offers').click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor(); // the Settings entry is still there

      // ---- A browser in another time zone: the date inputs are India wall time, whatever the device clock says ----
      const london = await open({ width: 390, height: 844 }, 'Europe/London');
      try {
        const lp = london.page, lbutton = label => visible(lp.getByRole('button', { name: label, exact: true })), linput = label => visible(lp.getByLabel(label, { exact: true }));
        assert.equal(await lp.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'Europe/London');
        await lbutton('Settings').click(); await lbutton('Offers').click(); await lbutton('New offer').click(); await visible(lp.getByRole('heading', { name: 'New offer' })).waitFor();
        assert.equal(await linput('Starts (optional)').getAttribute('type'), 'datetime-local'); assert.equal(await linput('From').count(), 0);
        await linput('Offer name').fill('Zone check'); await linput('Discount percent').fill('10');
        await linput('Starts (optional)').fill('2099-07-01T18:00'); await linput('Ends (optional)').fill('2099-07-02T09:30'); // July: London is on BST, an hour off UTC
        assert.equal(await lbutton('Clear starts').count(), 1); await visible(lp.getByRole('switch', { name: 'Happy hour window', exact: true })).click();
        assert.equal(await linput('From').getAttribute('type'), 'time'); await linput('From').fill('22:00'); await linput('To').fill('02:00');
        await lbutton('Create offer').click(); await visible(lp.getByText('Offer created.', { exact: true })).waitFor();
        const zone = log.posts.at(-1);
        assert.equal(zone.starts_at, '2099-07-01T12:30:00.000Z', '18:00 India time, not 18:00 London'); assert.equal(zone.ends_at, '2099-07-02T04:00:00.000Z');
        assert.deepEqual([zone.window_from, zone.window_to], ['22:00', '02:00']);
        await visible(lp.getByRole('button', { name: /^Zone check, Scheduled/ })).click(); await visible(lp.getByRole('heading', { name: 'Edit offer' })).waitFor();
        assert.equal(await linput('Starts (optional)').inputValue(), '2099-07-01T18:00', 'the chosen wall time round-trips'); assert.equal(await linput('Ends (optional)').inputValue(), '2099-07-02T09:30');
        assert.equal(await linput('Ends (optional)').getAttribute('min'), '2099-07-01T18:00', 'Ends cannot be before Starts');
        await lbutton('Clear starts').click(); assert.equal(await linput('Starts (optional)').inputValue(), '');
      } finally { await london.context.close(); }

      // ---- Special dish prices (#182 D4a): pick dishes, price them, validation, overlap note, edit, lock, server refusals, pause and end ----
      assert.equal(longDish.length, 80);
      const always = make({ name: 'Always on', kind: 'dish_price', value: null, offer_dishes: [{ menu_item_id: dishId(1), special_price_paise: 17500 }], created_at: '2026-11-01T09:00:00+00:00' }); db.push(always);
      const stalePrices = make({ name: 'Stale prices', kind: 'dish_price', value: null, offer_dishes: [{ menu_item_id: dishId(4), special_price_paise: 10000 }], created_at: '2026-11-01T08:00:00+00:00' }); db.push(stalePrices);
      await button('Back to Settings').click(); await button('Offers').click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor();
      await row(/^Stale prices, No dish qualifies, Special dish prices, 1 dish, Paneer tikka ₹180 → ₹100, Automatic, 0 uses · ₹0 given$/).waitFor(); // its only dish is unavailable: not live in practice
      await row(/^Always on, Live now, Special dish prices, 1 dish, Butter chicken ₹250 → ₹175, Automatic, 0 uses · ₹0 given$/).waitFor();
      const dishBox = name => visible(page.getByRole('checkbox', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},`) }));
      const price = name => input(`Special price for ${name}`);
      // The panel moves focus to its heading when its fade ends, which can be late under load: wait for that before a step that moves focus itself.
      const settled = () => eventually(async () => await page.evaluate(() => document.activeElement?.tagName === 'H1'));
      const focused = async label => eventually(async () => await page.evaluate(() => document.activeElement?.getAttribute('aria-label')) === label);
      const linked = async (field, expected) => { assert.equal(await field.getAttribute('aria-invalid'), 'true'); assert.match(await page.evaluate(ids => ids.split(' ').map(id => document.getElementById(id)?.textContent ?? '').join(' '), await field.getAttribute('aria-describedby')), expected); };
      await button('New offer').click(); await visible(page.getByRole('heading', { name: 'New offer' })).waitFor(); await settled();
      await visible(page.getByRole('radio', { name: 'Special dish prices', exact: true })).click();
      for (const label of ['Discount percent', 'Discount amount', 'Minimum order (optional)', 'Maximum discount (optional)', 'Offer code']) assert.equal(await input(label).count(), 0, `${label} is not part of a dish offer`);
      assert.equal(await visible(page.getByRole('radio', { name: 'With a code', exact: true })).count(), 0, 'dish offers are automatic only');
      await text('Chosen: 0 dishes of 50').waitFor(); await text('Special prices apply automatically, with no code. Customers see the lowest price on a dish.').waitFor();
      assert.equal(await dishBox('Paneer tikka').isDisabled(), true, 'an unavailable dish cannot be added'); await text('Unavailable on your menu. Make it available to add it.').waitFor();
      await targets(); await noOverflow(); await shot('dish-form-390');
      // Nothing chosen: refused, focus goes to the dish search, nothing is sent.
      const postsBeforeDish = log.posts.length;
      await input('Offer name').fill('Dish deals'); await button('Create offer').click();
      await text('Choose at least one dish.').waitFor(); await text('Check the highlighted fields above.').waitFor(); await focused('Search dishes');
      assert.equal(log.posts.length, postsBeforeDish, 'nothing is sent without dishes'); assert.equal(log.dishSaves.length, 0);
      // Search narrows the list; the chosen dishes stay in their own block.
      await input('Search dishes').fill('chick'); await text('1 dish matches').waitFor(); assert.equal(await dishBox('Dal fry').count(), 0);
      await dishBox('Butter chicken').click(); await text('Chosen: 1 dish of 50').waitFor(); await input('Search dishes').fill('');
      await dishBox('Gulab jamun').click(); await text('Chosen: 2 dishes of 50').waitFor();
      assert.equal(await text('Choose at least one dish.').count(), 0, 'choosing a dish clears the list error');
      assert.equal(await dishBox('Gulab jamun').getAttribute('aria-checked'), 'true');
      await text('When two offers cover one dish, the lowest price wins. Equal prices go to the older offer. Dishes on a special price are left out of percent and flat offers.').waitFor();
      // The checkboxes work from the keyboard: Space and Enter toggle, and Space does not scroll the page.
      const dal = dishBox('Dal fry'); await dal.focus(); const scrollBefore = await page.evaluate(() => Math.max(...[...document.querySelectorAll('*')].map(el => el.scrollTop)));
      await dal.press('Space'); await eventually(async () => await dal.getAttribute('aria-checked') === 'true'); await text('Chosen: 3 dishes of 50').waitFor();
      assert.equal(await page.evaluate(() => Math.max(...[...document.querySelectorAll('*')].map(el => el.scrollTop))), scrollBefore, 'Space toggles without scrolling');
      await dal.press('Space'); await eventually(async () => await dal.getAttribute('aria-checked') === 'false');
      await dal.press('Enter'); await eventually(async () => await dal.getAttribute('aria-checked') === 'true'); await dal.press('Enter'); await eventually(async () => await dal.getAttribute('aria-checked') === 'false');
      // Unchecking a dish in the list leaves focus on it: only the explicit Remove button sends focus to the search.
      await dal.click(); await text('Chosen: 3 dishes of 50').waitFor(); await dal.click(); await text('Chosen: 2 dishes of 50').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'checkbox', 'unchecking keeps focus on the checkbox');
      // Prices: empty, at or above the menu price, not a number.
      await price('Butter chicken').fill('250'); await button('Create offer').click();
      await text('Enter a price below the menu price of ₹250.').waitFor(); await text('Enter a special price.').waitFor(); await text('Check the prices marked below.').waitFor();
      await focused('Special price for Butter chicken'); await linked(price('Butter chicken'), /below the menu price of ₹250/); await linked(price('Gulab jamun'), /Enter a special price\./);
      assert.equal(log.posts.length, postsBeforeDish, 'nothing is sent while a price is wrong'); await shot('dish-errors-390'); await noOverflow();
      await price('Butter chicken').fill('abc'); await button('Create offer').click(); await text('Enter a price in rupees, like 199 or 199.50.').waitFor();
      await price('Butter chicken').fill('1.999'); await button('Create offer').click(); await text('Enter a price in rupees, like 199 or 199.50.').waitFor();
      await price('Butter chicken').fill('199.50'); assert.equal(await text('Enter a price in rupees, like 199 or 199.50.').count(), 0, 'a corrected price clears its error');
      // Overlap with an existing offer on Butter chicken (Always on, ₹175, no window): the lower price wins, shown as a note.
      await text('Also in “Always on”. When two offers cover one dish, the lowest price wins. Equal prices go to the older offer. Right now “Always on” wins at ₹175.').waitFor();
      await price('Butter chicken').fill('150'); await text('Also in “Always on”. When two offers cover one dish, the lowest price wins. Equal prices go to the older offer. Customers get this offer’s ₹150 when it is running.').waitFor();
      await price('Butter chicken').fill('199'); await price('Gulab jamun').fill('0');
      await visible(page.getByRole('switch', { name: 'Happy hour window', exact: true })).click(); await input('From').fill('11:00'); await input('To').fill('15:00');
      await shot('dish-form-filled-390'); await button('Create offer').click(); await text('Offer created.').waitFor();
      const dishPost = log.posts.at(-1);
      assert.deepEqual([dishPost.kind, dishPost.value, dishPost.min_order_paise, dishPost.apply_mode, dishPost.code, dishPost.paused, dishPost.window_from, dishPost.window_to, dishPost.window_days], ['dish_price', null, 0, 'automatic', null, true, '11:00', '15:00', [1, 2, 3, 4, 5, 6, 7]], 'created paused, then switched on once its dishes are saved');
      assert.deepEqual(log.dishSaves.at(-1).p_dishes, [{ menu_item_id: dishId(1), special_price_paise: 19900 }, { menu_item_id: dishId(3), special_price_paise: 0 }], 'prices go as whole paise, Free is 0');
      const dealOffer = db.find(o => o.name === 'Dish deals'); assert.equal(dealOffer.paused, false); assert.equal(dealOffer.version, 3);
      const dealRow = status => row(new RegExp(`^Dish deals, ${status}, Special dish prices, 2 dishes, Butter chicken ₹250 → ₹199 \\+1 more, Automatic, 0 uses · ₹0 given$`));
      await dealRow('(?:Live now|Outside hours)').waitFor(); await visible(page.getByText(/Special dish prices · 2 dishes · Automatic\s+Butter chicken ₹250 → ₹199 \+1 more\s+0 uses · ₹0 given/)).waitFor();
      await shot('dish-list-390'); await noOverflow(); await targets();
      // Edit: change one price, remove the other dish.
      await dealRow('(?:Live now|Outside hours)').click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled();
      await text('Offer type: Special dish prices').waitFor(); assert.equal(await visible(page.getByRole('radio', { name: 'Percent off', exact: true })).count(), 0, 'a dish offer cannot become another kind');
      assert.equal(await price('Butter chicken').inputValue(), '199'); assert.equal(await price('Gulab jamun').inputValue(), '0'); assert.equal(await input('From').inputValue(), '11:00');
      await visible(page.getByText(/^Also in “Always on”\. When two offers cover one dish, the lowest price wins\. Equal prices go to the older offer\. Right now “Always on” wins at ₹175\./)).waitFor(); await shot('dish-edit-390');
      await price('Butter chicken').fill('180'); await button('Remove Gulab jamun').click(); await text('Chosen: 1 dish of 50').waitFor(); await focused('Search dishes');
      const patchesBeforeEdit = log.patches.length; await button('Save changes').click(); await text('Offer saved.').waitFor();
      assert.deepEqual(log.patches.slice(patchesBeforeEdit).map(p => [p.body.paused, p.query.version]), [[true, 'eq.3'], [false, 'eq.5']], 'paused while its dishes change, then switched on again');
      assert.deepEqual(log.dishSaves.at(-1), { p_offer_id: dealOffer.id, p_expected_version: 4, p_dishes: [{ menu_item_id: dishId(1), special_price_paise: 18000 }] });
      assert.equal(dealOffer.paused, false); assert.deepEqual(dealOffer.offer_dishes, [{ menu_item_id: dishId(1), special_price_paise: 18000 }]);
      await row(/^Dish deals, (?:Live now|Outside hours), Special dish prices, 1 dish, Butter chicken ₹250 → ₹180, Automatic/).waitFor();
      // The offer is used while the owner edits its prices: refused as locked with the dish wording, nothing changed, the offer still runs.
      await row(/^Dish deals, /).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled();
      redemptions.push({ id: 'dr1', offer_id: dealOffer.id, status: 'delivered', discount: 7000 });
      await price('Butter chicken').fill('170'); await button('Save changes').click();
      const dishLocked = 'This offer has already been used on orders, so its dishes and prices can no longer change. You can still change its name and end date, pause it, or end it. To use different dishes or prices, end this offer and create a new one.';
      await text(dishLocked).waitFor(); assert.equal(await button('Save changes').isDisabled(), true); await shot('dish-locked-390');
      assert.deepEqual(dealOffer.offer_dishes, [{ menu_item_id: dishId(1), special_price_paise: 18000 }], 'the used offer kept its prices'); await eventually(async () => dealOffer.paused === false);
      await button('Reload offer').click(); await eventually(async () => await price('Butter chicken').count() === 0);
      await text(dishLocked).waitFor(); await text('₹180').first().waitFor(); assert.equal(await visible(page.getByRole('textbox')).count(), 2, 'only the name and the end date can change'); await shot('dish-locked-terms-390');
      // Pause and end.
      await button('Pause offer').click(); await text('Offer paused.').waitFor(); await row(/^Dish deals, Paused, Special dish prices, 1 dish/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled();
      await button('Resume offer').click(); await text('Offer resumed.').waitFor();
      await row(/^Dish deals, (?:Live now|Outside hours)/).click(); // the list has reloaded: the old Paused row would give a stale version
      await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled(); await button('End offer').click(); await button('End offer now').click(); await text('Offer ended.').waitFor();
      await row(/^Dish deals, Ended, Special dish prices, 1 dish, Butter chicken ₹250 → ₹180/).waitFor();
      // The menu moves under an open form: a new offer is refused by the server and left paused; an edited one asks to be reloaded.
      await button('New offer').click(); await visible(page.getByRole('heading', { name: 'New offer' })).waitFor(); await settled(); await visible(page.getByRole('radio', { name: 'Special dish prices', exact: true })).click();
      await input('Offer name').fill('Race prices'); await dishBox('Dal fry').click(); await price('Dal fry').fill('120');
      menuRows[1].price_paise = 10000; // Dal fry is now cheaper than the special price
      await button('Create offer').click(); await text('Saved as paused: a special price is not below its dish’s menu price (the menu price may have changed). Your dishes were not saved. Open the offer to try again.').waitFor();
      await row(/^Race prices, Paused, Special dish prices, 0 dishes, No dishes chosen yet/).waitFor(); await shot('dish-partial-390');
      const racePrices = db.find(o => o.name === 'Race prices'); assert.equal(racePrices.paused, true); assert.deepEqual(racePrices.offer_dishes, []);
      await row(/^Race prices, Paused/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled();
      await button('Resume offer').click(); await text('Choose 1 to 50 different dishes and enter a special price below each menu price.').waitFor(); assert.equal(racePrices.paused, true, 'an offer without dishes cannot be switched on');
      await button('Back').click(); await gone(page.getByRole('heading', { name: 'Edit offer' }));
      menuRows[1].price_paise = 15000;
      // A save that fails after the offer was written, for any reason, says the offer is paused. Creating never leaves a form that could create it twice.
      const refusedEdit = async (arm, expected, shotName) => {
        await row(/^Always on, /).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled();
        await price('Butter chicken').fill('160'); arm();
        await button('Save changes').click(); await text(expected).waitFor();
        assert.equal(await button('Save changes').isDisabled(), true); await button('Reload offer').waitFor(); assert.equal(always.paused, true, 'the offer is left paused, as the message says'); if (shotName) await shot(shotName);
        menuRows[0].price_paise = 25000; dishFail = null; always.paused = false; await button('Reload offer').click(); await button('Reload offer').waitFor({ state: 'hidden' }); await eventually(async () => await price('Butter chicken').count() === 1);
        await button('Back').click(); await gone(page.getByRole('heading', { name: 'Edit offer' }));
      };
      await refusedEdit(() => { menuRows[0].price_paise = 15000; }, 'This offer is now paused because the dishes could not be saved: a special price is not below its dish’s menu price (the menu price may have changed). Fix and save again, then resume it.', 'dish-refused-390');
      await refusedEdit(() => { dishFail = 'server'; }, 'This offer is now paused because the dishes could not be saved: the server could not save them. Fix and save again, then resume it.', 'dish-refused-server-390');
      await refusedEdit(() => { dishFail = 'stale'; }, 'This offer is now paused because the dishes could not be saved: someone else changed the offer. Fix and save again, then resume it.');
      assert.equal(await text('Could not save the offer').count(), 0, 'no raw service text');
      // A new offer whose dishes fail for any reason: the offer exists (paused), the form is gone, and there is nothing to press twice.
      await button('New offer').click(); await visible(page.getByRole('heading', { name: 'New offer' })).waitFor(); await settled(); await visible(page.getByRole('radio', { name: 'Special dish prices', exact: true })).click();
      await input('Offer name').fill('Flaky save'); await dishBox('Dal fry').click(); await price('Dal fry').fill('100'); dishFail = 'server';
      await button('Create offer').click(); await text('Saved as paused: the server could not save them. Your dishes were not saved. Open the offer to try again.').waitFor();
      await row(/^Flaky save, Paused, Special dish prices, 0 dishes, No dishes chosen yet/).waitFor(); await shot('dish-paused-notice-390');
      assert.equal(await visible(page.getByRole('heading', { name: 'New offer' })).count(), 0, 'the form is closed'); assert.equal(log.posts.filter(p => p.name === 'Flaky save').length, 1, 'one offer, never a duplicate');
      await row(/^Flaky save, Paused/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled(); await dishBox('Dal fry').click(); await price('Dal fry').fill('100'); await button('Save changes').click(); await text('Offer saved.').waitFor();
      await row(/^Flaky save, Paused, Special dish prices, 1 dish, Dal fry ₹150 → ₹100/).waitFor(); assert.equal(log.posts.filter(p => p.name === 'Flaky save').length, 1, 'trying again updated it');

      // ---- The menu cannot be read: no dish is called gone, nothing is checked against a menu, the form still sends focus somewhere ----
      menuFail = true; await button('Back to Settings').click(); await button('Offers').click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor();
      await row(/^Always on, Live now, Special dish prices, 1 dish, Dish → ₹175, Automatic/).waitFor(); await shot('dish-list-menu-error-390');
      assert.equal(await visible(page.getByText(/no longer on the menu|Not on your menu/)).count(), 0, 'a dish is never called gone while the menu is unknown');
      await row(/^Always on, /).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled();
      await text('Couldn\'t load your menu, so dishes can\'t be chosen or checked.').waitFor(); await text('Menu not loaded, so the price cannot be checked here').waitFor();
      assert.equal(await visible(page.getByText(/no longer on the menu|Not on your menu/)).count(), 0);
      await price('Dish').fill('99999999999'); await button('Save changes').click(); await text(/^Enter a price of ₹.* or less\.$/).waitFor(); await focused('Special price for Dish'); await shot('dish-form-menu-error-390');
      await button('Back').click(); await gone(page.getByRole('heading', { name: 'Edit offer' }));
      await button('New offer').click(); await visible(page.getByRole('heading', { name: 'New offer' })).waitFor(); await settled(); await visible(page.getByRole('radio', { name: 'Special dish prices', exact: true })).click();
      await input('Offer name').fill('No menu'); await button('Create offer').click(); await text('Choose at least one dish.').waitFor();
      await eventually(async () => await page.evaluate(() => document.activeElement?.textContent) === 'Dishes and special prices'); // no search field without a menu: the heading takes focus
      menuFail = false; await button('Try again').click(); await text('Add dishes').waitFor(); assert.equal(await dishBox('Butter chicken').count(), 1);
      await button('Back').click(); await gone(page.getByRole('heading', { name: 'New offer' }));
      await button('Back to Settings').click(); await button('Offers').click(); await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).waitFor(); await row(/^Always on, Live now, Special dish prices, 1 dish, Butter chicken ₹250 → ₹175/).waitFor();

      // ---- The narrowest phone: an 80 character dish and a 40 character unbroken offer name ----
      await page.setViewportSize({ width: 320, height: 700 });
      await noOverflow(); await button('New offer').click(); await visible(page.getByRole('heading', { name: 'New offer' })).waitFor(); await settled(); await visible(page.getByRole('radio', { name: 'Special dish prices', exact: true })).click();
      const longName = 'W'.repeat(40);
      await input('Offer name').fill(longName); await dishBox(longDish).click(); await text(longDish).first().waitFor();
      await price(longDish).fill('299.99'); await dishBox('Dal fry').click(); await price('Dal fry').fill('149');
      await noOverflow(); await targets(); await shot('dish-form-long-320');
      await price('Dal fry').fill('150'); await button('Create offer').click(); await text('Enter a price below the menu price of ₹150.').waitFor(); await focused('Special price for Dal fry'); await noOverflow(); await shot('dish-errors-320');
      await price('Dal fry').fill('149'); await button('Create offer').click(); await text('Offer created.').waitFor();
      await row(new RegExp(`^${longName}, (?:Live now|Outside hours), Special dish prices, 2 dishes, `)).waitFor(); await noOverflow(); await targets(); await shot('dish-list-320');
      await row(new RegExp(`^${longName}, `)).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor(); await settled(); await text(longDish).first().waitFor(); await noOverflow(); await targets(); await shot('dish-edit-320');
      await button('Back').click(); await gone(page.getByRole('heading', { name: 'Edit offer' }));
      await page.setViewportSize({ width: 390, height: 844 });

      // ---- Never deleted; both layouts ----
      assert.equal(log.deletes, 0, 'no DELETE was ever sent');
      await shot('list-390'); await noOverflow();
      await page.setViewportSize({ width: 1280, height: 800 });
      await noOverflow(); await shot('list-1280');
      const column = await visible(page.getByRole('heading', { name: 'Offers', level: 1 })).evaluate(el => { const box = el.closest('[style]').getBoundingClientRect(); return box.width; });
      assert.ok(column <= 1280, 'the list stays inside the page');
      await row(/^Dinner code, Scheduled/).click(); await visible(page.getByRole('heading', { name: 'Edit offer' })).waitFor();
      await input('Offer name').waitFor(); await input('Offer code').waitFor(); await targets(); await noOverflow(); await shot('form-edit-1280');
      assert.equal(await input('Offer code').inputValue(), 'DINNER50'); assert.equal(await input('Starts (optional)').inputValue(), '2099-12-01T18:00'); assert.equal(await input('From').inputValue(), '15:00');
      assert.equal(await visible(page.getByRole('button', { name: 'Saturday', exact: true })).getAttribute('aria-pressed'), 'false'); assert.equal(await visible(page.getByRole('button', { name: 'Friday', exact: true })).getAttribute('aria-pressed'), 'true');
      await button('Back').click();
      console.log(`PASS: ${slug} Offers (#182 B, D4a): error and empty states, percent offer with validation then valid, code offer with duplicate-code error, pause/resume/end with confirmation, locked terms on a used offer, stale version and lock race, special dish prices (pick, price validation, overlap note, edit, remove dish, used-offer lock, server refusals, pause, end), 320px, 390px and 1280px layouts`);
    } finally { await context.close(); await admin.close(); }
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }

async function eventually(check) {
  for (let index = 0; index < 800; index++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.fail('Condition did not become true');
}
