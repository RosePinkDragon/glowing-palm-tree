import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CartLine } from '@market/core';
import type { OfferSnapshot, PricingTerms } from '@market/services';
import { afterPlaceRejection, cartPricing, quoteSpecials, revisedSpecialLine, revisedUnitLine, specialEndedMessage } from './cart-pricing-model.ts';
import { estimateDishPricing, type DishSpecial } from './dish-offer-model.ts';
import { billTotals, nudgeText, offerErrorMessage, quoteSignature, quotedOffer } from './offer-model.ts';
import { capturePricing } from './pricing-model.ts';
import { minimumOrder } from './states-model.ts';
import { menuItem } from '../../../tests/fixtures/menu.ts';

// Money is in paise. Butter chicken is Rs 250 with a Rs 199 special, Dal is Rs 300 with no special.
const chicken = menuItem({ id: 'chicken', name: 'Butter chicken', pricePaise: 25000 });
const dal = menuItem({ id: 'dal', name: 'Dal tadka', pricePaise: 30000 });
const special = (price: number, id = 'happy', name = 'Happy hour'): DishSpecial => ({ specialPricePaise: price, offerId: id, offerName: name, window: null, endsAtISO: null, firstOrderOnly: false });
const specials = new Map([['chicken', special(19900)]]);
const mixed: CartLine[] = [{ item: chicken, quantity: 2 }, { item: dal, quantity: 1 }];
const dish = { id: 'happy', name: 'Happy hour', kind: 'dish_price' as const, price_paise: 19900 };
const launch: OfferSnapshot = { id: 'launch', name: 'Launch offer', code: null, kind: 'percent' };

/** The server's quote for the mixed cart: 20% automatic offer on the eligible Rs 300 only, delivery Rs 20. */
const quoted: PricingTerms = {
  lines: [{ menu_item_id: 'chicken', quantity: 2, unit_price_paise: 25000, line_total_paise: 39800, dish_discount_paise: 10200, dish_offer: dish },
    { menu_item_id: 'dal', quantity: 1, unit_price_paise: 30000, line_total_paise: 30000 }],
  dish_discount_paise: 10200, delivery_fee_paise: 2000, min_order_paise: 0, subtotal_paise: 69800, discount_paise: 6000, offer: launch, total_paise: 65800,
};
const estimateOf = (cart: readonly CartLine[], map = specials) => estimateDishPricing(cart, map);

test('estimate: the cart shows what the server will charge, special lines at the special price', () => {
  const view = cartPricing(mixed, null, estimateOf(mixed));
  assert.equal(view.source, 'estimate');
  assert.equal(view.effectiveSubtotalPaise, 69800);
  assert.equal(view.eligibleSubtotalPaise, 30000);
  assert.equal(view.dishSavingsPaise, 10200);
  assert.deepEqual([view.hasSpecial, view.allSpecial], [true, false]);
  assert.deepEqual(view.lines.get('chicken'), { unitPaise: 19900, totalPaise: 39800, menuTotalPaise: 50000, savingsPaise: 10200, offerName: 'Happy hour', unavailable: false });
  assert.deepEqual(view.lines.get('dal'), { unitPaise: 30000, totalPaise: 30000, menuTotalPaise: 30000, savingsPaise: 0, offerName: null, unavailable: false });
});

