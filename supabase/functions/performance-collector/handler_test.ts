import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createIngest, handle } from './handler.ts';

const clientIp = '192.0.2.12';
const headers = { 'cf-connecting-ip': clientIp, 'content-type': 'application/json' };
const sample = { metric: 'menu_load', bucket: 2, count: 5 };
const valid = {
  version: 1, brand: 'ammu-sammu', audience: 'customer',
  browserFamily: 'chromium', browserMajor: 128, samples: [sample],
};
const fixture = { supabase: 'https://db.example.test', serviceKey: 'test', rateSecret: 'x'.repeat(32) };
function post(body: unknown, requestHeaders: HeadersInit = headers) {
  return new Request('https://collector.example.test/', { method: 'POST', body: JSON.stringify(body), headers: requestHeaders });
}
function unexpected(): never { throw new Error('Unexpected storage call'); }

Deno.test('POST validates and projects only the approved coarse fields; OPTIONS is bodyless', async () => {
  const preflight = await handle(new Request('https://collector.example.test/', { method: 'OPTIONS' }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'content-type');
  assert.equal((await handle(new Request('https://collector.example.test/'))).status, 405);
  const response = await handle(post(valid, { ...headers, 'user-agent': 'synthetic full UA', authorization: 'fixture-user-token' }), async (ip, batch) => {
    assert.equal(ip, clientIp);
    assert.deepEqual(batch, valid);
    return true;
  });
  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');
  assert.equal((await handle(post(valid, { ...headers, 'content-type': 'text/plain' }), unexpected)).status, 415);
});

Deno.test('invalid versions, unknown fields, identifiers and invalid buckets fail before storage', async () => {
  const prohibited = {
    userId: 'synthetic-user-339', orderId: 'synthetic-order-339', url: 'https://example.test/orders/synthetic',
    screenSize: '820x620', timezone: 'Asia/Kolkata', userAgent: 'synthetic full UA',
  };
  const badBatches = [
    ...Object.entries(prohibited).flatMap(([key, value]) => [
      { ...valid, [key]: value },
      { ...valid, samples: [{ ...sample, [key]: value }] },
    ]),
    null, [], { ...valid, version: '1' }, { ...valid, brand: 'unknown' }, { ...valid, audience: null },
    { ...valid, browserFamily: 'Mozilla synthetic' }, { ...valid, browserMajor: 1.5 },
    { ...valid, browserFamily: 'other' }, { ...valid, browserMajor: '128' },
    { ...valid, samples: [{ ...sample, metric: '/orders/fixture' }] },
    { ...valid, samples: [{ ...sample, bucket: 5 }] }, { ...valid, samples: [{ ...sample, count: -1 }] },
    { ...valid, samples: [{ ...sample, count: '1' }] }, { ...valid, samples: [null] },
  ];
  let calls = 0;
  for (const batch of badBatches) {
    const response = await handle(post(batch), async () => { calls++; return true; });
    assert.equal(response.status, 400, JSON.stringify(batch));
    assert.deepEqual(await response.json(), { error: 'invalid_batch' });
  }
  assert.equal(calls, 0);
  assert.equal((await handle(post({ ...valid, browserFamily: 'other', browserMajor: null }), async () => true)).status, 204);
});

Deno.test('limits batch rows and observations across rows, including exact limits', async () => {
  const rows = (length: number, count: number) => Array.from({ length }, () => ({ ...sample, count }));
  const accepted = [
    { label: 'minimum count', batch: { ...valid, samples: rows(1, 1) } },
    { label: 'both caps', batch: { ...valid, samples: rows(20, 5) } },
    { label: 'observation cap across distinct metrics', batch: {
      ...valid, brand: 'kokani-dine-inn', audience: 'admin',
      samples: [{ ...sample, count: 87 }, { metric: 'checkout_submit', bucket: 4, count: 13 }],
    } },
  ];
  for (const { label, batch } of accepted) {
    const stored: unknown[] = [];
    const response = await handle(post(batch), async (_, payload) => { stored.push(payload); return true; });
    assert.equal(response.status, 204, label);
    assert.deepEqual(stored, [batch], label);
  }

  const rejected = [
    { label: 'zero count alone', samples: rows(1, 0) },
    { label: 'zero after valid count', samples: [sample, { ...sample, bucket: 3, count: 0 }] },
    { label: 'empty batch', samples: [] },
    { label: 'row cap only', samples: rows(21, 1) },
    { label: 'observation cap only', samples: [{ ...sample, count: 99 }, { metric: 'checkout_submit', bucket: 4, count: 2 }] },
  ];
  for (const { label, samples } of rejected) {
    let storageCalls = 0;
    const response = await handle(post({ ...valid, samples }), async () => { storageCalls++; return true; });
    assert.equal(storageCalls, 0, label);
    assert.equal(response.status, 400, label);
    assert.deepEqual(await response.json(), { error: 'invalid_batch' }, label);
  }
});

Deno.test('limits streamed UTF-8 bytes even with absent or understated Content-Length', async () => {
  const json = JSON.stringify(valid);
  const atLimit = json.padEnd(4096);
  const makeRequest = (body: BodyInit, extra: Record<string, string> = {}) =>
    new Request('https://collector.example.test/', { method: 'POST', headers: { ...headers, ...extra }, body });
  assert.equal((await handle(makeRequest(atLimit), async () => true)).status, 204);
  assert.equal((await handle(makeRequest(json, { 'content-length': '4097' }), unexpected)).status, 413);
  const encoder = new TextEncoder();
  const lengths: Record<string, string>[] = [{}, { 'content-length': '10' }];
  for (const extra of lengths) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(json));
        controller.enqueue(encoder.encode('é'.repeat(2100)));
      },
      cancel() { cancelled = true; },
    });
    assert.equal((await handle(makeRequest(body, extra), unexpected)).status, 413);
    assert.equal(cancelled, true);
  }
  for (const body of ['{"malformed"', new Uint8Array([255, 255])]) {
    assert.equal((await handle(makeRequest(body), unexpected)).status, 400);
  }
});

