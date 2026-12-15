// Pure helpers for offers in the customer cart (#182 slice C): wording, quote bookkeeping. No JSX, so tests can check them.
import { formatINRFromPaise as money, type CartLine } from '@market/core';
import type { ActiveOffer, OfferKind, OfferNudge, OfferReason, PricingTerms } from '@market/services';

type Terms = { kind: OfferKind; value: number | null; maxDiscountPaise?: number | null; minOrderPaise?: number };
/** "20% off up to Rs 100 on orders above Rs 300". Values for percent are whole percents; flat values are paise. */
export function offerDescription(o: Terms): string {
  const what = o.kind === 'percent' ? `${o.value}% off${o.maxDiscountPaise ? ` up to ${money(o.maxDiscountPaise)}` : ''}` : o.kind === 'flat' ? `${money(o.value ?? 0)} off` : 'Free delivery';
  return o.minOrderPaise ? `${what} on orders above ${money(o.minOrderPaise)}` : what;
}
/** The signed-out banner: the first active automatic offer (the server lists them oldest first), plus how many more there are. */
export function bannerText(offers: readonly ActiveOffer[]): string | null {
  if (!offers.length) return null;
  return offerDescription(offers[0]) + (offers.length > 1 ? ` (+${offers.length - 1} more)` : '');
}
/** What the cart holds of dish special prices, for coupon wording: a special-price dish is left out of every order-level offer and coupon (#182). */
export type SpecialsContext = { hasSpecial: boolean; allSpecial: boolean };
/** "Add Rs 50 more to get 20% off". With special-price dishes in the cart the server counts only the others: "Add Rs 50 more of regular-price dishes to get 20% off". */
export function nudgeText(n: OfferNudge, specials?: SpecialsContext): string {
  const prize = n.kind === 'percent' ? `${n.value}% off` : n.kind === 'flat' ? `${money(n.value ?? 0)} off` : 'free delivery';
  return `Add ${money(n.shortfallPaise)} more${specials?.hasSpecial ? ' of regular-price dishes' : ''} to get ${prize}`;
}
export const retryMinutes = (seconds: number | undefined) => Math.max(1, Math.ceil((seconds ?? 60) / 60));

type Rejection = { reason: OfferReason; shortfallPaise?: number; retryAfterSeconds?: number };
/** Friendly text for a code the server refused (entered, re-quoted or at place time). Server wording is never shown. */
export function offerErrorMessage(e: Rejection, specials?: SpecialsContext): string {
  switch (e.reason) {
    case 'not_found': case 'ended': return 'This code isn\'t valid';
    case 'used_up': return 'This offer has run out';
    case 'rate_limited': return `Too many tries. Try again in ${retryMinutes(e.retryAfterSeconds)} min`;
    case 'min_order': return e.shortfallPaise ? `Add ${money(e.shortfallPaise)} more${specials?.hasSpecial ? ' of regular-price dishes' : ''} to use this code` : 'Your order is below the minimum for this code';
    case 'first_order_only': return 'This code is only for your first order here';
    case 'per_customer_limit': return 'You\'ve already used this code';
    case 'paused': return 'This code isn\'t active right now';
    case 'not_started': return 'This code hasn\'t started yet';
    case 'outside_window': return 'This code isn\'t available at this time of day';
    case 'no_benefit': return specials?.allSpecial ? 'Special-price dishes aren\'t included in coupons, so this code wouldn\'t save anything here.' : 'This code wouldn\'t save anything on this order';
    default: return 'This code can\'t be used on this order';
  }
}
const changedReason: Record<OfferReason, string> = {
  not_found: 'that code isn\'t valid', ended: 'the offer has ended', used_up: 'the offer has run out', paused: 'the offer isn\'t active right now', not_started: 'the offer hasn\'t started yet',
  outside_window: 'the offer isn\'t available at this time of day', first_order_only: 'the offer is only for your first order here', per_customer_limit: 'you\'ve already used the offer',
  min_order: 'your order is below the offer\'s minimum', no_benefit: 'the offer wouldn\'t save anything now', rate_limited: 'too many tries', changed: 'the offer\'s terms changed',
};
/** Shown when place_order refuses because the quoted offer no longer applies. Nothing was ordered; the customer must tap Place order again. */
export function offerChangedMessage(e: Rejection, totalPaise: number | null): string {
  if (e.reason === 'rate_limited') return `Too many code tries, so we removed it. Your total is now ${totalPaise === null ? 'updated' : money(totalPaise)}. You can try a code again in ${retryMinutes(e.retryAfterSeconds)} min.`;
  return `Your offer changed: ${changedReason[e.reason] ?? changedReason.changed}. Your total is now ${totalPaise === null ? 'updated' : money(totalPaise)}. Tap Place order to confirm.`;
}