test('quote: the same mixed cart prices from the server quote, bill Item total 800, special -102, discount -60, delivery 20, to pay 658', () => {
  const view = cartPricing(mixed, quoted, estimateOf(mixed));
  assert.equal(view.source, 'quote');
  assert.deepEqual([view.effectiveSubtotalPaise, view.eligibleSubtotalPaise, view.dishSavingsPaise], [69800, 30000, 10200]);
  assert.deepEqual(view.lines.get('chicken'), { unitPaise: 19900, totalPaise: 39800, menuTotalPaise: 50000, savingsPaise: 10200, offerName: 'Happy hour', unavailable: false });
  const bill = billTotals(view.effectiveSubtotalPaise, 2000, quotedOffer(quoted));
  assert.deepEqual(bill, { discountPaise: 6000, dishSavingsPaise: 10200, totalPaise: 65800 });
  assert.equal(view.effectiveSubtotalPaise + view.dishSavingsPaise, 80000, 'Item total at menu prices');
  assert.equal(view.effectiveSubtotalPaise + 2000 - bill.discountPaise, bill.totalPaise, 'total = effective subtotal + delivery - order discount');
  assert.equal(bill.discountPaise + view.dishSavingsPaise, 16200, 'You saved: special prices plus the discount');
});

test('the estimate agrees with the quote for the same cart (without the order offer)', () => {
  const estimate = cartPricing(mixed, null, estimateOf(mixed)), server = cartPricing(mixed, quoted, estimateOf(mixed));
  assert.deepEqual([estimate.effectiveSubtotalPaise, estimate.eligibleSubtotalPaise, estimate.dishSavingsPaise], [server.effectiveSubtotalPaise, server.eligibleSubtotalPaise, server.dishSavingsPaise]);
  assert.deepEqual(billTotals(estimate.effectiveSubtotalPaise, 2000, null), { discountPaise: 0, totalPaise: 71800 });
});

test('never mixes: a quote without the special the menu showed wins, and the line says so', () => {
  const plain = capturePricing(mixed, 2000, 0);
  const view = cartPricing(mixed, plain, estimateOf(mixed));
  assert.equal(view.source, 'quote');
  assert.deepEqual([view.effectiveSubtotalPaise, view.dishSavingsPaise, view.hasSpecial, view.eligibleSubtotalPaise], [80000, 0, false, 80000]);
  assert.equal(view.lines.get('chicken')?.unavailable, true, 'the dish whose special the quote dropped');
  assert.equal(view.lines.get('chicken')?.totalPaise, 50000);
  assert.equal(view.lines.get('dal')?.unavailable, false, 'a dish that never had one');
  // No estimate special at all and no quote special: nothing to explain.
  assert.equal(cartPricing(mixed, plain, estimateOf(mixed, new Map())).lines.get('chicken')?.unavailable, false);
});

test('a quote for another cart is ignored: the estimate is used whole', () => {
  const other = [{ item: chicken, quantity: 1 }, { item: dal, quantity: 1 }];
  for (const cart of [other, [mixed[1], mixed[0]], [mixed[0]]]) {
    const view = cartPricing(cart, quoted, estimateOf(cart));
    assert.equal(view.source, 'estimate');
    assert.equal(view.effectiveSubtotalPaise, estimateOf(cart).effectiveSubtotal);
  }
});

test('an all-special cart has nothing eligible, so no percent discount, and free dishes are real', () => {
  const only: CartLine[] = [{ item: chicken, quantity: 2 }];
  const estimate = cartPricing(only, null, estimateOf(only));
  assert.deepEqual([estimate.eligibleSubtotalPaise, estimate.allSpecial, estimate.effectiveSubtotalPaise], [0, true, 39800]);
  const server: PricingTerms = { lines: [quoted.lines[0]], dish_discount_paise: 10200, delivery_fee_paise: 2000, min_order_paise: 0, subtotal_paise: 39800, total_paise: 41800 };
  const view = cartPricing(only, server, estimateOf(only));
  assert.deepEqual([view.eligibleSubtotalPaise, view.allSpecial], [0, true]);
  assert.deepEqual(billTotals(view.effectiveSubtotalPaise, 2000, quotedOffer(server)), { discountPaise: 0, dishSavingsPaise: 10200, totalPaise: 41800 });
  assert.deepEqual(quoteSpecials(server), { hasSpecial: true, allSpecial: true });
  assert.deepEqual(quoteSpecials(quoted), { hasSpecial: true, allSpecial: false });
  assert.deepEqual(quoteSpecials(capturePricing(mixed, 2000, 0)), { hasSpecial: false, allSpecial: false });
  assert.deepEqual(quoteSpecials(null), { hasSpecial: false, allSpecial: false });
  // A free dish (price 0): the line is Rs 0 and saves the whole menu price.
  const free = cartPricing(only, null, estimateOf(only, new Map([['chicken', special(0)]])));
  assert.deepEqual(free.lines.get('chicken'), { unitPaise: 0, totalPaise: 0, menuTotalPaise: 50000, savingsPaise: 50000, offerName: 'Happy hour', unavailable: false });
  assert.deepEqual([free.effectiveSubtotalPaise, free.dishSavingsPaise], [0, 50000]);
});

