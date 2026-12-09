import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';

// #202 criterion 6: where a device cannot dial, the number is plain text (with Copy) instead of a tel: link; touch devices keep the tel link.
// tel: links are NEVER clicked (headless Chromium hangs mouse input after a tel: navigation); only hrefs, text and Copy are asserted.
// Synthetic fixture numbers only. Set SHOTS_DIR to also write screenshots.
const api = 'https://market-fixture.supabase.co';
const shots = process.env.SHOTS_DIR;
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
if (shots) await mkdir(shots, { recursive: true });
const phones = {
  'ammu-sammu': { name: 'Ammu Sammu', contact_phone: '98765 43210', whatsapp_phone: '91234 56789', tel: 'tel:+919876543210', shown: '+91 98765 43210', copied: '+919876543210', wa: 'https://wa.me/919123456789' },
  'kokani-dine-inn': { name: 'Kokani Dine Inn', contact_phone: '99999 00011', whatsapp_phone: '99999 00022', tel: 'tel:+919999900011', shown: '+91 99999 00011', copied: '+919999900011', wa: 'https://wa.me/919999900022' },
};
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const customer = { id: '20200000-0000-4000-8000-0000000000c1', email: 'dial202@example.test', aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: customer.id, aud: 'authenticated', role: 'authenticated', session_id: customer.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: customer.id, expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user: customer };
const orderId = '20200000-0000-4000-8000-0000000000d1';
const category = { id: '20200000-0000-4000-8000-000000000001', name: 'Thalis', sort_order: 1 };
const dish = { id: '20200000-0000-4000-8000-000000000002', name: 'Veg thali', description: 'Synthetic fixture dish.', diet: 'veg', category_id: category.id, menu_categories: { name: category.name, sort_order: 1 }, price_paise: 18000, available: true, is_demo: false, is_featured: false, sort_order: 1, image_url: null };

