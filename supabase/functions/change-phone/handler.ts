import { clientIp, normalisePhone } from '../request-owner-code/handler.ts';

export type Actor = { userId: string; sessionId: string; currentPhone: string; freshOtp: boolean };
type Change = { actor: Actor; destination: string };
type Outcome = 'allowed' | 'same_number' | 'number_in_use' | 'rate_limited';
export type Claim = { outcome: Outcome; attemptId?: string };
export type Confirmed = { accessToken: string; refreshToken: string };
export type Ports = {
  authenticate: (bearer: string) => Promise<Actor | null>;
  claim: (change: Change, ip: string | null) => Promise<Claim>;
  send: (bearer: string, change: Change) => Promise<void>;
  ready: (change: Change, attemptId: string | null) => Promise<boolean>;
  confirm: (change: Change, code: string) => Promise<Confirmed>;
};

export class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; }
}

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type',
  'access-control-allow-methods': 'POST, OPTIONS',
};
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), {
  status, headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' },
});
const denied = (status: number, error: string) => json(status, { ok: false, error });
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// The calling adapter must first validate this exact bearer with Auth. Never grant access by decoding a JWT alone.
export function actorFromVerifiedBearer(bearer: string, user: { id?: unknown; phone?: unknown }, now: number): Actor | null {
  let claims: { sub?: unknown; session_id?: unknown; phone?: unknown; amr?: unknown; role?: unknown; is_anonymous?: unknown };
  try { claims = JSON.parse(atob(bearer.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); }
  catch { return null; }
  const currentPhone = normalisePhone(user.phone);
  if (!claims || claims.role !== 'authenticated' || claims.is_anonymous === true || typeof claims.sub !== 'string'
    || !uuid.test(claims.sub) || claims.sub !== user.id || typeof claims.session_id !== 'string' || !uuid.test(claims.session_id)
    || !currentPhone || normalisePhone(claims.phone) !== currentPhone) return null;
  const freshOtp = Array.isArray(claims.amr) && claims.amr.some(entry => entry?.method === 'otp'
    && Number.isInteger(entry.timestamp) && entry.timestamp <= now && now - entry.timestamp < 300);
  return { userId: claims.sub, sessionId: claims.session_id, currentPhone: currentPhone.slice(1), freshOtp };
}

const statuses = { same_number: 400, number_in_use: 409, rate_limited: 429 } as const;
export async function handle(request: Request, ports: Ports): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return denied(405, 'method_not_allowed');
  const bearer = /^Bearer ([\w.-]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!bearer || bearer.length > 8192) return denied(401, 'sign_in_required');
  let body: { action?: unknown; phone?: unknown; code?: unknown } | null;
  try {
    const text = await request.text();
    if (text.length > 1024) return denied(400, 'invalid_request');
    body = JSON.parse(text);
  } catch { return denied(400, 'invalid_request'); }
  const action = body?.action;
  if (action !== 'start' && action !== 'confirm') return denied(400, 'invalid_request');
  const phone = normalisePhone(body?.phone);
  if (!phone) return denied(400, 'invalid_phone');
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (action === 'confirm' && !/^\d{6}$/.test(code)) return denied(400, 'invalid_code');
  try {
    const actor = await ports.authenticate(bearer);
    if (!actor) return denied(401, 'sign_in_required');
    const change = { actor, destination: phone.slice(1) };
    if (action === 'start') {
      if (!actor.freshOtp) return denied(403, 'reauthentication_required');
      const { outcome, attemptId } = await ports.claim(change, clientIp(request.headers));
      if (outcome !== 'allowed') return denied(statuses[outcome], outcome);
      if (!attemptId) return denied(503, 'unavailable');
      await ports.send(bearer, change);
      if (!await ports.ready(change, attemptId)) return denied(503, 'unavailable');
      return json(200, { ok: true });
    }
    if (!await ports.ready(change, null)) return denied(400, 'invalid_code');
    return json(200, { ok: true, ...await ports.confirm(change, code) });
  } catch (error) {
    return error instanceof Refusal ? denied(error.status, error.code) : denied(503, 'unavailable');
  }
}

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
