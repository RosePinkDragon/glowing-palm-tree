// Decisions and copy for Change number on Edit profile (#45), kept free of React so tests can check them. The flow: the customer enters the new
// number; if the sign-in is not fresh the server asks them first to prove the CURRENT number with a code (a fresh login); then a WhatsApp code goes
// to the new number and confirming it replaces the old one. Nothing here knows the server's wording: only the codes @market/services raises.
import { OTP_LENGTH, RESEND_COOLDOWN_SECONDS, codeFieldValue, formatCountdown, normalizeIndianMobile, otpErrorCopy, phoneFieldError, phoneFieldValue } from '@market/core';
import { accountPendingCopy } from './account-deletion-model.ts';

export type PhoneChangeStep = 'number' | 'reauth' | 'code';
/** Where a failure is shown: under the number field, on the proof step, under the code field, or as a plain message. */
export type PhoneChangeFailureKind = 'field' | 'reauth' | 'code' | 'sign-in' | 'retry';
export interface PhoneChangeFailure { message: string; kind: PhoneChangeFailureKind }
/** What was being attempted when it failed: the wording differs where "nothing changed" cannot be promised. */
export type PhoneChangeAction = 'start' | 'confirm' | 'proof-send' | 'proof-verify';

export const phoneChangeCopy = {
  numberInUse: 'That number already has an account. Use a different number.',
  sameNumber: 'That is the number on your account now. Enter a different number.',
  rateLimited: `Too many attempts. You can ask for a code for a new number up to 3 times in 15 minutes. Wait a while, then try again. Your number has not changed.`,
  signIn: 'Your sign-in has ended. Sign in again, then change your number.',
  offlineStart: 'Could not reach the server. Check your connection and try again. Your number has not changed.',
  offlineConfirm: 'Could not confirm the change. Check your connection and try again.',
  changed: 'Your account changed. Check your details and try again.',
  unavailable: 'Changing the number is not available in this app.',
  unconfirmed: 'We could not confirm the change. Check the number shown on Edit profile, then try again.',
  checkingCode: 'Checking the code…',
} as const;

/** Friendly copy for a failed step. Never echoes server text. */
export function phoneChangeFailure(error: unknown, action: PhoneChangeAction): PhoneChangeFailure {
  const code = typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';
  switch (code) {
    case 'REAUTHENTICATION_REQUIRED': return { message: '', kind: 'reauth' };
    case 'NUMBER_IN_USE': return { message: phoneChangeCopy.numberInUse, kind: 'field' };
    case 'SAME_NUMBER': return { message: phoneChangeCopy.sameNumber, kind: 'field' };
    case 'INVALID_PHONE': return { message: phoneFieldError(''), kind: 'field' };
    case 'NOT_ON_WHATSAPP': return { message: otpErrorCopy.NOT_ON_WHATSAPP, kind: action === 'proof-send' ? 'retry' : 'field' };
    case 'WRONG_OR_EXPIRED_CODE': return { message: otpErrorCopy.WRONG_OR_EXPIRED_CODE, kind: 'code' };
    case 'RATE_LIMITED': return { message: action === 'start' || action === 'confirm' ? phoneChangeCopy.rateLimited : otpErrorCopy.RATE_LIMITED, kind: 'retry' };
    case 'RESEND_COOLDOWN': return { message: otpErrorCopy.RESEND_COOLDOWN, kind: 'retry' };
    case 'SIGN_IN_REQUIRED': return { message: phoneChangeCopy.signIn, kind: 'sign-in' };
    case 'ACCOUNT_LIFECYCLE_PENDING': return { message: accountPendingCopy, kind: 'retry' };
    case 'SESSION_CHANGED': return { message: phoneChangeCopy.changed, kind: 'retry' };
    case 'CUSTOMER_REQUIRED': case 'DEMO_MODE': return { message: phoneChangeCopy.unavailable, kind: 'retry' };
    case 'INVALID_RESPONSE': return { message: phoneChangeCopy.unconfirmed, kind: 'retry' };
    default: return { message: action === 'confirm' ? phoneChangeCopy.offlineConfirm : action === 'start' ? phoneChangeCopy.offlineStart : otpErrorCopy.GENERIC, kind: 'retry' };
  }
}

