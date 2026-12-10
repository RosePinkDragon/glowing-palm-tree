import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { offerRpcMock } from './offer-mocks.mjs';
import { otpSignIn, ownerOtpSignIn, profilesUnavailable } from './otp-login.mjs';
import { openAccountSettings, openDrawerOn } from './drawer.mjs';
import { origin, businessId, userId, itemId, orderId, user, session, business, item, launchBrowser, focused, checkConsentSwitches } from './smoke-fixtures.mjs';

// smoke.mjs now holds the Ammu Sammu customer order lifecycle and owner access/order/menu journey. The unrelated business journeys that used to
// follow it in one chain were split out (#209) and are listed one by one in tests/browser/journeys.json, each reporting its own pass/fail.
// Plain `node tests/browser/smoke.mjs` still runs everything in turn for local use; --without-standalone-journeys runs only this journey.
const categoriesOnly = process.argv.includes('--categories');
const withoutStandaloneJourneys = process.argv.includes('--without-standalone-journeys');
const trackingOnly = process.argv.includes('--tracking');
if (!trackingOnly && !categoriesOnly) {
let customerServer, adminServer, browser, context;
try {
customerServer = await serveWeb('apps/ammu-sammu-customer/dist/web');
adminServer = await serveWeb('apps/ammu-sammu-admin/dist/web');
await mkdir('dist/browser', { recursive: true });

let savedOrder;
let failOrders = false;
let holdOrders = false, orderHeld = false, releaseOrders;
let heldOrderResponses = [];
let adminAllowed = false, failMembership = false, admitVerification = false;
let failSave = true, failDelete = true;
let menuItems = [item];
let failCatalog = false;
const mutations = [];
let externalRequests = [];
const externalSockets = [];
let permissionRequests = 0;
const requests = [];
browser = await launchBrowser();
context = await browser.newContext({ viewport: { width: 390, height: 844 }, geolocation: { latitude: 17.719, longitude: 73.397, accuracy: 10 }, permissions: ['geolocation'], serviceWorkers: 'block' });
await context.routeWebSocket(/.*/, socket => {
  if (new URL(socket.url()).origin !== 'wss://market-fixture.supabase.co') { externalSockets.push(socket.url()); socket.close(); return; }
  socket.onMessage(message => {
  const data = JSON.parse(String(message));
  const array = Array.isArray(data);
  const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
  const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((value, index) => ({ ...value, id: index+1 })) } };
  if (event === 'phx_join' || event === 'heartbeat' || event === 'phx_leave') socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
  });
});
await context.addInitScript(() => { if ('Notification' in window) Notification.requestPermission = () => { window.__permissionRequests = (window.__permissionRequests || 0) + 1; return Promise.resolve('denied'); }; });
await context.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (url.origin === origin || url.hostname === '127.0.0.1') return route.fallback();
  externalRequests.push(url.href); return route.abort();
});
await context.route(origin + '/**', async route => {
  const req = route.request(), url = new URL(req.url());
  const json = value => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
  const offerMock = offerRpcMock(url, json); if (offerMock) return offerMock;
  if (url.pathname === '/auth/v1/token') return json(session);
  if (url.pathname === '/auth/v1/user') return json(user);
  if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204, body: '' });
  if (url.pathname === '/rest/v1/businesses') return json(business);
  if (url.pathname === '/rest/v1/menu_categories') return json([{ id: item.category_id, name: 'Meals', sort_order: 0 }]);
  if (url.pathname === '/rest/v1/menu_items') {
    if (req.method() === 'GET') return failCatalog ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Fixture catalog failure' }) }) : json(menuItems);
    if (req.method() === 'POST') { if (failSave) { failSave = false; return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Fixture save failure' }) }); } const row = { ...req.postDataJSON(), menu_categories: { name: 'Meals', sort_order: 0 }, id: '20000000-0000-4000-8000-000000000002' }; mutations.push(row); menuItems.push(row); return json(row); }
    if (req.method() === 'PATCH') { const values = req.postDataJSON(); mutations.push(values); menuItems = menuItems.map(row => row.id.endsWith('002') ? { ...row, ...values } : row); return json(menuItems.find(row => row.id.endsWith('002'))); }
    if (req.method() === 'DELETE') { if (failDelete) { failDelete = false; return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Fixture delete failure' }) }); } menuItems = menuItems.filter(row => !row.id.endsWith('002')); return json({ id: '20000000-0000-4000-8000-000000000002' }); }
  }
  if (url.pathname === '/rest/v1/business_memberships') { if (admitVerification) { admitVerification = false; return json({ role: 'admin' }); } } // the owner code check (#50-C) admits once; later reads follow adminAllowed
  if (url.pathname === '/rest/v1/business_memberships') return failMembership ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Fixture membership failure' }) }) : json(adminAllowed ? { role: 'admin', display_name: 'Suresh Pawar' } : null);
  if (url.pathname === '/rest/v1/rpc/daily_summary') return json({ date: '2026-11-13', collected_paise: 426000, delivered_count: 11, outstanding_paise: 221000, outstanding_count: 6, placed_count: 14, cancelled_count: 1, top_dishes: [{ name: 'Veg thali', quantity: 12 }] });
  if (url.pathname === '/rest/v1/rpc/list_addresses') return json([{ id: '48200000-0000-4000-8000-000000000001', label: 'home', custom_label: null, house: 'Flat 3', street_area: 'Bharne Naka', landmark: null, latitude: 17.719, longitude: 73.397, location_source: 'pin', version: 1, updated_at: '2026-11-15T10:00:00Z', in_area: true, distance_m: 1200 }]);
  if (url.pathname === '/rest/v1/rpc/place_order') {
    const body = req.postDataJSON(); requests.push(body);
    if (!savedOrder) {
      savedOrder = { order_number: 'AMS-2026110001', id: orderId, business_id: businessId, customer_id: userId, status: 'placed', version: 1, subtotal_paise: 15000, delivery_fee_paise: 2000, total_paise: 17000, customer_name: body.p_delivery.name, customer_phone: body.p_delivery.phone, delivery_address_line: body.p_delivery.address_line ?? 'Flat 3, Bharne Naka', created_at: new Date().toISOString(), order_items: [{ menu_item_id: itemId, name: item.name, quantity: 1, unit_price_paise: 15000, line_total_paise: 15000 }], order_status_history: [{ status: 'placed', created_at: new Date().toISOString() }] };
      return route.abort('failed'); // Server committed; response was lost.
    }
    return json({ outcome: 'placed', id: orderId });
  }
  if (url.pathname === '/rest/v1/rpc/transition_order') { const body = req.postDataJSON(); mutations.push(body); savedOrder = { ...savedOrder, status: body.p_status, version: savedOrder.version + 1 }; return json({ id: orderId }); }
  if (url.pathname === '/rest/v1/orders') { if (holdOrders) { orderHeld = true; await new Promise(resolve => { heldOrderResponses.push(resolve); releaseOrders = () => { const pending = heldOrderResponses; heldOrderResponses = []; pending.forEach(done => done()); }; }); } if (failOrders) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ message: 'Fixture order load failure' }) }); return json(url.searchParams.has('id') ? (savedOrder?.id === url.searchParams.get('id')?.slice(3) ? savedOrder : null) : savedOrder ? [savedOrder] : []); }
  if (url.pathname === '/rest/v1/customer_businesses') return json([]); // one restaurant only: Leave stays hidden (#52)
  if (url.pathname === '/rest/v1/profiles') return profilesUnavailable(route); // the drawer reads the profile (#45): unavailable here
  throw new Error('Unhandled fixture request: ' + req.method() + ' ' + url.pathname);
});
const errors = [];
const open = async () => { const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message)); await page.goto(customerServer.url, { waitUntil: 'networkidle' }); await page.getByRole('button', { name: /^(?:Add to cart|Add one )/ }).first().waitFor(); return page; };
const account = openAccountSettings; // #304: waits for the drawer and for the settings button to stop moving
// Customers and owners sign in with the WhatsApp-code screens (#50-B, #50-C). The owners' code check admits this fixture user once so that the later access-denied states still come from the server's membership answer.
const ownerSignIn = async page => { admitVerification = true; await ownerOtpSignIn(page, { email: user.email }); await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor(); };
const signIn = async page => { await otpSignIn(page, { email: user.email }); await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor(); };
const prepareCart = async (page, add = true) => {
  await openDrawerOn(page, 'Browse menu'); await page.getByRole('button', { name: 'Browse menu', exact: true }).click();
  if (add) await page.getByRole('button', { name: 'Add to cart', exact: true }).click();
  await page.getByRole('button', { name: /^Cart \(/ }).click();
  await page.getByLabel('Name', { exact: true }).filter({ visible: true }).fill('Test Customer');
  await page.getByLabel('Mobile number', { exact: true }).filter({ visible: true }).fill('9876543210');
  await page.getByText('Deliver to Home', { exact: true }).filter({ visible: true }).waitFor();
};
  const first = await open();
  await first.getByRole('button', { name: 'Add to cart', exact: true }).click();
  await first.getByRole('button', { name: /^Cart \(/ }).click();
  await first.getByLabel('Name', { exact: true }).filter({ visible: true }).fill('Guest draft');
  await first.getByRole('button', { name: 'Place order', exact: true }).click();
  await otpSignIn(first, { email: user.email });
  await first.getByLabel('Name', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(new URL(first.url()).pathname, '/cart');
  assert.equal(await first.getByLabel('Name', { exact: true }).filter({ visible: true }).inputValue(), 'Guest draft');
  await first.getByRole('button', { name: 'Remove one Fixture meal', exact: true }).click();
  await account(first);
  console.log('PASS: guest checkout returns to cart after login with form draft retained');
  await first.getByRole('button', { name: 'Turn notifications on', exact: true }).waitFor();
  assert.deepEqual(externalRequests, []);
  await checkConsentSwitches(first);
  assert.deepEqual(externalRequests, [], 'consent without provider configuration sends nothing');
  console.log('PASS: both consent switches work independently and send nothing without provider configuration');
  assert.equal(await first.evaluate(() => window.__permissionRequests || 0), 0);
  await first.getByRole('button', { name: 'Turn notifications on', exact: true }).click();
  await first.getByText('Notifications are not available yet.', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(await first.evaluate(() => window.__permissionRequests || 0), 0);
  await first.getByRole('button', { name: 'Sign out', exact: true }).click();
  await first.getByRole('button', { name: 'Get code', exact: true }).waitFor();
  assert.equal(await first.getByLabel('Mobile number', { exact: true }).filter({ visible: true }).inputValue(), '', 'the phone field starts empty after sign-out');
  console.log('PASS: sign-in/sign-out clears credentials in mounted account panel');
  await signIn(first); await prepareCart(first);
  const second = await open(); await prepareCart(second, false);
  await first.getByRole('button', { name: 'Place order', exact: true }).click();
  await first.getByText('Order awaiting confirmation', { exact: true }).filter({ visible: true }).waitFor();
  await second.getByText('Order awaiting confirmation', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(await second.getByRole('button', { name: 'Place order', exact: true }).isDisabled(), true);
  failCatalog = true;
  await second.reload({ waitUntil: 'networkidle' });
  await second.getByRole('heading', { name: "We can't load the menu right now", exact: true }).filter({ visible: true }).waitFor(); // a catalog 500 is a server fault, not offline (#57)
  assert.equal(await second.getByText("You're offline").count(), 0);
  await second.getByRole('button', { name: 'Retry order recovery', exact: true }).click();
  await second.getByText('Order AMS-2026110001', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(requests.length, 2); assert.deepEqual(requests[1], requests[0]);
  failCatalog = false;
  await second.getByRole('button', { name: 'Retry loading', exact: true }).click();
  await second.getByText('₹170 cash on delivery', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(await second.getByText('₹170 cash on delivery', { exact: true }).filter({ visible: true }).count(), 1);
  await second.screenshot({ path: 'dist/browser/customer-confirmed-mobile.png', fullPage: true });
  assert.deepEqual(errors, []);
  console.log('PASS: cross-tab lost-response recovery reuses exact key/payload, survives catalog failure and confirms one server order');

  // A real receipt remains placed, but a newer successful detail must not regress
  // to that receipt while a subsequent server refresh is delayed.
  savedOrder = { ...savedOrder, version: savedOrder.version + 1, status: 'accepted' };
  await second.getByRole('button', { name: 'Refresh orders', exact: true }).click();
  await second.getByText('The restaurant accepted your order', { exact: true }).filter({ visible: true }).waitFor();
  holdOrders = true; orderHeld = false;
  await second.getByRole('button', { name: 'Refresh orders', exact: true }).click();
  for (let i = 0; i < 50 && !orderHeld; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(orderHeld, true);
  assert.equal(await second.getByText('The restaurant accepted your order', { exact: true }).filter({ visible: true }).count(), 1);
  assert.equal(await second.getByText('Your order is with the restaurant', { exact: true }).filter({ visible: true }).count(), 0);
  holdOrders = false; releaseOrders();
  await second.getByText('Refreshing order…', { exact: true }).filter({ visible: true }).waitFor({ state: 'hidden' });
  // Restore the shared fixture for later independent owner transition assertions.
  savedOrder = { ...savedOrder, version: 1, status: 'placed' };
  console.log('PASS: refreshing a newer successful detail never falls back to its original placed receipt');

  // Real paths survive reload and back; missing orders are distinct from loading.
  assert.equal(new URL(second.url()).pathname, '/orders/' + orderId);
  await second.reload({ waitUntil: 'networkidle' });
  await second.getByText('Order AMS-2026110001', { exact: true }).filter({ visible: true }).waitFor();
  failOrders = true;
  await second.reload({ waitUntil: 'networkidle' });
  await second.getByText('Could not load your orders', { exact: true }).filter({ visible: true }).waitFor();
  failOrders = false;
  await second.getByRole('button', { name: 'Retry orders', exact: true }).click();
  await second.getByText('Order AMS-2026110001', { exact: true }).filter({ visible: true }).waitFor();
  await second.goto(customerServer.url + '/orders/90000000-0000-4000-8000-000000000009', { waitUntil: 'networkidle' });
  await second.getByText("We can't show this order", { exact: true }).filter({ visible: true }).waitFor();
  // Drawer traps keyboard focus, dismisses with Escape and restores its opener.
  await openDrawerOn(second, 'Close');
  await focused(second, 'Your account');
  await second.waitForTimeout(250);
  await second.screenshot({ path: 'dist/browser/customer-drawer-mobile.png', fullPage: true });
  await second.keyboard.press('Shift+Tab'); await focused(second, 'Log out');
  await second.keyboard.press('Tab'); await focused(second, '×');
  await second.keyboard.press('Escape'); await focused(second, 'Account');
  await openDrawerOn(second, 'Browse menu'); await second.getByRole('button', { name: 'Browse menu', exact: true }).click();
  await second.getByRole('button', { name: 'Add to cart', exact: true }).click();
  await second.getByRole('button', { name: /^Cart \(/ }).click();
  await second.getByLabel('Name', { exact: true }).filter({ visible: true }).fill('Draft stays');
  await second.goBack();
  await second.getByRole('button', { name: /^Cart \(/ }).click();
  assert.equal(await second.getByLabel('Name', { exact: true }).filter({ visible: true }).inputValue(), 'Draft stays');
  const acceptedTap = await second.evaluate(async id => {
    const channel = new MessageChannel();
    const accepted = new Promise(resolve => { channel.port1.onmessage = event => { resolve(event.data?.accepted); channel.port1.close(); }; });
    const event = new MessageEvent('message', { data: { type: 'market:notification-tap', path: `/orders/${id}` }, ports: [channel.port2] });
    Object.defineProperty(event, 'source', { value: { scriptURL: location.origin + '/firebase-messaging-worker.js' } });
    navigator.serviceWorker.dispatchEvent(event);
    return accepted;
  }, orderId);
  assert.equal(acceptedTap, true);
  await second.getByText('Order AMS-2026110001', { exact: true }).filter({ visible: true }).waitFor();
  await second.goBack();
  assert.equal(new URL(second.url()).pathname, '/cart');
  assert.equal(await second.getByLabel('Name', { exact: true }).filter({ visible: true }).inputValue(), 'Draft stays');
  assert.equal(await second.getByRole('button', { name: /^Cart \(/ }).count(), 0, 'the cart page has no separate View cart bar');
  const asset = await context.request.get(customerServer.url + '/orders/missing.js'); assert.equal(asset.status(), 404);
  const worker = await context.request.get(customerServer.url + '/firebase-messaging-worker.js'); assert.match(worker.headers()['content-type'], /javascript/);
  // A signed-out deep link returns to its exact order after authenticating.
  holdOrders = true;
  await openDrawerOn(second, 'Your orders'); await second.getByRole('button', { name: 'Your orders', exact: true }).click();
  await second.getByRole('dialog').waitFor({ state: 'hidden' });
  await second.getByRole('button', { name: 'Refresh orders', exact: true }).click();
  for (let i = 0; i < 50 && !orderHeld; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(orderHeld, true);
  await account(second); await second.getByRole('button', { name: 'Sign out', exact: true }).click();
  await second.getByLabel('Mobile number', { exact: true }).filter({ visible: true }).waitFor();
  holdOrders = false; releaseOrders();
  await second.waitForTimeout(100);
  assert.equal(await second.getByText('Order AMS-2026110001', { exact: true }).filter({ visible: true }).count(), 0);
  await second.goto(customerServer.url + '/orders/' + orderId, { waitUntil: 'networkidle' });
  await otpSignIn(second, { email: user.email });
  await second.getByText('Order AMS-2026110001', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(new URL(second.url()).pathname, '/orders/' + orderId);
  await second.setViewportSize({ width: 1440, height: 900 });
  await second.screenshot({ path: 'dist/browser/customer-order-desktop.png', fullPage: true });
  console.log('PASS: deep-link reload/login return, missing-order state, browser back with draft retention, drawer keyboard focus and asset exclusions');

  const admin = await context.newPage(); admin.on('pageerror', error => errors.push(error.message));
  await admin.goto(adminServer.url, { waitUntil: 'networkidle' });
  await ownerSignIn(admin);
  await admin.getByText('Access denied', { exact: true }).filter({ visible: true }).waitFor();
  // Owner tabs exist only after the server confirms membership; sign out stays available meanwhile.
  const ownerTabs = admin.getByRole('navigation', { name: 'Owner sections' });
  const ownerTab = name => ownerTabs.getByRole('button', { name: new RegExp(`^${name}(,|$)`) }); // the Orders name gains ", N new"
  assert.equal(await ownerTabs.count(), 0, 'access denied shows no owner tabs');
  await admin.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
  failMembership = true;
  await admin.reload({ waitUntil: 'networkidle' });
  await admin.getByText('Could not check access', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(await ownerTabs.count(), 0, 'an access check error shows no owner tabs');
  failMembership = false; adminAllowed = true;
  await admin.getByRole('button', { name: 'Retry', exact: true }).click();
  await ownerTabs.waitFor();
  assert.deepEqual((await ownerTabs.getByRole('button').allTextContents()).map(text => text.replace(/^\d+|\d+$/g, '')), ['Orders', 'Menu', 'Today', 'Settings']);
  assert.equal(await ownerTab('Orders').getAttribute('aria-current'), 'page');
  await admin.getByRole('heading', { name: 'Orders', exact: true }).waitFor();
  await admin.getByRole('button', { name: 'Accept order AMS-2026110001', exact: true }).waitFor();
  await admin.getByRole('button', { name: 'Details for AMS-2026110001', exact: true }).click();
  await focused(admin, 'Order AMS-2026110001');
  await admin.getByRole('button', { name: 'Cancel order', exact: true }).click();
  await focused(admin, 'Cancel order AMS-2026110001?');
  { // #53 p6: the full order number stays on one line in the cancel title
    const lines = await admin.getByText('AMS-2026110001?', { exact: true }).filter({ visible: true }).evaluate(el => el.getClientRects().length);
    assert.equal(lines, 1, 'cancel title keeps the order number unbroken');
  }
  await admin.getByRole('button', { name: 'Keep the order', exact: true }).click();
  await focused(admin, 'Cancel order');
  assert.equal(mutations.length, 0);
  await admin.getByRole('button', { name: 'Accept order', exact: true }).click();
  await admin.getByText('Order AMS-2026110001 updated to Accepted.', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(mutations[0].p_status, 'accepted');
  await admin.getByRole('button', { name: 'Start preparing', exact: true }).waitFor();
  await admin.getByRole('button', { name: 'Cancel order', exact: true }).click();
  await admin.getByRole('button', { name: 'Cancel the order', exact: true }).click();
  await admin.getByText('Order AMS-2026110001 updated to Cancelled.', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(mutations[1].p_status, 'cancelled');
  assert.equal(await admin.getByRole('button', { name: 'Cancel order', exact: true }).count(), 0, 'cancelled orders have no actions');
  await admin.getByRole('button', { name: 'Back', exact: true }).click();
  await admin.getByRole('button', { name: 'Menu', exact: true }).click();
  await admin.getByRole('button', { name: 'Add dish', exact: true }).click();
  const addDialog = admin.getByRole('dialog');
  await addDialog.getByLabel('Dish name', { exact: true }).fill('Test dish');
  await addDialog.getByLabel('Price in rupees', { exact: true }).fill('123.45');
  await admin.getByRole('button', { name: 'Save dish', exact: true }).click();
  await admin.getByText('Choose a diet classification.', { exact: true }).waitFor();
  await addDialog.getByRole('button', { name: 'Contains egg', exact: true }).click();
  await admin.getByRole('button', { name: 'Save dish', exact: true }).click();
  await addDialog.getByRole('alert').getByText(/Fixture save failure/).waitFor();
  assert.equal(await addDialog.getByLabel('Dish name', { exact: true }).inputValue(), 'Test dish');
  assert.equal(await addDialog.getByRole('button', { name: 'Category: Meals', exact: true }).count(), 1, 'the only category is preselected');
  assert.equal(await addDialog.getByLabel('Price in rupees', { exact: true }).inputValue(), '123.45');
  await admin.getByRole('button', { name: 'Save dish', exact: true }).click();
  await admin.getByRole('button', { name: 'Edit Test dish', exact: true }).waitFor();
  assert.equal(mutations[2].price_paise, 12345);
  assert.equal(mutations[2].diet, 'egg');
  await admin.getByRole('button', { name: 'Edit Test dish', exact: true }).click();
  await focused(admin, 'Edit dish');
  assert.equal(await admin.getByRole('dialog').getByRole('alert').count(), 0);
  await admin.getByRole('button', { name: 'Close', exact: true }).click();
  await focused(admin, 'Edit Test dish');
  await admin.getByRole('button', { name: 'Edit Test dish', exact: true }).click();
  await admin.getByLabel('Price in rupees', { exact: true }).fill('125.67');
  await admin.getByRole('button', { name: 'Save changes', exact: true }).click();
  await admin.getByText('₹125.67', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(mutations[3].price_paise, 12567);
  await admin.getByRole('button', { name: 'Edit Test dish', exact: true }).click();
  await admin.getByRole('button', { name: 'Delete this dish', exact: true }).click();
  await focused(admin, 'Delete Test dish?');
  await admin.getByRole('button', { name: 'Keep dish', exact: true }).click();
  await focused(admin, 'Delete this dish');
  await admin.getByRole('button', { name: 'Delete this dish', exact: true }).click();
  await admin.getByRole('button', { name: 'Delete dish', exact: true }).click();
  await admin.getByRole('dialog').getByRole('alert').getByText(/Fixture delete failure/).waitFor();
  await admin.getByRole('button', { name: 'Keep dish', exact: true }).click();
  await admin.getByRole('button', { name: 'Delete this dish', exact: true }).click();
  assert.equal(await admin.getByRole('dialog').getByRole('alert').count(), 0);
  await admin.getByRole('button', { name: 'Delete dish', exact: true }).click();
  await admin.getByText('Test dish deleted.', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(menuItems.length, 1);
  assert.equal(await ownerTab('Menu').getAttribute('aria-current'), 'page');
  await ownerTab('Today').click();
  await admin.getByText('Still to collect now', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(await admin.getByText("Today's summary is coming soon").count(), 0, 'the placeholder is gone');
  assert.equal(await ownerTab('Today').getAttribute('aria-current'), 'page');
  assert.equal(await ownerTab('Menu').getAttribute('aria-current'), null);
  assert.equal(await admin.getByRole('button', { name: 'Details for AMS-2026110001' }).count(), 0, 'order cards are only on the Orders tab');
  await ownerTab('Settings').click();
  await admin.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  // Owners' Settings follows p. 10: owner card from the membership name, alert and privacy switches, Log out.
  await admin.getByRole('heading', { name: 'Suresh Pawar', exact: true }).waitFor();
  await admin.getByText(`${user.email} · Owner`, { exact: true }).filter({ visible: true }).waitFor();
  for (const heading of ['Restaurant', 'New order alerts on this phone', 'Privacy']) await admin.getByRole('heading', { name: heading, exact: true }).waitFor();
  const notifications = admin.getByRole('switch', { name: 'Notifications', exact: true });
  await notifications.waitFor(); assert.equal(await notifications.isChecked(), false);
  await checkConsentSwitches(admin, true);
  await admin.getByText('Phone numbers, delivery fee, minimum order', { exact: true }).filter({ visible: true }).waitFor();
  await admin.getByText('Who can manage Ammu Sammu', { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(await admin.getByText('Coming soon', { exact: true }).filter({ visible: true }).count(), 2, 'ring and test alert are announced');
  assert.equal(await admin.getByRole('button', { name: /Ring|test alert|Coming soon/ }).count(), 0, 'placeholders are not interactive');
  assert.equal(await admin.getByRole('button', { name: 'Owners', exact: true }).filter({ visible: true }).count(), 1, 'Owners (#59) opens its screen');
  assert.equal(await admin.getByRole('button', { name: 'Restaurant details', exact: true }).filter({ visible: true }).count(), 1, 'Restaurant details (#60) opens its screen');
  assert.equal(await admin.getByRole('button', { name: /Turn (analytics|notifications)/ }).count(), 0, 'the old preference buttons are gone');
  await ownerTab('Orders').click();
  await admin.getByRole('button', { name: 'Done', exact: true }).waitFor();
  await ownerTab('Settings').click();
  await admin.getByRole('button', { name: 'Log out', exact: true }).click();
  await admin.getByRole('button', { name: 'Get code', exact: true }).waitFor();
  assert.equal(await ownerTabs.count(), 0, 'signing out removes owner tabs');
  await admin.getByText("This app is for Ammu Sammu's owners. Customers order from the Ammu Sammu app.", { exact: true }).filter({ visible: true }).waitFor();
  assert.equal(await admin.getByLabel('Mobile number', { exact: true }).filter({ visible: true }).inputValue(), '', 'the previous number is not kept after sign-out');
  console.log('PASS: owner tabs appear only after server access; denied/error states hide them; tab switching and sign-out');
  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(externalSockets, []);
  permissionRequests += await first.evaluate(() => window.__permissionRequests || 0);
  permissionRequests += await admin.evaluate(() => window.__permissionRequests || 0);
  assert.equal(permissionRequests, 0);
  console.log('PASS: admin membership, order transition, cancellation and menu CRUD');

} finally { await context?.close(); await browser?.close(); await customerServer?.close(); await adminServer?.close(); }

}

if (!withoutStandaloneJourneys) {
  const split = ['brand-diet-categories', 'owner-orders100', 'tracking47'];
  const standalone = ['account', 'addresses48', 'closed58', 'owner-menu', 'owner58', 'owner48', 'owner60', 'owner53name'];
  const journeys = trackingOnly ? ['tracking47'] : categoriesOnly ? ['brand-diet-categories'] : [...split, ...standalone];
  for (const journey of journeys) await import(`./${journey}.mjs`);
}
