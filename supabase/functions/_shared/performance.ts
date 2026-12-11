// Shared wire contract for the Edge Function and web client.
export const VERSION = 1;
export const MAX_BYTES = 4096;
export const MAX_ENTRIES = 20;
export const MAX_OBSERVATIONS = 100;

const BRANDS = ['ammu-sammu', 'kokani-dine-inn'] as const;
const AUDIENCES = ['customer', 'admin'] as const;
const BROWSERS = ['chromium', 'firefox', 'safari', 'other'] as const;
export const METRICS = ['app_start', 'menu_load', 'checkout_submit'] as const;

export const BUCKET_LIMITS = [100, 300, 1000, 3000] as const;
export type PerformanceMetric = typeof METRICS[number];
export type PerformanceSample = { metric: PerformanceMetric; bucket: number; count: number };
export type PerformanceBatch = {
  version: typeof VERSION;
  brand: typeof BRANDS[number];
  audience: typeof AUDIENCES[number];
  browserFamily: typeof BROWSERS[number];
  browserMajor: number | null;
  samples: PerformanceSample[];
};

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

export function parsePerformanceBatch(value: unknown): PerformanceBatch | null {
  if (!hasKeys(value, ['version', 'brand', 'audience', 'browserFamily', 'browserMajor', 'samples'])) return null;
  const { version, brand, audience, browserFamily, browserMajor, samples } = value;
  if (version !== VERSION || !oneOf(brand, BRANDS) || !oneOf(audience, AUDIENCES) || !oneOf(browserFamily, BROWSERS) ||
    !(browserMajor === null || (browserFamily !== 'other' && integerIn(browserMajor, 1, 999))) ||
    !Array.isArray(samples) || samples.length < 1 || samples.length > MAX_ENTRIES) return null;

  const validated: PerformanceSample[] = [];
  let observations = 0;
  for (const sample of samples) {
    if (!hasKeys(sample, ['metric', 'bucket', 'count'])) return null;
    const { metric, bucket, count } = sample;
    if (!oneOf(metric, METRICS) || !integerIn(bucket, 0, BUCKET_LIMITS.length) || !integerIn(count, 1, MAX_OBSERVATIONS)) return null;
    observations += count;
    if (observations > MAX_OBSERVATIONS) return null;
    validated.push({ metric, bucket, count });
  }
  return { version, brand, audience, browserFamily, browserMajor, samples: validated };
}
