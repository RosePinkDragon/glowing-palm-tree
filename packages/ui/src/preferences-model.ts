export type Preferences = { analytics: boolean; crashReports: boolean; push: boolean };
export const preferencesOff: Preferences = { analytics: false, crashReports: false, push: false };

export const usageAnalyticsCopy = 'Share app activity with Google Analytics to help us improve the app.';
export const crashReportsCopy = 'Send diagnostic error reports to Sentry to help us find and fix problems.';

export function readPreferences(raw: string | null): Preferences {
  if (!raw) return preferencesOff;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return preferencesOff;
    const analytics = value.analytics === true;
    return {
      analytics,
      // The previous switch applied to both providers. An explicit new value always takes precedence.
      crashReports: Object.hasOwn(value, 'crashReports') ? value.crashReports === true : analytics,
      push: value.push === true,
    };
  } catch {
    return preferencesOff;
  }
}

type PreferenceStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

const writes = new Map<string, Promise<Preferences>>();

/** Update one stored record at a time, including on platforms without Web Locks. */
export function storePreferences(storage: PreferenceStorage, key: string, changes?: Partial<Preferences>, canWrite = () => true): Promise<Preferences> {
  const prior = writes.get(key) ?? Promise.resolve();
  const write = prior.catch(() => {}).then(async () => {
    const raw = await storage.getItem(key);
    const current = readPreferences(raw);
    if (!canWrite()) return current;
    const next = { ...current, ...changes };
    if (raw !== null || changes) {
      const serialized = JSON.stringify(next);
      if (serialized !== raw) await storage.setItem(key, serialized);
    }
    return next;
  });
  writes.set(key, write);
  const release = () => { if (writes.get(key) === write) writes.delete(key); };
  void write.then(release, release);
  return write;
}
