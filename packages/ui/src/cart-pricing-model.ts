// Pure helpers for dish special prices in the customer cart and checkout (#182 slice D3a-2): what the cart shows the server will charge, and the words
// for a special price that stopped applying. No JSX, so tests can check the numbers. The server reprices every order; nothing here is sent to it.
import { formatINRFromPaise as money, type CartLine } from '@market/core';
import type { OfferReason, PricingTerms } from '@market/services';
import { effectiveUnitPaise, type estimateDishPricing } from './dish-offer-model.ts';
import { offerChangedMessage, type SpecialsContext } from './offer-model.ts';

type Estimate = ReturnType<typeof estimateDishPricing>;
type QuoteLine = PricingTerms['lines'][number];

/** One cart line as it will be charged. A dish without a special has `offerName` null and equals its menu price. */
export interface LinePricing {
  /** One portion at the price charged (the special price when there is one). */
  unitPaise: number;
  /** The line at the price charged, and at the menu price (struck through when they differ). */
  totalPaise: number; menuTotalPaise: number;
  /** What the special takes off this line: menu total minus total. */
  savingsPaise: number;
  offerName: string | null;
  /** The menu showed a special for this dish but the server's quote does not apply it to this order (first order only, limit reached, ended). */
  unavailable: boolean;
}
export interface CartPricing {
  /** The current server quote, or the menu estimate when there is none. Never a mix of the two. */
  source: 'quote' | 'estimate';
  lines: ReadonlyMap<string, LinePricing>;
  /** Every line at the price charged: what the restaurant's minimum order counts. */
  effectiveSubtotalPaise: number;
  /** Only the lines with no special: what order-level offers and coupons work on. */
  eligibleSubtotalPaise: number;
  dishSavingsPaise: number;
  hasSpecial: boolean;
  allSpecial: boolean;
}

/** A quote belongs to this cart only if it lists the same dishes and quantities in the same order. */
function quoteMatches(lines: readonly CartLine[], quote: PricingTerms): boolean {
  return quote.lines.length === lines.length && quote.lines.every((line, i) => line.menu_item_id === lines[i].item.id && line.quantity === lines[i].quantity);
}

/** Which dishes of a server quote carry a special: for the coupon wording ("regular-price dishes", "wouldn't save anything here"). */
export function quoteSpecials(pricing: PricingTerms | null | undefined): SpecialsContext {
  const count = pricing?.lines.filter(line => line.dish_offer).length ?? 0;
  return { hasSpecial: count > 0, allSpecial: count > 0 && count === pricing?.lines.length };
}

/**
 * The cart as the customer will be charged. With the current server quote the quote decides every number; without one (signed out, still
 * quoting, quote failed) the menu estimate from the specials on screen does. `lines` are the orderable dishes, in the order that was quoted.
 */
export function cartPricing(lines: readonly CartLine[], quote: PricingTerms | null | undefined, estimate: Estimate): CartPricing {
  const server = quote && quoteMatches(lines, quote) ? quote : null;
  const rows = new Map<string, LinePricing>();
  lines.forEach(({ item, quantity }, i) => {
    const menuTotalPaise = item.pricePaise * quantity;
    const quoted: QuoteLine | undefined = server?.lines[i];
    if (server) {
      if (quoted?.dish_offer) {
        rows.set(item.id, { unitPaise: effectiveUnitPaise(quoted), totalPaise: quoted.line_total_paise, menuTotalPaise, savingsPaise: quoted.dish_discount_paise ?? 0, offerName: quoted.dish_offer.name, unavailable: false });
      } else {
        rows.set(item.id, { unitPaise: item.pricePaise, totalPaise: menuTotalPaise, menuTotalPaise, savingsPaise: 0, offerName: null, unavailable: estimate.applied.has(item.id) });
      }
      return;
    }
    const special = estimate.applied.get(item.id);
    if (special) {
      const unitPaise = special.specialPricePaise;
      rows.set(item.id, { unitPaise, totalPaise: unitPaise * quantity, menuTotalPaise, savingsPaise: menuTotalPaise - unitPaise * quantity, offerName: special.offerName, unavailable: false });
    } else rows.set(item.id, { unitPaise: item.pricePaise, totalPaise: menuTotalPaise, menuTotalPaise, savingsPaise: 0, offerName: null, unavailable: false });
  });
  const special = [...rows.values()].filter(row => row.offerName !== null).length;
  const common = { lines: rows, hasSpecial: special > 0, allSpecial: special > 0 && special === lines.length };
  if (server) {
    const eligible = server.lines.reduce((sum, line) => sum + (line.dish_offer ? 0 : line.line_total_paise), 0);
    return { source: 'quote', ...common, effectiveSubtotalPaise: server.subtotal_paise, eligibleSubtotalPaise: eligible, dishSavingsPaise: server.dish_discount_paise ?? 0 };
  }
  return { source: 'estimate', ...common, effectiveSubtotalPaise: estimate.effectiveSubtotal, eligibleSubtotalPaise: estimate.eligibleSubtotal, dishSavingsPaise: estimate.savings };
}

