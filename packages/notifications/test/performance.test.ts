import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parsePerformanceBatch, type PerformanceMetric, type PerformanceSample } from '../../../supabase/functions/_shared/performance.ts';
import { browserDiagnostics, createPerformanceCollector, createWebPerformanceCollector } from '../src/performance.ts';

const app = { brand: 'ammu-sammu', audience: 'customer' } as const;
const browser = { browserFamily: 'firefox', browserMajor: 128 } as const;
async function advance(t: TestContext, ms: number) {
  t.mock.timers.tick(ms);
  await setImmediate();
}

function fixture(t: TestContext, respond: (signal: AbortSignal) => Promise<number> = async () => 204) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: { body: string; signal: AbortSignal }[] = [];
  let clock = 0;
  let browserReads = 0;
  const collector = createPerformanceCollector(app, {
    readBrowser: () => { browserReads++; return browser; },
    now: () => clock,
    send(body, signal) { sent.push({ body, signal }); return respond(signal); },
  });
  function record(metric: PerformanceMetric, ms: number) {
    const finish = collector.start(metric);
    clock += ms;
    finish();
    finish();
  }
  return { collector, sent, record, browserReads: () => browserReads };
}

test('collects only during consent and discards the pending histogram immediately on withdrawal', async t => {
  const { collector, record, sent, browserReads } = fixture(t);
  const timers = t.mock.method(globalThis, 'setTimeout');
  const cancelled = t.mock.method(globalThis, 'clearTimeout');
  const beforeConsent = collector.start('app_start');
  record('app_start', 5);
  await advance(t, 120_000);
  assert.equal(browserReads(), 0);
  assert.deepEqual(sent, []);

  collector.setConsent(true);
  beforeConsent();
  record('menu_load', 250);
  const held = collector.start('checkout_submit');
  const scheduled = timers.mock.calls.find(call => call.arguments[1] === 60_000);
  assert.ok(scheduled);
  collector.setConsent(false);
  assert.ok(cancelled.mock.calls.some(call => call.arguments[0] === scheduled.result));
  record('menu_load', 5);
  const whileWithdrawn = collector.start('app_start');
  await advance(t, 120_000);
  assert.deepEqual(sent, []);

  collector.setConsent(true);
  held();
  whileWithdrawn();
  record('menu_load', 500);
  await advance(t, 60_000);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].body).samples, [{ metric: 'menu_load', bucket: 2, count: 1 }]);
  assert.equal(browserReads(), 2);
});

test('withdrawal aborts an in-flight send and ignores its late failure after re-consent', async t => {
  const late = Promise.withResolvers<number>();
  let sends = 0;
  const { collector, record, sent } = fixture(t, async () => sends++ === 0 ? late.promise : 204);
  collector.setConsent(true);
  record('checkout_submit', 5);
  await advance(t, 60_000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].signal.aborted, false);
  record('app_start', 5);

  collector.setConsent(false);
  assert.equal(sent[0].signal.aborted, true);
  collector.setConsent(true);
  record('menu_load', 5);
  late.resolve(503);
  await advance(t, 59_999);
  assert.equal(sent.length, 1, 'a late failure cannot schedule retries or send early');
  await advance(t, 1);
  assert.equal(sent.length, 2);
  assert.deepEqual(JSON.parse(sent[1].body).samples, [{ metric: 'menu_load', bucket: 0, count: 1 }]);
  await advance(t, 120_000);
  assert.equal(sent.length, 2);
});

test('a timer checks persisted consent before sending even when the storage event has not arrived', async t => {
  const { collector, record, sent } = fixture(t);
  let permitted = true;
  const checkConsent = () => permitted;
  collector.setConsent(true, checkConsent);
  record('checkout_submit', 5);
  permitted = false;
  await advance(t, 60_000);
  assert.deepEqual(sent, []);
  permitted = true;
  collector.setConsent(true, checkConsent);
  record('menu_load', 5);
  await advance(t, 60_000);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].body).samples, [{ metric: 'menu_load', bucket: 0, count: 1 }]);
});

test('429, 503, and network failures use bounded backoff and drop the batch after three sends', async t => {
  let sends = 0;
  const { collector, record, sent } = fixture(t, async () => {
    sends++;
    if (sends === 1) return 429;
    if (sends === 2) return 503;
    if (sends === 3) throw new Error('fixture network failure');
    return 204;
  });
  collector.setConsent(true);
  record('menu_load', 5);
  await advance(t, 60_000);
  assert.equal(sent.length, 1);
  await advance(t, 29_999);
  assert.equal(sent.length, 1);
  await advance(t, 1);
  assert.equal(sent.length, 2);
  await advance(t, 59_999);
  assert.equal(sent.length, 2);
  await advance(t, 1);
  assert.equal(sent.length, 3);
  assert.ok(sent.every(request => request.body === sent[0].body));
  await advance(t, 600_000);
  assert.equal(sent.length, 3, 'the dropped batch cannot revive');
  record('checkout_submit', 1_000);
  await advance(t, 60_000);
  assert.equal(sent.length, 4);
  assert.deepEqual(JSON.parse(sent[3].body).samples, [{ metric: 'checkout_submit', bucket: 3, count: 1 }]);
});

