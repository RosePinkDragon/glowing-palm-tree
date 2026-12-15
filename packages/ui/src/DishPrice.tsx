import { Text, View } from 'react-native';
import { formatINRFromPaise, type OrderLine } from '@market/core';
import { useFamilies } from './DishAction';
import { DARK_OFFER_CHIP, isRealDiscount, offerChipText, specialPriceText, wasNowLabel, type DishSpecial } from './dish-special-display';
import { dishDiscountText, orderLineLabel, ownerLineLabel, ownerPriceLine, savedText, type OrderLineSpecial } from './order-pricing-model';
import { useMarketTheme } from './theme';

/** The group label already says everything, so the pieces inside stay out of screen readers and the tab order (as the dish photo does). */
const hiddenFromReader = { 'aria-hidden': true, accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' } as const;
const darkChip = { backgroundColor: DARK_OFFER_CHIP.fill, borderColor: DARK_OFFER_CHIP.border } as const;

/** Small chip with the offer name: one line, truncated, never wider than its row. */
export function OfferChip({ offerName, onDark = false, hidden = false }: { offerName: string; onDark?: boolean; hidden?: boolean }) {
  const { colors } = useMarketTheme();
  const f = useFamilies();
  return <View {...(hidden ? hiddenFromReader : {})} style={{ flexShrink: 1, minWidth: 0, maxWidth: '100%', borderRadius: 8, borderWidth: 1, paddingHorizontal: 8, paddingVertical: 2, ...(onDark ? darkChip : { backgroundColor: colors.tint, borderColor: colors.tint }) }}>
    <Text numberOfLines={1} style={{ color: onDark ? DARK_OFFER_CHIP.text : colors.primary, ...f.semi(12, 18) }}>{offerChipText(offerName)}</Text>
  </View>;
}

/**
 * A dish with a special price: the struck menu price, the special price ("Free" at 0) and, unless `chip` is off, the offer chip.
 * Read aloud as one group: "Was 250 rupees, now 199 rupees". No motion, no countdown.
 * `wrap` lets the pieces flow onto a second line (stacked menus); the carta row keeps them on one line beside its dotted leader.
 */
export function DishPrice({ menuPaise, special, size, lineHeight = size + 6, heading = false, onDark = false, wrap = true, chip = true }: {
  menuPaise: number; special: DishSpecial; size: number; lineHeight?: number; heading?: boolean; onDark?: boolean; wrap?: boolean; chip?: boolean;
}) {
  const { colors } = useMarketTheme();
  const f = useFamilies();
  const struckSize = Math.max(12, size - 4);
  const ink = onDark ? '#FFFFFF' : colors.ink;
  // Never let a bad special reach the price formatter (it throws): show the plain menu price instead.
  if (!isRealDiscount(menuPaise, special.specialPricePaise)) return <Text style={{ color: ink, ...(heading ? f.heading(size, lineHeight) : f.semi(size, lineHeight)) }}>{formatINRFromPaise(menuPaise)}</Text>;
  return <View accessible role="group" accessibilityLabel={wasNowLabel(menuPaise, special.specialPricePaise)} focusable={false}
    style={{ flexDirection: 'row', flexWrap: wrap ? 'wrap' : 'nowrap', alignItems: 'center', columnGap: 8, rowGap: 2, minWidth: 0, maxWidth: '100%', flexShrink: wrap ? 1 : 0 }}>
    <Text {...hiddenFromReader} style={{ color: onDark ? 'rgba(255,255,255,0.75)' : colors.muted, textDecorationLine: 'line-through', ...f.body(struckSize, lineHeight) }}>{formatINRFromPaise(menuPaise)}</Text>
    <Text {...hiddenFromReader} style={{ color: ink, ...(heading ? f.heading(size, lineHeight) : f.semi(size, lineHeight)) }}>{specialPriceText(special.specialPricePaise)}</Text>
    {chip ? <OfferChip offerName={special.offerName} onDark={onDark} hidden /> : null}
  </View>;
}

/** Under an order line with a special price (#182 D3b): the offer chip with its name, and what it saved ("You saved ₹102"; the owner reads "Dish discount −₹102"). Wraps at 320 px. */
export function OrderLineOffer({ special, owner = false, end = false, saved = true }: { special: OrderLineSpecial; owner?: boolean; /** False on a cancelled order: the chip stays, the saving is not claimed. */ saved?: boolean; /** Right-aligned, under a right-aligned line (the order page while the order is in progress). */ end?: boolean }) {
  const { colors } = useMarketTheme();
  const f = useFamilies();
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: end ? 'flex-end' : 'flex-start', columnGap: 8, rowGap: 2, minWidth: 0, maxWidth: '100%' }}>
    <OfferChip offerName={special.offerName} />
    {saved || owner ? <Text style={{ flexShrink: 1, minWidth: 0, color: colors.primary, ...f.semi(14, 20) }}>{owner ? dishDiscountText(special.savingsPaise) : savedText(special.savingsPaise)}</Text> : null}
  </View>;
}

/**
 * One placed-order line that was charged a special price: "2 × Butter chicken" with the menu total struck above the total charged, then the offer chip and the saving.
 * Read aloud as one group, like the cart line. The owner also sees the menu and special price of one portion. `children` (the diet mark) stay inside the group.
 * Draw a line with no special as before: this is only for lines `orderLineSpecial` accepts.
 */
export function SpecialOrderLine({ line, special, owner = false, muted = false, saved = true, children }: { line: OrderLine; special: OrderLineSpecial; owner?: boolean; muted?: boolean; /** False on a cancelled order. */ saved?: boolean; children?: React.ReactNode }) {
  const { colors } = useMarketTheme();
  const f = useFamilies();
  const ink = muted ? colors.muted : colors.ink;
  return <View role="group" accessibilityLabel={owner ? ownerLineLabel(line, special) : orderLineLabel(line, special, saved)} style={{ gap: 2, minWidth: 0 }}>
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
      <Text style={{ flex: 1, flexShrink: 1, minWidth: 0, color: ink, ...f.body(15, 22) }}>{`${line.quantity} × ${line.name}`}</Text>
      <View style={{ alignItems: 'flex-end' }}>
        <Text aria-hidden style={{ color: colors.muted, textDecorationLine: 'line-through', ...f.body(13, 18) }}>{formatINRFromPaise(special.menuTotalPaise)}</Text>
        <Text style={{ color: ink, ...f.semi(15, 22) }}>{formatINRFromPaise(special.totalPaise)}</Text>
      </View>
    </View>
    {owner ? <Text style={{ color: colors.muted, ...f.body(14, 20) }}>{ownerPriceLine(special)}</Text> : null}
    <OrderLineOffer special={special} owner={owner} saved={saved} />
    {children}
  </View>;
}

/** A bill row of a placed order whose label may be a long offer name ("Discount (…)"): the label wraps instead of pushing the amount off the screen. */
export function OrderBillLine({ label, value, color, bold = false }: { label: string; value: string; color?: string; bold?: boolean }) {
  const { colors } = useMarketTheme();
  const f = useFamilies();
  const style = { color: color ?? colors.ink, ...(bold ? f.semi(15, 22) : f.body(15, 22)) };
  return <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}><Text style={{ ...style, flex: 1, flexShrink: 1, minWidth: 0 }}>{label}</Text><Text style={style}>{value}</Text></View>;
}
