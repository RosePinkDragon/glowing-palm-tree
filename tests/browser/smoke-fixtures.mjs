// Shared fixtures for the split smoke journeys (#209): the synthetic identity/session/business/item rows, the Chromium launch,
// the focus helper and the consent-switch check that smoke.mjs once kept inline. Each journey still owns its own routes, so an
// unexpected request fails in that journey; nothing here answers requests on its behalf.
import { chromium } from 'playwright';
import { openAccountSettings } from './drawer.mjs';

export const launchBrowser = () => chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
// Ammu Sammu's photo grid (#39) adds category headings (level 2) around the dish headings (level 3); Kokani's a la carte list has category headings at level 3 and dishes at level 4.
export const dishHeadingsFor = slug => ({ level: slug === 'ammu-sammu' ? 3 : 4 });
export const focused = (page, text) => page.waitForFunction(expected => [document.activeElement?.textContent, document.activeElement?.getAttribute('aria-label')].includes(expected), text);
export const origin = 'https://market-fixture.supabase.co';
export const businessId = '10000000-0000-4000-8000-000000000001';
export const userId = '30000000-0000-4000-8000-000000000001';
export const itemId = '20000000-0000-4000-8000-000000000001';
export const orderId = '40000000-0000-4000-8000-000000000001';
export const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'customer@example.test', app_metadata: {}, user_metadata: {}, identities: [], created_at: new Date().toISOString() };
export const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = part({ alg: 'HS256', typ: 'JWT' }) + '.' + part({ sub: userId, aud: 'authenticated', role: 'authenticated', session_id: '80000000-0000-4000-8000-000000000001', exp: Math.floor(Date.now()/1000)+3600 }) + '.' + Buffer.from('synthetic-fixture-signature').toString('base64url');
export const session = { access_token: token, refresh_token: 'fixture-refresh', expires_in: 3600, expires_at: Math.floor(Date.now()/1000)+3600, token_type: 'bearer', user };
export const business = { contact_phone: '+919876543210', id: businessId, slug: 'ammu-sammu', name: 'Ammu Sammu', delivery_fee_paise: 2000, min_order_paise: 0, is_demo: false, ordering_enabled: true, accepting_orders: true };
export const item = { id: itemId, business_id: businessId, name: 'Fixture meal', description: 'Synthetic browser test item', category_id: '14300000-0000-4000-8000-000000000001', menu_categories: { name: 'Meals', sort_order: 0 }, price_paise: 15000, available: true, is_demo: false, is_featured: false, sort_order: 0, image_url: null };
const consentSwitch = (page, name, checked) => page.getByRole('switch', { name, exact: true, checked });
export async function checkConsentSwitches(page, useEnter = false) {
  const waitReady = (name, checked) => consentSwitch(page, name, checked)
    .and(page.locator('[aria-busy="false"]:not([aria-disabled="true"])')).waitFor();
  await waitReady('Usage analytics', false);
  await waitReady('Crash reports', false);
  // One key press should change only the focused switch.
  const usageOff = consentSwitch(page, 'Usage analytics', false);
  if (useEnter) await usageOff.press('Enter');
  else await usageOff.click();
  await waitReady('Usage analytics', true);
  await waitReady('Crash reports', false);
  await consentSwitch(page, 'Crash reports', false).click();
  await waitReady('Usage analytics', true);
  await waitReady('Crash reports', true);
  await page.getByText('Crash report preference saved.', { exact: true }).filter({ visible: true }).waitFor();
  const preferenceKey = await page.evaluate(async () => {
    const key = Object.keys(localStorage).find(name => name.startsWith('market:preferences:v2:'));
    if (!key) throw new Error('Missing preferences fixture');
    await new Promise(resolve => {
      void navigator.locks.request(key, () => new Promise(release => {
        window.releasePrivacyFixtureLock = release;
        resolve();
      }));
    });
    return key;
  });
  try {
    await consentSwitch(page, 'Usage analytics', true).press('Space');
    await waitReady('Usage analytics', false);
    await waitReady('Crash reports', true);
    await consentSwitch(page, 'Crash reports', true).click();
    await waitReady('Crash reports', false);
  } finally {
    await page.evaluate(() => window.releasePrivacyFixtureLock());
  }
  await page.getByText('Usage analytics is off.', { exact: true }).filter({ visible: true }).waitFor();
  await page.getByText('Crash reports are off.', { exact: true }).filter({ visible: true }).waitFor();
  await page.evaluate(key => window.dispatchEvent(new StorageEvent('storage', {
    key, newValue: '{"analytics":true,"push":false}',
  })), preferenceKey);
  await waitReady('Usage analytics', false);
  await waitReady('Crash reports', false);
  // A tab still running the old app writes {analytics, push} to the old key, without crashReports. After migration that key is ignored.
  await page.evaluate(v2Key => {
    const legacyKey = v2Key.replace(':v2:', ':');
    const value = '{"analytics":true,"push":true}';
    localStorage.setItem(legacyKey, value);
    window.dispatchEvent(new StorageEvent('storage', { key: legacyKey, newValue: value }));
  }, preferenceKey);
  await page.waitForTimeout(500);
  await waitReady('Usage analytics', false);
  await waitReady('Crash reports', false);
  if (useEnter) return; // the owner app reaches Settings another way; the customer app covers the migration read
  // With no v2 record, a seeded old {analytics:true} record is migrated once on load: both switches come up on.
  await page.evaluate(v2Key => {
    localStorage.removeItem(v2Key);
    localStorage.setItem(v2Key.replace(':v2:', ':'), '{"analytics":true}');
  }, preferenceKey);
  await page.reload({ waitUntil: 'networkidle' });
  await openAccountSettings(page); // #304
  await waitReady('Usage analytics', true);
  await waitReady('Crash reports', true);
}
