import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DishHasOrdersError, DishInOfferError, isDishInOfferViolation, isDishOnOrdersViolation, ServiceError } from './index.ts';
import { createTestMarketServices, signInFixture } from './test-auth.ts';

// #182 slice D4b: deleting a dish that an offer lists is refused by the database (offer_dishes_menu_fk is RESTRICT, whatever the
// offer's state). The service turns that one refusal into DISH_IN_OFFER with the offers' names; every other failure maps as before.
// Synthetic HTTP only; no Supabase project.
const slug = 'ammu-sammu' as const;
const dishId = '25000000-0000-4000-8000-000000000001', businessId = 'tenant-d4b';
const token = `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: 'owner', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.signature`;
const fk = 'update or delete on table "menu_items" violates foreign key constraint "offer_dishes_menu_fk" on table "offer_dishes"';
const ordersFk = 'update or delete on table "menu_items" violates foreign key constraint "order_items_menu_item_id_fkey" on table "order_items"';
const otherFk = 'update or delete on table "menu_items" violates foreign key constraint "reviews_menu_item_id_fkey" on table "reviews"';
type Fixture = { deleteResult: () => Response; offersResult: () => Response; calls: URL[] };

async function withDb(setup: Partial<Fixture>, run: (service: ReturnType<typeof createTestMarketServices>, db: Fixture) => Promise<void>) {
  const original = globalThis.fetch;
  const db: Fixture = { deleteResult: () => Response.json([{ id: dishId }]), offersResult: () => Response.json([]), calls: [], ...setup };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname;
    if (path.endsWith('/auth/v1/token')) return Response.json({ access_token: token, refresh_token: 'refresh', expires_in: 3600, token_type: 'bearer', user: { id: 'owner', aud: 'authenticated' } });
    if (path.endsWith('/auth/v1/user')) return Response.json({ id: 'owner', aud: 'authenticated' });
    if (path.endsWith('/businesses')) return Response.json({ id: businessId, slug, name: 'Business', delivery_fee_paise: 0, min_order_paise: 0, is_demo: false, ordering_enabled: true });
    if (path.endsWith('/business_memberships')) return Response.json({ role: 'admin' });
    db.calls.push(url);
    if (path === '/rest/v1/menu_items') { assert.equal(init?.method, 'DELETE'); return db.deleteResult(); }
    assert.equal(path, '/rest/v1/offer_dishes'); assert.equal(init?.method ?? 'GET', 'GET');
    return db.offersResult();
  };
  const memory = new Map<string, string>();
  const service = createTestMarketServices({ businessSlug: slug, audience: 'admin', config: { url: 'https://d4b.example.test', anonKey: 'sb_publishable_test' },
    storage: { getItem: key => memory.get(key) ?? null, setItem: (key, value) => { memory.set(key, value); }, removeItem: key => { memory.delete(key); } } });
  try { await signInFixture(service, 'owner@example.test', 'password'); await run(service, db); } finally { service.dispose(); globalThis.fetch = original; }
}
const dbError = (status: number, code: string, message: string, details: string | null = null) => () => Response.json({ code, message, details, hint: null }, { status });
const offerRow = (id: string, name: unknown) => ({ menu_item_id: dishId, offers: { id, name } });

test('the offer_dishes foreign key violation is recognised, and no other error is', () => {
  assert.equal(isDishInOfferViolation({ code: '23503', message: fk, details: null }), true);
  assert.equal(isDishInOfferViolation({ code: '23503', message: 'violates', details: 'Key (business_id, id)=(a, b) is still referenced from table "offer_dishes".' }), true);
  assert.equal(isDishInOfferViolation({ code: '23503', message: ordersFk }), false, 'a dish on past orders is a different refusal');
  assert.equal(isDishInOfferViolation({ code: '23505', message: fk }), false, 'only the foreign key code counts');
  assert.equal(isDishInOfferViolation({ code: '42501', message: 'offer_dishes' }), false);
  assert.equal(isDishInOfferViolation(null), false); assert.equal(isDishInOfferViolation(undefined), false);
});

