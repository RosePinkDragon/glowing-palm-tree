import { formatINRFromPaise } from '@market/core';
import { offerWindowOpen, type OfferDish, type OfferWindow, type OwnerOffer } from '@market/services';
import { parseRupees, rupeesInput } from './admin-model.ts';

// Pure model for the owners' "special dish prices" form (#182 slice D4a): which dishes can be picked, what a typed price means,
// and what to tell the owner when two offers cover one dish. The service validates again and the database is the authority.

export const maxOfferDishes = 50;
/** The database stores a special price as an integer of at most 9 digits. */
export const maxSpecialPaise = 999999999;

/** The part of a menu dish the picker needs. */
export interface DishChoice { id: string; name: string; category: string; categorySortOrder: number; sortOrder: number; pricePaise: number; isAvailable: boolean }
export const dishChoices = (menu: readonly DishChoice[]): DishChoice[] =>
  menu.map(({ id, name, category, categorySortOrder, sortOrder, pricePaise, isAvailable }) => ({ id, name, category, categorySortOrder, sortOrder, pricePaise, isAvailable }));

const inr = (paise: number) => formatINRFromPaise(paise);
const key = (id: string) => id.toLowerCase();

export const dishMessages = {
  none: 'Choose at least one dish.',
  tooMany: `Choose up to ${maxOfferDishes} dishes.`,
  priceMissing: 'Enter a special price.',
  priceFormat: 'Enter a price in rupees, like 199 or 199.50.',
  duplicate: 'This dish is already chosen.',
  gone: 'This dish is no longer on your menu. Remove it.',
} as const;
export const priceAbove = (menuPaise: number) => `Enter a price below the menu price of ${inr(menuPaise)}.`;

/** Why a dish cannot be added, or null when it can. */
export function dishAddBlock(dish: Pick<DishChoice, 'isAvailable'>, chosen: number): string | null {
  if (!dish.isAvailable) return 'Unavailable on your menu. Make it available to add it.';
  if (chosen >= maxOfferDishes) return `Limit of ${maxOfferDishes} dishes reached.`;
  return null;
}

/** A typed price in rupees against the dish's menu price: whole rupees or up to 2 decimals, from 0 (free) up to but excluding the menu price. */
export function dishPriceCheck(text: string, menuPaise: number): { ok: true; paise: number } | { ok: false; message: string } {
  if (text.trim() === '') return { ok: false, message: dishMessages.priceMissing };
  const paise = parseRupees(text);
  if (paise === null) return { ok: false, message: dishMessages.priceFormat };
  if (paise >= menuPaise) return { ok: false, message: priceAbove(menuPaise) };
  if (paise > maxSpecialPaise) return { ok: false, message: `Enter a price of ${inr(maxSpecialPaise)} or less.` };
  return { ok: true, paise };
}

export interface DishRowsResult { dishes: OfferDish[]; errors: Record<string, string>; summary: string | null }
/**
 * The chosen dishes with the price text as typed. `prices` wins over the saved paise when it has an entry for the dish.
 * Errors are by dish id; `summary` is the problem with the list itself (none chosen, too many).
 * Without a menu only the shape is checked (the database still checks every price against the menu).
 */
export function checkDishRows(chosen: readonly OfferDish[], prices: Readonly<Record<string, string>>, menu: readonly DishChoice[] | null): DishRowsResult {
  const errors: Record<string, string> = {}, dishes: OfferDish[] = [], seen = new Set<string>();
  const byId = menu ? new Map(menu.map(d => [key(d.id), d])) : null;
  if (!chosen.length) return { dishes, errors, summary: dishMessages.none };
  for (const row of chosen) {
    const id = key(row.menuItemId), typed = prices[row.menuItemId] ?? prices[id];
    if (seen.has(id)) { errors[row.menuItemId] = dishMessages.duplicate; continue; }
    seen.add(id);
    const dish = byId?.get(id);
    if (byId && !dish) { errors[row.menuItemId] = dishMessages.gone; continue; }
    if (typed === undefined) { dishes.push({ menuItemId: row.menuItemId, specialPricePaise: row.specialPricePaise }); continue; }
    if (dish) {
      const checked = dishPriceCheck(typed, dish.pricePaise);
      if (checked.ok) dishes.push({ menuItemId: row.menuItemId, specialPricePaise: checked.paise }); else errors[row.menuItemId] = checked.message;
    } else {
      // No menu to compare with (it has not loaded): the format and size are still checked, the database compares with the menu.
      const checked = dishPriceCheck(typed, Number.POSITIVE_INFINITY);
      if (checked.ok) dishes.push({ menuItemId: row.menuItemId, specialPricePaise: checked.paise }); else errors[row.menuItemId] = checked.message;
    }
  }
  return { dishes, errors, summary: chosen.length > maxOfferDishes ? dishMessages.tooMany : null };
}

