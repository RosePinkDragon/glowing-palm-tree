import { initializeApp, getApps, type FirebaseOptions } from '@firebase/app';
import { isSupported as analyticsSupported } from '@firebase/analytics';
import { getMessaging, getToken, deleteToken, isSupported as messagingSupported, onMessage, type Messaging } from '@firebase/messaging';
import { scrubEvent, setErrorReporter } from './index.ts';
import type { AnalyticsPort, MessagingPort, MonitoringPort, TokenResult } from './index';

export type WebConfig = FirebaseOptions & { apiKey: string; projectId: string; appId: string; messagingSenderId: string; measurementId?: string };
function configured(config: Partial<WebConfig>): config is WebConfig {
  return !!(config.apiKey && config.projectId && config.appId && config.messagingSenderId);
}
function appFor(config: WebConfig) {
  // An app is scoped to its public Firebase project; never silently reuse a different project.
  const name = `market-${config.appId}`;
  return getApps().find(app => app.name === name) ?? initializeApp(config, name);
}
function clearAnalyticsCookies() {
  if (typeof document === 'undefined' || typeof location === 'undefined') return;
  const host = location.hostname.split('.');
  for (const item of document.cookie.split(';')) {
    const name = item.trim().split('=')[0];
    if (!/^_ga(?:_|$)/.test(name)) continue;
    document.cookie = `${name}=; Max-Age=0; path=/; SameSite=Lax`;
    for (let i = 0; i < host.length - 1; i++) document.cookie = `${name}=; Max-Age=0; path=/; domain=${host.slice(i).join('.')}; SameSite=Lax`;
  }
}
function fetchGoogleTag(measurementId: string, signal: AbortSignal): Promise<Blob> {
  const worker = new Worker('/google-tag-loader.js');
  return new Promise<Blob>((resolve, reject) => {
    const unavailable = () => reject(new Error('Google Analytics could not be loaded.'));
    worker.onmessage = ({ data }) => data instanceof Blob ? resolve(data) : unavailable();
    worker.onerror = unavailable;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    worker.postMessage(measurementId);
  }).finally(() => worker.terminate());
}
/** Set this attestation only after verifying the GA4 stream in the Firebase/Google Analytics console. */
export function createWebAnalytics(config: Partial<WebConfig>, policy?: { enhancedMeasurementDisabled?: boolean }): AnalyticsPort {
  let startup: { controller: AbortController; ready: Promise<void> } | undefined;
  let loaded = false;
  let active = false;
  const tag = typeof window === 'undefined' ? undefined : window as unknown as Record<string, unknown> & { dataLayer?: IArguments[] };
  function gtag(..._args: unknown[]) { if (tag) (tag.dataLayer ??= []).push(arguments); }
  // Disable the verified measurement ID synchronously, including during tag startup.
  const setDisabled = (disabled: boolean) => {
    if (tag && config.measurementId) tag[`ga-disable-${config.measurementId}`] = disabled;
  };

  async function start(measurementId: string, signal: AbortSignal) {
    if (!tag || !(await analyticsSupported())) throw new Error('Google Analytics is unsupported in this browser.');
    signal.throwIfAborted();
    // The tag retries diagnostics by appending the current URL to its script URL.
    // Fetch the loader without a referrer and give it a local script URL for that retry.
    const blob = await fetchGoogleTag(measurementId, signal);
    signal.throwIfAborted();
    const script = document.createElement('script');
    const source = URL.createObjectURL(blob);
    try {
      tag.gtag = gtag;
      gtag('js', new Date());
      gtag('config', measurementId, { send_page_view: false, page_location: `${location.origin}/`, page_referrer: '', page_title: 'App', allow_google_signals: false, allow_ad_personalization_signals: false });
      setDisabled(false);
      await new Promise<void>((resolve, reject) => {
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Google Analytics could not be started.'));
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        script.src = source;
        document.head.append(script);
      });
      signal.throwIfAborted();
      loaded = true;
      active = true;
    } finally {
      script.onload = script.onerror = null;
      script.remove();
      URL.revokeObjectURL(source);
    }
  }

  return {
    async enable() {
      if (policy?.enhancedMeasurementDisabled !== true) throw new Error('Google Analytics is unavailable until Enhanced Measurement is disabled in the GA4 stream and explicitly verified.');
      if (!configured(config) || !config.measurementId) throw new Error('Google Analytics is not configured.');
      if (loaded) { setDisabled(false); active = true; return; }
      if (startup) return startup.ready;
      const controller = new AbortController();
      const ready = start(config.measurementId, controller.signal).catch(error => {
        if (controller.signal.aborted) return;
        setDisabled(true);
        if (tag?.dataLayer) tag.dataLayer.length = 0;
        throw error;
      }).finally(() => {
        if (startup?.controller === controller) startup = undefined;
      });
      startup = { controller, ready };
      return ready;
    },
    async disable() {
      active = false;
      setDisabled(true);
      if (startup) {
        startup.controller.abort();
        startup = undefined;
        if (!loaded && tag?.dataLayer) tag.dataLayer.length = 0;
      }
      clearAnalyticsCookies();
    },
    send(name, { brand, audience }) { if (active) gtag('event', name, { brand, audience, send_to: config.measurementId }); }
  };
}

