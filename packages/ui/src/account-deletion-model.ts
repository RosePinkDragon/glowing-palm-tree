// Copy and decisions for "Delete my account" in the customer apps (#51, slice 2b), kept free of React so tests can check them.
// The database closes the account at once and a trusted finisher removes the login later, so no text here says the account is
// "deleted" as a finished fact: it says it is being deleted.
import { classifyFailure } from './states-model.ts';

/**
 * PLACEHOLDER, FOR LAWYER REVIEW (#195, DPDP Rules 2025 rule 8(3)). How long the restaurants keep the name, number and address on past orders.
 * It must match customer_lifecycle_private.retention_settings (365 days today); changing the period is a change here and in that one setting.
 * Written to read after "for": "... for up to 1 year."
 */
export const ORDER_RECORD_RETENTION_COPY = 'up to 1 year';

export interface DeleteAccountCopy { title: string; intro: string; points: { heading: string; text: string }[]; irreversible: string; confirm: string; keep: string; busy: string }
/** The warning shown before anything is sent. Wording of the points is owner/lawyer editable text; names are the two restaurants. */
export function deleteAccountCopy(thisName: string, otherName: string): DeleteAccountCopy {
  return {
    title: 'Delete your account?',
    intro: `This removes your account from both the ${thisName} and ${otherName} apps. It can't be undone.`,
    points: [
      { heading: 'Deleted right away', text: 'Your name, saved addresses and notification settings. Your account stops working on every phone.' },
      { heading: 'Kept for the restaurants', text: `Your past orders stay with the restaurants, with your name, number, delivery address and map location, for ${ORDER_RECORD_RETENTION_COPY}. After that those details are removed.` },
      { heading: 'Active orders must finish first', text: 'If you have an order that is not yet delivered or cancelled, you can delete your account once it is.' },
    ],
    irreversible: "Deleting your account can't be undone.",
    confirm: 'Delete my account',
    keep: 'Keep my account',
    busy: 'Deleting…',
  };
}
/**
 * The "Leave instead" hint (#51, design: Edit profile sheet and web page). Shown only when the customer is linked to BOTH restaurants; the caller
 * decides that from the relationship read (leaveInsteadHint in leave-model.ts) and shows nothing while it is unknown or failed. The three parts let
 * the screen make the middle one the link; joined with single spaces they read as one sentence.
 */
export function leaveInsteadCopy(thisName: string, otherName: string) {
  const question = `Only want to stop using ${thisName}?`, action = `Leave ${thisName} instead`, rest = `and keep your account for ${otherName}.`;
  return { question, action, rest, text: `${question} ${action} ${rest}` };
}

/** The shape of a customer order that this model needs; the real Order satisfies it. */
export interface BlockingOrderInput { id: string; orderNumber?: string; status: string; businessId?: string }
export type BlockingOrderLink = { kind: 'order'; id: string; path: string; line: string } | { kind: 'orders' };
const orderId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const statusPhrase: Record<string, string> = { placed: 'waiting for the restaurant', accepted: 'accepted', preparing: 'being prepared', out_for_delivery: 'out for delivery' };
/**
 * Where "View your orders" should lead when deletion is blocked by an active order. request_account_deletion does not say which order (it would
 * add an order id to a server error), so the app looks at the caller's own active orders here: exactly one still-active order of this restaurant
 * links straight to it; none, several, more than one page, or anything unexpected falls back to the orders list.
 */
export function blockingOrderLink(orders: readonly BlockingOrderInput[], hasMore: boolean, slug: string): BlockingOrderLink {
  const active = orders.filter(order => order.status in statusPhrase && (order.businessId === undefined || order.businessId === slug));
  const only = active[0];
  if (hasMore || active.length !== 1 || !only || !orderId.test(only.id)) return { kind: 'orders' };
  const phrase = statusPhrase[only.status];
  return { kind: 'order', id: only.id, path: `/orders/${only.id.toLowerCase()}`, line: only.orderNumber ? `Order ${only.orderNumber} is ${phrase}.` : `Your order is ${phrase}.` };
}
/** The extra line on the web page's blocked-by-order state (design: "Finish active orders before requesting deletion"). */
export const blockedPageNote = 'Finish active orders before requesting deletion.';
export const blockedOrderLabels = { sheet: 'Track order', page: 'View this order', list: 'View your orders' };

export const deleteAccountEntry = { label: 'Delete my account', hint: 'Removes it from both apps' };

export const deletedNotice = {
  title: 'Your account is being deleted',
  message: "We've closed your account and removed your name, saved addresses and notification settings. Your sign-in is being removed, and you have been signed out on this phone. You don't need to do anything else.",
  signOutFailed: "We couldn't sign you out on this phone. Open the account menu and choose Log out.",
  close: 'Back to menu',
};
/**
 * The public /delete-account page (#51, slice A2), for people without the app (the Google Play account-deletion URL). It names the restaurant and the
 * same points as the in-app warning (deleteAccountCopy, ORDER_RECORD_RETENTION_COPY) before anything is asked. Signed out it only asks for a one-time
 * code; it never says whether a number has an account.
 */
