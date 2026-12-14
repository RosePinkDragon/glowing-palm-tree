import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';

// #59 slice C3: the owners' Settings > Owners screen, through each built brand's real admin export and the installed SDK.
// Synthetic HTTP only: list_owners, list_owner_events, remove_owner, the add-owner function, a minimal owner sign-in and the realtime socket.
const api = 'https://market-fixture.supabase.co';
const shots = process.env.W59C_SHOTS || 'dist/browser';
const visible = locator => locator.filter({ visible: true });
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const people = {
  suresh: { id: '59c00000-0000-4000-8000-000000000001', phone: '919820044556', name: 'Suresh Pawar' },
  meena: { id: '59c00000-0000-4000-8000-000000000002', phone: '919820077881', name: 'Meena Pawar' },
  aarav: { id: '59c00000-0000-4000-8000-000000000003', phone: '919820099990', name: 'Aarav Kulkarni' },
  rahul: { id: '59c00000-0000-4000-8000-000000000004', phone: '919820011223', name: 'Rahul Pawar' },
};
const userOf = person => ({ id: person.id, phone: person.phone, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' });
const sessionOf = person => ({ access_token: `${part({ alg: 'HS256' })}.${part({ sub: person.id, aud: 'authenticated', role: 'authenticated', session_id: person.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: person.id, expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user: userOf(person) });
const callerOf = request => { try { return JSON.parse(Buffer.from(request.headers().authorization.replace('Bearer ', '').split('.')[1], 'base64url').toString()).sub; } catch { return null; } };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const eventually = async (check, message = 'condition') => { for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(done => setTimeout(done, 50)); } assert.fail(`timed out: ${message}`); };
const daysAgo = days => new Date(Date.now() - days * 86400000).toISOString();
const dateText = iso => { const date = new Date(iso), zone = 'Asia/Kolkata'; const year = value => new Intl.DateTimeFormat('en-IN', { timeZone: zone, year: 'numeric' }).format(value); return new Intl.DateTimeFormat('en-IN', { timeZone: zone, day: 'numeric', month: 'short', ...(year(date) === year(new Date()) ? {} : { year: 'numeric' }) }).format(date); };
const rpcError = (code, details, status = 400) => ({ status, body: { code, message: details, details, hint: null } });
const fnError = (error, status = 400) => ({ status, body: { ok: false, error } });
const LONG = 'W'.repeat(120);
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir(shots, { recursive: true });
const errors = [];
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const admin = await serveWeb(`apps/${slug}-admin/dist/web`);
    const name = brand ? 'Kokani Dine Inn' : 'Ammu Sammu', businessId = `59d00000-0000-4000-8000-00000000000${brand + 1}`;
    const business = { id: businessId, slug, name, delivery_fee_paise: 3000, min_order_paise: 15000, is_demo: false, ordering_enabled: true, accepting_orders: true, contact_phone: '+919820044556', whatsapp_phone: '+919820044556', settings_version: 3, order_prefix: brand ? 'KDI' : 'AMS', service_area_source: 'owner survey', service_area_version: 'radius-2500m', service_area_verified_at: '2026-11-10T00:00:00Z' };
    // One restaurant's owners as seen by Suresh, and a different one for Aarav (the account-switch case).
    const world = { [people.suresh.id]: { members: [{ person: people.suresh, last4: '4556', added: daysAgo(40) }, { person: people.meena, last4: '7881', added: daysAgo(3) }], events: [{ id: 2, action: 'added', actor_name: 'Suresh Pawar', target_name: 'Meena Pawar', target_phone_last4: '7881', created_at: daysAgo(3) }, { id: 1, action: 'removed', actor_name: 'Former owner', target_name: 'Raj Kulkarni', target_phone_last4: null, created_at: daysAgo(9) }] },
      [people.aarav.id]: { members: [{ person: people.aarav, last4: '9990', added: daysAgo(5) }], events: [] } };
    const calls = { list: [], events: [], adds: [], removes: [], logouts: 0 };
    const control = { list: 'ok', events: 'ok', addQueue: [], removeQueue: [], listGate: null, addGate: null, user: people.suresh, external: [] };
    let nextEvent = 100;
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    try {
      await context.addInitScript(({ slug, value }) => { if (!localStorage.getItem('59c-seeded')) { localStorage.setItem(`market:https%3A%2F%2Fmarket-fixture.supabase.co:${slug}:admin`, JSON.stringify(value)); localStorage.setItem('59c-seeded', '1'); } }, { slug, value: sessionOf(people.suresh) });
      await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
        const data = JSON.parse(String(message)), array = Array.isArray(data);
        const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
        if (!['phx_join', 'heartbeat', 'phx_leave'].includes(event)) return;
        const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 })) } };
        socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
      }));
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (url.origin === admin.url) return route.fallback();
        if (url.origin !== api) { control.external.push(url.href); return route.abort(); }
        const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        const caller = callerOf(request), mine = world[caller];
        const person = Object.values(people).find(p => p.id === caller);
        if (path === '/auth/v1/token') { const who = Object.values(people).find(p => p.id === request.postDataJSON()?.refresh_token) ?? people.suresh; return json(sessionOf(who)); }
        if (path === '/auth/v1/user') return person ? json(userOf(person)) : json({ code: 401, msg: 'bad' }, 401);
        if (path === '/auth/v1/logout') { calls.logouts++; return route.fulfill({ status: 204 }); }
        if (path === '/functions/v1/request-owner-code') return json({ ok: true });
        if (path === '/auth/v1/verify') return json(sessionOf(people.aarav));
        if (path === '/rest/v1/businesses') return json(business);
        if (path === '/rest/v1/business_memberships') return json({ business_id: businessId, user_id: caller, role: 'admin', display_name: person?.name ?? null });
        if (['/rest/v1/menu_items', '/rest/v1/menu_categories', '/rest/v1/orders'].includes(path)) return json([]);
        if (path === '/rest/v1/rpc/list_owners') {
          calls.list.push({ caller, body: request.postDataJSON(), authorization: request.headers().authorization });
          const gate = control.listGate; if (gate && caller === people.suresh.id) { control.listGate = null; gate.arrived.resolve(); await gate.release.promise; }
          if (control.list === 'fail') return json({ code: 'XX000', message: 'boom', details: null, hint: null }, 500);
          if (control.list === 'forbidden') return json({ code: '42501', message: 'not an owner', details: null, hint: null }, 403);
          if (control.list === 'signin') return json({ code: 'PGRST301', message: 'JWT expired', details: null, hint: null }, 401);
          return json(mine.members.map(m => ({ user_id: m.person.id, display_name: m.name ?? m.person.name, phone_last4: m.last4, is_self: m.person.id === caller, added_at: m.added })));
        }
        if (path === '/rest/v1/rpc/list_owner_events') { calls.events.push(request.postDataJSON()); if (control.events === 'fail') return json({ code: 'XX000', message: 'boom', details: null, hint: null }, 500); return json(mine.events); }
        if (path === '/rest/v1/rpc/remove_owner') {
          const body = request.postDataJSON(); calls.removes.push({ body, authorization: request.headers().authorization });
          const reply = control.removeQueue.shift() ?? 'ok';
          if (reply === 'abort') return route.abort('connectionrefused');
          if (reply !== 'ok') return json(reply.body, reply.status);
          const gone = mine.members.find(m => m.person.id === body.p_user_id);
          mine.members = mine.members.filter(m => m !== gone);
          mine.events.unshift({ id: nextEvent++, action: 'removed', actor_name: world[caller].members.find(m => m.person.id === caller).person.name, target_name: gone.name ?? gone.person.name, target_phone_last4: gone.last4, created_at: new Date().toISOString() });
          return json({ removed: true, user_id: body.p_user_id, removed_at: new Date().toISOString() });
        }
        if (path === '/functions/v1/add-owner') {
          const body = request.postDataJSON(); calls.adds.push({ body, headers: request.headers() });
          const gate = control.addGate; if (gate) { control.addGate = null; gate.arrived.resolve(); await gate.release.promise; }
          const reply = control.addQueue.shift() ?? 'ok';
          if (reply === 'abort') return route.abort('connectionrefused');
          if (reply !== 'ok') return json(reply.body, reply.status);
          const last4 = body.phone.slice(-4);
          mine.members.push({ person: { id: `59c00000-0000-4000-8000-00000000${String(nextEvent).padStart(4, '0')}`, name: body.name }, name: body.name, last4, added: new Date().toISOString() });
          mine.events.unshift({ id: nextEvent++, action: 'added', actor_name: person.name, target_name: body.name, target_phone_last4: last4, created_at: new Date().toISOString() });
          return json({ ok: true });
        }
        throw new Error(`Unexpected fixture request ${request.method()} ${path}`);
      });
      const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(`${slug}: ${error.message}`));
      const button = label => visible(page.getByRole('button', { name: label, exact: true }));
      const text = label => visible(page.getByText(label, { exact: true }));
      const textLike = pattern => visible(page.getByText(pattern));
      const field = label => visible(page.getByLabel(label, { exact: true }));
      const alerts = () => visible(page.getByRole('alert')).filter({ hasText: /\S/ });
      const activeId = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName);
      const listHeading = () => visible(page.getByRole('heading', { name: 'Owners', level: 1, exact: true }));
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      const shot = async (locator, file) => { for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) { await page.setViewportSize(size); await locator.scrollIntoViewIfNeeded(); await page.waitForTimeout(500); await page.screenshot({ path: `${shots}/${slug}-owners-${file}-${size.width}.png` }); } await page.setViewportSize({ width: 390, height: 844 }); };
      const openOwners = async () => { await button('Owners').click(); await listHeading().waitFor(); };
      const back = async () => { await button('Back to Settings').click(); await button('Settings').first().waitFor(); };
      const fill = async (who, phone) => { await field('Name').fill(who); await field('Mobile number').fill(phone); };
      const ownersBody = () => page.evaluate(() => document.body.innerText);

      await page.goto(admin.url, { waitUntil: 'networkidle' });
      await button('Settings').click();
      // The Owners row is enabled; only the ring and test-alert placeholders still say "Coming soon".
      await text(`Who can manage ${name}`).waitFor();
      assert.equal(await text('Coming soon').count(), 2, 'Owners is no longer a placeholder');
      // Loading: the screen shows a loading state, then asks for the owners and the ten latest changes with the owner's token.
      const loadGate = { arrived: deferred(), release: deferred() }; control.listGate = loadGate;
      await button('Owners').click(); await listHeading().waitFor(); await loadGate.arrived.promise;
      await text('Loading owners').waitFor();
      assert.equal(await visible(page.getByLabel('Name', { exact: true })).count(), 0, 'no form while loading');
      loadGate.release.resolve();
      await text('Suresh Pawar (you)').waitFor();
      assert.deepEqual(calls.list[0].body, { p_business_slug: slug }); assert.match(calls.list[0].authorization, /^Bearer /);
      assert.deepEqual(calls.events[0], { p_business_slug: slug, p_limit: 10 });
      // List: "(you)" on the caller, "ending 7881" with the added date, Remove only on the other owner, never a full number.
      const world0 = world[people.suresh.id];
      await text(`ending 4556 · Added ${dateText(world0.members[0].added)}`).waitFor();
      await text('Meena Pawar').waitFor(); await text(`ending 7881 · Added ${dateText(world0.members[1].added)}`).waitFor();
      assert.equal(await visible(page.getByRole('button', { name: /^Remove / })).count(), 1);
      assert.equal(await button('Remove Meena Pawar').count(), 1); assert.equal(await button('Remove Suresh Pawar').count(), 0, 'no Remove on your own row');
      await text('Owners can see every order, customers\' names and phone numbers, and change the menu. Only add people you trust.').waitFor();
      const shown = await ownersBody(); assert.doesNotMatch(shown, /\b\d{10}\b|98200|\+91 ?\d/, 'a full phone number is never shown');
      // History: compact lines; "Former owner" shown as stored.
      await visible(page.getByRole('heading', { name: 'Recent changes' })).waitFor();
      await text(`Suresh Pawar added Meena Pawar (ending 7881) · ${dateText(world0.events[0].created_at)}`).waitFor();
      await text(`Former owner removed Raj Kulkarni · ${dateText(world0.events[1].created_at)}`).waitFor();
      assert.equal(await overflow() <= 0, true, 'no sideways scroll at 390');
      await shot(listHeading(), 'list');
      await shot(visible(page.getByRole('heading', { name: 'Recent changes' })), 'history');
      // Notes on the form.
      await textLike(/They sign in to the owners' app with this number and a WhatsApp code\. Only add numbers you've confirmed with the person\./).waitFor();
      await text('Up to 120 characters.').waitFor();
      assert.ok((await button('Add owner').boundingBox()).height >= 44); assert.ok((await button('Remove Meena Pawar').boundingBox()).height >= 44);

      // Local checks send nothing.
      await button('Add owner').click(); await text('Enter the owner\'s name.').waitFor();
      assert.equal(await field('Name').getAttribute('aria-invalid'), 'true'); await eventually(async () => await activeId() === 'Name', 'focus on Name');
      await fill('a'.repeat(121), '9820055667'); await button('Add owner').click(); await text('Use 120 characters or fewer.').waitFor();
      await fill('Kavya Pawar', '12345'); await button('Add owner').click(); await text('Enter a 10-digit Indian mobile number.').waitFor();
      assert.equal(await field('Mobile number').getAttribute('aria-invalid'), 'true'); await eventually(async () => await activeId() === 'Mobile number', 'focus on the number');
      assert.equal(calls.adds.length, 0, 'nothing sent for invalid input');

      // Field errors from the server, each next to its field with focus on it; typing clears them.
      await fill('Kavya Pawar', '98200 55667');
      const serverCases = [
        [fnError('invalid_phone'), 'Enter a 10-digit Indian mobile number.', 'Mobile number'],
        [fnError('invalid_display_name'), 'Enter a name of 1 to 120 characters without control or invisible characters.', 'Name'],
        [fnError('already_owner', 409), 'This person is already an owner.', 'Mobile number'],
        [fnError('target_pending_deletion', 409), 'This person\'s account is being deleted.', 'Mobile number'],
      ];
      for (const [reply, copy, focus] of serverCases) {
        const before = calls.adds.length; control.addQueue.push(reply); await button('Add owner').click(); await text(copy).waitFor();
        assert.equal(calls.adds.length, before + 1, copy); await eventually(async () => await activeId() === focus, `focus on ${focus}`);
        assert.equal(await field('Name').inputValue(), 'Kavya Pawar'); assert.equal(await field('Mobile number').inputValue(), '98200 55667', 'input kept');
      }
      assert.equal(await text('This person\'s account is being deleted.').count(), 1);
      await shot(visible(page.getByRole('heading', { name: 'Add an owner' })), 'add-error');
      await field('Mobile number').fill('98200 55668'); assert.equal(await text('This person\'s account is being deleted.').count(), 0, 'typing clears the field error');
      // Rate limited: try-later copy, input kept. Network failure: retry copy; the retry then succeeds.
      control.addQueue.push({ status: 429, body: { ok: false, error: 'rate_limited' } }); await button('Add owner').click();
      await alerts().filter({ hasText: 'Too many owners were added recently. Try again later.' }).waitFor();
      assert.equal(await field('Name').inputValue(), 'Kavya Pawar');
      control.addQueue.push('abort'); await button('Add owner').click();
      await alerts().filter({ hasText: 'Could not add the owner. Check your connection and try again.' }).waitFor();
      assert.equal(await field('Mobile number').inputValue(), '98200 55668');

      // Success: sent once with the exact body while locked, then the form clears, the list reloads and "Owner added" is announced.
      await fill('Rahul Pawar', '98200 11223');
      const addGate = { arrived: deferred(), release: deferred() }; control.addGate = addGate; const sent = calls.adds.length, loaded = calls.list.length;
      await button('Add owner').click(); await addGate.arrived.promise;
      await button('Adding owner').waitFor(); assert.equal(await button('Adding owner').isDisabled(), true);
      await button('Adding owner').click({ force: true, timeout: 1000 }).catch(() => {}); await field('Mobile number').press('Enter', { timeout: 1000 }).catch(() => {});
      assert.equal(calls.adds.length, sent + 1, 'no double submit');
      addGate.release.resolve(); await text('Owner added').waitFor();
      const added = calls.adds.at(-1); assert.deepEqual(added.body, { slug, phone: '+919820011223', name: 'Rahul Pawar' });
      assert.match(added.headers.authorization, /^Bearer /); assert.ok(added.headers.apikey);
      assert.equal(await visible(page.getByRole('status')).filter({ hasText: 'Owner added' }).count(), 1, 'announced in a live region');
      assert.equal(await field('Name').inputValue(), ''); assert.equal(await field('Mobile number').inputValue(), '', 'the form clears');
      await eventually(async () => calls.list.length > loaded, 'list reloaded');
      await text('Rahul Pawar').waitFor(); await text('ending 1223 · Added ' + dateText(new Date().toISOString())).waitFor();
      await text(`Suresh Pawar added Rahul Pawar (ending 1223) · ${dateText(new Date().toISOString())}`).waitFor();
      // 120 characters are accepted, and the long name wraps instead of pushing the Remove button off screen.
      await fill(LONG, '98200 66778'); await button('Add owner').click(); await text(LONG).waitFor();
      assert.equal(calls.adds.at(-1).body.name, LONG);
      for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
        await page.setViewportSize(size); assert.equal(await overflow() <= 0, true, `no sideways scroll at ${size.width} with a 120-character name`);
        const box = await button(`Remove ${LONG}`).boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= size.width, 'Remove stays on screen'); assert.ok((await text(LONG).boundingBox()).height > 30, 'the name wraps');
      }
      await page.setViewportSize({ width: 390, height: 844 });

      // #317: the confirmation sheet's title wraps a 120-character name; the title, the copy and both buttons stay fully inside the sheet and the screen.
      const longTitle = `Remove ${LONG} as an owner?`;
      for (const size of [{ width: 390, height: 844 }, { width: 360, height: 740 }]) {
        await page.setViewportSize(size);
        await button(`Remove ${LONG}`).click();
        const heading = visible(page.getByRole('heading', { name: longTitle, exact: true })); await heading.waitFor();
        await eventually(async () => await activeId() === 'owner-remove-cancel', `Cancel focused for the long name at ${size.width}`);
        const dialog = page.getByRole('dialog'); await dialog.waitFor();
        // Geometry is measured against the sheet's own scroll container (not the viewport), so a sheet that shrinks and scrolls cannot pass.
        const measure = () => button('Cancel').evaluate(cancel => {
          let box = cancel.parentElement; while (box && !['auto', 'scroll'].includes(getComputedStyle(box).overflowY)) box = box.parentElement;
          if (!box) return null;
          const rect = element => { const r = element?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; };
          return { container: rect(box), scroll: { scrollHeight: box.scrollHeight, clientHeight: box.clientHeight, scrollWidth: box.scrollWidth, clientWidth: box.clientWidth },
            title: rect(box.querySelector('[role="heading"]')), cancel: rect(cancel), confirm: rect(box.querySelector('[aria-label="Remove owner"]')), body: rect([...box.querySelectorAll('div')].find(el => el.textContent === 'They\'ll lose owner access to this restaurant only. Their customer account isn\'t affected.')) };
        });
        let g; await eventually(async () => { g = await measure(); return g && g.title && g.cancel && g.confirm && g.body; }, `sheet geometry at ${size.width}`);
        const within = (box, outer, label) => { assert.ok(box.x >= outer.x - 0.5 && box.x + box.width <= outer.x + outer.width + 0.5, `${label} stays within the sheet width at ${size.width} (x ${box.x}, w ${box.width}, sheet ${outer.x}+${outer.width})`); assert.ok(box.y >= outer.y - 0.5 && box.y + box.height <= outer.y + outer.height + 0.5, `${label} stays inside the sheet's visible area at ${size.height}px (y ${box.y}, h ${box.height}, sheet ${outer.y}+${outer.height})`); };
        assert.ok(g.container.y + g.container.height <= size.height + 0.5 && g.container.x >= 0 && g.container.x + g.container.width <= size.width + 0.5, 'the sheet itself is on screen');
        assert.ok(g.scroll.scrollHeight <= g.scroll.clientHeight + 1, `the sheet needs no scrolling to reach both buttons at ${size.width}x${size.height} (scrollHeight ${g.scroll.scrollHeight}, clientHeight ${g.scroll.clientHeight})`);
        assert.ok(g.scroll.scrollWidth <= g.scroll.clientWidth + 1, 'the sheet has no sideways scroll');
        for (const [box, label] of [[g.title, 'the title'], [g.body, 'the explanation'], [g.cancel, 'Cancel'], [g.confirm, 'Remove owner']]) within(box, g.container, label);
        assert.ok(g.title.height > 60, `the title wraps onto several lines (height ${g.title.height})`);
        assert.ok(g.cancel.width > size.width / 2 && g.confirm.width > size.width / 2, 'both buttons keep their full width');
        assert.ok(g.cancel.y + g.cancel.height <= g.confirm.y + 0.5, 'Cancel sits above Remove owner, not overlapping it');
        assert.ok(g.confirm.height >= 44 && g.cancel.height >= 44, 'both buttons keep a 44px target');
        assert.equal(await overflow() <= 0, true, `no sideways scroll behind the sheet at ${size.width}`);
        const panel = await dialog.evaluate(node => [...node.querySelectorAll('*')].filter(el => el.scrollWidth > el.clientWidth + 1).length);
        assert.equal(panel, 0, `nothing in the sheet is wider than its box at ${size.width}`);
        if (size.width === 390) await shot(heading, 'remove-long-name');
        await button('Cancel').click(); await heading.waitFor({ state: 'hidden' });
        await eventually(async () => await activeId() === `Remove ${LONG}`, 'focus back on the long name Remove');
      }
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(calls.removes.length, 0, 'the long-name sheet sent nothing');

      // Remove: confirm sheet with Cancel focused; Escape and Cancel send nothing and return focus to the Remove button.
      await button('Remove Meena Pawar').click();
      await visible(page.getByRole('heading', { name: 'Remove Meena Pawar as an owner?' })).waitFor();
      // #317: removal is per restaurant, so the copy says so and no longer mentions the whole owners' app.
      await text('They\'ll lose owner access to this restaurant only. Their customer account isn\'t affected.').waitFor();
      assert.equal(await textLike(/lose access to the owners' app/).count(), 0, 'the old whole-app copy is gone');
      await eventually(async () => await activeId() === 'owner-remove-cancel', 'Cancel focused');
      await shot(visible(page.getByRole('heading', { name: 'Remove Meena Pawar as an owner?' })), 'remove-confirm');
      await page.getByRole('dialog').waitFor(); // the modal takes keys once its fade-in has ended
      await page.keyboard.press('Escape'); await visible(page.getByRole('heading', { name: 'Remove Meena Pawar as an owner?' })).waitFor({ state: 'hidden' });
      await eventually(async () => await activeId() === 'Remove Meena Pawar', 'focus back on Remove');
      await button('Remove Meena Pawar').click(); await button('Cancel').click(); await button('Remove owner').waitFor({ state: 'hidden' });
      assert.equal(calls.removes.length, 0, 'nothing sent by Cancel');
      // Refused: last usable owner. The sheet closes with the reason and the list is unchanged.
      control.removeQueue.push(rpcError('P0001', 'LAST_USABLE_OWNER')); await button('Remove Meena Pawar').click(); await button('Remove owner').click();
      await alerts().filter({ hasText: 'You cannot remove the last owner. The restaurant needs at least one other owner whose account is not being deleted.' }).waitFor();
      await button('Remove owner').waitFor({ state: 'hidden' }); await text('Meena Pawar').waitFor(); assert.equal(calls.removes.length, 1);
      // Network failure keeps the sheet open with retry copy; the retry removes.
      control.removeQueue.push('abort'); await button('Remove Meena Pawar').click(); await button('Remove owner').click();
      await alerts().filter({ hasText: 'Could not remove the owner. Check your connection and try again.' }).waitFor(); await button('Cancel').waitFor();
      const reloaded = calls.list.length; await button('Remove owner').click(); await text('Owner removed').waitFor();
      assert.deepEqual(calls.removes.at(-1).body, { p_business_slug: slug, p_user_id: people.meena.id }); assert.match(calls.removes.at(-1).authorization, /^Bearer /);
      await button('Remove owner').waitFor({ state: 'hidden' }); await eventually(async () => calls.list.length > reloaded, 'list reloaded');
      await eventually(async () => await text('Meena Pawar').count() === 0, 'Meena gone');
      assert.equal(await visible(page.getByRole('status')).filter({ hasText: 'Owner removed' }).count(), 1);
      await text(`Suresh Pawar removed Meena Pawar (ending 7881) · ${dateText(new Date().toISOString())}`).waitFor();
      // Stale list: the person was already removed elsewhere, so say so and reload.
      control.removeQueue.push(rpcError('P0001', 'TARGET_NOT_OWNER')); const before = calls.list.length;
      await button('Remove Rahul Pawar').click(); await button('Remove owner').click();
      await alerts().filter({ hasText: 'This person is no longer an owner. The list has been reloaded.' }).waitFor(); await eventually(async () => calls.list.length > before, 'reloaded after TARGET_NOT_OWNER');

      // #317: a failed RELOAD (here after adding an owner) keeps the last list and shows the error inline with Retry; Retry restores the list.
      const rowsBefore = await visible(page.getByRole('button', { name: /^Remove / })).count(); assert.ok(rowsBefore >= 2);
      control.list = 'fail'; const listCalls = calls.list.length;
      await fill('Nisha Pawar', '98200 77009'); await button('Add owner').click(); await text('Owner added').waitFor();
      await eventually(async () => calls.list.length > listCalls, 'the reload was attempted');
      const inline = alerts().filter({ hasText: 'Could not refresh the owners. This list may be out of date.' }); await inline.waitFor();
      await text('Suresh Pawar (you)').waitFor(); await text('Rahul Pawar').waitFor(); await text(LONG).waitFor();
      assert.equal(await visible(page.getByRole('button', { name: /^Remove / })).count(), rowsBefore, 'every row is still listed');
      assert.equal(await text('Could not load owners').count(), 0, 'no full-screen error'); assert.equal(await text('Loading owners').count(), 0, 'no loading state');
      assert.equal(await inline.getByRole('button', { name: 'Retry', exact: true }).count(), 1, 'Retry is part of the inline error');
      assert.equal(await field('Name').isEnabled(), true, 'the form is still usable'); assert.equal(await overflow() <= 0, true, 'no sideways scroll with the inline error');
      await shot(inline, 'reload-failed');
      // Retrying while the server still fails keeps the list and the banner mounted (Retry disabled and "Retrying…", focus kept, one call per tap);
      // once it answers the list is refreshed and the banner goes.
      const retryButton = inline.getByRole('button', { name: 'Retry', exact: true });
      const retried = calls.list.length; const retryGate = { arrived: deferred(), release: deferred() }; control.listGate = retryGate;
      await retryButton.click(); await retryGate.arrived.promise;
      const retrying = inline.getByRole('button', { name: 'Retrying…', exact: true }); await retrying.waitFor();
      assert.equal(await retrying.isDisabled(), true, 'Retry is disabled while retrying'); assert.equal(await inline.count(), 1, 'the banner stays mounted while retrying');
      await retrying.click({ force: true, timeout: 1000 }).catch(() => {}); await retrying.click({ force: true, timeout: 1000 }).catch(() => {});
      assert.equal(await visible(page.getByRole('button', { name: /^Remove / })).count(), rowsBefore, 'rows kept while retrying');
      retryGate.release.resolve(); await retryButton.waitFor();
      await eventually(async () => await activeId() === 'owner-reload-retry', 'focus stays on Retry after a failed retry');
      assert.equal(calls.list.length, retried + 1, 'taps during the retry started no second list call');
      assert.equal(await visible(page.getByRole('button', { name: /^Remove / })).count(), rowsBefore, 'rows kept after a failed retry');
      assert.equal(await retryButton.isEnabled(), true, 'Retry is enabled again after the failure');
      control.list = 'ok'; await retryButton.click();
      await text('Nisha Pawar').waitFor(); await inline.waitFor({ state: 'hidden' });
      assert.equal(await visible(page.getByRole('button', { name: /^Remove / })).count(), rowsBefore + 1, 'the refreshed list has the new owner');
      await text('Suresh Pawar (you)').waitFor();
      // An events-only failure (the owners answer, recent changes do not) is not a failed reload: the list is current, there is no banner, and recent changes say so.
      control.events = 'fail'; const eventsCalls = calls.events.length;
      await fill('Pooja Pawar', '98200 77010'); await button('Add owner').click(); await text('Pooja Pawar').waitFor();
      await eventually(async () => calls.events.length > eventsCalls, 'recent changes were asked for again');
      await text('Could not load recent changes.').waitFor();
      assert.equal(await alerts().filter({ hasText: 'Could not refresh the owners' }).count(), 0, 'no reload banner for an events-only failure');
      assert.equal(await text('Could not load owners').count(), 0); control.events = 'ok';
      // A lock during a refresh still locks the screen: the session ended while the list was open.
      control.list = 'signin'; await fill('Omar Pawar', '98200 77011'); await button('Add owner').click();
      await text('Your session ended. Sign in again.').waitFor(); await text('Sign in again').waitFor();
      assert.equal(await text('Suresh Pawar (you)').count(), 0, 'no owner data after the lock'); assert.equal(await button('Add owner').count(), 0, 'no form after the lock');
      assert.equal(await alerts().filter({ hasText: 'Could not refresh the owners' }).count(), 0, 'a lock is not shown as a failed refresh');
      control.list = 'ok'; await back(); await openOwners(); await text('Suresh Pawar (you)').waitFor();

      // A failed load shows the error with Retry, then the list.
      await back(); control.list = 'fail'; await openOwners();
      await text('Could not load owners').waitFor(); await text('Could not load the owners. Check your connection and try again.').waitFor();
      assert.equal(await text('Suresh Pawar (you)').count(), 0, 'no list behind the error');
      const fullGate = { arrived: deferred(), release: deferred() }; control.listGate = fullGate; control.list = 'ok'; await button('Retry').click(); await fullGate.arrived.promise;
      await text('Loading owners').waitFor(); assert.equal(await text('Suresh Pawar (you)').count(), 0, 'Retry from the full error state starts a fresh load, not a kept list');
      assert.equal(await text('Could not load owners').count(), 0, 'the full error is replaced by the loading state');
      fullGate.release.resolve(); await text('Suresh Pawar (you)').waitFor();
      // Access lost: lock copy, no owner data, no form.
      await back(); control.list = 'forbidden'; await openOwners();
      await text('You are no longer an owner of this restaurant. Sign in again.').waitFor();
      assert.equal(await text('Suresh Pawar (you)').count(), 0); assert.equal(await button('Add owner').count(), 0);
      control.list = 'ok';
      // Session ended while adding: the same lock, and the list is hidden.
      await back(); await openOwners(); await text('Suresh Pawar (you)').waitFor();
      await fill('Kavya Pawar', '98200 55669'); control.addQueue.push({ status: 401, body: { ok: false, error: 'sign_in_required' } }); await button('Add owner').click();
      await text('Your session ended. Sign in again.').waitFor(); assert.equal(await text('Suresh Pawar (you)').count(), 0); assert.equal(await button('Add owner').count(), 0);

      // Identity: an answer still on its way for Suresh is dropped after a sign-out, and Aarav never sees Suresh's list.
      await back(); const lateGate = { arrived: deferred(), release: deferred() }; control.listGate = lateGate;
      await openOwners(); await lateGate.arrived.promise; await back();
      await button('Log out').click(); await visible(page.getByRole('button', { name: /^Get code/ })).waitFor();
      await field('Mobile number').fill('98200 99990'); await visible(page.getByRole('button', { name: /^Get code/ })).click();
      await field('6-digit code').fill('123456'); await button('Verify and continue').click();
      await button('Settings').click(); await text('Aarav Kulkarni').first().waitFor();
      await openOwners(); await text('Aarav Kulkarni (you)').waitFor();
      lateGate.release.resolve(); await new Promise(done => setTimeout(done, 400));
      const after = await ownersBody(); assert.doesNotMatch(after, /Suresh|Meena|Rahul|Kavya|WWWW/, 'the previous owner\'s list is never shown');
      assert.equal(await visible(page.getByRole('button', { name: /^Remove / })).count(), 0, 'a sole owner has nobody to remove');
      assert.ok(calls.list.some(call => call.caller === people.aarav.id), 'Aarav\'s own list was requested');
      await text('No changes yet.').waitFor();
      await shot(listHeading(), 'switched');
      assert.deepEqual(control.external, [], 'no third-party requests');
      console.log(`PASS: ${slug} owners screen (#59): list with (you) and no Remove on self, history lines, add (exact body, no double submit, form cleared, list reloaded, announced), field errors, rate limit and retry, remove confirm with Cancel focused, per-restaurant removal copy, 120-character name in the list and in the confirmation sheet (geometry at 390 and 360), a failed reload keeping the list with an inline error and Retry, load error and retry, access lost, identity switch, 390 and 1280`);
    } finally { await context.close(); await admin.close(); }
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
