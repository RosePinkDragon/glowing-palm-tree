// Customer tracking (#47) through each built brand (#209: split out of smoke.mjs). --brand=<slug> runs one restaurant.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { launchBrowser } from './smoke-fixtures.mjs';

const selectedBrand = process.argv.find(arg => arg.startsWith('--brand='))?.slice(8);
/** Customer tracking (#47), exercising the shared screen through each built brand. */
async function tracking47() {
  const browser = await launchBrowser();
  await mkdir('dist/browser', { recursive: true });
  try {
    for (const slug of ['ammu-sammu', 'kokani-dine-inn']) {
      if (selectedBrand && slug !== selectedBrand) continue;
      const server = await serveWeb(`apps/${slug}-customer/dist/web`);
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', hasTouch: true });
      await ctx.clock.install({ time: new Date('2026-11-16T06:30:30Z') }); // pin fixture clock: fixtures are dated 16 Nov 2026 (12:00 pm IST); time still flows
      const origin = 'https://market-fixture.supabase.co';
      const businessId = slug === 'ammu-sammu' ? '10000000-0000-4000-8000-000000000001' : '10000000-0000-4000-8000-000000000002';
      const userId = '30000000-0000-4000-8000-000000000001', orderId = '40000000-0000-4000-8000-000000000047';
      const prefix = slug === 'ammu-sammu' ? 'AMS' : 'KDI', brandName = slug === 'ammu-sammu' ? 'Ammu Sammu' : 'Kokani Dine Inn';
      const reference = `${prefix}-20261110000`;
      const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'tracking@example.test', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-11-01T00:00:00Z' };
      const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: userId, role: 'authenticated', session_id: '80000000-0000-4000-8000-000000000047', exp: Math.floor(Date.now() / 1000) + 3600 })}.${part('synthetic-signature')}`;
      const session = { access_token: token, refresh_token: 'tracking-refresh', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user };
      const placed = '2026-11-16T06:30:00Z';
      let contactPhone = '+919876543210';
      let order = { id: orderId, order_number: reference, business_id: businessId, customer_id: userId, status: 'placed', version: 1, subtotal_paise: 15000, delivery_fee_paise: 2000, total_paise: 17000, customer_name: 'Tracking customer', customer_phone: '+919000000000', delivery_address_line: 'House 5, Station Road, Khed', latitude: 17.719, longitude: 73.397, created_at: placed, order_items: [{ menu_item_id: '20000000-0000-4000-8000-000000000001', diet: 'veg', name: 'Tracking thali', quantity: 1, unit_price_paise: 15000, line_total_paise: 15000 }, { menu_item_id: '20000000-0000-4000-8000-000000000002', diet: 'non_veg', name: 'Tracking curry', quantity: 1, unit_price_paise: 0, line_total_paise: 0 }, { menu_item_id: '20000000-0000-4000-8000-000000000003', diet: null, name: 'Tracking unmarked', quantity: 1, unit_price_paise: 0, line_total_paise: 0 }], order_status_history: [{ status: 'placed', created_at: placed }] };
      const joined = new Map(), businessJoined = new Map(), errors = [], unexpected = [];
      let menuFails = false;
      let orderReads = 0, navigations = 0;
      await ctx.addInitScript(({ slug, session }) => {
        localStorage.setItem(`market:https%3A%2F%2Fmarket-fixture.supabase.co:${slug}:customer`, JSON.stringify(session));
        window.__trackingPermissionRequests = 0;
        if ('Notification' in window) Notification.requestPermission = () => { window.__trackingPermissionRequests++; return Promise.resolve('denied'); };
      }, { slug, session });
      await ctx.routeWebSocket(/.*/, socket => {
        const entry = { socket, array: true, closed: false };
        socket.onClose(() => { entry.closed = true; });
        socket.onMessage(message => {
          const data = JSON.parse(String(message)); entry.array = Array.isArray(data);
          const [join, ref, topic, event, payload] = entry.array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
          if (event === 'phx_join' && topic.includes('orders:')) joined.set(topic, entry);
          if (event === 'phx_join' && topic.includes('business-state:')) businessJoined.set(topic, entry);
          if (event === 'phx_leave') joined.delete(topic);
          if (['phx_join', 'phx_leave', 'heartbeat'].includes(event)) {
            const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((value, index) => ({ ...value, id: index + 1 })) } };
            socket.send(JSON.stringify(entry.array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
          }
        });
      });
      const liveSubscriptions = () => [...joined.values()].filter(entry => !entry.closed).length;
      const pushStatus = (status, createdAt) => {
        order = { ...order, status, version: order.version + 1, order_status_history: [...order.order_status_history, { status, created_at: createdAt }] };
        for (const [topic, entry] of joined) if (!entry.closed) {
          const payload = { ids: [1], data: { schema: 'public', table: 'orders', type: 'UPDATE', commit_timestamp: createdAt, columns: [], record: { id: orderId, status }, old_record: null, errors: null } };
          entry.socket.send(JSON.stringify(entry.array ? [null, null, topic, 'postgres_changes', payload] : { topic, event: 'postgres_changes', payload, ref: null }));
        }
      };
      await ctx.route('**/*', route => { const url = new URL(route.request().url()); if (url.origin === origin || url.hostname === '127.0.0.1') return route.fallback(); return route.abort(); });
      await ctx.route(origin + '/**', async route => {
        const url = new URL(route.request().url());
        const json = value => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
        const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
        if (url.pathname === '/auth/v1/token') return json(session);
        if (url.pathname === '/auth/v1/user') return json(user);
        if (url.pathname === '/rest/v1/businesses') return json({ id: businessId, slug, name: brandName, delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true, contact_phone: contactPhone });
        if (url.pathname === '/rest/v1/menu_items' && menuFails) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Fixture menu failure' }) });
        // The live menu disagrees with the saved snapshots (#153): the thali is now non-veg, the curry is veg.
        if (url.pathname === '/rest/v1/menu_items') return json([['20000000-0000-4000-8000-000000000001', 'non_veg'], ['20000000-0000-4000-8000-000000000002', 'veg']].map(([id, diet], sort_order) => ({ id, diet, business_id: businessId, name: 'Live menu dish', description: '', category_id: '14300000-0000-4000-8000-000000000001', menu_categories: { name: 'Meals', sort_order: 0 }, price_paise: 100, available: true, is_demo: false, is_featured: false, sort_order, image_url: null })));
        if (url.pathname === '/rest/v1/menu_categories') return json([]);
        if (url.pathname === '/rest/v1/orders') { orderReads++; return json(url.searchParams.has('id') ? order : [order]); }
        unexpected.push(route.request().method() + ' ' + url.pathname); return json([]);
      });
      try {
        const page = await ctx.newPage(); page.on('pageerror', error => errors.push(error.message));
        page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
        await page.goto(`${server.url}/orders/${orderId}`, { waitUntil: 'networkidle' });
        const visible = text => page.getByText(text, { exact: true }).filter({ visible: true });
        await visible(`Order ${reference}`).waitFor();
        await visible('Your order is with the restaurant').waitFor();
        const stage = name => page.getByRole('listitem', { name }).filter({ visible: true });
        for (const name of [/^Order placed, now, .*12:00 pm$/, /^Accepted by the restaurant, not yet$/, /^Being prepared, not yet$/, /^Out for delivery, not yet$/, /^Delivered, not yet$/]) await stage(name).waitFor();
        await visible(`Waiting for ${brandName} to accept it. We'll tell you when they do.`).waitFor();
        assert.equal(await visible('Good food starts here.').count(), 0);
        assert.equal(await page.getByRole('link', { name: `Call ${brandName}`, exact: true }).getAttribute('href'), 'tel:+919876543210');
        // #153: every line shows its saved diet snapshot (never the live menu's opposite value); an unmarked line shows none.
        const dietMarks = () => page.getByRole('img', { name: /^(Vegetarian|Contains egg|Non-vegetarian)$/ }).filter({ visible: true });
        const dietLabel = diet => ({ veg: 'Vegetarian', non_veg: 'Non-vegetarian', egg: 'Contains egg' })[diet];
        const marks = async () => (await dietMarks().evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))));
        assert.deepEqual(await marks(), [dietLabel('veg'), dietLabel('non_veg')], 'active order shows snapshot diet marks in line order');
        // Each line and its mark form one group, with more space between lines than inside a line; Items sits beside its list like the other detail rows.
        const lineGroups = page.getByRole('group', { name: /^\d+ × / }).filter({ visible: true });
        assert.equal(await lineGroups.count(), 3, 'one group per order line');
        assert.equal(await lineGroups.first().getByRole('img').count(), 1, 'the first line holds its own diet mark');
        assert.equal(await lineGroups.nth(2).getByRole('img').count(), 0, 'the unmarked line shows no mark');
        const [g1, g2, label] = await Promise.all([lineGroups.nth(0).boundingBox(), lineGroups.nth(1).boundingBox(), visible(slug === 'kokani-dine-inn' ? 'Dishes' : 'Items').boundingBox()]);
        assert.ok(g2.y - (g1.y + g1.height) >= 8, 'lines are separated more than a line is from its mark');
        assert.ok(Math.abs(label.y - g1.y) < 12, 'the Items label is level with the first line, not above the list');
        // #153: a failed catalog refresh keeps the already-loaded contact number callable.
        menuFails = true;
        const refreshFailed = page.waitForResponse(response => response.url().includes('/rest/v1/menu_items') && response.status() === 500);
        for (const [topic, entry] of businessJoined) if (!entry.closed) entry.socket.send(JSON.stringify(entry.array ? [null, null, topic, 'postgres_changes', { ids: [1], data: { schema: 'public', table: 'businesses', type: 'UPDATE', commit_timestamp: placed, columns: [], record: { id: businessId }, old_record: null, errors: null } }] : { topic, event: 'postgres_changes', payload: { ids: [1], data: { schema: 'public', table: 'businesses', type: 'UPDATE', commit_timestamp: placed, columns: [], record: { id: businessId }, old_record: null, errors: null } }, ref: null }));
        await refreshFailed; await page.waitForTimeout(300);
        assert.equal(await page.getByRole('link', { name: `Call ${brandName}`, exact: true }).getAttribute('href'), 'tel:+919876543210', 'call stays available while the catalog refresh fails');
        menuFails = false;
        assert.equal(await page.evaluate(() => window.__trackingPermissionRequests), 0, 'tracking never requests notification consent automatically');
        assert.equal(await page.getByText('Notifications are not available yet.', { exact: true }).count(), 0, 'no updates message before a tap');
        await page.getByRole('button', { name: 'Turn on order updates', exact: true }).click();
        assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY', 'focus stays on the button after Turn on');
        // The tapped button disappears once delivered, so park focus on a control that survives and check it stays put.
        await page.getByRole('button', { name: 'Refresh orders', exact: true }).focus();
        await page.evaluate(() => { window.__focusBeforeDelivered = document.activeElement; });
        await visible('Notifications are not available yet.').waitFor();
        assert.equal(liveSubscriptions(), 1, 'one order subscription serves the tracking screen');
        const initialNavigations = navigations, initialReads = orderReads;
        pushStatus('accepted', '2026-11-16T06:32:00Z');
        await visible('The restaurant accepted your order').waitFor();
        await stage(/^Accepted by the restaurant, now, .*12:02 pm$/).waitFor();
        await visible(`${brandName} accepted your order at 12:02 pm. They'll start cooking soon.`).waitFor();
        pushStatus('preparing', '2026-11-16T06:35:00Z');
        await visible('Your food is being prepared').waitFor();
        await stage(/^Being prepared, now, .*12:05 pm$/).waitFor();
        await visible('Order details').waitFor(); await visible('₹170 cash on delivery').waitFor();
        assert.equal(await page.getByText('Paid in cash').filter({ visible: true }).count(), 0, 'an active order is not yet paid');
        await visible(`Order ${reference}`).scrollIntoViewIfNeeded();
        await page.screenshot({ path: `dist/browser/${slug}-tracking-mobile.png`, fullPage: true });
        await page.setViewportSize({ width: 390, height: 1500 }); await page.screenshot({ path: `dist/browser/${slug}-tracking-diet-active.png` });
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.screenshot({ path: `dist/browser/${slug}-tracking-desktop.png`, fullPage: true });
        pushStatus('out_for_delivery', '2026-11-16T06:50:00Z');
        await visible(slug === 'kokani-dine-inn' ? 'Out for delivery' : 'Your food is on its way').first().waitFor();
        await page.getByText(/left (the|our) kitchen at .*Please keep ₹170 ready in cash\.$/).filter({ visible: true }).waitFor();
        pushStatus('delivered', '2026-11-16T07:05:00Z');
        await visible(slug === 'kokani-dine-inn' ? 'Enjoy your meal' : 'Delivered. Enjoy!').waitFor();
        await visible('Paid in cash').waitFor(); await visible('₹170').waitFor();
        await page.getByText(/^Arrived on .* 35 minutes after you ordered\.$/).filter({ visible: true }).waitFor();
        await visible('House 5, Station Road, Khed').waitFor();
        await visible('Order this again').waitFor();
        assert.deepEqual(await marks(), [dietLabel('veg'), dietLabel('non_veg')], 'delivered order shows snapshot diet marks');
        assert.equal(await page.evaluate(() => document.activeElement === window.__focusBeforeDelivered), true, 'focus stays on the same element when the order is delivered after a failed Turn on');
        assert.equal(await page.getByRole('button', { name: 'Turn on order updates', exact: true }).count(), 0, 'no consent prompt on terminal order');
        assert.equal(navigations, initialNavigations, 'all transitions arrived without page navigation/reload');
        assert.ok(orderReads > initialReads); assert.equal(liveSubscriptions(), 1);
        await page.setViewportSize({ width: 390, height: 1100 }); await page.screenshot({ path: `dist/browser/${slug}-tracking-diet-delivered.png` });
        await visible(`Order ${reference}`).scrollIntoViewIfNeeded();
        await page.screenshot({ path: `dist/browser/${slug}-tracking-delivered.png`, fullPage: true });
        // A separate cancelled order exercises the other terminal presentation.
        order = { ...order, id: '40000000-0000-4000-8000-000000000048', order_number: `${prefix}-20261110001`, status: 'cancelled', version: 2, order_status_history: [{ status: 'placed', created_at: placed }, { status: 'cancelled', created_at: '2026-11-16T06:34:00Z' }] };
        await page.goto(`${server.url}/orders/${order.id}`, { waitUntil: 'networkidle' });
        await visible('This order was cancelled').waitFor();
        await visible(`${brandName} cancelled it at 12:04 pm. You don't need to pay anything.`).waitFor();
        await stage(/^Cancelled by the restaurant, cancelled, .*12:04 pm$/).waitFor();
        await visible('Want to know why? The restaurant can tell you.').waitFor();
        assert.deepEqual(await marks(), [dietLabel('veg'), dietLabel('non_veg')], 'cancelled order shows snapshot diet marks');
        await visible('Order again').waitFor();
        assert.equal(await visible('₹170').evaluate(el => getComputedStyle(el).textDecorationLine), 'line-through', 'nothing is owed: the total is struck through');
        assert.equal(await page.getByRole('link', { name: slug === 'kokani-dine-inn' ? `Call us, ${brandName}` : `Call ${brandName}`, exact: true }).getAttribute('href'), 'tel:+919876543210');
        await visible(`Order ${prefix}-20261110001`).scrollIntoViewIfNeeded();
        await page.screenshot({ path: `dist/browser/${slug}-tracking-cancelled.png`, fullPage: true });
        // Missing contact stays honest, and refresh/reload never manufactures a dialer target.
        contactPhone = null;
        await page.reload({ waitUntil: 'networkidle' });
        await visible('Restaurant phone is unavailable. Please try Help & support.').waitFor();
        assert.equal(await page.getByRole('link', { name: `Call ${brandName}`, exact: true }).count(), 0);
        assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
        console.log(`PASS: ${slug} #47 tracking number, five stages/times, one realtime subscription, live transitions, delivered cash/duration/address, cancellation, call/missing phone, consent gesture and narrow/wide screenshots`);
      } catch (error) {
        await ctx.pages()[0]?.screenshot({ path: `dist/browser/${slug}-tracking-failure.png`, fullPage: true }).catch(() => {});
        throw error;
      } finally { await ctx.close(); await server.close(); }
    }
  } finally { await browser.close(); }
}
await tracking47();
