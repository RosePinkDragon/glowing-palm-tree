import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActiveDishOffer } from '@market/services';
import { MAX_TIMER_MS, REFRESH_INTERVAL_MS, TRIGGER_GAP_MS, hasNonCancelledOrder, isCurrentResponse, menuPriceKey, offersForCustomer, sameSpecials, shouldStartRefresh, timerDelayFromEdge } from './dish-offers-refresh.ts';
import { dishOffersByMenuItem, msUntilDishOfferEdge, type DishSpecial } from './dish-offer-model.ts';

const base = { now: 1_000_000, lastStartedAt: null as number | null, inFlight: false };
const ask = (trigger: Parameters<typeof shouldStartRefresh>[0]['trigger'], extra: Partial<Parameters<typeof shouldStartRefresh>[0]> = {}) => shouldStartRefresh({ ...base, trigger, ...extra });
const offer: ActiveDishOffer = { id: 'o1', name: 'Happy hour', kind: 'dish_price', firstOrderOnly: false, endsAtISO: null, window: { from: '14:00', to: '18:00', days: [1, 2, 3, 4, 5, 6, 7] }, dishes: [{ menuItemId: 'a', specialPricePaise: 19900 }] };
const menu = [{ id: 'a', pricePaise: 25000 }];
const special = (patch: Partial<DishSpecial> = {}): DishSpecial => ({ specialPricePaise: 19900, offerId: 'o1', offerName: 'Happy hour', window: null, endsAtISO: null, firstOrderOnly: false, ...patch });

test('constants: five minutes, thirty seconds, 32-bit timer', () => {
  assert.equal(REFRESH_INTERVAL_MS, 300_000); assert.equal(TRIGGER_GAP_MS, 30_000); assert.equal(MAX_TIMER_MS, 2147483647);
});

test('a new menu (the first load too) always asks, even while a request runs or just ran (the older answer is ignored)', () => {
  for (const trigger of ['menu'] as const) {
    assert.equal(ask(trigger), true);
    assert.equal(ask(trigger, { inFlight: true }), true, `${trigger} supersedes`);
    assert.equal(ask(trigger, { lastStartedAt: base.now - 1 }), true, `${trigger} ignores the gap`);
  }
});

test('visibility, focus, active and online: one at a time and at most one per 30 seconds', () => {
  for (const trigger of ['visible', 'focus', 'active', 'online'] as const) {
    assert.equal(ask(trigger), true, `${trigger} first time`);
    assert.equal(ask(trigger, { inFlight: true }), false, `${trigger} while one runs`);
    assert.equal(ask(trigger, { lastStartedAt: base.now - 29_999 }), false, `${trigger} 29.999 s after the last`);
    assert.equal(ask(trigger, { lastStartedAt: base.now - 30_000 }), true, `${trigger} 30 s after the last`);
    assert.equal(ask(trigger, { lastStartedAt: base.now + 6 }), false, `${trigger}: a few ms of clock jitter does not open the gap`);
    assert.equal(ask(trigger, { lastStartedAt: base.now + 30_000 }), false, `${trigger}: clock back by exactly the gap`);
    assert.equal(ask(trigger, { lastStartedAt: base.now + 30_001 }), true, `${trigger}: clock set back by more than the gap`);
  }
});

test('the five-minute timer skips a running request and a hidden page, and ignores the 30 s gap', () => {
  assert.equal(ask('interval'), true);
  assert.equal(ask('interval', { inFlight: true }), false);
  assert.equal(ask('interval', { hidden: true }), false);
  assert.equal(ask('interval', { lastStartedAt: base.now - 1_000 }), true);
});

test('only the newest request may publish (stale, out-of-order and unmounted answers are dropped)', () => {
  assert.equal(isCurrentResponse(3, 3), true);
  assert.equal(isCurrentResponse(2, 3), false, 'an older request answering late');
  assert.equal(isCurrentResponse(3, 4), false, 'an unmount or reset bumped the counter');
});

test('the edge timer: next edge, never under 1 ms, and no timer when there is no edge or the clock is bad', () => {
  const at = (time: string, offers = [offer]) => timerDelayFromEdge(msUntilDishOfferEdge(offers, new Date(time)));
  assert.equal(at('2026-12-14T12:29:30Z'), 30_000, '17:59:30 IST: 30 s to the 18:00 close');
  assert.equal(at('2026-12-14T08:29:59.999Z'), 1, 'one millisecond before the 14:00 opening');
  assert.equal(at('2026-12-14T12:29:30Z', [{ ...offer, window: null, endsAtISO: '2026-12-14T12:30:00Z' }]), 30_000, 'an end instant is an edge');
  assert.equal(at('2026-12-14T12:29:30Z', [{ ...offer, window: null }]), null, 'always on, never ends: no timer (the model answers with its cap)');
  assert.equal(at('2026-12-14T12:29:30Z', []), null, 'no offers: no timer');
  assert.equal(timerDelayFromEdge(MAX_TIMER_MS), null, 'the cap itself means no edge');
  assert.equal(timerDelayFromEdge(MAX_TIMER_MS - 1), MAX_TIMER_MS - 1, 'a real edge just under the cap keeps its timer');
  assert.equal(timerDelayFromEdge(Number.NaN), null); assert.equal(timerDelayFromEdge(Number.POSITIVE_INFINITY), null);
  assert.equal(timerDelayFromEdge(0), 1); assert.equal(timerDelayFromEdge(-5), 1, 'never below 1 ms');
});