test('a special that is not below the menu price is no special (ties)', () => {
  for (const price of [25000, 26000]) {
    const view = cartPricing(mixed, null, estimateOf(mixed, new Map([['chicken', special(price)]])));
    assert.deepEqual([view.hasSpecial, view.dishSavingsPaise, view.effectiveSubtotalPaise], [false, 0, 80000]);
    assert.equal(view.lines.get('chicken')?.offerName, null);
  }
});

test('a coupon minimum counts only the regular-price dishes', () => {
  const view = cartPricing(mixed, null, estimateOf(mixed));
  const couponMinimum = 40000; // Rs 400: the whole cart is Rs 698, but only Rs 300 is eligible
  const shortfall = couponMinimum - view.eligibleSubtotalPaise;
  assert.equal(shortfall, 10000);
  assert.equal(offerErrorMessage({ reason: 'min_order', shortfallPaise: shortfall }, quoteSpecials(quoted)), 'Add ₹100 more of regular-price dishes to use this code');
  assert.equal(offerErrorMessage({ reason: 'min_order', shortfallPaise: shortfall }), 'Add ₹100 more to use this code', 'no special: the old wording');
  assert.equal(nudgeText({ offerId: 'o', name: 'Launch offer', kind: 'percent', value: 20, shortfallPaise: 10000 }, { hasSpecial: true, allSpecial: false }), 'Add ₹100 more of regular-price dishes to get 20% off');
  assert.equal(nudgeText({ offerId: 'o', name: 'Launch offer', kind: 'percent', value: 20, shortfallPaise: 10000 }), 'Add ₹100 more to get 20% off');
  assert.equal(nudgeText({ offerId: 'o', name: 'Free', kind: 'free_delivery', value: null, shortfallPaise: 5000 }, { hasSpecial: true, allSpecial: false }), 'Add ₹50 more of regular-price dishes to get free delivery');
});

test('no_benefit says special-price dishes are left out only when every dish is special', () => {
  const all = { hasSpecial: true, allSpecial: true }, some = { hasSpecial: true, allSpecial: false };
  assert.equal(offerErrorMessage({ reason: 'no_benefit' }, all), 'Special-price dishes aren\'t included in coupons, so this code wouldn\'t save anything here.');
  assert.equal(offerErrorMessage({ reason: 'no_benefit' }, some), 'This code wouldn\'t save anything on this order');
  assert.equal(offerErrorMessage({ reason: 'no_benefit' }), 'This code wouldn\'t save anything on this order');
});

test('the restaurant minimum counts the whole cart at the price charged', () => {
  const cart: CartLine[] = [{ item: chicken, quantity: 1 }];
  const minimum = 22000; // Rs 220
  const menu = minimumOrder(cartPricing(cart, null, estimateOf(cart, new Map())).effectiveSubtotalPaise, minimum);
  const effective = minimumOrder(cartPricing(cart, null, estimateOf(cart)).effectiveSubtotalPaise, minimum);
  assert.equal(menu.applies, false, 'Rs 250 at the menu price meets Rs 220');
  assert.deepEqual([effective.applies, effective.shortfallPaise], [true, 2100], 'Rs 199 at the special price does not');
  // With another dish the special lines still count at the special price.
  const both = cartPricing(mixed, null, estimateOf(mixed));
  assert.equal(minimumOrder(both.effectiveSubtotalPaise, 69800).applies, false);
  assert.equal(minimumOrder(both.effectiveSubtotalPaise, 69801).applies, true);
});

