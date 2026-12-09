/** #202: where a device cannot dial, show the number as text instead of a tel: link. Pure decisions live here so they can be unit-tested; PhoneAction.tsx wires them to the platform. */
export type DialMode = 'link' | 'text';
export type MatchMedia = (query: string) => { matches: boolean };
export type ClipboardLike = { writeText?: (text: string) => Promise<void> } | null | undefined;

/** Phones and tablets report a coarse primary (or any) pointer. Returns null when the browser cannot tell. */
export function pointerIsCoarse(matchMedia?: MatchMedia | null): boolean | null {
  if (typeof matchMedia !== 'function') return null;
  try { return matchMedia('(pointer: coarse)').matches || matchMedia('(any-pointer: coarse)').matches; } catch { return null; }
}
/**
 * Web has no reliable tel: detection, so a coarse pointer (phone or tablet) keeps the link and a fine-pointer/desktop browser gets text.
 * If the browser cannot tell, the existing link is kept.
 * Native ALWAYS gets the link: Linking.canOpenURL('tel:') can return false on real Android 11+ phones (package visibility needs <queries>)
 * and on iOS without LSApplicationQueriesSchemes, which would wrongly remove the Call button from phones. Tablets without telephony
 * simply fail the tap, and the existing open-error handling covers that.
 */
export function dialMode(input: { os: string; matchMedia?: MatchMedia | null }): DialMode {
  if (input.os === 'web') return pointerIsCoarse(input.matchMedia) === false ? 'text' : 'link';
  return 'link';
}
export const canCopy = (clipboard: ClipboardLike) => typeof clipboard?.writeText === 'function';
/** True only when the clipboard accepted the text; a missing or refusing clipboard returns false so the caller can hide Copy. */
export async function copyText(clipboard: ClipboardLike, text: string): Promise<boolean> {
  if (!canCopy(clipboard)) return false;
  try { await clipboard!.writeText!(text); return true; } catch { return false; }
}
/** "tel:+919876543210" -> "+91 98765 43210" for reading, and "+919876543210" for copying. */
export function phoneDisplay(href: string): string {
  const digits = href.replace(/^tel:\+?/i, '').replace(/\D/g, '');
  return digits.length === 12 && digits.startsWith('91') ? `+91 ${digits.slice(2, 7)} ${digits.slice(7)}` : `+${digits}`;
}
export const phoneCopyValue = (href: string) => `+${href.replace(/^tel:\+?/i, '').replace(/\D/g, '')}`;
export const COPIED_MESSAGE = 'Number copied';
export const COPY_FAILED_MESSAGE = 'Couldn\u2019t copy. Select the number to copy it.';
