// Pure model for deleting a dish that may sit in an offer (#182 slice D4b). The database refuses the delete (offer_dishes_menu_fk is RESTRICT,
// whatever the offer's state), so the editor says why and offers "Mark unavailable instead". The service reports the refusal as DISH_IN_OFFER.

/** How many offers are named before "and N more". */
export const maxNamedOffers = 3;
export const dishInOfferCode = 'DISH_IN_OFFER';

/** Trimmed, non-empty, each name once, in the order given. Anything that is not a name is dropped. */
export function cleanOfferNames(names: readonly unknown[] | null | undefined): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const value of names ?? []) {
    if (typeof value !== 'string') continue;
    const name = value.trim();
    if (name && !seen.has(name)) { seen.add(name); out.push(name); }
  }
  return out;
}

const quoted = (name: string) => `“${name}”`;
/** “A”  ·  “A” and “B”  ·  “A”, “B” and “C”  ·  “A”, “B”, “C” and 2 more. Empty when there are no names. */
export function offerNameList(names: readonly string[]): string {
  const list = cleanOfferNames(names);
  if (!list.length) return '';
  if (list.length > maxNamedOffers) return `${list.slice(0, maxNamedOffers).map(quoted).join(', ')} and ${list.length - maxNamedOffers} more`;
  if (list.length === 1) return quoted(list[0]);
  return `${list.slice(0, -1).map(quoted).join(', ')} and ${quoted(list[list.length - 1])}`;
}

export const dishDeleteCopy = {
  title: "Can't delete this dish",
  markUnavailable: 'Mark unavailable instead',
  markingUnavailable: 'Saving…',
  keep: 'Keep the dish',
} as const;

/** Why the dish cannot be deleted, then the way out. `unavailable` says the dish is already switched off, so there is nothing to offer. */
export function dishInOfferMessage(names: readonly string[], unavailable = false): string {
  const list = cleanOfferNames(names), named = offerNameList(list);
  const where = !list.length ? 'an offer' : list.length === 1 ? `the offer ${named}` : `the offers ${named}`;
  return `This dish is part of ${where}, so it can't be deleted. ${unavailable ? 'It is already marked unavailable, so customers cannot order it.' : 'You can mark it unavailable instead.'}`;
}

/** The small note on a dish that sits in offers, or null when none is known. */
export function inOfferNote(names: readonly string[] | null | undefined): string | null {
  const list = cleanOfferNames(names);
  return list.length ? `In ${list.length === 1 ? 'offer' : 'offers'}: ${offerNameList(list)}` : null;
}

/** What the owner is told once the dish is marked unavailable. */
export const markedUnavailableNote = (dishName: string) => `${dishName} is now marked unavailable. It stays in its offers; customers cannot order it.`;

/**
 * The offers named by a DISH_IN_OFFER refusal (empty when the service could not read them), or null when the error is anything else.
 * Works from the error alone, so a dish that joined an offer after the editor opened is handled like one that was known.
 */
export function dishInOfferFromError(error: unknown): string[] | null {
  if (typeof error !== 'object' || error === null || (error as { code?: unknown }).code !== dishInOfferCode) return null;
  const names = (error as { offerNames?: unknown }).offerNames;
  return cleanOfferNames(Array.isArray(names) ? names : []);
}

export const dishHasOrdersCode = 'DISH_HAS_ORDERS';
/** Why a dish cannot be deleted: offers hold it (names may be empty when unknown), or past orders keep it. */
export type DeleteBlock = { kind: 'offers'; names: string[] } | { kind: 'orders' };

/** The reason a delete was refused, from the error alone; null when the error is anything else. */
export function dishDeleteBlockFromError(error: unknown): DeleteBlock | null {
  const names = dishInOfferFromError(error);
  if (names) return { kind: 'offers', names };
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === dishHasOrdersCode) return { kind: 'orders' };
  return null;
}

/** The blocked panel's text for either reason. */
export function dishDeleteBlockMessage(block: DeleteBlock, unavailable = false): string {
  if (block.kind === 'offers') return dishInOfferMessage(block.names, unavailable);
  return `This dish is on past orders, so it can't be deleted. ${unavailable ? 'It is already marked unavailable, so customers cannot order it.' : 'You can mark it unavailable instead: customers can no longer order it, and your order history keeps it.'}`;
}
