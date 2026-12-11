import {
  BUCKET_LIMITS, MAX_BYTES, MAX_ENTRIES, MAX_OBSERVATIONS, METRICS, VERSION, parsePerformanceBatch,
  type PerformanceBatch, type PerformanceMetric, type PerformanceSample,
} from '../../../supabase/functions/_shared/performance.ts';

type App = Pick<PerformanceBatch, 'brand' | 'audience'>;
type Browser = Pick<PerformanceBatch, 'browserFamily' | 'browserMajor'>;
type Send = (body: string, signal: AbortSignal) => Promise<number>;
type Retry = { body: string; attempts: number };
type Timer = ReturnType<typeof setTimeout>;
type Collection = {
  permitted: () => boolean;
  browser: Browser;
  samples: PerformanceSample[];
  total: number;
  retry?: Retry;
  timer?: Timer;
  request?: { controller: AbortController; timeout: Timer };
};

const FLUSH_MS = 60_000;
const RETRY_MS = 30_000;
const MAX_ATTEMPTS = 3;
const SEND_TIMEOUT_MS = 5_000;
const noop = () => {};

export function browserDiagnostics(userAgent: string): Browser {
  for (const [browserFamily, pattern] of [
    ['firefox', /(?:Firefox|FxiOS)\/(\d+)/],
    ['chromium', /(?:Chrome|Chromium|CriOS|Edg|EdgA|EdgiOS|OPR)\/(\d+)/],
    ['safari', /Version\/(\d+).*Safari\//],
  ] as const) {
    const version = pattern.exec(userAgent);
    if (!version) continue;
    const major = Number(version[1]);
    return { browserFamily, browserMajor: major >= 1 && major <= 999 ? major : null };
  }
  return { browserFamily: 'other', browserMajor: null };
}

export function createPerformanceCollector(
  { brand, audience }: App,
  { send, readBrowser, now = () => performance.now() }: { send: Send; readBrowser: () => Browser; now?: () => number },
) {
  let active: Collection | undefined;

  function stop() {
    if (!active) return;
    const previous = active;
    active = undefined;
    previous.samples = [];
    previous.total = 0;
    previous.retry = undefined;
    clearTimeout(previous.timer);
    clearTimeout(previous.request?.timeout);
    previous.request?.controller.abort();
  }

  function eligible(collection: Collection): boolean {
    if (active !== collection) return false;
    if (collection.permitted()) return true;
    stop();
    return false;
  }

  function schedule(collection: Collection, delay: number) {
    if (collection.timer !== undefined || collection.request) return;
    collection.timer = setTimeout(() => {
      collection.timer = undefined;
      void flush(collection);
    }, delay);
  }

  function takeBatch(collection: Collection): Retry | undefined {
    if (!collection.total) return undefined;
    const { browserFamily, browserMajor } = collection.browser;
    const batch = parsePerformanceBatch({
      version: VERSION, brand, audience, browserFamily, browserMajor, samples: collection.samples,
    } satisfies PerformanceBatch);
    collection.samples = [];
    collection.total = 0;
    if (!batch) return undefined;
    const body = JSON.stringify(batch);
    if (new TextEncoder().encode(body).byteLength > MAX_BYTES) return undefined;
    return { body, attempts: 0 };
  }

  async function flush(collection: Collection) {
    if (!eligible(collection)) return;
    const batch = collection.retry ?? takeBatch(collection);
    if (!batch) return;
    collection.retry = undefined;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    collection.request = { controller, timeout };
    let retryable: boolean;
    try {
      const status = await send(batch.body, controller.signal);
      retryable = status === 429 || status >= 500;
    } catch {
      retryable = true;
    } finally {
      clearTimeout(timeout);
      collection.request = undefined;
    }
    if (!eligible(collection)) return;
    batch.attempts++;
    if (retryable && batch.attempts < MAX_ATTEMPTS) {
      collection.retry = batch;
      schedule(collection, RETRY_MS * 2 ** (batch.attempts - 1));
    } else if (collection.total) {
      schedule(collection, FLUSH_MS);
    }
  }

  function start(metric: PerformanceMetric) {
    const collection = active;
    if (!collection || !METRICS.includes(metric) || !eligible(collection)) return noop;
    const started = now();
    let recorded = false;
    return () => {
      if (recorded || !eligible(collection) || collection.total >= MAX_OBSERVATIONS) return;
      recorded = true;
      const duration = now() - started;
      if (!Number.isFinite(duration) || duration < 0) return;
      const upperLimit = BUCKET_LIMITS.findIndex(limit => duration < limit);
      const bucket = upperLimit < 0 ? BUCKET_LIMITS.length : upperLimit;
      const sample = collection.samples.find(item => item.metric === metric && item.bucket === bucket);
      if (sample) sample.count++;
      else if (collection.samples.length < MAX_ENTRIES) collection.samples.push({ metric, bucket, count: 1 });
      else return;
      collection.total++;
      schedule(collection, FLUSH_MS);
    };
  }

  return {
    setConsent(granted: boolean, permitted = () => true) {
      if (!granted || !permitted()) {
        stop();
        return;
      }
      if (active) eligible(active);
      active ??= { permitted, browser: readBrowser(), samples: [], total: 0 };
    },
    start,
    measure<Args extends unknown[], Result>(metric: PerformanceMetric, operation: (...args: Args) => Promise<Result>) {
      return async (...args: Args): Promise<Result> => {
        const finish = start(metric);
        try { return await operation(...args); }
        finally { finish(); }
      };
    },
  };
}

export function createWebPerformanceCollector(
  { enabled, supabaseUrl, brand, audience }: App & { enabled: boolean; supabaseUrl?: string },
  fetcher: typeof fetch = fetch,
) {
  if (!enabled || !supabaseUrl || typeof window === 'undefined') return undefined;
  let endpoint: URL;
  try {
    const origin = new URL(supabaseUrl);
    if (origin.protocol !== 'https:' || origin.username || origin.password) return undefined;
    endpoint = new URL('/functions/v1/performance-collector', origin.origin);
  } catch {
    return undefined;
  }
  return createPerformanceCollector({ brand, audience }, {
    readBrowser: () => browserDiagnostics(navigator.userAgent),
    async send(body, signal) {
      const response = await fetcher(endpoint, {
        method: 'POST', body, signal, headers: { 'content-type': 'application/json' },
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
      });
      return response.status;
    },
  });
}
