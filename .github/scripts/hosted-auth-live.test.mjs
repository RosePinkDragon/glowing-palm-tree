import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLiveAuth } from './hosted-auth-live.mjs';
const env = { SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst', SUPABASE_ACCESS_TOKEN: 'fake-token' };
const safe = { sms_test_otp: '', security_captcha_enabled: true, security_captcha_provider: 'turnstile', security_captcha_secret: 'fake-secret', site_url: 'https://example.org', uri_allow_list: 'https://example.org', hook_custom_access_token_enabled: false, hook_mfa_verification_attempt_enabled: false, hook_password_verification_attempt_enabled: false, hook_send_sms_enabled: false, hook_send_email_enabled: false, hook_before_user_created_enabled: false, hook_after_user_created_enabled: false };
const check = (data, opts = {}) => checkLiveAuth({ env, fetchImpl: async () => ({ ok: true, json: async () => data }), ...opts });
test('safe response passes without network', async () => assert.deepEqual(await check(safe), []));
test('unsafe settings fail without leaking values', async () => {
  for (const [key, value] of Object.entries({ sms_test_otp: '+15555555555:123456', security_captcha_enabled: false, security_captcha_provider: '', security_captcha_secret: '', site_url: 'http://localhost', uri_allow_list: 'http://localhost', hook_send_sms_enabled: true })) {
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