test('deleting a dish that sits in offers fails with DISH_IN_OFFER carrying the offers\' names, sorted', async () => {
  await withDb({ deleteResult: dbError(409, '23503', fk), offersResult: () => Response.json([offerRow('18200000-0000-4000-b000-0000000000b2', 'Weekend thali'), offerRow('18200000-0000-4000-b000-0000000000b1', 'Lunch special')]) }, async (service, db) => {
    const failure = await service.deleteMenuItem(dishId).then(() => null, (e: unknown) => e);
    assert.ok(failure instanceof DishInOfferError, String(failure)); assert.ok(failure instanceof ServiceError);
    assert.equal(failure.code, 'DISH_IN_OFFER'); assert.deepEqual(failure.offerNames, ['Lunch special', 'Weekend thali']);
    assert.ok(!/23503|constraint|offer_dishes|relation/.test(failure.message), `no raw database text: ${failure.message}`);
    // The delete is one statement for this dish in this business; the names are read for this dish in this business.
    const [del, read] = db.calls;
    assert.equal(del.searchParams.get('id'), `eq.${dishId}`); assert.equal(del.searchParams.get('business_id'), `eq.${businessId}`);
    assert.equal(read.searchParams.get('menu_item_id'), `eq.${dishId}`); assert.equal(read.searchParams.get('business_id'), `eq.${businessId}`);
    assert.equal(read.searchParams.get('select'), 'menu_item_id,offers(id,name)', 'the read embeds each offer\'s id and name');
  });
});

test('a dish in an offer is still blocked when the offers\' names cannot be read', async () => {
  const unreadable: [string, () => Response][] = [['server error', dbError(500, 'XX000', 'database unavailable')], ['no access', dbError(403, '42501', 'permission denied')],
    ['not a list', () => Response.json({ nope: true })], ['a row without a name', () => Response.json([offerRow('18200000-0000-4000-b000-0000000000b1', '  ')])], ['a row without an offer', () => Response.json([{ menu_item_id: dishId, offers: null }])]];
  for (const [label, offersResult] of unreadable) await withDb({ deleteResult: dbError(409, '23503', fk), offersResult }, async service => {
    const failure = await service.deleteMenuItem(dishId).then(() => null, (e: unknown) => e);
    assert.ok(failure instanceof DishInOfferError, `${label}: ${String(failure)}`);
    assert.equal(failure.code, 'DISH_IN_OFFER'); assert.deepEqual(failure.offerNames, [], label);
  });
});

test('the offers\' names can come back as an object or a one-element list', async () => {
  const id = '18200000-0000-4000-b000-0000000000b1';
  await withDb({ offersResult: () => Response.json([{ menu_item_id: dishId, offers: [{ id, name: ' Lunch special ' }] }]) }, async service => {
    assert.deepEqual(await service.listDishOffers(dishId), [{ menuItemId: dishId, offerId: id, name: 'Lunch special' }]);
  });
  await withDb({}, async service => {
    assert.deepEqual(await service.listDishOffers(dishId), []);
    await assert.rejects(service.listDishOffers('not-an-id'), (e: unknown) => e instanceof ServiceError && e.code === 'INVALID_MENU_ITEM');
  });
});

