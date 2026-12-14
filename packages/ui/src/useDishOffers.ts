import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import type { BusinessSlug, MenuItem } from '@market/core';
import type { ActiveDishOffer, createMarketServices } from '@market/services';
import { dishOffersByMenuItem, msUntilDishOfferEdge, type DishSpecial } from './dish-offer-model';
import { REFRESH_INTERVAL_MS, isCurrentResponse, menuPriceKey, offersForCustomer, sameSpecials, shouldStartRefresh, timerDelayFromEdge, type RefreshTrigger } from './dish-offers-refresh';

type Services = Pick<ReturnType<typeof createMarketServices>, 'listActiveDishOffers'>;
const NONE: ReadonlyMap<string, DishSpecial> = new Map();
const NO_OFFERS: readonly ActiveDishOffer[] = [];

/**
 * Dish special prices for the customer menu (#182 slice D3a-1b). Display only and in memory only: nothing here reaches the cart, storage or a bill,
 * and the server reprices the order. Off (`enabled` false: demo, no restaurant yet, menu still loading) means an empty map and no request.
 * The offers come from the server when the menu first loads, when the menu's dishes or prices change, when the page is shown again or focused (or the app becomes active), when the
 * network returns and every 5 minutes. A failure or an empty list means menu prices. Answers that arrive late, out of order or after unmount are ignored.
 * What is special is worked out from the clock at render time, and a timer at the next window edge or offer end re-renders, so a special DISAPPEARS
 * exactly on time without another request. The server lists only offers that are open now, so one that opens later (or a new one) appears at the next
 * refresh: when the page is shown or focused, the app becomes active, the network returns, or the 5-minute timer fires.
 * `hasOrdered`: first-order-only offers are left out before the best price per dish is chosen for a customer whose order list already holds an order that is not cancelled (the server's own rule), so an everyday offer on the same dish still shows.
 * When that is unknown (signed out, orders not loaded yet) they stay shown and the server decides at checkout.
 */
export function useDishOffers({ services, businessId, menu, enabled, hasOrdered = false }: {
  services: Services; businessId: BusinessSlug; menu: readonly MenuItem[]; enabled: boolean; hasOrdered?: boolean;
}): ReadonlyMap<string, DishSpecial> {
  const [loaded, setLoaded] = useState<{ owner: Services; businessId: BusinessSlug; offers: readonly ActiveDishOffer[] }>({ owner: services, businessId, offers: NO_OFFERS });
  const [tick, setTick] = useState(0);
  const run = useRef({ seq: 0, inFlight: false, lastStartedAt: null as number | null });
  const active = enabled && menu.length > 0;
  // The listing depends only on which dishes cost what: a background re-read of the same menu (a new array) must not ask again.
  const menuKey = useMemo(() => menuPriceKey(menu), [menu]);
  const latestMenu = useRef(menu); latestMenu.current = menu;

  useEffect(() => {
    const state = run.current;
    if (!active) { state.seq++; state.inFlight = false; return; }
    const web = Platform.OS === 'web' && typeof document !== 'undefined' && typeof window !== 'undefined';
    /** A hidden tab or a backgrounded app does not poll; being shown again asks. */
    const away = () => web ? document.hidden : AppState.currentState !== 'active';
    const start = (trigger: RefreshTrigger) => {
      const now = Date.now();
      if (!shouldStartRefresh({ trigger, now, lastStartedAt: state.lastStartedAt, inFlight: state.inFlight, hidden: away() })) return;
      const seq = ++state.seq;
      state.inFlight = true; state.lastStartedAt = now;
      Promise.resolve().then(() => services.listActiveDishOffers(businessId, latestMenu.current)).catch(() => NO_OFFERS).then(list => {
        if (!isCurrentResponse(seq, state.seq)) return;
        state.inFlight = false;
        const offers = Array.isArray(list) ? list : NO_OFFERS;
        setLoaded(previous => previous.owner === services && previous.businessId === businessId && !previous.offers.length && !offers.length ? previous : { owner: services, businessId, offers });
      });
    };
    start('menu');
    const timer = setInterval(() => start('interval'), REFRESH_INTERVAL_MS);
    const look = (trigger: RefreshTrigger) => { setTick(value => value + 1); start(trigger); };
    let unsubscribe: () => void;
    if (web) {
      const visible = () => { if (!document.hidden) look('visible'); };
      const focus = () => look('focus'), online = () => look('online');
      document.addEventListener('visibilitychange', visible); window.addEventListener('focus', focus); window.addEventListener('online', online);
      unsubscribe = () => { document.removeEventListener('visibilitychange', visible); window.removeEventListener('focus', focus); window.removeEventListener('online', online); };
    } else {
      const subscription = AppState.addEventListener('change', next => { if (next === 'active') look('active'); });
      unsubscribe = () => subscription.remove();
    }
    return () => { clearInterval(timer); unsubscribe(); state.seq++; state.inFlight = false; };
  }, [services, businessId, menuKey, active]);

  const listed = active && loaded.owner === services && loaded.businessId === businessId ? loaded.offers : NO_OFFERS;
  const offers = useMemo(() => offersForCustomer(listed, hasOrdered), [listed, hasOrdered]);
  // A timer to the next window edge (not a poll): the same pattern as the opening hours. No edge, no timer.
  useEffect(() => {
    const delay = offers.length ? timerDelayFromEdge(msUntilDishOfferEdge(offers, new Date())) : null;
    if (delay === null) return;
    const timer = setTimeout(() => setTick(value => value + 1), delay);
    return () => clearTimeout(timer);
  }, [offers, tick]);

  const shown = useRef<ReadonlyMap<string, DishSpecial>>(NONE);
  const computed = offers.length ? dishOffersByMenuItem(offers, menu, new Date()) : NONE;
  if (!sameSpecials(shown.current, computed)) shown.current = computed;
  return shown.current;
}
