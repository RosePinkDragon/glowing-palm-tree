import type { ActiveDishOffer } from '@market/services';
import { msUntilDishOfferEdge, type DishSpecial } from './dish-offer-model.ts';

/** The pure decisions behind useDishOffers (#182 slice D3a-1b): when to ask the server again, which answer to keep, and when the next price edge is. */
export const REFRESH_INTERVAL_MS = 5 * 60_000;
/** Visibility, focus, app-active and online events can arrive in bursts: at most one request from them per this long. */
export const TRIGGER_GAP_MS = 30_000;
/** setTimeout stores its delay in 32 bits: anything longer fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export type RefreshTrigger = 'mount' | 'menu' | 'interval' | 'visible' | 'focus' | 'active' | 'online';

/**
 * Should this trigger start a request now?
 * - A new mount or a new menu always asks (and supersedes any request still running: its answer is ignored).
 * - The 5-minute timer asks unless a request is running or the tab is hidden (being shown again asks).
 * - Visibility, focus, active and online ask unless a request is running or one started less than 30 s ago.
 * A clock that moved backwards (negative gap) never blocks a request for long.
 */
export function shouldStartRefresh(input: { trigger: RefreshTrigger; now: number; lastStartedAt: number | null; inFlight: boolean; hidden?: boolean }): boolean {
  const { trigger, now, lastStartedAt, inFlight, hidden = false } = input;
  if (trigger === 'mount' || trigger === 'menu') return true;
  if (inFlight) return false;
  if (trigger === 'interval') return !hidden;
  if (lastStartedAt === null) return true;
  const gap = now - lastStartedAt;
  return gap < 0 || gap >= TRIGGER_GAP_MS;
}

/** An answer counts only if no newer request or reset has happened since it was asked (stale, out of order, unmounted, menu changed). */
export function isCurrentResponse(requestSeq: number, latestSeq: number): boolean {
  return requestSeq === latestSeq;
}

/**
 * How long until a special could appear or disappear without any new data: the next offer window edge or end, capped for setTimeout.
 * null when there are no offers (nothing to wait for).
 */
export function edgeTimerDelay(offers: readonly ActiveDishOffer[], now: Date): number | null {
  if (!offers.length || !Number.isFinite(now.getTime())) return null;
  const delay = msUntilDishOfferEdge(offers, now);
  return Math.min(Math.max(delay, 1), MAX_TIMER_MS);
}

/** True when the customer already has an order that the server counts for "first order only": any order here that is not cancelled. */
export function hasNonCancelledOrder(orders: readonly { status: string }[]): boolean {
  return orders.some(order => order.status !== 'cancelled');
}

/** Drops first-order-only specials for a customer who has already ordered. Unknown (no order list yet, signed out) keeps them: the server decides at checkout. */
export function visibleSpecials(specials: ReadonlyMap<string, DishSpecial>, hasOrdered: boolean): ReadonlyMap<string, DishSpecial> {
  if (!hasOrdered) return specials;
  let hidden = false;
  const kept = new Map<string, DishSpecial>();
  for (const [id, special] of specials) {
    if (special.firstOrderOnly) hidden = true; else kept.set(id, special);
  }
  return hidden ? kept : specials;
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