/** Everything that decides whether a quote is still about this cart (prices and fee included, so a menu refresh re-quotes). */
export function quoteSignature(lines: readonly CartLine[], feePaise: number, minPaise: number, specials?: ReadonlyMap<string, { offerId: string; specialPricePaise: number }>): string {
  const rows = lines.map(l => [l.item.id, l.quantity, l.item.pricePaise]);
  // The special prices on these lines too (dish, offer, price): a special that starts or ends re-quotes the cart. No special: exactly the old signature.
  const active = lines.flatMap(({ item }) => { const special = specials?.get(item.id); return special ? [[item.id, special.offerId, special.specialPricePaise]] : []; });
  return JSON.stringify(active.length ? [feePaise, minPaise, rows, active] : [feePaise, minPaise, rows]);
}
/** Dish discounts are bound to the exact quoted lines, so retain the full validated quote. */
export type QuotedOffer = PricingTerms | Pick<PricingTerms, 'discount_paise' | 'offer'>;
export function quotedOffer(pricing: PricingTerms | null | undefined): QuotedOffer | null {
  if (pricing?.dish_discount_paise) return pricing;
  return pricing?.offer && pricing.discount_paise ? { discount_paise: pricing.discount_paise, offer: pricing.offer } : null;
}
/**
 * What the bill shows: the order discount, the amount to pay and what the customer saved (the discount; free delivery saves the fee).
 * `subtotalPaise` is the EFFECTIVE subtotal (special prices applied). With dish special prices the quote's amounts are used and `dishSavingsPaise` is the
 * special-price saving, kept apart from the order discount: total = subtotal + delivery - discount. Without them the result has no such key, as before.
 */
export function billTotals(subtotalPaise: number, feePaise: number, offer: QuotedOffer | null): { discountPaise: number; totalPaise: number; dishSavingsPaise?: number } {
  if (offer && 'lines' in offer && offer.dish_discount_paise) {
    return { discountPaise: offer.discount_paise ?? 0, dishSavingsPaise: offer.dish_discount_paise, totalPaise: offer.total_paise };
  }
  const discountPaise = Math.min(offer?.discount_paise ?? 0, subtotalPaise + feePaise);
  return { discountPaise, totalPaise: subtotalPaise + feePaise - discountPaise };
}
/** "Discount (NAME) -Rs X" on the owner's order screen: the offer's name, or its code when there is no name. */
export function discountLabel(offer: { name?: string; code?: string | null } | undefined): string {
  const who = offer?.name?.trim() || offer?.code || '';
  return who ? `Discount (${who})` : 'Discount';
}
export const minus = (paise: number) => `−${money(paise)}`;
/** "Discount (Launch offer): −₹100 → −₹50" on the revised-order screen, when either the old or the new quote has an offer; null when neither does. */
export function revisedDiscountLine(old: Pick<PricingTerms, 'discount_paise' | 'offer'>, next: Pick<PricingTerms, 'discount_paise' | 'offer'>): string | null {
  const given = (t: Pick<PricingTerms, 'discount_paise' | 'offer'>) => t.offer && t.discount_paise ? { paise: t.discount_paise, offer: t.offer } : null;
  const before = given(old), after = given(next);
  if (!before && !after) return null;
  const side = (o: typeof before) => o ? minus(o.paise) : money(0);
  return `${discountLabel((after ?? before)?.offer)}: ${side(before)} → ${side(after)}`;
}
