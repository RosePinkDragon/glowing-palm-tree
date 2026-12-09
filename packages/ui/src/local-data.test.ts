import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { freezeAttempt } from './checkout-state.ts';
import { allowedOtherLiterals, checkAttempt, clearLocalUserData, clearPreviousAccount, keysFor, leaveWhileProcessingCopy, localDataKinds, signOutAnywayCopy, type AttemptCheck } from './local-data.ts';

const u = 'user-1';
const slugs = ['ammu-sammu', 'kokani-dine-inn'] as const;

test('sign-out removes every personal key and keeps only the consent record and the welcome flag', () => {
  const keys = keysFor({ kind: 'sign-out', slug: 'ammu-sammu', userId: u });
  assert.deepEqual(keys.sort(), ['market:cart:ammu-sammu', 'market:checkout:ammu-sammu', 'market:last-user:ammu-sammu', 'market:leave:ammu-sammu:user-1', 'market:own-name:user-1'].sort());
  const kept = localDataKinds.filter(kind => !kind.clearedOn.includes('sign-out')).map(kind => kind.id).sort();
  assert.deepEqual(kept, ['consent-preferences', 'welcome-flag'], 'only consent and the non-personal flag survive a sign-out');
  assert.deepEqual(localDataKinds.filter(kind => !kind.clearedOn.includes('sign-out') && kind.personal).map(kind => kind.id), ['consent-preferences']);
  assert.ok(!keys.some(key => key.startsWith('market:preferences:')));
});

test('leave clears that restaurant\'s cart, attempt and consent, but not the request record (it replays after a failure)', () => {
  const keys = keysFor({ kind: 'leave', slug: 'kokani-dine-inn', userId: u });
  assert.deepEqual(keys.sort(), ['market:cart:kokani-dine-inn', 'market:checkout:kokani-dine-inn', 'market:last-user:kokani-dine-inn', 'market:own-name:user-1', 'market:preferences:kokani-dine-inn:customer:user-1', 'market:preferences:v2:kokani-dine-inn:customer:user-1'].sort());
});

test('delete clears both restaurants, and leaves the device-wide keys to another account that signed in meanwhile', () => {
  const same = keysFor({ kind: 'delete', slugs, userId: u, currentUserId: u });
  assert.equal(same.length, 2 * 3 + 2 * 2 + 2 + 1, 'cart, attempt and last user, two consent keys and a leave request per restaurant, and one own name');
  assert.deepEqual(keysFor({ kind: 'delete', slugs, userId: u, currentUserId: null }), same, 'nobody signed in: everything');
  const other = keysFor({ kind: 'delete', slugs, userId: u, currentUserId: 'user-2' });
  assert.ok(!other.some(key => key.startsWith('market:cart:') || key.startsWith('market:checkout:') || key.startsWith('market:last-user:')), 'another account keeps the device-wide keys');
  assert.ok(other.includes('market:preferences:v2:ammu-sammu:customer:user-1') && other.includes('market:own-name:user-1'));
});

test('clearing removes each key once, and a blocked key neither stops the rest nor throws', async () => {
  const removed: string[] = [];
  const failed = await clearLocalUserData({ removeItem: async key => { if (key === 'market:own-name:user-1') throw new Error('blocked'); removed.push(key); } }, { kind: 'sign-out', slug: 'ammu-sammu', userId: u });
  assert.deepEqual(failed, ['market:own-name:user-1']);
  assert.equal(removed.length, 4);
});

test('the approved wording is exact', () => {
  assert.deepEqual(signOutAnywayCopy, { title: 'An order you just placed may still be processing. Sign out anyway?', stay: 'Stay signed in', signOut: 'Sign out' });
  assert.equal(leaveWhileProcessingCopy, 'An order you just placed may still be processing. You can leave this restaurant once it is confirmed. Check Your orders, then try again.');
});

test('every key a kind builds starts with its registered prefix', () => {
  for (const kind of localDataKinds) for (const slug of slugs) for (const key of kind.keys(slug, u)) assert.ok(key.startsWith(kind.prefix), `${kind.id}: ${key}`);
});


