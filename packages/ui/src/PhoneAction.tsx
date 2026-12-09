import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { useFamilies } from './DishAction';
import { useMarketTheme } from './theme';
import { canCopy, copyText, COPIED_MESSAGE, COPY_FAILED_MESSAGE, dialMode, phoneCopyValue, phoneDisplay, type ClipboardLike, type DialMode } from './phone-action-model';

/** #202: shared by "Prefer Call?", Help & support and the order status call action, so they all behave the same. */
const srOnly = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 } as const;

/** Decided synchronously on the first render (web: pointer type; native: always the link), so nothing swaps afterwards and the layout never jumps. The href argument is kept so call sites stay unchanged. */
export function useDialMode(_href: string | null): DialMode {
  const [mode] = useState<DialMode>(() => dialMode({ os: Platform.OS, matchMedia: Platform.OS === 'web' && typeof window !== 'undefined' ? window.matchMedia?.bind(window) : null }));
  return mode;
}

/** The number as selectable plain text (no tel: link), with a Copy button on web when the clipboard is available. */
export function PhoneText({ href, restaurant }: { href: string; restaurant: string }) {
  const { colors } = useMarketTheme();
  const f = useFamilies();
  const clipboard: ClipboardLike = Platform.OS === 'web' && typeof navigator !== 'undefined' ? navigator.clipboard : null;
  const copyAvailable = canCopy(clipboard);
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const number = phoneDisplay(href);
  // A failed write keeps the (focused) button and says so through the live region; the number stays selectable.
  const copy = async () => {
    const ok = await copyText(clipboard, phoneCopyValue(href));
    setState(ok ? 'copied' : 'failed'); clearTimeout(timer.current); timer.current = setTimeout(() => setState('idle'), 2500);
  };
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 6 }}>
    <Text selectable style={{ color: colors.ink, ...f.semi(16, 24) }}>{number}</Text>
    {copyAvailable ? <Pressable accessibilityRole="button" accessibilityLabel={`${state === 'copied' ? 'Copied' : 'Copy'} ${restaurant} phone number`} onPress={() => void copy()}
      style={({ pressed }) => ({ minHeight: 48, minWidth: 72, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center', borderRadius: 24, borderWidth: 1.5, borderColor: colors.primary, backgroundColor: colors.surface, opacity: pressed ? 0.85 : 1 })}>
      <Text accessible={false} style={{ color: colors.primary, ...f.semi(14, 20) }}>{state === 'copied' ? 'Copied' : 'Copy'}</Text>
    </Pressable> : null}
    {/* Always mounted so assistive technology announces the change; it takes no space. */}
    {copyAvailable ? <Text role="status" aria-live="polite" style={srOnly}>{state === 'copied' ? COPIED_MESSAGE : state === 'failed' ? COPY_FAILED_MESSAGE : ''}</Text> : null}
  </View>;
}
