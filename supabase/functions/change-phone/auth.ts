import { actorFromVerifiedBearer, Refusal, type Ports } from './handler.ts';

export function phoneChangePorts(
  { supabase, serviceKey, publicKey }: { supabase: string; serviceKey: string; publicKey: string },
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
): Ports {
  function authHeaders(bearer?: string) {
    return { apikey: publicKey, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), 'content-type': 'application/json' };
  }
  async function timedFetch(path: string, init: RequestInit) {
    if (!supabase || !serviceKey || !publicKey) throw new Error('change-phone is not configured');
    return fetcher(`${supabase}${path}`, { ...init, signal: AbortSignal.timeout(6500) });
  }
  async function rpc(name: string, body: unknown) {
    const res = await timedFetch(`/rest/v1/rpc/${name}`, {
      method: 'POST', headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await res.json();
    if (res.ok) return result;
    if (result?.code === '42501') throw new Refusal(401, 'sign_in_required');
    if (result?.details === 'ACCOUNT_LIFECYCLE_PENDING') throw new Refusal(409, 'account_unavailable');
    throw new Error('phone change database request failed');
  }
  const args = ({ actor, destination }: Parameters<Ports['claim']>[0]) => ({
    p_user: actor.userId, p_session: actor.sessionId, p_current: actor.currentPhone, p_destination: destination,
  });
  function authRefusal(response: Response, value: { code?: unknown; error_code?: unknown; msg?: unknown; message?: unknown } | null, verifying: boolean): never {
    const code = value?.error_code ?? value?.code;
    if (code === 'phone_exists' || code === 'user_already_exists') throw new Refusal(409, 'number_in_use');
    if (response.status === 429 || value?.message === 'RATE_LIMITED' || value?.msg === 'RATE_LIMITED') throw new Refusal(429, 'rate_limited');
    if (value?.message === 'NOT_ON_WHATSAPP' || value?.msg === 'NOT_ON_WHATSAPP') throw new Refusal(422, 'not_on_whatsapp');
    if (code === 'otp_expired' || (verifying && response.status === 403)) throw new Refusal(400, 'invalid_code');
    throw new Error('Auth refused the phone change');
  }
  return {
    authenticate: async bearer => {
      const res = await timedFetch('/auth/v1/user', { headers: authHeaders(bearer) });
      if (res.status === 401 || res.status === 403) return null;
      if (!res.ok) throw new Error('Auth user lookup failed');
      return actorFromVerifiedBearer(bearer, await res.json(), Math.floor(now() / 1000));
    },
    claim: async (change, ip) => {
      // GoTrue otherwise updates the phone immediately. With email enabled an OTP claim
      // could also come from an email login. Check both settings before any lookups.
      const settings = await timedFetch('/auth/v1/settings', { headers: authHeaders() });
      const config = settings.ok ? await settings.json() : null;
      if (config?.phone_autoconfirm !== false || config.external?.phone !== true || config.external?.email !== false) {
        throw new Error('Phone-only authentication with phone confirmations is required');
      }
      const result = await rpc('claim_customer_phone_change', { ...args(change), p_ip: ip });
      if (!['allowed', 'same_number', 'number_in_use', 'rate_limited'].includes(result?.outcome)) throw new Error('Invalid claim response');
      return { outcome: result.outcome, attemptId: typeof result.attempt_id === 'string' ? result.attempt_id : undefined };
    },
    send: async (bearer, change) => {
      const res = await timedFetch('/auth/v1/user', {
        method: 'PUT', headers: authHeaders(bearer), body: JSON.stringify({ phone: change.destination }),
      });
      if (!res.ok) authRefusal(res, await res.json(), false);
    },
    ready: async (change, attemptId) => await rpc('customer_phone_change_ready', { ...args(change), p_attempt: attemptId }) === true,
    confirm: async ({ actor, destination }, code) => {
      const res = await timedFetch('/auth/v1/verify', {
        method: 'POST', headers: authHeaders(), body: JSON.stringify({ type: 'phone_change', phone: destination, token: code }),
      });
      const value = await res.json();
      if (!res.ok) authRefusal(res, value, true);
      if (value?.user?.id !== actor.userId || String(value?.user?.phone ?? '').replace(/^\+/, '') !== destination
        || typeof value?.access_token !== 'string' || !value.access_token || typeof value?.refresh_token !== 'string' || !value.refresh_token) {
        throw new Error('Auth did not confirm the expected account');
      }
      return { accessToken: value.access_token, refreshToken: value.refresh_token };
    },
  };
}