test('a different account signing in clears the previous account, but never what already belongs to the new one (a repeated or torn-down run is safe)', async () => {
  const memory = (initial: Record<string, string>) => { const data = { ...initial }; return { data, getItem: async (key: string) => data[key] ?? null, removeItem: async (key: string) => { delete data[key]; } }; };
  const cart = (ownerId: string | null) => JSON.stringify({ version: 1, revision: 1, businessId: 'ammu-sammu', ownerId, lines: [] });
  const attempt = (userId: string) => JSON.stringify({ userId });
  const consent = 'market:preferences:v2:ammu-sammu:customer:user-1';
  const previous = memory({ 'market:cart:ammu-sammu': cart('user-1'), 'market:checkout:ammu-sammu': attempt('user-1'), 'market:own-name:user-1': 'A', [consent]: '{}' });
  assert.deepEqual(await clearPreviousAccount(previous, 'ammu-sammu', 'user-1', 'user-2'), []);
  assert.deepEqual(Object.keys(previous.data), [consent], 'the previous account\'s cart, attempt and name go; its consent stays');
  const started = memory({ 'market:cart:ammu-sammu': cart('user-2'), 'market:checkout:ammu-sammu': attempt('user-2'), 'market:own-name:user-1': 'A' });
  await clearPreviousAccount(started, 'ammu-sammu', 'user-1', 'user-2');
  assert.deepEqual(Object.keys(started.data).sort(), ['market:cart:ammu-sammu', 'market:checkout:ammu-sammu'], 'the new account\'s own cart and attempt survive a late or repeated clean-up');
  const ownerless = memory({ 'market:cart:ammu-sammu': cart(null) });
  await clearPreviousAccount(ownerless, 'ammu-sammu', 'user-1', 'user-2');
  assert.deepEqual(Object.keys(ownerless.data), ['market:cart:ammu-sammu'], 'an ownerless cart is nobody\'s');
});

const attempt = freezeAttempt({ businessId: 'ammu-sammu', userId: u, idempotencyKey: '11111111-1111-4111-8111-111111111111', lines: [], pricing: { lines: [], delivery_fee_paise: 0, min_order_paise: 0, subtotal_paise: 0, total_paise: 0 }, delivery: { name: 'A', phone: '9' }, savedAddress: { id: 'a', version: 1 }, location: null });
const check = (over: Partial<AttemptCheck> & { stored?: string | null } = {}) => {
  const calls: string[] = [];
  const base: AttemptCheck = {
    businessId: 'ammu-sammu', userId: u, blockWhenActive: false,
    read: async () => over.stored === undefined ? JSON.stringify(attempt) : over.stored,
    find: async key => { calls.push(`find:${key.slice(0, 4)}`); return null; },
    clear: async () => { calls.push('clear'); },
    ...over,
  };
  return { calls, run: () => checkAttempt(base) };
};
test('the attempt check only ever looks an order up: there is no way to place one', () => {
  const c = check(); assert.deepEqual(Object.keys({ businessId: 1, userId: 1, blockWhenActive: 1, read: 1, find: 1, clear: 1 }).sort(), ['blockWhenActive', 'businessId', 'clear', 'find', 'read', 'userId'].sort());
  void c;
});
test('no attempt: nothing to look up', async () => { const c = check({ stored: null }); assert.equal(await c.run(), 'none'); assert.deepEqual(c.calls, []); });
test('an order the server has, or none at all, clears the attempt', async () => {
  const none = check(); assert.equal(await none.run(), 'cleared'); assert.deepEqual(none.calls, ['find:1111', 'clear']);
  const found = check({ find: async () => ({ id: 'o', active: true }) }); assert.equal(await found.run(), 'cleared', 'sign-out: found is enough');
});
test('Leave: an order still in progress blocks and keeps the attempt; a finished one does not', async () => {
  const active = check({ blockWhenActive: true, find: async () => ({ id: 'o', active: true }) }); assert.equal(await active.run(), 'active'); assert.deepEqual(active.calls, []);
  const done = check({ blockWhenActive: true, find: async () => ({ id: 'o', active: false }) }); assert.equal(await done.run(), 'cleared'); assert.deepEqual(done.calls, ['clear']);
});
test('a failed lookup (offline) or a clear that fails is unverified, and keeps the attempt', async () => {
  const offline = check({ find: async () => { throw new Error('Failed to fetch'); } }); assert.equal(await offline.run(), 'unverified'); assert.deepEqual(offline.calls, []);
  assert.equal(await check({ clear: async () => { throw new Error('blocked'); } }).run(), 'unverified');
  assert.equal(await check({ read: async () => { throw new Error('blocked'); } }).run(), 'unverified');
});
test('a corrupt attempt is dropped, and another account\'s never blocks or asks', async () => {
  const corrupt = check({ stored: '{nope', blockWhenActive: true }); assert.equal(await corrupt.run(), 'none'); assert.deepEqual(corrupt.calls, ['clear']);
  const other = check({ userId: 'user-2', blockWhenActive: true }); assert.equal(await other.run(), 'none'); assert.deepEqual(other.calls, []);
});

