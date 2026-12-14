import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActiveDishOffer } from '@market/services';
import { dishOffersByMenuItem, droppedDishOffers, effectiveUnitPaise, estimateDishPricing, msUntilDishOfferEdge, spokenRupees, wasNowLabel } from './dish-offer-model.ts';
import { menuItem } from '../../../tests/fixtures/menu.ts';

const menu = [{ id: 'rice', pricePaise: 300 }, { id: 'soup', pricePaise: 100 }];
const lunch: ActiveDishOffer = { id: 'lunch', name: 'Lunch', kind: 'dish_price', firstOrderOnly: false,
  window: null, endsAtISO: null, dishes: [{ menuItemId: 'rice', specialPricePaise: 200 }, { menuItemId: 'soup', specialPricePaise: 0 }] };
const now = new Date('2026-12-14T18:45:00Z'); // Tuesday 00:15 IST
const late: ActiveDishOffer = { ...lunch, id: 'late', name: 'Late', window: { from: '22:00', to: '01:00', days: [1] },
  endsAtISO: '2026-12-15T00:00:00Z', dishes: [{ menuItemId: 'rice', specialPricePaise: 150 }] };

test('dish menu selects the lowest price per item, keeping server tie order and zero prices', () => {
  const tie = { ...late, id: 'another', name: 'Another' };
  for (const offers of [[lunch, late, tie], [late, tie, lunch]]) {
    assert.deepEqual(dishOffersByMenuItem(offers, menu, now), new Map([
      ['rice', { specialPricePaise: 150, offerId: 'late', offerName: 'Late', window: late.window, endsAtISO: late.endsAtISO, firstOrderOnly: false }],
      ['soup', { specialPricePaise: 0, offerId: 'lunch', offerName: 'Lunch', window: null, endsAtISO: null, firstOrderOnly: false }],
    ]));
  }
});

test('dish menu uses the IST start day overnight, exclusive window end and absolute expiry', () => {
  const at = (time: string) => dishOffersByMenuItem([late], menu, new Date(time)).size;
  assert.equal(at('2026-12-14T16:29:00Z'), 0);
  assert.equal(at('2026-12-14T16:30:00Z'), 1);
  assert.equal(at('2026-12-14T19:29:00Z'), 1);
  assert.equal(at('2026-12-14T19:30:00Z'), 0);
  assert.equal(at('2026-12-13T18:45:00Z'), 0);
  for (const endsAtISO of [now.toISOString(), '2026-12-13T00:00:00Z', 'bad']) {
    assert.equal(dishOffersByMenuItem([{ ...lunch, endsAtISO }], menu, now).size, 0);
  }
});

test('dish refresh handles overnight IST closes, next weekly start, earlier expiry and timer limits', () => {
  const weekly = { ...late, endsAtISO: null };
  const sunday = { ...lunch, window: { from: '09:00', to: '10:00', days: [7] } };
  assert.equal(msUntilDishOfferEdge([sunday], new Date('2026-12-13T03:29:59Z')), 1000);
  assert.equal(msUntilDishOfferEdge([weekly], now), 45 * 60000);
  assert.equal(msUntilDishOfferEdge([weekly], new Date('2026-12-14T16:29:59.500Z')), 500);
  assert.equal(msUntilDishOfferEdge([weekly], new Date('2026-12-14T19:30:00Z')), 165 * 3600000);
  assert.equal(msUntilDishOfferEdge([weekly, { ...lunch, endsAtISO: '2026-12-14T18:45:01Z' }], now), 1000);
  assert.equal(msUntilDishOfferEdge([{ ...weekly, endsAtISO: now.toISOString() }], now), 2147483647);
  assert.equal(msUntilDishOfferEdge([{ ...lunch, endsAtISO: '2028-01-01T00:00:00Z' }], now), 2147483647);
});

test('dish prices have spoken labels and preserve zero in quoted and stored lines', () => {
  assert.equal(wasNowLabel(25000, 19900), 'Was 250 rupees, now 199 rupees');
  assert.equal(wasNowLabel(100, 0), 'Was 1 rupee, now free');
  assert.equal(spokenRupees(101), '1 rupee and 1 paisa');
  const line = { menuItemId: 'rice', name: 'Rice', unitPricePaise: 300, quantity: 2, lineTotalPaise: 0 };
  assert.equal(effectiveUnitPaise(line), 300);
  assert.equal(effectiveUnitPaise({ ...line, dishOffer: { id: 'lunch', name: 'Lunch', kind: 'dish_price', pricePaise: 0 } }), 0);
});

test('dish estimates exclude specials from coupon eligibility and detect missing or replaced offers per item', () => {
  const specials = dishOffersByMenuItem([{ ...lunch, firstOrderOnly: true }, late], menu, now);
  assert.equal(specials.get('soup')?.firstOrderOnly, true);
  const cart = [...menu, { id: 'tea', pricePaise: 80 }].map(item => ({ item: menuItem(item), quantity: 2 }));
  const estimate = estimateDishPricing(cart, specials);
  assert.deepEqual([estimate.effectiveSubtotal, estimate.eligibleSubtotal, estimate.savings], [460, 160, 500]);
  const line = { menu_item_id: 'rice', quantity: 2, unit_price_paise: 300, line_total_paise: 300,
    dish_offer: { id: 'late', name: 'Late', kind: 'dish_price' as const, price_paise: 150 }, dish_discount_paise: 300 };
  assert.equal(effectiveUnitPaise(line), 150);
  const pricing = { lines: [line], subtotal_paise: 300, total_paise: 300, delivery_fee_paise: 0, min_order_paise: 0, dish_discount_paise: 300 };
  assert.deepEqual(droppedDishOffers(estimate, pricing), [specials.get('soup')]);
  assert.equal(droppedDishOffers(estimate, { ...pricing, lines: [{ ...line, menu_item_id: 'soup' }] }).length, 2);
  assert.equal(estimateDishPricing([{ item: menuItem({ id: 'rice', pricePaise: 150 }), quantity: 2 }], specials).eligibleSubtotal, 300);
});

test('dish menu hides unknown dishes, invalid prices and stale specials after a menu change', () => {
  for (const specialPricePaise of [-1, 1.5, 300, 301]) {
    const dishes = [{ menuItemId: 'rice', specialPricePaise }, { menuItemId: 'missing', specialPricePaise: 0 }];
    assert.equal(dishOffersByMenuItem([{ ...lunch, dishes }], menu, now).size, 0, String(specialPricePaise));
  }
});
