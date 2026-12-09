import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkHostedAuthConfig } from './hosted-auth-config.mjs';
import { checkLiveAuth } from './hosted-auth-live.mjs';
const env = { SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst', SUPABASE_ACCESS_TOKEN: 'fake-token' };
const uri = `https://${env.SUPABASE_PROJECT_REF}.supabase.co/functions/v1/send-sms-hook`;
const safe = { external_email_enabled: false, external_phone_enabled: true, sms_autoconfirm: false, disable_signup: false, sms_test_otp: '', sms_otp_exp: 600, sms_max_frequency: 30, rate_limit_sms_sent: 30, security_captcha_enabled: true, security_captcha_provider: 'turnstile', security_captcha_secret: 'fake-secret', site_url: 'https://example.org', uri_allow_list: 'https://example.org', hook_custom_access_token_enabled: false, hook_mfa_verification_attempt_enabled: false, hook_password_verification_attempt_enabled: false, hook_send_sms_enabled: true, hook_send_sms_uri: uri, hook_send_sms_secrets: 'fake-hook-secret', hook_send_email_enabled: false, hook_before_user_created_enabled: false, hook_after_user_created_enabled: false };
const check = (data, opts = {}) => checkLiveAuth({ env, fetchImpl: async () => ({ ok: true, json: async () => data }), ...opts });
test('safe response passes without network', async () => assert.deepEqual(await check(safe), []));
test('unsafe settings fail without leaking values', async () => {
  for (const [key, value] of Object.entries({ sms_test_otp: '+15555555555:123456', security_captcha_enabled: false, security_captcha_provider: '', security_captcha_secret: '', site_url: 'http://localhost', uri_allow_list: 'http://localhost', hook_send_sms_enabled: false })) {
    const result = await check({ ...safe, [key]: value });
    assert.ok(result.length, key); assert.doesNotMatch(result.join(' '), /15555555555|fake-token/);
  }
});
test('missing credentials, errors, malformed JSON and missing fields fail', async () => {
  assert.ok((await check(safe, { env: {} })).length);
  assert.ok((await check(safe, { env: { SUPABASE_PROJECT_REF: env.SUPABASE_PROJECT_REF } })).length);
  for (const status of [401, 500]) assert.ok((await check(safe, { fetchImpl: async () => ({ ok: false, status }) })).length);
  assert.ok((await check(safe, { fetchImpl: async () => { throw Error('fake-token'); } })).length);
  assert.ok((await check(safe, { fetchImpl: async () => ({ ok: true, json: async () => { throw Error(); } }) })).length);
  assert.ok((await check({ ...safe, security_captcha_provider: {} })).length);
  assert.ok((await check({ ...safe, security_captcha_provider: '  ' })).length);
  const missing = { ...safe }; delete missing.sms_test_otp;
  assert.ok((await check(missing)).length); assert.ok((await check({ ...safe, sms_test_otp: {} })).length);
});

const committed = readFileSync(new URL('../../supabase/config.toml', import.meta.url), 'utf8');
const uriReference = 'env(SUPABASE_AUTH_HOOK_SEND_SMS_URI)';
const secretLine = 'secrets = "env(SUPABASE_AUTH_HOOK_SEND_SMS_SECRET)"';
const checkCommitted = text => checkHostedAuthConfig(text, { projectRef: env.SUPABASE_PROJECT_REF });

test('the committed and live checks agree on the Send SMS destination', async () => {
  for (const candidate of [
    uri,
    uri.replace('https:', 'http:'),
    uri.replace(env.SUPABASE_PROJECT_REF, 'zyxwvutsrqponmlkjihg'),
    uri.replace('send-sms-hook', 'another-function'),
    uri + '?extra=1',
  ]) {
    const expected = candidate === uri;
    assert.equal(checkCommitted(committed.replace(uriReference, candidate)).length === 0, expected);
    assert.equal((await check({ ...safe, hook_send_sms_uri: candidate })).length === 0, expected);
  }
});

test('both checks reject missing Send SMS secrets and other enabled hooks', async () => {
  assert.ok(checkCommitted(committed.replace(secretLine, '')).length);
  const { hook_send_sms_secrets: secret, ...withoutSecret } = safe;
  assert.ok((await check(withoutSecret)).length);
  assert.ok((await check({ ...safe, hook_send_sms_secrets: ' ' })).length);

  for (const key of Object.keys(safe).filter(key => /^hook_.*_enabled$/.test(key) && key !== 'hook_send_sms_enabled')) {
    const name = key.slice('hook_'.length, -'_enabled'.length);
    assert.ok(checkCommitted(committed + `\n[auth.hook.${name}]\nenabled = true\n`).length);
    const result = await check({ ...safe, [key]: true });
    assert.ok(result.length);
    assert.ok(!result.join(' ').includes(secret));
  }
});

test('null means unset, while malformed fields and unknown hooks fail', async () => {
  const disabled = { ...safe, sms_test_otp: null, uri_allow_list: null, hook_send_email_enabled: null };
  assert.deepEqual(await check(disabled), []);
  for (const key of ['security_captcha_enabled', 'security_captcha_provider', 'security_captcha_secret',
    'hook_send_sms_enabled', 'hook_send_sms_uri', 'hook_send_sms_secrets', 'site_url']) {
    assert.ok((await check({ ...safe, [key]: null })).length, key);
  }
  for (const key of Object.keys(safe)) {
    assert.ok((await check({ ...safe, [key]: {} })).length, key);
  }
  assert.ok((await check({ ...safe, hook_new_unrecognized_enabled: false })).length);
});

test('redacted nonempty secret fields count as configured', async () => {
  assert.deepEqual(await check({ ...safe, security_captcha_secret: '********', hook_send_sms_secrets: '********' }), []);
});

test('requests only the target Auth config and aborts after the configured 15-second deadline', async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  let request;
  const pending = check(safe, {
    fetchImpl: (url, options) => {
      request = { url, ...options };
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    },
  });
  assert.equal(request.url, `https://api.supabase.com/v1/projects/${env.SUPABASE_PROJECT_REF}/config/auth`);
  assert.equal(request.method, 'GET');
  assert.equal(request.headers.Authorization, `Bearer ${env.SUPABASE_ACCESS_TOKEN}`);
  assert.equal(request.redirect, 'error');
  assert.equal(request.signal, deadline.signal);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[15_000]]);
  deadline.abort();
  assert.ok((await pending).length);
});

