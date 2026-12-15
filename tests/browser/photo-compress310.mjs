import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveWeb } from '../../scripts/serve-web.mjs';
import { profilesUnavailable } from './otp-login.mjs';

// #310: a large phone photo is shrunk on the owner's device before upload. Real built owner exports of both brands,
// synthetic HTTP only. The fixture is built in the page (seeded, no files, no restaurant imagery), given an EXIF
// orientation and a GPS block here, and must arrive as a small, upright WebP with no metadata.
const api = 'https://market-fixture.supabase.co';
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const uuid = (prefix, n) => `${prefix.padEnd(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const user = { id: uuid('2', 1), email: 'owner@example.test', aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, identities: [], created_at: '2026-01-01T00:00:00Z' };
const session = { access_token: `${part({ alg: 'HS256' })}.${part({ sub: user.id, aud: 'authenticated', role: 'authenticated', session_id: user.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`, refresh_token: user.id, expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlS8AAAAASUVORK5CYII=', 'base64');
const visible = locator => locator.filter({ visible: true });
const eventually = async check => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); } assert.fail('Condition did not become true'); };

/** Insert an APP1/Exif segment (Orientation 6 = rotate 90 clockwise, plus a GPS latitude) right after SOI. */
function withExif(jpeg) {
  const tiff = Buffer.alloc(8 + 2 + 2 * 12 + 4 + 2 + 12 + 4 + 8);
  let o = 0; tiff.write('MM', o); o += 2; tiff.writeUInt16BE(42, o); o += 2; tiff.writeUInt32BE(8, o); o += 4;
  tiff.writeUInt16BE(2, o); o += 2;
  tiff.writeUInt16BE(0x0112, o); tiff.writeUInt16BE(3, o + 2); tiff.writeUInt32BE(1, o + 4); tiff.writeUInt16BE(6, o + 8); o += 12; // Orientation
  tiff.writeUInt16BE(0x8825, o); tiff.writeUInt16BE(4, o + 2); tiff.writeUInt32BE(1, o + 4); tiff.writeUInt32BE(o + 12 + 4, o + 8); o += 12; // GPSInfo -> next IFD
  tiff.writeUInt32BE(0, o); o += 4;
  tiff.writeUInt16BE(1, o); o += 2;
  tiff.writeUInt16BE(1, o); tiff.writeUInt16BE(2, o + 2); tiff.writeUInt32BE(2, o + 4); tiff.write('N\0', o + 8); o += 12; // GPSLatitudeRef
  tiff.writeUInt32BE(0, o);
  const body = Buffer.concat([Buffer.from('Exif\0\0'), tiff]);
  const segment = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([(body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  assert.deepEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
  return Buffer.concat([jpeg.subarray(0, 2), segment, jpeg.subarray(2)]);
}

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [];
try {
  for (const [brand, slug] of ['ammu-sammu', 'kokani-dine-inn'].entries()) {
    const name = brand ? 'Kokani Dine Inn' : 'Ammu Sammu', businessId = uuid('1', brand + 1);
    const admin = await serveWeb(`apps/${slug}-admin/dist/web`);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    try {
      const category = { id: uuid('3', 1), name: 'Thalis', sort_order: 0 };
      const dish = { id: uuid('4', 1), business_id: businessId, category_id: category.id, name: 'Fish thali', description: 'Synthetic.', diet: 'non_veg', price_paise: 32000, available: true, is_demo: false, is_featured: false, sort_order: 0, image_url: null };
      const business = { id: businessId, slug, name, delivery_fee_paise: 3000, min_order_paise: 15000, is_demo: false, ordering_enabled: true, accepting_orders: true, contact_phone: '+919820044556', whatsapp_phone: null, settings_version: 3, order_prefix: brand ? 'KDI' : 'AMS', service_area_source: 'owner survey', service_area_version: 'radius-12000m', service_area_verified_at: '2026-11-10T00:00:00Z' };
      const uploads = []; let failUpload = false;
      await context.addInitScript(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), { key: `market:${encodeURIComponent(api)}:${slug}:admin`, value: session });
      await context.routeWebSocket(/.*/, socket => socket.onMessage(message => {
        const data = JSON.parse(String(message)), array = Array.isArray(data);
        const [join, ref, topic, event, payload] = array ? data : [data.join_ref, data.ref, data.topic, data.event, data.payload];
        if (!['phx_join', 'heartbeat', 'phx_leave'].includes(event)) return;
        const response = { status: 'ok', response: { postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, index) => ({ ...change, id: index + 1 })) } };
        socket.send(JSON.stringify(array ? [join, ref, topic, 'phx_reply', response] : { join_ref: join, ref, topic, event: 'phx_reply', payload: response }));
      }));
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === admin.url) return route.fallback();
        assert.equal(url.origin, api, 'no third-party requests');
        const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        if (url.pathname === '/rest/v1/offer_dishes') return json([]); // the dish editor asks which offers hold the dish (#182 D4b)
        if (url.pathname === '/auth/v1/token') return json(session);
        if (url.pathname === '/auth/v1/user') return json(user);
        if (url.pathname.startsWith('/storage/v1/object/public/')) return route.fulfill({ status: 200, contentType: 'image/png', body: png });
        if (url.pathname === '/rest/v1/profiles') return profilesUnavailable(route);
        if (url.pathname === '/rest/v1/businesses') return json(business);
        if (url.pathname === '/rest/v1/business_memberships') return json({ role: 'admin' });
        if (url.pathname === '/rest/v1/orders') return json([]);
        if (url.pathname === '/rest/v1/menu_categories') return json([category]);
        if (url.pathname === '/rest/v1/menu_items') return json([{ ...dish, menu_categories: { name: category.name, sort_order: 0 } }]);
        if (url.pathname === '/functions/v1/menu-photos') {
          const headers = request.headers();
          if (headers['x-photo-action'] === 'upload') {
            if (failUpload) { uploads.push(null); return json({ message: 'unused' }, 500); }
            uploads.push(request.postDataBuffer());
            return json({ saved: true, cleanupComplete: true });
          }
          return json({ saved: true, cleanupComplete: true });
        }
        throw new Error(`Unexpected owner fixture ${request.method()} ${url.pathname}`);
      });
      const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text()); });
      await page.goto(admin.url, { waitUntil: 'networkidle' });
      const button = label => visible(page.getByRole('button', { name: label, exact: true }));
      await button('Menu').click(); await button('Edit Fish thali').click(); await button('Add photo').click();
      await visible(page.getByRole('heading', { name: 'Photo for Fish thali', exact: true })).waitFor();
      const choose = async file => { const chooser = page.waitForEvent('filechooser'); await button('Choose photo').or(button('Choose another photo')).click(); await (await chooser).setFiles(file); };

      // A 4000x3000 JPEG of about 4 MB: smooth colour with seeded noise. Raw top-left carries a red square; Orientation 6 sends it to the top right.
      const fixtureBytes = await page.evaluate(async () => {
        const canvas = document.createElement('canvas'); canvas.width = 4000; canvas.height = 3000;
        const context = canvas.getContext('2d'), image = context.createImageData(4000, 3000);
        let seed = 310; const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
        for (let y = 0; y < 3000; y++) for (let x = 0; x < 4000; x++) {
          const i = (y * 4000 + x) * 4, red = x < 600 && y < 600;
          image.data[i] = red ? 255 : 40 + (x >> 5); image.data[i + 1] = red ? 0 : 90 + (y >> 5); image.data[i + 2] = red ? 0 : 160 - (x >> 6);
          if (!red) { const n = (random() - 0.5) * 36; image.data[i] += n; image.data[i + 1] += n; image.data[i + 2] += n; }
          image.data[i + 3] = 255;
        }
        context.putImageData(image, 0, 0);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
        return [...new Uint8Array(await blob.arrayBuffer())];
      });
      const large = withExif(Buffer.from(fixtureBytes));
      assert.ok(large.length > 3 * 1024 * 1024 && large.length <= 5 * 1024 * 1024, `fixture is a large phone-sized photo, got ${large.length}`);
      assert.ok(large.includes(Buffer.from('Exif\0\0')), 'fixture carries EXIF');

      // 1. Large photo: shrunk, upright, no metadata, existing saving state and success note.
      await choose({ name: 'large-phone.jpg', mimeType: 'image/jpeg', buffer: large });
      await page.getByText('Selected: large-phone.jpg', { exact: true }).waitFor();
      await button('Upload photo').click();
      await page.getByText('Photo saved.', { exact: false }).waitFor();
      assert.equal(uploads.length, 1);
      const sent = uploads[0];
      const inspected = await page.evaluate(async bytes => {
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
        const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
        const context = canvas.getContext('2d'); context.drawImage(bitmap, 0, 0);
        const px = (x, y) => [...context.getImageData(x, y, 1, 1).data];
        return { width: bitmap.width, height: bitmap.height, topRight: px(bitmap.width - 40, 40), topLeft: px(40, 40) };
      }, [...sent]);
      console.log(`${slug}: fixture ${large.length} bytes 4000x3000 (EXIF orientation 6 + GPS) -> uploaded ${sent.length} bytes ${inspected.width}x${inspected.height}`);
      assert.equal(sent.subarray(0, 4).toString(), 'RIFF'); assert.equal(sent.subarray(8, 12).toString(), 'WEBP');
      assert.ok(sent.length <= 300 * 1024, `uploaded at most about 300 KB, got ${sent.length}`);
      assert.ok(Math.max(inspected.width, inspected.height) <= 1280, 'longest edge at most 1280');
      assert.deepEqual([inspected.width, inspected.height], [960, 1280], 'portrait after applying orientation 6');
      assert.ok(inspected.topRight[0] > 200 && inspected.topRight[1] < 70 && inspected.topRight[2] < 70, `raw top-left lands top-right: ${inspected.topRight}`);
      assert.ok(!(inspected.topLeft[0] > 200 && inspected.topLeft[1] < 70), 'orientation was applied');
      for (const marker of ['EXIF', 'Exif', 'GPS', 'XMP ']) assert.equal(sent.includes(Buffer.from(marker)), false, `no ${marker} metadata uploaded`);

      // 2. A failed re-encode never uploads the original and shows the existing error style; the editor stays usable.
      uploads.length = 0;
      await button('Add photo').click();
      await visible(page.getByRole('heading', { name: 'Photo for Fish thali', exact: true })).waitFor();
      const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400 * 1024, 7)]);
      await choose({ name: 'broken.jpg', mimeType: 'image/jpeg', buffer: broken });
      await page.getByText('Selected: broken.jpg', { exact: true }).waitFor();
      await button('Upload photo').or(button('Replace photo')).click();
      await page.getByText('Could not save photo', { exact: true }).waitFor();
      await page.getByText('This photo could not be prepared. Choose another JPEG, PNG or WebP.', { exact: true }).waitFor();
      assert.deepEqual(uploads, [], 'the original was never uploaded');
      assert.equal(await button('Reload dish photo').count(), 0, 'nothing was sent, so no uncertain-save reload is needed');
      await button('Choose another photo').waitFor();
      await page.screenshot({ path: `dist/browser/${slug}-photo-compress-error.png` });

      // 3. A small PNG is not re-encoded on the device (the server still decodes it).
      await choose({ name: 'tiny.png', mimeType: 'image/png', buffer: png });
      await page.getByText('Selected: tiny.png', { exact: true }).waitFor();
      await button('Upload photo').or(button('Replace photo')).click();
      await eventually(() => uploads.length === 1);
      assert.deepEqual(uploads[0], png, 'a small non-JPEG within the limits is sent as chosen (the server re-encodes it)');
      assert.deepEqual(errors, []);
      console.log(`PASS ${slug} photo compression (#310): large EXIF JPEG shrunk upright to WebP <= 300 KB / 1280 px without metadata; failed re-encode uploads nothing; small non-JPEG sent unchanged`);
    } finally { await context.close(); await admin.close(); }
  }
} finally { await browser.close(); }
