import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { OrderBudgetError, type MarketServices, type OrderBudget } from '@market/services';
import { MarketButton, MarketStatus } from './components';
import { AccessiblePanel, capturePanelFocus, restorePanelFocus } from './AccessiblePanel';
import { MarketIcon } from './MarketIcons';
import { useMarketFonts, useMarketTheme } from './theme';
import { checkOwnerPhone, endingText, isOwnerLock, lockCopy } from './owner-members-model';

// Owners' "Customer order limit" screen (#216), opened from Settings. An owner looks a customer up by the number they sign in with and,
// if they were stopped by mistake, resets their hourly order limit for THIS restaurant. The server is the authority: it only finds
// customers of this restaurant and answers the same for every other number, so this screen never says whether an account exists.
export const budgetCopy = {
  intro: 'Customers can place a limited number of orders each hour. If someone was stopped by mistake, look them up here and reset their limit.',
  fieldLabel: 'Customer\'s mobile number',
  fieldHint: 'The number they sign in with.',
  notFound: 'No customer found for this restaurant. Check the number and try again.',
  failed: 'Could not check the limit. Check your connection and try again.',
  resetFailed: 'Could not reset the limit. Check your connection and try again.',
  nothingToReset: 'Nothing to reset. This customer can order now.',
  resetBody: 'They can place orders again straight away. Their existing orders are kept, and this reset is recorded.',
  resetTitle: (ending: string) => `Reset the order limit for the number ${ending}?`,
  resetDone: (ending: string) => `Limit reset. The customer ${ending} can order again.`,
} as const;

type Outcome = { kind: 'idle' } | { kind: 'found'; budget: OrderBudget } | { kind: 'notFound' } | { kind: 'problem'; message: string } | { kind: 'locked'; message: string };
const cancelId = 'order-budget-reset-cancel';
const time = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
/** "ending 3210 · 12 of 50 orders in the last hour" */
export const budgetLine = (budget: OrderBudget) => `${endingText(budget.phoneLast4)} · ${budget.used} of ${budget.limit} ${budget.limit === 1 ? 'order' : 'orders'} in the last hour`;
/** When the oldest counted order leaves the window, e.g. "The oldest of these orders is an hour old at 4:35 pm." */
export const budgetWindowLine = (budget: OrderBudget) => budget.used > 0 && budget.windowResetsAt && !Number.isNaN(Date.parse(budget.windowResetsAt))
  ? `${budget.used >= budget.limit ? 'The next order can be placed at' : 'The oldest of these orders leaves the hour at'} ${time.format(new Date(budget.windowResetsAt)).replace(/\s?([AP]M)$/i, (_, m: string) => ` ${m.toLowerCase()}`)}.` : null;
const problemOf = (error: unknown, fallback: string): Outcome => isOwnerLock(error) ? { kind: 'locked', message: lockCopy(error) }
  : { kind: 'problem', message: error instanceof OrderBudgetError && error.code !== 'UNAVAILABLE' && error.code !== 'INVALID_RESPONSE' ? error.message : fallback };

