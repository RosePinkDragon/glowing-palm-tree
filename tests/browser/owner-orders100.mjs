// Owners' Orders queue (#100/#101) and Today tab (#61), per brand (#209: split out of smoke.mjs). --brand=<slug> runs one restaurant; --owner-clock=midnight pins the fixture clock to 00:05 IST.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { origin, businessId, userId, user, part, session, business, launchBrowser, focused } from './smoke-fixtures.mjs';

const selectedBrand = process.argv.find(arg => arg.startsWith('--brand='))?.slice(8);
const browser = await launchBrowser();
try {
  // Owners' Orders queue (#100): cards, accept, conflicts, live/paused, badge and single subscription, per brand.
  for (const slug of ['ammu-sammu', 'kokani-dine-inn']) {
    if (selectedBrand && slug !== selectedBrand) continue;
    const owner = await serveWeb(`apps/${slug}-admin/dist/web`);
    // One anchor drives both Node fixtures and the browser, including the midnight regression run.
    const midnight = process.argv.includes('--owner-clock=midnight');
    const fixtureNow = Date.parse(midnight ? '2026-11-19T00:05:00+05:30' : '2026-11-19T12:00:00+05:30');
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Kolkata', serviceWorkers: 'block' });
    await ctx.clock.install({ time: new Date(fixtureNow) });
    const expiresAt = Math.floor(fixtureNow / 1000) + 3600;
    const ownerToken = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: '80000000-0000-4000-8000-000000000001', exp: expiresAt })}.fixture`;
    const ownerSession = { ...session, access_token: ownerToken, expires_at: expiresAt };
    const primary = { 'ammu-sammu': 'rgb(168, 62, 50)', 'kokani-dine-inn': 'rgb(22, 92, 84)' }[slug];
    const brandName = slug === 'ammu-sammu' ? 'Ammu Sammu' : 'Kokani Dine Inn';
    const errs = [], unhandled = [], rpcCalls = [], sockets = [], joined = new Map();
    const istDay = offset => new Date(fixtureNow + 19800000 + offset * 86400000).toISOString().slice(0, 10);
    let realtimeFail = false, gate = null, orderGets = 0, summaryFail = false, summaryGate = null; const summaryCalls = [];
    const ids = n => `40000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
    const ref = n => `${slug === 'ammu-sammu' ? 'AMS' : 'KDI'}-202611${String(n).padStart(4, '0')}`;
    const ago = minutes => new Date(fixtureNow - minutes * 60000).toISOString();
    const row = (n, status, customer, address, minutes, lines) => ({ order_number: ref(n), id: ids(n), business_id: businessId, customer_id: userId, status, version: 1, subtotal_paise: lines.reduce((sum, l) => sum + l[1] * l[2], 0), delivery_fee_paise: 3000, total_paise: lines.reduce((sum, l) => sum + l[1] * l[2], 0) + 3000, customer_name: customer, customer_phone: '9876543210', delivery_address_line: address, created_at: ago(minutes), order_items: lines.map(([name, quantity, unit], i) => ({ menu_item_id: `20000000-0000-4000-8000-00000000010${i}`, name, quantity, unit_price_paise: unit, line_total_paise: quantity * unit })), order_status_history: [{ status: 'placed', created_at: ago(minutes) }] });
    let db = [
      row(0x1A1, 'placed', 'Priya Kadam', 'Station Road, Khed, Ratnagiri, Maharashtra 415709', 2, [['Veg thali', 2, 15000], ['Sol kadhi', 1, 10000]]),
      row(0x1A2, 'placed', 'Amit Jadhav', 'Bharne Naka', 6, [['Chicken thali', 1, 25000], ['Ukadiche modak (4 pcs)', 2, 12000]]),
      row(0x1A3, 'accepted', 'Sneha Pawar', 'Market Yard', 12, [['Fish curry meal', 1, 28000]]),
      row(0x1A4, 'preparing', 'Rahul More', 'Temple Lane', 20, [['Veg thali', 1, 15000]]),
      row(0x1A5, 'delivered', 'Asha Gole', 'Mill Road', 90, [['Sol kadhi', 1, 10000]]),
    ];
    await ctx.addInitScript(({ slug, session }) => { for (const audience of ['customer', 'admin']) localStorage.setItem(`market:https%3A%2F%2Fmarket-fixture.supabase.co:${slug}:${audience}`, JSON.stringify(session)); }, { slug, session: ownerSession });
    await ctx.routeWebSocket(/.*/, socket => {
      const entry = { socket, array: true, closed: false }; sockets.push(entry);
      socket.onClose(() => { entry.closed = true; });
      socket.onMessage(message => {
        const data = JSON.parse(String(message)); entry.array = Array.isArray(data);
        const [join, reference, topic, event, payload] = entry.array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
        const fail = event === 'phx_join' && realtimeFail && topic.includes('orders:');
        const response = fail ? { status: 'error', response: { reason: 'fixture realtime failure' } } : { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((value, index) => ({ ...value, id: index + 1 })) } };
        if (event === 'phx_join' && topic.includes('orders:') && !fail) joined.set(topic, entry);
        if (event === 'phx_leave') joined.delete(topic);
        if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) socket.send(JSON.stringify(entry.array ? [join, reference, topic, 'phx_reply', response] : { join_ref: join, ref: reference, topic, event: 'phx_reply', payload: response }));
      });
    });
    const activeSubscriptions = () => [...joined.values()].filter(entry => !entry.closed).length;
    const pushChange = () => { for (const [topic, entry] of joined) if (!entry.closed) { const payload = { ids: [1], data: { schema: 'public', table: 'orders', type: 'INSERT', commit_timestamp: new Date(fixtureNow).toISOString(), columns: [], record: {}, old_record: null, errors: null } }; entry.socket.send(JSON.stringify(entry.array ? [null, null, topic, 'postgres_changes', payload] : { topic, event: 'postgres_changes', payload, ref: null })); } };
    await ctx.route('**/*', route => { const url = new URL(route.request().url()); if (url.origin === origin || url.hostname === '127.0.0.1') return route.fallback(); return route.abort(); });
    await ctx.route(origin + '/**', async route => {
      const req = route.request(), url = new URL(req.url());
      const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (url.pathname === '/auth/v1/token') return json(ownerSession);
      if (url.pathname === '/auth/v1/user') return json(user);
      if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, body: '' });
      if (url.pathname === '/rest/v1/businesses') return json({ ...business, slug, name: brandName });
      if (url.pathname === '/rest/v1/business_memberships') return json({ role: 'admin' });
      if (url.pathname === '/rest/v1/menu_categories') return json([]);
      if (url.pathname === '/rest/v1/menu_items') return json([]);
      if (url.pathname === '/rest/v1/orders') {
        if (url.searchParams.has('id')) return json(db.find(order => order.id === url.searchParams.get('id').slice(3)) ?? null);
        orderGets++; return json(db);
      }
      if (url.pathname === '/rest/v1/rpc/daily_summary') {
        const body = req.postDataJSON(); summaryCalls.push(body);
        if (summaryGate?.[body.p_date ?? 'today']) await summaryGate[body.p_date ?? 'today'];
        if (summaryFail) return json({ message: 'Fixture summary failure' }, 500);
        const day = body.p_date ?? istDay(0), empty = day === '2026-11-01';
        return json({ date: day, collected_paise: empty ? 0 : day === istDay(0) ? 426000 : 188050, delivered_count: empty ? 0 : day === istDay(0) ? 11 : 1, outstanding_paise: 221000, outstanding_count: 6, placed_count: empty ? 0 : 14, cancelled_count: empty ? 0 : 2, top_dishes: empty ? [] : [{ name: day === istDay(0) ? 'Veg thali' : 'Fish curry meal', quantity: 12 }] });
      }
      if (url.pathname === '/rest/v1/rpc/transition_order') {
        const body = req.postDataJSON(); rpcCalls.push(body);
        if (gate) await gate;
        const order = db.find(candidate => candidate.id === body.p_order_id);
        if (!order || order.version !== body.p_expected_version) return json({ code: 'P0001', message: 'Order was changed by someone else' }, 409);
        Object.assign(order, { status: body.p_status, version: order.version + 1 });
        return json({ id: order.id });
      }
      unhandled.push(req.method() + ' ' + url.pathname); return json({}, 404);
    });
    const open = async () => { const page = await ctx.newPage(); page.on('pageerror', error => errs.push(error.message)); await page.goto(owner.url, { waitUntil: 'networkidle' }); return page; };
    try {
      let page = await open();
      const tabs = page.getByRole('navigation', { name: 'Owner sections' });
      const card = n => page.getByRole('group', { name: new RegExp(`^Order ${ref(n)},`) });
      const accept = n => page.getByRole('button', { name: `Accept order ${ref(n)}`, exact: true });
      const pill = state => page.getByRole('status', { name: `Live updates: ${state}`, exact: true });
      await accept(0x1A1).waitFor(); await pill('Live').waitFor();
      // Card content, filters with counts, badge and brand.
      const first = card(0x1A1);
      await first.getByRole('heading', { name: 'Priya Kadam', level: 3 }).waitFor();
      for (const text of [/^New · 2 min ago$/, ref(0x1A1), /^Station Road, Khed/, '2 × Veg thali', '1 × Sol kadhi', /₹430/, 'Cash']) await first.getByText(text).first().waitFor();
      assert.equal(await first.getByText(/^Station Road, Khed, Ratnagiri, Maharashtra 415709$/).count(), 0, 'long addresses are truncated on the card');
      for (const name of ['New, 2', 'Accepted, 1', 'Preparing, 1', 'Out', 'Done']) await page.getByRole('button', { name, exact: true }).waitFor();
      await tabs.getByRole('button', { name: 'Orders, 2 new', exact: true }).waitFor();
      assert.equal(await accept(0x1A1).evaluate(node => getComputedStyle(node).backgroundColor), primary, `${slug} accent colour`);
      await page.getByRole('img', { name: brandName, exact: true }).count();
      for (const button of [accept(0x1A1), page.getByRole('button', { name: `Details for ${ref(0x1A1)}`, exact: true })]) { const box = await button.boundingBox(); assert.ok(box.height >= 48 && box.width >= 48, 'card targets are at least 48px'); }
      assert.equal(await card(0x1A3).count(), 0, 'accepted orders are not under New');
      await mkdir('/tmp/review100', { recursive: true }); await mkdir('/tmp/review61', { recursive: true });
      await page.screenshot({ path: `/tmp/review100/${slug}-orders.png` });
      // Accept: version-checked transition, per-card in-flight disable, no double accept.
      let release; gate = new Promise(resolve => { release = resolve; });
      await accept(0x1A1).click();
      await page.waitForFunction(() => document.body.innerText.includes('Accepting'));
      assert.equal(await accept(0x1A1).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: `Details for ${ref(0x1A1)}`, exact: true }).isDisabled(), true);
      assert.equal(await accept(0x1A2).isDisabled(), false, 'other cards stay usable');
      await accept(0x1A1).click({ force: true, timeout: 500 }).catch(() => {});
      gate = null; release();
      await page.getByText(`Order ${ref(0x1A1)} updated to Accepted.`, { exact: true }).filter({ visible: true }).waitFor();
      assert.deepEqual(rpcCalls, [{ p_order_id: ids(0x1A1), p_status: 'accepted', p_expected_version: 1 }]);
      await page.getByRole('button', { name: 'New, 1', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Accepted, 2', exact: true }).waitFor();
      assert.equal(await card(0x1A1).count(), 0);
      // Another owner accepted the second order first: the stale accept is rejected, the queue reloads, nothing claims success.
      Object.assign(db.find(order => order.id === ids(0x1A2)), { status: 'accepted', version: 2 });
      await accept(0x1A2).click();
      await page.getByText(new RegExp(`^Order ${ref(0x1A2)} was not updated: .*Order was changed by someone else`)).filter({ visible: true }).waitFor();
      assert.equal(rpcCalls.at(-1).p_expected_version, 1);
      assert.equal(await page.getByText(`Order ${ref(0x1A2)} updated to Accepted.`).count(), 0, 'no false success');
      await page.getByText('No new orders', { exact: true }).waitFor();
      await page.getByText('Keep this app open. New orders appear here.', { exact: true }).waitFor();
      assert.equal(await accept(0x1A2).count(), 0);
      await page.getByRole('button', { name: 'Accepted, 3', exact: true }).waitFor();
      await page.screenshot({ path: `/tmp/review100/${slug}-empty.png` });
      // New orders arrive live, including while another tab is open; one subscription survives tab switches.
      assert.equal(activeSubscriptions(), 1);
      db.push(row(0x1A6, 'placed', 'Meera Salvi', 'Gandhi Chowk', 0, [['Veg thali', 1, 15000]]));
      pushChange();
      await accept(0x1A6).waitFor();
      await tabs.getByRole('button', { name: 'Orders, 1 new', exact: true }).waitFor();
      await tabs.getByRole('button', { name: /^Menu/ }).click();
      await page.getByRole('button', { name: 'Add dish', exact: true }).waitFor();
      db.push(row(0x1A7, 'placed', 'Omkar Patil', 'Bus Stand', 0, [['Sol kadhi', 3, 10000]]));
      pushChange();
      await tabs.getByRole('button', { name: 'Orders, 2 new', exact: true }).waitFor();
      await tabs.getByRole('button', { name: /^Today/ }).click(); await tabs.getByRole('button', { name: /^Orders/ }).click();
      await accept(0x1A7).waitFor(); await accept(0x1A6).waitFor();
      assert.equal(await page.getByRole('group', { name: /^Order (AMS|KDI)-/ }).count(), 2, 'no duplicate cards');
      assert.equal(joined.size, 1, 'exactly one orders subscription after tab switches');
      assert.equal(activeSubscriptions(), 1);
      await page.close();
      // Paused: the channel fails to join; Reconnect re-subscribes and refreshes without losing or duplicating cards.
      realtimeFail = true;
      page = await open();
      await accept(0x1A6).waitFor();
      await pill('Paused').waitFor();
      await page.getByText('Live updates paused.', { exact: false }).first().waitFor();
      await page.getByText('New orders may not show until you reconnect.', { exact: false }).first().waitFor();
      assert.equal(await page.getByRole('button', { name: 'Reconnect', exact: true }).evaluate(node => node.getBoundingClientRect().height >= 48), true);
      await page.screenshot({ path: `/tmp/review100/${slug}-paused.png` });
      db.push(row(0x1A8, 'placed', 'Late Customer', 'Ring Road', 0, [['Veg thali', 1, 15000]]));
      assert.equal(await accept(0x1A8).count(), 0, 'missed while paused');
      realtimeFail = false;
      await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
      await pill('Live').waitFor();
      await accept(0x1A8).waitFor();
      assert.equal(await page.getByText('Live updates paused.', { exact: false }).count(), 0);
      assert.equal(await page.getByRole('group', { name: /^Order (AMS|KDI)-/ }).count(), 3, 'reconnect keeps every card once');
      assert.equal(activeSubscriptions(), 1, 'reconnect leaves exactly one subscription');
      // ---- Order details (#101) ----
      await mkdir('/tmp/review101', { recursive: true });
      const find = n => db.find(order => order.id === ids(n));
      Object.assign(find(0x1A6), { customer_phone: '123' });
      Object.assign(find(0x1A3), { latitude: 17.7, longitude: 73.4, order_status_history: [{ status: 'placed', created_at: ago(12) }, { status: 'accepted', created_at: ago(10), order_status_actors: { actor_name: 'Suresh' } }] });
      pushChange(); await page.waitForTimeout(400);
      const detailsButton = n => page.getByRole('button', { name: `Details for ${ref(n)}`, exact: true });
      const panel = () => page.getByRole('dialog').first();
      const rpcFor = n => rpcCalls.filter(call => call.p_order_id === ids(n));
      // An unusable phone and no pin hide Call and Open in Maps; the state machine's first step is Accept order.
      await detailsButton(0x1A6).click();
      await focused(page, `Order ${ref(0x1A6)}`);
      await panel().getByText('123', { exact: true }).waitFor();
      assert.equal(await panel().getByRole('link', { name: /^Call /, exact: true }).count(), 0, 'no Call for an invalid phone');
      assert.equal(await panel().getByRole('link', { name: 'Open in Maps', exact: true }).count(), 0, 'no Maps without a pin');
      await panel().getByRole('button', { name: 'Accept order', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label, `Details for ${ref(0x1A6)}`);
      // Full details for an accepted order: contact, links, bill, history with the owner snapshot.
      await page.getByRole('button', { name: 'Accepted, 3', exact: true }).click();
      await detailsButton(0x1A3).click();
      await focused(page, `Order ${ref(0x1A3)}`);
      const view = panel();
      for (const text of ['Sneha Pawar', '9876543210', 'Market Yard', '1 × Fish curry meal', 'Collect in cash', 'Accepted by Suresh', 'Items', 'Delivery']) await view.getByText(text, { exact: true }).first().waitFor();
      // At 00:05 IST the accepted fixture (12 minutes old) belongs to yesterday.
      await view.getByText(midnight ? 'Placed 18 Nov, 11:53 pm' : 'Placed today, 11:48 am', { exact: true }).waitFor();
      await view.getByRole('heading', { name: 'History' }).waitFor();
      assert.equal(await view.getByText('Placed', { exact: true }).count(), 1, 'the placed step has no owner name');
      assert.equal(await view.getByText(/^Placed by /).count(), 0);
      await view.getByText('₹280').first().waitFor(); await view.getByText('₹310').first().waitFor();
      assert.equal(await view.getByRole('link', { name: /^Call /, exact: true }).getAttribute('href'), 'tel:+919876543210');
      assert.equal(await view.getByRole('link', { name: 'Open in Maps', exact: true }).getAttribute('href'), 'https://www.google.com/maps/search/?api=1&query=17.7,73.4');
      for (const control of [view.getByRole('link', { name: /^Call /, exact: true }), view.getByRole('link', { name: 'Open in Maps', exact: true }), page.getByRole('button', { name: 'Cancel order', exact: true }), page.getByRole('button', { name: 'Start preparing', exact: true })]) { const box = await control.boundingBox(); assert.ok(box.height >= 48 && box.width >= 48, 'details targets are at least 48px'); }
      assert.equal(await page.getByRole('button', { name: 'Start preparing', exact: true }).evaluate(node => getComputedStyle(node).backgroundColor), primary, `${slug} primary action colour`);
      await page.screenshot({ path: `/tmp/review101/${slug}-details.png` });
      // Another owner moved it on first: our stale step is refused, the screen reloads to the current state and says so.
      Object.assign(find(0x1A3), { status: 'preparing', version: 2 });
      await page.getByRole('button', { name: 'Start preparing', exact: true }).click();
      await page.getByText(new RegExp(`^Order ${ref(0x1A3)} was not updated: .*Order was changed by someone else`)).filter({ visible: true }).waitFor();
      assert.deepEqual(rpcFor(0x1A3), [{ p_order_id: ids(0x1A3), p_status: 'preparing', p_expected_version: 1 }]);
      assert.equal(await page.getByText(`Order ${ref(0x1A3)} updated to Preparing.`).count(), 0, 'no false success');
      await view.getByRole('status', { name: 'Status: Preparing' }).waitFor();
      // Next step uses the new version, is disabled while in flight and cannot be sent twice.
      let letGo; gate = new Promise(resolve => { letGo = resolve; });
      await page.getByRole('button', { name: 'Out for delivery', exact: true }).click();
      await page.getByRole('button', { name: 'Out for delivery', exact: true }).isDisabled();
      assert.equal(await page.getByRole('button', { name: 'Out for delivery', exact: true }).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: 'Cancel order', exact: true }).isDisabled(), true);
      await page.getByRole('button', { name: 'Out for delivery', exact: true }).click({ force: true, timeout: 500 }).catch(() => {});
      gate = null; letGo();
      await page.getByText(`Order ${ref(0x1A3)} updated to Out for delivery.`, { exact: true }).filter({ visible: true }).waitFor();
      assert.deepEqual(rpcFor(0x1A3).at(-1), { p_order_id: ids(0x1A3), p_status: 'out_for_delivery', p_expected_version: 2 });
      assert.equal(rpcFor(0x1A3).length, 2, 'one RPC per tap');
      assert.equal(await page.getByRole('button', { name: 'Cancel order', exact: true }).count(), 0, 'out for delivery cannot be cancelled');
      await page.getByRole('button', { name: 'Mark delivered', exact: true }).click();
      await view.getByRole('status', { name: 'Status: Delivered' }).waitFor();
      await view.getByText('This order was delivered. No further actions.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: /^(Mark delivered|Cancel order|Start preparing|Accept order)$/ }).filter({ visible: true }).count(), 0, 'terminal orders have no actions');
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.getByRole('button', { name: 'Done', exact: true }).waitFor();
      await detailsButton(0x1A3).waitFor();
      await focused(page, `Details for ${ref(0x1A3)}`); // the card moved to Done; focus still returns to it
      // Cancel sheet: focus moves in, Keep restores it, confirm sends one version-checked cancellation.
      await page.getByRole('button', { name: 'Preparing, 1', exact: true }).click();
      await detailsButton(0x1A4).click();
      await page.getByRole('button', { name: 'Cancel order', exact: true }).click();
      await focused(page, `Cancel order ${ref(0x1A4)}?`);
      const sheetTitle = await page.getByRole('heading', { name: `Cancel order ${ref(0x1A4)}?`, exact: true }).boundingBox();
      assert.ok(sheetTitle.y > page.viewportSize().height / 2, 'the cancel confirmation rises from the bottom as a sheet');
      // On a short screen the sheet stays within 90% of the height and scrolls to its buttons.
      const fullSize = page.viewportSize(); await page.setViewportSize({ width: fullSize.width, height: 300 });
      const hint = page.getByText('A quick call to say why helps, for example if a dish has run out.', { exact: true });
      await page.waitForTimeout(300);
      const shortTitle = await page.getByRole('heading', { name: `Cancel order ${ref(0x1A4)}?`, exact: true }).boundingBox();
      assert.ok(shortTitle.y >= 300 * 0.1 - 2, 'the sheet stays within 90% of a short screen instead of growing off the top');
      const keep = page.getByRole('button', { name: 'Keep the order', exact: true }); await keep.scrollIntoViewIfNeeded();
      const keepBox = await keep.boundingBox(); assert.ok(keepBox.y >= 0 && keepBox.y + keepBox.height <= 300, 'Keep is reachable by scrolling');
      assert.equal(await hint.locator('xpath=ancestor::div[1]/preceding-sibling::*[local-name()="svg"][@aria-hidden="true"]').count(), 1, 'the call-hint icon is hidden from assistive tech');
      await page.setViewportSize(fullSize);
      await page.getByText("Rahul More's order for ₹180 will be cancelled, and it will show as cancelled in their app. This can't be undone.", { exact: true }).waitFor();
      await page.getByText('A quick call to say why helps, for example if a dish has run out.', { exact: true }).waitFor();
      await page.screenshot({ path: `/tmp/review101/${slug}-cancel.png` });
      await page.getByRole('button', { name: 'Keep the order', exact: true }).click();
      await focused(page, 'Cancel order');
      assert.equal(rpcFor(0x1A4).length, 0);
      await page.getByRole('button', { name: 'Cancel order', exact: true }).click();
      gate = new Promise(resolve => { letGo = resolve; });
      await page.getByRole('button', { name: 'Cancel the order', exact: true }).click();
      await page.getByRole('status', { name: 'Status: Preparing' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Cancel order', exact: true }).isDisabled(), true, 'disabled while cancelling');
      gate = null; letGo();
      await page.getByText(`Order ${ref(0x1A4)} updated to Cancelled.`, { exact: true }).filter({ visible: true }).waitFor();
      assert.deepEqual(rpcFor(0x1A4), [{ p_order_id: ids(0x1A4), p_status: 'cancelled', p_expected_version: 1 }]);
      await page.getByRole('status', { name: 'Status: Cancelled' }).waitFor();
      await page.getByText('This order was cancelled. No further actions.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      // A retry after a lost response: the order is already cancelled, so the stale cancel is refused, nothing is cancelled twice, and the screen shows Cancelled.
      await page.getByRole('button', { name: 'New, 3', exact: true }).click();
      await detailsButton(0x1A7).click();
      await page.getByRole('button', { name: 'Cancel order', exact: true }).click();
      Object.assign(find(0x1A7), { status: 'cancelled', version: 2 });
      await page.getByRole('button', { name: 'Cancel the order', exact: true }).click();
      await page.getByText(new RegExp(`^Order ${ref(0x1A7)} was not updated: `)).filter({ visible: true }).waitFor();
      await page.getByRole('status', { name: 'Status: Cancelled' }).waitFor();
      assert.deepEqual(rpcFor(0x1A7).map(call => call.p_status), ['cancelled']);
      assert.equal(await page.getByRole('button', { name: 'Cancel order', exact: true }).count(), 0);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await detailsButton(0x1A5).click();
      await page.getByRole('dialog').first().getByText('This order was delivered. No further actions.', { exact: true }).waitFor();
      assert.equal(await page.getByText(new RegExp(`^Order ${ref(0x1A7)} was not updated`)).filter({ visible: true }).count(), 0, "another order's notice is not shown here");
      await page.screenshot({ path: `/tmp/review101/${slug}-details-wide.png` });
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      assert.deepEqual(unhandled, []); assert.deepEqual(errs, []);
      console.log(`PASS: ${slug} owners' Orders queue cards, accept, in-flight, conflict, empty, live badge, single subscription and Paused/Reconnect, plus order details (#101): contact/maps/bill/history, version-checked steps, conflict reload, cancel sheet, terminal state`);
      // Today tab (#61): India-time days, date-scoped labels, current outstanding, stale responses, error + Retry.
      const ownerTabs = page.getByRole('navigation', { name: 'Owner sections' });
      const [istToday, istYesterday] = [istDay(0), istDay(-1)], dayName = iso => `${Number(iso.slice(8))} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(iso.slice(5, 7)) - 1]}`;
      await ownerTabs.getByRole('button', { name: /^Today/ }).click();
      const today = text => page.getByText(text, { exact: true }).filter({ visible: true });
      await today('₹4,260').waitFor();
      for (const text of ['Collected', '11 orders delivered today', 'Still to collect now', '₹2,210', '6 open orders · all dates', 'Placed today', 'Delivered today', 'Cancelled today', 'Veg thali', '× 12', "Days run midnight to midnight, India time. Cancelled orders aren't counted in cash."]) await today(text).waitFor();
      await page.getByRole('heading', { name: 'Most ordered', level: 2 }).waitFor();
      assert.deepEqual(summaryCalls.at(-1), { p_business_slug: slug }, 'today sends no p_date');
      assert.equal(await page.getByRole('button', { name: `Today, ${dayName(istToday)}`, exact: true }).getAttribute('aria-pressed'), 'true');
      for (const name of [`Today, ${dayName(istToday)}`, 'Yesterday', 'Pick a date']) { const box = await page.getByRole('button', { name, exact: true }).boundingBox(); assert.ok(box.height >= 48, 'chips are at least 48px tall'); }
      // #114 p. 11: the day chips sit in the compact header (brand header fill), above the cash card, not in the scrolling body.
      const chipGroup = page.getByRole('group', { name: 'Choose a day', exact: true }).filter({ visible: true });
      assert.equal(await chipGroup.evaluate(el => { for (let node = el; node; node = node.parentElement) { const color = getComputedStyle(node).backgroundColor; if (color !== 'rgba(0, 0, 0, 0)') return color; } return ''; }), slug === 'kokani-dine-inn' ? 'rgb(16, 48, 43)' : 'rgb(255, 248, 240)', 'day chips are on the header fill');
      const [chipBox, cashBox] = [await chipGroup.boundingBox(), await today('CASH').boundingBox()];
      assert.ok(chipBox.y + chipBox.height <= cashBox.y, 'day chips are above the cash card');
      assert.ok(chipBox.y < 140, 'day chips sit in the compact header region');
      await today('Placed today').waitFor();
      assert.equal(await page.getByText(brandName === 'Ammu Sammu' ? 'Kokani' : 'Ammu', { exact: false }).filter({ visible: true }).count(), 0, 'the other brand is never shown');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: `/tmp/review61/${slug}-today.png` });
      // Yesterday: p_date is the India-time yesterday; labels follow the day; outstanding stays current.
      await page.getByRole('button', { name: 'Yesterday', exact: true }).click();
      await today('Delivered yesterday').waitFor(); await today('Collected yesterday').waitFor(); await today('₹1,880.50').waitFor(); await today('Fish curry meal').waitFor();
      assert.deepEqual(summaryCalls.at(-1), { p_business_slug: slug, p_date: istYesterday });
      assert.equal(await page.getByRole('button', { name: 'Yesterday', exact: true }).getAttribute('aria-pressed'), 'true');
      await today('Still to collect now').waitFor(); await today('₹2,210').waitFor();
      // Picked date (native input, max = today IST).
      await page.getByRole('button', { name: 'Pick a date', exact: true }).click();
      const input = page.getByLabel('Choose a day', { exact: true }).and(page.locator('input'));
      await input.waitFor(); assert.equal(await input.getAttribute('max'), istToday);
      await today(`Delivered on ${dayName(istDay(-2))}`).waitFor();
      assert.deepEqual(summaryCalls.at(-1), { p_business_slug: slug, p_date: istDay(-2) });
      await input.fill('2026-11-10');
      await today('Delivered on 10 Nov').waitFor(); await today('1 order delivered on 10 Nov').waitFor();
      assert.deepEqual(summaryCalls.at(-1), { p_business_slug: slug, p_date: '2026-11-10' });
      await page.screenshot({ path: `/tmp/review61/${slug}-today-picked.png` });
      // Empty day: zeros and "No dishes ordered".
      await input.fill('2026-11-01');
      await today('No dishes ordered').waitFor(); await today('₹0').first().waitFor();
      assert.equal(await page.getByRole('group', { name: 'Placed on 1 Nov: 0', exact: true }).count(), 1);
      // Stale responses: leave a slow picked-day request, switch to Today, the slow answer must not replace it.
      let releaseSlow; summaryGate = { '2026-11-05': new Promise(resolve => { releaseSlow = resolve; }) };
      await input.fill('2026-11-05');
      await page.getByRole('button', { name: new RegExp(`^Today, ${dayName(istToday)}`) }).click();
      await today('Collected').waitFor(); releaseSlow(); summaryGate = null;
      await page.waitForTimeout(150);
      assert.equal(await today('Collected on 5 Nov').count(), 0, 'a stale response is ignored');
      await today('Collected').waitFor();
      // Error with Retry, then recovery.
      summaryFail = true;
      await page.getByRole('button', { name: 'Yesterday', exact: true }).click();
      await page.getByText('Could not load the summary', { exact: true }).filter({ visible: true }).waitFor();
      summaryFail = false;
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await today('Collected yesterday').waitFor();
      await ownerTabs.getByRole('button', { name: /^Orders/ }).click();
      await page.getByRole('button', { name: 'New, 2', exact: true }).waitFor();
      await ownerTabs.getByRole('button', { name: /^Today/ }).click();
      await today('Collected').waitFor();
      assert.deepEqual(summaryCalls.at(-1), { p_business_slug: slug }, 'returning to the tab starts on today');
      assert.deepEqual(unhandled, []); assert.deepEqual(errs, []);
      console.log(`PASS: ${slug} owners' Today tab (#61): India-time chips, rpc/daily_summary params, labels, picked date, empty, stale-response guard, error/Retry`);
    } finally { await ctx.close(); await owner.close(); }
  }
} finally { await browser.close(); }
