import { OwnerMembershipError, ServiceError, type OwnerEvent } from '@market/services';
import { checkOwnerName } from './owner-name-model.ts';

// Pure model for the owners' "Owners" screen (#59, slice C3): add and remove other owners. The server (list_owners,
// remove_owner and the add-owner function) is the authority; this maps its typed errors to what an owner sees and
// formats the last-four-digit phone, dates and history lines. A full phone number is never available to the client.
export const OWNER_PHONE_DIGITS = 10;

export type AddProblem =
  | { kind: 'name' | 'phone'; message: string }
  | { kind: 'form'; message: string; retryable: boolean }
  | { kind: 'lock'; message: string };
export type RemoveProblem = { kind: 'form'; message: string; retryable: boolean; reload: boolean } | { kind: 'lock'; message: string };

export const ownerCopy = {
  intro: 'Owners can see every order, customers\' names and phone numbers, and change the menu. Only add people you trust.',
  signInNote: 'They sign in to the owners\' app with this number and a WhatsApp code.',
  confirmNote: 'Only add numbers you\'ve confirmed with the person.',
  removeNote: 'Removing someone ends their owner access to this restaurant straight away. At least one owner must remain.',
  added: 'Owner added',
  removed: 'Owner removed',
  nameRequired: 'Enter the owner\'s name.',
  loadFailed: 'Could not load the owners. Check your connection and try again.',
  reloadFailed: 'Could not refresh the owners. This list may be out of date.',
  locked: 'Your session ended. Sign in again.',
  accessLost: 'You are no longer an owner of this restaurant. Sign in again.',
  accountChanged: 'Your account changed. Reload the app, then try again.',
  addFailed: 'Could not add the owner. Check your connection and try again.',
  removeFailed: 'Could not remove the owner. Check your connection and try again.',
  unconfirmed: 'We could not confirm this change. Check the list, then try again.',
  rateLimited: 'Too many owners were added recently. Try again later.',
  pendingDeletion: 'This person\'s account is being deleted.',
  removeTitle: (name: string) => `Remove ${name} as an owner?`,
  removeBody: 'They\'ll lose owner access to this restaurant only. Their customer account isn\'t affected.',
} as const;

/** Normalise a typed or pasted Indian mobile to its 10 digits, or null. Accepts +91, 91 and a leading 0, like the services do. */
export function checkOwnerPhone(raw: string): { ok: true; digits: string } | { ok: false; message: string } {
  const bad = { ok: false as const, message: 'Enter a 10-digit Indian mobile number.' };
  const text = raw.trim();
  if (!/^\+?[0-9 ().-]+$/.test(text)) return bad;
  let digits = text.replace(/[ ().-]/g, '');
  if (digits.startsWith('+91')) digits = digits.slice(3);
  else if (digits.startsWith('+')) return bad;
  else if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9][0-9]{9}$/.test(digits) ? { ok: true, digits } : bad;
}

/** Check the add form before anything is sent. The name rules are the "Your name" ones (trim, 1-120 code points). */
export function checkAddOwnerForm(name: string, phone: string): { ok: true; name: string; phone: string } | { ok: false; errors: { name?: string; phone?: string } } {
  const errors: { name?: string; phone?: string } = {};
  const checkedName = checkOwnerName(name), checkedPhone = checkOwnerPhone(phone);
  if (!checkedName.ok) errors.name = name.trim() ? checkedName.message : ownerCopy.nameRequired;
  if (!checkedPhone.ok) errors.phone = checkedPhone.message;
  return checkedName.ok && checkedPhone.ok ? { ok: true, name: checkedName.name, phone: checkedPhone.digits } : { ok: false, errors };
}

/** "ending 3210", or null when the number is not known (a deleted account). */
export const endingText = (last4: string | null | undefined): string | null => last4 ? `ending ${last4}` : null;

const dayFormat = (withYear: boolean) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}) });
const yearOf = (date: Date) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', year: 'numeric' }).format(date);
/** "2 Nov" in India time, with the year when it is not this year ("2 Nov 2025"). */
export function ownerDate(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return dayFormat(yearOf(date) !== yearOf(now)).format(date);
}

