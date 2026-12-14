import type { CartLine, MenuItem, OrderLine } from '@market/core';
import { offerWindowOpen, type ActiveDishOffer, type PricingTerms } from '@market/services';

export interface DishSpecial extends Pick<ActiveDishOffer, 'window' | 'endsAtISO' | 'firstOrderOnly'> {
  offerId: string; offerName: string; specialPricePaise: number;
}

/** Display candidates only. Checkout decides customer eligibility. The RPC orders ties by creation time and ID. */
export function dishOffersByMenuItem(offers: readonly ActiveDishOffer[], menu: readonly Pick<MenuItem, 'id' | 'pricePaise'>[], now: Date): Map<string, DishSpecial> {
  const best = new Map<string, DishSpecial>();
  const prices = new Map(menu.map(item => [item.id, item.pricePaise]));
  if (!Number.isFinite(now.getTime())) return best;
  for (const offer of offers) {
    if (offer.kind !== 'dish_price' || !offerWindowOpen(offer.window, now) ||
        (offer.endsAtISO !== null && !(Date.parse(offer.endsAtISO) > now.getTime()))) continue;
    for (const { menuItemId, specialPricePaise } of offer.dishes) {
      const regular = prices.get(menuItemId);
      if (regular === undefined || !Number.isSafeInteger(regular) || !Number.isSafeInteger(specialPricePaise) ||
          specialPricePaise < 0 || specialPricePaise >= regular) continue;
      const previous = best.get(menuItemId);
      if (previous && previous.specialPricePaise <= specialPricePaise) continue;
      best.set(menuItemId, { specialPricePaise, offerId: offer.id, offerName: offer.name,
        window: offer.window, endsAtISO: offer.endsAtISO, firstOrderOnly: offer.firstOrderOnly });
    }
  }
  return best;
}

const dayMs = 86400000;
const maxDelay = 2147483647;
const clockMs = (clock: string) => (Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))) * 60000;

/** IST has no daylight saving time. Include yesterday for an overnight close and next week for a repeated start. */
export function msUntilDishOfferEdge(offers: readonly ActiveDishOffer[], now: Date): number {
  const t = now.getTime();
  const ist = new Date(t + 330 * 60000);
  const midnight = t - (ist.getTime() - Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
  let delay = maxDelay;
  for (const { endsAtISO, window } of offers) {
    const end = endsAtISO === null ? Infinity : Date.parse(endsAtISO);
    if (!(end > t)) continue;
    delay = Math.min(delay, end - t);
    if (!window) continue;
    const from = clockMs(window.from), to = clockMs(window.to);
    for (let offset = -1; offset <= 7; offset++) {
      const day = (ist.getUTCDay() + offset + 7) % 7 || 7;
      if (!window.days.includes(day)) continue;
      const start = midnight + offset * dayMs;
      for (const edge of [start + from, start + to + (to < from ? dayMs : 0)]) {
        if (edge > t) delay = Math.min(delay, edge - t);
      }
    }
  }
  return delay;
}

export function spokenRupees(paise: number): string {
  if (paise === 0) return 'free';
  const whole = Math.floor(paise / 100), rest = paise % 100;
  const rupees = whole === 1 ? '1 rupee' : whole + ' rupees';
  const fraction = rest === 1 ? '1 paisa' : rest + ' paise';
  return rest ? (whole ? rupees + ' and ' + fraction : fraction) : rupees;
}
export const wasNowLabel = (regular: number, special: number) =>
  `Was ${spokenRupees(regular)}, now ${spokenRupees(special)}`;

export function effectiveUnitPaise(line: OrderLine | PricingTerms['lines'][number]): number {
  return 'unitPricePaise' in line ? line.dishOffer?.pricePaise ?? line.unitPricePaise : line.dish_offer?.price_paise ?? line.unit_price_paise;
}

/** Menu estimates are display-only. Keep the shown item/offer pairs to explain changes in the actual quote. */
export function estimateDishPricing(cart: readonly CartLine[], specials: ReadonlyMap<string, DishSpecial>) {
  let effectiveSubtotal = 0, eligibleSubtotal = 0, savings = 0;
  const applied = new Map<string, DishSpecial>();
  for (const { item, quantity } of cart) {
    const special = specials.get(item.id);
    const price = special?.specialPricePaise;
    if (special && price !== undefined && Number.isSafeInteger(price) && price >= 0 && price < item.pricePaise) {
      applied.set(item.id, special);
      effectiveSubtotal += price * quantity;
      savings += (item.pricePaise - price) * quantity;
    } else {
      effectiveSubtotal += item.pricePaise * quantity;
      eligibleSubtotal += item.pricePaise * quantity;
    }
  }
  return { effectiveSubtotal, eligibleSubtotal, savings, applied };
}

export function droppedDishOffers(estimate: ReturnType<typeof estimateDishPricing>, quotePricing: PricingTerms) {
  const dropped = new Map<string, DishSpecial>();
  for (const [item, special] of estimate.applied) {
    if (!quotePricing.lines.some(line => line.menu_item_id === item && line.dish_offer?.id === special.offerId)) {
      dropped.set(special.offerId, special);
    }
  }
  return [...dropped.values()];
}
