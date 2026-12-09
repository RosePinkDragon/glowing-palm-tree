import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapMenu, ServiceError, type SaveMenuItemInput } from './index.ts';
import { createTestMarketServices, signInFixture } from './test-auth.ts';

// #200: an owner's dish save is a conditional PATCH that matches every field the editor can overwrite, as the dish was
// opened. These tests pin the exact query and run it against a small in-memory evaluator of the PostgREST filters, so a
// stale open yields MENU_CHANGED with no write, and a legacy row (NULL or whitespace-padded description) never conflicts
// with itself. Synthetic HTTP only; no Supabase project.
const slug = 'ammu-sammu' as const;
const dishId = '20000000-0000-4000-8000-000000000001', categoryId = '30000000-0000-4000-8000-000000000001', businessId = 'tenant-conflict';
const token = `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: 'owner', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.signature`;
type Row = { business_id?: string; diet: 'veg' | 'egg' | 'non_veg' | null; id: string; name: string; description: string | null; category_id: string; menu_categories: { name: string; sort_order: number }; price_paise: number; available: boolean; is_demo: boolean; is_featured: boolean; sort_order: number; image_url: string | null };
const stored = (over: Partial<Row> = {}): Row => ({ business_id: businessId, diet: 'veg', id: dishId, name: 'Fish thali', description: 'Synthetic.', category_id: categoryId, menu_categories: { name: 'Thalis', sort_order: 0 }, price_paise: 32000, available: true, is_demo: false, is_featured: false, sort_order: 0, image_url: null, ...over });
const columns = ['name', 'category_id', 'price_paise', 'available', 'is_demo', 'is_featured', 'sort_order', 'diet', 'description'] as const;
const text = (value: unknown) => value === null ? null : String(value);

/** Whether a stored row satisfies one PostgREST filter: eq, is.null and a flat or(...) of those. */
function matches(row: Row, key: string, filter: string): boolean {
  const one = (column: string, operator: string): boolean => {
    const value = (row as unknown as Record<string, unknown>)[column];
    if (operator === 'is.null') return value === null;
    if (operator.startsWith('eq.')) return text(value) === operator.slice(3).replace(/^"(.*)"$/, '$1');
    throw new Error(`unsupported filter ${column}=${operator}`);
  };
  if (key === 'or') return filter.slice(1, -1).split(',').some(part => { const dot = part.indexOf('.'); return one(part.slice(0, dot), part.slice(dot + 1)); });
  return one(key, filter);
}

async function withDb(row: Row, run: (service: ReturnType<typeof createTestMarketServices>, db: { row: Row; patches: URL[]; bodies: Record<string, unknown>[] }) => Promise<void>) {
  const original = globalThis.fetch, db = { row, patches: [] as URL[], bodies: [] as Record<string, unknown>[] };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname;
    if (path.endsWith('/auth/v1/token')) return Response.json({ access_token: token, refresh_token: 'refresh', expires_in: 3600, token_type: 'bearer', user: { id: 'owner', aud: 'authenticated' } });
    if (path.endsWith('/auth/v1/user')) return Response.json({ id: 'owner', aud: 'authenticated' });
    if (path.endsWith('/businesses')) return Response.json({ id: businessId, slug, name: 'Business', delivery_fee_paise: 0, min_order_paise: 0, is_demo: false, ordering_enabled: true });
    if (path.endsWith('/business_memberships')) return Response.json({ role: 'admin' });
    assert.equal(path, '/rest/v1/menu_items'); assert.equal(init?.method, 'PATCH');
    db.patches.push(url);
    const hit = [...url.searchParams].filter(([key]) => key !== 'select').every(([key, filter]) => matches(db.row, key, filter));
    // postgrest-js maybeSingle() asks for the plain array: a PATCH that matched no row is 200 with [], which becomes null.
    if (!hit) return Response.json([]);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>; db.bodies.push(body); Object.assign(db.row, body);
    return Response.json([db.row]);
  };
  const memory = new Map<string, string>();
  const service = createTestMarketServices({ businessSlug: slug, audience: 'admin', config: { url: 'https://conflict.example.test', anonKey: 'sb_publishable_test' },
    storage: { getItem: key => memory.get(key) ?? null, setItem: (key, value) => { memory.set(key, value); }, removeItem: key => { memory.delete(key); } } });
  try { await signInFixture(service, 'owner@example.test', 'password'); await run(service, db); } finally { service.dispose(); globalThis.fetch = original; }
}
const input = (over: Partial<SaveMenuItemInput> = {}): SaveMenuItemInput => ({ id: dishId, name: 'Fish thali', description: 'Synthetic.', categoryId, pricePaise: 32000, diet: 'veg', isAvailable: true, isDemo: false, isFeatured: false, sortOrder: 0, ...over });
const filters = (url: URL) => Object.fromEntries([...url.searchParams].filter(([key]) => key !== 'select'));