/** One owner's detail line: "ending 3210 · Added 2 Nov". */
export function ownerDetail(member: { phoneLast4: string | null; addedAt: string }, now: Date = new Date()): string {
  return [endingText(member.phoneLast4), member.addedAt ? `Added ${ownerDate(member.addedAt, now)}` : null].filter(Boolean).join(' · ');
}

/** One history line: "<actor> added <target> (ending 1234) · 2 Nov". "Former owner" is shown as stored. */
export function ownerEventLine(event: OwnerEvent, now: Date = new Date()): string {
  const ending = endingText(event.targetPhoneLast4);
  return `${event.actorName} ${event.action} ${event.targetName}${ending ? ` (${ending})` : ''} · ${ownerDate(event.createdAt, now)}`;
}

// ServiceError.code already carries the backend code (INVALID_PHONE, LAST_USABLE_OWNER, ...).
const codeOf = (error: unknown): string => error instanceof ServiceError ? error.code : '';

/** True when the failure means access or the account changed: the screen locks and shows no owner data. */
export const isOwnerLock = (error: unknown): boolean => ['SIGN_IN_REQUIRED', 'OWNER_ACCESS_REQUIRED', 'SESSION_CHANGED'].includes(codeOf(error));
export function lockCopy(error: unknown): string {
  const code = codeOf(error);
  return code === 'OWNER_ACCESS_REQUIRED' ? ownerCopy.accessLost : code === 'SESSION_CHANGED' ? ownerCopy.accountChanged : ownerCopy.locked;
}

/** Map an add-owner failure to a field error, a retry or try-later message, or a lock. */
export function addOwnerProblem(error: unknown): AddProblem {
  const code = codeOf(error);
  if (isOwnerLock(error)) return { kind: 'lock', message: lockCopy(error) };
  if (code === 'INVALID_PHONE') return { kind: 'phone', message: 'Enter a 10-digit Indian mobile number.' };
  if (code === 'INVALID_DISPLAY_NAME') return { kind: 'name', message: 'Enter a name of 1 to 120 characters without control or invisible characters.' };
  if (code === 'ALREADY_OWNER') return { kind: 'phone', message: 'This person is already an owner.' };
  if (code === 'TARGET_PENDING_DELETION') return { kind: 'phone', message: ownerCopy.pendingDeletion };
  if (code === 'RATE_LIMITED') return { kind: 'form', message: ownerCopy.rateLimited, retryable: true };
  if (error instanceof OwnerMembershipError && error.retryable) return { kind: 'form', message: ownerCopy.addFailed, retryable: true };
  if (code === 'INVALID_RESPONSE') return { kind: 'form', message: ownerCopy.unconfirmed, retryable: false };
  return { kind: 'form', message: ownerCopy.addFailed, retryable: true };
}

/** Map a remove-owner failure. `reload` asks the screen to refresh the list because it is out of date. */
export function removeOwnerProblem(error: unknown): RemoveProblem {
  const code = codeOf(error);
  if (isOwnerLock(error)) return { kind: 'lock', message: lockCopy(error) };
  if (code === 'LAST_USABLE_OWNER') return { kind: 'form', message: 'You cannot remove the last owner. The restaurant needs at least one other owner whose account is not being deleted.', retryable: false, reload: false };
  if (code === 'TARGET_NOT_OWNER' || code === 'INVALID_TARGET') return { kind: 'form', message: 'This person is no longer an owner. The list has been reloaded.', retryable: false, reload: true };
  if (code === 'CANNOT_REMOVE_SELF') return { kind: 'form', message: 'You cannot remove yourself. Ask another owner to do it.', retryable: false, reload: false };
  if (code === 'INVALID_RESPONSE') return { kind: 'form', message: ownerCopy.unconfirmed, retryable: false, reload: true };
  return { kind: 'form', message: code === 'RATE_LIMITED' ? 'Too many changes. Try again later.' : ownerCopy.removeFailed, retryable: true, reload: false };
}
