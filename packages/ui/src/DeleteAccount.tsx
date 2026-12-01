import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, findNodeHandle, Modal, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { businesses, type BusinessSlug } from '@market/core';
import { MarketButton, MarketStatus } from './components';
import { AuthPanel } from './AuthPanel';
import { AccessiblePanel, capturePanelFocus, restorePanelFocus } from './AccessiblePanel';
import { blockedOrderLabels, blockedPageNote, blockingOrderLink, clearLocalKeys, keysToClear, deleteAccountCopy, deleteAccountEntry, deleteAccountPage, deletedNotice, deletionFailure, leaveInsteadCopy, pageDeletedNotice, type BlockingOrderLink, type DeleteAccountCopy, type DeletionFailure } from './account-deletion-model';
import { cartKey } from './cart-state';
import { attemptKey, sameIdentity } from './checkout-state';
import { leaveInsteadHint, leaveRequestKey, type LeaveLink } from './leave-model';
import { ownNameKey } from './recipient-model';
import { MarketIcon } from './MarketIcons';
import { useMarketFonts, useMarketTheme } from './theme';
import { preferenceKey } from './useNotificationPreferences';
import type { useMarket } from './useMarket';

type Market = ReturnType<typeof useMarket>;
const keepId = 'delete-account-keep';

/** Everything this phone saved for the account, in both restaurants' namespaces (guarded storage: a blocked key never stops the sign-out). */
const slugs = Object.keys(businesses) as BusinessSlug[];
const deviceWideKeys = () => slugs.flatMap(slug => [cartKey(slug), attemptKey(slug)]);
const accountKeys = (userId: string) => [...slugs.flatMap(slug => [preferenceKey(slug, 'customer', userId), leaveRequestKey(slug, userId)]), ownNameKey(userId)];

/**
 * The one confirm flow (#51), shared by the Edit profile sheet and the public /delete-account page, so both send the same single call, map every
 * failure through deletionFailure, and clean this phone the same way. The server closes the account at once (one call, safe to repeat); then this
 * phone is cleared and signed out and `onDeleted` shows the final "being deleted" state, which has to outlive the screen that asked.
 */
export function useAccountDeletion({ market, signOut, onDeleted }: { market: Market; signOut: () => Promise<void>; onDeleted: (result: { signedOut: boolean }) => void }) {
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState<DeletionFailure | null>(null);
  const sending = useRef(false);
  const userId = market.session?.user.id ?? null;
  /** The server account is already pending: this phone is cleaned and the notice shown whatever else changed. Only a still-current session is signed out. */
  const finish = async (id: string, started: typeof market.identity.current) => {
    // Sign out first: it also resets the cart draft, which writes an empty record for this account; the clean-up then removes that too.
    let signedOut = true;
    if (sameIdentity(started, market.identity.current)) { try { await signOut(); } catch { signedOut = false; } }
    await clearLocalKeys(AsyncStorage, keysToClear(deviceWideKeys(), accountKeys(id), id, market.identity.current.userId));
    setFailure(null);
    onDeleted({ signedOut });
  };
  const confirm = async () => {
    if (sending.current || !userId || market.services.mode !== 'backend') return;
    sending.current = true; setBusy(true); setFailure(null);
    const started = market.identity.current;
    let accepted = false;
    try {
      try { await market.services.requestAccountDeletion(); accepted = true; }
      catch (e) {
        const problem = deletionFailure(e);
        // Already being deleted is the outcome the person asked for: carry on to the same clean-up.
        if (problem.kind === 'already-pending') accepted = true;
        else if (sameIdentity(started, market.identity.current)) setFailure(problem);
      }
      if (accepted) await finish(userId, started);
    } finally { sending.current = false; setBusy(false); }
  };
  return { busy, failure, setFailure, confirm };
}

/**
 * The customer's restaurant links, read only while `enabled`, for the "Leave instead" hint. Anything but a successful read (not signed in, demo,
 * a failed or stale read) leaves the links unknown, and unknown shows no hint.
 */
