import { useEffect, useReducer, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, findNodeHandle, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { RESEND_COOLDOWN_SECONDS, cooldownDeadline, cooldownRemaining, formatAccountPhone, formatCountdown, formatPhone, normalizeIndianMobile } from '@market/core';
import { MarketButton, MarketField } from './components';
import { sameIdentity } from './checkout-state';
import { useDiscardGuard } from './DiscardGuard';
import { advancePhoneChange, codeIsComplete, codeSentAnnouncement, initialPhoneChange, numberFieldProblem, phoneChangeFailure, phoneChangeIsDirty, type PhoneChangeAction, type PhoneChangeFailure } from './phone-change-model';
import { useMarketFonts, useMarketTheme } from './theme';
import type { useMarket } from './useMarket';

type Market = ReturnType<typeof useMarket>;
type Input = ComponentRef<typeof TextInput>;
const hiddenText = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 } as const;

export function focusNode(node: unknown) {
  if (Platform.OS === 'web') (node as HTMLElement | null)?.focus?.();
  else { const handle = findNodeHandle(node as never); if (handle != null) AccessibilityInfo.setAccessibilityFocus(handle); }
}

/** The resend wait, as on the sign-in screens (30 s, a deadline checked against the clock). It belongs to the number the code went to. */
function useCooldown(onElapsed: () => void) {
  const [cooldown, setCooldown] = useState<{ phone: string; until: number } | null>(null), [now, setNow] = useState(() => Date.now());
  const elapsed = useRef(onElapsed); elapsed.current = onElapsed;
  useEffect(() => {
    if (!cooldown || cooldownRemaining(cooldown.until, Date.now()) === 0) return;
    const tick = setInterval(() => { const t = Date.now(); setNow(t); if (cooldownRemaining(cooldown.until, t) === 0) { clearInterval(tick); elapsed.current(); } }, 500);
    return () => clearInterval(tick);
  }, [cooldown]);
  const start = (phone: string, seconds = RESEND_COOLDOWN_SECONDS) => { const t = Date.now(); setNow(t); setCooldown({ phone, until: cooldownDeadline(t, seconds) }); };
  return { remainingFor: (phone: string | null) => cooldown && phone && cooldown.phone === phone ? cooldownRemaining(cooldown.until, now) : 0, start };
}

/**
 * Change number (#45), shown in place of the Edit profile form. Enter the new number; when the sign-in is not fresh the server says so and the
 * customer first proves the CURRENT number with a WhatsApp code (a fresh login replaces the session, then the new number's code is sent for them);
 * then the code for the new number confirms the change. Leaving at any step changes nothing. `onClose` gets the new number's display text on success.
 */