for (const slug of Object.keys(phones)) {
  const own = phones[slug], other = Object.values(phones).find(value => value !== own), name = own.name;
  const server = await serveWeb(`apps/${slug}-customer/dist/web`);
  const business = { id: '20200000-0000-4000-8000-0000000000aa', slug, name, delivery_fee_paise: 3000, min_order_paise: 15000, is_demo: false, ordering_enabled: true, accepting_orders: true, contact_phone: own.contact_phone, whatsapp_phone: own.whatsapp_phone };
  const errors = [];
  const order = { id: orderId, order_number: `${slug === 'ammu-sammu' ? 'AMS' : 'KDI'}-202612000001`, business_id: business.id, customer_id: customer.id, status: 'placed', version: 1, created_at: '2026-12-01T06:30:00Z', subtotal_paise: 18000, delivery_fee_paise: 3000, total_paise: 21000, customer_name: 'Synthetic customer', customer_phone: '9876543210', delivery_address_line: 'Synthetic address', order_items: [], order_status_history: [{ status: 'placed', created_at: '2026-12-01T06:30:00Z' }] };
  // clipboard: 'granted' (default on desktop), 'none' (navigator.clipboard missing) or 'reject' (writeText rejects). signedIn seeds a customer session for the order page.
  const open = async (kind, path = '/', { clipboard = 'granted', signedIn = false } = {}) => {
    const desktop = kind === 'desktop';
    const context = await browser.newContext(desktop ? { viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' } : { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    if (desktop && clipboard === 'granted') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.url });
    if (clipboard === 'none') await context.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }));
    if (clipboard === 'reject') await context.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true }));
    if (signedIn) await context.addInitScript(({ slug, value }) => { localStorage.setItem(`market:https%3A%2F%2Fmarket-fixture.supabase.co:${slug}:customer`, JSON.stringify(value)); }, { slug, value: session });
    await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
      const data = JSON.parse(String(message)), array = Array.isArray(data);
      const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
      const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 })) } };
      if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
    }));
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === server.url) return route.fallback();
      assert.equal(url.origin, api, 'no unconfigured third-party calls');
      const json = value => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
      const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
      if (url.pathname === '/rest/v1/businesses') return json(business);
      if (url.pathname === '/rest/v1/menu_items') return json([dish]);
      if (url.pathname === '/rest/v1/menu_categories') return json([category]);
      if (url.pathname === '/auth/v1/token') return json(session);
      if (url.pathname === '/auth/v1/user') return json(signedIn ? customer : null);
      if (url.pathname === '/rest/v1/orders') return json(signedIn ? (url.searchParams.has('id') ? order : [order]) : []);
      throw new Error(`Unexpected dial fixture ${route.request().method()} ${url.pathname}`);
    });
    const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.url + path, { waitUntil: 'networkidle' });
    return { context, page };
  };
  const shot = (page, file) => shots ? page.screenshot({ path: `${shots}/${slug}-${file}.png` }) : Promise.resolve();
  const telLinks = page => page.locator('a[href^="tel:"]').count();
  const copyButton = scope => scope.getByRole('button', { name: /^(Copy|Copied) .* phone number$/ }).filter({ visible: true }).first();
  const focusedLabel = page => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  // The Copy button writes to the real clipboard; read it back, check the polite status, the state-tracking label, and that focus stays on the button.
  const checkCopy = async (page, scope) => {
    const copy = copyButton(scope);
    assert.equal(await copy.getAttribute('aria-label'), `Copy ${name} phone number`);
    assert.equal(await copy.innerText(), 'Copy');
    await copy.click();
    await page.getByRole('status').filter({ hasText: 'Number copied' }).waitFor({ state: 'attached' });
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), own.copied, 'clipboard holds the dialable number');
    assert.equal(await copy.innerText(), 'Copied');
    assert.equal(await copy.getAttribute('aria-label'), `Copied ${name} phone number`);
    assert.equal(await focusedLabel(page), `Copied ${name} phone number`, 'focus stays on the Copy button after a successful copy');
  };
  // A rejected write keeps the focused button, announces the failure and leaves the number selectable.
  const checkCopyRejected = async (page, scope) => {
    const copy = copyButton(scope);
    await copy.focus(); await copy.click();
    await page.getByRole('status').filter({ hasText: 'Couldn’t copy. Select the number to copy it.' }).waitFor({ state: 'attached' });
    assert.equal(await copy.count(), 1, 'Copy button stays after a failed write');
    assert.equal(await copy.innerText(), 'Copy');
    assert.equal(await focusedLabel(page), `Copy ${name} phone number`, 'focus stays on the Copy button after a failed write');
    assert.equal(await page.getByRole('status').filter({ hasText: 'Number copied' }).count(), 0);
  };
  try {
    // Desktop (fine pointer): text, no tel link, Copy works; WhatsApp and the other brand's number unaffected.
    {
      const { context, page } = await open('desktop');
      const strip = page.locator('#prefer-call');
      await strip.getByText('Prefer Call?', { exact: true }).waitFor();
      await strip.getByText(own.shown, { exact: true }).waitFor();
      assert.equal(await telLinks(page), 0, 'no tel: link on a desktop browser');
      assert.equal(await strip.getByRole('link', { name: `Call ${name}`, exact: true }).count(), 0);
      assert.equal(await strip.getByRole('link', { name: `WhatsApp ${name}`, exact: true }).getAttribute('href'), own.wa);
      assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches || matchMedia('(any-pointer: coarse)').matches), false);
      const selectable = await strip.getByText(own.shown, { exact: true }).evaluate(node => getComputedStyle(node).userSelect);
      assert.notEqual(selectable, 'none', 'number text is selectable');
      assert.equal((await page.content()).replace(/\D/g, '').includes(other.tel.replace(/\D/g, '').slice(2)), false, "never the other brand's number");
      await shot(page, 'prefer-call-desktop');
      await checkCopy(page, strip);
      // Ordering is untouched.
      await page.locator('#regular-menu').getByRole('button', { name: 'Add to cart', exact: true }).first().click();
      await page.getByRole('button', { name: /^Cart \(1\)/ }).waitFor();
      assert.deepEqual(errors, []); await context.close();
    }
    // Desktop without a clipboard: the number stays, Copy is hidden. A rejected write: Copy stays and says so.
    {
      const { context, page } = await open('desktop', '/', { clipboard: 'none' });
      await page.locator('#prefer-call').getByText(own.shown, { exact: true }).waitFor();
      assert.equal(await copyButton(page).count(), 0, 'Copy hidden without a clipboard');
      assert.equal(await telLinks(page), 0);
      await context.close();
    }
    {
      const { context, page } = await open('desktop', '/', { clipboard: 'reject' });
      const strip = page.locator('#prefer-call');
      await strip.getByText(own.shown, { exact: true }).waitFor();
      await checkCopyRejected(page, strip);
      assert.deepEqual(errors, []); await context.close();
    }
    // Desktop order status (signed in): the call action is the same text with Copy and no tel link.
    {
      const { context, page } = await open('desktop', `/orders/${orderId}`, { signedIn: true });
      const view = page.getByText(own.shown, { exact: true }).filter({ visible: true }).first();
      await view.waitFor();
      assert.equal(await telLinks(page), 0, 'no tel: link on the order page on a desktop browser');
      assert.equal(await page.getByRole('link', { name: /^Call /, exact: true }).count(), 0);
      await checkCopy(page, page);
      assert.deepEqual(errors, []); await context.close();
    }
    {
      const { context, page } = await open('mobile', `/orders/${orderId}`, { signedIn: true });
      const call = page.getByRole('link', { name: new RegExp(`^Call (us, )?${name}$`) }).first();
      assert.equal(await call.getAttribute('href'), own.tel);
      assert.equal(await page.getByText(own.shown, { exact: true }).count(), 0);
      await context.close();
    }
    // Desktop Help & support: the Call action becomes the same text + Copy; WhatsApp stays a button.
    {
      const { context, page } = await open('desktop', '/help');
      const contacts = page.locator('#support-contacts');
      await contacts.getByText(own.shown, { exact: true }).waitFor();
      assert.equal(await telLinks(page), 0, 'no tel: link in Help on a desktop browser');
      assert.equal(await page.getByRole('button', { name: 'Call restaurant', exact: true }).count(), 0, 'no dead Call button on a desktop browser');
      await page.getByRole('button', { name: 'WhatsApp restaurant', exact: true }).waitFor();
      await shot(page, 'help-desktop');
      await checkCopy(page, contacts);
      assert.deepEqual(errors, []); await context.close();
    }
    // Mobile (touch): the tel link is kept, with the correct href, accessible name and target size. Never clicked.
    {
      const { context, page } = await open('mobile');
      const strip = page.locator('#prefer-call');
      await strip.getByText('Prefer Call?', { exact: true }).waitFor();
      const call = strip.getByRole('link', { name: `Call ${name}`, exact: true });
      assert.equal(await call.getAttribute('href'), own.tel);
      assert.equal(await page.locator(`a[href="${own.tel}"]`).count(), 1);
      assert.equal(await strip.getByText(own.shown, { exact: true }).count(), 0, 'no text fallback on a touch device');
      assert.equal(await page.getByRole('button', { name: `Copy ${name} phone number`, exact: true }).count(), 0);
      assert.equal(await strip.getByRole('link', { name: `WhatsApp ${name}`, exact: true }).getAttribute('href'), own.wa);
      const box = await call.boundingBox(); assert.ok(box && box.height >= 48 && box.width >= 48, 'Call target');
      await shot(page, 'prefer-call-mobile');
      assert.deepEqual(errors, []); await context.close();
    }
    {
      const { context, page } = await open('mobile', '/help');
      await page.getByRole('button', { name: 'Call restaurant', exact: true }).waitFor();
      assert.equal(await page.locator('#support-contacts').getByText(own.shown, { exact: true }).count(), 0);
      assert.deepEqual(errors, []); await context.close();
    }
    console.log(`PASS: ${slug} desktop shows the number as text with Copy (no tel link); mobile keeps the tel link`);
  } finally { await server.close(); }
}
await browser.close();