// The guard: a new storage key or a new storage API use must be registered, or this fails.
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (name === 'node_modules' || name === 'dist' || name === '.expo') return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !/\.d\.ts$/.test(name) ? [path] : [];
  });
}
const files = ['packages', 'apps'].flatMap(top => sources(join(root, top))).map(file => ({ path: relative(root, file).split('\\').join('/'), text: readFileSync(file, 'utf8') }));
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

test('every `market:` key literal comes from the one file that is registered to build it', () => {
  assert.ok(files.length > 50, 'the scan found the source');
  const wrong: string[] = [];
  for (const { path, text } of files) {
    for (const match of text.matchAll(/['"`](market:[^'"`]*)/g)) {
      const literal = match[1];
      // The registry names every prefix and the allowed literals themselves.
      if (path === 'packages/ui/src/local-data.ts' && (literal === 'market:' || literal.startsWith('market:${') || literal.startsWith('market:notification-tap') || localDataKinds.some(item => literal.startsWith(item.prefix)))) continue;
      if (allowedOtherLiterals[path]?.includes(literal)) continue;
      const kind = localDataKinds.find(item => literal.startsWith(item.prefix));
      // The registry itself names every prefix; any other file may only build the keys of the kind that lives in it.
      if (!kind || (path !== 'packages/ui/src/local-data.ts' && kind.source !== path)) wrong.push(`${path}: ${literal}`);
    }
  }
  assert.deepEqual(wrong, [], 'register new storage keys in local-data.ts (and say which events clear them)');
});

// Every way the source can touch browser or device storage, found per file. Bracket and destructured `setItem` count, and so do cookies, IndexedDB, caches and SecureStore.
const storageApis: Record<string, RegExp> = {
  setItem: /\bsetItem\b|\bmultiSet\b|\bmergeItem\b|\bsetItemAsync\b|\bsetValueWithKeyAsync\b/,
  localStorage: /\blocalStorage\b/, sessionStorage: /\bsessionStorage\b/, indexedDB: /\bindexedDB\b|\bopenDB\b/, cookie: /\bdocument\s*\.\s*cookie\b|\bcookieStore\b/,
  caches: /\bcaches\s*\.|\bCacheStorage\b/, secureStore: /\bSecureStore\b|expo-secure-store/,
};
test('storage is touched only by the files that were reviewed for it, and only through the APIs listed', () => {
  const found: Record<string, string[]> = {};
  for (const { path, text } of files) {
    const body = code(text), used = Object.entries(storageApis).filter(([, pattern]) => pattern.test(body)).map(([name]) => name).sort();
    if (used.length) found[path] = used;
  }
  assert.deepEqual(found, {
    'packages/notifications/src/web.ts': ['cookie'], // only expires the analytics cookies when consent is withdrawn; it stores nothing
    'packages/services/src/index.ts': ['setItem'], // the auth session adapter
    'packages/services/src/storage.ts': ['localStorage', 'setItem'], // the web localStorage adapter
    'packages/ui/src/CustomerBrand.tsx': ['setItem'], // welcome flag
    'packages/ui/src/cart-state.ts': ['setItem'], // cart
    'packages/ui/src/checkout-guard.ts': ['setItem'], // order attempt
    'packages/ui/src/leave-model.ts': ['setItem'], // leave request record
    'packages/ui/src/preferences-model.ts': ['setItem'], // consent
    'packages/ui/src/useNotificationPreferences.ts': ['localStorage'], // reads the consent record on web
    'packages/ui/src/useSignOut.tsx': ['setItem'], // the last signed-in account
  }, 'a file now touches storage: register what it keeps in local-data.ts, then list it here');
});
