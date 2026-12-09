import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultStackParser, exceptionFromError, makeFetchTransport, SDK_VERSION } from '@sentry/browser';
import { DomainValidationError, diagnosticCode, errorTemplates, type DiagnosticCode } from '@market/core';
import { createAnalytics, createEventOnce, createMessaging, createMonitoring, reportError, scrubEvent, scrubText, setErrorReporter, unavailableNativeMessaging, type EventName } from '../src/index.ts';
import { createWebErrorReporting, webSentryOptions } from '../src/web.ts';

test('analytics waits for explicit consent and only forwards allowlisted context and events', async () => {
  const calls: unknown[] = [];
  const analytics = createAnalytics({ async enable() { calls.push('enable'); }, async disable() { calls.push('disable'); }, send(name, context) { calls.push([name, context]); } }, { brand: 'ammu_sammu', audience: 'customer', email: 'private@example.com' } as never);
  assert.equal(await analytics.track('app_open'), false);
  assert.deepEqual(calls, []);
  await analytics.setConsent(true);
  assert.equal(await analytics.track('app_open'), true);
  assert.equal(await analytics.track('private text' as EventName), false);
  await analytics.setConsent(false);
  assert.equal(await analytics.track('menu_view'), false);
  assert.deepEqual(calls, ['enable', ['app_open', { brand: 'ammu_sammu', audience: 'customer' }], 'disable']);
});

test('notification events require successful analytics consent and stop after withdrawal', async () => {
  const calls: string[] = [];
  const analytics = createAnalytics({ async enable() { calls.push('enable'); }, async disable() { calls.push('disable'); }, send(name) { calls.push(name); } }, { brand: 'ammu_sammu', audience: 'customer' });
  assert.equal(await analytics.track('notifications_enabled'), false);
  await analytics.setConsent(true);
  assert.equal(await analytics.track('app_open'), true);
  assert.equal(await analytics.track('notifications_enabled'), true);
  await analytics.setConsent(false);
  assert.equal(await analytics.track('notifications_enabled'), false);
  assert.deepEqual(calls, ['enable', 'app_open', 'notifications_enabled', 'disable']);
});

