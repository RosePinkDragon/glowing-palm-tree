import { isIP } from 'node:net';

const MAX_BYTES = 4096;
const MAX_ENTRIES = 20;
const MAX_OBSERVATIONS = 100;

const BRANDS = ['ammu-sammu', 'kokani-dine-inn'] as const;
const AUDIENCES = ['customer', 'admin'] as const;
const BROWSERS = ['chromium', 'firefox', 'safari', 'other'] as const;
const METRICS = ['app_start', 'menu_load', 'checkout_submit'] as const;

type Sample = { metric: typeof METRICS[number]; bucket: number; count: number };
type Batch = {
  version: 1;
  brand: typeof BRANDS[number];
  audience: typeof AUDIENCES[number];
  browserFamily: typeof BROWSERS[number];
  browserMajor: number | null;
  samples: Sample[];
};
type Ingest = (network: string, batch: Batch) => Promise<boolean>;

// Intake is public and credential-free. Allow app and preview origins without coupling quota enforcement to CORS.
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'POST, OPTIONS',
  'cache-control': 'no-store',
};
const reply = (status: number, error: string) => Response.json({ error }, { status, headers: CORS });

function hasKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function oneOf<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return choices.some(choice => value === choice);
}

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function parseBatch(value: unknown): Batch | null {
  if (!hasKeys(value, ['version', 'brand', 'audience', 'browserFamily', 'browserMajor', 'samples'])) return null;
  const { version, brand, audience, browserFamily, browserMajor, samples } = value;
  if (version !== 1 || !oneOf(brand, BRANDS) || !oneOf(audience, AUDIENCES) || !oneOf(browserFamily, BROWSERS) ||
    !(browserMajor === null || (browserFamily !== 'other' && integerIn(browserMajor, 1, 999))) ||
    !Array.isArray(samples) || samples.length < 1 || samples.length > MAX_ENTRIES) return null;

  const validated: Sample[] = [];
  let observations = 0;
  for (const sample of samples) {
    if (!hasKeys(sample, ['metric', 'bucket', 'count'])) return null;
    const { metric, bucket, count } = sample;
    if (!oneOf(metric, METRICS) || !integerIn(bucket, 0, 4) || !integerIn(count, 1, MAX_OBSERVATIONS)) return null;
    observations += count;
    if (observations > MAX_OBSERVATIONS) return null;
    validated.push({ metric, bucket, count });
  }
  return { version, brand, audience, browserFamily, browserMajor, samples: validated };
}

class PayloadTooLarge extends Error {}

async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > MAX_BYTES) throw new PayloadTooLarge();
  if (!request.body) return null;

  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new PayloadTooLarge();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // Refuse the rest of an oversized or invalid body without waiting on the sender.
    void reader.cancel().catch(() => {});
  }
}

function clientNetwork(headers: Headers): string | null {
  // The collector requires Cloudflare ingress to overwrite this header. Ignore other forwarding headers.
  const ip = headers.get('cf-connecting-ip')?.trim();
  if (!ip || ip.length > 45) return null;
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6 || ip.includes('%')) return null;
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  // Map IPv4-mapped addresses to the same rate key as their IPv4 equivalent.
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(canonical);
  if (mapped) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }

  // Expand compressed groups before taking the network prefix so temporary addresses share a budget.
  const [head, tail] = canonical.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const prefix = [...headGroups, ...Array(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups].slice(0, 4);
  return `${prefix.join(':')}::/64`;
}

export async function handle(request: Request, ingest?: Ingest): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return reply(405, 'method_not_allowed');
  const network = clientNetwork(request.headers);
  if (!network || !ingest) return reply(503, 'unavailable');
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return reply(415, 'unsupported_media_type');
  }

  let batch: Batch | null;
  try {
    batch = parseBatch(await readBody(request));
  } catch (error) {
    return error instanceof PayloadTooLarge ? reply(413, 'payload_too_large') : reply(400, 'invalid_batch');
  }
  if (!batch) return reply(400, 'invalid_batch');

  try {
    if (await ingest(network, batch)) return new Response(null, { status: 204, headers: CORS });
    return reply(429, 'rate_limited');
  } catch {
    // A provider error can contain request data. Keep the response and application logs clear of it.
    return reply(503, 'unavailable');
  }
}

export function createIngest(
  config: { supabase: string; serviceKey: string; rateSecret: string },
  fetcher: typeof fetch = fetch,
): Ingest | undefined {
  const encoder = new TextEncoder();
  const secret = encoder.encode(config.rateSecret);
  if (!config.supabase || !config.serviceKey || secret.length < 32) return undefined;
  const key = crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return async (network, batch) => {
    const digest = await crypto.subtle.sign('HMAC', await key, encoder.encode(network));
    const rateKey = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const response = await fetcher(`${config.supabase}/rest/v1/rpc/record_performance_batch`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.serviceKey}`,
        apikey: config.serviceKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ p_rate_key: rateKey, p_batch: batch }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const accepted: unknown = await response.json();
      if (typeof accepted === 'boolean') return accepted;
    } else {
      await response.body?.cancel();
    }
    throw new Error('Collector storage unavailable');
  };
}
