import { formatINRFromPaise, type MenuItem } from '@market/core';

/** A dish special price the customer menu shows next to the menu price. Display only: the server reprices the cart. */
export type DishSpecial = { specialPricePaise: number; offerName: string };
/** Specials by menu item id. Absent or empty means every dish renders exactly as before. */
export type DishSpecials = ReadonlyMap<string, DishSpecial>;

export const DEFAULT_OFFER_CHIP = 'Offer';

/** A real discount: whole-paise prices, from 0 (free) up to just under the menu price. Anything else must never reach the price formatter. */
export function isRealDiscount(menuPaise: number, specialPaise: number): boolean {
  return Number.isSafeInteger(specialPaise) && Number.isSafeInteger(menuPaise) && specialPaise >= 0 && specialPaise < menuPaise;
}

/** The special for this dish, only if it is a real discount. */
export function activeSpecial(specials: DishSpecials | undefined, item: Pick<MenuItem, 'id' | 'pricePaise'>): DishSpecial | null {
  const special = specials?.get(item.id);
  return special && isRealDiscount(item.pricePaise, special.specialPricePaise) ? special : null;
}

/**
 * The one rule every screen uses. Example (demo) menus and example dishes carry example prices only, so they never show a special.
 * A dish that is not available shows none either: the server only lists specials for dishes that can be ordered, so a struck price on one would promise a price nobody can get.
 */
export function specialForItem(specials: DishSpecials | undefined, item: Pick<MenuItem, 'id' | 'pricePaise' | 'isDemo' | 'isAvailable'>, demo = false): DishSpecial | null {
  return demo || item.isDemo || !item.isAvailable ? null : activeSpecial(specials, item);
}

/** Offer name for the chip; "Offer" when the name is empty or only spaces and zero-width characters. */
export function offerChipText(offerName: string): string {
  const name = offerName.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  return name || DEFAULT_OFFER_CHIP;
}

/** Colours of the offer chip on the dark Kokani card; the test checks them for contrast (WCAG 1.4.3, 4.5:1) against the card as it is drawn. */
export const DARK_OFFER_CHIP = { text: '#F2E6C4', fill: 'rgba(198,172,112,0.18)', border: 'rgba(198,172,112,0.6)' } as const;

/** Visible price text of a special: "Free" at zero, otherwise the menu's own rupee format. */
export function specialPriceText(paise: number): string {
  return paise === 0 ? 'Free' : formatINRFromPaise(paise);
}

/** Money as a screen reader should say it: "250 rupees", "1 rupee", "199 rupees 99 paise", "1 paisa", "free" at zero. Whole rupees use formatINRFromPaise's grouping. */
export function spokenRupees(paise: number): string {
  if (paise === 0) return 'free';
  const rupees = Math.floor(paise / 100), rest = paise % 100;
  const rupeeWords = rupees === 0 ? '' : rupees === 1 ? '1 rupee' : `${formatINRFromPaise(rupees * 100).replace('₹', '')} rupees`;
  const paiseWords = rest === 0 ? '' : rest === 1 ? '1 paisa' : `${rest} paise`;
  return [rupeeWords, paiseWords].filter(Boolean).join(' ');
}

/** "Was 250 rupees, now 199 rupees" (or "now free"). */
export function wasNowLabel(menuPaise: number, specialPaise: number): string {
  return `Was ${spokenRupees(menuPaise)}, now ${spokenRupees(specialPaise)}`;
}

/** What the special saves on `qty` portions; never negative, and 0 for a quantity that is not a positive whole number. */
export function savingsPaise(menuPaise: number, specialPaise: number, qty = 1): number {
  if (!Number.isSafeInteger(qty) || qty < 1) return 0;
  const saved = (menuPaise - specialPaise) * qty;
  return Number.isSafeInteger(saved) && saved > 0 ? saved : 0;
}

/** "You save ₹102". */
export function savingsText(paise: number): string {
  return `You save ${formatINRFromPaise(paise)}`;
}

/** Total for `qty` portions as the Add button shows it: the special price when there is one, else the menu price. */
export function addTotalPaise(menuPaise: number, special: DishSpecial | null, qty: number): number {
  return (special ? special.specialPricePaise : menuPaise) * qty;
}
