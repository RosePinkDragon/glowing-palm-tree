import { useEffect, useState, type RefObject } from 'react';
import type { createMarketServices } from '@market/services';
import { nextIdentity, sameIdentity, type Identity } from './checkout-state';

type Services = ReturnType<typeof createMarketServices>;
type Session = Awaited<ReturnType<Services['auth']['session']>>;
export function useMarketAuth(services: Services, identity: RefObject<Identity>, setError: (error: string) => void) {
  const [session, setSession] = useState<Session>(null);
  const [authReady, setAuthReady] = useState(false);
  const [identityVersion, setIdentityVersion] = useState(0);
  useEffect(() => {
    let active = true;
    setAuthReady(false);
    if (services.mode === 'backend') {
      const started = identity.current; let authEventSeen = false;
      const applySession = (s: Session) => { const next = nextIdentity(identity.current, s?.user.id ?? null); if (next !== identity.current) { identity.current = next; setIdentityVersion(next.generation); } setSession(s); setAuthReady(true); };
      void services.auth.session().then(s => { if (active && !authEventSeen && sameIdentity(started, identity.current)) applySession(s); }).catch(e => { if (active && !authEventSeen && sameIdentity(started, identity.current)) { setError(messageOf(e)); setAuthReady(true); } });
      const unsubscribe = services.auth.onChange(async (_event, s) => { if (active) { authEventSeen = true; applySession(s); } });
      return () => { active = false; unsubscribe(); services.dispose(); };
    }
    setAuthReady(true);
    return () => { active = false; services.dispose(); };
  }, [services, identity, setError]);
  return { session, authReady, identityVersion };
}
function messageOf(error: unknown) { return error instanceof Error ? error.message : 'Something went wrong. Please try again.'; }
