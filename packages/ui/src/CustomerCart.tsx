import { useRef, useState, type ComponentRef } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { addCartItem, formatINRFromPaise, removeCartItem, setCartItemQuantity, MAX_QUANTITY, type CartLine, type MenuItem } from '@market/core';
import { MarketButton, MarketStatus } from './components';
import { MinimumBar, StateScreen } from './StateScreen';
import { emptyCartCopy, minimumCopy, type MinimumOrder } from './states-model';
import { CheckoutRecipient } from './CheckoutRecipient';
import { CheckoutAddressSummary, type CheckoutAddresses } from './CheckoutAddress';
import type { RecipientMode } from './recipient-model';
import { DietMark } from './DietMark';
import { OfferChip } from './DishPrice';
import { savingsText, wasNowLabel } from './dish-special-display';
import { specialUnavailableText, type LinePricing } from './cart-pricing-model';
import { MarketIcon } from './MarketIcons';
import { ReorderNotice } from './ReorderPanel';
import { useMarketFonts, useMarketTheme } from './theme';

const money = formatINRFromPaise;

/**
 * The cart and checkout page (customer p. 4): delivery card, delivery details, dishes with steppers,
 * bill summary, cash on delivery and a pinned "To pay / Place order" bar. Presentation only: every
 * decision (locks, ordering allowed, totals, the place-order label) is made by CustomerArea.
 */
export type CartPageProps = {
  demo: boolean; cartMessage: string; ready: boolean; cartError: string; cart: CartLine[];
  locked: boolean; orderingAllowed: boolean; hasUnavailable: boolean;
  /** The effective subtotal: dish special prices applied (#182). The bill's "Item total" adds `dishSavingsPaise` back, and the total is subtotal + delivery - discount. */
  subtotalPaise: number; deliveryFeePaise: number; minOrderPaise: number;
  /** #182 D3a-2: what the special prices take off, and each dish's line as it will be charged (by dish id). Absent means menu prices, drawn exactly as before. */
  dishSavingsPaise?: number; linePricing?: ReadonlyMap<string, LinePricing>;
  /** "Discount" by default; the offer's name when special prices share the bill, so the two savings rows are told apart. */
  discountLabel?: string;
  /** What a suggested dish costs in the cart (its special price), when that is not the menu price. */
  suggestionPaise?: (item: MenuItem) => number;
  /** #57: items against the restaurant's minimum, and a couple of dishes that would close the gap. */
  minimum: MinimumOrder; suggestions: MenuItem[];
  /** #182: what the server's offer takes off, and the offer row (CartOffer) shown above the bill. */
  discountPaise?: number; offerSlot?: React.ReactNode;
  details: { name: string; phone: string }; setDetails: (details: { name: string; phone: string }) => void; recipient: { mode: RecipientMode; setMode: (mode: RecipientMode) => void; /** Own fields the customer (or a restored attempt) has set: they stay on screen (#343). */ typed?: { name: boolean; phone: boolean } };
  addrs: CheckoutAddresses; placeLabel: string; placeDisabled: boolean; localError: string;
  /** #204: the Undo notice for a removed dish, kept in view at the top, away from the pinned Place order bar. */
  undoSlot?: React.ReactNode;
  change: (fn: (lines: CartLine[]) => CartLine[], adding?: boolean) => void; onPlace: () => void; onBrowse: () => void;
};

function Card({ children, gap = 10 }: { children: React.ReactNode; gap?: number }) {
  const { colors } = useMarketTheme();
  return <View style={{ backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 12, gap }}>{children}</View>;
}

function Eyebrow({ children }: { children: string }) {
  const { colors } = useMarketTheme();
  const fonts = useMarketFonts();
  return <Text accessibilityRole="header" aria-level={2} style={{ color: colors.muted, fontSize: 12, lineHeight: 16, letterSpacing: 1.2, textTransform: 'uppercase', ...(fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const }) }}>{children}</Text>;
}