test('withdrawal during initialization prevents a queued event', async () => {
  let finish!: () => void;
  const calls: string[] = [];
  const analytics = createAnalytics({ enable: () => new Promise<void>(resolve => { finish = resolve; }), async disable() { calls.push('disable'); }, send() { calls.push('send'); } }, { brand: 'ammu_sammu', audience: 'customer' });
  const enabling = analytics.setConsent(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  const tracking = analytics.track('app_open');
  const withdrawing = analytics.setConsent(false);
  assert.ok(calls.includes('disable'), 'withdrawal stops the adapter before stalled initialization finishes');
  finish();
  await Promise.all([enabling, withdrawing]);
  assert.equal(await tracking, false);
  assert.ok(calls.includes('disable'));
  assert.ok(!calls.includes('send'));
});

test('token rotation and account switch remove prior ownership, logout removes before deleting token', async () => {
  const calls: string[] = [];
  let token = 'first';
  const messaging = createMessaging({ async requestToken() { return { status: 'ready', token }; }, async resumeToken() { return { status: 'denied', reason: 'not granted' }; }, async deleteToken() { calls.push('delete'); }, onHint() { return () => {}; } }, { async register(user, value) { calls.push(`add:${user}:${value}`); }, async remove(user, value) { calls.push(`remove:${user}:${value}`); } });
  assert.equal((await messaging.enable('a')).status, 'ready');
  token = 'second';
  await messaging.enable('a');
  await messaging.enable('b');
  await messaging.disable();
  assert.deepEqual(calls, ['add:a:first', 'remove:a:first', 'add:a:second', 'remove:a:second', 'add:b:second', 'remove:b:second', 'delete']);
});

test('logout invalidates pending permission and native is explicitly unavailable', async () => {
  let finish!: (result: { status: 'ready'; token: string }) => void;
  const calls: string[] = [];
  const messaging = createMessaging({ requestToken: () => new Promise(resolve => { finish = resolve; }), async resumeToken() { return { status: 'denied', reason: 'not granted' }; }, async deleteToken() { calls.push('delete'); }, onHint() { return () => {}; } }, { async register() { calls.push('add'); }, async remove() { calls.push('remove'); } });
  const enabling = messaging.enable('a');
  const disabling = messaging.disable();
  finish({ status: 'ready', token: 'token' });
  assert.equal((await enabling).status, 'error');
  await disabling;
  assert.deepEqual(calls, ['delete']);
  assert.equal((await unavailableNativeMessaging().requestToken()).status, 'unsupported');
});

test('failed backend removal is retained for a retry', async () => {
  let fail = true;
  const calls: string[] = [];
  const messaging = createMessaging({ async requestToken() { return { status: 'ready', token: 't' }; }, async resumeToken() { return { status: 'denied', reason: 'not granted' }; }, async deleteToken() { calls.push('delete'); }, onHint() { return () => {}; } }, { async register() {}, async remove() { calls.push('remove'); if (fail) throw new Error('offline'); } });
  await messaging.enable('a');
  await assert.rejects(messaging.disable(), /offline/);
  fail = false;
  await messaging.disable();
  assert.deepEqual(calls, ['remove', 'delete', 'remove', 'delete'], 'the local token is dropped even when the server removal fails');
});

test('web analytics fails closed without verified stream policy before SDK initialization', async () => {
  const { createWebAnalytics } = await import('../src/web.ts');
  const config = { apiKey: 'public', projectId: 'project', appId: 'app', messagingSenderId: 'sender', measurementId: 'G-test' };
  await assert.rejects(createWebAnalytics(config).enable(), /Enhanced Measurement.*explicitly verified/);
  await assert.rejects(createWebAnalytics(config, { enhancedMeasurementDisabled: false }).enable(), /Enhanced Measurement.*explicitly verified/);
});


test('restore never requests permission and rebinds the authenticated session', async () => {
  const calls: string[] = [];
  const messaging = createMessaging({ async requestToken() { calls.push('prompt'); return { status: 'ready', token: 't' }; }, async resumeToken() { calls.push('resume'); return { status: 'ready', token: 't' }; }, async deleteToken() {}, onHint() { return () => {}; } }, { async register(user, token) { calls.push(`${user}:${token}`); }, async remove() {} });
  await messaging.resume('a'); await messaging.resume('a');
  assert.deepEqual(calls, ['resume', 'a:t', 'resume', 'a:t']);
});

test('logout during in-flight registration removes the registration', async () => {
  let finish!: () => void; const calls: string[] = [];
  const messaging = createMessaging({ async requestToken() { return { status: 'ready', token: 't' }; }, async resumeToken() { return { status: 'ready', token: 't' }; }, async deleteToken() { calls.push('delete'); }, onHint() { return () => {}; } }, { async register() { calls.push('register'); await new Promise<void>(resolve => { finish = resolve; }); }, async remove() { calls.push('remove'); } });
  const enabling = messaging.enable('a');
  await new Promise<void>(resolve => setImmediate(resolve));
  const logout = messaging.disable(); finish();
  assert.equal((await enabling).status, 'error'); await logout;
  assert.deepEqual(calls, ['register', 'remove', 'delete']);
});

test('error reporting loads nothing before consent and stops on withdrawal', async () => {
  const calls: string[] = [];
  const monitoring = createMonitoring([{ async enable() { calls.push('enable'); }, async disable() { calls.push('disable'); } }]);
  assert.deepEqual(calls, []);
  await monitoring.setConsent(true);
  await monitoring.setConsent(false);
  assert.deepEqual(calls, ['enable', 'disable']);
});

test('error reporting withdrawal during start disables it and a failing port never rejects', async () => {
  let finish!: () => void;
  const calls: string[] = [];
  const monitoring = createMonitoring([{ enable: () => new Promise<void>(resolve => { finish = resolve; }), async disable() { calls.push('disable'); } }, { async enable() { throw new Error('unconfigured'); }, async disable() { calls.push('disable-failed'); } }]);
  const starting = monitoring.setConsent(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  const withdrawing = monitoring.setConsent(false);
  assert.deepEqual(calls, ['disable', 'disable-failed'], 'all ports are stopped before stalled initialization finishes');
  finish();
  await Promise.all([starting, withdrawing]);
  // Disabling twice is harmless; what matters is that both ports end disabled and a throwing port never rejects.
  assert.deepEqual([...new Set(calls)].sort(), ['disable', 'disable-failed']);
});

test('events fire once, even when called twice at the same moment as under StrictMode', async () => {
  const sent: string[] = [];
  const once = createEventOnce(async name => { await Promise.resolve(); sent.push(name); return true; });
  await Promise.all([once.fire('menu_view'), once.fire('menu_view')]);
  await once.fire('menu_view');
  await once.fire('ordering_started');
  await once.fire('ordering_started');
  assert.deepEqual(sent, ['menu_view', 'ordering_started']);
});

test('order_completed is once per order and an unsent event can be retried after consent', async () => {
  const sent: string[] = [];
  let consent = false;
  const once = createEventOnce(async name => { if (!consent) return false; sent.push(name); return true; });
  await once.fire('menu_view');
  assert.deepEqual(sent, []);
  consent = true;
  await once.fire('menu_view');
  await once.fire('menu_view');
  await once.fire('order_completed', 'order-1');
  await once.fire('order_completed', 'order-1');
  await once.fire('order_completed', 'order-2');
  assert.deepEqual(sent, ['menu_view', 'order_completed', 'order_completed']);
  const failing = createEventOnce(async () => { throw new Error('init failed'); });
  await failing.fire('menu_view');
});

test('scrubText strips URL query strings and fragments', () => {
  assert.equal(scrubText('https://shop.example.com/orders/abc?token=secret&phone=1#frag'), 'https://shop.example.com/orders/abc');
  assert.equal(scrubText('Failed to load https://x.supabase.co/rest/v1/orders?select=*&id=eq.1 now'), 'Failed to load https://x.supabase.co/rest/v1/orders now');
  assert.equal(scrubText('/cart?next=%2Faccount'), '/cart');
  assert.equal(scrubText('Failed to fetch /rest/v1/orders?id=eq.abc after'), 'Failed to fetch /rest/v1/orders after');
  assert.equal(scrubText('ws://localhost/socket?token=a#b and chrome-extension://abc/page.js?x=1'), 'ws://localhost/socket and chrome-extension://abc/page.js');
});

test('scrubText redacts Indian phone numbers, emails and code-like numbers', () => {
  for (const phone of ['9876543210', '+919876543210', '+91 98765 43210', '+91-9876543210', '919876543210', '09876543210', '98765 43210']) assert.equal(scrubText(`call ${phone} now`), 'call [phone] now', phone);
  assert.equal(scrubText('mail priya.k+test@example.co.in please'), 'mail [email] please');
  assert.equal(scrubText('OTP 123456 and code 4821 and 12345678'), 'OTP [code] and code [code] and [code]');
  assert.equal(scrubText('a 123 b 123456789'), 'a 123 b 123456789');
  assert.equal(scrubText('Something went wrong'), 'Something went wrong');
  assert.equal(scrubText('build 4769e83 hash b0d967e17e2ab4eb8d1234ae3b45a47 id 0123456789abcdef0123456789abcdef'), 'build 4769e83 hash b0d967e17e2ab4eb8d1234ae3b45a47 id 0123456789abcdef0123456789abcdef');
  assert.equal(scrubText('port :8081 code 482913.'), 'port :[code] code [code].');
});

const bundlePath = '/_expo/static/js/web/index-7397e2f0aa93640fc4746390dcb1941f.js';

test('every diagnostic code has reviewed fixed copy and each blank is four stars', () => {
  const masked = [];
  for (const [code, message] of Object.entries(errorTemplates)) {
    const error = new DomainValidationError(code as DiagnosticCode, 'Raw input');
    assert.equal(diagnosticCode(error), code);
    const event = scrubEvent({ message: error.message, tags: {} }, error);
    assert.deepEqual(event, { message, tags: { error_code: code } });
    assert.match(message, /^[A-Za-z][A-Za-z .*-]+\.$/);
    const blanks = message.match(/\*+/g) ?? [];
    if (blanks.length) masked.push(code);
    assert.ok(blanks.every(blank => blank === '****'));
  }
  assert.deepEqual(masked.sort(), ['DELIVERY_UNAVAILABLE', 'INVALID_DELIVERY_DETAILS']);
});

test('the error message is selected only from the registered code', () => {
  const privateText = 'Asha Naik and आशा नाईक at Mango Lane, +919876543210';
  const error = new DomainValidationError('INVALID_DELIVERY_DETAILS', privateText, { address: privateText });
  const event = {
    message: privateText,
    exception: { values: [{ type: 'DomainValidationError', value: privateText, mechanism: { data: { address: privateText } } }] },
    release: privateText,
    details: privateText,
    hint: privateText,
    request: { url: 'https://private.example', headers: { Cookie: privateText } },
    breadcrumbs: [{ message: privateText }],
    tags: { error_code: 'DELIVERY_UNAVAILABLE', name: privateText },
    user: { name: privateText },
  };
  assert.deepEqual(scrubEvent(event, error, 'release-a'), {
    release: 'release-a', tags: { error_code: 'INVALID_DELIVERY_DETAILS' },
    exception: { values: [{ type: 'DomainValidationError', value: 'Delivery details invalid for **** at ****.' }] },
  });
  assert.equal(event.message, privateText);
});

test('unregistered errors and caller-supplied codes receive the fallback', () => {
  const supplied = { name: 'ServiceError', code: 'DELIVERY_UNAVAILABLE' };
  const event = { message: 'Database error for Asha at Mango Lane', tags: { error_code: supplied.code } };
  for (const error of [new Error(event.message), supplied, Object.assign(new Error(event.message), supplied), null]) {
    assert.deepEqual(scrubEvent(event, error), { message: 'Error details removed' });
  }
});

test('actual Sentry parsed stacks keep a deployed bundle location and drop supplied names and paths', () => {
  const error = new TypeError('Asha Naik at Mango Lane');
  error.stack = [
    'TypeError: Asha Naik at Mango Lane',
    '    at AshaNaik (https://shop.example.com/Mango%20Lane.js:10:8)',
    '    at AshaNaik (https://shop.example.com' + bundlePath + '?address=Mango%20Lane:20:6)',
  ].join('\n');
  const exception = exceptionFromError(defaultStackParser, error);
  assert.match(JSON.stringify(exception), /AshaNaik.*Mango%20Lane/);
  const event = { exception: { values: [exception] }, stacktrace: exception.stacktrace, arbitrary: 'Mango Lane' };
  const clean = scrubEvent(event);
  assert.doesNotMatch(JSON.stringify(clean), /Asha|Mango/);
  const frames = clean.exception.values[0].stacktrace?.frames;
  assert.equal(frames?.length, 1);
  assert.equal(frames?.[0].filename, bundlePath);
  assert.equal(frames?.[0].lineno, 20);
  assert.equal(frames?.[0].colno, 6);
  assert.deepEqual(clean.stacktrace?.frames, frames);
});

test('Sentry options switch off personal data, client reports, replay and tracing', () => {
  const options = webSentryOptions({ dsn: 'https://key@o1.ingest.sentry.io/1', environment: 'production', release: 'abc123' }, { makeFetchTransport, SDK_VERSION });
  assert.deepEqual(options.dataCollection, { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false });
  assert.equal(options.sendClientReports, false);
  assert.equal(options.maxBreadcrumbs, 0);
  assert.equal('tracesSampleRate' in options, false);
  assert.equal('tracesSampler' in options, false);
  assert.equal('replaysSessionSampleRate' in options, false);
  assert.equal(options.environment, 'production');
  assert.equal(options.release, 'abc123');
  assert.deepEqual(options.beforeSend!({ message: 'Asha Naik at Mango Lane', request: { url: 'https://a.b/c?d=1' } }, {}), {
    message: 'Error details removed', release: 'abc123',
  });
});

test('the Sentry transport forwards only the approved event snapshot', async () => {
  const calls: unknown[] = [];
  let active = true;
  const options = webSentryOptions({ release: 'abc123' }, { SDK_VERSION, makeFetchTransport(settings) {
    assert.deepEqual(settings.fetchOptions, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    return { async send(envelope) { calls.push(envelope); return {}; }, async flush() { return true; } };
  } }, () => active);
  const transport = options.transport!({ url: 'https://sentry.example/envelope' });
  const eventId = 'b0d967e17e2ab4eb8d1234ae3b45a470';
  const raw = { event_id: eventId, message: 'Asha Naik at Mango Lane' };
  const envelope = (event: unknown) => [{ event_id: eventId, sent_at: 'time', trace: { name: 'Asha Naik' } }, [
    [{ type: 'event' }, event], [{ type: 'attachment' }, 'Mango Lane'],
  ]] as never;
  // SDK diagnostics which bypass beforeSend and unsanitized attachments never reach the fetch transport.
  await transport.send(envelope(raw));
  const clean = options.beforeSend!(raw, {})!;
  Object.assign(clean, { sdk: { name: 'added by SDK' }, request: { url: 'https://private.example' } });
  await transport.send(envelope(clean));
  assert.equal(calls.length, 1);
  const sentAt = (calls[0] as [{ sent_at: string }])[0].sent_at;
  assert.deepEqual(calls[0], [{ event_id: eventId, sent_at: sentAt }, [
    [{ type: 'event' }, { event_id: eventId, message: 'Error details removed', release: 'abc123',
      platform: 'javascript', timestamp: Date.parse(sentAt) / 1000, sdk: { name: 'sentry.javascript.browser', version: SDK_VERSION, settings: { infer_ip: 'never' } } }],
  ]]);
  const queued = options.beforeSend!(raw, {})!;
  active = false;
  await transport.send(envelope(queued));
  assert.equal(calls.length, 1);
});

test('error reports load nothing without a DSN and do nothing without an installed reporter', async () => {
  const reports = createWebErrorReporting({});
  await assert.rejects(reports.enable(), /not configured/);
  const seen: unknown[] = [];
  reportError(new Error('before consent'));
  setErrorReporter(error => seen.push(error));
  reportError('during');
  await reports.disable();
  reportError('after withdrawal');
  assert.deepEqual(seen, ['during']);
  setErrorReporter(() => { throw new Error('reporter broke'); });
  reportError('never throws');
  setErrorReporter(undefined);
});

test('scrubbing very long strings stays fast', () => {
  for (const text of ['a'.repeat(200_000), 'a.'.repeat(100_000), '1'.repeat(200_000), 'a://'.repeat(50_000), ' /a'.repeat(66_000), 'a@'.repeat(100_000)]) {
    const started = performance.now();
    scrubText(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, 'took ' + Math.round(elapsed) + ' ms for ' + text.slice(0, 6));
  }
});

test('error reporting stops the client without a send window and drops anything captured after withdrawal', async () => {
  let active = true;
  const options = webSentryOptions({ dsn: 'https://key@o1.ingest.sentry.io/1' }, { makeFetchTransport, SDK_VERSION }, () => active);
  assert.ok(options.beforeSend!({ message: 'x' } as never, {} as never));
  active = false;
  assert.equal(options.beforeSend!({ message: 'x' } as never, {} as never), null);
});
