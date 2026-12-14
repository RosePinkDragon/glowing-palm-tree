import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MarketServices, OwnerEvent, OwnerMember } from '@market/services';
import { MarketButton, MarketStatus } from './components';
import { AccessiblePanel, capturePanelFocus, restorePanelFocus } from './AccessiblePanel';
import { MarketIcon } from './MarketIcons';
import { MarketSection } from './MarketList';
import { useMarketFonts, useMarketTheme } from './theme';
import { ownerInitials } from './owner-navigation';
import { OWNER_NAME_MAX } from './owner-name-model';
import { addOwnerProblem, checkAddOwnerForm, isOwnerLock, lockCopy, ownerCopy, ownerDetail, ownerEventLine, removeOwnerProblem, type AddProblem, type RemoveProblem } from './owner-members-model';

// Owners' "Owners" screen (#59, owners' screen p. 12), opened from Settings. Lists who can manage the restaurant,
// adds an owner by name and mobile number, removes another owner after a confirmation, and shows recent changes.
// The server (list_owners, add-owner, remove_owner) is the authority; this screen never holds a full phone number.
type Load =
  | { kind: 'loading' }
  | { kind: 'ready'; owners: OwnerMember[]; events: OwnerEvent[] | null; at: Date }
  | { kind: 'error'; message: string }
  | { kind: 'locked'; message: string };
const wrap = Platform.OS === 'web' ? ({ overflowWrap: 'anywhere', wordBreak: 'break-word' } as object) : {};
const cancelId = 'owner-remove-cancel', retryId = 'owner-reload-retry';

