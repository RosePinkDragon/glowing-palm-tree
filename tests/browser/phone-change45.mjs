import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { openDrawerOn } from './drawer.mjs';
import { otpSignIn, profileFixture } from './otp-login.mjs';

// #45 Change number (C3), both brands: Edit profile shows the verified number read-only with a Change number button. The flow asks the customer
// to prove the CURRENT number first when the server says the sign-in is not fresh, sends a WhatsApp code to the new number (30 s resend wait,
// 3 per 15 minutes), and replaces the number only when that code is confirmed. Real customer exports and the installed SDK; deterministic synthetic
// HTTP for /functions/v1/change-phone (scripted replies), the Auth verify/user endpoints and /rest/v1/profiles. No real numbers, no tel: clicks.
const api = 'https://market-fixture.supabase.co';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const shots = process.env.PHONE_CHANGE_SHOTS ?? 'dist/browser';
const oldPhone = '919876543210', oldShown = '+91 98765 43210', newPhone = '919123456781', newShown = '+91 91234 56781';
const messages = {
  inUse: 'That number already has an account. Use a different number.',
  same: 'That is the number on your account now. Enter a different number.',
  wrong: "That code didn't match, or it has expired. Check the latest WhatsApp message, or send a new code.",
  rate: 'Too many attempts. You can ask for a code for a new number up to 3 times in 15 minutes. Wait a while, then try again. Your number has not changed.',
  signIn: 'Your sign-in has ended. Sign in again, then change your number.',
  offline: 'Could not reach the server. Check your connection and try again. Your number has not changed.',
  notOnWhatsapp: "We couldn't deliver the code on WhatsApp. Check the number.",
};
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
await mkdir(shots, { recursive: true });