export interface PhoneChangeState {
  step: PhoneChangeStep;
  /** The new number as typed: ten digits at most. */
  field: string;
  /** The new number (+91XXXXXXXXXX) the code was sent to; null before one was. */
  target: string | null;
  /** The six-digit code being typed, for the proof step or for the new number. */
  code: string;
  /** The proof step has sent its code to the current number. */
  proofSent: boolean;
  failure: PhoneChangeFailure | null;
}
export const initialPhoneChange: PhoneChangeState = { step: 'number', field: '', target: null, code: '', proofSent: false, failure: null };

export type PhoneChangeEvent =
  | { type: 'edit-number'; value: string }
  | { type: 'edit-code'; value: string }
  | { type: 'code-sent'; target: string }
  | { type: 'proof-needed' }
  | { type: 'proof-sent' }
  | { type: 'proved' }
  | { type: 'failed'; failure: PhoneChangeFailure }
  | { type: 'other-number' };

export function advancePhoneChange(state: PhoneChangeState, event: PhoneChangeEvent): PhoneChangeState {
  switch (event.type) {
    case 'edit-number': return { ...state, field: phoneFieldValue(event.value), failure: null };
    case 'edit-code': return { ...state, code: codeFieldValue(event.value), failure: null };
    case 'code-sent': return { ...state, step: 'code', target: event.target, code: '', failure: null };
    case 'proof-needed': return { ...state, step: 'reauth', proofSent: false, code: '', failure: null };
    case 'proof-sent': return { ...state, proofSent: true, code: '', failure: null };
    case 'proved': return { ...state, step: 'number', proofSent: false, code: '', failure: null };
    case 'other-number': return { ...state, step: 'number', target: null, code: '', failure: null };
    case 'failed': {
      // A number problem (in use, same, not on WhatsApp) belongs to the number field, so go back to it; a wrong code empties the code field.
      if (event.failure.kind === 'field') return { ...state, step: 'number', target: null, code: '', failure: event.failure };
      return { ...state, code: event.failure.kind === 'code' ? '' : state.code, failure: event.failure };
    }
  }
}

/** Typing something is what makes Cancel ask first: a number or a code on screen. Opening the screen and looking is not a change. */
export const phoneChangeIsDirty = (state: PhoneChangeState) => state.field !== '' || state.code !== '';

/** The number field's problem before anything is sent: malformed, or the number already on the account (no code is spent on either). */
export function numberFieldProblem(field: string, currentPhone: string | null | undefined): { target: string | null; message: string } {
  const message = phoneFieldError(field), target = normalizeIndianMobile(field);
  if (message || !target) return { target: null, message };
  const current = normalizeIndianMobile(currentPhone ?? ''); // Auth stores it without the +: "919876543210"
  return current === target ? { target: null, message: phoneChangeCopy.sameNumber } : { target, message: '' };
}

/** A code can be submitted once all six digits are in. */
export const codeIsComplete = (code: string) => code.length === OTP_LENGTH;

/** Shown beside "Send a new code" while the wait is on; the same 30 seconds as sign-in. */
export const resendWaitCopy = (seconds: number) => `You can resend in ${formatCountdown(seconds)}`;
export const cooldownNote = `You can ask for another code in ${RESEND_COOLDOWN_SECONDS} seconds.`;

/** The moment the code is sent: the same announcement for the new number and for the proof step. */
export const codeSentAnnouncement = (display: string) => `Code sent on WhatsApp to ${display}. ${cooldownNote}`;
export const successNotice = (display: string) => `Your number is now ${display}.`;
