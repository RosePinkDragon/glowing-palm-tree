import { diagnosticCode, errorTemplates } from '@market/core';

/** The only permitted event names and dimensions. Never accept caller-provided text. */
export type EventName = 'app_open' | 'menu_view' | 'ordering_started' | 'order_completed' | 'notifications_enabled';
export type Brand = 'ammu_sammu' | 'kokani_dine_inn';
export type Audience = 'customer' | 'admin';
export type AnalyticsContext = { brand: Brand; audience: Audience };
export interface AnalyticsPort {
  enable(): Promise<void>;
  disable(): Promise<void>;
  send(name: EventName, context: AnalyticsContext): void;
}
const events = new Set<string>(['app_open', 'menu_view', 'ordering_started', 'order_completed', 'notifications_enabled']);
const brands = new Set<string>(['ammu_sammu', 'kokani_dine_inn']);
const audiences = new Set<string>(['customer', 'admin']);

/** Only opted-in callers can initialize or send. Withdrawal starts immediately. */
export function createAnalytics(port: AnalyticsPort, context: AnalyticsContext) {
  if (!brands.has(context.brand) || !audiences.has(context.audience)) throw new Error('Invalid analytics context');
  // Copy only allowlisted dimensions: extra properties from untyped callers are discarded.
  const safeContext = { brand: context.brand, audience: context.audience };
  let consent = false;
  let version = 0;
  let queue = Promise.resolve();
  return {
    setConsent(granted: boolean): Promise<void> {
      consent = granted === true;
      const current = ++version;
      if (!consent) {
        const stopping = (async () => port.disable())();
        queue = Promise.all([queue.catch(() => {}), stopping]).then(() => {});
        return queue;
      }
      queue = queue.catch(() => {}).then(async () => {
        if (consent && current === version) {
          await port.enable();
          if (!consent || current !== version) await port.disable();
        }
      });
      return queue;
    },
    async track(name: EventName): Promise<boolean> {
      if (!consent || !events.has(name)) return false;
      const current = version;
      await queue;
      if (!consent || current !== version) return false;
      port.send(name, safeContext);
      return true;
    }
  };
}

export interface MonitoringPort {
  /** Loads and starts the SDK. Must not be called before consent. */
  enable(): Promise<void>;
  /** Stops collection. */
  disable(): Promise<void>;
}

/** Error reports (Sentry). The reporter is installed only while consent is on; reportError does nothing otherwise. */
let reporter: ((error: unknown) => void) | undefined;
export function setErrorReporter(next: ((error: unknown) => void) | undefined) { reporter = next; }
export function reportError(error: unknown) { try { reporter?.(error); } catch { /* reporting must never break the screen */ } }