export function OwnerOrderBudget({ services, onBack }: { services: MarketServices; onBack: () => void }) {
  const { colors } = useMarketTheme();
  const fonts = useMarketFonts();
  const insets = useSafeAreaInsets();
  const [phone, setPhone] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });
  const [checking, setChecking] = useState(false), [resetting, setResetting] = useState(false), [asking, setAsking] = useState(false);
  const [sheetProblem, setSheetProblem] = useState('');
  const [notice, setNotice] = useState('');
  const phoneRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const requestId = useRef(0), busy = useRef(false), mounted = useRef(true), opener = useRef<HTMLElement | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; requestId.current++; }; }, []);
  // A new services object (another account) clears everything on screen.
  useEffect(() => { setOutcome({ kind: 'idle' }); setPhone(''); setNotice(''); setAsking(false); }, [services]);

  const body = (size = 15) => ({ color: colors.ink, fontSize: size, lineHeight: Math.round(size * 1.45), ...(fonts.body ? { fontFamily: fonts.body } : {}) });
  const bold = fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const };
  const muted = { ...body(13), color: colors.muted };
  const locked = outcome.kind === 'locked' ? outcome.message : '';
  const found = outcome.kind === 'found' ? outcome.budget : null;

  const check = async () => {
    if (busy.current || locked) return;
    setNotice(''); setFieldError('');
    const checked = checkOwnerPhone(phone);
    if (!checked.ok) { setFieldError(checked.message); setOutcome({ kind: 'idle' }); setTimeout(() => phoneRef.current?.focus?.(), 0); return; }
    const id = ++requestId.current;
    busy.current = true; setChecking(true); setOutcome({ kind: 'idle' });
    try {
      const budget = await services.checkOrderBudget(checked.digits);
      if (!mounted.current || id !== requestId.current) return;
      setOutcome(budget ? { kind: 'found', budget } : { kind: 'notFound' });
    } catch (error) {
      if (mounted.current && id === requestId.current) setOutcome(problemOf(error, budgetCopy.failed));
    } finally { busy.current = false; if (mounted.current) setChecking(false); }
  };
  const ask = () => { if (busy.current || !found) return; opener.current = capturePanelFocus(); setNotice(''); setSheetProblem(''); setAsking(true); };
  const closeSheet = () => { if (busy.current) return; setAsking(false); setSheetProblem(''); restorePanelFocus(opener.current); };
  const confirmReset = async () => {
    if (busy.current || !found) return;
    const checked = checkOwnerPhone(phone);
    if (!checked.ok) return;
    busy.current = true; setResetting(true); setSheetProblem('');
    try {
      const budget = await services.resetOrderBudget(checked.digits);
      if (!mounted.current) return;
      setAsking(false);
      if (budget) { setOutcome({ kind: 'found', budget }); setNotice(budgetCopy.resetDone(endingText(budget.phoneLast4) ?? '')); }
      else setOutcome({ kind: 'notFound' });
      if (Platform.OS === 'web') setTimeout(() => phoneRef.current?.focus?.(), 50);
    } catch (error) {
      if (!mounted.current) return;
      const next = problemOf(error, budgetCopy.resetFailed);
      if (next.kind === 'locked') { setAsking(false); setOutcome(next); } else setSheetProblem(next.kind === 'problem' ? next.message : budgetCopy.resetFailed);
    } finally { busy.current = false; if (mounted.current) setResetting(false); }
  };

  const errorId = 'order-budget-phone-error', hintId = 'order-budget-phone-hint';
  const formDisabled = checking || !!locked;
  const alertBox = (message: string) => <View role="alert" accessibilityRole="alert" style={{ padding: 12, borderRadius: 12, backgroundColor: colors.warningTint }}><Text style={{ ...body(14), color: colors.warning, ...bold }}>{message}</Text></View>;
  const windowLine = found ? budgetWindowLine(found) : null;

  return <View style={{ flex: 1 }}>
    <View style={{ backgroundColor: colors.background, borderBottomWidth: 1, borderBottomColor: colors.border, paddingTop: insets.top }}>
      <View style={{ width: '100%', maxWidth: 600, alignSelf: 'center', minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12 }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back to Settings" onPress={onBack} style={({ pressed }) => ({ width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.6 : 1 })}><MarketIcon name="back" color={colors.ink} size={22} /></Pressable>
        <Text accessibilityRole="header" aria-level={1} numberOfLines={1} style={{ flex: 1, color: colors.ink, fontSize: 24, lineHeight: 32, ...(fonts.heading ? { fontFamily: fonts.heading } : { fontWeight: '700' as const }) }}>Customer order limit</Text>
      </View>
    </View>
    <ScrollView style={{ flex: 1, backgroundColor: colors.page }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ width: '100%', maxWidth: 600, alignSelf: 'center', paddingHorizontal: 20, paddingVertical: 20, gap: 16 }}>
      {locked ? <MarketStatus kind="error" title="Sign in again" message={locked} /> : <>
        <Text style={body(14)}>{budgetCopy.intro}</Text>
        <View style={{ gap: 8 }}>
          <Text nativeID="order-budget-phone-label" style={{ ...body(15), ...bold }}>{budgetCopy.fieldLabel}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 52, borderWidth: fieldError ? 2 : 1, borderColor: fieldError ? colors.danger : colors.fieldBorder, borderRadius: 14, backgroundColor: colors.surface, paddingHorizontal: 14, gap: 8 }}>
            <Text aria-hidden style={{ ...body(16), ...bold }}>+91</Text>
            <TextInput ref={phoneRef} value={phone} editable={!formDisabled} onChangeText={value => { setPhone(value); setFieldError(''); setNotice(''); setOutcome(current => current.kind === 'locked' ? current : { kind: 'idle' }); }} onSubmitEditing={() => void check()}
              inputMode="tel" keyboardType="phone-pad" maxLength={20} placeholder="10-digit number" placeholderTextColor={colors.muted} accessibilityLabel={budgetCopy.fieldLabel} aria-labelledby="order-budget-phone-label"
              aria-invalid={fieldError ? true : undefined} aria-describedby={fieldError ? `${errorId} ${hintId}` : hintId} autoComplete="off" autoCorrect={false} returnKeyType="search"
              style={{ flex: 1, minHeight: 50, color: colors.ink, fontSize: 16, ...(fonts.body ? { fontFamily: fonts.body } : {}), ...({ outlineStyle: 'none' } as object) }} />
          </View>
          {fieldError ? <Text nativeID={errorId} role="alert" accessibilityRole="alert" style={{ ...body(14), color: colors.danger }}>{fieldError}</Text> : null}
          <Text nativeID={hintId} style={muted}>{budgetCopy.fieldHint}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={checking ? 'Checking' : 'Check'} accessibilityState={{ disabled: formDisabled, busy: checking }} aria-busy={checking} disabled={formDisabled} onPress={() => void check()}
          style={({ pressed }) => ({ minHeight: 52, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primary, opacity: formDisabled ? 0.5 : pressed ? 0.85 : 1 })}>
          <Text style={{ color: colors.onPrimary, fontSize: 16, ...bold }}>{checking ? 'Checking…' : 'Check'}</Text>
        </Pressable>
        {checking ? <MarketStatus kind="loading" title="Checking the limit" /> : null}
        {outcome.kind === 'notFound' ? <View role="status" accessibilityRole="text" accessibilityLiveRegion="polite" style={{ padding: 16, borderRadius: 16, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface }}><Text style={body(15)}>{budgetCopy.notFound}</Text></View> : null}
        {outcome.kind === 'problem' ? alertBox(outcome.message) : null}
        {found ? <View style={{ padding: 16, borderRadius: 16, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, gap: 12 }}>
          <Text role="status" accessibilityRole="text" accessibilityLiveRegion="polite" style={{ ...body(16), ...bold }}>{budgetLine(found)}</Text>
          {windowLine ? <Text style={muted}>{windowLine}</Text> : null}
          {found.used > 0
            ? <Pressable accessibilityRole="button" accessibilityLabel="Reset limit" disabled={resetting} onPress={ask} style={({ pressed }) => ({ minHeight: 52, borderRadius: 14, alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: colors.danger, opacity: pressed ? 0.7 : 1 })}>
              <Text style={{ color: colors.danger, fontSize: 16, ...bold }}>Reset limit</Text>
            </Pressable>
            : <Text style={muted}>{budgetCopy.nothingToReset}</Text>}
        </View> : null}
      </>}
      <Text role="status" accessibilityRole="text" accessibilityLiveRegion="polite" style={{ ...body(15), color: colors.positive, ...bold, ...(notice ? {} : { height: 0, overflow: 'hidden' }) }}>{notice}</Text>
    </ScrollView>
    {asking && found ? <ResetSheet ending={endingText(found.phoneLast4) ?? ''} resetting={resetting} problem={sheetProblem} onCancel={closeSheet} onConfirm={() => void confirmReset()} /> : null}
  </View>;
}