export const deleteAccountPage = {
  title: 'Delete your account',
  eyebrow: (name: string) => `${name} · account deletion`,
  lead: (name: string) => `You can delete your ${name} account on this page, without the app.`,
  signedOutStep: (name: string) => `To delete it, first confirm it's you: enter the WhatsApp number you use with ${name}, then the one-time code we send to it.`,
  signedInStep: 'You are signed in. Check what will happen, then confirm below.',
  /** The sign-in card on this page (AuthPanel with createAccount:false). The code screen says "if" because a number with no account gets the same screen. */
  signIn: { heading: 'Delete your account', hint: "Enter the WhatsApp number of the account you want to delete. We'll send a one-time code to it to confirm it's you.", sent: "If this number has an account, we've sent a 6-digit code on WhatsApp to ", noCode: 'No code? Check the number is the one you use on WhatsApp, or contact the restaurant.' },
  demo: "Account deletion isn't available for this demo restaurant.",
};
/** The last screen on the page. Like deletedNotice it never says the deletion is finished; the finisher runs daily, so it says how long it takes. */
export const pageDeletedNotice = {
  title: 'Your account is being deleted…',
  completes: 'This completes within about a day.',
  message: "We've closed your account and removed your name, saved addresses and notification settings. Your sign-in is being removed, and you have been signed out on this device. You don't need to do anything else.",
  signOutFailed: "We couldn't sign you out on this device. Open the account menu and choose Log out.",
  close: 'Back to menu',
};
/** Shown instead of a generic error when a signed-in account is already being deleted (ACCOUNT_LIFECYCLE_PENDING from any call). */
export const accountPendingCopy = 'This account is being deleted, so it can no longer be changed.';

export type DeletionFailureKind = 'active-order' | 'only-owner' | 'sign-in' | 'offline' | 'retry' | 'already-pending';
export interface DeletionFailure { kind: DeletionFailureKind; title: string; message: string; /** The same request may be sent again. */ retry: boolean }
const codeOf = (error: unknown) => typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';

/** Friendly copy for each way the request can fail. Server text is never shown. `already-pending` is not an error for the person: the screen treats it as done. */
export function deletionFailure(error: unknown): DeletionFailure {
  const code = codeOf(error);
  if (code === 'ACCOUNT_HAS_ACTIVE_ORDER') return { kind: 'active-order', title: "Your order isn't finished yet", message: 'You can delete your account once your order is delivered or cancelled. Nothing has been deleted.', retry: false };
  if (code === 'ONLY_OWNER') return { kind: 'only-owner', title: 'Add another owner first', message: "This account is the only owner of a restaurant, so it can't be deleted yet. Add another owner in the owners' app, then try again. Nothing has been deleted.", retry: false };
  if (code === 'ACCOUNT_LIFECYCLE_PENDING') return { kind: 'already-pending', title: deletedNotice.title, message: deletedNotice.message, retry: false };
  if (code === 'SIGN_IN_REQUIRED' || code === 'SESSION_CHANGED') return { kind: 'sign-in', title: 'Sign in again', message: 'Your sign-in has ended. Sign in again, then delete your account. Nothing has been deleted.', retry: false };
  if (classifyFailure(error) === 'offline') return { kind: 'offline', title: "You're offline", message: 'Connect to the internet and try again. It is safe to repeat.', retry: true };
  return { kind: 'retry', title: "We couldn't delete your account", message: 'Something went wrong on our side. Please try again. It is safe to repeat.', retry: true };
}

export interface KeyStorage { removeItem(key: string): Promise<void> }
/** Removes this phone's saved data for the account. A key that cannot be removed (blocked or full storage) never stops the rest or the sign-out; the failures are returned. */
export async function clearLocalKeys(storage: KeyStorage, keys: readonly string[]): Promise<string[]> {
  const failed: string[] = [];
  for (const key of new Set(keys)) { try { await storage.removeItem(key); } catch { failed.push(key); } }
  return failed;
}

/**
 * Which keys to clear. The cart and the checkout attempt are one per restaurant on the device, not per account: they go only when the account
 * being deleted is still the one signed in (or nobody is). If another account has signed in meanwhile they are that account's now, so only the
 * deleted account's own keys go.
 */
export function keysToClear(deviceWide: readonly string[], accountScoped: readonly string[], requesterId: string, currentUserId: string | null): string[] {
  return currentUserId === null || currentUserId === requesterId ? [...deviceWide, ...accountScoped] : [...accountScoped];
}