async function run(slug, brand) {
  const server = await serveWeb(`apps/${slug}-customer/dist/web`);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const errors = [], businessId = `45300000-0000-4000-8000-00000000000${brand + 1}`;
  const business = { id: businessId, slug, name: brand ? 'Kokani Dine Inn' : 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
  const user = { id: '45000000-0000-4000-8000-0000000000c3', aud: 'authenticated', role: 'authenticated', email: 'u-c3@example.test', phone: oldPhone, app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
  let logins = 0;
  const sessionFor = () => {
    const claims = { sub: user.id, aud: 'authenticated', role: 'authenticated', phone: user.phone, session_id: `45000000-0000-4000-8000-0000000001${String(++logins).padStart(2, '0')}`, exp: Math.floor(Date.now() / 1000) + 3600 };
    return { access_token: `${part({ alg: 'HS256' })}.${part(claims)}.fixture`, refresh_token: `${user.id}`, expires_in: 3600, expires_at: claims.exp, token_type: 'bearer', user: { ...user } };
  };
  // Scripted replies for /functions/v1/change-phone, taken in order; a function is called when the request arrives (so a success can move the account's number first).
  const change = { calls: [], replies: [], otps: [], verifies: 0 };
  const reply = (status, error) => ({ status, body: { ok: false, error } });
  const sent = { status: 200, body: { ok: true } };
  const confirmed = () => { user.phone = newPhone; const next = sessionFor(); return { status: 200, body: { ok: true, accessToken: next.access_token, refreshToken: next.refresh_token } }; };
  await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
    const data = JSON.parse(String(message)), array = Array.isArray(data);
    const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
    const changes = (payload?.config?.postgres_changes ?? []).map((item, index) => ({ ...item, id: index + 1 }));
    if (['phx_join', 'heartbeat', 'phx_leave'].includes(event)) { const response = { status: 'ok', response: { postgres_changes: changes } }; socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response })); }
  }));
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.hostname === '127.0.0.1') return route.fallback();
    assert.equal(url.origin, api, 'no third-party requests');
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/auth/v1/token') { if (request.postDataJSON()?.email) change.verifies++; /* the code screens' verify call is mapped onto a password grant by otp-login.mjs */ return json(sessionFor()); }
    if (url.pathname === '/auth/v1/user') return json({ ...user });
    if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, body: '' });
    if (url.pathname === '/rest/v1/businesses') return json(business);
    if (url.pathname === '/rest/v1/menu_items') return json([]);
    if (url.pathname === '/rest/v1/menu_categories') return json([]);
    if (url.pathname === '/rest/v1/orders') return json([]);
    if (url.pathname === '/rest/v1/customer_businesses') return json([]);
    const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
    throw new Error(`Unexpected request ${request.method()} ${url.pathname}`);
  });
  await context.route(url => url.pathname === '/functions/v1/change-phone', async route => {
    const request = route.request(), body = request.postDataJSON();
    change.calls.push({ ...body, authorization: request.headers().authorization });
    let next = change.replies.shift();
    if (!next) { errors.push(`unscripted change-phone ${JSON.stringify(body)}`); return route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }); }
    if (typeof next === 'function') next = next();
    if (next === 'abort') return route.abort('failed');
    return route.fulfill({ status: next.status, contentType: 'application/json', body: JSON.stringify(next.body) });
  });
  const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await page.clock.install({ time: Date.now() }); // lets the 30 s resend wait be fast-forwarded without a sleep
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/auth/v1/otp') change.otps.push(request.postDataJSON().phone);
  });
  await page.addInitScript(() => { window.__telClicks = 0; document.addEventListener('click', event => { if (event.target instanceof Element && event.target.closest('a[href^="tel:"]')) window.__telClicks++; }, true); });
  const profiles = profileFixture(page); profiles.mode = 'live'; profiles.names[user.id] = 'Asha Patil';
  const visible = locator => locator.filter({ visible: true });
  const button = name => visible(page.getByRole('button', { name, exact: true }));
  const text = value => visible(page.getByText(value, { exact: true }));
  const field = label => visible(page.getByLabel(label, { exact: true }));
  const heading = name => visible(page.getByRole('heading', { name, exact: true }));
  const alert = message => visible(page.getByRole('alert').filter({ hasText: message }));
  const focusedText = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '');
  const focusIs = async (expected, why) => { await page.waitForFunction(value => (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent) === value, expected); assert.equal(await focusedText(), expected, why); };
  // Both widths, as the owner reviews them: the same state at 390 (phone) and 1280 (desktop), then back to 390.
  const shot = async name => {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.evaluate(() => new Promise(frame => requestAnimationFrame(() => requestAnimationFrame(frame))));
      await page.screenshot({ path: `${shots}/${slug}-${name}-${width}.png`, fullPage: true });
    }
    await page.setViewportSize({ width: 390, height: 844 });
  };
  const openEditProfile = async () => { await openDrawerOn(page, 'Account options'); await button('Account options').click(); await button('Edit profile').click(); await field('Full name').waitFor(); };
  const changeButton = () => button('Change number');
  const startFlow = async () => { await changeButton().click(); await heading('Change your number').waitFor(); await focusIs('Change your number', 'focus starts on the heading'); };
  const waitCooldownOver = async () => { await page.clock.fastForward(31_000); await button('Send a new code').waitFor(); };
  try {
    await page.goto(server.url, { waitUntil: 'networkidle' });
    await button('Account').click(); await otpSignIn(page, { email: user.email });
    await openEditProfile();

    // 1. The entry: the verified number read-only and a Change number button; nothing was sent.
    assert.equal(await field('Mobile number').inputValue(), oldShown);
    assert.equal(await field('Mobile number').evaluate(node => node.readOnly || node.disabled), true, 'the verified number cannot be edited in place');
    await text('Changing it sends a new code to the new number.').waitFor();
    assert.equal(await changeButton().count(), 1, 'a customer sees Change number');
    assert.equal(await page.getByText('coming soon').count(), 0, 'the placeholder is gone');
    assert.equal(change.calls.length, 0);
    await shot('1-edit-profile');

    // 2. Number checks that spend no code: malformed and the number already on the account.
    await startFlow();
    await text('Enter the new 10-digit mobile number. We\'ll send a code on WhatsApp to it, and your number changes only when you enter that code.').waitFor();
    await shot('2-new-number');
    await button('Get code').click(); await text('Enter your 10-digit mobile number.').waitFor(); await focusIs('New mobile number', 'focus goes to the field with the problem');
    await field('New mobile number').fill('12345'); await button('Get code').click(); await text('Enter a valid 10-digit mobile number that starts with 6, 7, 8 or 9.').waitFor();
    await field('New mobile number').fill('98765 43210'); await button('Get code').click(); await text(messages.same).waitFor();
    await field('New mobile number').fill('+91 98765-43210'); await button('Get code').click(); await text(messages.same).waitFor();
    assert.equal(change.calls.length, 0, 'a malformed or unchanged number sends nothing');

    // 3. The sign-in is not fresh: the server asks, the customer first proves the CURRENT number with a code, then the new number's code goes out by itself.
    const firstBearer = () => change.calls[0].authorization;
    change.replies.push(reply(403, 'reauthentication_required'));
    await field('New mobile number').fill('91234 56780'); assert.equal(await field('New mobile number').inputValue(), '9123456780');
    await button('Get code').click();
    await heading("Confirm it's you first").waitFor(); await focusIs("Confirm it's you first", 'focus moves to the proof step heading');
    await text(oldShown).waitFor();
    assert.equal(change.calls.length, 1); assert.deepEqual(change.calls[0].action, 'start'); assert.equal(change.calls[0].phone, '+919123456780');
    assert.equal(change.otps.filter(phone => phone !== `+${oldPhone}`).length, 0); const otpsBefore = change.otps.length;
    await shot('3-prove-current');
    await button('Send code to current number').click();
    await field('6-digit code').waitFor(); await focusIs('6-digit code', 'focus moves to the code field');
    assert.equal(change.otps.length, otpsBefore + 1); assert.equal(change.otps.at(-1), `+${oldPhone}`, 'the proof code goes to the CURRENT number');
    assert.equal(change.calls.length, 1, 'no code is sent to the new number before the proof');
    await page.getByText(/You can resend in 0:/).waitFor(); assert.equal(await button('Send a new code').count(), 0, 'no resend during the wait');
    // The proof is a fresh login; the new number was already typed, so its code goes out at once (here: refused, the number has an account).
    const verifiesBefore = change.verifies; change.replies.push(reply(409, 'number_in_use'));
    await field('6-digit code').fill('123456'); await button('Verify and continue').click();
    await alert(messages.inUse).waitFor();
    assert.equal(change.verifies, verifiesBefore + 1, 'a fresh login replaced the session');
    assert.equal(change.calls.length, 2); assert.notEqual(change.calls[1].authorization, firstBearer(), 'the retry used the fresh session');
    assert.equal(await field('New mobile number').inputValue(), '9123456780', 'the typed number is kept');
    await focusIs('New mobile number', 'focus returns to the number field');
    await shot('4-number-in-use');
    assert.equal(await change.calls.every(call => call.action === 'start'), true);

    // 4. A usable number: the code goes to it, with the 30 s wait on screen. A wrong code stays on the step; resending needs the wait to pass.
    change.replies.push(sent);
    await field('New mobile number').fill('9123456781'); await button('Get code').click();
    await heading('Enter the code').waitFor(); await focusIs('6-digit code', 'focus moves to the code field');
    await text('+91 91234 56781').waitFor();
    assert.deepEqual(change.calls.at(-1).phone, `+${newPhone}`); assert.equal(change.calls.at(-1).action, 'start');
    await text(`Your number stays ${oldShown} until you confirm this code.`).waitFor();
    await page.getByText(/You can resend in 0:(?:30|29|28)/).waitFor(); assert.equal(await button('Send a new code').count(), 0);
    await shot('5-enter-code');
    change.replies.push(reply(400, 'invalid_code'));
    await field('6-digit code').fill('111111'); await button('Confirm new number').click();
    await text(messages.wrong).waitFor(); assert.equal(await field('6-digit code').inputValue(), '', 'a wrong code empties the field'); await focusIs('6-digit code', 'focus returns to the code field');
    assert.deepEqual(change.calls.at(-1), { action: 'confirm', phone: `+${newPhone}`, code: '111111', authorization: change.calls.at(-1).authorization });
    assert.equal(await field('Mobile number').count(), 0, 'still in the flow');
    await waitCooldownOver();
    assert.ok((await page.getByRole('status').allInnerTexts()).some(value => /You can send a new code now/.test(value)), 'the end of the wait is announced');
    change.replies.push(sent); await button('Send a new code').click();
    await page.getByText(/You can resend in 0:(?:30|29|28)/).waitFor(); assert.equal(change.calls.at(-1).action, 'start', 'resend asks for a new code for the same number'); assert.equal(change.calls.at(-1).phone, `+${newPhone}`);

    // 5. Rate limit, offline, a number that is not on WhatsApp and an ended sign-in: each says what to do, none changes the number, none crashes.
    await waitCooldownOver(); change.replies.push(reply(429, 'rate_limited')); await button('Send a new code').click();
    await alert(messages.rate).waitFor(); await shot('6-rate-limited');
    change.replies.push('abort'); await button('Send a new code').click(); await alert(messages.offline).waitFor();
    change.replies.push(reply(401, 'sign_in_required')); await button('Send a new code').click(); await alert(messages.signIn).waitFor();
    await visible(page.getByRole('button', { name: /^Use a different number/ })).click(); await field('New mobile number').waitFor();
    change.replies.push(reply(422, 'not_on_whatsapp')); await field('New mobile number').fill('9123456782');
    await button('Get code').click(); await text(messages.notOnWhatsapp).waitFor(); await focusIs('New mobile number', 'focus returns to the number field');
    assert.equal(change.calls.at(-1).phone, '+919123456782');

    // 6. Leaving changes nothing: nothing typed leaves at once, typed text asks first (Keep editing is the safe default), Discard goes back.
    await field('New mobile number').fill(''); await button('Cancel').click(); await field('Full name').waitFor();
    assert.equal(await field('Mobile number').inputValue(), oldShown); await focusIs('Change number', 'focus returns to Change number');
    await startFlow(); await field('New mobile number').fill('9123456783'); await button('Cancel').click();
    await heading('Discard changes?').waitFor(); await button('Keep editing').click(); await field('New mobile number').waitFor();
    assert.equal(await field('New mobile number').inputValue(), '9123456783', 'Keep editing keeps what was typed');
    await button('Cancel').click(); await heading('Discard changes?').waitFor(); await button('Discard changes').click(); await field('Full name').waitFor();
    assert.equal(await field('Mobile number').inputValue(), oldShown, 'cancel leaves the number as it was'); assert.equal(user.phone, oldPhone);
    // The same from the code step.
    change.replies.push(sent); await startFlow(); await field('New mobile number').fill('9123456784'); await button('Get code').click(); await field('6-digit code').waitFor();
    await field('6-digit code').fill('22'); await button('Cancel').click(); await heading('Discard changes?').waitFor(); await button('Discard changes').click(); await field('Full name').waitFor();
    assert.equal(await field('Mobile number').inputValue(), oldShown); assert.equal(user.phone, oldPhone);
    assert.equal(change.calls.filter(call => call.action === 'confirm').length, 1, 'only the one wrong code was ever submitted');

    // 7. Success: confirming the right code replaces the number on Edit profile and in the drawer, with a short status. The old number gets no request.
    change.replies.push(sent); await startFlow(); await field('New mobile number').fill('9123456781'); await button('Get code').click();
    await field('6-digit code').waitFor(); change.replies.push(confirmed);
    await field('6-digit code').fill('654321'); await button('Confirm new number').click();
    await text(`Your number is now ${newShown}.`).waitFor();
    assert.equal(await field('Mobile number').inputValue(), newShown, 'Edit profile shows the new number');
    await focusIs('Change number', 'focus returns to Change number');
    assert.deepEqual({ ...change.calls.at(-1), authorization: 0 }, { action: 'confirm', phone: `+${newPhone}`, code: '654321', authorization: 0 });
    await shot('7-changed');
    assert.equal((await page.evaluate(slugName => Object.keys(localStorage).filter(key => key.endsWith(`:${slugName}:customer`)).map(key => JSON.parse(localStorage.getItem(key)).user?.phone), slug)).join(), newPhone, 'the stored session holds the new number');
    await button('Done').click(); await openDrawerOn(page, 'Account options'); await text(newShown).waitFor();
    assert.equal(await page.getByText(oldShown, { exact: true }).count(), 0, 'the drawer no longer shows the old number');
    await button('Close').click(); await openEditProfile(); assert.equal(await field('Mobile number').inputValue(), newShown);
    assert.equal(await page.evaluate(() => window.__telClicks), 0, 'no tel: link was used');
    assert.equal(change.replies.length, 0, 'every scripted reply was used');
    assert.deepEqual(errors, []);
    console.log(`PASS: ${slug} Change number (entry, checks, proof of the current number, number in use, wrong code and resend, rate limit, offline, cancel, success)`);
  } finally { await context.close(); await server.close(); }
}
try { for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) await run(slug, brand); } finally { await browser.close(); }
