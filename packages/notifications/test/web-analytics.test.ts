import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createWebAnalytics } from '../src/web.ts';

const config = { apiKey: 'public', projectId: 'project', appId: 'app', messagingSenderId: 'sender', measurementId: 'G-TEST' };
const disabledKey = 'ga-disable-G-TEST';
const context = { brand: 'ammu_sammu', audience: 'customer' } as const;

function browser(t: TestContext) {
  const workers: TagWorker[] = [];
  const scripts: TagScript[] = [];
  const cookies: string[] = [];
  const window: { dataLayer?: IArguments[]; [disabledKey]?: boolean } = {};
  class TagWorker {
    onmessage?: (event: { data: Blob | null }) => void;
    terminated = false;
    constructor(path: string) { assert.equal(path, '/google-tag-loader.js'); }
    postMessage(id: string) {
      assert.equal(id, config.measurementId);
      workers.push(this);
    }
    terminate() { this.terminated = true; }
    reply(data: Blob | null = new Blob()) { this.onmessage?.({ data }); }
  }
  class TagScript {
    onload?: () => void;
    onerror?: () => void;
    src = '';
    removed = false;
    remove() { this.removed = true; }
  }
  const indexedDB = {
    open() {
      const request = { onsuccess: () => {}, result: { close() {} } };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  const document = {
    get cookie() { return '_ga=one; _ga_TEST=two; preference=keep'; },
    set cookie(value) { cookies.push(value); },
    createElement(name: string) { assert.equal(name, 'script'); return new TagScript(); },
    head: { append(script: TagScript) { scripts.push(script); } },
  };
  const globals = {
    window, document, Worker: TagWorker, indexedDB, self: { indexedDB },
    navigator: { cookieEnabled: true }, location: new URL('https://app.example.test/orders/private'),
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  const commands = () => window.dataLayer?.map(entry => Array.from(entry)) ?? [];
  const port = createWebAnalytics(config, { enhancedMeasurementDisabled: true });
  return { port, window, workers, scripts, cookies, revoke, commands };
}

test('analytics starts once, sends only while active, and reuses the loaded tag after renewed consent', async t => {
  const { port, window, workers, scripts, cookies, revoke, commands } = browser(t);
  port.send('menu_view', context);
  assert.deepEqual(commands(), []);
  const starting = port.enable();
  const concurrent = port.enable();
  await setImmediate();
  assert.equal(workers.length, 1);
  workers[0].reply();
  await setImmediate();
  port.send('menu_view', context);
  assert.deepEqual(commands().map(command => command[0]), ['js', 'config']);
  assert.deepEqual(commands()[1], ['config', config.measurementId, {
    send_page_view: false, page_location: 'https://app.example.test/', page_referrer: '', page_title: 'App',
    allow_google_signals: false, allow_ad_personalization_signals: false,
  }]);
  scripts[0].onload?.();
  await Promise.all([starting, concurrent]);
  assert.equal(workers[0].terminated, true);
  assert.equal(scripts[0].removed, true);
  assert.deepEqual(revoke.mock.calls.map(call => call.arguments), [[scripts[0].src]]);
  assert.equal(window[disabledKey], false);

  port.send('app_open', context);
  const withdrawing = port.disable();
  port.send('menu_view', context);
  assert.equal(window[disabledKey], true);
  await withdrawing;
  assert.ok(cookies.some(cookie => /^_ga=; Max-Age=0; path=\//.test(cookie)));
  assert.ok(cookies.some(cookie => /^_ga_TEST=; Max-Age=0; path=\/; domain=example.test/.test(cookie)));
  assert.ok(cookies.every(cookie => cookie.startsWith('_ga')));
  assert.deepEqual(commands().slice(2), [['event', 'app_open', { ...context, send_to: config.measurementId }]]);

  await port.enable();
  port.send('order_completed', context);
  assert.equal(window[disabledKey], false);
  assert.equal(workers.length, 1);
  assert.equal(scripts.length, 1);
  assert.equal(commands().at(-1)?.[1], 'order_completed');
});

test('withdrawal terminates a pending worker and ignores its late response', async t => {
  const { port, window, workers, scripts, commands } = browser(t);
  const starting = port.enable();
  await setImmediate();
  await port.disable();
  await starting;
  assert.equal(workers[0].terminated, true);
  workers[0].reply();
  await setImmediate();
  port.send('app_open', context);
  assert.equal(window[disabledKey], true);
  assert.deepEqual(scripts, []);
  assert.deepEqual(commands(), []);
});

for (const loadFirst of [false, true]) {
  test(`withdrawal cancels script startup ${loadFirst ? 'after load resolves but before startup continues' : 'before a late load callback'}`, async t => {
    const { port, window, workers, scripts, revoke, commands } = browser(t);
    const starting = port.enable();
    await setImmediate();
    workers[0].reply();
    await setImmediate();
    const load = scripts[0].onload!;
    assert.equal(typeof load, 'function');
    if (loadFirst) load();
    const withdrawing = port.disable();
    await Promise.all([starting, withdrawing]);
    if (!loadFirst) load();
    port.send('app_open', context);
    assert.equal(window[disabledKey], true);
    assert.equal(scripts[0].removed, true);
    assert.equal(scripts[0].onload, null);
    assert.deepEqual(revoke.mock.calls.map(call => call.arguments), [[scripts[0].src]]);
    assert.deepEqual(commands(), []);

    const restarting = port.enable();
    await setImmediate();
    assert.equal(workers.length, 2, 'renewed consent starts a fresh worker');
    workers[1].reply();
    await setImmediate();
    scripts[1].onload?.();
    await restarting;
    port.send('menu_view', context);
    assert.deepEqual(commands().map(command => command[0]), ['js', 'config', 'event']);
  });
}

test('failed worker or script startup leaves analytics disabled and can be retried', async t => {
  const { port, window, workers, scripts, commands } = browser(t);
  const fetching = port.enable();
  await setImmediate();
  workers[0].reply(null);
  await assert.rejects(fetching, /could not be loaded/);
  assert.equal(workers[0].terminated, true);
  assert.equal(window[disabledKey], true);
  assert.deepEqual(scripts, []);

  const loading = port.enable();
  await setImmediate();
  workers[1].reply();
  await setImmediate();
  scripts[0].onerror?.();
  await assert.rejects(loading, /could not be started/);
  assert.equal(scripts[0].removed, true);
  assert.equal(window[disabledKey], true);
  port.send('app_open', context);
  assert.deepEqual(commands(), []);
});