Deno.test('fails closed without the trusted IP or secret and groups IPv6 addresses by /64 and normalizes mapped IPv4', async () => {
  const longest = '2001:0db8:0000:0001:0000:0000:192.168.100.100';
  assert.equal(longest.length, 45);
  const untrustedHeaders: Record<string, string>[] = [
    { 'x-forwarded-for': clientIp, 'x-real-ip': clientIp },
    { 'cf-connecting-ip': '192.0.2.1, 192.0.2.2' },
    { 'cf-connecting-ip': '2001:::1' },
    { 'cf-connecting-ip': longest + '0' },
    { 'cf-connecting-ip': 'fe80::1%eth0' },
  ];
  let calls = 0;
  for (const untrusted of untrustedHeaders) {
    const response = await handle(post(valid, { ...untrusted, 'content-type': 'application/json' }),
      async () => { calls++; return true; });
    assert.equal(response.status, 503, JSON.stringify(untrusted));
    assert.deepEqual(await response.json(), { error: 'unavailable' });
  }
  assert.equal(calls, 0);
  assert.equal((await handle(post(valid), createIngest({ ...fixture, rateSecret: 'too-short' }, unexpected))).status, 503);
  for (const [input, canonical] of [
    [longest, '2001:db8:0:1::/64'],
    ['2001:0DB8:0:0:0:0:0:5', '2001:db8:0:0::/64'],
    ['2001:db8::a:b:c:d', '2001:db8:0:0::/64'],
    ['2001:db8:0:1:abcd:ef01:1234:5678', '2001:db8:0:1::/64'],
    ['::ffff:192.0.2.12', clientIp],
    ['::1', '0:0:0:0::/64'],
    ['::', '0:0:0:0::/64'],
  ]) {
    const networks: string[] = [];
    const response = await handle(post(valid, { ...headers, 'cf-connecting-ip': input }), async ip => {
      networks.push(ip);
      return true;
    });
    assert.equal(response.status, 204, input);
    assert.deepEqual(networks, [canonical], input);
  }
});

Deno.test('the only upstream call carries a keyed hash and the validated batch', async () => {
  const calls: unknown[] = [];
  const ingest = createIngest(fixture, async (url, init) => {
    assert.equal(url, 'https://db.example.test/rest/v1/rpc/record_performance_batch');
    assert.equal(init?.redirect, 'error');
    assert.deepEqual(init?.headers, {
      authorization: `Bearer ${fixture.serviceKey}`, apikey: fixture.serviceKey, 'content-type': 'application/json',
    });
    const raw = String(init?.body);
    assert.doesNotMatch(raw, /192\.0\.2\.12|synthetic private UA|fixture-user-token/);
    calls.push(JSON.parse(raw));
    return Response.json(calls.length === 1);
  });
  for (const status of [204, 429]) {
    const response = await handle(post(valid, { ...headers, 'user-agent': 'synthetic private UA', authorization: 'fixture-user-token' }), ingest);
    assert.equal(response.status, status);
  }
  const rateKey = (calls[0] as { p_rate_key: string }).p_rate_key;
  const expected = createHmac('sha256', fixture.rateSecret).update(clientIp).digest('hex');
  assert.match(rateKey, /^[0-9a-f]{64}$/);
  assert.equal(rateKey, expected);
  assert.deepEqual(calls, [{ p_rate_key: rateKey, p_batch: valid }, { p_rate_key: rateKey, p_batch: valid }]);
  assert.equal((await handle(post(valid), async () => { throw new Error('synthetic sensitive upstream details'); })).status, 503);
  assert.deepEqual(await (await handle(post(valid), createIngest(fixture, async () => Response.json({ error: 'synthetic sensitive upstream details' }, { status: 500 })))).json(),
    { error: 'unavailable' });
});