test('every other delete outcome maps as before', async () => {
  await withDb({}, async (service, db) => { await service.deleteMenuItem(dishId); assert.equal(db.calls.length, 1, 'a dish in no offer deletes with one statement and no offers read'); });
  await withDb({ deleteResult: () => Response.json([]) }, async service => {
    await assert.rejects(service.deleteMenuItem(dishId), (e: unknown) => e instanceof ServiceError && e.code === 'NOT_FOUND');
  });
  await withDb({ deleteResult: dbError(409, '23503', otherFk) }, async (service, db) => {
    await assert.rejects(service.deleteMenuItem(dishId), (e: unknown) => e instanceof ServiceError && !(e instanceof DishInOfferError) && !(e instanceof DishHasOrdersError) && e.code === '23503' && /Could not delete menu item/.test(e.message));
    assert.equal(db.calls.length, 1, 'no offers are read for an unrelated refusal');
  });
  await withDb({ deleteResult: dbError(500, 'XX000', 'database unavailable') }, async service => {
    await assert.rejects(service.deleteMenuItem(dishId), (e: unknown) => e instanceof ServiceError && !(e instanceof DishInOfferError) && e.code === 'XX000');
  });
  await withDb({ deleteResult: dbError(403, '42501', 'permission denied') }, async service => {
    await assert.rejects(service.deleteMenuItem(dishId), (e: unknown) => e instanceof ServiceError && !(e instanceof DishInOfferError));
  });
  await withDb({}, async service => {
    await assert.rejects(service.deleteMenuItem('  '), (e: unknown) => e instanceof ServiceError && e.code === 'INVALID_MENU_ITEM');
  });
});

test('the order_items foreign key violation is recognised, and no other error is', () => {
  assert.equal(isDishOnOrdersViolation({ code: '23503', message: ordersFk, details: null }), true);
  assert.equal(isDishOnOrdersViolation({ code: '23503', message: 'violates', details: 'Key (id)=(a) is still referenced from table "order_items".' }), true);
  assert.equal(isDishOnOrdersViolation({ code: '23503', message: otherFk }), false, 'another table is not orders');
  assert.equal(isDishOnOrdersViolation({ code: '23503', message: fk }), false, 'an offer is not orders');
  assert.equal(isDishOnOrdersViolation({ code: '23505', message: ordersFk }), false); assert.equal(isDishOnOrdersViolation({ code: '42501', message: 'order_items' }), false);
  assert.equal(isDishOnOrdersViolation(null), false); assert.equal(isDishOnOrdersViolation(undefined), false);
});

test('deleting a dish that is on past orders fails with DISH_HAS_ORDERS and no raw database text', async () => {
  await withDb({ deleteResult: dbError(409, '23503', ordersFk) }, async (service, db) => {
    const failure = await service.deleteMenuItem(dishId).then(() => null, (e: unknown) => e);
    assert.ok(failure instanceof DishHasOrdersError, String(failure)); assert.ok(failure instanceof ServiceError); assert.ok(!(failure instanceof DishInOfferError));
    assert.equal(failure.code, 'DISH_HAS_ORDERS');
    assert.ok(!/23503|constraint|order_items|relation|foreign key/.test(failure.message), `no raw database text: ${failure.message}`);
    assert.equal(db.calls.length, 2, 'the delete, then one read of the dish\'s offers');
    assert.equal(db.calls[1].pathname, '/rest/v1/offer_dishes');
  });
});

test('a dish that is both on orders and in offers is reported by its offers, whichever foreign key the database names first', async () => {
  const offers = () => Response.json([offerRow('18200000-0000-4000-b000-0000000000b1', 'Lunch special')]);
  for (const message of [fk, ordersFk]) await withDb({ deleteResult: dbError(409, '23503', message), offersResult: offers }, async service => {
    const failure = await service.deleteMenuItem(dishId).then(() => null, (e: unknown) => e);
    assert.ok(failure instanceof DishInOfferError, `${message}: ${String(failure)}`); assert.equal(failure.code, 'DISH_IN_OFFER'); assert.deepEqual(failure.offerNames, ['Lunch special']);
  });
});

test('an orders refusal stays DISH_HAS_ORDERS when the offers cannot be read or there are none', async () => {
  for (const offersResult of [dbError(500, 'XX000', 'database unavailable'), () => Response.json([]), () => Response.json({ nope: true })]) await withDb({ deleteResult: dbError(409, '23503', ordersFk), offersResult }, async service => {
    await assert.rejects(service.deleteMenuItem(dishId), (e: unknown) => e instanceof DishHasOrdersError && e.code === 'DISH_HAS_ORDERS');
  });
});
