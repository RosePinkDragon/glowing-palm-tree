export type Preferences = { analytics: boolean; crashReports: boolean; push: boolean };
export const preferencesOff: Preferences = { analytics: false, crashReports: false, push: false };

export const usageAnalyticsCopy = 'Share app activity with Google Analytics to help us improve the app.';
export const crashReportsCopy = 'Send diagnostic error reports to Sentry to help us find and fix problems.';

type Business = string;
const encode = (userId: string) => encodeURIComponent(userId);
/** The record written by the former combined switch. Read once to migrate, then never again; only cleared. */
export const legacyPreferenceKey = (business: Business, audience: string, userId: string) => `market:preferences:${business}:${audience}:${encode(userId)}`;
/** The split-consent record. A tab still running the old app cannot write here. */
export const preferenceKey = (business: Business, audience: string, userId: string) => `market:preferences:v2:${business}:${audience}:${encode(userId)}`;
/** Every key that holds this account's preferences; withdrawal and clean-up paths must remove all of them. */
export const preferenceKeys = (business: Business, audience: string, userId: string) => [preferenceKey(business, audience, userId), legacyPreferenceKey(business, audience, userId)];

function parseRecord(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Missing or invalid preferences are off. */ }
}

function parse(raw: string | null, deriveCrashReports: boolean): Preferences {
  const value = parseRecord(raw);
  if (!value) return preferencesOff;
  const analytics = value.analytics === true;
  return {
    analytics,
    crashReports: deriveCrashReports && !Object.hasOwn(value, 'crashReports') ? analytics : value.crashReports === true,
    push: value.push === true,
  };
}

/** A split-consent (v2) record. A missing crashReports value means off, never "follow analytics". */
export const readPreferences = (raw: string | null): Preferences => parse(raw, false);
/** The former combined record: its single choice applies to both providers. Used only for the one-time migration. */
export const readLegacyPreferences = (raw: string | null): Preferences => parse(raw, true);

/** Local-only revision that changes on a new grant. Never include this value in a collector request. */
export function readPerformanceConsentRevision(raw: string | null): string | undefined {
  const value = parseRecord(raw);
  if (value?.analytics === true && typeof value.performanceConsentRevision === 'string' && value.performanceConsentRevision) {
    return value.performanceConsentRevision;
  }
}

type PreferenceStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

const writes = new Map<string, Promise<Preferences>>();

/** Update one stored record at a time, including on platforms without Web Locks. */
export function storePreferences(storage: PreferenceStorage, key: string, changes?: Partial<Preferences>, canWrite = () => true,
  legacyKey?: string, newPerformanceRevision?: () => string | undefined): Promise<Preferences> {
  const prior = writes.get(key) ?? Promise.resolve();
  const write = prior.catch(() => {}).then(async () => {
    const stored = await storage.getItem(key);
    // With no v2 record, the legacy record is read this once and migrated; afterwards v2 always exists and the legacy key is ignored.
    const legacy = stored === null && legacyKey ? await storage.getItem(legacyKey) : null;
    const raw = stored ?? legacy;
    const current = stored === null ? readLegacyPreferences(legacy) : readPreferences(stored);
    if (!canWrite()) return current;
    const next = { ...current, ...changes };
    if (raw !== null || changes) {
      // An explicit grant always starts a new epoch, even when it supersedes an OFF write still waiting on storage.
      const previousRevision = changes?.analytics === true ? undefined : readPerformanceConsentRevision(stored);
      const revision = next.analytics ? previousRevision ?? newPerformanceRevision?.() : undefined;
      const serialized = JSON.stringify(revision ? { ...next, performanceConsentRevision: revision } : next);
      if (serialized !== stored) await storage.setItem(key, serialized);
    }
    return next;
  });
  writes.set(key, write);
  const release = () => { if (writes.get(key) === write) writes.delete(key); };
  void write.then(release, release);
  return write;
}

/**
 * Sends a consent grant once per value; a withdrawal is always sent (it is idempotent and must never be skipped,
 * e.g. after a failed grant left the provider half-started). If a grant fails, it is forgotten so a later grant retries.
 */
export function requestConsent<K extends string>(requested: Record<K, boolean>, kind: K, enabled: boolean, apply: (enabled: boolean) => Promise<void>): Promise<void> {
  if (enabled && requested[kind]) return Promise.resolve();
  const previous = requested[kind];
  requested[kind] = enabled;
  const forget = () => { if (requested[kind] === enabled) requested[kind] = previous; };
  let result: Promise<void>;
  try { result = apply(enabled); } catch (error) { forget(); return Promise.reject(error); }
  return result.catch(error => { forget(); throw error; });
}
