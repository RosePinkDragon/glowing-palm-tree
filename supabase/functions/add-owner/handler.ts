// Owner adds another owner (#59, slice C2). The caller's own JWT proves who they are; the service role is used only to find or
// create the Auth user and to run complete_add_owner. Everything else goes through Ports so it can be tested without a network.
//
// Order matters: the name is validated FIRST (a bad name must never leave an Auth user behind), then prepare_add_owner runs AS THE
// CALLER, then the Auth user is created or found, then complete_add_owner (service role) re-checks under locks and writes the audit.
// The response is `{ ok: true }` or `{ ok: false, error }` with a fixed code. Server messages, ids, phones and names are never
// echoed or logged.

/** What prepare_add_owner returns: the caller's id (from their JWT, never from the request) and the normalised +91 phone. */
export type Prepared = { actorId: string; phone: string };

/** A refusal by the database: its HTTP status, SQLSTATE and detail code only. The message is dropped on purpose. */
export class Refusal extends Error {
  readonly status: number;
  readonly sqlstate: string;
  readonly detail: string;
  constructor(status: number, sqlstate: string, detail: string) {
    super('refused');
    this.status = status;
    this.sqlstate = sqlstate;
    this.detail = detail;
  }
}

export type Ports = {
  /** prepare_add_owner AS THE CALLER (their JWT). Throws Refusal for any answer from the server; any other throw is an outage. */
  prepare: (token: string, slug: string, phone: string) => Promise<Prepared>;
  /** Service role. Creates a phone-confirmed Auth user; null means the phone is already registered. */
  createUser: (phone: string) => Promise<string | null>;
  /** Service role. The Auth user with this phone, or null. */
  findUser: (phone: string) => Promise<string | null>;
  /** complete_add_owner (service role). Throws Refusal for any answer from the server. */
  complete: (slug: string, actorId: string, userId: string, name: string) => Promise<void>;
  /** Fixed strings only. */
  log: (line: string) => void;
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-max-age': '86400',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (status: number, error: string) => json(status, { ok: false, error });

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E164_IN = /^\+91[6-9][0-9]{9}$/;
const BEARER = /^Bearer ([A-Za-z0-9._~+/=-]{1,4096})$/;
export const NAME_MAX = 120;
// Mirrors the database constraint: no control characters or invisible spacing and bidi characters. ZWJ and ZWNJ stay valid for Indic names.
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u00A0\u00AD\u2000-\u200B\u200E\u200F\u2028-\u202F\u205F\u2060\u2066-\u2069\u3000\uFEFF]/u;

/**
 * The trimmed name (ASCII spaces only, like the database's btrim), or null when it is not 1 to 120 code points without control or
 * invisible characters or lone surrogates. Checked before any Auth call.
 */
export function validDisplayName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > NAME_MAX * 2 + 64) return null;
  const name = value.replace(/^ +| +$/g, '');
  const length = [...name].length;
  if (length < 1 || length > NAME_MAX || FORBIDDEN.test(name)) return null;
  for (const char of name) {
    const unit = char.charCodeAt(0);
    if (char.length === 1 && unit >= 0xd800 && unit <= 0xdfff) return null;
  }
  return name;
}

// Database detail codes (C1 migration) to the function's stable error codes. Anything else is an outage, never echoed.
const REFUSALS: Record<string, [number, string]> = {
  INVALID_SESSION: [401, 'unauthorized'],
  OWNER_ACCESS_REQUIRED: [403, 'owner_access_required'],
  INVALID_PHONE: [400, 'invalid_phone'],
  INVALID_DISPLAY_NAME: [400, 'invalid_display_name'],
  INVALID_REQUEST: [400, 'invalid_request'],
  INVALID_TARGET: [400, 'invalid_request'],
  ALREADY_OWNER: [409, 'already_owner'],
  TARGET_PENDING_DELETION: [409, 'target_pending_deletion'],
  TARGET_NOT_FOUND: [404, 'target_not_found'],
  RATE_LIMITED: [429, 'rate_limited'],
};
function refusalResponse(error: Refusal): Response {
  // 401 from the gateway or PostgREST (missing, expired or invalid JWT) carries no detail code.
  if (error.status === 401) return fail(401, 'unauthorized');
  const mapped = Object.hasOwn(REFUSALS, error.detail) ? REFUSALS[error.detail] : undefined;
  return mapped ? fail(mapped[0], mapped[1]) : fail(503, 'unavailable');
}

export async function handle(request: Request, ports: Ports): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return fail(405, 'method_not_allowed');

  const token = BEARER.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) return fail(401, 'unauthorized');

  let body: { slug?: unknown; phone?: unknown; name?: unknown };
  try {
    const text = await request.text();
    if (text.length > 2048) return fail(400, 'invalid_request');
    body = JSON.parse(text);
  } catch {
    return fail(400, 'invalid_request');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail(400, 'invalid_request');
  const slug = body.slug;
  if (typeof slug !== 'string' || slug.length > 50 || !SLUG.test(slug)) return fail(400, 'invalid_request');
  if (typeof body.phone !== 'string' || body.phone.length > 32) return fail(400, 'invalid_phone');
  // The name comes before every network call so that a bad name cannot leave an orphan Auth user.
  const name = validDisplayName(body.name);
  if (name === null) return fail(400, 'invalid_display_name');

  let prepared: Prepared;
  try {
    prepared = await ports.prepare(token, slug, body.phone);
  } catch (error) {
    if (error instanceof Refusal) { ports.log('add-owner: precheck refused'); return refusalResponse(error); }
    ports.log('add-owner: precheck unavailable');
    return fail(503, 'unavailable');
  }
  // Defence in depth: trust nothing the database did not promise.
  if (!UUID.test(prepared.actorId) || !E164_IN.test(prepared.phone)) {
    ports.log('add-owner: unexpected precheck result');
    return fail(503, 'unavailable');
  }

  // Create first, then look up only when the number is already registered. That leaves no find-then-create gap: if two requests race,
  // one creates and the other finds the user the first one made. A just-registered user can be briefly invisible, so look twice.
  let userId: string | null;
  try {
    userId = await ports.createUser(prepared.phone);
    if (userId === null) userId = (await ports.findUser(prepared.phone)) ?? (await ports.findUser(prepared.phone));
  } catch {
    ports.log('add-owner: auth user step failed');
    return fail(503, 'unavailable');
  }
  if (userId === null || !UUID.test(userId)) {
    ports.log('add-owner: auth user not found');
    return fail(503, 'unavailable');
  }

  try {
    // A failure here may leave the Auth user just created. It is deliberately not deleted: see README and docs/RELEASE.md.
    await ports.complete(slug, prepared.actorId, userId, name);
  } catch (error) {
    if (error instanceof Refusal) { ports.log('add-owner: completion refused'); return refusalResponse(error); }
    ports.log('add-owner: completion unavailable');
    return fail(503, 'unavailable');
  }
  return json(200, { ok: true });
}