/** The confirmation sheet. Cancel is the safe default: it takes focus first, and Escape and the Android back button also choose it. */
function ResetSheet({ ending, resetting, problem, onCancel, onConfirm }: { ending: string; resetting: boolean; problem: string; onCancel: () => void; onConfirm: () => void }) {
  const { colors } = useMarketTheme();
  const fonts = useMarketFonts();
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const take = () => document.getElementById(cancelId)?.focus();
    const strayed = () => { const active = document.activeElement; return !active || active === document.body || active.getAttribute('role') === 'heading'; };
    take();
    const frame = requestAnimationFrame(() => { if (strayed()) take(); });
    const later = [250, 700].map(delay => setTimeout(() => { if (strayed()) take(); }, delay));
    return () => { cancelAnimationFrame(frame); later.forEach(clearTimeout); };
  }, []);
  const bold = fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const };
  return <AccessiblePanel title={budgetCopy.resetTitle(ending)} sheet initialFocusId={cancelId} closeDisabled={resetting} onClose={onCancel}>
    <Text style={{ color: colors.ink, fontSize: 15, lineHeight: 22, ...(fonts.body ? { fontFamily: fonts.body } : {}) }}>{budgetCopy.resetBody}</Text>
    {problem ? <View role="alert" accessibilityRole="alert" style={{ padding: 12, borderRadius: 12, backgroundColor: colors.warningTint }}><Text style={{ color: colors.warning, fontSize: 14, lineHeight: 20, ...bold }}>{problem}</Text></View> : null}
    <MarketButton nativeID={cancelId} label="Cancel" onPress={onCancel} disabled={resetting} />
    <Pressable accessibilityRole="button" accessibilityLabel={resetting ? 'Resetting' : 'Reset'} accessibilityState={{ disabled: resetting, busy: resetting }} disabled={resetting} onPress={onConfirm}
      style={({ pressed }) => ({ minHeight: 48, paddingHorizontal: 22, paddingVertical: 12, alignItems: 'center', justifyContent: 'center', borderRadius: 14, backgroundColor: colors.danger, opacity: resetting ? 0.6 : pressed ? 0.85 : 1 })}>
      <Text style={{ color: '#FFFFFF', fontSize: 15, lineHeight: 22, ...bold }}>{resetting ? 'Resetting…' : 'Reset'}</Text>
    </Pressable>
  </AccessiblePanel>;
}
