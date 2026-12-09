import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { BusinessSlug } from '@market/core';
import { MarketButton } from './components';
import { AccessiblePanel, capturePanelFocus, restorePanelFocus } from './AccessiblePanel';
import { attemptKey, readAttempt, sameIdentity, type CheckoutAttempt } from './checkout-state';
import { checkAttempt, clearLocalUserData, clearPreviousAccount, lastUserKey, signOutAnywayCopy, type AttemptCheckResult } from './local-data';
import type { useMarket } from './useMarket';

type Market = ReturnType<typeof useMarket>;
const stayId = 'signout-stay';

/**
 * Looks an unconfirmed order attempt up on the server (read-only: nothing is ever placed here) and clears it once the answer is in.
 * Shared by sign-out (any order found is enough) and Leave (an order still in progress blocks).
 */
export function useAttemptCheck(market: Market, businessId: BusinessSlug) {
  return useCallback((userId: string | null, blockWhenActive: boolean): Promise<AttemptCheckResult> => checkAttempt({
    businessId, userId, blockWhenActive,
    read: () => AsyncStorage.getItem(attemptKey(businessId)),
    find: key => market.services.findOrderByAttempt(key),
    clear: async () => { await AsyncStorage.removeItem(attemptKey(businessId)); market.setAttempt(null); },
  }), [market, businessId]);
}

/**
 * The login expired (nothing was cleaned, so the same person can continue), then a DIFFERENT account signed in: the previous account's personal
 * data goes first, by the sign-out rules (each account keeps its own consent). The last signed-in account is remembered per restaurant.
 */
export function useAccountSwitchCleanup(userId: string | null, authReady: boolean, businessId: BusinessSlug, showAttempt: (attempt: CheckoutAttempt | null) => void) {
  useEffect(() => {
    if (!authReady || !userId) return;
    let active = true;
    void (async () => {
      try {
        const previous = await AsyncStorage.getItem(lastUserKey(businessId));
        if (!active) return;
        if (previous && previous !== userId) {
          const failed = await clearPreviousAccount(AsyncStorage, businessId, previous, userId);
          // The screen holds the attempt it read at start-up (storage events only reach other tabs), so show what is left, not the previous account's order card.
          if (active) showAttempt(readAttempt(await AsyncStorage.getItem(attemptKey(businessId)), businessId));
          if (failed.length) return; // retried at the next sign-in
        }
        if (active && previous !== userId) await AsyncStorage.setItem(lastUserKey(businessId), userId);
      } catch { /* a blocked storage must never stop signing in; the next sign-in tries again */ }
    })();
    return () => { active = false; };
  }, [userId, authReady, businessId, showAttempt]);
}

/**
 * Customer sign-out (#247): nothing personal stays on the phone afterwards. An order attempt that was not confirmed is looked up on the server first (read-only; an order is never placed
 * here); if that cannot be done (offline) the customer is asked, with "Stay signed in" focused. Then the session ends and the registry clears
 * the rest (consent is the one record kept). `endSession` ends the session and resets the cart draft; `signOut` is the one for screens to call.
 */
export function useSignOut({ market, businessId, resetCart, endSession }: { market: Market; businessId: BusinessSlug; resetCart: () => Promise<void>; endSession: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const answer = useRef<((go: boolean) => void) | null>(null), trigger = useRef<HTMLElement | null>(null);
  const check = useAttemptCheck(market, businessId);
  const ask = () => new Promise<boolean>(done => { trigger.current = capturePanelFocus(); answer.current = done; setAsking(true); });
  const finish = useCallback((go: boolean) => {
    const done = answer.current; answer.current = null; setAsking(false);
    if (!go) restorePanelFocus(trigger.current);
    done?.(go);
  }, []);
  useEffect(() => () => { answer.current?.(false); answer.current = null; }, []);
  const signOut = useCallback(async () => {
    if (answer.current) return;
    const started = market.identity.current, userId = started.userId;
    if (userId && await check(userId, false) === 'unverified' && !(await ask())) return;
    if (!sameIdentity(started, market.identity.current)) return;
    // The local session is removed before the server is told (so offline it still ends), but the revoke can then fail and throw. If the session is
    // gone, the customer is signed out and the phone must be cleared all the same; only a session that is still there makes this a failed sign-out.
    try { await endSession(); }
    catch (error) { if (await market.services.auth.session().catch(() => 'unknown')) throw error; }
    // The cart draft was reset by endSession, but its write may land after the session ends: settle it, then remove every personal key.
    await resetCart().catch(() => {});
    await clearLocalUserData(AsyncStorage, { kind: 'sign-out', slug: businessId, userId });
  }, [market, check, endSession, resetCart, businessId]);
  return { signOut, confirm: asking ? <SignOutConfirm onStay={() => finish(false)} onSignOut={() => finish(true)} /> : null as ReactElement | null };
}

/** "Stay signed in" is the safe default: it takes focus first, and Escape and the Android back button also choose it. */
function SignOutConfirm({ onStay, onSignOut }: { onStay: () => void; onSignOut: () => void }) {
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const take = () => document.getElementById(stayId)?.focus();
    const strayed = () => { const active = document.activeElement; return !active || active === document.body || active.getAttribute('role') === 'heading'; };
    take();
    const frame = requestAnimationFrame(() => { if (strayed()) take(); });
    const later = [250, 700].map(delay => setTimeout(() => { if (strayed()) take(); }, delay));
    return () => { cancelAnimationFrame(frame); later.forEach(clearTimeout); };
  }, []);
  return <AccessiblePanel title={signOutAnywayCopy.title} initialFocusId={stayId} onClose={onStay}>
    <MarketButton nativeID={stayId} label={signOutAnywayCopy.stay} onPress={onStay} />
    <MarketButton label={signOutAnywayCopy.signOut} variant="secondary" onPress={onSignOut} />
  </AccessiblePanel>;
}
