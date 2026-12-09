import { actorFromVerifiedBearer, handle, Refusal, type Actor, type Ports } from './handler.ts';

const customer = '45000000-0000-4000-8000-000000000001';
const session = '45000000-0000-4000-8000-000000000002';
const current = '916000000041', destination = '916000000042';
const actor: Actor = { userId: customer, sessionId: session, currentPhone: current, freshOtp: true };
const now = 1_800_450_000;
function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Unexpected fixture result');
}
function fixture(overrides: Partial<Ports> = {}) {
  const calls: unknown[] = [];
  const ports: Ports = {
    authenticate: async () => { calls.push('auth'); return actor; },
    claim: async (change, ip) => { calls.push(['claim', change.actor.userId, change.destination, ip]); return { outcome: 'allowed', attemptId: 'attempt' }; },
    send: async (_token, change) => { calls.push(['send', change.destination]); },
    ready: async (change, id) => { calls.push(['ready', change.actor.sessionId, id]); return true; },
    confirm: async (change, code) => { calls.push(['confirm', change.destination, code]); return { accessToken: 'fixture-access', refreshToken: 'fixture-refresh' }; },
    ...overrides,
  };
  return { calls, ports };
}
const request = (action = 'start', phone = destination, code = '654321', bearer = true) =>
  new Request('https://example.test/functions/v1/change-phone', {
    method: 'POST', headers: { ...(bearer ? { authorization: 'Bearer fixture' } : {}), 'cf-connecting-ip': '192.0.2.45' },
    body: JSON.stringify({ action, phone, code, userId: 'untrusted' }),
  });

Deno.test('verified claims match the current phone, account, and session and require OTP less than five minutes ago', () => {
  const user = { id: customer, phone: current };
  const decoded = (amr: unknown, phone = current, sub = customer) => actorFromVerifiedBearer(
    `fixture.${btoa(JSON.stringify({ sub, phone, session_id: session, role: 'authenticated', amr })).replace(/=+$/, '')}.fixture`, user, now,
  );
  equal(decoded([{ method: 'otp', timestamp: now - 299 }]), actor);
  for (const amr of [[], [{ method: 'otp', timestamp: now - 300 }], [{ method: 'otp', timestamp: now + 1 }], [{ method: 'password', timestamp: now }]]) {
    equal(decoded(amr), { ...actor, freshOtp: false });
  }
  equal(decoded([], destination), null);
  equal(decoded([], current, session), null);
});

Deno.test('a fresh authenticated start reserves, sends only to the new number and waits for recorded hook delivery', async () => {
  const { calls, ports } = fixture();
  const response = await handle(request('start', '+91 60000 00042'), ports);
  equal(response.status, 200); equal(await response.json(), { ok: true });
  equal(calls, ['auth', ['claim', customer, destination, '192.0.2.45'], ['send', destination], ['ready', session, 'attempt']]);
  const missedHook = fixture({ ready: async () => false });
  equal((await handle(request(), missedHook.ports)).status, 503);
});

Deno.test('missing or stale proof refuses before an availability check, and a duplicate or limited request never sends', async () => {
  const stale = fixture({ authenticate: async () => ({ ...actor, freshOtp: false }) });
  equal((await handle(request(), stale.ports)).status, 403); equal(stale.calls, []);
  const guest = fixture();
  equal((await handle(request('start', destination, '', false), guest.ports)).status, 401); equal(guest.calls, []);
  for (const [outcome, status] of [['number_in_use', 409], ['same_number', 400], ['rate_limited', 429]] as const) {
    const { calls, ports } = fixture({ claim: async () => ({ outcome }) });
    const response = await handle(request(), ports);
    equal(response.status, status); equal(await response.json(), { ok: false, error: outcome }); equal(calls, ['auth']);
  }
});

Deno.test('confirmation requires an active session with a sent challenge and maps a rejected code', async () => {
  const { ports, calls } = fixture();
  const response = await handle(request('confirm'), ports);
  equal(response.status, 200); equal(await response.json(), { ok: true, accessToken: 'fixture-access', refreshToken: 'fixture-refresh' });
  equal(calls, ['auth', ['ready', session, null], ['confirm', destination, '654321']]);
  const rejected = fixture({ ready: async () => false });
  equal((await handle(request('confirm'), rejected.ports)).status, 400); equal(rejected.calls, ['auth']);
  const bad = fixture({ confirm: async () => { throw new Refusal(400, 'invalid_code'); } });
  equal(await (await handle(request('confirm'), bad.ports)).json(), { ok: false, error: 'invalid_code' });
});

Deno.test('the Auth adapter refuses automatic confirmation and verifies with phone_change only', async () => {
  const { phoneChangePorts } = await import('./auth.ts');
  const bearer = `fixture.${btoa(JSON.stringify({
    sub: customer, session_id: session, role: 'authenticated', phone: current, amr: [{ method: 'otp', timestamp: now }],
  })).replace(/=+$/, '')}.fixture`;
  let autoConfirm = true;
  const calls: { path: string; method: string; body: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? 'GET';
    const authorization = new Headers(init?.headers).get('authorization');
    calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (path === '/auth/v1/user') {
      equal(authorization, `Bearer ${bearer}`);
      return Response.json({ id: customer, phone: current });
    }
    if (path === '/auth/v1/settings') return Response.json({ phone_autoconfirm: autoConfirm, external: { phone: true, email: false } });
    if (path.endsWith('/claim_customer_phone_change')) return Response.json({ outcome: 'allowed', attempt_id: 'fixture-attempt' });
    if (path.endsWith('/customer_phone_change_ready')) return Response.json(true);
    if (path === '/auth/v1/verify') return Response.json({ user: { id: customer, phone: destination }, access_token: 'fixture-access', refresh_token: 'fixture-refresh' });
    throw new Error('Unexpected request');
  };
  const ports = phoneChangePorts({ supabase: 'https://auth.example.test', serviceKey: 'fixture-service', publicKey: 'fixture-public' }, fakeFetch, () => now * 1000);
  const make = (action: string) => new Request('https://example.test/functions/v1/change-phone', {
    method: 'POST', headers: { authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ action, phone: destination, code: '654321' }),
  });
  equal((await handle(make('start'), ports)).status, 503);
  equal(calls.map(c => c.path), ['/auth/v1/user', '/auth/v1/settings']);
  autoConfirm = false;
  calls.length = 0;
  equal((await handle(make('start'), ports)).status, 200);
  equal(calls.find(c => c.method === 'PUT')?.body, { phone: destination });
  calls.length = 0;
  equal((await handle(make('confirm'), ports)).status, 200);
  equal(calls.at(-1)?.body, { type: 'phone_change', phone: destination, token: '654321' });
});