export function OwnerOwners({ services, slug, onBack }: { services: MarketServices; slug: Parameters<MarketServices['addOwner']>[0]; onBack: () => void }) {
  const { colors } = useMarketTheme();
  const fonts = useMarketFonts();
  const insets = useSafeAreaInsets();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [name, setName] = useState(''), [phone, setPhone] = useState('');
  const [problem, setProblem] = useState<AddProblem | null>(null);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState('');
  const [listProblem, setListProblem] = useState('');
  const [reloadProblem, setReloadProblem] = useState(''), [retrying, setRetrying] = useState(false);
  const [target, setTarget] = useState<OwnerMember | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeProblem, setRemoveProblem] = useState<RemoveProblem | null>(null);
  const nameRef = useRef<ComponentRef<typeof TextInput> | null>(null), phoneRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const headingRef = useRef<ComponentRef<typeof Text> | null>(null);
  const loadRef = useRef(load), retryingRef = useRef(false), refocusRetry = useRef(false);
  useEffect(() => { loadRef.current = load; }, [load]);
  // A disabled button drops focus, so after a failed retry the (re-enabled) Retry button takes it back; a success removes the banner instead.
  useEffect(() => {
    if (!refocusRetry.current || retrying) return;
    refocusRetry.current = false;
    if (reloadProblem && Platform.OS === 'web') document.getElementById(retryId)?.focus();
  }, [retrying, reloadProblem]);
  const requestId = useRef(0), busy = useRef(false), mounted = useRef(true), opener = useRef<HTMLElement | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; requestId.current++; }; }, []);

  // The first load, a retry and a services change clear what was on screen, so another account never sees this list (the screen is also
  // keyed by the signed-in user). `keep` is for refreshing after our own add or remove, and for retrying a failed refresh: the list stays
  // visible, so focus and the form survive. A failed refresh keeps the last list with an inline error and Retry (#317); that banner stays
  // mounted while Retry runs (disabled, "Retrying…") so focus is not lost, and clears only when the refresh succeeds.
  const reload = useCallback((keep = false) => {
    const id = ++requestId.current;
    const keeping = keep && loadRef.current.kind === 'ready';
    const hadRetryFocus = Platform.OS === 'web' && typeof document !== 'undefined' && document.activeElement?.id === retryId;
    if (keeping) { retryingRef.current = true; refocusRetry.current = hadRetryFocus; setRetrying(true); }
    else { retryingRef.current = false; setRetrying(false); setReloadProblem(''); setLoad({ kind: 'loading' }); }
    void Promise.allSettled([services.listOwners(slug), services.listOwnerEvents(slug, 10)]).then(([owners, events]) => {
      if (id !== requestId.current) return;
      retryingRef.current = false; setRetrying(false);
      const failure = owners.status === 'rejected' ? owners.reason : events.status === 'rejected' && isOwnerLock(events.reason) ? events.reason : null;
      if (failure && isOwnerLock(failure)) { setReloadProblem(''); setLoad({ kind: 'locked', message: lockCopy(failure) }); }
      else if (failure && keeping) { setReloadProblem(ownerCopy.reloadFailed); }
      else if (failure) setLoad({ kind: 'error', message: ownerCopy.loadFailed });
      else if (owners.status === 'fulfilled') { setReloadProblem(''); setLoad({ kind: 'ready', owners: owners.value, events: events.status === 'fulfilled' ? events.value : null, at: new Date() }); }
    });
  }, [services, slug]);
  useEffect(() => { reload(); return () => { requestId.current++; }; }, [reload]);

  const body = (size = 15) => ({ color: colors.ink, fontSize: size, lineHeight: Math.round(size * 1.45), ...(fonts.body ? { fontFamily: fonts.body } : {}) });
  const bold = fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const };
  const muted = { ...body(13), color: colors.muted };
  const locked = load.kind === 'locked' ? load.message : problem?.kind === 'lock' ? problem.message : '';
  const focusLater = (ref: { current: { focus?: () => void } | null }) => setTimeout(() => ref.current?.focus?.(), 0);

  const submit = async () => {
    if (busy.current || load.kind !== 'ready' || locked) return;
    setNotice(''); setProblem(null);
    const checked = checkAddOwnerForm(name, phone);
    if (!checked.ok) { setProblem(checked.errors.name ? { kind: 'name', message: checked.errors.name } : { kind: 'phone', message: checked.errors.phone! }); focusLater(checked.errors.name ? nameRef : phoneRef); return; }
    busy.current = true; setAdding(true);
    try {
      await services.addOwner(slug, checked.phone, checked.name);
      if (!mounted.current) return;
      setName(''); setPhone(''); setNotice(ownerCopy.added); reload(true);
    } catch (error) {
      if (!mounted.current) return;
      const next = addOwnerProblem(error);
      setProblem(next);
      if (next.kind === 'name') focusLater(nameRef); else if (next.kind === 'phone') focusLater(phoneRef);
      if (next.kind === 'form' && !next.retryable) reload(true);
    } finally { busy.current = false; if (mounted.current) setAdding(false); }
  };

  const ask = (member: OwnerMember) => { if (busy.current) return; opener.current = capturePanelFocus(); setNotice(''); setListProblem(''); setRemoveProblem(null); setTarget(member); };
  const closeSheet = () => { if (busy.current) return; setTarget(null); setRemoveProblem(null); restorePanelFocus(opener.current); };
  const confirmRemove = async () => {
    if (busy.current || !target) return;
    busy.current = true; setRemoving(true); setRemoveProblem(null);
    const who = target;
    try {
      await services.removeOwner(slug, who.userId);
      if (!mounted.current) return;
      setTarget(null); setNotice(ownerCopy.removed); reload(true);
      if (Platform.OS === 'web') setTimeout(() => headingRef.current?.focus?.(), 50);
    } catch (error) {
      if (!mounted.current) return;
      const next = removeOwnerProblem(error);
      if (next.kind === 'lock') { setTarget(null); setProblem(next); }
      else if (next.retryable) setRemoveProblem(next);
      else { setTarget(null); setListProblem(next.message); if (next.reload) reload(true); if (Platform.OS === 'web') setTimeout(() => headingRef.current?.focus?.(), 50); }
    } finally { busy.current = false; if (mounted.current) setRemoving(false); }
  };

  const field = (opts: { id: string; label: string; error?: string; hint?: string; children: (props: { describedBy?: string }) => React.ReactNode }) => {
    const errorId = `${opts.id}-error`, hintId = `${opts.id}-hint`;
    return <View style={{ gap: 8 }}>
      <Text nativeID={`${opts.id}-label`} style={{ ...body(15), ...bold }}>{opts.label}</Text>
      {opts.children({ describedBy: [opts.error ? errorId : '', opts.hint ? hintId : ''].filter(Boolean).join(' ') || undefined })}
      {opts.error ? <Text nativeID={errorId} role="alert" accessibilityRole="alert" style={{ ...body(14), color: colors.danger }}>{opts.error}</Text> : null}
      {opts.hint ? <Text nativeID={hintId} style={muted}>{opts.hint}</Text> : null}
    </View>;
  };
  const inputStyle = () => ({ flex: 1, minHeight: 50, color: colors.ink, fontSize: 16, ...(fonts.body ? { fontFamily: fonts.body } : {}), ...({ outlineStyle: 'none' } as object) });
  const box = (error?: string) => ({ flexDirection: 'row' as const, alignItems: 'center' as const, minHeight: 52, borderWidth: error ? 2 : 1, borderColor: error ? colors.danger : colors.fieldBorder, borderRadius: 14, backgroundColor: colors.surface, paddingHorizontal: 14, gap: 8 });
  const nameError = problem?.kind === 'name' ? problem.message : undefined, phoneError = problem?.kind === 'phone' ? problem.message : undefined;
  const formDisabled = adding || !!locked || load.kind !== 'ready';

  const row = (member: OwnerMember, at: Date) => <View key={member.userId} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 14, minHeight: 68 }}>
    <View aria-hidden style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: member.isSelf ? colors.ink : colors.tint, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ color: member.isSelf ? colors.onPrimary : colors.primary, fontSize: 16, ...bold }}>{ownerInitials(member.name)}</Text>
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Text style={{ ...body(15), ...bold, ...wrap }}>{member.name}{member.isSelf ? <Text style={{ ...body(15), color: colors.muted, fontWeight: '400' }}>{' (you)'}</Text> : null}</Text>
      <Text style={{ ...muted, ...wrap }}>{ownerDetail(member, at)}</Text>
    </View>
    {member.isSelf ? null : <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${member.name}`} disabled={adding || removing} onPress={() => ask(member)} style={({ pressed }) => ({ minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 8, opacity: pressed ? 0.6 : 1 })}>
      <Text aria-hidden style={{ ...body(15), color: colors.primary, ...bold }}>Remove</Text>
    </Pressable>}
  </View>;

  return <View style={{ flex: 1 }}>
    <View style={{ backgroundColor: colors.background, borderBottomWidth: 1, borderBottomColor: colors.border, paddingTop: insets.top }}>
      <View style={{ width: '100%', maxWidth: 600, alignSelf: 'center', minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12 }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back to Settings" onPress={onBack} style={({ pressed }) => ({ width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.6 : 1 })}><MarketIcon name="back" color={colors.ink} size={22} /></Pressable>
        <Text accessibilityRole="header" aria-level={1} numberOfLines={1} style={{ flex: 1, color: colors.ink, fontSize: 24, lineHeight: 32, ...(fonts.heading ? { fontFamily: fonts.heading } : { fontWeight: '700' as const }) }}>Owners</Text>
      </View>
    </View>
    <ScrollView style={{ flex: 1, backgroundColor: colors.page }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ width: '100%', maxWidth: 600, alignSelf: 'center', paddingHorizontal: 20, paddingVertical: 20, gap: 20 }}>
      {load.kind === 'loading' ? <MarketStatus kind="loading" title="Loading owners" /> : null}
      {load.kind === 'error' ? <MarketStatus kind="error" title="Could not load owners" message={load.message} action={<MarketButton label="Retry" onPress={() => reload()} />} /> : null}
      {locked ? <MarketStatus kind="error" title="Sign in again" message={locked} /> : null}
      {load.kind === 'ready' && !locked ? <>
        <Text style={body(14)}>{ownerCopy.intro}</Text>
        <View style={{ gap: 8 }}>
          <Text ref={headingRef} accessibilityRole="header" aria-level={2} {...({ tabIndex: -1 } as object)} style={{ ...muted, fontSize: 12, lineHeight: 16, letterSpacing: 1.2, textTransform: 'uppercase', ...bold }}>Current owners</Text>
          <View style={{ backgroundColor: colors.surface, borderRadius: 20, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' }}>
            {load.owners.map((member, index) => <View key={member.userId}>{index ? <View aria-hidden style={{ height: 1, backgroundColor: colors.border, marginHorizontal: 16 }} /> : null}{row(member, load.at)}</View>)}
          </View>
          {reloadProblem ? <View role="alert" accessibilityRole="alert" style={{ padding: 12, borderRadius: 12, backgroundColor: colors.warningTint, gap: 10 }}>
            <Text style={{ ...body(14), color: colors.warning, ...bold, ...wrap }}>{reloadProblem}</Text>
            <MarketButton nativeID={retryId} label={retrying ? 'Retrying…' : 'Retry'} variant="secondary" disabled={retrying} onPress={() => { if (!retryingRef.current) reload(true); }} />
          </View> : null}
          {listProblem ? <View role="alert" accessibilityRole="alert" style={{ padding: 12, borderRadius: 12, backgroundColor: colors.warningTint }}><Text style={{ ...body(14), color: colors.warning, ...bold }}>{listProblem}</Text></View> : null}
        </View>
        <MarketSection title="Add an owner">
          {field({ id: 'owner-add-name', label: 'Name', error: nameError, hint: `Up to ${OWNER_NAME_MAX} characters.`, children: ({ describedBy }) => <View style={box(nameError)}>
            <TextInput ref={nameRef} value={name} editable={!formDisabled} onChangeText={value => { setName(value); setNotice(''); if (problem?.kind === 'name') setProblem(null); }} onSubmitEditing={() => phoneRef.current?.focus()} blurOnSubmit={false}
              maxLength={OWNER_NAME_MAX * 2} placeholder="e.g. Rahul Pawar" placeholderTextColor={colors.muted} accessibilityLabel="Name" aria-labelledby="owner-add-name-label" aria-invalid={nameError ? true : undefined} aria-describedby={describedBy}
              autoComplete="off" autoCorrect={false} returnKeyType="next" style={inputStyle()} />
          </View> })}
          {field({ id: 'owner-add-phone', label: 'Mobile number', error: phoneError, children: ({ describedBy }) => <View style={box(phoneError)}>
            <Text aria-hidden style={{ ...body(16), ...bold }}>+91</Text>
            <TextInput ref={phoneRef} value={phone} editable={!formDisabled} onChangeText={value => { setPhone(value); setNotice(''); if (problem?.kind === 'phone') setProblem(null); }} onSubmitEditing={() => void submit()}
              inputMode="tel" keyboardType="phone-pad" maxLength={20} placeholder="10-digit number" placeholderTextColor={colors.muted} accessibilityLabel="Mobile number" aria-labelledby="owner-add-phone-label" aria-invalid={phoneError ? true : undefined} aria-describedby={describedBy}
              autoComplete="off" autoCorrect={false} returnKeyType="done" style={inputStyle()} />
          </View> })}
          {problem?.kind === 'form' ? <View role="alert" accessibilityRole="alert" style={{ padding: 12, borderRadius: 12, backgroundColor: colors.warningTint }}><Text style={{ ...body(14), color: colors.warning, ...bold }}>{problem.message}</Text></View> : null}
          <Pressable accessibilityRole="button" accessibilityLabel={adding ? 'Adding owner' : 'Add owner'} accessibilityState={{ disabled: formDisabled, busy: adding }} aria-busy={adding} disabled={formDisabled} onPress={() => void submit()}
            style={({ pressed }) => ({ minHeight: 52, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primary, opacity: formDisabled ? 0.5 : pressed ? 0.85 : 1 })}>
            <Text style={{ color: colors.onPrimary, fontSize: 16, ...bold }}>{adding ? 'Adding…' : 'Add owner'}</Text>
          </Pressable>
          <Text style={muted}>{ownerCopy.signInNote} {ownerCopy.confirmNote}</Text>
          <Text style={muted}>{ownerCopy.removeNote}</Text>
        </MarketSection>
        <MarketSection title="Recent changes">
          {load.events === null ? <Text style={muted}>Could not load recent changes.</Text> : load.events.length === 0 ? <Text style={muted}>No changes yet.</Text>
            : load.events.map(event => <Text key={event.id} style={{ ...body(14), ...wrap }}>{ownerEventLine(event, load.at)}</Text>)}
        </MarketSection>
      </> : null}
      <Text role="status" accessibilityRole="text" accessibilityLiveRegion="polite" style={{ ...body(15), color: colors.positive, ...bold, ...(notice ? {} : { height: 0, overflow: 'hidden' }) }}>{notice}</Text>
    </ScrollView>
    {target ? <RemoveSheet name={target.name} removing={removing} problem={removeProblem} onCancel={closeSheet} onConfirm={() => void confirmRemove()} /> : null}
  </View>;
}

/** The confirmation sheet. Cancel is the safe default: it takes focus first, and Escape and the Android back button also choose it. */
function RemoveSheet({ name, removing, problem, onCancel, onConfirm }: { name: string; removing: boolean; problem: RemoveProblem | null; onCancel: () => void; onConfirm: () => void }) {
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
  return <AccessiblePanel title={ownerCopy.removeTitle(name)} sheet initialFocusId={cancelId} closeDisabled={removing} onClose={onCancel}>
    <Text style={{ color: colors.ink, fontSize: 15, lineHeight: 22, ...(fonts.body ? { fontFamily: fonts.body } : {}) }}>{ownerCopy.removeBody}</Text>
    {problem ? <View role="alert" accessibilityRole="alert" style={{ padding: 12, borderRadius: 12, backgroundColor: colors.warningTint }}><Text style={{ color: colors.warning, fontSize: 14, lineHeight: 20, ...bold }}>{problem.message}</Text></View> : null}
    <MarketButton nativeID={cancelId} label="Cancel" onPress={onCancel} disabled={removing} />
    <Pressable accessibilityRole="button" accessibilityLabel={removing ? 'Removing' : 'Remove owner'} accessibilityState={{ disabled: removing, busy: removing }} disabled={removing} onPress={onConfirm}
      style={({ pressed }) => ({ minHeight: 48, paddingHorizontal: 22, paddingVertical: 12, alignItems: 'center', justifyContent: 'center', borderRadius: 14, backgroundColor: colors.danger, opacity: removing ? 0.6 : pressed ? 0.85 : 1 })}>
      <Text style={{ color: '#FFFFFF', fontSize: 15, lineHeight: 22, ...bold }}>{removing ? 'Removing…' : 'Remove owner'}</Text>
    </Pressable>
  </AccessiblePanel>;
}
