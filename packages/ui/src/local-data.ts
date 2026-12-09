import type { BusinessSlug } from '@market/core';
import { cartKey } from './cart-state.ts';
import { attemptKey, readAttempt } from './checkout-state.ts';
import { leaveRequestKey } from './leave-model.ts';
import { preferenceKeys } from './preferences-model.ts';
import { ownNameKey } from './recipient-model.ts';

/**
 * The one list of what this app keeps on a phone (#247). Sign-out, Leave restaurant and Delete account all clear through it, so there is no
 * second or third list to forget. A key that is not registered here fails local-data.test.ts: add the entry (and say when it is cleared)
 * in the same change that adds the key.
 */
export type LocalDataEvent = 'sign-out' | 'leave' | 'delete';
export interface LocalDataKind {
  id: string;
  /** Every key of this kind starts with this text (checked against the key builders and the source by the unit test). */
  prefix: string;
  /** Personal data (or a record tied to one account). Anything not personal is a flag that may stay. */
  personal: boolean;
  /** One per restaurant on the device, not per account: when another account is signed in, a delete leaves it alone. */
  deviceWide: boolean;
  /** The events that remove it. Consent survives a sign-out (owner decision, 9 Dec); Leave and Delete clear it. */
  clearedOn: readonly LocalDataEvent[];
  /** The one source file that builds these keys (the guard test holds every `market:` literal to it). */
  source: string;
  keys(slug: BusinessSlug, userId: string): string[];
}
const all: readonly LocalDataEvent[] = ['sign-out', 'leave', 'delete'];

export const lastUserKey = (slug: BusinessSlug) => `market:last-user:${slug}`;

export const localDataKinds: readonly LocalDataKind[] = [
  { id: 'cart', source: 'packages/ui/src/cart-state.ts', prefix: 'market:cart:', personal: true, deviceWide: true, clearedOn: all, keys: slug => [cartKey(slug)] },
  { id: 'checkout-attempt', source: 'packages/ui/src/checkout-state.ts', prefix: 'market:checkout:', personal: true, deviceWide: true, clearedOn: all, keys: slug => [attemptKey(slug)] },
  { id: 'own-name', source: 'packages/ui/src/recipient-model.ts', prefix: 'market:own-name:', personal: true, deviceWide: false, clearedOn: all, keys: (_slug, userId) => [ownNameKey(userId)] },
  /** Leave removes it itself, last: a failed leave replays the same request ID. */
  { id: 'leave-request', source: 'packages/ui/src/leave-model.ts', prefix: 'market:leave:', personal: true, deviceWide: false, clearedOn: ['sign-out', 'delete'], keys: (slug, userId) => [leaveRequestKey(slug, userId)] },
  { id: 'consent-preferences', source: 'packages/ui/src/preferences-model.ts', prefix: 'market:preferences:', personal: true, deviceWide: false, clearedOn: ['leave', 'delete'], keys: (slug, userId) => preferenceKeys(slug, 'customer', userId) },
  /** Who was last signed in on this device: when a different account signs in (the login expired, so nothing was cleaned), the previous account's data goes first. */
  { id: 'last-user', source: 'packages/ui/src/local-data.ts', prefix: 'market:last-user:', personal: true, deviceWide: true, clearedOn: all, keys: slug => [lastUserKey(slug)] },
  { id: 'welcome-flag', source: 'packages/ui/src/CustomerBrand.tsx', prefix: 'market:welcome:', personal: false, deviceWide: false, clearedOn: [], keys: () => [] },
];
/**
 * Literals that look like storage keys but are not written by a registered kind, exactly as they appear in the source (the scan stops at the first quote):
 * the auth session key (removed by `signOut({ scope: 'local' })`) and the service-worker message type, which is not storage.
 */
export const allowedOtherLiterals: Readonly<Record<string, readonly string[]>> = {
  'packages/services/src/index.ts': ['market:${encodeURIComponent(url.replace(/\\/+$/, '],
  'packages/ui/src/CustomerNavigation.tsx': ['market:notification-tap'],
  'packages/notifications/src/worker-routing.ts': ['market:notification-tap'],
};

export type LocalDataScope =
  | { kind: 'sign-out'; slug: BusinessSlug; userId: string | null }
  | { kind: 'leave'; slug: BusinessSlug; userId: string }
  | { kind: 'delete'; slugs: readonly BusinessSlug[]; userId: string; currentUserId: string | null };

/** The keys a scope removes. A delete leaves the device-wide keys alone when a different account has signed in since. */
export function keysFor(scope: LocalDataScope): string[] {
  const slugs = scope.kind === 'delete' ? scope.slugs : [scope.slug];
  const keepDeviceWide = scope.kind === 'delete' && scope.currentUserId !== null && scope.currentUserId !== scope.userId;
  const keys: string[] = [];
  for (const kind of localDataKinds) {
    if (!kind.clearedOn.includes(scope.kind) || (keepDeviceWide && kind.deviceWide)) continue;
    for (const slug of slugs) {
      if (kind.deviceWide) keys.push(...kind.keys(slug, ''));
      else if (scope.userId !== null) keys.push(...kind.keys(slug, scope.userId));
    }
  }
  return [...new Set(keys)];
}