test('an update matches every opened field, the dish and the business in the same statement', async () => {
  await withDb(stored(), async (service, db) => {
    const opened = mapMenu(db.row, slug);
    const saved = await service.saveMenuItem(input({ pricePaise: 35000 }), opened);
    assert.equal(saved.pricePaise, 35000);
    assert.equal(db.patches.length, 1);
    assert.deepEqual(filters(db.patches[0]), { id: `eq.${dishId}`, business_id: `eq.${businessId}`, name: 'eq.Fish thali', category_id: `eq.${categoryId}`, price_paise: 'eq.32000',
      available: 'eq.true', is_demo: 'eq.false', is_featured: 'eq.false', sort_order: 'eq.0', diet: 'eq.veg', description: 'eq.Synthetic.' });
    assert.equal(db.patches[0].searchParams.get('select'), '*,menu_categories!menu_items_category_business_fk(name,sort_order)');
    assert.equal(db.bodies[0].price_paise, 35000);
  });
});
test('an empty or NULL description matches both spellings, and a non-empty one is not loosened', async () => {
  for (const legacy of [null, ''] as const) await withDb(stored({ description: legacy }), async (service, db) => {
    const opened = mapMenu(db.row, slug); assert.equal(opened.description, '', 'mapMenu presents NULL as the empty string');
    await service.saveMenuItem(input({ description: '', pricePaise: 35000 }), opened);
    assert.equal(db.patches.length, 1); const query = filters(db.patches[0]);
    assert.equal(query.or, '(description.is.null,description.eq."")');
    assert.equal('description' in query, false, 'the empty case uses or(), never an exact match alone');
    assert.equal(db.row.price_paise, 35000, `a ${legacy === null ? 'NULL' : 'empty'} description saved`);
  });
  // The other owner added a description after this dish opened empty: it must conflict.
  await withDb(stored({ description: 'Added elsewhere' }), async (service, db) => {
    await assert.rejects(service.saveMenuItem(input({ description: '', pricePaise: 35000 }), mapMenu(stored({ description: null }), slug)), (e: unknown) => e instanceof ServiceError && e.code === 'MENU_CHANGED');
    assert.equal(db.bodies.length, 0);
  });
});
test('a NULL diet is matched with is.null and an existing diet with eq', async () => {
  await withDb(stored({ diet: null }), async (service, db) => {
    await service.saveMenuItem(input({ diet: null, pricePaise: 35000 }), mapMenu(db.row, slug));
    assert.equal(filters(db.patches[0]).diet, 'is.null'); assert.equal(db.row.price_paise, 35000);
  });
  await withDb(stored({ diet: 'egg' }), async (service, db) => {
    await service.saveMenuItem(input({ diet: 'egg', pricePaise: 35000 }), mapMenu(db.row, slug));
    assert.equal(filters(db.patches[0]).diet, 'eq.egg');
  });
  // The dish gained a diet elsewhere while it was open as unclassified.
  await withDb(stored({ diet: 'veg' }), async (service, db) => {
    await assert.rejects(service.saveMenuItem(input({ diet: null }), mapMenu(stored({ diet: null }), slug)), (e: unknown) => e instanceof ServiceError && e.code === 'MENU_CHANGED');
    assert.equal(db.bodies.length, 0);
  });
});
test('a mismatch on any opened field is MENU_CHANGED and writes nothing', async () => {
  const changes: [string, Partial<Row>][] = [['name', { name: 'Other' }], ['category', { category_id: 'elsewhere' }], ['price', { price_paise: 36000 }], ['available', { available: false }],
    ['sample', { is_demo: true }], ['featured', { is_featured: true }], ['order', { sort_order: 4 }], ['diet', { diet: 'egg' }], ['description', { description: 'New text' }]];
  assert.equal(changes.length, columns.length);
  for (const [field, change] of changes) await withDb(stored(change), async (service, db) => {
    const before = structuredClone(db.row);
    await assert.rejects(service.saveMenuItem(input({ pricePaise: 35000 }), mapMenu(stored(), slug)), (e: unknown) => e instanceof ServiceError && e.code === 'MENU_CHANGED' && /Another owner saved changes/.test(e.message), field);
    assert.equal(db.patches.length, 1, `${field}: one attempt, no retry`); assert.equal(db.bodies.length, 0, `${field}: nothing written`); assert.deepEqual(db.row, before);
  });
});
test('a legacy description with surrounding whitespace saves without a false conflict, on every save', async () => {
  for (const legacy of ['  Padded legacy text \n', '   ']) await withDb(stored({ description: legacy }), async (service, db) => {
    const opened = mapMenu(db.row, slug);
    assert.equal(opened.description, legacy, 'mapMenu hands the stored value back untouched, so the expectation is what is stored');
    // The editor trims what it writes; the comparison still uses the value as opened.
    await service.saveMenuItem(input({ description: legacy.trim(), pricePaise: 35000 }), opened);
    assert.equal(filters(db.patches[0]).description, `eq.${legacy}`);
    assert.equal(db.row.description, legacy.trim(), 'the save normalises the stored text');
    // The next open sees the trimmed value and saves again without a conflict.
    await service.saveMenuItem(input({ description: legacy.trim(), pricePaise: 36000 }), mapMenu(db.row, slug));
    assert.equal(db.row.price_paise, 36000);
  });
});