/** The price text to show for a saved special price. */
export const priceText = (paise: number) => rupeesInput(paise);

/** Dishes to add, grouped by category in the menu's own order; the search matches dish and category names, ignoring case. */
export function groupDishChoices(menu: readonly DishChoice[], query: string): { category: string; dishes: DishChoice[] }[] {
  const needle = query.trim().toLowerCase();
  const found = menu.filter(d => !needle || d.name.toLowerCase().includes(needle) || d.category.toLowerCase().includes(needle));
  const groups = new Map<string, { category: string; order: number; dishes: DishChoice[] }>();
  for (const dish of found) {
    const group = groups.get(dish.category) ?? { category: dish.category, order: dish.categorySortOrder, dishes: [] };
    group.dishes.push(dish); groups.set(dish.category, group);
  }
  return [...groups.values()].sort((a, b) => a.order - b.order || a.category.localeCompare(b.category))
    .map(({ category, dishes }) => ({ category, dishes: dishes.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)) }));
}

/** The dish's name and menu price. Without a menu (still loading, or it failed) nothing is known, so no claim is made about the dish. */
export function dishLabel(dish: Pick<OfferDish, 'menuItemId'>, menu: readonly DishChoice[] | null): string {
  const found = menu?.find(d => key(d.id) === key(dish.menuItemId));
  return found ? `${found.name} ${inr(found.pricePaise)}` : menu ? 'A dish no longer on the menu' : 'Dish';
}
/** "Butter chicken ₹250 → ₹199" ("Free" at ₹0). */
export function dishPreview(dish: OfferDish, menu: readonly DishChoice[] | null): string {
  return `${dishLabel(dish, menu)} → ${dish.specialPricePaise === 0 ? 'Free' : inr(dish.specialPricePaise)}`;
}
/** The list line: the first dish's preview, then how many more. */
export function offerDishesLine(offer: Pick<OwnerOffer, 'dishes'>, menu: readonly DishChoice[] | null): string {
  const dishes = offer.dishes ?? [];
  if (!dishes.length) return 'No dishes chosen yet';
  return `${dishPreview(dishes[0]!, menu)}${dishes.length > 1 ? ` +${dishes.length - 1} more` : ''}`;
}
export const dishCountLabel = (count: number) => `${count} ${count === 1 ? 'dish' : 'dishes'}`;

/**
 * For a dish offer: "Live now" when customers can get a special price this minute, otherwise why not. A dish counts only while it is available and
 * its special price is still below its menu price. With the menu unknown the offer's own state is all that is known. Other kinds keep the ordinary status.
 */
export function dishStatusLabel(offer: Pick<OwnerOffer, 'kind' | 'status' | 'window' | 'dishes'>, now: Date, menu: readonly DishChoice[] | null = null): string | null {
  if (offer.kind !== 'dish_price' || offer.status !== 'active') return null;
  if (!offerWindowOpen(offer.window, now)) return 'Outside hours';
  if (menu && !(offer.dishes ?? []).some(d => { const found = menu.find(m => key(m.id) === key(d.menuItemId)); return found !== undefined && found.isAvailable && d.specialPricePaise < found.pricePaise; })) return 'No dish qualifies';
  return 'Live now';
}
export const dishStatusTone = (label: string) => label === 'Live now' ? 'positive' as const : label === 'Outside hours' ? 'info' as const : 'featured' as const;

