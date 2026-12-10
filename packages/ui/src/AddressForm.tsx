import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useIsFocused, useNavigation, usePreventRemove } from '@react-navigation/native';
import { Platform, Pressable, Text, View } from 'react-native';
import { addressLabels, type AddressDraft, type AddressLabel, type SavedAddress } from '@market/core';
import { MarketButton, MarketField } from './components';
import { AccessiblePanel } from './AccessiblePanel';
import { MarketChip } from './MarketChips';
import { MarketIcon } from './MarketIcons';
import { requestLocation } from './location';
import { addressErrorMessage, checkAddressForm, emptyAddressForm, formFromAddress, locationErrorMessage, type AddressForm as FormState, type AddressFormErrors, type DefaultChoice } from './address-model';
import { addressIsDirty } from './discard-model';
import { useDiscardGuard } from './DiscardGuard';
import { useMarketFonts, useMarketTheme } from './theme';

type LeaveAddress = (action: () => void, fallbackFocus?: HTMLElement | null) => void;
export type FirstAddressLeave = RefObject<LeaveAddress | null>;

function FirstAddressNavigation({ leave, blocked, locating, requestLeave }: { leave: FirstAddressLeave; blocked: boolean; locating: boolean; requestLeave: LeaveAddress }) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  // React Navigation owns Back for the cart, including its linked browser history.
  usePreventRemove(focused && blocked, ({ data }) => requestLeave(() => navigation.dispatch(data.action)));
  useLayoutEffect(() => {
    if (!focused || (!blocked && !locating)) return;
    leave.current = requestLeave;
    return () => { leave.current = null; };
  }, [focused, blocked, locating, leave, requestLeave]);
  return null;
}

/**
 * Add or edit one saved address (#48). The delivery pin comes from the phone's location for now
 * (map pin and place search are #49); saving is blocked until a pin is set.
 */