test('the quote signature includes the special prices, and is unchanged without any', () => {
  const lines = mixed;
  const old = JSON.stringify([2000, 0, [['chicken', 2, 25000], ['dal', 1, 30000]]]);
  assert.equal(quoteSignature(lines, 2000, 0), old);
  assert.equal(quoteSignature(lines, 2000, 0, new Map()), old);
  assert.equal(quoteSignature(lines, 2000, 0, new Map([['elsewhere', special(100)]])), old, 'a special for a dish not in the cart changes nothing');
  const base = quoteSignature(lines, 2000, 0, specials);
  assert.notEqual(base, old);
  assert.equal(base, quoteSignature(lines, 2000, 0, new Map([['chicken', special(19900)]])));
  assert.notEqual(base, quoteSignature(lines, 2000, 0, new Map([['chicken', special(15000)]])), 'the special price');
  assert.notEqual(base, quoteSignature(lines, 2000, 0, new Map([['chicken', special(19900, 'other')]])), 'the offer');
});

test('the order discount without a special keeps the old bill totals', () => {
  const server: PricingTerms = { ...capturePricing(mixed, 2000, 0), discount_paise: 8000, offer: launch, total_paise: 80000 + 2000 - 8000 };
  assert.deepEqual(billTotals(80000, 2000, quotedOffer(server)), { discountPaise: 8000, totalPaise: 74000 });
  assert.deepEqual(billTotals(80000, 2000, null), { discountPaise: 0, totalPaise: 82000 });
});

test('special price ended: names each dish that is back to its menu price', () => {
  const accepted = quoted, revised: PricingTerms = { ...capturePricing(mixed, 2000, 0), discount_paise: 8000, offer: launch, total_paise: 74000 };
  assert.equal(specialEndedMessage(mixed, accepted, revised), 'Special price ended: Butter chicken is back to ₹250. Your total is now ₹740. Tap Place order to confirm.');
  const two: CartLine[] = [{ item: chicken, quantity: 1 }, { item: dal, quantity: 1 }];
  const both = { ...accepted, lines: [accepted.lines[0], { ...accepted.lines[1], dish_offer: { ...dish, id: 'dalo', price_paise: 25000 }, dish_discount_paise: 5000, line_total_paise: 25000 }] };
  assert.equal(specialEndedMessage(two, both, capturePricing(two, 2000, 0)), 'Special price ended: Butter chicken is back to ₹250 and Dal tadka is back to ₹300. Your total is now ₹570. Tap Place order to confirm.');
  const three: CartLine[] = [...two, { item: menuItem({ id: 'rice', name: 'Rice', pricePaise: 10000 }), quantity: 1 }];
  const all = { ...both, lines: [...both.lines, { menu_item_id: 'rice', quantity: 1, unit_price_paise: 10000, line_total_paise: 5000, dish_discount_paise: 5000, dish_offer: dish }] };
  assert.match(specialEndedMessage(three, all, capturePricing(three, 2000, 0)) ?? '', /^Special price ended: Butter chicken is back to ₹250, Dal tadka is back to ₹300 and Rice is back to ₹100\. /);
  assert.equal(specialEndedMessage(mixed, accepted, accepted), null, 'the special is still there');
  assert.equal(specialEndedMessage(mixed, capturePricing(mixed, 2000, 0), revised), null, 'nothing special was accepted');
  const swapped = { ...accepted, lines: [{ ...accepted.lines[0], dish_offer: { ...dish, id: 'better', price_paise: 15000 } }, accepted.lines[1]] };
  assert.equal(specialEndedMessage(mixed, accepted, swapped), null, 'a different special is not "back to the menu price"');
});