// Text redaction order matters: URLs first, then emails, phones, then codes.
// Every pattern is bounded or anchored to a token start so a long string cannot cause quadratic work.
const urlLikeHead = /^[("']*\/|(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\//i;
const emailLike = /[A-Z0-9._%+-]{1,64}@[A-Z0-9-]{1,63}(?:\.[A-Z0-9-]{1,63}){1,8}/gi;
// Digits glued to letters or other digits are hashes, ids or versions, not codes or phone numbers.
const indianPhone = /(?<![0-9A-Za-z])(?:\+\s?91[\s-]?|91[\s-]?|0)?\d{5}[\s-]?\d{5}(?![0-9A-Za-z])/g;
const codeLike = /(?<![0-9A-Za-z])\d{4,8}(?![0-9A-Za-z])/g;
/**
 * Removes the query string and fragment from any scheme:// URL and from /paths, whole or embedded in text. Touches nothing else.
 * Works token by token (split on whitespace) so cost stays linear in the length of the input.
 */
export function stripUrlQuery(value: string): string {
  return value.replace(/\S+/g, token => {
    const at = token.search(/[?#]/);
    if (at < 0 || !urlLikeHead.test(token.slice(0, at))) return token;
    return token.slice(0, at) + token.slice(at).replace(/[?#][^"'<>)]*/g, '');
  });
}
/** Removes query strings and fragments from URLs, and redacts emails, Indian phone numbers (10 digits, +91 forms) and standalone 4 to 8 digit codes. */
export function scrubText(value: string): string {
  return stripUrlQuery(value).replace(emailLike, '[email]').replace(indianPhone, '[phone]').replace(codeLike, '[code]');
}
/** Minimal shape of a Sentry event. Keep the event allowlist independent of SDK types. */
type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => value !== null && typeof value === 'object' && !Array.isArray(value);
const redactedError = 'Error details removed';
const exceptionTypes = new Set([
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError', 'DOMException', 'AbortError',
  'ServiceError', 'OfferError', 'OtpError', 'DomainValidationError', 'OpeningHoursValidationError', 'OutsideHoursError',
  'RestaurantSettingsValidationError', 'OfferValidationError', 'OwnerOfferError', 'PricingChangedError',
]);

// Stack strings can come from a thrown value. Preserve only generated Expo bundle paths and numeric positions.
function codeAsset(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const path = new URL(value, 'https://app.invalid').pathname;
    return path.match(/\/_expo\/static\/js\/web\/(?:index|chunk)-[\da-f]{32}\.js$/i)?.[0];
  } catch { return undefined; }
}
function scrubStacktrace(stacktrace: unknown): Loose | undefined {
  if (!isObject(stacktrace) || !Array.isArray(stacktrace.frames)) return undefined;
  const frames = stacktrace.frames.flatMap(frame => {
    if (!isObject(frame)) return [];
    const filename = codeAsset(frame.filename) ?? codeAsset(frame.abs_path);
    if (!filename) return [];
    const copy: Loose = { filename };
    if (typeof frame.lineno === 'number' && Number.isInteger(frame.lineno)) copy.lineno = frame.lineno;
    if (typeof frame.colno === 'number' && Number.isInteger(frame.colno)) copy.colno = frame.colno;
    return [copy];
  });
  return frames.length ? { frames } : undefined;
}
function scrubException(exception: unknown, message: string): Loose | undefined {
  if (!isObject(exception) || !Array.isArray(exception.values)) return undefined;
  const original = exception.values.at(-1);
  if (!isObject(original)) return undefined;
  const type = typeof original.type === 'string' && exceptionTypes.has(original.type) ? original.type : 'Error';
  const stacktrace = scrubStacktrace(original.stacktrace);
  return { values: [{ type, value: message, ...(stacktrace ? { stacktrace } : {}) }] };
}

/** The original error contributes only a registered code. Caller and server messages are discarded. */
export function scrubEvent<T extends Loose>(event: T, originalError?: unknown, release?: string): T {
  const copy: Loose = {};
  if (typeof event.event_id === 'string' && /^[a-f0-9]{32}$/i.test(event.event_id)) copy.event_id = event.event_id;
  if (release) copy.release = release;
  const code = diagnosticCode(originalError);
  const message = code ? errorTemplates[code] : redactedError;
  if (code) copy.tags = { error_code: code };
  const exception = scrubException(event.exception, message);
  if (exception) copy.exception = exception;
  else copy.message = message;
  const stacktrace = scrubStacktrace(event.stacktrace);
  if (stacktrace) copy.stacktrace = stacktrace;
  return copy as T;
}

/** Same consent rules as createAnalytics for ports that send nothing themselves. Never rejects: a monitoring fault must not block the app. */
export function createMonitoring(ports: MonitoringPort[]) {
  let consent = false;
  let version = 0;
  const queues = ports.map(() => Promise.resolve());
  return {
    setConsent(granted: boolean): Promise<void> {
      consent = granted === true;
      const current = ++version;
      ports.forEach((port, index) => {
        if (!consent) {
          const stopping = (async () => port.disable())().catch(() => {});
          queues[index] = Promise.all([queues[index], stopping]).then(() => {});
          return;
        }
        queues[index] = queues[index].then(async () => {
          try {
            if (consent && current === version) {
              await port.enable();
              if (!consent || current !== version) await port.disable();
            }
          } catch { /* unconfigured or unsupported: stay off */ }
        });
      });
      return Promise.all(queues).then(() => {});
    }
  };
}

/** Fires each event (optionally per key, such as an order id) at most once. A call that was not sent (no consent yet) may be retried. */
export function createEventOnce(track: (name: EventName) => Promise<boolean>) {
  const state = new Map<string, 'pending' | 'sent'>();
  return {
    async fire(name: EventName, key = ''): Promise<void> {
      const id = `${name}:${key}`;
      if (state.has(id)) return;
      state.set(id, 'pending');
      let sent = false;
      try { sent = await track(name); } catch { sent = false; }
      if (sent) state.set(id, 'sent'); else state.delete(id);
    }
  };
}

export type Availability = { status: 'ready' } | { status: 'unsupported' | 'unconfigured' | 'denied' | 'error'; reason: string };
export type TokenResult = { status: 'ready'; token: string } | Exclude<Availability, { status: 'ready' }>;
export interface MessagingPort {
  /** Called only from an explicit user gesture. */
  requestToken(): Promise<TokenResult>;
  /** Restore only if browser permission was already granted; never prompt. */
  resumeToken(): Promise<TokenResult>;
  deleteToken(): Promise<void>;
  onHint(refresh: () => void): () => void;
}
export interface TokenBackend {
  register(userId: string, token: string): Promise<void>;
  remove(userId: string, token: string): Promise<void>;
}

/** Backend operations must enforce authenticated ownership; do not treat userId as proof. */
export function createMessaging(port: MessagingPort, backend: TokenBackend) {
  let owned: { userId: string; token: string } | undefined;
  let queue = Promise.resolve();
  let epoch = 0;
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.catch(() => {}).then(work);
    queue = result.then(() => {}, () => {});
    return result;
  };
  async function clear() {
    if (!owned) return;
    // Retain ownership on failure so logout/rotation can be retried.
    await backend.remove(owned.userId, owned.token);
    owned = undefined;
  }
  function start(userId: string, prompt: boolean): Promise<Availability> {
    if (!userId) return Promise.resolve({ status: 'error', reason: 'Sign in before enabling notifications.' });
    const current = ++epoch;
    // Start synchronously to preserve the explicit click gesture.
    const tokenResult = prompt ? port.requestToken() : port.resumeToken();
    return run(async () => {
      const result = await tokenResult;
      if (current !== epoch) return { status: 'error', reason: 'Notification request was superseded.' };
      if (result.status !== 'ready') return result;
      if (!result.token) return { status: 'error', reason: 'No notification token was returned.' };
      if (owned && (owned.userId !== userId || owned.token !== result.token)) await clear();
      if (current !== epoch) return { status: 'error', reason: 'Notification request was superseded.' };
      // Always rebind on resume: the same user can have a new auth session.
      await backend.register(userId, result.token);
      owned = { userId, token: result.token };
      if (current !== epoch) { await clear(); return { status: 'error', reason: 'Notification request was superseded.' }; }
      return { status: 'ready' };
    });
  }
  return {
    /** Invoke directly in response to an authenticated user's notification opt-in. */
    enable(userId: string): Promise<Availability> { return start(userId, true); },
    /** Rebind an opted-in user and current auth session without requesting permission. */
    resume(userId: string): Promise<Availability> { return start(userId, false); },
    /** Immediately invalidate in-flight work before auth changes. */
    invalidate(): void { ++epoch; },
    /** Call before signing out or switching accounts, while backend authentication remains valid. */
    disable(): Promise<void> {
      ++epoch;
      // The local push token is always dropped, even when the server cannot be reached to remove it: the server row stays owned (so a later disable retries it)
      // and the dispatcher deletes a token the provider reports as UNREGISTERED on the next send.
      return run(async () => {
        let failure: unknown, failed = false;
        try { await clear(); } catch (error) { failure = error; failed = true; }
        await port.deleteToken();
        if (failed) throw failure;
      });
    },
    onHint(refresh: () => void): () => void { return port.onHint(refresh); }
  };
}

/** Native needs a development build and a verified provider integration, not Expo Go. */
export function unavailableNativeMessaging(): MessagingPort {
  return {
    async requestToken() { return { status: 'unsupported', reason: 'Native push requires a configured development build and provider integration.' }; },
    async resumeToken() { return { status: 'unsupported', reason: 'Notifications are not available on this device.' }; },
    async deleteToken() {},
    onHint() { return () => {}; }
  };
}