function useLeaveInstead(market: Market, enabled: boolean) {
  const { name, businessId } = useMarketTheme();
  const [links, setLinks] = useState<LeaveLink[] | null>(null);
  const userId = market.session?.user.id ?? null, backend = market.services.mode === 'backend';
  useEffect(() => {
    if (!enabled || !userId || !backend || !market.authReady) { setLinks(null); return; }
    let active = true; const started = market.identity.current;
    void market.services.getMyRestaurants().then(rows => { if (active && sameIdentity(started, market.identity.current)) setLinks(rows); }).catch(() => { if (active) setLinks(null); });
    return () => { active = false; };
  }, [enabled, userId, backend, market.authReady, market.identityVersion, market.services, market.identity]);
  return leaveInsteadHint(links, businessId, name);
}
/**
 * Which order blocks deletion. The server refusal names none, so once a refusal is shown this reads the caller's own active orders (the existing
 * customer orders service) and picks the link; until that answers, and if it fails, the person gets "View your orders".
 */
function useBlockingOrder(market: Market, blocked: boolean): BlockingOrderLink {
  const { businessId } = useMarketTheme();
  const [link, setLink] = useState<BlockingOrderLink>({ kind: 'orders' });
  useEffect(() => {
    setLink({ kind: 'orders' });
    if (!blocked || market.services.mode !== 'backend') return;
    let active = true; const started = market.identity.current;
    void market.services.getActiveOrders({ limit: 2 }).then(page => { if (active && sameIdentity(started, market.identity.current)) setLink(blockingOrderLink(page.orders, page.nextCursor !== null, businessId)); }).catch(() => {});
    return () => { active = false; };
  }, [blocked, market.services, market.identity, businessId]);
  return link;
}
/** "Only want to stop using X? Leave X instead and keep your account for Y." The middle part is the link to the existing Leave flow. */
export function LeaveInsteadHint({ hint, onLeave }: { hint: ReturnType<typeof leaveInsteadCopy>; onLeave: () => void }) {
  const { colors } = useMarketTheme();
  return <Text testID="leave-instead-hint" style={{ color: colors.ink, fontSize: 15, lineHeight: 23 }}>{hint.question}{' '}
    <Text accessibilityRole="link" accessibilityLabel={hint.action} onPress={onLeave} style={{ color: colors.primary, fontWeight: '700', textDecorationLine: 'underline', ...(Platform.OS === 'web' ? { cursor: 'pointer' } as object : {}) }}>{hint.action}</Text>{' '}{hint.rest}</Text>;
}

/** What is deleted and what is kept: the same points in the sheet and on the page. */
export function DeletionPoints({ copy }: { copy: DeleteAccountCopy }) {
  const { colors } = useMarketTheme();
  return <>{copy.points.map(point => <View key={point.heading} style={{ gap: 2 }}>
    <Text accessibilityRole="header" aria-level={2} style={{ color: colors.ink, fontSize: 15, lineHeight: 22, fontWeight: '700' }}>{point.heading}</Text>
    <Text style={{ color: colors.muted, fontSize: 15, lineHeight: 23 }}>{point.text}</Text>
  </View>)}</>;
}
/** The error text of a retryable failure, above "Try again". */
export function DeletionRetryNote({ failure }: { failure: DeletionFailure }) {
  const { colors } = useMarketTheme();
  return <Text accessibilityRole="alert" accessibilityLiveRegion="polite" role="alert" style={{ color: colors.danger, fontSize: 15, lineHeight: 23 }}>{`${failure.title}. ${failure.message}`}</Text>;
}
export function DestructiveButton({ label, busy, onPress }: { label: string; busy: boolean; onPress: () => void }) {
  const { colors } = useMarketTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: busy, busy }} disabled={busy} onPress={onPress}
    style={({ pressed }) => ({ minHeight: 48, paddingHorizontal: 22, paddingVertical: 12, alignItems: 'center', justifyContent: 'center', borderRadius: 14, backgroundColor: colors.danger, opacity: busy ? 0.6 : pressed ? 0.85 : 1, ...(Platform.OS === 'web' ? { cursor: busy ? 'default' : 'pointer' } as object : {}) })}>
    <Text style={{ color: '#FFFFFF', fontSize: 15, lineHeight: 22, fontWeight: '700' }}>{label}</Text>
  </Pressable>;
}
/**
 * A refusal that is not a retry (an active order, the only owner, an ended sign-in): its explanation and way forward, nothing deleted. The primary button
 * takes focus when this appears, because the confirm button that had it is gone (web).
 */
