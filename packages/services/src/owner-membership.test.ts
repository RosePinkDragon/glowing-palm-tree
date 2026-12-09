import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OwnerMembershipError, ServiceError } from './index.ts';
import { createTestMarketServices, signInFixture } from './test-auth.ts';

const me = '59100000-0000-4000-8000-000000000001', other = '59100000-0000-4000-8000-000000000002';
const session = '59100000-0000-4000-9000-000000000001';
const jwtCache = new Map<string, string>();
const jwt = (user: string, sid: string) => {
  const key = `${user}:${sid}`; let token = jwtCache.get(key);
  if (!token) { token = `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: user, session_id: sid, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`; jwtCache.set(key, token); }
  return token;
};
type Req = { name: string; method: string; headers: Headers; body: Record<string, unknown> | null };
type Reply = Response | (() => Response) | Error;
/** Exercises the installed SDK over synthetic HTTP. `replies` maps an endpoint name (rpc or function) to what it answers. */
async function fixture(replies: Record<string, Reply>, run: (f: { service: ReturnType<typeof createTestMarketServices>; requests: Req[] }) => Promise<void>, audience: 'admin' | 'customer' = 'admin') {
  const original = globalThis.fetch, requests: Req[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)), name = url.pathname.split('/').at(-1)!;
    const headers = new Headers(init?.headers);
    if (name === 'token') return Response.json({ access_token: jwt(me, session), refresh_token: 'r', expires_in: 3600, token_type: 'bearer', user: { id: me, aud: 'authenticated' } });
    if (name === 'logout') return new Response(null, { status: 204 });
    requests.push({ name, method: init?.method ?? 'GET', headers, body: init?.body ? JSON.parse(String(init.body)) : null });
    const reply = replies[name];
    if (reply === undefined) throw new Error(`unexpected request ${name}`);
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply() : reply.clone();
  };
  const values = new Map<string, string>();
  const service = createTestMarketServices({ audience, businessSlug: 'ammu-sammu', config: { url: 'https://owners.test', anonKey: 'sb_publishable_test' }, storage: {
    getItem: k => values.get(k) ?? null, setItem: (k, v) => { values.set(k, v); }, removeItem: k => { values.delete(k); } } });
  try { await signInFixture(service, 'owner@example.test', 'synthetic-password'); await run({ service, requests }); }
  finally { service.dispose(); globalThis.fetch = original; }
}
const pg = (status: number, code: string, details: string | null) => Response.json({ code, message: 'SECRET server text', details, hint: null }, { status });
const fn = (status: number, error: string) => Response.json({ ok: false, error }, { status });
const rejects = (promise: Promise<unknown>, code: string, retryable: boolean) => assert.rejects(promise, (error: unknown) =>
  error instanceof OwnerMembershipError && error.code === code && error.retryable === retryable && !error.message.includes('SECRET'));

test('listOwners maps rows, pins the caller token and sends only the slug', async () => {
  const rows = [
    { user_id: me, display_name: 'Suresh', phone_last4: '3210', is_self: true, added_at: '2026-12-01T10:00:00+00:00' },
    { user_id: other, display_name: 'Asha', phone_last4: null, is_self: false, added_at: '2026-12-02T10:00:00+00:00' },
  ];
  await fixture({ list_owners: Response.json(rows) }, async ({ service, requests }) => {
    assert.deepEqual(await service.listOwners('ammu-sammu'), [
      { userId: me, name: 'Suresh', phoneLast4: '3210', isSelf: true, addedAt: '2026-12-01T10:00:00+00:00' },
      { userId: other, name: 'Asha', phoneLast4: null, isSelf: false, addedAt: '2026-12-02T10:00:00+00:00' },
    ]);
    assert.deepEqual(requests[0].body, { p_business_slug: 'ammu-sammu' });
    assert.equal(requests[0].headers.get('authorization'), `Bearer ${jwt(me, session)}`);
    assert.equal(await service.listOwners().then(r => r.length), 2, 'slug defaults to the service restaurant');
  });
});

test('listOwners refuses malformed rows (a full phone, a bad id, a missing flag)', async () => {
  const good = { user_id: me, display_name: 'Suresh', phone_last4: '3210', is_self: true, added_at: '2026-12-01T10:00:00Z' };
  for (const bad of [{ ...good, phone_last4: '+919876543210' }, { ...good, user_id: 'x' }, { ...good, is_self: 'yes' }, { ...good, display_name: '' }, { ...good, added_at: 'soon' }, null]) {
    await fixture({ list_owners: Response.json([bad]) }, async ({ service }) => rejects(service.listOwners('ammu-sammu'), 'INVALID_RESPONSE', false));
  }
  await fixture({ list_owners: Response.json({ not: 'a list' }) }, async ({ service }) => rejects(service.listOwners('ammu-sammu'), 'INVALID_RESPONSE', false));
});

