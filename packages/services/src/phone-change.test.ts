import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceError } from './index.ts';
import { createTestMarketServices, signInFixture } from './test-auth.ts';

const url = 'https://change-phone.example.test';
const customer = '45000000-0000-4000-8000-000000000001';
const initialSession = '45000000-0000-4000-8000-000000000002';
const nextSession = '45000000-0000-4000-8000-000000000003';
const currentPhone = '916000000041';
const newPhone = '916000000042';
const token = (sub: string, session_id: string, phone = currentPhone) => `e30.${Buffer.from(JSON.stringify({
  sub, session_id, phone, exp: Math.floor(Date.now() / 1000) + 3600,
})).toString('base64url')}.fixture`;
const initialToken = token(customer, initialSession);
const changedToken = token(customer, nextSession, newPhone);
const fixtureEmail = 'customer@example.test';
const code = (value: string) => (error: unknown) => error instanceof ServiceError && error.code === value;

async function fixture(run: (service: ReturnType<typeof createTestMarketServices>, state: {
  reply: () => Response | Promise<Response>;
  signInToken: string;
  requests: { authorization: string | null; body: unknown }[];
  userLookups: number;
}) => Promise<void>, audience: 'customer' | 'admin' = 'customer', signedIn = true) {
  const original = globalThis.fetch;
  const calls: { authorization: string | null; body: unknown }[] = [];
  const state = { reply: () => Response.json({ ok: true }) as Response | Promise<Response>, signInToken: initialToken, requests: calls, userLookups: 0 };
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/auth/v1/token') return Response.json({
      access_token: state.signInToken, refresh_token: 'fixture-refresh', token_type: 'bearer', expires_in: 3600,
      user: { id: customer, aud: 'authenticated', phone: currentPhone },
    });
    const authorization = new Headers(init?.headers).get('authorization');
    if (path === '/auth/v1/user') {
      state.userLookups++;
      assert.equal(authorization, `Bearer ${changedToken}`);
      return Response.json({ id: customer, aud: 'authenticated', phone: newPhone });
    }
    assert.equal(path, '/functions/v1/change-phone');
    state.requests.push({ authorization, body: JSON.parse(String(init?.body)) });
    return state.reply();
  };
  const service = createTestMarketServices({ businessSlug: 'ammu-sammu', audience, config: { url, anonKey: 'sb_publishable_test' } });
  try {
    if (signedIn) await signInFixture(service, fixtureEmail, 'fixture-password');
    await run(service, state);
  } finally { service.dispose(); globalThis.fetch = original; }
}

test('phone change sends the signed-in customer session and installs the canonical phone on confirmation', async () => {
  await fixture(async (service, state) => {
    await service.auth.startPhoneChange('+91 60000 00042');
    assert.equal((await service.auth.session())?.user.phone, currentPhone);
    state.reply = () => Response.json({ ok: true, accessToken: changedToken, refreshToken: 'changed-refresh' });
    const saved = await service.auth.confirmPhoneChange(newPhone, ' 654321 ');
    assert.equal(saved.user.id, customer);
    assert.equal((await service.auth.session())?.user.phone, newPhone);
    assert.equal(state.userLookups, 1, 'the returned session was verified with Auth');
    assert.deepEqual(state.requests, [
      { authorization: `Bearer ${initialToken}`, body: { action: 'start', phone: `+${newPhone}` } },
      { authorization: `Bearer ${initialToken}`, body: { action: 'confirm', phone: `+${newPhone}`, code: '654321' } },
    ]);
  });
});

test('phone change maps availability, fresh proof, invalid code and rate limits without using server wording', async () => {
  await fixture(async (service, state) => {
    for (const [status, server, expected] of [
      [409, 'number_in_use', 'NUMBER_IN_USE'], [403, 'reauthentication_required', 'REAUTHENTICATION_REQUIRED'],
      [400, 'same_number', 'SAME_NUMBER'], [429, 'rate_limited', 'RATE_LIMITED'], [422, 'not_on_whatsapp', 'NOT_ON_WHATSAPP'],
      [503, 'unexpected fixture text', 'GENERIC'],
    ] as const) {
      state.reply = () => Response.json({ ok: false, error: server }, { status });
      await assert.rejects(service.auth.startPhoneChange(newPhone), code(expected));
    }
    state.reply = () => Response.json({ ok: false, error: 'invalid_code' }, { status: 400 });
    await assert.rejects(service.auth.confirmPhoneChange(newPhone, '654321'), code('WRONG_OR_EXPIRED_CODE'));
    assert.equal((await service.auth.session())?.user.phone, currentPhone);
  });
});

test('phone change rejects callers without a session, owner clients and invalid inputs before the network', async () => {
  await fixture(async (service, state) => {
    await assert.rejects(service.auth.startPhoneChange(newPhone), code('SIGN_IN_REQUIRED'));
    assert.equal(state.requests.length, 0);
  }, 'customer', false);
  await fixture(async (service, state) => {
    await assert.rejects(service.auth.startPhoneChange(newPhone), code('CUSTOMER_REQUIRED'));
    assert.equal(state.requests.length, 0);
  }, 'admin');
  await fixture(async (service, state) => {
    await assert.rejects(service.auth.startPhoneChange('malformed'), code('INVALID_PHONE'));
    await assert.rejects(service.auth.confirmPhoneChange(newPhone, '123'), code('WRONG_OR_EXPIRED_CODE'));
    assert.equal(state.requests.length, 0);
  });
});

test('phone change never installs a foreign response or one returned after the initiating session was replaced', async () => {
  await fixture(async (service, state) => {
    state.reply = () => Response.json({ ok: true, accessToken: token('different-account', nextSession), refreshToken: 'fixture-refresh' });
    await assert.rejects(service.auth.confirmPhoneChange(newPhone, '654321'), code('INVALID_RESPONSE'));
    state.reply = () => Response.json({ ok: true, accessToken: token(customer, nextSession), refreshToken: 'fixture-refresh' });
    await assert.rejects(service.auth.confirmPhoneChange(newPhone, '654321'), code('INVALID_RESPONSE'));
    let reply!: (value: Response) => void;
    let reached!: () => void;
    const pending = new Promise<Response>(resolve => { reply = resolve; });
    const entered = new Promise<void>(resolve => { reached = resolve; });
    state.reply = () => { reached(); return pending; };
    const saving = service.auth.confirmPhoneChange(newPhone, '654321');
    const rejected = assert.rejects(saving, code('SESSION_CHANGED'));
    await entered;
    state.signInToken = token(customer, '45000000-0000-4000-8000-000000000004');
    await signInFixture(service, fixtureEmail, 'fixture-password');
    reply(Response.json({ ok: true, accessToken: changedToken, refreshToken: 'changed-refresh' }));
    await rejected;
    assert.equal((await service.auth.session())?.access_token, state.signInToken);
    assert.equal(state.userLookups, 0);
  });
});
