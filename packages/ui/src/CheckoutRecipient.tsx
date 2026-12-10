import { useState } from 'react';
import { Text, View } from 'react-native';
import { MarketField } from './components';
import { MarketChip } from './MarketChips';
import { visibleFields, type Contact, type RecipientMode } from './recipient-model';
import { useMarketFonts, useMarketTheme } from './theme';

/**
 * The cart's "Ordering for" row (#187, compacted in #343): "Me" (default) uses the account's name and verified mobile and shows nothing;
 * "Someone else" shows separate, empty recipient fields. "Me" still asks for a name or mobile the account cannot supply (an order never
 * goes out without them). Presentation only: the state lives in useCustomerCart.
 */
export function CheckoutRecipient({ mode, setMode, details, setDetails, locked, typed }: { mode: RecipientMode; setMode: (mode: RecipientMode) => void; details: Contact; setDetails: (details: Contact) => void; locked: boolean; typed?: { name: boolean; phone: boolean } }) {
  const { colors } = useMarketTheme();
  const fonts = useMarketFonts();
  const [edited, setEdited] = useState({ name: false, phone: false });
  const other = mode === 'other';
  const show = visibleFields(mode, details, { name: edited.name || !!typed?.name, phone: edited.phone || !!typed?.phone });
  // With "Me" the account's details are not shown, but a screen reader is told who the order is for (read with the group; hidden from sight).
  const using = !other ? [!show.name ? `Ordering as ${details.name}` : '', !show.phone ? `mobile ${details.phone}` : ''].filter(Boolean).join(', ') : '';
  return <View style={{ backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 10, gap: 10 }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
      <Text accessibilityRole="header" aria-level={2} style={{ color: colors.muted, fontSize: 12, lineHeight: 16, letterSpacing: 1.2, textTransform: 'uppercase', ...(fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const }) }}>Ordering for</Text>
      <View accessibilityRole="radiogroup" accessibilityLabel="Who is this order for?" {...(using ? { 'aria-describedby': 'ordering-for-me', accessibilityHint: using } : {})} style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        <MarketChip radio label="Me" selected={!other} onPress={() => { if (!locked) setMode('me'); }} />
        <MarketChip radio label="Someone else" selected={other} onPress={() => { if (!locked) setMode('other'); }} />
      </View>
    </View>
    {using ? <Text nativeID="ordering-for-me" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 }}>{using}</Text> : null}
    {show.name ? <MarketField key={mode} label={other ? 'Recipient name' : 'Name'} value={details.name} editable={!locked} onChangeText={value => { if (!other) setEdited(current => ({ ...current, name: true })); setDetails({ ...details, name: value }); }} /> : null}
    {show.phone ? <MarketField key={`${mode}-phone`} label={other ? 'Recipient mobile number' : 'Mobile number'} value={details.phone} editable={!locked} keyboardType="phone-pad" onChangeText={value => { if (!other) setEdited(current => ({ ...current, phone: true })); setDetails({ ...details, phone: value }); }} /> : null}
  </View>;
}
