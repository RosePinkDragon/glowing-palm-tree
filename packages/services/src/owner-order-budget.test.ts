import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OrderBudgetError, ServiceError } from './index.ts';
import { createTestMarketServices, signInFixture } from './test-auth.ts';

const me = '21600000-0000-4000-8000-000000000001', other = '21600000-0000-4000-8000-000000000002';
const session = '21600000-0000-4000-9000-000000000001';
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
const rejects = (promise: Promise<unknown>, code: string, retryable: boolean) => assert.rejects(promise, (error: unknown) =>
  error instanceof OrderBudgetError && error.code === code && error.retryable === retryable && !error.message.includes('SECRET'));
const found = { found: true, reset: false, used: 12, limit: 50, window_resets_at: '2026-12-03T11:00:00+00:00', phone_last4: '3210' };

test('checkOrderBudget sends the slug and a +91 phone with the owner token, and maps the answer', async () => {
  await fixture({ owner_check_order_budget: Response.json(found) }, async ({ service, requests }) => {
    assert.deepEqual(await service.checkOrderBudget(' 98765 43210 '), { phoneLast4: '3210', used: 12, limit: 50, windowResetsAt: '2026-12-03T11:00:00+00:00' });
    assert.deepEqual(requests[0].body, { p_business_slug: 'ammu-sammu', p_customer_phone: '+919876543210' });
    assert.equal(requests[0].headers.get('authorization'), `Bearer ${jwt(me, session)}`);
  });
  await fixture({ owner_check_order_budget: Response.json({ ...found, used: 0, window_resets_at: null }) }, async ({ service }) =>
    assert.deepEqual(await service.checkOrderBudget('9876543210'), { phoneLast4: '3210', used: 0, limit: 50, windowResetsAt: null }));
});

test('resetOrderBudget confirms a reset answer with nothing used', async () => {
  await fixture({ owner_reset_order_budget: Response.json({ ...found, reset: true, used: 0, window_resets_at: null }) }, async ({ service, requests }) => {
    assert.deepEqual(await service.resetOrderBudget('+91 98765 43210'), { phoneLast4: '3210', used: 0, limit: 50, windowResetsAt: null });
    assert.equal(requests[0].name, 'owner_reset_order_budget');
  });
  // A reset that answers "still used" or a check answer for a reset is not trusted.
  for (const bad of [{ ...found, reset: true }, { ...found, reset: true, used: 0, window_resets_at: null, phone_last4: '12' }, found]) {
    await fixture({ owner_reset_order_budget: Response.json(bad) }, async ({ service }) => rejects(service.resetOrderBudget('9876543210'), 'INVALID_RESPONSE', false));
  }
});

test('an unknown number and another restaurant\'s customer both resolve to null, never an error', async () => {
  for (const fnName of ['owner_check_order_budget', 'owner_reset_order_budget'] as const) {
    await fixture({ [fnName]: Response.json({ found: false }) }, async ({ service }) => {
      assert.equal(await (fnName === 'owner_check_order_budget' ? service.checkOrderBudget('9876543210') : service.resetOrderBudget('9876543210')), null);
    });
  }
});

test('malformed answers are refused (a full phone, negative or fractional counts, a bad time, extra shapes)', async () => {
  for (const bad of [{ ...found, phone_last4: '+919876543210' }, { ...found, used: -1 }, { ...found, used: 1.5 }, { ...found, limit: 0 }, { ...found, window_resets_at: 'soon' }, { ...found, found: 'yes' }, [], null, 'x']) {
    await fixture({ owner_check_order_budget: Response.json(bad) }, async ({ service }) => rejects(service.checkOrderBudget('9876543210'), 'INVALID_RESPONSE', false));
  }
});