test('OTP expiry and resend interval: committed config and live check agree', async () => {
  const cases = [
    ['otp_expiry = 600', 'otp_expiry = 3600', { sms_otp_exp: 3600 }, false],
    ['otp_expiry = 600', 'otp_expiry = 601', { sms_otp_exp: 601 }, false],
    ['otp_expiry = 600', 'otp_expiry = 300', { sms_otp_exp: 300 }, true],
    ['otp_expiry = 600\n', '', { sms_otp_exp: null }, false],
    ['max_frequency = "30s"', 'max_frequency = "10s"', { sms_max_frequency: 10 }, false],
    ['max_frequency = "30s"', 'max_frequency = "1m"', { sms_max_frequency: 60 }, true],
    ['max_frequency = "30s"\n', '', { sms_max_frequency: null }, false],
  ];
  for (const [from, to, live, ok] of cases) {
    assert.ok(committed.includes(from), from);
    assert.equal(checkCommitted(committed.replace(from, to)).length === 0, ok, to);
    assert.equal((await check({ ...safe, ...live })).length === 0, ok, JSON.stringify(live));
  }
});

test('SMS rate limit: unset passes, a value above the default of 30 per hour fails, in both checks', async () => {
  assert.deepEqual(checkCommitted(committed), []);
  assert.deepEqual(await check({ ...safe, rate_limit_sms_sent: null }), []);
  assert.deepEqual(checkCommitted(committed + '\n[auth.rate_limit]\nsms_sent = 10\n'), []);
  assert.ok(checkCommitted(committed + '\n[auth.rate_limit]\nsms_sent = 31\n').length);
  assert.deepEqual(await check({ ...safe, rate_limit_sms_sent: 10 }), []);
  assert.ok((await check({ ...safe, rate_limit_sms_sent: 31 })).length);
});

test('live check requires the OTP fields to be present integers or null', async () => {
  for (const field of ['sms_otp_exp', 'sms_max_frequency', 'rate_limit_sms_sent']) {
    const missing = { ...safe }; delete missing[field];
    assert.ok((await check(missing)).length, field);
    assert.ok((await check({ ...safe, [field]: '600' })).length, field);
  }
});

test('email provider (#50): must be off in the committed config and live; unset fails because it defaults on', async () => {
  assert.deepEqual(checkCommitted(committed), []);
  assert.ok(committed.includes('[auth.email]\nenable_signup = false'));
  assert.ok(checkCommitted(committed.replace('[auth.email]\nenable_signup = false', '[auth.email]\nenable_signup = true')).length);
  assert.ok(checkCommitted(committed.replace('[auth.email]\nenable_signup = false\n', '')).length, 'unset');
  assert.deepEqual(await check({ ...safe, external_email_enabled: false }), []);
  assert.ok((await check({ ...safe, external_email_enabled: true })).length);
  assert.ok((await check({ ...safe, external_email_enabled: null })).length, 'null is unset');
  const missing = { ...safe }; delete missing.external_email_enabled;
  assert.ok((await check(missing)).length);
});

test('phone sign-up must stay on in both checks (a new number creates its account)', async () => {
  assert.ok(checkCommitted(committed + '\n[auth]\nenable_signup = false\n').length);
  assert.ok(checkCommitted(committed.replace('[auth.sms]\nenabled = true', '[auth.sms]\nenabled = true\nenable_signup = false')).length);
  assert.ok((await check({ ...safe, disable_signup: true })).length);
  assert.ok((await check({ ...safe, external_phone_enabled: false })).length);
  assert.deepEqual(await check({ ...safe, disable_signup: null, external_phone_enabled: null }), []);
});

test('hosted phone confirmations must be required', async () => {
  assert.deepEqual(await check({ ...safe, sms_autoconfirm: false }), []);
  for (const value of [true, null]) {
    assert.match((await check({ ...safe, sms_autoconfirm: value })).join(' '), /sms_autoconfirm must be false/);
  }
  const { sms_autoconfirm: _removed, ...missing } = safe;
  assert.match((await check(missing)).join(' '), /missing a required field/);
});
