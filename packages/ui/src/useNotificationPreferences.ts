import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createAnalytics, createEventOnce, createMessaging, createMonitoring, type Availability, type EventName } from '@market/notifications';
import type { AppAudience, BusinessSlug } from '@market/core';
import type { createPerformanceCollector } from '@market/notifications/performance';
import type { MarketServices } from '@market/services';
import { preferenceAdapters } from './preferences-platform';
import { legacyPreferenceKey, preferenceKey, preferencesOff, readPerformanceConsentRevision, readPreferences, requestConsent, storePreferences, type Preferences } from './preferences-model';

type Session = Awaited<ReturnType<MarketServices['auth']['session']>>;
type Consent = 'analytics' | 'crashReports';
export { preferenceKey, preferenceKeys } from './preferences-model';
function explain(result: Availability): string {
  if (result.status === 'ready') return 'Notifications are on.';
  if (result.status === 'denied') return 'Notifications are blocked or not yet allowed in your device settings.';
  if (result.status === 'unconfigured') return 'Notifications are not available yet.';
  if (result.status === 'unsupported') return 'Notifications are not available on this device.';
  return 'Could not update notifications. Please try again.';
}

export function useNotificationPreferences(business: BusinessSlug, audience: AppAudience, session: Session, services: MarketServices, refreshOrders: () => Promise<void>,
  performanceCollector?: ReturnType<typeof createPerformanceCollector>) {
  const [prefs, setPrefs] = useState<Preferences>(preferencesOff);
  const [ready, setReady] = useState(false);
  const [analyticsMessage, setAnalyticsMessage] = useState('');
  const [crashReportsMessage, setCrashReportsMessage] = useState('');
  const [pushMessage, setPushMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [retryGeneration, setRetryGeneration] = useState(0);
  const currentSession = useRef(session); currentSession.current = session;
  const active = useRef(0);
  const pushEnabled = useRef(false);
  const signingOut = useRef(false);
  const requestedConsent = useRef({ analytics: false, crashReports: false });
  const pendingWithdrawal = useRef<Partial<Record<Consent, string>>>({});
  const consentChanges = useRef({ analytics: 0, crashReports: 0 });
  const controllers = useMemo(() => {
    const adapters = preferenceAdapters();
    const tokenSessions = new Map<string, string>();
    const analytics = createAnalytics(adapters.analytics, { brand: business.replace(/-/g, '_') as 'ammu_sammu' | 'kokani_dine_inn', audience });
    return {
      analytics,
      crashReports: createMonitoring([adapters.errors]),
      once: createEventOnce(name => analytics.track(name)),
      messaging: createMessaging(adapters.messaging, {
        async register(userId, token) {
          const s = currentSession.current;
          if (!s || s.user.id !== userId) throw new Error('Session changed.');
          await services.registerDeviceToken(token, s.access_token);
          tokenSessions.set(`${userId}:${token}`, s.access_token);
        },
        async remove(userId, token) {
          const binding = `${userId}:${token}`;
          const accessToken = tokenSessions.get(binding);
          if (!accessToken) return;
          await services.unregisterDeviceToken(token, accessToken);
          tokenSessions.delete(binding);
        },
      }),
    };
  }, [business, audience, services]);
  const userId = session?.user.id;
  const key = userId ? preferenceKey(business, audience, userId) : '';
  const legacyKey = userId ? legacyPreferenceKey(business, audience, userId) : '';
  const save = useCallback((changes?: Partial<Preferences>, canWrite?: () => boolean) => {
    const store = () => storePreferences(AsyncStorage, key, changes, canWrite, legacyKey,
      performanceCollector ? () => globalThis.crypto?.randomUUID?.() : undefined);
    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.locks) {
      return navigator.locks.request(key, store);
    }
    return store();
  }, [key, legacyKey, performanceCollector]);
  const latestPreferences = useCallback((fallback: Preferences = preferencesOff) => {
    let value = fallback;
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      try { value = readPreferences(window.localStorage.getItem(key)); } catch { value = preferencesOff; }
    }
    return {
      ...value,
      analytics: pendingWithdrawal.current.analytics === key ? false : value.analytics,
      crashReports: pendingWithdrawal.current.crashReports === key ? false : value.crashReports,
    };
  }, [key]);
  const getPerformanceRevision = useCallback(() => {
    if (!userId || currentSession.current?.user.id !== userId || signingOut.current || pendingWithdrawal.current.analytics === key) return undefined;
    try { return readPerformanceConsentRevision(window.localStorage.getItem(key)); } catch { return undefined; }
  }, [key, userId]);
  const applyConsent = useCallback((kind: Consent, enabled: boolean) => {
    if (enabled && signingOut.current) return Promise.resolve();
    if (kind === 'analytics' && performanceCollector) {
      const revision = enabled ? getPerformanceRevision() : undefined;
      performanceCollector.setConsent(revision !== undefined, () => getPerformanceRevision() === revision);
    }
    return requestConsent(requestedConsent.current, kind, enabled, value => controllers[kind].setConsent(value));
  }, [controllers, performanceCollector, getPerformanceRevision]);
  const stopTelemetry = useCallback(() => {
    void applyConsent('analytics', false).catch(() => {});
    void applyConsent('crashReports', false);
  }, [applyConsent]);
  useEffect(() => {
    const generation = ++active.current;
    let subscribed = true;
    pushEnabled.current = false; setReady(false); setBusy(false); setPrefs(preferencesOff); setAnalyticsMessage(''); setCrashReportsMessage(''); setPushMessage('');
    if (!userId) { stopTelemetry(); return () => { active.current++; }; }
    const stop = controllers.messaging.onHint(() => { if (subscribed && active.current === generation && currentSession.current?.user.id === userId) void refreshOrders(); });
    const resume = () => { if (subscribed && active.current === generation) void controllers.messaging.resume(userId).then(result => { if (subscribed && active.current === generation) setPushMessage(explain(result)); }).catch(() => { if (subscribed && active.current === generation) setPushMessage('Could not update notifications. Please try again.'); }); };
    void save().then(stored => {
      if (!subscribed || active.current !== generation) return;
      const value = latestPreferences(stored);
      setPrefs(value); pushEnabled.current = value.push; setReady(true);
      void applyConsent('analytics', value.analytics).then(() => { if (value.analytics && subscribed && active.current === generation) return controllers.analytics.track('app_open'); }).catch(() => { if (subscribed && active.current === generation) setAnalyticsMessage('Usage analytics is not available yet.'); });
      void applyConsent('crashReports', value.crashReports);
      if (value.push) resume();
    }).catch(() => { if (subscribed && active.current === generation) { setReady(true); setAnalyticsMessage('Settings could not be restored on this device.'); } });
    const onStorage = (event: StorageEvent) => {
      if (!subscribed || active.current !== generation || (event.key !== key && event.key !== null)) return;
      const next = latestPreferences();
      const pushChanged = pushEnabled.current !== next.push;
      pushEnabled.current = next.push; setPrefs(next);
      void applyConsent('analytics', next.analytics).catch(() => { if (subscribed) setAnalyticsMessage('Usage analytics is not available yet.'); });
      void applyConsent('crashReports', next.crashReports);
      if (pushChanged) {
        if (next.push) resume();
        else { controllers.messaging.invalidate(); void controllers.messaging.disable().catch(() => {}); }
      }
    };
    if (Platform.OS === 'web' && typeof window !== 'undefined') window.addEventListener('storage', onStorage);
    const appState = AppState.addEventListener('change', state => { if (state === 'active' && pushEnabled.current) resume(); });
    return () => { subscribed = false; active.current++; controllers.messaging.invalidate(); stop(); appState.remove(); if (Platform.OS === 'web' && typeof window !== 'undefined') window.removeEventListener('storage', onStorage); stopTelemetry(); void controllers.messaging.disable().catch(() => {}); };
  }, [userId, key, controllers, refreshOrders, retryGeneration, save, latestPreferences, applyConsent, stopTelemetry]);
  const setConsent = useCallback(async (kind: Consent, enabled: boolean) => {
    if (!userId || (enabled && signingOut.current)) return;
    const feedback = kind === 'analytics' ? setAnalyticsMessage : setCrashReportsMessage;
    const generation = active.current;
    const change = ++consentChanges.current[kind];
    const current = () => generation === active.current && change === consentChanges.current[kind];
    feedback('');
    const withdrawals = pendingWithdrawal.current;
    if (enabled) delete withdrawals[kind];
    else withdrawals[kind] = key;
    setPrefs(previous => ({ ...previous, [kind]: enabled }));
    try {
      const stopped = enabled ? Promise.resolve() : applyConsent(kind, false);
      const [stored] = await Promise.all([save({ [kind]: enabled }, current), stopped]);
      if (!current()) return;
      delete withdrawals[kind];
      const savedChoice = enabled && latestPreferences(stored)[kind];
      setPrefs(previous => ({ ...previous, [kind]: savedChoice }));
      if (enabled) {
        await applyConsent(kind, savedChoice);
        if (kind === 'analytics' && savedChoice && current()) await controllers.analytics.track('app_open');
      }
      if (current()) feedback(kind === 'analytics'
        ? savedChoice ? 'Usage analytics is on.' : 'Usage analytics is off.'
        : savedChoice ? 'Crash report preference saved.' : 'Crash reports are off.');
    } catch {
      if (!current()) return;
      setPrefs(previous => ({ ...previous, [kind]: latestPreferences(previous)[kind] }));
      feedback(kind === 'analytics'
        ? 'Could not update usage analytics. Please try again.' : 'Could not update crash reports. Please try again.');
    }
  }, [applyConsent, controllers, key, latestPreferences, save, userId]);
  const setAnalytics = useCallback((enabled: boolean) => setConsent('analytics', enabled), [setConsent]);
  const setCrashReports = useCallback((enabled: boolean) => setConsent('crashReports', enabled), [setConsent]);
  const setPush = useCallback((enabled: boolean) => {
    if (!userId) return;
    const generation = active.current; setBusy(true); setPushMessage('');
    if (!enabled) {
      controllers.messaging.invalidate(); pushEnabled.current = false;
      setPrefs(current => ({ ...current, push: false }));
      void Promise.all([save({ push: false }), controllers.messaging.disable()]).then(() => {
        if (generation === active.current) setPushMessage('Notifications are off.');
      }).catch(() => { if (generation === active.current) setPushMessage('Could not fully update notifications. Please try again.'); })
        .finally(() => { if (generation === active.current) setBusy(false); });
      return;
    }
    // The call must begin here, within the click handler, before any await.
    void controllers.messaging.enable(userId).then(async result => {
      if (generation !== active.current) return;
      if (result.status === 'ready') { await save({ push: true }); if (generation !== active.current) return; setPrefs(current => ({ ...current, push: true })); pushEnabled.current = true; void controllers.analytics.track('notifications_enabled').catch(() => {}); }
      if (generation === active.current) setPushMessage(explain(result));
    }).catch(() => { void controllers.messaging.disable().catch(() => {}); if (generation === active.current) setPushMessage('Could not update notifications. Please try again.'); }).finally(() => { if (generation === active.current) setBusy(false); });
  }, [controllers, save, userId]);
  const signOut = useCallback(async () => {
    signingOut.current = true; setBusy(true); active.current++; controllers.messaging.invalidate(); stopTelemetry();
    try { await controllers.messaging.disable().catch(() => {}); await services.auth.signOut(); }
    catch (error) { setRetryGeneration(value => value + 1); throw error; }
    finally { signingOut.current = false; setBusy(false); }
  }, [controllers, services, stopTelemetry]);
  /** Sends a named event at most once per page load (per key); does nothing without consent. */
  const fireOnce = useCallback((name: EventName, key?: string) => { void controllers.once.fire(name, key); }, [controllers]);
  return { prefs, ready, busy, analyticsMessage, crashReportsMessage, pushMessage, setAnalytics, setCrashReports, setPush, signOut, fireOnce };
}