export function DeletionBlocked({ failure, order = { kind: 'orders' }, title = false, onOrders, onOrder, onSignIn, onDismiss }: { failure: DeletionFailure; /** Which order blocks it, when known: a link straight to it instead of the orders list. */ order?: BlockingOrderLink; /** Show the failure's title as a heading (the page; the sheet already has it as its title). */ title?: boolean; onOrders: () => void; onOrder?: (path: string) => void; onSignIn: () => void; onDismiss: () => void }) {
  const { colors } = useMarketTheme();
  useEffect(() => { if (Platform.OS === 'web') { const id = setTimeout(() => document.getElementById(keepId)?.focus(), 0); return () => clearTimeout(id); } }, [failure.kind]);
  return <>
    {title ? <Text accessibilityRole="header" aria-level={2} style={{ color: colors.ink, fontSize: 20, lineHeight: 28, fontWeight: '700' }}>{failure.title}</Text> : null}
    {failure.kind === 'active-order' && order.kind === 'order' ? <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24, fontWeight: '700' }}>{order.line}</Text> : null}
    <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ color: colors.ink, fontSize: 16, lineHeight: 24 }}>{failure.message}</Text>
    {failure.kind === 'active-order' && title ? <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24 }}>{blockedPageNote}</Text> : null}
    {failure.kind === 'active-order' ? <MarketButton nativeID={keepId} label={order.kind === 'order' ? (title ? blockedOrderLabels.page : blockedOrderLabels.sheet) : blockedOrderLabels.list} onPress={() => order.kind === 'order' && onOrder ? onOrder(order.path) : onOrders()} /> : null}
    {failure.kind === 'sign-in' ? <MarketButton nativeID={keepId} label="Sign in" onPress={onSignIn} /> : null}
    <MarketButton nativeID={failure.kind === 'only-owner' ? keepId : undefined} label="OK" variant="secondary" onPress={onDismiss} />
  </>;
}

/**
 * "Delete my account" (#51): a quiet row on Edit profile that opens a warning sheet.
 * Keep my account is the focused, safe choice; the destructive button is a second, separate step, never a checkbox.
 */
export function DeleteAccount({ market, signOut, onDeleted, go, login }: { market: Market; signOut: () => Promise<void>; onDeleted: (result: { signedOut: boolean }) => void; go: (path: string) => void; login: (next: string) => void }) {
  const { colors, name, businessId } = useMarketTheme(); const fonts = useMarketFonts();
  const other = Object.values(businesses).map(business => business.name).find(value => value !== name) ?? name;
  const copy = deleteAccountCopy(name, other);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  const { busy, failure, setFailure, confirm } = useAccountDeletion({ market, signOut, onDeleted: result => { setOpen(false); onDeleted(result); } });
  const close = () => { if (busy) return; setOpen(false); setFailure(null); restorePanelFocus(trigger.current); };
  const blocked = failure && !failure.retry ? failure : null, retryable = failure?.retry ? failure : null;
  const hint = useLeaveInstead(market, open && !blocked);
  const order = useBlockingOrder(market, blocked?.kind === 'active-order');
  const danger = { color: colors.danger, fontSize: 15, lineHeight: 22, ...(fonts.bodySemiBold ? { fontFamily: fonts.bodySemiBold } : { fontWeight: '700' as const }) };
  return <View style={{ paddingTop: 6, borderTopWidth: 1, borderTopColor: colors.border }} testID={`delete-account-${businessId}`}>
    <Pressable accessibilityRole="button" accessibilityLabel={`${deleteAccountEntry.label}, ${deleteAccountEntry.hint.charAt(0).toLowerCase()}${deleteAccountEntry.hint.slice(1)}`} onPress={() => { trigger.current = capturePanelFocus(); setFailure(null); setOpen(true); }}
      style={{ minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8 }}>
      <MarketIcon name="trash" color={colors.danger} size={19} />
      <View style={{ flex: 1 }}><Text style={danger}>{deleteAccountEntry.label}</Text><Text style={{ color: colors.muted, fontSize: 13, lineHeight: 19 }}>{deleteAccountEntry.hint}</Text></View>
    </Pressable>
    {open ? <AccessiblePanel sheet title={blocked ? blocked.title : copy.title} initialFocusId={keepId} closeDisabled={busy} onClose={close}>
      {blocked ? <DeletionBlocked failure={blocked} order={order} onDismiss={close} onOrders={() => { setOpen(false); setFailure(null); go('/orders'); }} onOrder={path => { setOpen(false); setFailure(null); go(path); }}
        onSignIn={() => { setOpen(false); setFailure(null); void market.services.auth.signOut().catch(() => {}).finally(() => login('/profile')); }} /> : <>
        <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24 }}>{copy.intro}</Text>
        <DeletionPoints copy={copy} />
        {hint ? <LeaveInsteadHint hint={hint} onLeave={() => { if (busy) return; setOpen(false); setFailure(null); go('/account'); }} /> : null}
        {retryable ? <DeletionRetryNote failure={retryable} /> : null}
        <DestructiveButton label={busy ? copy.busy : retryable ? 'Try again' : copy.confirm} busy={busy} onPress={() => void confirm()} />
        <MarketButton nativeID={keepId} label={copy.keep} variant="secondary" disabled={busy} onPress={close} />
      </>}
    </AccessiblePanel> : null}
  </View>;
}

