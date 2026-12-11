import { useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createMarketServices } from '@market/services';
import { createWebPerformanceCollector } from '@market/notifications/performance';
import type { AppAudience, BusinessSlug } from '@market/core';
import { useNotificationPreferences } from './useNotificationPreferences';
import { attemptKey, readAttempt, type CheckoutAttempt, type Identity } from './checkout-state';
import { useMarketAuth } from './useMarketAuth';
import { useMarketCatalog } from './useMarketCatalog';
import { useMarketOrders } from './useMarketOrders';
import { useMarketProfile } from './useMarketProfile';
export function messageOf(error: unknown) { return error instanceof Error ? error.message : 'Something went wrong. Please try again.'; }
export function useMarket(businessId: BusinessSlug, audience: AppAudience = 'customer') {
  const performanceCollector = useMemo(() => createWebPerformanceCollector({
    enabled: Platform.OS === 'web' && process.env.EXPO_PUBLIC_PERFORMANCE_COLLECTOR_ENABLED === 'true',
    supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL,
    brand: businessId, audience,
  }), [businessId, audience]);
  const services = useMemo(() => {
    const base = createMarketServices({ businessSlug: businessId, audience });
    if (!performanceCollector || base.mode !== 'backend') return base;
    return {
      ...base,
      getMenu: performanceCollector.measure('menu_load', base.getMenu),
      placeOrder: performanceCollector.measure('checkout_submit', base.placeOrder),
    };
  }, [businessId, audience, performanceCollector]);
  const identity = useRef<Identity>({ userId: null, generation: 0 });
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState<CheckoutAttempt | null>(null);
  const [attemptReady, setAttemptReady] = useState(false);
  const [storageError, setStorageError] = useState('');
  const auth = useMarketAuth(services, identity, setError);
  const catalog = useMarketCatalog(services, audience === 'customer');
  const orders = useMarketOrders(services, auth.session, identity, auth.identityVersion, audience === 'customer');
  const { profile } = useMarketProfile(services, auth.session, identity, auth.identityVersion, auth.authReady, audience === 'customer');
  const preferences = useNotificationPreferences(businessId, audience, auth.session, services, orders.refreshOrders, performanceCollector);
  useEffect(() => {
    let active = true;
    const onStorage = (event: StorageEvent) => {
      if (event.key === null) { setStorageError('Saved checkout state was cleared in another window. Check your orders before placing another order.'); return; }
      if (event.key !== attemptKey(businessId)) return;
      try { setAttempt(readAttempt(event.newValue, businessId)); } catch (e) { setStorageError(messageOf(e)); }
    };
    if (Platform.OS === 'web' && typeof window !== 'undefined') window.addEventListener('storage', onStorage);
    const stopStorage = () => { if (Platform.OS === 'web' && typeof window !== 'undefined') window.removeEventListener('storage', onStorage); };
    void AsyncStorage.getItem(attemptKey(businessId)).then(value => { if (active) setAttempt(readAttempt(value, businessId)); }).catch(e => { if (active) setStorageError(messageOf(e)); }).finally(() => { if (active) setAttemptReady(true); });

    return () => { active = false; stopStorage(); };
  }, [businessId]);
  return { services, preferences, profile, identity, error: error || catalog.catalogError || orders.ordersError, setError, attempt, setAttempt, attemptReady, storageError, ...auth, ...catalog, ...orders };
}