export function PhoneChange({ market, onClose }: { market: Market; onClose: (changed?: string) => void }) {
  const { colors } = useMarketTheme(); const fonts = useMarketFonts(); const { services } = market;
  const [state, dispatch] = useReducer(advancePhoneChange, initialPhoneChange);
  const [busy, setBusy] = useState(false), [announce, setAnnounce] = useState('');
  const heading = useRef<ComponentRef<typeof Text>>(null), numberInput = useRef<Input>(null), codeInput = useRef<Input>(null);
  const alive = useRef(true), working = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const cooldown = useCooldown(() => setAnnounce('You can send a new code now.'));
  const currentPhone = market.session?.user.phone, current = normalizeIndianMobile(currentPhone ?? ''), currentShown = formatAccountPhone(currentPhone) ?? '';
  const guard = useDiscardGuard(phoneChangeIsDirty(state), () => onClose(), busy);
  const bold = fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const };
  const heads = fonts.heading ? { fontFamily: fonts.heading } : { fontWeight: '700' as const };

  // Focus follows the step: the code field when one is wanted, otherwise the heading (so a screen reader hears where it is).
  const wantsCode = state.step === 'code' || (state.step === 'reauth' && state.proofSent);
  const latest = useRef(state); latest.current = state;
  useEffect(() => {
    // A step that arrived with a problem puts focus on the field to fix instead (below), so this does not take it back.
    const timer = setTimeout(() => { if (!latest.current.failure) focusNode(wantsCode ? codeInput.current : heading.current); }, 50);
    return () => clearTimeout(timer);
  }, [state.step, wantsCode]);
  // Focus goes to the field with the problem once it is on screen (a step change may be rendering at the same time).
  const [focusOn, setFocusOn] = useState<{ target: 'number' | 'code'; n: number } | null>(null);
  useEffect(() => { if (focusOn) focusNode(focusOn.target === 'number' ? numberInput.current : codeInput.current); }, [focusOn]);
  const failed = (failure: PhoneChangeFailure) => {
    dispatch({ type: 'failed', failure });
    if (failure.kind === 'field' || failure.kind === 'code') setFocusOn(previous => ({ target: failure.kind === 'field' ? 'number' : 'code', n: (previous?.n ?? 0) + 1 }));
  };
  /** One request at a time; an answer for another account (or after leaving) is dropped. */
  const guarded = async <T,>(work: () => Promise<T>, done: (value: T) => void, action: PhoneChangeAction) => {
    if (working.current) return false;
    working.current = true; setBusy(true); const started = market.identity.current; let ok = false;
    try {
      const value = await work();
      if (alive.current && sameIdentity(started, market.identity.current)) { done(value); ok = true; }
    } catch (error) {
      if (alive.current && sameIdentity(started, market.identity.current)) {
        const failure = phoneChangeFailure(error, action);
        if (failure.kind === 'reauth') { dispatch({ type: 'proof-needed' }); setAnnounce(''); } else failed(failure);
      }
    } finally { working.current = false; if (alive.current) setBusy(false); }
    return ok;
  };

  const sendToNewNumber = (target: string) => guarded(() => services.auth.startPhoneChange(target), () => {
    cooldown.start(target); setAnnounce(codeSentAnnouncement(formatPhone(target))); dispatch({ type: 'code-sent', target });
  }, 'start');
  const typedNumber = numberFieldProblem(state.field, currentPhone);
  const submitNumber = () => {
    if (busy || cooldown.remainingFor(typedNumber.target) > 0) return;
    if (!typedNumber.target) { failed({ message: typedNumber.message, kind: 'field' }); return; }
    void sendToNewNumber(typedNumber.target);
  };
  const confirm = () => {
    if (busy) return;
    if (!codeIsComplete(state.code)) { failed(phoneChangeFailure({ code: 'WRONG_OR_EXPIRED_CODE' }, 'confirm')); return; }
    const target = state.target; if (!target) return;
    void guarded(() => services.auth.confirmPhoneChange(target, state.code), session => { onClose(formatAccountPhone(session.user.phone) ?? formatPhone(target)); }, 'confirm');
  };
  const sendProof = () => {
    if (busy) return;
    if (!current) { failed(phoneChangeFailure(null, 'proof-send')); return; }
    // A code sent a moment ago (for example before a reload) is still good: go on to the code field, with the wait Auth states.
    const request = async () => {
      try { await services.auth.requestCode(current); cooldown.start(current); }
      catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 'RESEND_COOLDOWN') throw error;
        const wait = ((error as { cause?: { retryAfterSeconds?: number | null } }).cause)?.retryAfterSeconds;
        cooldown.start(current, wait ?? RESEND_COOLDOWN_SECONDS);
      }
    };
    void guarded(request, () => { setAnnounce(codeSentAnnouncement(currentShown)); dispatch({ type: 'proof-sent' }); }, 'proof-send');
  };
  const verifyProof = () => {
    if (busy || !current) return;
    if (!codeIsComplete(state.code)) { failed(phoneChangeFailure({ code: 'WRONG_OR_EXPIRED_CODE' }, 'proof-verify')); return; }
    void (async () => {
      const proved = await guarded(() => services.auth.verifyCode(current, state.code), () => dispatch({ type: 'proved' }), 'proof-verify');
      // The fresh login is in place: send the new number its code at once, so the customer does not type it twice.
      if (proved && alive.current && typedNumber.target) await sendToNewNumber(typedNumber.target);
    })();
  };
  const resend = () => {
    if (state.step === 'code' && state.target) void sendToNewNumber(state.target);
    else sendProof();
  };

  const target = state.step === 'code' ? state.target : state.step === 'reauth' ? current : typedNumber.target;
  const remaining = cooldown.remainingFor(target);
  const problem = state.failure;
  const fieldProblem = problem && (problem.kind === 'field' || problem.kind === 'code') ? problem.message : '';
  const otherProblem = problem && problem.kind !== 'field' && problem.kind !== 'code' && problem.message ? problem.message : '';
  const alert = <View role="alert" accessibilityLiveRegion="polite" style={{ minHeight: otherProblem ? undefined : 0 }}>{otherProblem ? <Text style={{ color: colors.danger, fontSize: 15, lineHeight: 23 }}>{otherProblem}</Text> : null}</View>;
  const link = (label: string, onPress: () => void, name = label) => <Pressable accessibilityRole="button" accessibilityLabel={name} disabled={busy} accessibilityState={{ disabled: busy }} onPress={onPress} style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' }}><Text style={{ color: colors.primary, fontSize: 15, textDecorationLine: 'underline', opacity: busy ? 0.5 : 1, ...bold }}>{label}</Text></Pressable>;
  const codeField = <MarketField inputRef={codeInput} label="6-digit code" value={state.code} onChangeText={value => dispatch({ type: 'edit-code', value })} error={fieldProblem}
    keyboardType="number-pad" inputMode="numeric" autoComplete="one-time-code" textContentType="oneTimeCode" maxLength={14} editable={!busy} returnKeyType="go" placeholder="······"
    onSubmitEditing={() => state.step === 'code' ? confirm() : verifyProof()} style={{ minHeight: 56, fontSize: 28, letterSpacing: 12, textAlign: 'center', ...bold }} />;
  const resendRow = <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 6 }}>
    <Text style={{ color: colors.muted, fontSize: 15, lineHeight: 23 }}>Didn&apos;t get it?</Text>
    {remaining > 0 ? <Text style={{ color: colors.ink, fontSize: 15, lineHeight: 23 }}>You can resend in <Text style={bold}>{formatCountdown(remaining)}</Text></Text> : link('Send a new code', resend)}
  </View>;
  const title = state.step === 'reauth' ? "Confirm it's you first" : state.step === 'code' ? 'Enter the code' : 'Change your number';

  return <View style={{ gap: 16 }}>
    <Text ref={heading} accessibilityRole="header" aria-level={2} {...({ tabIndex: -1 } as object)} style={{ color: colors.ink, fontSize: 22, lineHeight: 29, ...heads }}>{title}</Text>
    {state.step === 'number' ? <>
      <Text style={{ color: colors.muted, fontSize: 15, lineHeight: 23 }}>Enter the new 10-digit mobile number. We&apos;ll send a code on WhatsApp to it, and your number changes only when you enter that code.</Text>
      <MarketField inputRef={numberInput} label="New mobile number" value={state.field} onChangeText={value => dispatch({ type: 'edit-number', value })} error={fieldProblem}
        placeholder="10-digit number" keyboardType="phone-pad" inputMode="tel" autoComplete="tel-national" textContentType="telephoneNumber" maxLength={20} editable={!busy} returnKeyType="go" onSubmitEditing={submitNumber} />
      {alert}
      <MarketButton label={busy ? 'Sending…' : remaining > 0 ? `Get code in ${formatCountdown(remaining)}` : 'Get code'} disabled={busy || remaining > 0} onPress={submitNumber} />
    </> : null}
    {state.step === 'reauth' ? <>
      <Text style={{ color: colors.muted, fontSize: 15, lineHeight: 23 }}>To protect your account, first prove it&apos;s yours. {state.proofSent ? 'We sent a 6-digit code on WhatsApp to your current number ' : "We'll send a code on WhatsApp to your current number "}<Text style={{ color: colors.ink, ...bold }}>{currentShown}</Text>.</Text>
      {state.proofSent ? <>
        {codeField}{alert}{resendRow}
        <MarketButton label={busy ? 'Please wait…' : 'Verify and continue'} disabled={busy} onPress={verifyProof} />
      </> : <>
        {alert}
        <MarketButton label={busy ? 'Sending…' : remaining > 0 ? `Send code in ${formatCountdown(remaining)}` : 'Send code to current number'} disabled={busy || remaining > 0} onPress={sendProof} />
      </>}
    </> : null}
    {state.step === 'code' && state.target ? <>
      <Text style={{ color: colors.muted, fontSize: 15, lineHeight: 23 }}>We sent a 6-digit code on WhatsApp to <Text style={{ color: colors.ink, ...bold }}>{formatPhone(state.target)}</Text>.</Text>
      {link('Use a different number', () => dispatch({ type: 'other-number' }), `Use a different number, currently ${formatPhone(state.target)}`)}
      {codeField}{alert}{resendRow}
      <MarketButton label={busy ? 'Please wait…' : 'Confirm new number'} disabled={busy} onPress={confirm} />
      <View style={{ backgroundColor: colors.tint, borderRadius: 14, padding: 14 }}><Text style={{ color: colors.ink, fontSize: 14, lineHeight: 21 }}>Your number stays {currentShown || 'as it is'} until you confirm this code.</Text></View>
    </> : null}
    <MarketButton label="Cancel" variant="secondary" disabled={busy} onPress={guard.requestLeave} />
    <View role="status" accessibilityLiveRegion="polite" style={hiddenText}><Text>{announce}</Text></View>
    {guard.confirm}
  </View>;
}
