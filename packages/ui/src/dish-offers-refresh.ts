import type { ActiveDishOffer } from '@market/services';
import type { DishSpecial } from './dish-offer-model';

/** The pure decisions behind useDishOffers (#182 slice D3a-1b): when to ask the server again, which answer to keep, and when the next price edge is. */
export const REFRESH_INTERVAL_MS = 5 * 60_000;
/** Visibility, focus, app-active and online events can arrive in bursts: at most one request from them per this long. */
export const TRIGGER_GAP_MS = 30_000;
/** setTimeout stores its delay in 32 bits: anything longer fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export type RefreshTrigger = 'menu' | 'interval' | 'visible' | 'focus' | 'active' | 'online';

/**
 * Should this trigger start a request now?
 * - A new menu (the first load included) always asks (and supersedes any request still running: its answer is ignored).
 * - The 5-minute timer asks unless a request is running or the tab is hidden (being shown again asks).
 * - Visibility, focus, active and online ask unless a request is running or one started less than 30 s ago.
 * A clock that was set back by more than the gap does not block a request until it catches up; a few milliseconds of jitter does.
 */
export function shouldStartRefresh(input: { trigger: RefreshTrigger; now: number; lastStartedAt: number | null; inFlight: boolean; hidden?: boolean }): boolean {
  const { trigger, now, lastStartedAt, inFlight, hidden = false } = input;
  if (trigger === 'menu') return true;
  if (inFlight) return false;
  if (trigger === 'interval') return !hidden;
  if (lastStartedAt === null) return true;
  const gap = now - lastStartedAt;
  return gap >= TRIGGER_GAP_MS || gap < -TRIGGER_GAP_MS;
}

/** An answer counts only if no newer request or reset has happened since it was asked (stale, out of order, unmounted, menu changed). */
export function isCurrentResponse(requestSeq: number, latestSeq: number): boolean {
  return requestSeq === latestSeq;
}

/**
 * The timer for the next window edge or offer end, from `msUntilDishOfferEdge`. null when there is nothing to wait for (that function answers with the
 * 2^31-1 ms cap when no edge exists, and a timer that long is no use): no timer is armed then. Never below 1 ms.
 */
export function timerDelayFromEdge(msUntilEdge: number): number | null {
  if (!Number.isFinite(msUntilEdge) || msUntilEdge >= MAX_TIMER_MS) return null;
  return Math.max(msUntilEdge, 1);
}

/** True when the customer already has an order that the server counts for "first order only": any order here that is not cancelled. */
export function hasNonCancelledOrder(orders: readonly { status: string }[]): boolean {
  return orders.some(order => order.status !== 'cancelled');
}

/**
 * The offers to choose a price from. A customer who has already ordered cannot use a first-order-only offer, so those are removed BEFORE the best price
 * per dish is chosen (otherwise a cheaper first-order offer would hide a dish that an everyday offer still discounts).
 * Unknown (signed out, orders not loaded yet) keeps them all: the server decides at checkout.
 */
export function offersForCustomer(offers: readonly ActiveDishOffer[], hasOrdered: boolean): readonly ActiveDishOffer[] {
  return hasOrdered ? offers.filter(offer => !offer.firstOrderOnly) : offers;
}

/** Same specials (so the previous Map object can be reused and the menu does not re-render for nothing). */
export function sameSpecials(a: ReadonlyMap<string, DishSpecial>, b: ReadonlyMap<string, DishSpecial>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [id, x] of a) {
    const y = b.get(id);
    if (!y || x.specialPricePaise !== y.specialPricePaise || x.offerId !== y.offerId || x.offerName !== y.offerName || x.firstOrderOnly !== y.firstOrderOnly || x.endsAtISO !== y.endsAtISO) return false;
  }
  return true;
}

/** What a listing request depends on: the dishes and their prices. Same key, same answer, so no new request. */
export function menuPriceKey(menu: readonly { id: string; pricePaise: number }[]): string {
  return JSON.stringify(menu.map(item => [item.id, item.pricePaise]));
}
