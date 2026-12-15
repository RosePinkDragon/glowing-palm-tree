import assert from 'node:assert/strict';
import test from 'node:test';
import { formatINRFromPaise } from '@market/core';
import { activeSpecial, addTotalPaise, isRealDiscount, offerChipText, specialForItem, savingsPaise, savingsText, specialPriceText, spokenRupees, wasNowLabel, type DishSpecials } from './dish-special-display.ts';

const item = { id: 'dish-1', pricePaise: 25000 };
const specials = (pricePaise: number, offerName = 'Lunch deal'): DishSpecials => new Map([[item.id, { specialPricePaise: pricePaise, offerName }]]);

test('a special below the menu price is active', () => {
  assert.deepEqual(activeSpecial(specials(19900), item), { specialPricePaise: 19900, offerName: 'Lunch deal' });
  assert.deepEqual(activeSpecial(specials(24999), item)?.specialPricePaise, 24999);
});

test('a special at or above the menu price is ignored', () => {
  assert.equal(activeSpecial(specials(25000), item), null);
  assert.equal(activeSpecial(specials(25001), item), null);
  assert.equal(activeSpecial(specials(99999), item), null);
});

test('a zero special is valid and means free', () => {
  assert.equal(activeSpecial(specials(0), item)?.specialPricePaise, 0);
  assert.equal(activeSpecial(specials(0), { id: item.id, pricePaise: 0 }), null);
  assert.equal(activeSpecial(specials(0), { id: item.id, pricePaise: 1 })?.specialPricePaise, 0);
});

test('negative, fractional and non-numeric specials are ignored', () => {
  for (const bad of [-1, -25000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 199.5, Number.MAX_SAFE_INTEGER + 2]) assert.equal(activeSpecial(specials(bad), item), null, String(bad));
});

test('no map, an empty map or another dish gives no special', () => {
  assert.equal(activeSpecial(undefined, item), null);
  assert.equal(activeSpecial(new Map(), item), null);
  assert.equal(activeSpecial(specials(100), { id: 'other', pricePaise: 25000 }), null);
});

test('spoken rupees follow the menu format and say free for zero', () => {
  assert.equal(spokenRupees(25000), '250 rupees');
  assert.equal(spokenRupees(19900), '199 rupees');
  assert.equal(spokenRupees(100), '1 rupee');
  assert.equal(spokenRupees(0), 'free');
  assert.equal(spokenRupees(25050), '250 rupees 50 paise');
  assert.equal(spokenRupees(19999), '199 rupees 99 paise');
  assert.equal(spokenRupees(101), '1 rupee 1 paisa');
  assert.equal(spokenRupees(99), '99 paise');
  assert.equal(spokenRupees(1), '1 paisa');
  assert.equal(spokenRupees(100050), '1,000 rupees 50 paise');
  assert.equal(spokenRupees(188000), '1,880 rupees');
});

test('was-now label', () => {
  assert.equal(wasNowLabel(25000, 19900), 'Was 250 rupees, now 199 rupees');
  assert.equal(wasNowLabel(25000, 0), 'Was 250 rupees, now free');
  assert.equal(wasNowLabel(25000, 100), 'Was 250 rupees, now 1 rupee');
});

test('special price text is Free at zero and the menu format otherwise', () => {
  assert.equal(specialPriceText(0), 'Free');
  assert.equal(specialPriceText(19900), '₹199');
  assert.equal(specialPriceText(19950), '₹199.50');
});

test('chip text defaults to Offer for an empty or blank name', () => {
  assert.equal(offerChipText(''), 'Offer');
  assert.equal(offerChipText('   '), 'Offer');
  assert.equal(offerChipText(' Lunch deal '), 'Lunch deal');
  assert.equal(offerChipText('\u200B\u200C\u200D\uFEFF'), 'Offer');
  assert.equal(offerChipText(' \u200B '), 'Offer');
  assert.equal(offerChipText('\u2060'), 'Offer');
  assert.equal(offerChipText('\u200BHappy\u200B'), 'Happy');
  assert.equal(offerChipText('A'), 'A');
});