export const specialsNotInCoupons = 'Special-price dishes aren\'t included in coupons.';
export const specialUnavailableText = (name: string) => `The special price on ${name} isn't available on this order.`;

const joinNames = (parts: readonly string[]) => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;

/**
 * place_order refused because a special price the customer accepted is gone from the repriced quote: "Special price ended: Butter chicken is back to
 * ₹250. Your total is now ₹X. Tap Place order to confirm." null when every accepted special is still there. `lines` are the ordered cart lines,
 * in the order of both pricings.
 */
export function specialEndedMessage(lines: readonly CartLine[], accepted: PricingTerms, revised: PricingTerms): string | null {
  const back: string[] = [];
  accepted.lines.forEach((line, i) => {
    const now = revised.lines[i];
    if (line.dish_offer && now && now.menu_item_id === line.menu_item_id && !now.dish_offer && lines[i]) back.push(`${lines[i].item.name} is back to ${money(now.unit_price_paise)}`);
  });
  return back.length ? `Special price ended: ${joinNames(back)}. Your total is now ${money(revised.total_paise)}. Tap Place order to confirm.` : null;
}

/**
 * What the cart does after place_order refuses the quoted offer (nothing was ordered). A code that still applies to the repriced quote is
 * kept (only a dish offer ended); a code the server dropped, or an automatic offer, is not. The message names the special price that ended when
 * one did and the code is not itself the reason; otherwise it is the usual "Your offer changed" text.
 */
export function afterPlaceRejection(e: { reason: OfferReason; retryAfterSeconds?: number; pricing?: PricingTerms }, accepted?: { lines: readonly CartLine[]; pricing: PricingTerms } | null): { code: string | null; message: string } {
  const code = e.pricing?.offer?.code ?? null;
  const codeDropped = !!accepted?.pricing.offer?.code && !code;
  const ended = accepted && e.pricing && e.reason !== 'rate_limited' && !codeDropped ? specialEndedMessage(accepted.lines, accepted.pricing, e.pricing) : null;
  return { code, message: ended ?? offerChangedMessage(e, e.pricing?.total_paise ?? null) };
}

/** "Unit price: ₹199 → ₹250" on the revised-order screen: the price per portion that was and will be charged, special prices included. */
export function revisedUnitLine(old: QuoteLine, next: QuoteLine): string {
  return `Unit price: ${money(effectiveUnitPaise(old))} → ${money(effectiveUnitPaise(next))}`;
}
/** Says why a unit price moved when the special price started, ended or changed; null when the line's special is the same (or there is none). */
export function revisedSpecialLine(old: QuoteLine, next: QuoteLine): string | null {
  if (old.dish_offer?.id === next.dish_offer?.id) return null;
  if (old.dish_offer && !next.dish_offer) return 'Special price ended';
  if (!old.dish_offer && next.dish_offer) return `Special price: ${next.dish_offer.name}`;
  return `Special price: ${old.dish_offer!.name} → ${next.dish_offer!.name}`;
}