test('after the edge timer fires the special is gone, with no new data', () => {
  const close = Date.parse('2026-12-14T12:30:00Z'), now = close - 30_000;
  assert.equal(dishOffersByMenuItem([offer], menu, new Date(now)).size, 1);
  assert.equal(dishOffersByMenuItem([offer], menu, new Date(now + timerDelayFromEdge(msUntilDishOfferEdge([offer], new Date(now)))!)).size, 0);
});

test('first-order-only offers are left out before the best price is chosen, so an everyday offer on the same dish still shows', () => {
  const first: ActiveDishOffer = { ...offer, id: 'first', name: 'First order', firstOrderOnly: true, window: null, dishes: [{ menuItemId: 'a', specialPricePaise: 10000 }] };
  const everyday: ActiveDishOffer = { ...offer, id: 'everyday', name: 'Everyday', window: null, dishes: [{ menuItemId: 'a', specialPricePaise: 15000 }] };
  const at = new Date('2026-12-14T08:00:00Z');
  const price = (offers: ActiveDishOffer[], hasOrdered: boolean) => dishOffersByMenuItem(offersForCustomer(offers, hasOrdered), menu, at).get('a');
  for (const offers of [[first, everyday], [everyday, first]]) {
    assert.equal(price(offers, false)?.specialPricePaise, 10000, 'a new customer gets the cheapest');
    assert.equal(price(offers, true)?.specialPricePaise, 15000, 'a customer who has ordered still gets the everyday price (not the full 250)');
    assert.equal(price(offers, true)?.offerId, 'everyday');
  }
  assert.equal(price([first], true), undefined, 'only a first-order offer: no special once ordered');
  assert.equal(price([first], false)?.specialPricePaise, 10000, 'unknown or no orders: shown, the server decides');
  const plain = [everyday];
  assert.equal(offersForCustomer(plain, true).length, 1); assert.equal(offersForCustomer(plain, false), plain, 'not ordered: the same list');
});

test('an order counts unless it is cancelled', () => {
  assert.equal(hasNonCancelledOrder([]), false);
  assert.equal(hasNonCancelledOrder([{ status: 'cancelled' }]), false);
  assert.equal(hasNonCancelledOrder([{ status: 'cancelled' }, { status: 'placed' }]), true);
  assert.equal(hasNonCancelledOrder([{ status: 'delivered' }]), true);
});

test('sameSpecials compares what the menu shows', () => {
  const one = new Map([['a', special()]]);
  assert.equal(sameSpecials(one, one), true);
  assert.equal(sameSpecials(one, new Map([['a', special()]])), true);
  assert.equal(sameSpecials(one, new Map()), false, 'size');
  assert.equal(sameSpecials(one, new Map([['a', special()], ['b', special()]])), false, 'an extra dish');
  assert.equal(sameSpecials(one, new Map([['b', special()]])), false, 'dish');
  for (const patch of [{ specialPricePaise: 100 }, { offerId: 'x' }, { offerName: 'Other' }, { firstOrderOnly: true }, { endsAtISO: '2027-01-01T00:00:00Z' }]) {
    assert.equal(sameSpecials(one, new Map([['a', special(patch)]])), false, JSON.stringify(patch));
  }
});

test('the menu key follows dishes and prices only', () => {
  const a = [{ id: 'a', pricePaise: 100, name: 'A' }, { id: 'b', pricePaise: 200, name: 'B' }];
  assert.equal(menuPriceKey(a), menuPriceKey(a.map(item => ({ ...item, name: 'renamed' }))), 'a new array or a new name: same key');
  assert.notEqual(menuPriceKey(a), menuPriceKey([{ ...a[0]!, pricePaise: 101 }, a[1]!]), 'a price change');
  assert.notEqual(menuPriceKey(a), menuPriceKey([a[0]!]), 'a dish removed');
  assert.notEqual(menuPriceKey([{ id: 'a', pricePaise: 1 }]), menuPriceKey([{ id: 'b', pricePaise: 1 }]), 'another dish, same price');
  assert.notEqual(menuPriceKey([{ id: 'a', pricePaise: 1 }, { id: 'b', pricePaise: 2 }]), menuPriceKey([{ id: 'a:1|b', pricePaise: 2 }]), 'separators cannot be confused');
});
