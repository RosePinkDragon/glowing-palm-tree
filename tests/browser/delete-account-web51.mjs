import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { answerProfile } from './otp-login.mjs';

// #51 slice A2: the public /delete-account page on both customer sites (the Google Play account-deletion URL), no app needed.
// Signed out: the brand name, what is deleted and what is kept, and an inline phone-code sign-in that never creates an account (create_user:false) and
// answers an unknown number, and a known number inside Auth's resend cooldown, exactly like a sent code. Signed in: the same confirm flow as the app
// (active order, only owner, offline, failure, ended session, already pending) ending in "being deleted… completes within about a day".
// Real customer exports behind a server that applies each app's own vercel.json rewrites, and deterministic synthetic HTTP.
const api = 'https://market-fixture.supabase.co';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const mkUser = (n, phone) => ({ id: `51a00000-0000-4000-8000-00000000000${n}`, aud: 'authenticated', role: 'authenticated', email: `w${n}@example.test`, phone, app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' });
const notOnWhatsApp = '9123456780';
const known = mkUser(1, '919876543210');
const sessionFor = user => ({ access_token: `${part({ alg: 'HS256' })}.${part({ sub: user.id, aud: 'authenticated', role: 'authenticated', session_id: user.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: user.id, expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user });
const knownNumber = '9876543210', unknownNumber = '9000000000';
const shots = process.env.DELETE_SHOTS ?? 'dist/browser';
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir(shots, { recursive: true });

/** The export behind the customer app's own vercel.json rewrites (a plain `source` maps to /index.html), so direct navigation proves the real config. */
async function serveWithRewrites(slug) {
  const config = JSON.parse(await readFile(`apps/${slug}-customer/vercel.json`, 'utf8'));
  const rewrites = new Map(config.rewrites.filter(rule => !rule.source.includes(':')).map(rule => [rule.source, rule.destination]));
  const upstream = await serveWeb(`apps/${slug}-customer/dist/web`);
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const reply = await fetch(`${upstream.url}${rewrites.get(path) ?? path}`);
    res.writeHead(reply.status, { 'Content-Type': reply.headers.get('content-type') ?? 'application/octet-stream' }).end(Buffer.from(await reply.arrayBuffer()));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}`, rewrites, upstream, close: async () => { await new Promise(resolve => server.close(resolve)); await upstream.close(); } };
}

async function run(slug, brand) {
  const server = await serveWithRewrites(slug);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const errors = [], foreign = [], businessId = `51b00000-0000-4000-8000-00000000000${brand + 1}`;
  const here = brand ? 'Kokani Dine Inn' : 'Ammu Sammu', there = brand ? 'Ammu Sammu' : 'Kokani Dine Inn', otherSlug = brand ? 'ammu-sammu' : 'kokani-dine-inn';
  const business = { id: businessId, slug, name: here, delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
  const item = { id: '51c00000-0000-4000-8000-000000000001', name: 'Delete page fixture meal', description: 'Synthetic fixture', category_id: '51d00000-0000-4000-8000-000000000001', menu_categories: { name: 'Meals', sort_order: 0 }, price_paise: 10000, available: true, is_demo: false, is_featured: false, sort_order: 0, image_url: null };
  await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
    const data = JSON.parse(String(message)), array = Array.isArray(data);
    const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
    const changes = (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 }));
    if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) { const response = { status: 'ok', response: { postgres_changes: changes } }; socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response })); }
  }));
  // What request_account_deletion answers: ok | active | owner | offline | session | fail | pending | slow.
  const rpc = { mode: 'ok', calls: [], delay: 0 };
  // The customer's restaurant links (the "Leave instead" hint needs both active) and their active orders (the link in the blocked-by-order state).
  const ids = { 'ammu-sammu': '51b00000-0000-4000-8000-000000000001', 'kokani-dine-inn': '51b00000-0000-4000-8000-000000000002' }, names = { 'ammu-sammu': 'Ammu Sammu', 'kokani-dine-inn': 'Kokani Dine Inn' };
  const link = (s, state = 'active') => ({ business_id: ids[s], generation: `51e00000-0000-4000-8000-00000000000${s === 'ammu-sammu' ? 1 : 2}`, state, businesses: { slug: s, name: names[s] } });
  const fixture = { links: [link('ammu-sammu'), link('kokani-dine-inn')], linksFail: false, linkReads: 0, active: [], orderReads: [] };
  const activeOrder = (n, status = 'preparing') => ({ id: `51f00000-0000-4000-8000-00000000000${n}`, business_id: businessId, customer_id: known.id, status, version: 2, customer_name: 'Asha Patil', customer_phone: '919876543210', delivery_address_line: 'Flat 3, Sai Krupa', latitude: 19.03, longitude: 73.02, subtotal_paise: 10000, delivery_fee_paise: 2000, total_paise: 12000, created_at: '2026-11-30T10:00:00Z', order_number: `${brand ? 'KDI' : 'AMS'}-202612004${n}`, order_items: [{ menu_item_id: item.id, diet: null, name: 'Delete page fixture meal', quantity: 1, unit_price_paise: 10000, line_total_paise: 10000 }], order_status_history: [{ status: 'placed', created_at: '2026-11-30T10:00:00Z' }] });
  // Auth: GoTrue's behaviour for the phone-code calls. A number with an account answers 200, or the resend cooldown (429) when a code was sent a moment ago;
  // an unknown number with create_user:false answers 422 otp_disabled. `created` would be an account made by a request, which this page must never do.
  const auth = { otp: [], verify: [], sent: new Map(), created: 0, tokens: 0 };
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.fallback();
    if (url.origin !== api) { foreign.push(request.url()); return route.abort('failed'); }
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    const bearer = request.headers().authorization?.replace('Bearer ', '');
    const who = bearer?.includes('.') ? JSON.parse(Buffer.from(bearer.split('.')[1], 'base64url').toString()).sub : null;
    if (url.pathname === '/auth/v1/otp') {
      const body = request.postDataJSON(), phone = String(body.phone).replace('+', ''), exists = phone === known.phone;
      auth.otp.push(body);
      if (phone === `91${notOnWhatsApp}`) return json({ code: 422, msg: 'NOT_ON_WHATSAPP' }, 422);
      if (!exists && body.create_user === false) return json({ code: 422, error_code: 'otp_disabled', msg: 'Signups not allowed for otp' }, 422);
      if (!exists) auth.created++;
      if (exists && Date.now() - (auth.sent.get(phone) ?? 0) < 40000) return json({ code: 429, error_code: 'over_sms_send_rate_limit', msg: 'For security purposes, you can only request this after 21 seconds.' }, 429);
      if (exists) auth.sent.set(phone, Date.now());
      return json({});
    }
    if (url.pathname === '/auth/v1/verify') {
      const body = request.postDataJSON(); auth.verify.push(body);
      return String(body.phone).replace('+', '') === known.phone ? json(sessionFor(known)) : json({ code: 403, error_code: 'otp_expired', msg: 'Token has expired or is invalid' }, 403);
    }
    if (url.pathname === '/auth/v1/token') { auth.tokens++; return json(sessionFor(known)); }
    if (url.pathname === '/auth/v1/user') return json(known);
    if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, body: '' });
    if (url.pathname === '/rest/v1/profiles') return answerProfile({ mode: 'unavailable' }, route);
    if (url.pathname === '/rest/v1/businesses') return json(business);
    if (url.pathname === '/rest/v1/menu_items') return json([item]);
    if (url.pathname === '/rest/v1/menu_categories') return json([{ id: item.category_id, name: 'Meals', sort_order: 0 }]);
    if (url.pathname === '/rest/v1/orders') {
      fixture.orderReads.push(url.search);
      if (url.searchParams.has('id')) return json(fixture.active.find(row => url.searchParams.get('id') === `eq.${row.id}`) ?? null);
      return json(url.searchParams.get('status')?.startsWith('in.') ? fixture.active : []);
    }
    if (url.pathname === '/rest/v1/rpc/customer_notification_unread_count') return json(0);
    if (url.pathname === '/rest/v1/customer_businesses') { fixture.linkReads++; return fixture.linksFail ? json({ message: 'boom' }, 500) : json(fixture.links); }
    if (url.pathname === '/rest/v1/rpc/request_account_deletion') {
      rpc.calls.push({ who, body: request.postData() });
      if (rpc.delay) await new Promise(resolve => setTimeout(resolve, rpc.delay));
      const fail = (status, body) => json({ message: 'fixture', hint: null, ...body }, status);
      if (rpc.mode === 'offline') return route.abort('failed');
      if (rpc.mode === 'active') return fail(409, { code: 'PT409', details: 'ACCOUNT_HAS_ACTIVE_ORDER' });
      if (rpc.mode === 'owner') return fail(409, { code: 'PT409', details: 'ONLY_OWNER' });
      if (rpc.mode === 'session') return fail(403, { code: '42501', details: 'INVALID_SESSION' });
      if (rpc.mode === 'fail') return fail(500, { code: 'XX000', message: 'internal table detail private', details: 'private' });
      if (rpc.mode === 'pending') return fail(409, { code: 'PT409', details: 'ACCOUNT_LIFECYCLE_PENDING' });
      return json({ customer_id: who, state: 'deletion_pending', requested_at: '2026-12-01T10:00:00Z' });
    }
    const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
    foreign.push(`unexpected ${request.method()} ${url.pathname}`); return route.abort('failed');
  });
  const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  const visible = locator => locator.filter({ visible: true });
  const button = name => visible(page.getByRole('button', { name, exact: true }));
  const text = value => visible(page.getByText(value, { exact: true }));
  const heading = name => visible(page.getByRole('heading', { name, exact: true }));
  const shot = async name => { await page.waitForTimeout(500); await page.screenshot({ path: `${shots}/${slug}-${name}.png`, fullPage: true }); };
  const stored = () => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map(key => [key, localStorage.getItem(key)])));
  const pageUrl = `${server.url}/delete-account`;
  const open = async () => { await page.goto(pageUrl, { waitUntil: 'networkidle' }); await heading('Delete your account').first().waitFor(); };
  const phoneField = () => visible(page.getByLabel('Mobile number', { exact: true }));
  const codeField = () => visible(page.getByLabel('6-digit code', { exact: true }));
  const getCode = async number => { await phoneField().fill(number); await button('Get code').click(); await codeField().waitFor(); };
  /** The code screen as text, with the number and the countdown masked, to compare what two different numbers see. */
  const codeScreen = async () => (await page.locator('body').innerText()).replace(/\+91 [\d ]+/g, '+91 NUMBER').replace(/\d:\d\d/g, 'M:SS');
  const signIn = async () => { await getCode(knownNumber); await codeField().fill('123456'); await button('Verify and continue').click(); await button('Delete my account').waitFor(); };
  const userKeys = /^market:(cart|checkout|own-name|preferences|leave):|^market:https%3A.*:customer$/;
  try {
    // 0. The deployed route: a plain rewrite to the app shell in this app's own vercel.json, and the export serves nothing at that path by itself.
    assert.equal(server.rewrites.get('/delete-account'), '/index.html', 'vercel.json rewrites /delete-account to the app');
    assert.equal((await fetch(`${server.upstream.url}/delete-account`)).status, 404, 'the static export alone has no such file, so the rewrite is what makes direct navigation work');

    // 1. Signed out, direct navigation: no login wall, the brand and the deletion points are on the page, and the sign-in is inline and says nothing about signing up.
    await page.goto(pageUrl, { waitUntil: 'networkidle' });
    await heading('Delete your account').first().waitFor();
    assert.equal(new URL(page.url()).pathname, '/delete-account', 'no redirect to a sign-in page');
    await text(`${here} · account deletion`.toUpperCase()).or(text(`${here} · account deletion`)).first().waitFor();
    await text(`You can delete your ${here} account on this page, without the app.`).waitFor();
    await text(`This removes your account from both the ${here} and ${there} apps. It can't be undone.`).waitFor();
    for (const point of ['Deleted right away', 'Kept for the restaurants', 'Active orders must finish first']) await heading(point).waitFor();
    await text('Your name, saved addresses and notification settings. Your account stops working on every phone.').waitFor();
    await text('Your past orders stay with the restaurants, with your name, number, delivery address and map location, for up to 1 year. After that those details are removed.').waitFor();
    await text('If you have an order that is not yet delivered or cancelled, you can delete your account once it is.').waitFor();
    await text(`To delete it, first confirm it's you: enter the WhatsApp number you use with ${here}, then the one-time code we send to it.`).waitFor();
    await text("Enter the WhatsApp number of the account you want to delete. We'll send a one-time code to it to confirm it's you.").waitFor();
    const signedOutBody = await page.locator('body').innerText();
    for (const absent of ['Log in or sign up', 'New here?', 'creates your account']) assert.equal(signedOutBody.includes(absent), false, `no "${absent}" on a deletion page`);
    assert.equal(await button('Delete my account').count(), 0, 'nothing to confirm before signing in');
    assert.equal(await page.getByRole('link', { name: 'Terms', exact: true }).count(), 1, 'the sign-in keeps its terms and privacy links');
    assert.equal(rpc.calls.length, 0); assert.equal(auth.otp.length, 0, 'opening the page sends nothing');
    await shot('delete-page-signed-out-390');

    // 2. An unknown number: the request never asks for an account to be made, and the screen is the normal "code sent" one. Nothing is created or signed in.
    await getCode(unknownNumber);
    assert.equal(auth.otp.length, 1); assert.equal(auth.otp[0].create_user, false, 'the request sends create_user:false'); assert.equal(auth.otp[0].phone, `+91${unknownNumber}`);
    await text("If this number has an account, we've sent a 6-digit code on WhatsApp to").or(page.getByText("If this number has an account, we've sent a 6-digit code on WhatsApp to", { exact: false })).first().waitFor();
    await text('+91 90000 00000').waitFor();
    assert.equal(await page.getByRole('alert').filter({ hasText: /\S/ }).count(), 0, 'no error is shown for an unknown number');
    const unknownScreen = await codeScreen();
    assert.match(unknownScreen, /You can resend in M:SS/, 'the 30 second resend countdown still runs');
    await codeField().fill('123456'); await button('Verify and continue').click();
    await page.getByRole('alert').filter({ hasText: "That code didn't match, or it has expired." }).first().waitFor();
    assert.equal(auth.created, 0, 'no account was created'); assert.equal((await stored())[`market:https%3A%2F%2Fmarket-fixture.supabase.co:${slug}:customer`], undefined);
    assert.equal(Object.keys(await stored()).some(key => /^market:https%3A.*:customer$/.test(key)), false, 'nobody is signed in');

    // 3. A number with an account asks again after a reload (the 30 second countdown is client-side and gone), so Auth answers its resend cooldown (429):
    // the person sees the very same code screen as the unknown number saw, and no cooldown error.
    await open(); await getCode(knownNumber);
    assert.equal(auth.otp.at(-1).create_user, false);
    const firstKnown = await codeScreen();
    await open(); await getCode(knownNumber);
    assert.equal(auth.otp.length, 3); assert.equal(auth.otp.at(-1).create_user, false);
    const cooledDown = await codeScreen();
    assert.equal(cooledDown, unknownScreen, 'a known number inside the resend cooldown looks exactly like an unknown number');
    assert.equal(firstKnown, unknownScreen, 'and so does its first request');
    assert.equal(cooledDown.includes('Please wait a moment'), false); assert.equal(cooledDown.includes('Too many attempts'), false);
    await text('No code? Check the number is the one you use on WhatsApp, or contact the restaurant.').waitFor();
    await shot('delete-page-code-390');
    // The same for the unknown number asking twice (the control for the comparison above).
    await open(); await getCode(unknownNumber); assert.equal(await codeScreen(), unknownScreen);
    await open(); await getCode(unknownNumber); assert.equal(await codeScreen(), unknownScreen);
    // A known number that is not on WhatsApp (the send hook's 422) gets the same screen too.
    await open(); await getCode(notOnWhatsApp); assert.equal(auth.otp.at(-1).create_user, false);
    assert.equal((await codeScreen()).replace('+91 NUMBER', ''), unknownScreen.replace('+91 NUMBER', ''), 'not-on-WhatsApp looks exactly like an unknown number');
    auth.sent.clear();

    // 4. The number with an account signs in on the page itself and the page turns into the confirm step.
    await open(); await signIn();
    assert.equal(new URL(page.url()).pathname, '/delete-account', 'still the same page');
    await text('You are signed in. Check what will happen, then confirm below.').waitFor();
    await button('Keep my account').waitFor(); assert.equal(await page.getByLabel('Mobile number').count(), 0, 'the sign-in card is gone');
    assert.equal(rpc.calls.length, 0, 'signing in deletes nothing');
    await shot('delete-page-signed-in-390');

    // 4b. "Leave instead" (#51, design): shown on the page only when linked to BOTH restaurants; one restaurant, a failed read and no links show nothing.
    const hint = () => visible(page.getByTestId('leave-instead-hint'));
    const hintLink = () => visible(page.getByRole('link', { name: `Leave ${here} instead`, exact: true }));
    const hintText = `Only want to stop using ${here}? Leave ${here} instead and keep your account for ${there}.`;
    const reopen = async () => { const before = fixture.linkReads; await open(); await button('Delete my account').waitFor(); for (let i = 0; i < 40 && fixture.linkReads === before; i++) await page.waitForTimeout(50); await page.waitForTimeout(300); };
    await hint().waitFor(); assert.equal((await hint().innerText()).replace(/\s+/g, ' '), hintText);
    await shot('delete-page-leave-instead-390');
    fixture.links = [link(slug)]; await reopen(); assert.equal(await hint().count(), 0, 'one restaurant only: no hint');
    fixture.links = [link(slug), link(otherSlug, 'left')]; await reopen(); assert.equal(await hint().count(), 0, 'the other restaurant was left: no hint');
    fixture.links = [link(slug), link(otherSlug)]; fixture.linksFail = true; await reopen(); assert.equal(await hint().count(), 0, 'the read failed: unknown, so no hint');
    fixture.linksFail = false; fixture.links = []; await reopen(); assert.equal(await hint().count(), 0, 'no links: no hint');
    fixture.links = [link(slug), link(otherSlug)]; await reopen(); await hint().waitFor();
    assert.equal(rpc.calls.length, 0, 'the hint sends nothing');
    await hintLink().click(); await page.waitForURL(url => url.pathname === '/profile');
    await button(`Leave ${here}`).waitFor(); await button(`Leave ${here}`).click();
    await heading(`Leave ${here}?`).waitFor(); await button('Cancel').click(); assert.equal(rpc.calls.length, 0, 'nothing was deleted');
    await open(); await button('Delete my account').waitFor();

    // 5. Blocked by an active order, then only owner: the same wording as the app, nothing cleared, and the way forward is focused.
    const uid = encodeURIComponent(known.id);
    await page.evaluate(([id, slugA, slugB]) => { localStorage.setItem(`market:own-name:${id}`, 'Asha'); localStorage.setItem(`market:leave:${slugA}:${id}`, '{"version":1}'); localStorage.setItem(`market:checkout:${slugB}`, 'x'); }, [uid, slug, otherSlug]);
    rpc.mode = 'active'; await button('Delete my account').click();
    await heading("Your order isn't finished yet").waitFor();
    await text('You can delete your account once your order is delivered or cancelled. Nothing has been deleted.').waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'View your orders');
    assert.equal(rpc.calls.length, 1); assert.equal((await stored())[`market:leave:${slug}:${uid}`], '{"version":1}', 'a refusal clears nothing');
    await button('OK').click(); await button('Delete my account').waitFor();
    rpc.mode = 'owner'; await button('Delete my account').click();
    await heading('Add another owner first').waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'OK'); await button('OK').click(); await button('Delete my account').waitFor();
    await text('Finish active orders before requesting deletion.').count().then(count => assert.equal(count, 0, 'the note shows only in the blocked state'));
    rpc.mode = 'active'; await button('Delete my account').click(); await button('View your orders').click(); await page.waitForURL(/\/orders$/);
    await open(); await button('Delete my account').waitFor();
    // 5b. One active order: the page names it and links straight to it (the server refusal carries no order id; the page reads the caller's own active orders).
    const orderOne = activeOrder(1), orderTwo = activeOrder(2, 'placed');
    fixture.active = [orderOne]; fixture.orderReads.length = 0; rpc.mode = 'active'; await button('Delete my account').click();
    await heading("Your order isn't finished yet").waitFor();
    await text(`Order ${orderOne.order_number} is being prepared.`).waitFor();
    await text('Finish active orders before requesting deletion.').waitFor();
    await text('You can delete your account once your order is delivered or cancelled. Nothing has been deleted.').waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'View this order');
    assert.ok(fixture.orderReads.some(query => /status=in\./.test(query)), 'the caller\'s own active orders were read');
    await shot('delete-page-blocked-order-390');
    await button('View this order').click(); await page.waitForURL(url => url.pathname === `/orders/${orderOne.id}`);
    await text(`Order ${orderOne.order_number}`).first().waitFor();
    // 5c. Several active orders: no guess, the orders list.
    fixture.active = [orderOne, orderTwo]; await open(); await button('Delete my account').click();
    await heading("Your order isn't finished yet").waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'View your orders'); await page.waitForTimeout(400);
    assert.equal(await button('View this order').count(), 0, 'two active orders: no single order to link');
    await button('View your orders').click(); await page.waitForURL(/\/orders$/);
    fixture.active = []; await open(); await button('Delete my account').waitFor();

    // 6. Offline, then a server failure (no server text), each with Try again that repeats the request; Keep my account leaves with nothing sent.
    rpc.mode = 'offline'; await button('Delete my account').click();
    await text("You're offline. Connect to the internet and try again. It is safe to repeat.").waitFor();
    rpc.mode = 'fail'; await button('Try again').click();
    await text("We couldn't delete your account. Something went wrong on our side. Please try again. It is safe to repeat.").waitFor();
    assert.equal((await page.locator('body').innerText()).includes('internal table detail'), false, 'server text is never shown');
    assert.equal((await stored())[`market:leave:${slug}:${uid}`], '{"version":1}', 'a failed request clears nothing');
    rpc.mode = 'session'; await button('Try again').click();
    await heading('Sign in again').waitFor();
    await text('Your sign-in has ended. Sign in again, then delete your account. Nothing has been deleted.').waitFor();
    await button('Sign in').click(); await phoneField().waitFor(); // the inline sign-in again, on the same page
    assert.equal(new URL(page.url()).pathname, '/delete-account');
    rpc.mode = 'ok'; await signIn();

    // 7. Confirming: one request, busy while the server works, then this device is cleared and signed out and the final state says what happens next.
    rpc.mode = 'ok'; rpc.delay = 900; rpc.calls.length = 0;
    await button('Delete my account').click();
    await button('Deleting…').waitFor(); assert.equal(await button('Deleting…').isDisabled(), true, 'one request at a time');
    const title = heading('Your account is being deleted…'); await title.waitFor();
    assert.equal(rpc.calls.length, 1, 'one request'); assert.equal(rpc.calls[0].who, known.id); assert.ok(!rpc.calls[0].body || rpc.calls[0].body === '{}', 'no account id is sent');
    await text('This completes within about a day.').waitFor();
    await text(`${here} · account deletion`.toUpperCase()).or(text(`${here} · account deletion`)).first().waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Your account is being deleted…');
    const finalBody = await page.locator('body').innerText();
    assert.ok(finalBody.includes("We've closed your account and removed your name, saved addresses and notification settings."));
    assert.equal(/has been deleted|is deleted|fully deleted|permanently deleted/i.test(finalBody), false, 'never claims the deletion is finished');
    assert.equal(await phoneField().count(), 0, 'the final state is not replaced by the sign-in once signed out');
    assert.equal(new URL(page.url()).pathname, '/delete-account');
    await page.waitForTimeout(1200); const after = await stored();
    const anonymous = JSON.parse(after[`market:cart:${slug}`] ?? 'null'); assert.ok(anonymous === null || (anonymous.ownerId === null && anonymous.lines.length === 0), 'only an empty, ownerless cart may remain');
    assert.deepEqual(Object.keys(after).filter(key => userKeys.test(key) && key !== `market:cart:${slug}`), [], 'this device no longer holds the account\'s data or sign-in');
    await shot('delete-page-final-390');
    await button('Back to menu').click(); await page.waitForURL(url => url.pathname === '/');

    // 8. Asking again for an account that is already being deleted carries on to the same final state.
    await open(); await signIn();
    rpc.mode = 'pending'; rpc.delay = 0; await button('Delete my account').click();
    await title.waitFor(); await text('This completes within about a day.').waitFor();

    // 8b. A demo restaurant has no real accounts: no sign-in and no delete button, only a neutral message.
    business.is_demo = true; await open();
    await text("Account deletion isn't available for this demo restaurant.").waitFor();
    assert.equal(await phoneField().count(), 0, 'no sign-in on a demo restaurant'); assert.equal(await button('Delete my account').count(), 0);
    assert.equal(await hint().count(), 0, 'no Leave instead hint on a demo restaurant, although the links say both');
    business.is_demo = false;

    // 9. No third-party request, no unexpected request, no page error in the whole journey.
    assert.deepEqual(foreign, [], 'only the project\'s own Supabase origin is contacted');
    assert.equal(auth.created, 0, 'no account was ever created by this page');
    assert.deepEqual(errors, []);
    console.log(`PASS: ${slug} /delete-account direct navigation, signed-out content, create_user:false, unknown and cooldown numbers look the same, confirm flow, blocked, offline, ended session, pending, final state`);
  } catch (error) { await shot('delete-page-failure').catch(() => {}); throw error; }
  finally { await context.close(); await server.close(); }
}
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) await run(slug, brand);
} finally { await browser.close(); }