test('after place_order refuses the offer: a valid code is kept, a dropped one is not', () => {
  const coded = { ...launch, id: 'save', name: 'Save 20', code: 'SAVE20' };
  const acceptedCode: PricingTerms = { ...quoted, offer: coded };
  const repriced: PricingTerms = { ...capturePricing(mixed, 2000, 0), discount_paise: 8000, offer: coded, total_paise: 74000 };
  const kept = afterPlaceRejection({ reason: 'outside_window', pricing: repriced }, { lines: mixed, pricing: acceptedCode });
  assert.deepEqual(kept, { code: 'SAVE20', message: 'Special price ended: Butter chicken is back to ₹250. Your total is now ₹740. Tap Place order to confirm.' });
  // The code itself was refused: the server's repriced quote has no code. It is dropped and its reason shown.
  const dropped = afterPlaceRejection({ reason: 'used_up', pricing: capturePricing(mixed, 2000, 0) }, { lines: mixed, pricing: acceptedCode });
  assert.equal(dropped.code, null);
  assert.equal(dropped.message, 'Your offer changed: the offer has run out. Your total is now ₹820. Tap Place order to confirm.');
  // An automatic offer has no code to keep, and a dish special that ended still gets its own message.
  const auto = afterPlaceRejection({ reason: 'ended', pricing: { ...repriced, offer: launch } }, { lines: mixed, pricing: quoted });
  assert.equal(auto.code, null);
  assert.match(auto.message, /^Special price ended: /);
  // No dish special involved: the old text, and a code the quote still carries is kept.
  const plainAccepted = { ...capturePricing(mixed, 2000, 0), discount_paise: 8000, offer: coded, total_paise: 74000 };
  assert.deepEqual(afterPlaceRejection({ reason: 'changed', pricing: plainAccepted }, { lines: mixed, pricing: plainAccepted }), { code: 'SAVE20', message: 'Your offer changed: the offer\'s terms changed. Your total is now ₹740. Tap Place order to confirm.' });
  // Rate limited: the server dropped the code, whatever else changed.
  const limited = afterPlaceRejection({ reason: 'rate_limited', retryAfterSeconds: 600, pricing: capturePricing(mixed, 2000, 0) }, { lines: mixed, pricing: acceptedCode });
  assert.equal(limited.code, null);
  assert.match(limited.message, /^Too many code tries/);
  // No repriced quote at all: nothing to keep, total unknown.
  assert.deepEqual(afterPlaceRejection({ reason: 'ended' }, null), { code: null, message: 'Your offer changed: the offer has ended. Your total is now updated. Tap Place order to confirm.' });
});

test('the revised-order screen shows the price charged per portion, and why it moved', () => {
  const [specialLine, plainLine] = quoted.lines;
  const back = { menu_item_id: 'chicken', quantity: 2, unit_price_paise: 25000, line_total_paise: 50000 };
  assert.equal(revisedUnitLine(specialLine, back), 'Unit price: ₹199 → ₹250');
  assert.equal(revisedUnitLine(back, specialLine), 'Unit price: ₹250 → ₹199');
  assert.equal(revisedUnitLine(plainLine, plainLine), 'Unit price: ₹300 → ₹300');
  assert.equal(revisedSpecialLine(specialLine, back), 'Special price ended');
  assert.equal(revisedSpecialLine(back, specialLine), 'Special price: Happy hour');
  assert.equal(revisedSpecialLine(specialLine, { ...specialLine, dish_offer: { ...dish, id: 'b', name: 'Late deal', price_paise: 15000 } }), 'Special price: Happy hour → Late deal');
  assert.equal(revisedSpecialLine(specialLine, specialLine), null);
  assert.equal(revisedSpecialLine(plainLine, plainLine), null);
});
