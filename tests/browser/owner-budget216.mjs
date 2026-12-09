import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';

// #216: the owners' Settings > Customer order limit screen, through each built brand's real admin export and the installed SDK.
// Synthetic HTTP only: owner_check_order_budget, owner_reset_order_budget, a minimal owner sign-in and the realtime socket.
const api = 'https://market-fixture.supabase.co';
const shots = process.env.B216_SHOTS || 'dist/browser';
const visible = locator => locator.filter({ visible: true });
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const suresh = { id: '21600000-0000-4000-8000-000000000001', phone: '919820044556', name: 'Suresh Pawar' };
const userOf = person => ({ id: person.id, phone: person.phone, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' });
const sessionOf = person => ({ access_token: `${part({ alg: 'HS256' })}.${part({ sub: person.id, aud: 'authenticated', role: 'authenticated', session_id: person.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: person.id, expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user: userOf(person) });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const eventually = async (check, message = 'condition') => { for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(done => setTimeout(done, 50)); } assert.fail(`timed out: ${message}`); };
const rpcError = (code, details, status = 400) => ({ status, body: { code, message: 'SERVER TEXT MUST NOT SHOW', details, hint: null } });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir(shots, { recursive: true });
const errors = [];
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const admin = await serveWeb(`apps/${slug}-admin/dist/web`);
    const name = brand ? 'Kokani Dine Inn' : 'Ammu Sammu', businessId = `21600000-0000-4000-8000-0000000000b${brand + 1}`;
    const business = { id: businessId, slug, name, delivery_fee_paise: 3000, min_order_paise: 15000, is_demo: false, ordering_enabled: true, accepting_orders: true, contact_phone: '+919820044556', whatsapp_phone: '+919820044556', settings_version: 3, order_prefix: brand ? 'KDI' : 'AMS', service_area_source: 'owner survey', service_area_version: 'radius-2500m', service_area_verified_at: '2026-11-10T00:00:00Z' };
    // One customer of this restaurant; every other number is "not found".
    const customer = { phone: '+919876543210', used: 12, limit: 50, oldest: new Date(Date.now() - 25 * 60000).toISOString() };
    const calls = { checks: [], resets: [], external: [] };
    const control = { checkQueue: [], resetQueue: [], checkGate: null };
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    try {
      await context.addInitScript(({ slug, value }) => { if (!localStorage.getItem('216-seeded')) { localStorage.setItem(`market:https%3A%2F%2Fmarket-fixture.supabase.co:${slug}:admin`, JSON.stringify(value)); localStorage.setItem('216-seeded', '1'); } }, { slug, value: sessionOf(suresh) });
      await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
        const data = JSON.parse(String(message)), array = Array.isArray(data);
        const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
        if (!['phx_join', 'heartbeat', 'phx_leave'].includes(event)) return;
        const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 })) } };
        socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
      }));
      const answer = (body, reset) => {
        if (body.p_customer_phone !== customer.phone) return { found: false };
        if (reset) { const used = customer.used; customer.used = 0; return { found: true, reset: true, used: 0, limit: customer.limit, window_resets_at: null, phone_last4: '3210', _before: used }; }
        return { found: true, reset: false, used: customer.used, limit: customer.limit, window_resets_at: customer.used ? new Date(new Date(customer.oldest).getTime() + 3600000).toISOString() : null, phone_last4: '3210' };
      };
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (url.origin === admin.url) return route.fallback();
        if (url.origin !== api) { calls.external.push(url.href); return route.abort(); }
        const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        if (path === '/auth/v1/token') return json(sessionOf(suresh));
        if (path === '/auth/v1/user') return json(userOf(suresh));
        if (path === '/auth/v1/logout') return route.fulfill({ status: 204 });
        if (path === '/functions/v1/request-owner-code') return json({ ok: true });
        if (path === '/rest/v1/businesses') return json(business);
        if (path === '/rest/v1/business_memberships') return json({ business_id: businessId, user_id: suresh.id, role: 'admin', display_name: suresh.name });
        if (['/rest/v1/menu_items', '/rest/v1/menu_categories', '/rest/v1/orders'].includes(path)) return json([]);
        const reset = path === '/rest/v1/rpc/owner_reset_order_budget';
        if (reset || path === '/rest/v1/rpc/owner_check_order_budget') {
          const body = request.postDataJSON(), record = { body, authorization: request.headers().authorization };
          (reset ? calls.resets : calls.checks).push(record);
          if (!reset && control.checkGate) { const gate = control.checkGate; control.checkGate = null; gate.arrived.resolve(); await gate.release.promise; }
          const reply = (reset ? control.resetQueue : control.checkQueue).shift() ?? 'ok';
          if (reply === 'abort') return route.abort('connectionrefused');
          if (reply !== 'ok') return json(reply.body, reply.status);
          const { _before, ...out } = answer(body, reset);
          return json(out);
        }
        throw new Error(`Unexpected fixture request ${request.method()} ${path}`);
      });
      const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(`${slug}: ${error.message}`));
      const button = label => visible(page.getByRole('button', { name: label, exact: true }));
      const text = label => visible(page.getByText(label, { exact: true }));
      const field = () => visible(page.getByLabel("Customer's mobile number", { exact: true }));
      const alerts = () => visible(page.getByRole('alert')).filter({ hasText: /\S/ });
      const activeId = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName);
      const heading = () => visible(page.getByRole('heading', { name: 'Customer order limit', level: 1, exact: true }));
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      const bodyText = () => page.evaluate(() => document.body.innerText);
      const shot = async file => { for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) { await page.setViewportSize(size); await page.waitForTimeout(400); await page.screenshot({ path: `${shots}/${slug}-order-limit-${file}-${size.width}.png` }); } await page.setViewportSize({ width: 390, height: 844 }); };
      const open = async () => { await button('Customer order limit').click(); await heading().waitFor(); };
      const back = async () => { await button('Back to Settings').click(); await button('Settings').first().waitFor(); };
      const lookup = async phone => { await field().fill(phone); await button('Check').click(); };
      const FOUND = 'ending 3210 · 12 of 50 orders in the last hour';

      await page.goto(admin.url, { waitUntil: 'networkidle' });
      await button('Settings').click();
      await text('Check or reset a customer\'s hourly order limit').waitFor();
      assert.ok((await button('Customer order limit').boundingBox()).height >= 44, 'the Settings row is a full-size target');
      await open();
      await text('Customers can place a limited number of orders each hour. If someone was stopped by mistake, look them up here and reset their limit.').waitFor();
      await text('The number they sign in with.').waitFor();
      assert.equal(await field().getAttribute('aria-describedby'), 'order-budget-phone-hint');
      assert.equal(await button('Reset limit').count(), 0, 'nothing to reset before a lookup');
      assert.ok((await button('Check').boundingBox()).height >= 44);
      assert.doesNotMatch(await bodyText(), /\b20\b/, 'no stale limit of 20 anywhere');
      await shot('start');

      // Local check: nothing is sent, the field is flagged and focused.
      await button('Check').click(); await text('Enter a 10-digit Indian mobile number.').waitFor();
      assert.equal(await field().getAttribute('aria-invalid'), 'true'); await eventually(async () => await activeId() === "Customer's mobile number", 'focus on the field');
      await field().fill('12345'); await button('Check').click(); await text('Enter a 10-digit Indian mobile number.').waitFor();
      assert.equal(calls.checks.length, 0, 'nothing sent for an invalid number');

      // Loading: the button is busy and disabled and a second press sends nothing.
      const gate = { arrived: deferred(), release: deferred() }; control.checkGate = gate;
      await field().fill('98765 43210'); await button('Check').click(); await gate.arrived.promise;
      await text('Checking the limit').waitFor(); assert.equal(await button('Checking').isDisabled(), true);
      await button('Checking').click({ force: true, timeout: 1000 }).catch(() => {}); await field().press('Enter', { timeout: 1000 }).catch(() => {});
      assert.equal(calls.checks.length, 1, 'no double submit');
      gate.release.resolve(); await text(FOUND).waitFor();
      assert.deepEqual(calls.checks[0].body, { p_business_slug: slug, p_customer_phone: '+919876543210' }); assert.match(calls.checks[0].authorization, /^Bearer /);
      const shown = await bodyText();
      assert.match(shown, /The oldest of these orders leaves the hour at \d{1,2}:\d{2} [ap]m\./);
      assert.doesNotMatch(shown, /9876543210|\+91 ?98765/, 'the result never repeats the full number');
      assert.ok((await button('Reset limit').boundingBox()).height >= 44);
      await shot('found');
      // Editing the number clears the result.
      await field().fill('98765 4321'); assert.equal(await text(FOUND).count(), 0, 'a stale result is cleared when the number changes'); assert.equal(await button('Reset limit').count(), 0);

      // Not found: one fixed sentence that says nothing about accounts, whatever the reason.
      await lookup('98765 00000'); await text('No customer found for this restaurant. Check the number and try again.').waitFor();
      assert.equal(await button('Reset limit').count(), 0);
      assert.doesNotMatch(await bodyText(), /account|exist|regist|linked|another restaurant|deleted/i, 'not found discloses nothing about accounts');
      assert.deepEqual(calls.checks.at(-1).body, { p_business_slug: slug, p_customer_phone: '+919876500000' });
      await shot('not-found');

      // Rate limited, server error, network failure: fixed copy, never server text.
      control.checkQueue.push(rpcError('PT429', 'RATE_LIMITED', 429)); await lookup('98765 43210');
      await alerts().filter({ hasText: 'Too many lookups. Try again in a little while.' }).waitFor();
      await shot('rate-limited');
      control.checkQueue.push(rpcError('XX000', null, 500)); await button('Check').click();
      await alerts().filter({ hasText: 'Could not check the limit. Check your connection and try again.' }).waitFor();
      control.checkQueue.push('abort'); await button('Check').click();
      await alerts().filter({ hasText: 'Could not reach the server. Check your connection and try again.' }).waitFor();
      assert.doesNotMatch(await bodyText(), /SERVER TEXT/);
      assert.equal(await field().inputValue(), '98765 43210', 'the number is kept');
      await button('Check').click(); await text(FOUND).waitFor();

      // Reset: the confirm sheet takes focus on Cancel; Escape and Cancel send nothing and return focus.
      await button('Reset limit').click();
      await visible(page.getByRole('heading', { name: 'Reset the order limit for the number ending 3210?' })).waitFor();
      await text('They can place orders again straight away. Their existing orders are kept, and this reset is recorded.').waitFor();
      await eventually(async () => await activeId() === 'order-budget-reset-cancel', 'Cancel focused');
      await shot('confirm');
      await page.getByRole('dialog').waitFor(); await page.keyboard.press('Escape');
      await visible(page.getByRole('heading', { name: 'Reset the order limit for the number ending 3210?' })).waitFor({ state: 'hidden' });
      await eventually(async () => await activeId() === 'Reset limit', 'focus back on Reset limit');
      await button('Reset limit').click(); await button('Cancel').click(); await button('Reset').waitFor({ state: 'hidden' });
      assert.equal(calls.resets.length, 0, 'Escape and Cancel send nothing'); assert.equal(customer.used, 12);
      // A failed reset keeps the sheet open with retry copy; the retry resets.
      control.resetQueue.push('abort'); await button('Reset limit').click(); await button('Reset').click();
      await alerts().filter({ hasText: 'Could not reach the server. Check your connection and try again.' }).waitFor(); await button('Cancel').waitFor();
      assert.equal(customer.used, 12);
      await button('Reset').click(); await text('Limit reset. The customer ending 3210 can order again.').waitFor();
      assert.deepEqual(calls.resets.at(-1).body, { p_business_slug: slug, p_customer_phone: '+919876543210' }); assert.match(calls.resets.at(-1).authorization, /^Bearer /);
      await text('ending 3210 · 0 of 50 orders in the last hour').waitFor(); await text('Nothing to reset. This customer can order now.').waitFor();
      assert.equal(await button('Reset limit').count(), 0); assert.equal(await visible(page.getByRole('status')).filter({ hasText: 'Limit reset.' }).count(), 1, 'announced in a live region');
      assert.equal(calls.resets.length, 2); await shot('reset-done');
      assert.equal(await overflow() <= 0, true, 'no sideways scroll at 390');

      // Access lost while checking: the lock copy replaces the form and no result stays on screen.
      control.checkQueue.push(rpcError('42501', 'OWNER_ACCESS_REQUIRED', 403)); await button('Check').click();
      await text('You are no longer an owner of this restaurant. Sign in again.').waitFor();
      assert.equal(await field().count(), 0, 'no form after access is lost'); assert.equal(await button('Check').count(), 0); await shot('locked');
      // Leaving and coming back starts clean.
      await back(); await open(); assert.equal(await field().inputValue(), ''); assert.equal(await text(FOUND).count(), 0);
      // A reset refused because access was lost under the sheet locks too.
      customer.used = 12; await lookup('98765 43210'); await text(FOUND).waitFor();
      control.resetQueue.push(rpcError('42501', 'OWNER_ACCESS_REQUIRED', 403)); await button('Reset limit').click(); await button('Reset').click();
      await text('You are no longer an owner of this restaurant. Sign in again.').waitFor(); await button('Reset').waitFor({ state: 'hidden' });
      assert.equal(customer.used, 12);
      assert.deepEqual(calls.external, [], 'no third-party requests');
      console.log(`PASS: ${slug} customer order limit (#216): Settings row, local check, loading with no double submit, result line and window time, not found with no account wording, rate limit/error/network copy, confirm sheet with Cancel focused, Escape and Cancel send nothing, failed then successful reset, live-region announcement, access lost on check and reset, clean reopen, 390 and 1280`);
    } finally { await context.close(); await admin.close(); }
  }
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
