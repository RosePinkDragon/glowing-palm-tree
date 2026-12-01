import { handle, NAME_MAX, Refusal, validDisplayName, type Ports, type Prepared } from './handler.ts';
import { makePorts } from './ports.ts';

function assert(value: unknown, reason: string): asserts value { if (!value) throw new Error(reason); }
const ACTOR = '59000000-0000-4000-8000-000000000001';
const USER = '59000000-0000-4000-8000-000000000002';
const PHONE = '9876543210';
const NORMAL = '+919876543210';
const NAME = 'Suresh Pawar';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.payload.signature';

const post = (body: unknown, auth: string | null = `Bearer ${TOKEN}`, method = 'POST') =>
  new Request('https://example.test/', { method, headers: { ...(auth ? { authorization: auth } : {}), 'content-type': 'application/json' }, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
const good = { slug: 'ammu-sammu', phone: PHONE, name: NAME };

type Overrides = { prepare?: () => Prepared | Error; create?: (n: number) => string | null | Error; find?: (n: number) => string | null | Error; complete?: () => void | Error };
function fixture(o: Overrides = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const seen: { token?: string; completeArgs?: unknown[] } = {};
  let creates = 0, finds = 0;
  const run = <T>(value: T | Error): T => { if (value instanceof Error) throw value; return value; };
  const ports: Ports = {
    prepare: async (token, slug, phone) => { calls.push('prepare'); seen.token = token; void slug; void phone; return run(o.prepare?.() ?? { actorId: ACTOR, phone: NORMAL }); },
    createUser: async () => { calls.push('create'); return run(o.create ? o.create(++creates) : USER); },
    findUser: async () => { calls.push('find'); return run(o.find ? o.find(++finds) : USER); },
    complete: async (...args) => { calls.push('complete'); seen.completeArgs = args; run(o.complete?.() ?? undefined); },
    log: (line) => logs.push(line),
  };
  return { ports, calls, logs, seen };
}
const read = async (r: Response) => ({ status: r.status, body: await r.json() });

Deno.test('only POST (and the CORS preflight) is served', async () => {
  const f = fixture();
  assert((await handle(post(good, null, 'OPTIONS'), f.ports)).status === 204, 'preflight');
  assert((await handle(post(good, `Bearer ${TOKEN}`, 'GET'), f.ports)).status === 405, 'GET accepted');
  assert(f.calls.length === 0, 'touched a port');
});

Deno.test('a missing or malformed Authorization header is refused before any work', async () => {
  const f = fixture();
  for (const auth of [null, '', 'Bearer', 'Bearer ', TOKEN, `Basic ${TOKEN}`, 'Bearer has space']) {
    const r = await read(await handle(post(good, auth), f.ports));
    assert(r.status === 401 && r.body.error === 'unauthorized' && r.body.ok === false, `accepted ${auth}`);
  }
  assert(f.calls.length === 0, 'touched a port');
});

Deno.test('an invalid or expired JWT (refused by the server) is 401 and nothing is created', async () => {
  const f = fixture({ prepare: () => new Refusal(401, 'PGRST301', '') });
  const r = await read(await handle(post(good), f.ports));
  assert(r.status === 401 && r.body.error === 'unauthorized', 'wrong answer');
  assert(f.calls.join() === 'prepare', 'went past the precheck: ' + f.calls.join());
  const session = fixture({ prepare: () => new Refusal(403, '42501', 'INVALID_SESSION') });
  assert((await read(await handle(post(good), session.ports))).status === 401, 'INVALID_SESSION should be 401');
});

Deno.test('the caller token is what prepare receives, and the actor passed on comes from prepare, not the request', async () => {
  const f = fixture();
  await handle(post({ ...good, actorId: 'attacker', actor_id: 'attacker', userId: 'attacker' }), f.ports);
  assert(f.seen.token === TOKEN, 'wrong token');
  const args = f.seen.completeArgs as string[];
  assert(args[0] === 'ammu-sammu' && args[1] === ACTOR && args[2] === USER && args[3] === NAME, 'wrong complete args');
});

Deno.test('a bad name is refused with no Auth call and no database call at all', async () => {
  const f = fixture();
  const names: unknown[] = ['', '   ', 'a'.repeat(NAME_MAX + 1), '😀'.repeat(NAME_MAX + 1), 'A\nB', 'A\tB', 'A\u0000B', 'A\u200bB', 'A\u00a0B', 'A\u202eB', 'A\ufeffB', 'A\u3000B', 'A\ud800B', 42, null, undefined, {}, ['x']];
  for (const name of names) {
    const r = await read(await handle(post({ ...good, name }), f.ports));
    assert(r.status === 400 && r.body.error === 'invalid_display_name', `accepted ${JSON.stringify(name)}`);
  }
  assert(f.calls.length === 0, 'a bad name reached a port: ' + f.calls.join());
});

Deno.test('names: 1 to 120 code points, trimmed, Indic joiners allowed', async () => {
  for (const name of ['A', 'a'.repeat(NAME_MAX), '😀'.repeat(NAME_MAX), 'स\u0941र\u0947श', 'र\u094d\u200dय', 'A\u200cB', 'e\u0301']) assert(validDisplayName(name) === name, `rejected ${name}`);
  assert(validDisplayName('  Suresh  ') === 'Suresh', 'not trimmed');
  const f = fixture();
  await handle(post({ ...good, name: '  Suresh Pawar ' }), f.ports);
  assert((f.seen.completeArgs as string[])[3] === 'Suresh Pawar', 'trimmed name not passed on');
});

Deno.test('bad request shapes are refused before any work', async () => {
  const f = fixture();
  const cases: [unknown, string][] = [
    ['not json', 'invalid_request'], ['[]', 'invalid_request'], ['null', 'invalid_request'],
    [{ ...good, slug: 'Bad Slug' }, 'invalid_request'], [{ ...good, slug: undefined }, 'invalid_request'], [{ ...good, slug: 'a'.repeat(51) }, 'invalid_request'],
    [{ ...good, phone: 9876543210 }, 'invalid_phone'], [{ ...good, phone: '9'.repeat(33) }, 'invalid_phone'],
    [{ ...good, name: 'x'.repeat(3000) }, 'invalid_request'],
  ];
  for (const [body, error] of cases) {
    const r = await read(await handle(post(body), f.ports));
    assert(r.status === 400 && r.body.error === error, `${JSON.stringify(body).slice(0, 40)} gave ${r.status} ${r.body.error}`);
  }
  assert(f.calls.length === 0, 'touched a port');
});

Deno.test('every prepare error detail maps to a stable code and status, and nothing is created', async () => {
  const table: [number, string, string, number, string][] = [
    [403, '42501', 'OWNER_ACCESS_REQUIRED', 403, 'owner_access_required'],
    [400, '22023', 'INVALID_PHONE', 400, 'invalid_phone'],
    [409, 'PT409', 'ALREADY_OWNER', 409, 'already_owner'],
    [429, 'PT429', 'RATE_LIMITED', 429, 'rate_limited'],
    [403, '42501', 'INVALID_SESSION', 401, 'unauthorized'],
    [403, '42501', 'SOMETHING_NEW', 503, 'unavailable'],
    [400, '22023', '', 503, 'unavailable'],
  ];
  for (const [status, sqlstate, detail, want, code] of table) {
    const f = fixture({ prepare: () => new Refusal(status, sqlstate, detail) });
    const r = await read(await handle(post(good), f.ports));
    assert(r.status === want && r.body.error === code && Object.keys(r.body).join() === 'ok,error', `${detail}: ${r.status} ${JSON.stringify(r.body)}`);
    assert(f.calls.join() === 'prepare', `${detail}: created or completed`);
  }
  const outage = fixture({ prepare: () => new Error('connection reset by 10.0.0.1 for +919876543210') });
  const r = await read(await handle(post(good), outage.ports));
  assert(r.status === 503 && r.body.error === 'unavailable', 'outage');
  assert(!JSON.stringify(r).includes('10.0.0.1') && !outage.logs.join().includes('10.0.0.1'), 'outage text leaked');
});

Deno.test('a malformed prepare answer is an outage, not a guess', async () => {
  for (const bad of [{ actorId: 'nope', phone: NORMAL }, { actorId: ACTOR, phone: '+911234567890' }, { actorId: ACTOR, phone: PHONE }]) {
    const f = fixture({ prepare: () => bad });
    assert((await handle(post(good), f.ports)).status === 503, 'accepted ' + JSON.stringify(bad));
    assert(f.calls.join() === 'prepare', 'went on');
  }
});

Deno.test('a new user is created with the normalised phone and completed; the response is just ok', async () => {
  const f = fixture({ create: () => USER });
  const res = await handle(post(good), f.ports);
  const text = await res.clone().text();
  assert(res.status === 200 && text === '{"ok":true}', 'wrong response ' + text);
  assert(f.calls.join() === 'prepare,create,complete', 'wrong order ' + f.calls.join());
  assert(res.headers.get('cache-control') === 'no-store', 'cacheable');
});

Deno.test('an existing user is re-used: no second user, the existing id goes to completion', async () => {
  const existing = '59000000-0000-4000-8000-0000000000aa';
  const f = fixture({ create: () => null, find: () => existing });
  const r = await read(await handle(post(good), f.ports));
  assert(r.status === 200 && r.body.ok === true, 'not ok');
  assert(f.calls.join() === 'prepare,create,find,complete', 'wrong order ' + f.calls.join());
  assert((f.seen.completeArgs as string[])[2] === existing, 'did not use the existing user');
});

Deno.test('a create race: exists on create, not yet visible on the first find, found on the second', async () => {
  const f = fixture({ create: () => null, find: (n) => (n === 1 ? null : USER) });
  const r = await read(await handle(post(good), f.ports));
  assert(r.status === 200 && r.body.ok === true, 'race not handled');
  assert(f.calls.join() === 'prepare,create,find,find,complete', 'wrong order ' + f.calls.join());
  const never = fixture({ create: () => null, find: () => null });
  const gone = await read(await handle(post(good), never.ports));
  assert(gone.status === 503 && gone.body.error === 'unavailable' && !never.calls.includes('complete'), 'completed without a user');
});

Deno.test('auth admin failures are an outage and nothing is completed', async () => {
  for (const o of [{ create: () => new Error('boom +919876543210') }, { create: () => null, find: () => new Error('boom') }]) {
    const f = fixture(o);
    const r = await read(await handle(post(good), f.ports));
    assert(r.status === 503 && r.body.error === 'unavailable', 'wrong answer');
    assert(!f.calls.includes('complete'), 'completed');
  }
  const bad = fixture({ create: () => 'not-a-uuid' });
  assert((await handle(post(good), bad.ports)).status === 503 && !bad.calls.includes('complete'), 'accepted a bad id');
});

Deno.test('every complete error detail maps to a stable code; the created user is left in place (never deleted)', async () => {
  const table: [number, string, string, number, string][] = [
    [403, '42501', 'OWNER_ACCESS_REQUIRED', 403, 'owner_access_required'],
    [404, 'PT404', 'TARGET_NOT_FOUND', 404, 'target_not_found'],
    [409, 'PT409', 'TARGET_PENDING_DELETION', 409, 'target_pending_deletion'],
    [400, '22023', 'INVALID_DISPLAY_NAME', 400, 'invalid_display_name'],
    [400, '22023', 'INVALID_REQUEST', 400, 'invalid_request'],
    [500, 'XX000', '', 503, 'unavailable'],
  ];
  for (const [status, sqlstate, detail, want, code] of table) {
    const f = fixture({ complete: () => new Refusal(status, sqlstate, detail) });
    const r = await read(await handle(post(good), f.ports));
    assert(r.status === want && r.body.error === code && Object.keys(r.body).join() === 'ok,error', `${detail}: ${r.status} ${JSON.stringify(r.body)}`);
    assert(f.calls.join() === 'prepare,create,complete', `${detail}: ${f.calls.join()} (the function must not delete users)`);
  }
  const outage = fixture({ complete: () => new Error('timeout') });
  assert((await handle(post(good), outage.ports)).status === 503, 'outage');
});

Deno.test('no phone, id, name, token or server text appears in any response or log', async () => {
  const secrets = [PHONE, NORMAL, ACTOR, USER, NAME, TOKEN, 'SECRET-SERVER-MESSAGE'];
  const scenarios: Overrides[] = [
    {}, { create: () => null, find: () => USER },
    { prepare: () => new Refusal(409, 'PT409', 'ALREADY_OWNER') }, { prepare: () => new Error('SECRET-SERVER-MESSAGE ' + NORMAL) },
    { create: () => new Error(`SECRET-SERVER-MESSAGE ${USER}`) }, { complete: () => new Refusal(403, '42501', 'OWNER_ACCESS_REQUIRED') },
    { complete: () => new Error(`SECRET-SERVER-MESSAGE ${NAME}`) },
  ];
  for (const scenario of scenarios) {
    const f = fixture(scenario);
    const res = await handle(post(good), f.ports);
    const haystack = (await res.text()) + f.logs.join('\n') + JSON.stringify([...res.headers]);
    for (const secret of secrets) assert(!haystack.includes(secret), `leaked ${secret.slice(0, 6)} in ${haystack.slice(0, 120)}`);
  }
  const bad = fixture();
  const res = await handle(post({ ...good, name: 'x\u0000y' }), bad.ports);
  assert(!(await res.text()).includes('x'), 'name echoed');
});

// The real ports, against a fake fetch: payloads, headers, and fixed-word errors.
Deno.test('real ports: prepare uses the caller token and the anon key; complete uses the service key', async () => {
  const requests: { url: string; headers: Headers; body: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/rpc/prepare_add_owner')) return Response.json({ business_id: 'b', actor_id: ACTOR, phone: NORMAL });
    if (url.endsWith('/rpc/complete_add_owner')) return Response.json({ added: true });
    return new Response('?', { status: 500 });
  };
  const ports = makePorts({ supabaseUrl: 'https://x.test/', anonKey: 'anon-key', serviceKey: 'service-key', fetch: fakeFetch });
  const prepared = await ports.prepare(TOKEN, 'ammu-sammu', PHONE);
  assert(prepared.actorId === ACTOR && prepared.phone === NORMAL, 'prepare result');
  assert(requests[0].headers.get('authorization') === `Bearer ${TOKEN}` && requests[0].headers.get('apikey') === 'anon-key', 'prepare must run as the caller');
  assert(JSON.stringify(requests[0].body) === JSON.stringify({ p_business_slug: 'ammu-sammu', p_phone: PHONE }), 'prepare payload');
  await ports.complete('ammu-sammu', ACTOR, USER, NAME);
  assert(requests[1].headers.get('authorization') === 'Bearer service-key', 'complete must use the service role');
  assert(JSON.stringify(requests[1].body) === JSON.stringify({ p_business_slug: 'ammu-sammu', p_actor_id: ACTOR, p_user_id: USER, p_display_name: NAME }), 'complete payload');
});

Deno.test('real ports: database answers become Refusal (code and detail only) or an outage', async () => {
  const answer = (status: number, body: unknown): typeof fetch => async () => Response.json(body, { status });
  const make = (f: typeof fetch) => makePorts({ supabaseUrl: 'https://x.test', anonKey: 'a', serviceKey: 's', fetch: f });
  let caught: unknown;
  try { await make(answer(409, { code: 'PT409', message: 'SECRET-SERVER-MESSAGE', details: 'ALREADY_OWNER', hint: null })).prepare(TOKEN, 'ammu-sammu', PHONE); } catch (e) { caught = e; }
  assert(caught instanceof Refusal && caught.detail === 'ALREADY_OWNER' && caught.sqlstate === 'PT409' && caught.status === 409, 'refusal');
  assert(!String((caught as Error).message).includes('SECRET'), 'message kept');
  caught = undefined;
  try { await make(answer(401, { code: 'PGRST301', message: 'JWT expired' })).prepare(TOKEN, 'ammu-sammu', PHONE); } catch (e) { caught = e; }
  assert(caught instanceof Refusal && caught.status === 401, '401 refusal');
  caught = undefined;
  try { await make(answer(500, { message: 'SECRET-SERVER-MESSAGE' })).complete('s', ACTOR, USER, NAME); } catch (e) { caught = e; }
  assert(caught instanceof Error && !(caught instanceof Refusal) && !caught.message.includes('SECRET'), '5xx must be an outage with a fixed message');
});

Deno.test('real ports: createUser registers a confirmed phone; phone_exists is null; findUser pages and matches digits', async () => {
  const requests: { url: string; method: string; body: unknown }[] = [];
  const existing = '59000000-0000-4000-8000-0000000000bb';
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      return body.phone === '+919000000001' ? Response.json({ error_code: 'phone_exists', msg: 'SECRET' }, { status: 422 }) : Response.json({ id: USER });
    }
    const page = Number(url.searchParams.get('page'));
    const filler = Array.from({ length: page === 1 ? 1000 : 3 }, (_, i) => ({ id: `u${page}-${i}`, phone: `9100000${page}${String(i).padStart(4, '0')}` }));
    if (page === 2) filler.push({ id: existing, phone: '919000000001' });
    return Response.json({ users: filler });
  };
  const ports = makePorts({ supabaseUrl: 'https://x.test', anonKey: 'a', serviceKey: 's', fetch: fakeFetch });
  assert(await ports.createUser('+919876543210') === USER, 'created id');
  assert(JSON.stringify(requests[0].body) === JSON.stringify({ phone: '+919876543210', phone_confirm: true }), 'must confirm the phone');
  assert(await ports.createUser('+919000000001') === null, 'phone_exists should be null');
  assert(await ports.findUser('+919000000001') === existing, 'found on page two');
  assert(await ports.findUser('+919111111111') === null, 'absent number');
});
