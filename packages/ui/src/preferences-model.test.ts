import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createPerformanceCollector } from '@market/notifications/performance';
import { legacyPreferenceKey, preferenceKey, preferenceKeys, preferencesOff, readLegacyPreferences, readPerformanceConsentRevision, readPreferences, requestConsent, storePreferences } from './preferences-model.ts';

test('old usage consent applies to both providers and a saved split choice is independent', () => {
  for (const enabled of [false, true]) {
    assert.deepEqual(readLegacyPreferences(JSON.stringify({ analytics: enabled, push: true })),
      { analytics: enabled, crashReports: enabled, push: true });
    // A v2 record never derives crash reports from analytics: a missing value is off.
    assert.deepEqual(readPreferences(JSON.stringify({ analytics: enabled, push: true })), { analytics: enabled, crashReports: false, push: true });
  }
  assert.deepEqual(readPreferences('{"analytics":true,"crashReports":false}'), { ...preferencesOff, analytics: true });
  assert.deepEqual(readPreferences('{"analytics":false,"crashReports":true}'), { ...preferencesOff, crashReports: true });
  assert.deepEqual(readPreferences('{"analytics":true,"crashReports":"true"}'), { ...preferencesOff, analytics: true });
  for (const raw of [null, '', 'bad', 'true', '[]', '{"analytics":1,"push":"true"}']) {
    assert.deepEqual(readPreferences(raw), preferencesOff);
    assert.deepEqual(readLegacyPreferences(raw), preferencesOff);
  }
});

const memory = (initial: Record<string, string> = {}) => {
  const records = new Map(Object.entries(initial)), reads: string[] = [];
  return { records, reads, storage: {
    async getItem(name: string) { reads.push(name); return records.get(name) ?? null; },
    async setItem(name: string, value: string) { records.set(name, value); },
  } };
};
const legacy = legacyPreferenceKey('ammu-sammu', 'customer', 'fixture/user'), v2 = preferenceKey('ammu-sammu', 'customer', 'fixture/user');

test('the saved performance revision is stable across unrelated writes and replaced on a new grant', async () => {
  const { storage, records } = memory({ [v2]: '{"analytics":true}' });
  const revisions = ['first grant', 'second grant', 'third grant'];
  const generate = () => revisions.shift();
  const current = () => readPerformanceConsentRevision(records.get(v2) ?? null);

  assert.equal(current(), undefined, 'an older saved choice has no performance revision');
  await storePreferences(storage, v2, undefined, undefined, legacy, generate);
  assert.equal(current(), 'first grant');
  await storePreferences(storage, v2, { push: true }, undefined, legacy, generate);
  assert.equal(current(), 'first grant');
  await storePreferences(storage, v2, { analytics: false }, undefined, legacy, generate);
  assert.equal(current(), undefined);
  await storePreferences(storage, v2, { analytics: true }, undefined, legacy, generate);
  assert.equal(current(), 'second grant');
  await storePreferences(storage, v2, { analytics: false }, () => false, legacy, generate);
  await storePreferences(storage, v2, { analytics: true }, undefined, legacy, generate);
  assert.equal(current(), 'third grant', 'a grant replaces the epoch even when its preceding OFF write was superseded');
  assert.deepEqual(readPreferences(records.get(v2) ?? null), { analytics: true, crashReports: false, push: true });
});