test('listOwnerEvents maps rows, sends the limit, and validates it', async () => {
  const rows = [{ id: 7, action: 'removed', actor_name: 'Suresh', target_name: 'Former owner', target_phone_last4: null, created_at: '2026-12-03T10:00:00Z' }];
  await fixture({ list_owner_events: Response.json(rows) }, async ({ service, requests }) => {
    assert.deepEqual(await service.listOwnerEvents('ammu-sammu', 20), [{ id: 7, action: 'removed', actorName: 'Suresh', targetName: 'Former owner', targetPhoneLast4: null, createdAt: '2026-12-03T10:00:00Z' }]);
    assert.deepEqual(requests[0].body, { p_business_slug: 'ammu-sammu', p_limit: 20 });
    await service.listOwnerEvents();
    assert.equal(requests[1].body?.p_limit, 50);
    for (const limit of [0, 101, 1.5, Number.NaN]) await rejects(service.listOwnerEvents('ammu-sammu', limit), 'INVALID_REQUEST', false);
  });
  await fixture({ list_owner_events: Response.json([{ id: 1, action: 'promoted', actor_name: 'a', target_name: 'b', target_phone_last4: null, created_at: '2026-12-03T10:00:00Z' }]) },
    async ({ service }) => rejects(service.listOwnerEvents('ammu-sammu'), 'INVALID_RESPONSE', false));
});

test('removeOwner sends the target and confirms it', async () => {
  await fixture({ remove_owner: Response.json({ business_id: 'b', user_id: other, removed: true, removed_at: '2026-12-03T10:00:00Z' }) }, async ({ service, requests }) => {
    assert.deepEqual(await service.removeOwner('ammu-sammu', other), { removedAt: '2026-12-03T10:00:00Z' });
    assert.deepEqual(requests[0].body, { p_business_slug: 'ammu-sammu', p_user_id: other });
    for (const bad of ['', 'not-a-uuid', 7 as unknown as string]) await rejects(service.removeOwner('ammu-sammu', bad), 'INVALID_TARGET', false);
    assert.equal(requests.length, 1, 'a bad target never reaches the server');
  });
  for (const answer of [{ user_id: me, removed: true, removed_at: '2026-12-03T10:00:00Z' }, { user_id: other, removed: false, removed_at: '2026-12-03T10:00:00Z' }, { user_id: other, removed: true, removed_at: 'x' }, null]) {
    await fixture({ remove_owner: Response.json(answer) }, async ({ service }) => rejects(service.removeOwner('ammu-sammu', other), 'INVALID_RESPONSE', false));
  }
});

test('every C1 database detail code has its own typed error', async () => {
  const table: [number, string, string, string][] = [
    [403, '42501', 'OWNER_ACCESS_REQUIRED', 'OWNER_ACCESS_REQUIRED'], [403, '42501', 'INVALID_SESSION', 'SIGN_IN_REQUIRED'],
    [400, '22023', 'INVALID_TARGET', 'INVALID_TARGET'], [400, '22023', 'INVALID_PHONE', 'INVALID_PHONE'],
    [400, '22023', 'INVALID_DISPLAY_NAME', 'INVALID_DISPLAY_NAME'], [400, '22023', 'INVALID_REQUEST', 'INVALID_REQUEST'],
    [409, 'PT409', 'CANNOT_REMOVE_SELF', 'CANNOT_REMOVE_SELF'], [409, 'PT409', 'LAST_USABLE_OWNER', 'LAST_USABLE_OWNER'],
    [409, 'PT409', 'ALREADY_OWNER', 'ALREADY_OWNER'], [409, 'PT409', 'TARGET_PENDING_DELETION', 'TARGET_PENDING_DELETION'],
    [404, 'PT404', 'TARGET_NOT_OWNER', 'TARGET_NOT_OWNER'], [404, 'PT404', 'TARGET_NOT_FOUND', 'TARGET_NOT_FOUND'],
    [429, 'PT429', 'RATE_LIMITED', 'RATE_LIMITED'],
    [401, 'PGRST301', '', 'SIGN_IN_REQUIRED'], [403, '42501', '', 'OWNER_ACCESS_REQUIRED'], [500, 'XX000', '', 'UNAVAILABLE'],
  ];
  for (const [status, sqlstate, detail, want] of table) {
    const retryable = want === 'RATE_LIMITED' || want === 'UNAVAILABLE';
    await fixture({ list_owners: pg(status, sqlstate, detail || null), remove_owner: pg(status, sqlstate, detail || null), list_owner_events: pg(status, sqlstate, detail || null) }, async ({ service }) => {
      await rejects(service.listOwners('ammu-sammu'), want, retryable);
      await rejects(service.listOwnerEvents('ammu-sammu'), want, retryable);
      await rejects(service.removeOwner('ammu-sammu', other), want, retryable);
    });
  }
});

test('a transport failure is a retryable NETWORK error and diagnostics stay generic', async () => {
  await fixture({ list_owners: new TypeError('Failed to fetch SECRET') }, async ({ service }) => {
    await rejects(service.listOwners('ammu-sammu'), 'NETWORK', true);
  });
  await fixture({ remove_owner: pg(409, 'PT409', 'LAST_USABLE_OWNER') }, async ({ service }) => {
    const error = await service.removeOwner('ammu-sammu', other).catch(e => e);
    assert.ok(error instanceof ServiceError && error.name === 'OwnerMembershipError');
  });
});

