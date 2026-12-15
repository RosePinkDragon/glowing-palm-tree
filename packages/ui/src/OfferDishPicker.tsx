import { useRef, useState } from 'react';
import { Platform, Pressable, Text, TextInput, View } from 'react-native';
import { formatINRFromPaise } from '@market/core';
import type { OfferDish } from '@market/services';
import { MarketButton } from './components';
import { dishAddBlock, dishCountLabel, groupDishChoices, leftOutNote, maxOfferDishes, overlapRule, type DishChoice } from './dish-offer-form-model.ts';
import { useMarketFonts, useMarketTheme } from './theme';

// Dish picker for the owners' special-price offers (#182 slice D4a): the dishes already chosen come first, each with its own price field
// (so an error is never hidden by the search), then a searchable menu grouped by category to add more from.
const wrap = Platform.OS === 'web' ? ({ overflowWrap: 'anywhere', wordBreak: 'break-word' } as object) : {};
const inr = (paise: number) => formatINRFromPaise(paise);
export type MenuState = 'loading' | 'ready' | 'error';

export function OfferDishPicker({ menu, menuState, onRetryMenu, chosen, prices, errors, fieldError, notes, disabled, onAdd, onRemove, onPrice, onSubmit, registerFocus }: {
  menu: readonly DishChoice[] | null; menuState: MenuState; onRetryMenu: () => void; chosen: readonly OfferDish[]; prices: Readonly<Record<string, string>>; errors: Readonly<Record<string, string>>;
  fieldError?: string; notes: ReadonlyMap<string, string>; disabled: boolean; onAdd: (dish: DishChoice) => void; onRemove: (id: string) => void; onPrice: (id: string, text: string) => void; onSubmit: () => void;
  registerFocus: (key: string, node: { focus(): void } | null) => void;
}) {
  const { colors } = useMarketTheme();
  const fonts = useMarketFonts();
  const [query, setQuery] = useState('');
  const searchRef = useRef<{ focus?: () => void } | null>(null), headingRef = useRef<{ focus?: () => void } | null>(null);
  /** Search when it is there, otherwise the heading (the menu has not loaded): a problem with the list always has somewhere to send focus. */
  const focusList = () => (searchRef.current ?? headingRef.current)?.focus?.();
  const ready = menuState === 'ready';
  const body = (size = 15) => ({ color: colors.ink, fontSize: size, lineHeight: Math.round(size * 1.45), ...(fonts.body ? { fontFamily: fonts.body } : {}), ...wrap });
  const bold = fonts.bodyBold ? { fontFamily: fonts.bodyBold } : { fontWeight: '700' as const };
  const muted = { ...body(13), color: colors.muted };
  const byId = new Map((menu ?? []).map(d => [d.id.toLowerCase(), d]));
  const chosenIds = new Set(chosen.map(d => d.menuItemId.toLowerCase()));
  const groups = groupDishChoices(menu ?? [], query);
  const shownCount = groups.reduce((n, g) => n + g.dishes.length, 0);
  const input = (id: string, name: string, dish: DishChoice | undefined) => {
    const error = errors[id], note = notes.get(id), described = [error ? `offer-dish-${id}-error` : '', note ? `offer-dish-${id}-note` : ''].filter(Boolean).join(' ') || undefined;
    return <View key={id} style={{ gap: 8, padding: 14, borderRadius: 14, borderWidth: 1, borderColor: error ? colors.danger : colors.border, backgroundColor: colors.surface }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ ...body(15), ...bold }}>{name}</Text>
          <Text style={muted}>{dish ? `Menu price ${inr(dish.pricePaise)}${dish.isAvailable ? '' : ' · Unavailable now'}` : ready ? 'Not on your menu any more' : 'Menu not loaded, so the price cannot be checked here'}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${name}`} disabled={disabled} onPress={() => { onRemove(id); if (Platform.OS === 'web') setTimeout(focusList, 0); }} style={({ pressed }) => ({ minHeight: 48, minWidth: 48, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center', opacity: disabled ? 0.5 : pressed ? 0.6 : 1 })}>
          <Text aria-hidden style={{ ...body(14), color: colors.danger, ...bold }}>Remove</Text>
        </Pressable>
      </View>
      <Text nativeID={`offer-dish-${id}-label`} style={{ ...body(14), ...bold }}>Special price</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 52, borderWidth: error ? 2 : 1, borderColor: error ? colors.danger : colors.fieldBorder, borderRadius: 14, backgroundColor: colors.surface, paddingHorizontal: 14, gap: 6 }}>
        <Text aria-hidden style={body(16)}>₹</Text>
        <TextInput ref={node => registerFocus(`dish:${id}`, node)} value={prices[id] ?? ''} editable={!disabled} onChangeText={text => onPrice(id, text)} onSubmitEditing={onSubmit} maxLength={12}
          accessibilityLabel={`Special price for ${name}`} aria-label={`Special price for ${name}`} aria-invalid={error ? true : undefined} aria-describedby={described} accessibilityHint={error}
          inputMode="decimal" keyboardType="decimal-pad" autoComplete="off" autoCorrect={false} returnKeyType="done" placeholder="0 for free" placeholderTextColor={colors.muted}
          style={{ flex: 1, minWidth: 0, minHeight: 48, color: colors.ink, fontSize: 16, ...(fonts.body ? { fontFamily: fonts.body } : {}), ...({ outlineStyle: 'none' } as object) }} />
      </View>
      {error ? <Text nativeID={`offer-dish-${id}-error`} role="alert" accessibilityRole="alert" style={{ ...body(14), color: colors.danger }}>{error}</Text> : null}
      {note ? <Text nativeID={`offer-dish-${id}-note`} style={{ ...muted, color: colors.warning }}>{note}</Text> : null}
    </View>;
  };
  return <View style={{ gap: 14 }}>
    <View style={{ gap: 4 }}>
      <Text ref={(node: unknown) => { headingRef.current = node as { focus?: () => void } | null; registerFocus('dishes', node ? { focus: focusList } : null); }} accessibilityRole="header" aria-level={3} {...({ tabIndex: -1 } as object)} style={{ ...body(15), ...bold, ...({ outlineStyle: 'none' } as object) }}>Dishes and special prices</Text>
      <Text style={muted}>Choose up to {maxOfferDishes} dishes and give each a price below its menu price. Enter 0 for a free dish.</Text>
      {fieldError ? <Text nativeID="offer-dishes-error" role="alert" accessibilityRole="alert" style={{ ...body(14), color: colors.danger }}>{fieldError}</Text> : null}
    </View>
    <View style={{ gap: 10 }}>
      <Text style={{ ...body(14), ...bold }} accessibilityLiveRegion="polite" role="status">Chosen: {dishCountLabel(chosen.length)} of {maxOfferDishes}</Text>
      {chosen.map(row => { const dish = byId.get(row.menuItemId.toLowerCase()); return input(row.menuItemId, dish?.name ?? (ready ? 'A dish no longer on the menu' : 'Dish'), dish); })}
      {chosen.length ? <Text style={muted}>{overlapRule} {leftOutNote}</Text> : null}
    </View>
    {menuState === 'loading' ? <Text role="status" style={muted}>Loading your menu…</Text> : null}
    {menuState === 'error' ? <View role="alert" accessibilityRole="alert" style={{ gap: 10, padding: 14, borderRadius: 14, backgroundColor: colors.warningTint }}>
      <Text style={{ ...body(15), color: colors.warning, ...bold }}>Couldn't load your menu, so dishes can't be chosen or checked.</Text>
      <MarketButton label="Try again" variant="secondary" onPress={onRetryMenu} />
    </View> : null}
    {menuState === 'ready' && menu && !menu.length ? <Text style={body(14)}>Your menu has no dishes yet. Add dishes in Menu first, then come back.</Text> : null}
    {menuState === 'ready' && menu?.length ? <View style={{ gap: 10 }}>
      <Text nativeID="offer-dish-search-label" style={{ ...body(15), ...bold }}>Add dishes</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 52, borderWidth: 1, borderColor: colors.fieldBorder, borderRadius: 14, backgroundColor: colors.surface, paddingHorizontal: 14, gap: 6 }}>
        <TextInput ref={node => { searchRef.current = node as { focus?: () => void } | null; }} value={query} onChangeText={setQuery} editable={!disabled} accessibilityLabel="Search dishes" aria-label="Search dishes" aria-describedby={fieldError ? 'offer-dishes-error' : undefined} aria-invalid={fieldError ? true : undefined}
          placeholder="Search by dish or category" placeholderTextColor={colors.muted} maxLength={40} autoComplete="off" autoCorrect={false} returnKeyType="search"
          style={{ flex: 1, minWidth: 0, minHeight: 48, color: colors.ink, fontSize: 16, ...(fonts.body ? { fontFamily: fonts.body } : {}), ...({ outlineStyle: 'none' } as object) }} />
        {query ? <Pressable accessibilityRole="button" accessibilityLabel="Clear search" onPress={() => setQuery('')} style={({ pressed }) => ({ minHeight: 48, minWidth: 48, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.6 : 1 })}><Text aria-hidden style={{ ...body(14), color: colors.muted, ...bold }}>Clear</Text></Pressable> : null}
      </View>
      <Text role="status" accessibilityLiveRegion="polite" style={muted}>{query.trim() ? `${shownCount} ${shownCount === 1 ? 'dish matches' : 'dishes match'}` : `${menu.length} ${menu.length === 1 ? 'dish' : 'dishes'} on your menu`}</Text>
      {groups.map(group => <View key={group.category} role="group" aria-label={group.category} style={{ gap: 6 }}>
        <Text accessibilityRole="header" aria-level={4} style={{ ...muted, fontSize: 12, letterSpacing: 1.2, textTransform: 'uppercase', ...bold }}>{group.category}</Text>
        {group.dishes.map(dish => {
          const on = chosenIds.has(dish.id.toLowerCase()), block = on ? null : dishAddBlock(dish, chosen.length), off = disabled || block !== null;
          const toggle = () => { if (on) onRemove(dish.id); else onAdd(dish); };
          // A checkbox is toggled with Space as well as Enter. The web layer only gives Space to buttons, and Space must not scroll the page.
          const space = { onKeyDown: (event: { key: string; preventDefault(): void }) => { if (event.key === ' ' && !off) { event.preventDefault(); toggle(); } } };
          return <Pressable key={dish.id} accessibilityRole="checkbox" aria-checked={on} accessibilityState={{ checked: on, disabled: off }} disabled={off} {...(Platform.OS === 'web' ? (space as object) : {})}
            accessibilityLabel={`${dish.name}, ${inr(dish.pricePaise)}${block ? `. ${block}` : ''}`}
            onPress={toggle}
            style={({ pressed }) => ({ minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 14, borderWidth: on ? 2 : 1, borderColor: on ? colors.primary : colors.border, backgroundColor: pressed ? colors.tint : colors.surface, opacity: block ? 0.6 : 1 })}>
            <View aria-hidden style={{ width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: on ? colors.primary : colors.inputBorder, backgroundColor: on ? colors.primary : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
              {on ? <Text style={{ color: colors.onPrimary, fontSize: 14, ...bold }}>✓</Text> : null}
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={body(15)}>{dish.name}</Text>
              {block || on ? <Text style={muted}>{block ?? 'Chosen. Enter its special price above.'}</Text> : null}
            </View>
            {block ? null : <Text aria-hidden style={{ ...body(14), ...bold }}>{inr(dish.pricePaise)}</Text>}
          </Pressable>;
        })}
      </View>)}
      {query.trim() && !shownCount ? <Text style={body(14)}>No dishes match “{query.trim()}”.</Text> : null}
    </View> : null}
  </View>;
}
