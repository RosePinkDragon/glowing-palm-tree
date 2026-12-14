import { Text, View } from 'react-native';
import { formatINRFromPaise } from '@market/core';
import { useFamilies } from './DishAction';
import { DARK_OFFER_CHIP, isRealDiscount, offerChipText, specialPriceText, wasNowLabel, type DishSpecial } from './dish-special-display';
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
export function DishPrice({ menuPaise, special, size, lineHeight = size + 6, heading = false, onDark = false, muted = false, wrap = true, chip = true }: {
  menuPaise: number; special: DishSpecial; size: number; lineHeight?: number; heading?: boolean; onDark?: boolean; /** Unavailable dish: the price keeps the muted ink it has without a special. */ muted?: boolean; wrap?: boolean; chip?: boolean;
}) {
  const { colors } = useMarketTheme();
  const f = useFamilies();
  const struckSize = Math.max(12, size - 4);
  const ink = onDark ? '#FFFFFF' : muted ? colors.muted : colors.ink;
  // Never let a bad special reach the price formatter (it throws): show the plain menu price instead.
  if (!isRealDiscount(menuPaise, special.specialPricePaise)) return <Text style={{ color: ink, ...(heading ? f.heading(size, lineHeight) : f.semi(size, lineHeight)) }}>{formatINRFromPaise(menuPaise)}</Text>;
  return <View accessible role="group" accessibilityLabel={wasNowLabel(menuPaise, special.specialPricePaise)} focusable={false}
    style={{ flexDirection: 'row', flexWrap: wrap ? 'wrap' : 'nowrap', alignItems: 'center', columnGap: 8, rowGap: 2, minWidth: 0, maxWidth: '100%', flexShrink: wrap ? 1 : 0 }}>
    <Text {...hiddenFromReader} style={{ color: onDark ? 'rgba(255,255,255,0.75)' : colors.muted, textDecorationLine: 'line-through', ...f.body(struckSize, lineHeight) }}>{formatINRFromPaise(menuPaise)}</Text>
    <Text {...hiddenFromReader} style={{ color: ink, ...(heading ? f.heading(size, lineHeight) : f.semi(size, lineHeight)) }}>{specialPriceText(special.specialPricePaise)}</Text>
    {chip ? <OfferChip offerName={special.offerName} onDark={onDark} hidden /> : null}
  </View>;
}
