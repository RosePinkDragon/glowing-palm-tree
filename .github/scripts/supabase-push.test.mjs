import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { push } from './supabase-push.mjs';
const env = { SUPABASE_PROJECT_REF: 'abcdefghijklmnopqrst', SUPABASE_ACCESS_TOKEN: 'fake-token' };
const args = ['--project-ref', env.SUPABASE_PROJECT_REF];
test('push only follows both checks; credentials stay out of arguments', async () => {
 const events = [];
 const options = { args, env, read: (...a) => { events.push('committed'); return readFileSync(...a); }, live: async () => { events.push('live'); return []; }, spawn: (cmd, argv) => { events.push('push'); assert.equal(cmd, 'supabase'); assert.ok(!argv.includes(env.SUPABASE_ACCESS_TOKEN)); return { status: 0 }; } };
 assert.deepEqual(await push(options), []); assert.deepEqual(events, ['committed', 'live', 'push']);
 events.length = 0; assert.ok((await push({ ...options, live: async () => ['unsafe'] })).length); assert.deepEqual(events, ['committed']);
 events.length = 0; assert.ok((await push({ ...options, read: () => '[auth.captcha]\nenabled = false' })).length); assert.deepEqual(events, []);
 const privateName = 'fake-token-15555555555';
 const errors = await push({ ...options, read: () => `[auth.captcha]\nenabled = true\nsecret = "env(SUPABASE_AUTH_CAPTCHA_SECRET)"\nprovider = "turnstile"\n[auth.hook.${privateName}]\nenabled = true` });
 assert.ok(errors.length); assert.ok(!errors.join(' ').includes(privateName));
 assert.ok((await push({ ...options, args: ['--project-ref', 'another'] })).length);
});