type SentryInit = Parameters<typeof import('@sentry/browser').init>[0];
type SentryTransport = Pick<typeof import('@sentry/browser'), 'makeFetchTransport' | 'SDK_VERSION'>;
/** Errors only. Sentry 11 replaced `sendDefaultPii` with `dataCollection`; everything personal is switched off here, and nothing for replay or tracing is configured. */
export function webSentryOptions(options: { dsn?: string; environment?: string; release?: string }, sdk: SentryTransport, isActive: () => boolean = () => true): NonNullable<SentryInit> {
  type Event = Parameters<NonNullable<NonNullable<SentryInit>['beforeSend']>>[0];
  const approved = new WeakMap<object, Event>();
  return {
    dsn: options.dsn,
    environment: options.environment || undefined,
    release: options.release || undefined,
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    sendClientReports: false,
    maxBreadcrumbs: 0,
    integrations: defaults => defaults.filter(integration => ['GlobalHandlers', 'EventFilters'].includes(integration.name)),
    beforeSend(event, hint) {
      if (!isActive()) return null;
      const report = scrubEvent(event as never, hint.originalException, options.release) as Event;
      // Sentry adds envelope metadata and SDK fields after beforeSend. Keep a separate payload.
      approved.set(report, { ...report });
      return report;
    },
    transport(transportOptions) {
      const transport = sdk.makeFetchTransport({ ...transportOptions, fetchOptions: { credentials: 'omit', referrerPolicy: 'no-referrer' } });
      return {
        flush: timeout => transport.flush(timeout),
        async send([, items]) {
          const item = items.find(([header]) => header.type === 'event');
          const payload = item?.[1];
          const report = payload && typeof payload === 'object' ? approved.get(payload) : undefined;
          if (!isActive() || !report?.event_id) return {};
          approved.delete(payload as object);
          // Preserve Sentry's fixed receiver-side privacy directive after dropping SDK-added metadata.
          const now = new Date();
          const payloadForIngest = {
            ...report, timestamp: now.getTime() / 1000, platform: 'javascript',
            sdk: { name: 'sentry.javascript.browser', version: sdk.SDK_VERSION, settings: { infer_ip: 'never' as const } },
          };
          return transport.send([{ event_id: report.event_id, sent_at: now.toISOString() }, [[{ type: 'event' }, payloadForIngest]]]);
        },
      };
    },
  };
}
/** Sentry for web, loaded with a dynamic import only after consent and only when a DSN is configured. Withdrawal closes the client. */
export function createWebErrorReporting(options: { dsn?: string; environment?: string; release?: string }): MonitoringPort {
  let sentry: typeof import('@sentry/browser') | undefined;
  let active = false;
  let version = 0;
  return {
    async enable() {
      const current = ++version;
      if (!options.dsn) throw new Error('Error reports are not configured.');
      sentry ??= await import('@sentry/browser');
      if (current !== version) return;
      const sdk = sentry;
      active = true;
      sdk.init(webSentryOptions(options, sdk, () => active && current === version));
      setErrorReporter(error => { sdk.captureException(error); });
    },
    async disable() {
      version++;
      setErrorReporter(undefined);
      active = false;
      // Not close(0): the SDK treats a falsy timeout as "wait until everything is sent". 1 ms stops the client without a send window.
      if (sentry) await sentry.close(1);
    }
  };
}

/** workerUrl and scope must both be same-origin, and worker must live within scope. */
export function createWebMessaging(config: Partial<WebConfig>, options: { vapidKey?: string; workerUrl: string; scope: string }): MessagingPort {
  let messaging: Messaging | undefined;
  let unsubscribe: (() => void) | undefined;
  let listener: (() => void) | undefined;
  return {
    requestToken(): Promise<TokenResult> { return token(true); },
    resumeToken(): Promise<TokenResult> { return token(false); },
    async deleteToken() { unsubscribe?.(); unsubscribe = undefined; if (messaging) await deleteToken(messaging); },
    onHint(refresh) {
      listener = refresh;
      if (messaging) { unsubscribe?.(); unsubscribe = onMessage(messaging, () => listener?.()); }
      return () => { if (listener === refresh) { unsubscribe?.(); unsubscribe = undefined; listener = undefined; } };
    }
  };
  function token(prompt: boolean): Promise<TokenResult> {
      if (!configured(config) || !options.vapidKey) return Promise.resolve({ status: 'unconfigured', reason: 'Firebase messaging or the public VAPID key is not configured.' });
      if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) return Promise.resolve({ status: 'unsupported', reason: 'This browser does not support web notifications.' });
      let worker: URL;
      let scope: URL;
      try {
        worker = new URL(options.workerUrl, location.href);
        scope = new URL(options.scope, location.href);
        if (worker.origin !== location.origin || scope.origin !== location.origin || !scope.pathname.endsWith('/') || !worker.pathname.startsWith(scope.pathname)) throw new Error();
      } catch { return Promise.resolve({ status: 'error', reason: 'The notification worker and its scope must be on this app origin and path.' }); }
      // Request immediately inside the caller's click handler, before any async SDK work.
      const permission = prompt ? Notification.requestPermission() : Promise.resolve(Notification.permission);
      return (async (): Promise<TokenResult> => {
        try {
          if (await permission !== 'granted') return { status: 'denied', reason: 'Notification permission was not granted.' };
          if (!(await messagingSupported())) return { status: 'unsupported', reason: 'Firebase messaging is unsupported in this browser.' };
          for (const key of ['apiKey', 'projectId', 'appId', 'messagingSenderId'] as const) worker.searchParams.set(key, config[key]);
          const registration = await navigator.serviceWorker.register(worker.href, { scope: scope.pathname });
          messaging = getMessaging(appFor(config));
          const token = await getToken(messaging, { vapidKey: options.vapidKey, serviceWorkerRegistration: registration });
          if (!token) return { status: 'error', reason: 'Firebase did not return a notification token.' };
          if (listener) { unsubscribe?.(); unsubscribe = onMessage(messaging, () => listener?.()); }
          return { status: 'ready', token };
        } catch { return { status: 'error', reason: 'Could not initialize notifications. Check the browser and Firebase configuration.' }; }
      })();
    }
}