export type AddressSaveOptions = { makeDefault: boolean; unchanged: boolean };
export function AddressForm({ editing, save, close, firstAddressLeave, defaultChoice }: { editing: SavedAddress | null; save: (draft: AddressDraft, options: AddressSaveOptions) => Promise<void>; close: () => void; /** Render inside the cart (#187) and guard actions that would leave the card. */ firstAddressLeave?: FirstAddressLeave; /** "Set as default" (#188). Left out where the host does not offer it. */ defaultChoice?: DefaultChoice }) {
  const { colors } = useMarketTheme();
  const fonts = useMarketFonts();
  const [form, setForm] = useState<FormState>(editing ? formFromAddress(editing) : emptyAddressForm);
  // What was loaded, or last saved: leaving asks only when the normalized fields differ from it (#200).
  const [baseline, setBaseline] = useState<FormState>(form);
  const [errors, setErrors] = useState<AddressFormErrors>({});
  const [locating, setLocating] = useState(false), [saving, setSaving] = useState(false);
  const [locationError, setLocationError] = useState(''), [saveError, setSaveError] = useState('');
  const [makeDefault, setMakeDefault] = useState(false);
  const busy = useRef(false);
  // react-native-web turns Enter into a press for every role but Space only for button-like roles; Space toggles the checkbox here (as in MarketSwitch).
  const spaceToggles = Platform.OS === 'web' ? { onKeyDown: (event: { key: string; preventDefault(): void }) => { if (event.key === ' ' || event.key === 'Spacebar') { event.preventDefault(); setMakeDefault(value => !value); } } } as object : {};
  const locationRequest = useRef(0);
  const afterDiscard = useRef<(() => void) | null>(null);
  const set = (change: Partial<FormState>) => { setForm(current => ({ ...current, ...change })); };
  const locate = async () => {
    if (busy.current) return; busy.current = true; setLocating(true); setLocationError('');
    const request = ++locationRequest.current;
    try {
      const fix = await requestLocation();
      if (request !== locationRequest.current) return;
      set({ location: { latitude: fix.latitude, longitude: fix.longitude, source: 'gps' } });
      setErrors(current => ({ ...current, location: undefined }));
    } catch (error) { if (request === locationRequest.current) setLocationError(locationErrorMessage(error)); }
    finally { if (request === locationRequest.current) { busy.current = false; setLocating(false); } }
  };
  const submit = async () => {
    if (busy.current) return;
    const checked = checkAddressForm(form);
    if ('errors' in checked) { setErrors(checked.errors); setSaveError(''); return; }
    setErrors({}); setSaveError(''); busy.current = true; setSaving(true);
    try { await save(checked.draft, { makeDefault: defaultChoice === 'tick' && makeDefault, unchanged: !!editing && !dirty }); setBaseline(form); }
    catch (error) { setSaveError(addressErrorMessage(error)); }
    finally { busy.current = false; setSaving(false); }
  };
  const dirty = addressIsDirty(baseline, form);
  const guard = useDiscardGuard(dirty, close, saving, !firstAddressLeave);
  const leaveFirstAddress: LeaveAddress = (action, fallbackFocus) => guard.requestLeaveTo(() => {
    if (locating) { locationRequest.current++; busy.current = false; setLocating(false); }
    if (!dirty) { action(); return; }
    // Reset retained carts and let the navigation guard release before dispatching.
    afterDiscard.current = action;
    setForm(baseline); setErrors({}); setLocationError(''); setSaveError('');
  }, fallbackFocus);
  useEffect(() => {
    if (dirty || !afterDiscard.current) return;
    const action = afterDiscard.current;
    afterDiscard.current = null;
    action();
  }, [dirty]);
  const pinText = form.location ? (form.location.source === 'gps' ? 'Delivery pin set from your phone\'s location.' : 'Delivery pin is set on the map.') : 'No delivery pin yet.';
  const locationProblem = locationError || errors.location;
  const footer = <>
      {saveError ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: 15, lineHeight: 22 }}>{saveError}</Text> : null}
      <MarketButton label={saving ? 'Saving…' : 'Save address'} disabled={saving || locating} onPress={() => void submit()} />
    </>;
  const body = <>
    <Pressable accessibilityRole="button" accessibilityLabel="Use my current location" accessibilityState={{ disabled: locating, busy: locating }} disabled={locating} onPress={() => void locate()}
      style={({ pressed }) => ({ minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: 14, borderWidth: 1, borderColor: locationProblem ? colors.danger : colors.border, backgroundColor: colors.surface, opacity: locating ? 0.6 : pressed ? 0.85 : 1 })}>
      <MarketIcon name="locate" color={colors.primary} size={22} />
      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.ink, fontSize: 16, ...(fonts.bodySemiBold ? { fontFamily: fonts.bodySemiBold } : { fontWeight: '700' as const }) }}>{locating ? 'Finding your location…' : 'Use my current location'}</Text>
        <Text style={{ color: colors.muted, fontSize: 14, lineHeight: 20 }}>{pinText}</Text>
      </View>
    </Pressable>
    {[locationError, errors.location].filter(Boolean).map(message => <Text key={message} accessibilityRole="alert" style={{ color: colors.danger, fontSize: 14, lineHeight: 21 }}>{message}</Text>)}
    <MarketField label="House, flat or floor" placeholder="e.g. Flat 3, Sai Krupa Apartments" value={form.house} maxLength={120} error={errors.house} autoComplete="address-line1" onChangeText={house => set({ house })} />
    <MarketField label="Street and area" placeholder="e.g. Bharne Naka" value={form.streetArea} maxLength={200} error={errors.streetArea} autoComplete="address-line2" onChangeText={streetArea => set({ streetArea })} />
    <MarketField label="Landmark (optional)" placeholder="e.g. Opposite the Maruti temple" value={form.landmark} maxLength={120} error={errors.landmark} onChangeText={landmark => set({ landmark })} />
    <View accessibilityRole="radiogroup" accessibilityLabel="Save as" style={{ gap: 8 }}>
      <Text style={{ color: colors.ink, fontSize: 15, ...(fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const }) }}>Save as</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {(['home', 'work', 'other'] as AddressLabel[]).map(label => <MarketChip key={label} label={addressLabels[label]} selected={form.label === label} radio onPress={() => set({ label })} />)}
      </View>
    </View>
    {form.label === 'other' ? <MarketField label="Name this address (optional)" placeholder="e.g. Aai's place" value={form.customLabel} maxLength={40} error={errors.customLabel} onChangeText={customLabel => set({ customLabel })} /> : null}
    {defaultChoice === 'tick' ? <Pressable accessibilityRole="checkbox" accessibilityLabel="Set as default" accessibilityState={{ checked: makeDefault }} aria-checked={makeDefault} onPress={() => setMakeDefault(value => !value)} {...spaceToggles}
      style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <View accessible={false} style={{ width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: colors.primary, alignItems: 'center', justifyContent: 'center', backgroundColor: makeDefault ? colors.primary : colors.surface }}>
        {makeDefault ? <MarketIcon name="check" color={colors.onPrimary} size={16} /> : null}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.ink, fontSize: 16, ...(fonts.bodySemiBold ? { fontFamily: fonts.bodySemiBold } : { fontWeight: '700' as const }) }}>Set as default</Text>
        <Text style={{ color: colors.muted, fontSize: 14, lineHeight: 20 }}>Marked as your default in your list. You still choose the address for each order.</Text>
      </View>
    </Pressable> : null}
    {defaultChoice === 'current' ? <Text style={{ color: colors.muted, fontSize: 14, lineHeight: 20 }}>This is your default address.</Text> : null}
  </>;
  if (firstAddressLeave) return <View style={{ gap: 14 }}>
    <FirstAddressNavigation leave={firstAddressLeave} blocked={dirty || saving} locating={locating} requestLeave={leaveFirstAddress} />
    {body}{footer}{guard.confirm}
  </View>;
  return <AccessiblePanel fullScreen title={editing ? 'Edit address' : 'Add address'} onClose={guard.requestLeave} closeDisabled={saving} footer={footer}>{body}{guard.confirm}</AccessiblePanel>;
}
