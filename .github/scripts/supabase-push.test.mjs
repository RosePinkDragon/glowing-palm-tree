import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { push } from './supabase-push.mjs';
const env = { SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst', SUPABASE_ACCESS_TOKEN: 'fake-token', SUPABASE_AUTH_CAPTCHA_SECRET: 'fake-captcha-secret', SUPABASE_AUTH_HOOK_SEND_SMS_SECRET: 'fake-hook-secret', SUPABASE_AUTH_HOOK_SEND_SMS_URI: 'https://wrong.example.org', SUPABASE_AUTH_CAPTCHA_ENABLED: 'false', SUPABASE_AUTH_HOOK_SEND_SMS_ENABLED: 'false' };
const args = ['--project-ref', env.SUPABASE_PROJECT_REF];
test('push only follows both checks; credentials stay out of arguments', async () => {
 const events = [];
 const options = { args, env, read: (...a) => { events.push('committed'); return readFileSync(...a); }, live: async () => { events.push('live'); return []; }, spawn: (cmd, argv, options) => { events.push('push'); assert.equal(cmd, 'supabase'); assert.ok(!argv.includes(env.SUPABASE_ACCESS_TOKEN)); assert.ok(!argv.includes(env.SUPABASE_AUTH_HOOK_SEND_SMS_SECRET)); assert.equal(options.env.SUPABASE_AUTH_HOOK_SEND_SMS_URI, `https://${env.SUPABASE_PROJECT_REF}.supabase.co/functions/v1/send-sms-hook`); assert.equal(options.env.SUPABASE_AUTH_CAPTCHA_ENABLED, undefined); assert.equal(options.env.SUPABASE_AUTH_HOOK_SEND_SMS_ENABLED, 'true'); return { status: 0 }; } };
 assert.deepEqual(await push(options), []); assert.deepEqual(events, ['committed', 'live', 'push']);
 events.length = 0; assert.ok((await push({ ...options, live: async () => ['unsafe'] })).length); assert.deepEqual(events, ['committed']);
 events.length = 0; assert.ok((await push({ ...options, read: () => '[auth.captcha]\nenabled = false' })).length); assert.deepEqual(events, []);
 assert.ok((await push({ ...options, env: { ...env, SUPABASE_AUTH_HOOK_SEND_SMS_SECRET: '' } })).length);
 assert.deepEqual(events, ['committed']);
 const privateName = 'fake-token-15555555555';
 const errors = await push({ ...options, read: () => `[auth.captcha]\nenabled = true\nsecret = "env(SUPABASE_AUTH_CAPTCHA_SECRET)"\nprovider = "turnstile"\n[auth.hook.${privateName}]\nenabled = true` });
 assert.ok(errors.length); assert.ok(!errors.join(' ').includes(privateName));
 assert.ok((await push({ ...options, args: ['--project-ref', 'another'] })).length);
});

test('database push checks the link after the live check and binds the verified project', async () => {
  const ref = env.SUPABASE_PROJECT_REF;
  let linkedRef = 'not-the-target';
  const options = {
    args: ['--db', ...args],
    env: { ...env, SUPABASE_PROJECT_ID: 'not-the-target' },
    read: (path, encoding) => path.endsWith('/project-ref') ? linkedRef : readFileSync(path, encoding),
    live: async () => {
      linkedRef = ref;
      return [];
    },
    spawn: (command, argv, options) => {
      assert.equal(command, 'supabase');
      assert.deepEqual(argv, ['db', 'push', '--linked']);
      assert.equal(options.env.SUPABASE_PROJECT_ID, ref);
      return { status: 0 };
    },
  };
  assert.deepEqual(await push(options), []);
  assert.ok((await push({
    ...options,
    live: async () => {
      linkedRef = 'changed';
      return [];
    },
    spawn: () => assert.fail('database push must not run after the target changes'),
  })).length);
});

test('config promotion refuses absent or blank dashboard secrets before calling the CLI', async () => {
  for (const key of ['SUPABASE_AUTH_CAPTCHA_SECRET', 'SUPABASE_AUTH_HOOK_SEND_SMS_SECRET']) {
    for (const value of [undefined, '   ']) {
      const problems = await push({
        args, env: { ...env, [key]: value },
        live: async () => assert.fail('missing credentials must stop promotion'),
        spawn: () => assert.fail('missing credentials must stop promotion'),
      });
      assert.equal(problems.length, 1);
      assert.ok(problems[0].includes(key));
    }
  }
});

test('config promotion rejects project dotenv overrides before invoking the CLI', async () => {
  for (const override of ['SUPABASE_AUTH_CAPTCHA_ENABLED=false', 'export SUPABASE_AUTH_CAPTCHA_ENABLED: false']) {
    const problems = await push({
      args, env,
      live: async () => [],
      readEnv: path => path.endsWith('/supabase/.env.production.local') ? override : '',
      spawn: () => assert.fail('dotenv overrides must stop promotion'),
    });
    assert.match(problems.join(' '), /Auth overrides/);
  }
});