test('savings scale with quantity and never go negative', () => {
  assert.equal(savingsPaise(25000, 19900), 5100);
  assert.equal(savingsPaise(25000, 19900, 2), 10200);
  assert.equal(savingsPaise(25000, 0, 3), 75000);
  assert.equal(savingsPaise(25000, 25000, 2), 0);
  assert.equal(savingsPaise(25000, 30000, 2), 0);
  assert.equal(savingsPaise(25000, 19900, 0), 0);
  assert.equal(savingsPaise(25000, 19900, -1), 0);
  assert.equal(savingsPaise(25000, 19900, 1.5), 0);
  assert.equal(savingsPaise(25000, 19900, Number.NaN), 0);
  assert.equal(savingsPaise(2147483647, 0, 1_000_000_000_000), 0);
  assert.equal(savingsPaise(25000, 19900, 20), 102000);
});

test('savings text', () => {
  assert.equal(savingsText(savingsPaise(25000, 19900, 2)), 'You save ₹102');
  assert.equal(savingsText(5150), 'You save ₹51.50');
});

test('the Add button total uses the special unit price for the chosen quantity', () => {
  const special = activeSpecial(specials(19900), item);
  assert.equal(`Add · ${formatINRFromPaise(addTotalPaise(item.pricePaise, special, 2))}`, 'Add · ₹398');
  assert.equal(addTotalPaise(item.pricePaise, special, 1), 19900);
  assert.equal(addTotalPaise(item.pricePaise, activeSpecial(specials(0), item), 3), 0);
  assert.equal(addTotalPaise(item.pricePaise, activeSpecial(specials(25000), item), 2), 50000);
  assert.equal(addTotalPaise(item.pricePaise, null, 2), 50000);
});

test('a one-character or blank offer name does not change whether the special is active', () => {
  assert.equal(activeSpecial(specials(19900, 'A'), item)?.offerName, 'A');
  assert.equal(activeSpecial(specials(19900, '  Lunch deal  '), item)?.offerName, '  Lunch deal  ');
  assert.equal(offerChipText(activeSpecial(specials(19900, '  Lunch deal  '), item)!.offerName), 'Lunch deal');
  assert.equal(activeSpecial(specials(19900, ''), item)?.specialPricePaise, 19900);
});

test('a menu price that is Infinity, NaN, fractional or unsafe never has an active special', () => {
  for (const price of [Number.POSITIVE_INFINITY, Number.NaN, 25000.5, Number.MAX_SAFE_INTEGER + 2]) {
    assert.equal(activeSpecial(specials(100), { id: item.id, pricePaise: price }), null, String(price));
    assert.equal(isRealDiscount(price, 100), false, String(price));
  }
  assert.equal(isRealDiscount(Number.MAX_SAFE_INTEGER, 0), true);
});

test('the demo rule is one rule: demo menu or demo dish shows no special', () => {
  const map = specials(19900);
  assert.equal(specialForItem(map, { ...item, isDemo: false, isAvailable: true }, false)?.specialPricePaise, 19900);
  assert.equal(specialForItem(map, { ...item, isDemo: false, isAvailable: true })?.specialPricePaise, 19900);
  assert.equal(specialForItem(map, { ...item, isDemo: true, isAvailable: true }, false), null);
  assert.equal(specialForItem(map, { ...item, isDemo: false, isAvailable: true }, true), null);
  assert.equal(specialForItem(map, { ...item, isDemo: true, isAvailable: true }, true), null);
  assert.equal(specialForItem(undefined, { ...item, isDemo: false, isAvailable: true }, false), null);
});

test('a dish that is not available shows no special (the server lists only dishes that can be ordered)', () => {
  const map = specials(19900);
  assert.equal(specialForItem(map, { ...item, isDemo: false, isAvailable: false }), null);
  assert.equal(specialForItem(map, { ...item, isDemo: false, isAvailable: false }, false), null);
  assert.equal(specialForItem(map, { ...item, isDemo: false, isAvailable: true })?.specialPricePaise, 19900, 'the same dish available shows it');
  assert.equal(specialForItem(map, { ...item, isDemo: true, isAvailable: false }), null, 'an unavailable example dish: still none');
});