for (const writeWithdrawal of [true, false]) {
  test(`a new cross-tab grant invalidates a pending batch when the withdrawal write was ${writeWithdrawal ? 'saved' : 'superseded'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { storage, records } = memory();
    const revisions = ['first grant', 'second grant'];
    const save = (analytics: boolean, canWrite = () => true) =>
      storePreferences(storage, v2, { analytics }, canWrite, legacy, () => revisions.shift());
    const current = () => readPerformanceConsentRevision(records.get(v2) ?? null);
    const sent: string[] = [];
    const collector = createPerformanceCollector({ brand: 'ammu-sammu', audience: 'customer' }, {
      now: () => 0,
      readBrowser: () => ({ browserFamily: 'other', browserMajor: null }),
      async send(body) { sent.push(body); return 204; },
    });
    await save(true);
    const prior = current();
    collector.setConsent(true, () => current() === prior);
    collector.start('checkout_submit')();

    await save(false, () => writeWithdrawal);
    await save(true);
    // The timer may fire while both storage events are still queued on this tab.
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.deepEqual(sent, []);

    const renewed = current();
    collector.setConsent(true, () => current() === renewed);
    collector.start('menu_load')();
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.equal(sent.length, 1);
    assert.deepEqual(JSON.parse(sent[0]).samples, [{ metric: 'menu_load', bucket: 0, count: 1 }]);
    assert.doesNotMatch(sent[0], /grant/);
  });
}

test('split preferences live under a versioned key and clean-up covers both keys', () => {
  assert.equal(legacy, 'market:preferences:ammu-sammu:customer:fixture%2Fuser');
  assert.equal(v2, 'market:preferences:v2:ammu-sammu:customer:fixture%2Fuser');
  assert.deepEqual(preferenceKeys('ammu-sammu', 'customer', 'fixture/user'), [v2, legacy]);
});

test('migration happens once: the legacy value fills both switches in v2, then the legacy key is never read', async () => {
  const { records, reads, storage } = memory({ [legacy]: '{"analytics":true,"push":true}' });
  assert.deepEqual(await storePreferences(storage, v2, undefined, undefined, legacy), { analytics: true, crashReports: true, push: true });
  assert.equal(records.get(v2), '{"analytics":true,"crashReports":true,"push":true}');
  assert.ok(reads.includes(legacy));
  reads.length = 0;
  assert.deepEqual(await storePreferences(storage, v2, { analytics: false }, undefined, legacy), { analytics: false, crashReports: true, push: true });
  assert.deepEqual(await storePreferences(storage, v2, { crashReports: false }, undefined, legacy), { ...preferencesOff, push: true });
  assert.equal(reads.includes(legacy), false, 'after migration the legacy key is not read');
});

test('a legacy write after migration, even one without crashReports, is ignored', async () => {
  const { records, storage } = memory({ [legacy]: '{"analytics":false,"push":false}' });
  await storePreferences(storage, v2, undefined, undefined, legacy);
  assert.deepEqual(readPreferences(records.get(v2) ?? null), preferencesOff);
  records.set(legacy, '{"analytics":true,"push":true}');
  assert.deepEqual(await storePreferences(storage, v2, undefined, undefined, legacy), preferencesOff);
  assert.deepEqual(await storePreferences(storage, v2, { push: true }, undefined, legacy), { ...preferencesOff, push: true });
  assert.equal(records.get(v2), '{"analytics":false,"crashReports":false,"push":true}');
});

test('v2 wins when both records exist', async () => {
  const { reads, storage } = memory({ [legacy]: '{"analytics":true,"push":true}', [v2]: '{"analytics":false,"crashReports":true,"push":false}' });
  assert.deepEqual(await storePreferences(storage, v2, undefined, undefined, legacy), { analytics: false, crashReports: true, push: false });
  assert.equal(reads.includes(legacy), false);
});

test('missing or corrupt data leaves everything off, and a corrupt v2 record is not re-migrated', async () => {
  const none = memory();
  assert.deepEqual(await storePreferences(none.storage, v2, undefined, undefined, legacy), preferencesOff);
  assert.equal(none.records.size, 0, 'a new account stores nothing until a choice is made');
  const badLegacy = memory({ [legacy]: 'not json' });
  assert.deepEqual(await storePreferences(badLegacy.storage, v2, undefined, undefined, legacy), preferencesOff);
  const badV2 = memory({ [legacy]: '{"analytics":true,"push":true}', [v2]: '{' });
  assert.deepEqual(await storePreferences(badV2.storage, v2, undefined, undefined, legacy), preferencesOff);
  assert.equal(badV2.records.get(v2), '{"analytics":false,"crashReports":false,"push":false}', 'the unreadable record is reset to all off, not re-migrated from the legacy key');
});

test('a changed choice on a new account is stored in v2 only', async () => {
  const { records, storage } = memory();
  assert.deepEqual(await storePreferences(storage, v2, { crashReports: true }, undefined, legacy), { ...preferencesOff, crashReports: true });
  assert.deepEqual([...records.keys()], [v2]);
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

test('a failed consent request is forgotten so asking again retries, and a repeat after success is skipped', async () => {
  const requested = { analytics: false, crashReports: false };
  const calls: boolean[] = [];
  let fail = true;
  const apply = async (enabled: boolean) => { calls.push(enabled); if (fail) throw new Error('provider unavailable'); };
  await assert.rejects(requestConsent(requested, 'analytics', true, apply), /provider unavailable/);
  assert.equal(requested.analytics, false);
  fail = false;
  await requestConsent(requested, 'analytics', true, apply);
  await requestConsent(requested, 'analytics', true, apply);
  assert.deepEqual(calls, [true, true]);
  assert.equal(requested.analytics, true);
  const sync = () => { throw new Error('sync failure'); };
  await assert.rejects(requestConsent(requested, 'crashReports', true, sync as never), /sync failure/);
  assert.equal(requested.crashReports, false);
  // A failed grant may leave the provider half-started: the following withdrawal must still reach it, every time.
  const withdrawals: boolean[] = [];
  const failing = async (value: boolean) => { withdrawals.push(value); if (value) throw new Error('init failed'); };
  const state = { analytics: false, crashReports: false };
  await assert.rejects(requestConsent(state, 'analytics', true, failing), /init failed/);
  await requestConsent(state, 'analytics', false, failing);
  await requestConsent(state, 'analytics', false, failing);
  assert.deepEqual(withdrawals, [true, false, false]);
});