test('addOwner calls the function with the caller token, a normalised phone and a trimmed name, and resolves with nothing', async () => {
  await fixture({ 'add-owner': Response.json({ ok: true }) }, async ({ service, requests }) => {
    assert.equal(await service.addOwner('ammu-sammu', ' 98765 43210 ', '  Asha Pawar '), undefined);
    const call = requests[0];
    assert.equal(call.method, 'POST');
    assert.deepEqual(call.body, { slug: 'ammu-sammu', phone: '+919876543210', name: 'Asha Pawar' });
    assert.equal(call.headers.get('authorization'), `Bearer ${jwt(me, session)}`);
    assert.equal(call.headers.get('apikey'), 'sb_publishable_test');
  });
});

test('addOwner refuses bad input locally, before any request', async () => {
  await fixture({}, async ({ service, requests }) => {
    for (const phone of ['', '12345', '5876543210', 'abc']) await rejects(service.addOwner('ammu-sammu', phone, 'Asha'), 'INVALID_PHONE', false);
    for (const name of ['', '   ', 'a'.repeat(121), 'A\u0000B', 'A​B']) await rejects(service.addOwner('ammu-sammu', '9876543210', name), 'INVALID_DISPLAY_NAME', false);
    await service.addOwner('ammu-sammu', '9876543210', 'a'.repeat(120)).then(() => assert.fail('no function reply was configured'), () => undefined);
    assert.equal(requests.length, 1, 'only the valid 120-character name reached the network');
  });
});

test('every add-owner function error code is typed; 429 and outages are retryable', async () => {
  const table: [number, string, string][] = [
    [401, 'unauthorized', 'SIGN_IN_REQUIRED'], [403, 'owner_access_required', 'OWNER_ACCESS_REQUIRED'], [400, 'invalid_phone', 'INVALID_PHONE'],
    [400, 'invalid_display_name', 'INVALID_DISPLAY_NAME'], [400, 'invalid_request', 'INVALID_REQUEST'], [404, 'target_not_found', 'TARGET_NOT_FOUND'],
    [409, 'already_owner', 'ALREADY_OWNER'], [409, 'target_pending_deletion', 'TARGET_PENDING_DELETION'], [429, 'rate_limited', 'RATE_LIMITED'],
    [503, 'unavailable', 'UNAVAILABLE'], [405, 'method_not_allowed', 'UNAVAILABLE'], [400, 'something_new', 'UNAVAILABLE'],
  ];
  for (const [status, error, want] of table) {
    await fixture({ 'add-owner': fn(status, error) }, async ({ service }) =>
      rejects(service.addOwner('ammu-sammu', '9876543210', 'Asha'), want, want === 'RATE_LIMITED' || want === 'UNAVAILABLE'));
  }
  await fixture({ 'add-owner': new Response('<html>bad gateway</html>', { status: 502 }) }, async ({ service }) => rejects(service.addOwner('ammu-sammu', '9876543210', 'Asha'), 'UNAVAILABLE', true));
  await fixture({ 'add-owner': new Response('too many', { status: 429 }) }, async ({ service }) => rejects(service.addOwner('ammu-sammu', '9876543210', 'Asha'), 'RATE_LIMITED', true));
  await fixture({ 'add-owner': new TypeError('Failed to fetch SECRET') }, async ({ service }) => rejects(service.addOwner('ammu-sammu', '9876543210', 'Asha'), 'NETWORK', true));
  await fixture({ 'add-owner': Response.json({ ok: 'yes' }) }, async ({ service }) => rejects(service.addOwner('ammu-sammu', '9876543210', 'Asha'), 'INVALID_RESPONSE', false));
});

test('the owner methods are for owners of this restaurant in the owners app only', async () => {
  await fixture({}, async ({ service }) => {
    for (const call of [() => service.listOwners('ammu-sammu'), () => service.listOwnerEvents('ammu-sammu'), () => service.addOwner('ammu-sammu', '9876543210', 'Asha'), () => service.removeOwner('ammu-sammu', other)]) {
      await assert.rejects(call(), (error: unknown) => error instanceof ServiceError && error.code === 'ADMIN_REQUIRED');
    }
  }, 'customer');
  await fixture({}, async ({ service, requests }) => {
    for (const call of [() => service.listOwners('kokani-dine-inn'), () => service.listOwnerEvents('kokani-dine-inn'), () => service.addOwner('kokani-dine-inn', '9876543210', 'Asha'), () => service.removeOwner('kokani-dine-inn', other)]) {
      await assert.rejects(call(), (error: unknown) => error instanceof ServiceError && error.code === 'BUSINESS_MISMATCH');
    }
    assert.equal(requests.length, 0);
  });
});

test('a session that changed while the call was in flight delivers no result', async () => {
  await fixture({ list_owners: Response.json([]) }, async ({ service }) => {
    const pending = service.listOwners('ammu-sammu');
    service.dispose();
    await assert.rejects(pending, (error: unknown) => error instanceof ServiceError && ['SESSION_CHANGED', 'DISPOSED'].includes(error.code));
  });
});
