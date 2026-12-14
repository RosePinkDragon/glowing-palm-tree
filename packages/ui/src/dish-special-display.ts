import { formatINRFromPaise, type MenuItem } from '@market/core';

/** A dish special price the customer menu shows next to the menu price. Display only: the server reprices the cart. */
export type DishSpecial = { specialPricePaise: number; offerName: string };
/** Specials by menu item id. Absent or empty means every dish renders exactly as before. */
export type DishSpecials = ReadonlyMap<string, DishSpecial>;

export const DEFAULT_OFFER_CHIP = 'Offer';

/** The special for this dish, only if it is a real discount: a whole-paise price from 0 (free) up to just under the menu price. */
export function activeSpecial(specials: DishSpecials | undefined, item: Pick<MenuItem, 'id' | 'pricePaise'>): DishSpecial | null {
  const special = specials?.get(item.id);
  if (!special) return null;
  const { specialPricePaise } = special;
  if (!Number.isSafeInteger(specialPricePaise) || !Number.isSafeInteger(item.pricePaise)) return null;
  return specialPricePaise >= 0 && specialPricePaise < item.pricePaise ? special : null;
}

/** Offer name for the chip; "Offer" when the name is empty. */
export function offerChipText(offerName: string): string {
  const name = offerName.trim();
  return name || DEFAULT_OFFER_CHIP;
}

/** Visible price text of a special: "Free" at zero, otherwise the menu's own rupee format. */
export function specialPriceText(paise: number): string {
  return paise === 0 ? 'Free' : formatINRFromPaise(paise);
}

/** Rupees as a screen reader should say them: "250 rupees", "1 rupee", "250.50 rupees", "free". Same rounding as formatINRFromPaise. */
export function spokenRupees(paise: number): string {
  if (paise === 0) return 'free';
  const amount = formatINRFromPaise(paise).replace('₹', '');
  return amount === '1' ? '1 rupee' : `${amount} rupees`;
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