/**
 * The public /delete-account page (#51, slice A2): the Google Play account-deletion URL, reachable without the app and without a login wall.
 * It names the restaurant and what is deleted and kept first. Signed out, the only step is an inline phone-code sign-in that never creates an account
 * and never says whether a number has one (AuthPanel createAccount={false}). Signed in, it is the same confirm flow as the app (useAccountDeletion),
 * ending in "being deleted… completes within about a day" (the finisher runs daily; there is no status lookup).
 */
export function DeleteAccountPage({ market, signOut, go, demo = false }: { demo?: boolean; market: Market; signOut: () => Promise<void>; go: (path: string) => void }) {
  const { colors, name } = useMarketTheme(); const fonts = useMarketFonts();
  const other = Object.values(businesses).map(business => business.name).find(value => value !== name) ?? name;
  const copy = deleteAccountCopy(name, other);
  const [done, setDone] = useState<{ signedOut: boolean } | null>(null);
  const title = useRef<ComponentRef<typeof Text>>(null);
  const { busy, failure, setFailure, confirm } = useAccountDeletion({ market, signOut, onDeleted: setDone });
  useEffect(() => { setFailure(null); }, [market.identityVersion]);
  useEffect(() => { if (done && Platform.OS === 'web') { const id = setTimeout(() => (title.current as unknown as HTMLElement | null)?.focus(), 0); return () => clearTimeout(id); } }, [done]);
  const blocked = failure && !failure.retry ? failure : null, retryable = failure?.retry ? failure : null;
  const signedIn = market.authReady && !!market.session;
  // Hooks stay above every early return. The hint is read only for a signed-in customer on the confirm step; the order only once a refusal is shown.
  const hint = useLeaveInstead(market, !demo && signedIn && !blocked && !done);
  const order = useBlockingOrder(market, !demo && blocked?.kind === 'active-order');
  const heading = (text: string) => <Text ref={title} accessibilityRole="header" aria-level={1} {...(Platform.OS === 'web' ? { tabIndex: -1 } as object : {})} style={{ color: colors.ink, fontSize: 30, lineHeight: 38, ...(fonts.heading ? { fontFamily: fonts.heading } : { fontWeight: '700' as const }) }}>{text}</Text>;
  const eyebrow = <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 19, letterSpacing: 1, textTransform: 'uppercase', fontWeight: '700' }}>{deleteAccountPage.eyebrow(name)}</Text>;
  const shell = { gap: 18, width: '100%', maxWidth: 720, alignSelf: 'center' } as const;
  if (done) return <View style={shell}>
    {eyebrow}
    {heading(pageDeletedNotice.title)}
    <Text style={{ color: colors.muted, fontSize: 16, lineHeight: 24 }}>{pageDeletedNotice.message}</Text>
    <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24, fontWeight: '700' }}>{pageDeletedNotice.completes}</Text>
    {!done.signedOut ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: 15, lineHeight: 23 }}>{pageDeletedNotice.signOutFailed}</Text> : null}
    <MarketButton label={pageDeletedNotice.close} onPress={() => go('/')} />
  </View>;
  // A demo restaurant has no real accounts (the Profile row is hidden the same way): no sign-in, no delete button.
  if (demo) return <View style={shell}>{eyebrow}{heading(deleteAccountPage.title)}<Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24 }}>{deleteAccountPage.demo}</Text><MarketButton label={pageDeletedNotice.close} variant="secondary" onPress={() => go('/')} /></View>;
  return <View style={shell}>
    {eyebrow}
    {heading(deleteAccountPage.title)}
    <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24 }}>{deleteAccountPage.lead(name)}</Text>
    <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24 }}>{copy.intro}</Text>
    <DeletionPoints copy={copy} />
    {!market.authReady || busy && !market.session ? <MarketStatus kind="loading" title={busy ? copy.busy : 'Checking your account'} />
      : !signedIn ? <>
        <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24 }}>{deleteAccountPage.signedOutStep(name)}</Text>
        <AuthPanel market={market} createAccount={false} onLegal={path => go(path)} />
      </>
      : blocked ? <DeletionBlocked failure={blocked} order={order} title onDismiss={() => setFailure(null)} onOrders={() => go('/orders')} onOrder={path => go(path)} onSignIn={() => { setFailure(null); void market.services.auth.signOut().catch(() => {}); }} />
      : <>
        <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24 }}>{deleteAccountPage.signedInStep}</Text>
        {hint ? <LeaveInsteadHint hint={hint} onLeave={() => { if (!busy) go('/account'); }} /> : null}
        {retryable ? <DeletionRetryNote failure={retryable} /> : null}
        <DestructiveButton label={busy ? copy.busy : retryable ? 'Try again' : copy.confirm} busy={busy} onPress={() => void confirm()} />
        <MarketButton label={copy.keep} variant="secondary" disabled={busy} onPress={() => go('/')} />
      </>}
  </View>;
}