/** The two-offers-one-dish rule, as the form shows it. */
export const overlapRule = 'When two offers cover one dish, the lowest price wins. Equal prices go to the older offer.';
export const leftOutNote = 'Dishes on a special price are left out of percent and flat offers.';
interface Rival { id: string; name: string; createdAt: string; pricePaise: number; live: boolean }
export const lowestFirst = (a: Pick<Rival, 'pricePaise' | 'createdAt' | 'id'>, b: Pick<Rival, 'pricePaise' | 'createdAt' | 'id'>) =>
  a.pricePaise - b.pricePaise || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * A note for each chosen dish that another running or scheduled dish offer also covers, with which price customers get right now.
 * `self` is the offer being edited (null for a new one, which counts as the newest); `typed` is the price typed for each dish so far.
 */
export function overlapNotes(chosen: readonly string[], typed: ReadonlyMap<string, number>, others: readonly OwnerOffer[], self: Pick<OwnerOffer, 'id' | 'createdAt'> | null, now: Date, menu: readonly DishChoice[] | null = null, ownWindow: OfferWindow | null = null): Map<string, string> {
  const notes = new Map<string, string>();
  const related = others.filter(o => o.kind === 'dish_price' && o.id !== self?.id && (o.status === 'active' || o.status === 'scheduled'));
  for (const id of chosen) {
    const rivals: Rival[] = [];
    for (const offer of related) {
      const hit = offer.dishes?.find(d => key(d.menuItemId) === key(id));
      // A rival price that is not below the menu price is never applied, so it cannot win.
      const menuPrice = menu?.find(d => key(d.id) === key(id))?.pricePaise;
      if (hit && (menuPrice === undefined || hit.specialPricePaise < menuPrice)) rivals.push({ id: offer.id, name: offer.name, createdAt: offer.createdAt, pricePaise: hit.specialPricePaise, live: offer.status === 'active' && offerWindowOpen(offer.window, now) });
    }
    if (!rivals.length) continue;
    const names = rivals.map(r => `“${r.name}”`);
    const also = `Also in ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}.`;
    const mine = typed.get(id);
    let verdict = '';
    if (mine !== undefined) {
      const meLive = offerWindowOpen(ownWindow, now);
      const me: Rival = { id: self?.id ?? '\uffff', name: 'this offer', createdAt: self?.createdAt ?? '\uffff', pricePaise: mine, live: meLive };
      const winner = [...(meLive ? [me] : []), ...rivals.filter(r => r.live)].sort(lowestFirst)[0];
      const outside = meLive ? '' : ' This offer is outside its hours.';
      if (!winner) verdict = outside;
      else if (winner === me) verdict = mine === 0 ? ' Customers get it for free when this offer is running.' : ` Customers get this offer’s ${inr(mine)} when it is running.`;
      else verdict = ` Right now “${winner.name}” wins${winner.pricePaise === 0 ? ' (free)' : ` at ${inr(winner.pricePaise)}`}.${outside}`;
    }
    notes.set(id, `${also} ${overlapRule}${verdict}`);
  }
  return notes;
}

// ---- What the owner reads when saving the dishes fails after the offer itself was written (codes are the service's) ----
const failureReasons: Record<string, string> = {
  DISH_COUNT: 'choose between 1 and 50 dishes',
  DISH_INVALID: 'a dish or a price was not accepted',
  DISH_DUPLICATE: 'a dish was chosen twice',
  DISH_NOT_FOUND: 'a chosen dish is no longer on your menu',
  PRICE_NOT_BELOW_MENU: 'a special price is not below its dish’s menu price (the menu price may have changed)',
  NOT_DISH_OFFER: 'this is not a dish offer',
  OFFER_STALE: 'someone else changed the offer',
};
export const dishFailureReason = (code: string | undefined) => (code !== undefined && Object.hasOwn(failureReasons, code) ? failureReasons[code] : undefined) ?? 'the server could not save them';
export const dishOfferLockedMessage = 'This offer has already been used on orders, so its dishes and prices can no longer change. You can still change its name and end date, pause it, or end it. To use different dishes or prices, end this offer and create a new one.';
/** A new offer: it exists, paused and empty. */
export const dishPartialCreate = (reason: string) => `Saved as paused: ${reason}. Your dishes were not saved. Open the offer to try again.`;
/** An edited offer: it was paused to change its dishes and stays paused. */
export const dishPartialEdit = (reason: string) => `This offer is now paused because the dishes could not be saved: ${reason}. Fix and save again, then resume it.`;
/** Only switching the offer back on failed. */
export const dishResumeFailed = 'The dishes were saved, but the offer could not be switched on and is paused. Open it and resume it.';
