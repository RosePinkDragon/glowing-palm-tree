import { Refusal, type Ports, type Prepared } from './handler.ts';

export type Config = { supabaseUrl: string; anonKey: string; serviceKey: string; fetch?: typeof fetch; log?: (line: string) => void };

const PAGE = 1000;
const MAX_PAGES = 50;

// Real ports over PostgREST and the Auth admin API. Errors carry fixed words only, never a response body or a header.
export function makePorts(config: Config): Ports {
  const supabase = config.supabaseUrl.replace(/\/+$/, '');
  const doFetch = config.fetch ?? fetch;
  const timed = (url: string, init: RequestInit) => doFetch(url, { ...init, signal: AbortSignal.timeout(8000) });
  const service = { apikey: config.serviceKey, authorization: `Bearer ${config.serviceKey}`, 'content-type': 'application/json' };

  // PostgREST puts the SQLSTATE in `code` and our error code in `details`. Anything unparseable becomes an empty refusal.
  async function refusal(res: Response): Promise<Refusal> {
    let code = '', details = '';
    try {
      const body = await res.json();
      if (typeof body?.code === 'string') code = body.code.slice(0, 16);
      if (typeof body?.details === 'string') details = body.details.slice(0, 64);
    } catch { /* keep the empty values */ }
    return new Refusal(res.status, code, details);
  }
  async function rpc(name: string, headers: Record<string, string>, payload: object): Promise<unknown> {
    if (!supabase || !headers.apikey) throw new Error('not configured');
    const res = await timed(`${supabase}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(payload) });
    // 5xx is an outage, not a refusal; 4xx is the database (or the gateway) saying no.
    if (res.status >= 500) { await res.body?.cancel(); throw new Error('database unavailable'); }
    if (!res.ok) throw await refusal(res);
    const text = await res.text();
    return text.trim() ? JSON.parse(text) : null;
  }
  const digits = (phone: string) => phone.replace(/\D/g, '');

  return {
    prepare: async (token, slug, phone): Promise<Prepared> => {
      const row = await rpc('prepare_add_owner', { apikey: config.anonKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, { p_business_slug: slug, p_phone: phone }) as Record<string, unknown> | null;
      if (typeof row?.actor_id !== 'string' || typeof row?.phone !== 'string') throw new Error('unexpected precheck result');
      return { actorId: row.actor_id, phone: row.phone };
    },
    // POST /auth/v1/admin/users (what auth.admin.createUser calls). phone_confirm lets the owner sign in with a code at once.
    createUser: async (phone) => {
      if (!supabase || !config.serviceKey) throw new Error('not configured');
      const res = await timed(`${supabase}/auth/v1/admin/users`, { method: 'POST', headers: service, body: JSON.stringify({ phone, phone_confirm: true }) });
      if (res.ok) {
        const user = await res.json();
        if (typeof user?.id !== 'string') throw new Error('unexpected auth result');
        return user.id;
      }
      let errorCode = '';
      try { const body = await res.json(); if (typeof body?.error_code === 'string') errorCode = body.error_code; } catch { /* fixed words only */ }
      if (res.status === 422 && errorCode === 'phone_exists') return null;
      throw new Error('auth refused');
    },
    // The admin API has no phone lookup, so page through the users (1000 a page, at most 50 pages). Only reached when the phone is
    // already registered.
    findUser: async (phone) => {
      if (!supabase || !config.serviceKey) throw new Error('not configured');
      const wanted = digits(phone);
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await timed(`${supabase}/auth/v1/admin/users?page=${page}&per_page=${PAGE}`, { headers: service });
        if (!res.ok) { await res.body?.cancel(); throw new Error('auth refused'); }
        const users = (await res.json())?.users;
        if (!Array.isArray(users)) throw new Error('unexpected auth result');
        const hit = users.find((u) => typeof u?.id === 'string' && typeof u?.phone === 'string' && digits(u.phone) === wanted);
        if (hit) return hit.id;
        if (users.length < PAGE) return null;
      }
      throw new Error('too many users to search');
    },
    complete: async (slug, actorId, userId, name) => {
      await rpc('complete_add_owner', service, { p_business_slug: slug, p_actor_id: actorId, p_user_id: userId, p_display_name: name });
    },
    log: config.log ?? ((line) => console.error(line)),
  };
}