/** The last screen: shown by the parent (the Edit profile screen is gone once the phone is signed out). It never says the deletion is finished. */
export function AccountDeletedNotice({ signedOut, onClose }: { signedOut: boolean; onClose: () => void }) {
  const { colors, businessId } = useMarketTheme(); const fonts = useMarketFonts();
  const ammu = businessId === 'ammu-sammu';
  const title = useRef<ComponentRef<typeof Text>>(null);
  const focusTitle = () => { if (Platform.OS === 'web') (title.current as unknown as HTMLElement | null)?.focus(); else { const handle = findNodeHandle(title.current); if (handle != null) AccessibilityInfo.setAccessibilityFocus(handle); } };
  return <Modal visible animationType="none" onRequestClose={onClose} onShow={focusTitle}>
    <SafeAreaProvider><SafeAreaView accessibilityViewIsModal style={{ flex: 1, backgroundColor: colors.background }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, padding: 24, gap: 16, width: '100%', maxWidth: 520, alignSelf: 'center', justifyContent: 'center' }}>
        <View accessible={false} aria-hidden style={{ width: 48, height: 48, borderRadius: 24, backgroundColor: ammu ? colors.tint : colors.band, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: ammu ? colors.positive : colors.bandAccent, fontSize: 22 }}>✓</Text></View>
        <Text ref={title} accessibilityRole="header" aria-level={1} {...({ tabIndex: -1 } as object)} style={{ color: colors.ink, fontSize: 28, lineHeight: 36, ...(fonts.heading ? { fontFamily: fonts.heading } : { fontWeight: '700' as const }) }}>{deletedNotice.title}</Text>
        <Text style={{ color: colors.muted, fontSize: 16, lineHeight: 24 }}>{deletedNotice.message}</Text>
        {!signedOut ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: 15, lineHeight: 23 }}>{deletedNotice.signOutFailed}</Text> : null}
        <MarketButton label={deletedNotice.close} onPress={onClose} />
      </ScrollView>
    </SafeAreaView></SafeAreaProvider>
  </Modal>;
}