test('withdrawal cancels a backoff timer and a fresh grant sends a fresh batch', async t => {
  let sends = 0;
  const { collector, record, sent } = fixture(t, async () => sends++ === 0 ? 503 : 204);
  collector.setConsent(true);
  record('checkout_submit', 5);
  await advance(t, 60_000);
  assert.equal(sent.length, 1);
  collector.setConsent(false);
  collector.setConsent(true);
  record('menu_load', 5);
  await advance(t, 30_000);
  assert.equal(sent.length, 1);
  await advance(t, 30_000);
  assert.equal(sent.length, 2);
  assert.deepEqual(JSON.parse(sent[1].body).samples, [{ metric: 'menu_load', bucket: 0, count: 1 }]);
});

test('request deadline aborts a hung fetch and permanent failures drop without retrying', async t => {
  let sends = 0;
  const { collector, record, sent } = fixture(t, signal => sends++ === 0
    ? new Promise<number>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    : Promise.resolve(400));
  collector.setConsent(true);
  record('menu_load', 5);
  await advance(t, 60_000);
  await advance(t, 4_999);
  assert.equal(sent[0].signal.aborted, false);
  await advance(t, 1);
  assert.equal(sent[0].signal.aborted, true);
  await advance(t, 29_999);
  assert.equal(sent.length, 1);
  await advance(t, 1);
  assert.equal(sent.length, 2);
  await advance(t, 120_000);
  assert.equal(sent.length, 2);
});

test('histograms use the shared exact schema, bucket boundaries, and batch limits', async t => {
  const { collector, record, sent } = fixture(t);
  collector.setConsent(true);
  record('/orders/private' as PerformanceMetric, 100);
  record('checkout_submit', -5);
  const durations = [
    0, 99,
    100, 299, 299,
    300, 999, 999, 999,
    1000, 2999, 2999, 2999, 2999,
    3000, 3500, 3500, 3500, 3500, 3500,
  ];
  for (const metric of ['app_start', 'menu_load', 'checkout_submit'] as const) {
    for (const ms of durations) record(metric, ms);
  }
  record('app_start', 100);
  record('checkout_submit', 3500);
  // After 62 observations, only 38 of these 43 samples fit.
  for (let i = 0; i < 43; i++) record('menu_load', 99);
  await advance(t, 60_000);
  assert.equal(sent.length, 1);
  const [{ body }] = sent;
  const batch = JSON.parse(body);
  assert.deepEqual(parsePerformanceBatch(batch), batch);
  const samples = batch.samples.toSorted((a: PerformanceSample, b: PerformanceSample) =>
    a.metric.localeCompare(b.metric, 'en') || a.bucket - b.bucket);
  const counts = {
    app_start: [2, 4, 4, 5, 6],
    checkout_submit: [2, 3, 4, 5, 7],
    menu_load: [40, 3, 4, 5, 6],
  };
  assert.deepEqual({ ...batch, samples }, {
    version: 1,
    brand: 'ammu-sammu',
    audience: 'customer',
    browserFamily: 'firefox',
    browserMajor: 128,
    samples: Object.entries(counts).flatMap(([metric, buckets]) =>
      buckets.map((count, bucket) => ({ metric, bucket, count }))),
  });
  assert.ok(new TextEncoder().encode(body).byteLength <= 4096, 'serialized body fits the wire cap');
});

test('web transport is disabled by default and sends a fixed URL with coarse diagnostics and no credentials or referrer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [key, value] of Object.entries({ window: {}, navigator: { userAgent: 'Test device Firefox/128.5 private-model' } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher: typeof fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response(null, { status: 204 }); };
  const config = { ...app, supabaseUrl: 'https://fixture.supabase.co/unused?value=private' };
  assert.equal(createWebPerformanceCollector({ ...config, enabled: false }, fetcher), undefined);
  const collector = createWebPerformanceCollector({ ...config, enabled: true }, fetcher)!;
  collector.start('menu_load')();
  await advance(t, 60_000);
  assert.deepEqual(calls, []);
  collector.setConsent(true);
  collector.start('checkout_submit')();
  await advance(t, 60_000);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://fixture.supabase.co/functions/v1/performance-collector');
  assert.equal(init?.credentials, 'omit');
  assert.equal(init?.referrerPolicy, 'no-referrer');
  assert.equal(init?.redirect, 'error');
  assert.deepEqual(init?.headers, { 'content-type': 'application/json' });
  const body = String(init?.body);
  const { browserFamily, browserMajor } = JSON.parse(body);
  assert.deepEqual({ browserFamily, browserMajor }, browser);
  assert.doesNotMatch(body, /private|device|128\.5/);
  assert.deepEqual(browserDiagnostics('test Safari/800.2 Version/17.2 Safari/800.2'), { browserFamily: 'safari', browserMajor: 17 });
  assert.deepEqual(browserDiagnostics('test Chromium/144.1 Safari/800.2'), { browserFamily: 'chromium', browserMajor: 144 });
  assert.deepEqual(browserDiagnostics('test unsupported browser'), { browserFamily: 'other', browserMajor: null });
});

test('timing a service call preserves its arguments, return value and error without awaiting the collector', async t => {
  const { collector, sent } = fixture(t, async () => 503);
  collector.setConsent(true);
  const success = collector.measure('menu_load', async (value: number) => value + 1);
  assert.equal(await success(3), 4);
  const error = new Error('fixture checkout problem');
  const failure = collector.measure('checkout_submit', async () => { throw error; });
  await assert.rejects(failure(), candidate => candidate === error);
  assert.deepEqual(sent, []);
  await advance(t, 60_000);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].body, /checkout problem/);
});
