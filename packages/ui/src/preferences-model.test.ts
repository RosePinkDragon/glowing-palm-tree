import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preferencesOff, readPreferences, storePreferences } from './preferences-model.ts';

test('old usage consent applies to both providers and a saved split choice is independent', () => {
  for (const enabled of [false, true]) {
    assert.deepEqual(readPreferences(JSON.stringify({ analytics: enabled, push: true })),
      { analytics: enabled, crashReports: enabled, push: true });
  }
  assert.deepEqual(readPreferences('{"analytics":true,"crashReports":false}'), { ...preferencesOff, analytics: true });
  assert.deepEqual(readPreferences('{"analytics":false,"crashReports":true}'), { ...preferencesOff, crashReports: true });
  assert.deepEqual(readPreferences('{"analytics":true,"crashReports":"true"}'), { ...preferencesOff, analytics: true });
  for (const raw of [null, '', 'bad', 'true', '[]', '{"analytics":1,"push":"true"}']) {
    assert.deepEqual(readPreferences(raw), preferencesOff);
  }
});

test('migration writes both choices and later changes preserve the other provider and push', async () => {
  const key = 'market:preferences:ammu-sammu:customer:fixture';
  const records = new Map([[key, '{"analytics":true,"push":true}']]);
  const storage = {
    async getItem(name: string) { return records.get(name) ?? null; },
    async setItem(name: string, value: string) { records.set(name, value); },
  };
  assert.deepEqual(await storePreferences(storage, key), { analytics: true, crashReports: true, push: true });
  assert.equal(records.get(key), '{"analytics":true,"crashReports":true,"push":true}');
  assert.deepEqual(await storePreferences(storage, key, { analytics: false }), { analytics: false, crashReports: true, push: true });
  assert.deepEqual(await storePreferences(storage, key, { crashReports: false }), { ...preferencesOff, push: true });
  assert.deepEqual(await storePreferences(storage, 'new-account'), preferencesOff);
  assert.equal(records.has('new-account'), false);
});

test('overlapping updates keep both decisions and discard a superseded write', async () => {
  let raw = '{"analytics":false,"crashReports":false,"push":false}';
  const storage = {
    async getItem() { return raw; },
    async setItem(_key: string, value: string) { raw = value; },
  };
  await Promise.all([
    storePreferences(storage, 'overlap', { analytics: true }),
    storePreferences(storage, 'overlap', { crashReports: true }),
    storePreferences(storage, 'overlap', { crashReports: false }, () => false),
  ]);
  assert.deepEqual(readPreferences(raw), { analytics: true, crashReports: true, push: false });
});
