import { useEffect, useRef, useState } from 'react';
import { Linking, Platform, Pressable, Text, View } from 'react-native';
import { useFamilies } from './DishAction';
import { useMarketTheme } from './theme';
import { canCopy, copyText, COPIED_MESSAGE, dialMode, phoneCopyValue, phoneDisplay, type ClipboardLike, type DialMode } from './phone-action-model';

/** #202: shared by "Prefer Call?", Help & support and the order status call action, so they all behave the same. */
const srOnly = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 } as const;

/** Web decides synchronously (no layout jump). Native shows the link first and may switch to text once, when canOpenURL answers false. */
export function useDialMode(href: string | null): DialMode {
  const web = Platform.OS === 'web';
  const [mode, setMode] = useState<DialMode>(() => web ? dialMode({ os: 'web', matchMedia: typeof window !== 'undefined' ? window.matchMedia?.bind(window) : null }) : 'link');
  useEffect(() => {
    if (web || !href) return;
    let stale = false;
    Linking.canOpenURL(href).then(canOpen => { if (!stale) setMode(dialMode({ os: Platform.OS, canOpen })); }, () => undefined);
    return () => { stale = true; };
  }, [web, href]);
  return mode;
}

/** The number as selectable plain text (no tel: link), with a Copy button on web when the clipboard is available. */
export function PhoneText({ href, restaurant }: { href: string; restaurant: string }) {
  const { colors } = useMarketTheme();
  const f = useFamilies();
  const clipboard: ClipboardLike = Platform.OS === 'web' && typeof navigator !== 'undefined' ? navigator.clipboard : null;
  const [copyAvailable, setCopyAvailable] = useState(() => canCopy(clipboard));
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const number = phoneDisplay(href);
  const copy = async () => {
    const ok = await copyText(clipboard, phoneCopyValue(href));
    if (!ok) { setCopyAvailable(false); return; }
    setCopied(true); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 2500);
  };
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 6 }}>
    <Text selectable accessibilityLabel={`${restaurant} phone number ${number}`} style={{ color: colors.ink, ...f.semi(16, 24) }}>{number}</Text>
    {copyAvailable ? <Pressable accessibilityRole="button" accessibilityLabel={`Copy ${restaurant} phone number`} onPress={() => void copy()}
      style={({ pressed }) => ({ minHeight: 48, minWidth: 72, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center', borderRadius: 24, borderWidth: 1.5, borderColor: colors.primary, backgroundColor: colors.surface, opacity: pressed ? 0.85 : 1 })}>
      <Text accessible={false} style={{ color: colors.primary, ...f.semi(14, 20) }}>{copied ? 'Copied' : 'Copy'}</Text>
    </Pressable> : null}
    {/* Always mounted so assistive technology announces the change; it takes no space. */}
    {copyAvailable ? <Text role="status" aria-live="polite" style={srOnly}>{copied ? COPIED_MESSAGE : ''}</Text> : null}
  </View>;
}