function StepButton({ kind, label, disabled, onPress }: { kind: 'plus' | 'minus'; label: string; disabled: boolean; onPress: () => void }) {
  const { colors } = useMarketTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', opacity: disabled ? 0.4 : pressed ? 0.7 : 1 })}>
    <MarketIcon name={kind} color={colors.primary} size={18} />
  </Pressable>;
}

function CartLineRow({ line, pricing, locked, orderingAllowed, demo, change }: { line: CartLine; pricing?: LinePricing; locked: boolean; orderingAllowed: boolean; demo: boolean } & Pick<CartPageProps, 'change'>) {
  const { colors, statusHeader } = useMarketTheme();
  const fonts = useMarketFonts();
  const { item, quantity } = line;
  const gone = !item.isAvailable && !item.isDemo;
  // A dish with a special price shows the price charged, the struck menu total, the offer and what it saves (#182); every other dish is drawn as before.
  const special = pricing && pricing.offerName !== null ? pricing : null;
  const total = money(special ? special.totalPaise : item.pricePaise * quantity);
  const each = special ? (special.unitPaise === 0 ? 'Free' : money(special.unitPaise)) : money(item.pricePaise);
  const bold = fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const };
  return <View role="group" accessibilityLabel={special ? `${item.name}: ${wasNowLabel(item.pricePaise, special.unitPaise)} each × ${quantity} = ${total}. ${savingsText(special.savingsPaise)}` : `${item.name}: ${money(item.pricePaise)} × ${quantity} = ${total}`} style={{ gap: 2 }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <DietMark diet={item.diet} compact />
      <Text style={{ flex: 1, color: colors.ink, fontSize: statusHeader === 'band' ? 19 : 16, lineHeight: 24, ...(statusHeader === 'band' && fonts.heading ? { fontFamily: fonts.heading } : bold) }}>{item.name}</Text>
      {special ? <View style={{ alignItems: 'flex-end' }}>
        <Text aria-hidden style={{ color: colors.muted, fontSize: 13, lineHeight: 18, textDecorationLine: 'line-through' }}>{money(special.menuTotalPaise)}</Text>
        <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24, ...bold }}>{total}</Text>
      </View> : <Text style={{ color: colors.ink, fontSize: 16, lineHeight: 24, ...bold }}>{total}</Text>}
    </View>
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <Text style={{ flex: 1, color: colors.muted, fontSize: 14, lineHeight: 20 }}>{gone ? 'Last shown price: ' : ''}{each} each</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 14, backgroundColor: colors.surface }}>
        <StepButton kind="minus" label={`Remove one ${item.name}`} disabled={locked}
          onPress={() => change(lines => { const current = lines.find(value => value.item.id === item.id); return current && current.quantity > 1 ? setCartItemQuantity(lines, item.id, current.quantity - 1) : removeCartItem(lines, item.id); })} />
        <Text role="status" accessibilityLiveRegion="polite" style={{ minWidth: 28, textAlign: 'center', color: colors.ink, fontSize: 16, lineHeight: 24, ...bold }}>{quantity}</Text>
        {orderingAllowed ? <StepButton kind="plus" label={`Add one ${item.name}`} disabled={locked || quantity >= MAX_QUANTITY || (gone && !demo)}
          onPress={() => change(lines => { const current = lines.find(value => value.item.id === item.id); return current ? setCartItemQuantity(lines, item.id, current.quantity + 1) : lines; }, true)} /> : <View style={{ width: 8 }} />}
      </View>
    </View>
    {special ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8, rowGap: 2 }}>
      <OfferChip offerName={special.offerName!} />
      <Text style={{ color: colors.primary, fontSize: 14, lineHeight: 20, ...bold }}>{savingsText(special.savingsPaise)}</Text>
    </View> : pricing?.unavailable ? <Text style={{ color: colors.muted, fontSize: 14, lineHeight: 20 }}>{specialUnavailableText(item.name)}</Text> : null}
    {gone ? <>
      <Text style={{ color: colors.danger, fontSize: 14, lineHeight: 20 }}>This dish is unavailable. Remove it before checkout.</Text>
      <MarketButton label={`Remove unavailable ${item.name}`} variant="secondary" disabled={locked} onPress={() => change(lines => removeCartItem(lines, item.id))} />
    </> : null}
  </View>;
}