export interface LocalDataStorage { removeItem(key: string): Promise<void> }
/** Removes this phone's saved data for the scope. A key that cannot be removed (blocked or full storage) never stops the rest; the failures are returned. */
export async function clearLocalUserData(storage: LocalDataStorage, scope: LocalDataScope): Promise<string[]> {
  const failed: string[] = [];
  for (const key of keysFor(scope)) { try { await storage.removeItem(key); } catch { failed.push(key); } }
  return failed;
}

export interface ReadWriteStorage extends LocalDataStorage { getItem(key: string): Promise<string | null> }
const ownerOf = (raw: string | null, field: 'ownerId' | 'userId'): string | null | undefined => { try { const value = JSON.parse(raw ?? 'null'); return value && typeof value === 'object' ? (value[field] ?? null) : undefined; } catch { return undefined; } };
/**
 * A different account has signed in after a login expiry: clear the previous account's personal data (sign-out scope, consent kept). The device-wide cart and
 * attempt are removed only when they still belong to the previous account, so a run that is torn down and repeated later, or a new account that has already
 * started a cart or an order, never loses its own. Run this BEFORE recording the new account as the last one: a failure then leaves it to be retried.
 */
export async function clearPreviousAccount(storage: ReadWriteStorage, slug: BusinessSlug, previousUserId: string, currentUserId: string): Promise<string[]> {
  const keep = new Set<string>();
  const cart = cartKey(slug), attempt = attemptKey(slug);
  try { const owner = ownerOf(await storage.getItem(cart), 'ownerId'); if (owner === currentUserId || owner === null) keep.add(cart); } catch { keep.add(cart); }
  try { if (ownerOf(await storage.getItem(attempt), 'userId') === currentUserId) keep.add(attempt); } catch { keep.add(attempt); }
  const failed: string[] = [];
  for (const key of keysFor({ kind: 'sign-out', slug, userId: previousUserId })) {
    if (keep.has(key)) continue;
    try { await storage.removeItem(key); } catch { failed.push(key); }
  }
  return failed;
}

// #247: before sign-out or leave, an order attempt that was not confirmed is looked up on the server, read-only. Nothing is ever placed here.
/** The owner-approved offline wording (1 Dec). It is the whole question: the dialog has no separate body. */
export const signOutAnywayCopy = {
  title: 'An order you just placed may still be processing. Sign out anyway?',
  stay: 'Stay signed in',
  signOut: 'Sign out',
} as const;
/** Owner-approved (9 Dec). */
export const leaveWhileProcessingCopy = 'An order you just placed may still be processing. You can leave this restaurant once it is confirmed. Check Your orders, then try again.';

/**
 * 'none': nothing to look up (no attempt, a corrupt one that was cleared, or another account's). 'cleared': the server answered and the attempt is gone.
 * 'active': (only when blocking) the server has the order and it is still in progress; the attempt is kept. 'unverified': the lookup or the clearing failed.
 */
export type AttemptCheckResult = 'none' | 'cleared' | 'active' | 'unverified';
export interface AttemptCheck {
  businessId: BusinessSlug;
  /** The signed-in customer. */
  userId: string | null;
  read(): Promise<string | null>;
  /** A read-only query of this customer's own orders by the attempt's idempotency key. */
  find(idempotencyKey: string): Promise<{ id: string; active: boolean } | null>;
  clear(): Promise<void>;
  /** Leave: an order still in progress blocks. Sign-out: any order the server has is enough (it shows in Your orders after signing in). */
  blockWhenActive: boolean;
}
export async function checkAttempt(check: AttemptCheck): Promise<AttemptCheckResult> {
  let raw: string | null;
  try { raw = await check.read(); } catch { return 'unverified'; }
  if (raw === null) return 'none';
  let saved: ReturnType<typeof readAttempt>;
  // A corrupt record can never be recovered and must not trap the customer: it is dropped.
  try { saved = readAttempt(raw, check.businessId); } catch { await check.clear().catch(() => {}); return 'none'; }
  if (!saved) return 'none';
  // Another account's attempt is not this customer's to resolve and never blocks them; the registry clears or keeps it by its own rules.
  if (saved.userId !== check.userId) return 'none';
  let found: Awaited<ReturnType<AttemptCheck['find']>>;
  try { found = await check.find(saved.idempotencyKey); } catch { return 'unverified'; }
  if (found?.active && check.blockWhenActive) return 'active';
  try { await check.clear(); } catch { return 'unverified'; }
  return 'cleared';
}
