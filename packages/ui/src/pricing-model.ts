import type { CartLine } from '@market/core';
import type { PricingTerms } from '@market/services';
import type { QuotedOffer } from './offer-model.ts';
import type { CheckoutAttempt, Identity } from './checkout-state.ts';
import { sameIdentity } from './checkout-state.ts';

export interface RevisedQuote { original: CheckoutAttempt; pricing: PricingTerms; identity: Identity; sourceCart: string }
/** Accept dish pricing verbatim only for the cart and terms on screen. A stale quote must go through price review. */
export function capturePricing(lines: readonly CartLine[], deliveryFeePaise: number, minOrderPaise: number, offer?: QuotedOffer | null): PricingTerms {
  if (offer && 'lines' in offer) {
    if (deliveryFeePaise === offer.delivery_fee_paise && minOrderPaise === offer.min_order_paise &&
        offer.lines.length === lines.length && offer.lines.every((line, i) => line.menu_item_id === lines[i].item.id &&
          line.quantity === lines[i].quantity && line.unit_price_paise === lines[i].item.pricePaise)) {
      return { ...offer, lines: offer.lines.map(line => ({ ...line, ...(line.dish_offer ? { dish_offer: { ...line.dish_offer } } : {}) })),
        ...(offer.offer ? { offer: { ...offer.offer } } : {}) };
    }
    // Do not transfer either discount to a different cart.
    offer = null;
  }
  const prices = lines.map(({ item, quantity }) => ({ menu_item_id: item.id, quantity, unit_price_paise: item.pricePaise, line_total_paise: item.pricePaise * quantity }));
  const subtotal = prices.reduce((sum, line) => sum + line.line_total_paise, 0);
  const discount = offer?.offer && offer.discount_paise ? Math.min(offer.discount_paise, subtotal + deliveryFeePaise) : 0;
  return { lines: prices, delivery_fee_paise: deliveryFeePaise, min_order_paise: minOrderPaise, subtotal_paise: subtotal, total_paise: subtotal + deliveryFeePaise - discount,
    ...(discount && offer?.offer ? { discount_paise: discount, offer: offer.offer } : {}) };
}
export function visibleQuote(quote: RevisedQuote | null, identity: Identity, authReady: boolean): RevisedQuote | null {
  return authReady && quote && sameIdentity(quote.identity, identity) && quote.original.userId === identity.userId ? quote : null;
}
export function revisedLines(quote: RevisedQuote): CartLine[] {
  return quote.original.lines.map((line, i) => ({ ...line, item: { ...line.item, pricePaise: quote.pricing.lines[i].unit_price_paise } }));
}