function BillRow({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  const { colors } = useMarketTheme();
  const fonts = useMarketFonts();
  const style = { color: muted ? colors.muted : colors.ink, fontSize: 15, lineHeight: 22, ...(fonts.body ? { fontFamily: fonts.body } : {}) };
  return <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}><Text style={{ ...style, flexShrink: 1, minWidth: 0 }}>{label}</Text><Text style={style}>{value}</Text></View>;
}

export function CartPage(p: CartPageProps) {
  const { colors, name, voice, receiptRule, statusHeader, businessId } = useMarketTheme();
  const fonts = useMarketFonts();
  const bold = fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const };
  const emptyCopy = emptyCartCopy(businessId);
  const count = p.cart.reduce((n, line) => n + line.quantity, 0);
  const noun = voice === 'we' ? (count === 1 ? 'dish' : 'dishes') : (count === 1 ? 'item' : 'items');
  const discount = p.discountPaise ?? 0;
  const dishSavings = p.dishSavingsPaise ?? 0, saved = discount + dishSavings;
  const total = p.subtotalPaise + p.deliveryFeePaise - discount;
  const band = statusHeader === 'band';
  const empty = p.cart.length === 0;
  const change: CartPageProps['change'] = (update, adding) => {
    const leave = p.addrs.firstAddressLeave.current;
    if (leave && !adding && update(p.cart).length === 0) leave(() => p.change(update));
    else p.change(update, adding);
  };
  const [billOpen, setBillOpen] = useState(false);
  const bar = useRef<ComponentRef<typeof View>>(null);
  // The pinned bar can cover a control that takes focus (tabbing); scroll the nearest scrolling ancestor so it stays above the bar.
  const keepAboveBar = (event: { target: unknown }) => {
    if (Platform.OS !== 'web') return;
    const target = event.target as HTMLElement | null, pinned = bar.current as unknown as HTMLElement | null;
    if (!target?.getBoundingClientRect || !pinned?.getBoundingClientRect || pinned.contains(target) || !target.matches(':focus-visible')) return; // pointer focus must not scroll: it would move the control under the press
    const gap = target.getBoundingClientRect().bottom - pinned.getBoundingClientRect().top + 16;
    if (gap <= 0) return;
    let parent = target.parentElement;
    while (parent && !(parent.scrollHeight > parent.clientHeight && /(auto|scroll)/.test(getComputedStyle(parent).overflowY))) parent = parent.parentElement;
    (parent ?? document.scrollingElement)?.scrollBy({ top: gap });
  };
  const stick = Platform.OS === 'web' ? ({ position: 'sticky', bottom: 8, zIndex: 2 } as object) : {};
  return <View onFocus={keepAboveBar} style={{ gap: 10, width: '100%', maxWidth: 640, alignSelf: 'center' }}>
    {p.demo ? <Text style={{ color: colors.muted, fontSize: 15, lineHeight: 22 }}>Sample cart</Text> : null}
    {p.undoSlot ? <View style={Platform.OS === 'web' ? ({ position: 'sticky', top: 8, zIndex: 3 } as object) : undefined}>{p.undoSlot}</View> : null}
    {p.cartMessage ? <ReorderNotice message={p.cartMessage} /> : null}
    {p.demo ? <Text style={{ color: colors.muted, fontSize: 15, lineHeight: 22 }}>Example items and prices are for browsing only. Checkout is unavailable.</Text> : null}
    {!p.ready && !p.cartError ? <MarketStatus kind="loading" title="Loading your cart and menu" /> : empty ? <StateScreen icon="plate" title={emptyCopy.title} message={emptyCopy.message} action={emptyCopy.action} onAction={p.onBrowse} /> : <>
      {p.minimum.applies ? <MinimumBar minimum={p.minimum} slug={businessId} /> : null}
      <CheckoutAddressSummary ctrl={p.addrs} />
      <CheckoutRecipient mode={p.recipient.mode} setMode={p.recipient.setMode} typed={p.recipient.typed} details={p.details} setDetails={p.setDetails} locked={p.locked} />
      <Card gap={10}>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
          <Eyebrow>{voice === 'we' ? 'Dishes' : 'Your items'}</Eyebrow>
          {p.demo ? null : <Text style={{ flexShrink: 1, color: colors.muted, fontSize: 13, lineHeight: 18 }}>{`${name} · ${count} ${noun}`}</Text>}
        </View>
        {p.cart.map((line, index) => <View key={line.item.id} style={{ borderTopWidth: index ? 1 : 0, borderTopColor: colors.border, paddingTop: index ? 10 : 0 }}>
          <CartLineRow line={line} pricing={p.linePricing?.get(line.item.id)} locked={p.locked} orderingAllowed={p.orderingAllowed} demo={p.demo} change={change} />
        </View>)}
        <Pressable accessibilityRole="button" accessibilityLabel={voice === 'we' ? 'Add more dishes' : 'Add more items'} onPress={p.onBrowse} style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
          <MarketIcon name="plus" color={colors.primary} size={16} />
          <Text style={{ color: colors.primary, fontSize: 15, ...bold }}>{voice === 'we' ? 'Add more dishes' : 'Add more items'}</Text>
        </Pressable>
      </Card>
      {p.minimum.applies && p.suggestions.length ? <Card gap={10}>
        <Eyebrow>{minimumCopy(p.minimum, businessId).suggestionsTitle}</Eyebrow>
        {p.suggestions.map(dish => <View key={dish.id} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <Text style={{ flex: 1, color: colors.ink, fontSize: 16, lineHeight: 24, ...(fonts.body ? { fontFamily: fonts.body } : {}) }}>{dish.name} · {money(p.suggestionPaise?.(dish) ?? dish.pricePaise)}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={`Add ${dish.name}`} accessibilityState={{ disabled: p.locked || !p.orderingAllowed }} disabled={p.locked || !p.orderingAllowed} onPress={() => p.change(lines => addCartItem(lines, dish), true)}
            style={({ pressed }) => ({ minHeight: 48, minWidth: 72, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center', borderRadius: 14, borderWidth: 1, borderColor: colors.primary, backgroundColor: colors.surface, opacity: p.locked || !p.orderingAllowed ? 0.5 : pressed ? 0.8 : 1 })}>
            <Text accessible={false} style={{ color: colors.primary, fontSize: 15, ...bold }}>Add</Text>
          </Pressable>
        </View>)}
      </Card> : null}
      {p.offerSlot}
      <Card gap={8}>
        {/* One "To pay" line that opens the breakdown (#343). */}
        <Pressable nativeID="cart-to-pay" accessibilityRole="button" accessibilityLabel={`To pay ${money(total)}. ${billOpen ? 'Hide' : 'Show'} the bill`} accessibilityState={{ expanded: billOpen }} aria-expanded={billOpen} onPress={() => setBillOpen(open => !open)}
          style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text style={{ color: colors.ink, fontSize: 16, ...bold }}>To pay</Text>
              <MarketIcon name={billOpen ? 'chevronUp' : 'chevronDown'} color={colors.muted} size={16} />
            </View>
            {saved > 0 ? <Text style={{ color: colors.primary, fontSize: 14, lineHeight: 20, ...bold }}>{`You saved ${money(saved)}`}</Text> : null}
          </View>
          <Text style={{ color: colors.ink, fontSize: band ? 24 : 20, lineHeight: 30, ...(band && fonts.heading ? { fontFamily: fonts.heading } : bold) }}>{money(total)}</Text>
        </Pressable>
        {billOpen ? <>
          <BillRow label={p.hasUnavailable ? (voice === 'we' ? 'Dishes (available only)' : 'Item total (available only)') : voice === 'we' ? 'Dishes' : 'Item total'} value={money(p.subtotalPaise + dishSavings)} />
          {dishSavings > 0 ? <BillRow label="Special prices" value={`\u2212${money(dishSavings)}`} /> : null}
          <BillRow label="Delivery fee" value={money(p.deliveryFeePaise)} />
          {discount > 0 ? <BillRow label={p.discountLabel ?? 'Discount'} value={`\u2212${money(discount)}`} /> : null}
          {p.minOrderPaise > 0 ? <BillRow muted label="Minimum order" value={money(p.minOrderPaise)} /> : null}
          <View style={{ borderTopWidth: 1, borderTopColor: colors.border, borderStyle: receiptRule, paddingTop: 8 }}>
            <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 19 }}>This is the final amount. You pay it in cash when the food arrives. Any price changes need your OK before you order.</Text>
          </View>
        </> : null}
      </Card>
      {p.localError ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ color: colors.danger, fontSize: 15, lineHeight: 23 }}>{p.localError}</Text> : null}
      {<View ref={bar} style={{ ...stick, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 20, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface }}>
        {/* Cash on delivery in both states; below the minimum the subtotal sits under it. */}
        {p.minimum.applies ? <View style={{ paddingLeft: 2, flexShrink: 1 }}>
          <Text style={{ color: colors.ink, fontSize: 12, lineHeight: 16, ...bold }}>Cash on delivery</Text>
          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 4 }}>
            <Text style={{ color: colors.muted, fontSize: 12, lineHeight: 18 }}>{minimumCopy(p.minimum, businessId).subtotalLabel}</Text>
            <Text style={{ color: colors.ink, fontSize: 15, lineHeight: 20, ...bold }}>{money(p.subtotalPaise)}</Text>
          </View>
        </View> : <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 2, flexShrink: 1 }}>
          <View aria-hidden style={{ width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: band ? colors.updatesTint : colors.tint }}><MarketIcon name="cash" color={band ? colors.updatesIcon : colors.primary} size={14} /></View>
          <Text style={{ flexShrink: 1, color: colors.ink, fontSize: 13, lineHeight: 17, ...bold }}>Cash on delivery</Text>
        </View>}
        {/* Read as the button's description: the amount and how it is paid (the visible label keeps the plain accessible name). */}
        <Text nativeID="place-order-amount" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 }}>{`To pay ${money(total)}, cash on delivery`}</Text>
        {/* The accessible name stays the plain label (Place order, Choose a delivery address, ...); the amount is announced as its description. */}
        <Pressable accessibilityRole="button" accessibilityLabel={p.placeLabel} aria-describedby={p.minimum.applies ? 'minimum-order-text' : 'place-order-amount'} accessibilityHint={p.minimum.applies ? undefined : `To pay ${money(total)}, cash on delivery`} accessibilityState={{ disabled: p.placeDisabled || !p.orderingAllowed }} disabled={p.placeDisabled || !p.orderingAllowed} onPress={p.onPlace}
          style={({ pressed }) => ({ flex: 1, flexShrink: 0, minWidth: 168, minHeight: 52, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center', borderRadius: 14, backgroundColor: colors.primary, opacity: p.placeDisabled || !p.orderingAllowed ? 0.5 : pressed ? 0.85 : 1 })}>
          <Text accessible={false} numberOfLines={p.placeLabel === 'Place order' ? 1 : 2} style={{ color: colors.onPrimary, fontSize: 15, lineHeight: 22, textAlign: 'center', ...bold }}>{p.placeLabel === 'Place order' ? `Place order · ${money(total)}` : p.placeLabel}</Text>
        </Pressable>
      </View>}
    </>}
  </View>;
}