test('a bad phone is refused locally, before any request', async () => {
  await fixture({}, async ({ service, requests }) => {
    for (const phone of ['', '12345', '5876543210', 'abc', '+14155550123']) {
      await rejects(service.checkOrderBudget(phone), 'INVALID_PHONE', false);
      await rejects(service.resetOrderBudget(phone), 'INVALID_PHONE', false);
    }
    assert.equal(requests.length, 0);
  });
});

test('every database detail code has its own typed error with fixed wording', async () => {
  const table: [number, string, string, string][] = [
    [403, '42501', 'OWNER_ACCESS_REQUIRED', 'OWNER_ACCESS_REQUIRED'], [403, '42501', 'INVALID_SESSION', 'SIGN_IN_REQUIRED'], [403, '42501', '', 'OWNER_ACCESS_REQUIRED'],
    [400, '22023', 'INVALID_PHONE', 'INVALID_PHONE'], [429, 'PT429', 'RATE_LIMITED', 'RATE_LIMITED'], [401, 'PGRST301', '', 'SIGN_IN_REQUIRED'], [500, 'XX000', '', 'UNAVAILABLE'],
  ];
  for (const [status, sqlstate, detail, want] of table) {
    const retryable = want === 'RATE_LIMITED' || want === 'UNAVAILABLE';
    await fixture({ owner_check_order_budget: pg(status, sqlstate, detail || null), owner_reset_order_budget: pg(status, sqlstate, detail || null) }, async ({ service }) => {
      await rejects(service.checkOrderBudget('9876543210'), want, retryable);
      await rejects(service.resetOrderBudget('9876543210'), want, retryable);
    });
  }
  await fixture({ owner_check_order_budget: new TypeError('Failed to fetch SECRET') }, async ({ service }) => rejects(service.checkOrderBudget('9876543210'), 'NETWORK', true));
});

test('the wording of every refusal discloses nothing about accounts, other restaurants or numbers', async () => {
  const codes = ['OWNER_ACCESS_REQUIRED', 'SIGN_IN_REQUIRED', 'INVALID_PHONE', 'RATE_LIMITED', 'NETWORK', 'UNAVAILABLE', 'INVALID_RESPONSE'] as const;
  for (const code of codes) {
    const error = new OrderBudgetError(code);
    assert.doesNotMatch(error.message, /account|exist|regist|link|another|other restaurant|no customer|not found|unknown/i, code);
    assert.ok(error instanceof ServiceError);
  }
  // The server detail never reaches the message or the typed code, whatever it says.
  await fixture({ owner_check_order_budget: pg(409, 'PT409', 'CUSTOMER_ACCOUNT_EXISTS_ELSEWHERE') }, async ({ service }) => {
    const error = await service.checkOrderBudget('9876543210').catch(e => e);
    assert.ok(error instanceof OrderBudgetError && error.code === 'UNAVAILABLE' && !/account|exist/i.test(error.message));
  });
});

test('owners of this restaurant only; a customer service or another restaurant sends nothing', async () => {
  await fixture({}, async ({ service, requests }) => {
    await assert.rejects(service.checkOrderBudget('9876543210'), (error: unknown) => error instanceof ServiceError && error.code === 'ADMIN_REQUIRED');
    await assert.rejects(service.resetOrderBudget('9876543210'), (error: unknown) => error instanceof ServiceError && error.code === 'ADMIN_REQUIRED');
    assert.equal(requests.length, 0);
  }, 'customer');
});

test('a session that changed while the call was in flight delivers no result', async () => {
  for (const reset of [false, true]) {
    await fixture({ owner_check_order_budget: Response.json(found), owner_reset_order_budget: Response.json({ ...found, reset: true, used: 0, window_resets_at: null }) }, async ({ service }) => {
      const pending = reset ? service.resetOrderBudget('9876543210') : service.checkOrderBudget('9876543210');
      service.dispose();
      await assert.rejects(pending, (error: unknown) => error instanceof ServiceError && ['SESSION_CHANGED', 'DISPOSED'].includes(error.code));
    });
  }
});
