import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OwnerOffer } from '@market/services';
import { checkDishRows, dishAddBlock, dishCountLabel, dishFailureReason, dishLabel, dishMessages, dishOfferLockedMessage, dishPartialCreate, dishPartialEdit, dishPreview, dishPriceCheck, dishResumeFailed, dishStatusLabel, dishStatusTone, groupDishChoices, leftOutNote, maxOfferDishes, maxSpecialPaise, offerDishesLine, overlapNotes, priceAbove, type DishChoice } from './dish-offer-form-model.ts';
import { emptyOfferForm, formFromOffer, validateOfferForm, type OfferForm } from './offers-model.ts';

const uuid = (n: number) => `18200000-0000-4000-b000-${String(n).padStart(12, '0')}`;
const dish = (n: number, name: string, pricePaise: number, over: Partial<DishChoice> = {}): DishChoice => ({ id: uuid(n), name, category: 'Mains', categorySortOrder: 1, sortOrder: n, pricePaise, isAvailable: true, ...over });
const menu = [dish(1, 'Butter chicken', 25000), dish(2, 'Dal fry', 15000), dish(3, 'Gulab jamun', 8000, { category: 'Sweets', categorySortOrder: 0 }), dish(4, 'Paneer tikka', 18000, { isAvailable: false })];
const offer = (over: Partial<OwnerOffer> = {}): OwnerOffer => ({ id: 'o1', version: 1, paused: false, createdAt: '2026-12-01T10:00:00.000Z', status: 'active', useCount: 0, discountGivenPaise: 0, termsLocked: false, usageKnown: true, name: 'Lunch special', kind: 'dish_price', value: null, maxDiscountPaise: null,
  minOrderPaise: 0, applyMode: 'automatic', code: null, firstOrderOnly: false, perCustomerLimit: null, totalLimit: null, startsAt: null, endsAt: null, window: null, dishes: [{ menuItemId: uuid(1), specialPricePaise: 19900 }], ...over });
const dishForm = (rows: [number, string][], over: Partial<OfferForm> = {}): OfferForm => ({ ...emptyOfferForm(), name: 'Dish deals', kind: 'dish_price', dishes: rows.map(([n]) => ({ menuItemId: uuid(n), specialPricePaise: 0 })), dishPrices: Object.fromEntries(rows.map(([n, text]) => [uuid(n), text])), ...over });
const fixed = new Date('2026-12-15T06:30:00Z'); // Tuesday 12:00 in India

test('a typed price must be rupees with up to 2 decimals, below the menu price, and 0 is free', () => {
  assert.deepEqual(dishPriceCheck('199', 25000), { ok: true, paise: 19900 });
  assert.deepEqual(dishPriceCheck(' 199.5 ', 25000), { ok: true, paise: 19950 });
  assert.deepEqual(dishPriceCheck('249.99', 25000), { ok: true, paise: 24999 });
  assert.deepEqual(dishPriceCheck('0', 25000), { ok: true, paise: 0 });
  assert.deepEqual(dishPriceCheck('250', 25000), { ok: false, message: priceAbove(25000) });
  assert.deepEqual(dishPriceCheck('300', 25000), { ok: false, message: 'Enter a price below the menu price of ₹250.' });
  assert.deepEqual(dishPriceCheck('', 25000), { ok: false, message: dishMessages.priceMissing });
  for (const bad of ['abc', '-5', '1.234', '1,5', '₹199', '12.']) assert.deepEqual(dishPriceCheck(bad, 25000), { ok: false, message: dishMessages.priceFormat }, bad);
  assert.equal(dishPriceCheck('0', 0).ok, false, 'a free dish has no cheaper price');
});

test('rows: none, too many, duplicates, missing dishes, and per-dish price errors', () => {
  assert.equal(checkDishRows([], {}, menu).summary, dishMessages.none);
  const many = Array.from({ length: maxOfferDishes + 1 }, (_, i) => ({ menuItemId: uuid(i + 100), specialPricePaise: 0 }));
  assert.equal(checkDishRows(many, {}, null).summary, dishMessages.tooMany);
  assert.equal(checkDishRows(many.slice(0, maxOfferDishes), {}, null).summary, null, '50 is allowed');
  const twice = checkDishRows([{ menuItemId: uuid(1), specialPricePaise: 1 }, { menuItemId: uuid(1).toUpperCase(), specialPricePaise: 1 }], {}, menu);
  assert.equal(twice.errors[uuid(1).toUpperCase()], dishMessages.duplicate);
  assert.equal(checkDishRows([{ menuItemId: uuid(9), specialPricePaise: 1 }], {}, menu).errors[uuid(9)], dishMessages.gone);
  const mixed = checkDishRows([{ menuItemId: uuid(1), specialPricePaise: 0 }, { menuItemId: uuid(2), specialPricePaise: 0 }, { menuItemId: uuid(3), specialPricePaise: 0 }], { [uuid(1)]: '199', [uuid(2)]: '150', [uuid(3)]: '' }, menu);
  assert.deepEqual(mixed.dishes, [{ menuItemId: uuid(1), specialPricePaise: 19900 }]);
  assert.deepEqual(mixed.errors, { [uuid(2)]: priceAbove(15000), [uuid(3)]: dishMessages.priceMissing });
  assert.equal(mixed.summary, null);
  // Without a menu only the format is checked: the database compares with the menu.
  const bare = checkDishRows([{ menuItemId: uuid(1), specialPricePaise: 0 }], { [uuid(1)]: '9999' }, null);
  assert.deepEqual(bare.dishes, [{ menuItemId: uuid(1), specialPricePaise: 999900 }]);
  assert.equal(checkDishRows([{ menuItemId: uuid(1), specialPricePaise: 0 }], { [uuid(1)]: 'x' }, null).errors[uuid(1)], dishMessages.priceFormat);
  const big = checkDishRows([{ menuItemId: uuid(1), specialPricePaise: 0 }], { [uuid(1)]: '99999999999' }, null);
  assert.match(big.errors[uuid(1)] ?? '', /^Enter a price of ₹.* or less\.$/, 'a price too big for the database is a per-dish error even with no menu');
  assert.equal(checkDishRows([{ menuItemId: uuid(1), specialPricePaise: 0 }], { [uuid(1)]: '9999999.99' }, null).errors[uuid(1)], undefined); assert.equal(maxSpecialPaise, 999999999);
  const form = validateOfferForm(dishForm([[1, '99999999999']]), { now: fixed, menu: null });
  assert.ok(!form.ok); assert.ok(form.dishErrors?.[uuid(1)], 'the form reports it on the dish, not only on the list');
  // A dish that went unavailable after it was chosen is still valid: owners mark dishes unavailable instead of deleting them.
  assert.deepEqual(checkDishRows([{ menuItemId: uuid(4), specialPricePaise: 0 }], { [uuid(4)]: '100' }, menu).errors, {});
});

test('the form model sends dish prices in paise and reports dish errors beside a dishes error', () => {
  const ok = validateOfferForm(dishForm([[1, '199'], [2, '0']], { endsAt: '', minOrder: '500', applyMode: 'code', code: 'ABCD', value: '20' }), { now: fixed, menu });
  assert.ok(ok.ok);
  assert.deepEqual(ok.input.dishes, [{ menuItemId: uuid(1), specialPricePaise: 19900 }, { menuItemId: uuid(2), specialPricePaise: 0 }]);
  assert.deepEqual([ok.input.kind, ok.input.value, ok.input.minOrderPaise, ok.input.applyMode, ok.input.code], ['dish_price', null, 0, 'automatic', null], 'order-level fields never reach a dish offer');
  const bad = validateOfferForm(dishForm([[1, '250'], [2, '']]), { now: fixed, menu });
  assert.ok(!bad.ok);
  assert.equal(bad.errors.dishes, 'Check the prices marked below.');
  assert.deepEqual(bad.dishErrors, { [uuid(1)]: priceAbove(25000), [uuid(2)]: dishMessages.priceMissing });
  const half = validateOfferForm(dishForm([[1, '199'], [2, '']]), { now: fixed, menu });
  assert.ok(!half.ok, 'one good dish does not save the offer while another is wrong'); assert.deepEqual(half.dishErrors, { [uuid(2)]: dishMessages.priceMissing }); assert.equal(half.errors.dishes, 'Check the prices marked below.');
  const none = validateOfferForm(dishForm([]), { now: fixed, menu });
  assert.ok(!none.ok); assert.equal(none.errors.dishes, dishMessages.none);
  const both = validateOfferForm(dishForm([[1, '10']], { name: 'ab' }), { now: fixed, menu });
  assert.ok(!both.ok); assert.equal(both.errors.name, 'Enter a name of 3 to 40 characters.'); assert.deepEqual(both.dishErrors, undefined, 'a clean dish list reports no dish errors beside a bad name'); assert.equal(both.errors.dishes, undefined);
  const past = validateOfferForm(dishForm([[1, '300']], { endsAt: '2020-01-01 00:00' }), { now: fixed, menu });
  assert.ok(!past.ok); assert.equal(past.errors.endsAt, 'End must be in the future.'); assert.equal(past.errors.dishes, 'Check the prices marked below.');
  const text = formFromOffer(offer({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 19950 }, { menuItemId: uuid(2), specialPricePaise: 0 }] }));
  assert.deepEqual(text.dishPrices, { [uuid(1)]: '199.50', [uuid(2)]: '0' }, 'a saved price comes back as the rupees it was typed in');
  assert.equal(validateOfferForm({ ...emptyOfferForm(), name: 'Ten off', value: '10' }, { now: fixed, menu }).ok, true, 'other kinds ignore dishes and the menu');
});

test('the picker lists dishes by category in menu order, with search', () => {
  assert.deepEqual(groupDishChoices(menu, '').map(g => [g.category, g.dishes.map(d => d.name)]), [['Sweets', ['Gulab jamun']], ['Mains', ['Butter chicken', 'Dal fry', 'Paneer tikka']]]);
  assert.deepEqual(groupDishChoices(menu, '  CHICK ').map(g => g.dishes.map(d => d.name)), [['Butter chicken']]);
  assert.deepEqual(groupDishChoices(menu, 'sweet').map(g => g.dishes.map(d => d.name)), [['Gulab jamun']], 'the category name matches too');
  assert.deepEqual(groupDishChoices(menu, 'zzz'), []);
  assert.match(dishAddBlock(menu[3]!, 0) ?? '', /^Unavailable/); assert.equal(dishAddBlock(menu[0]!, 49), null); assert.equal(dishAddBlock(menu[0]!, 50), 'Limit of 50 dishes reached.');
});

test('list wording: preview, count, and the live-now status', () => {
  assert.equal(dishPreview({ menuItemId: uuid(1), specialPricePaise: 19900 }, menu), 'Butter chicken ₹250 → ₹199');
  assert.equal(dishPreview({ menuItemId: uuid(2), specialPricePaise: 0 }, menu), 'Dal fry ₹150 → Free');
  assert.equal(dishPreview({ menuItemId: uuid(9), specialPricePaise: 5000 }, menu), 'A dish no longer on the menu → ₹50');
  assert.equal(dishPreview({ menuItemId: uuid(1), specialPricePaise: 19900 }, null), 'Dish → ₹199', 'while the menu is not known, nothing is claimed about the dish');
  assert.ok(!offerDishesLine(offer(), null).includes('no longer'));
  assert.equal(dishLabel({ menuItemId: uuid(1) }, null), 'Dish'); assert.equal(dishLabel({ menuItemId: uuid(1) }, menu), 'Butter chicken ₹250'); assert.equal(dishLabel({ menuItemId: uuid(9) }, menu), 'A dish no longer on the menu');
  assert.equal(offerDishesLine(offer(), menu), 'Butter chicken ₹250 → ₹199');
  assert.equal(offerDishesLine(offer({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 19900 }, { menuItemId: uuid(2), specialPricePaise: 100 }] }), menu), 'Butter chicken ₹250 → ₹199 +1 more');
  assert.equal(offerDishesLine(offer({ dishes: [] }), menu), 'No dishes chosen yet');
  assert.equal(dishCountLabel(1), '1 dish'); assert.equal(dishCountLabel(3), '3 dishes');
  const window = { from: '18:00', to: '22:00', days: [1, 2, 3, 4, 5] };
  assert.equal(dishStatusLabel(offer(), fixed), 'Live now');
  assert.equal(dishStatusLabel(offer({ window }), fixed), 'Outside hours', '12:00 on a Tuesday is before 18:00');
  assert.equal(dishStatusLabel(offer({ window }), new Date('2026-12-15T13:00:00Z')), 'Live now', '18:30 India time');
  assert.equal(dishStatusLabel(offer({ window: { ...window, days: [6, 7] } }), new Date('2026-12-15T13:00:00Z')), 'Outside hours');
  // A dish counts only while it is available and its price is still below the menu price.
  const sp = (n: number, p: number) => ({ menuItemId: uuid(n), specialPricePaise: p });
  assert.equal(dishStatusLabel(offer({ dishes: [sp(1, 19900)] }), fixed, menu), 'Live now');
  assert.equal(dishStatusLabel(offer({ dishes: [sp(4, 100)] }), fixed, menu), 'No dish qualifies', 'the only dish is unavailable');
  assert.equal(dishStatusLabel(offer({ dishes: [sp(1, 25000)] }), fixed, menu), 'No dish qualifies', 'the price is no longer below the menu price');
  assert.equal(dishStatusLabel(offer({ dishes: [sp(9, 100)] }), fixed, menu), 'No dish qualifies', 'the dish is gone');
  assert.equal(dishStatusLabel(offer({ dishes: [sp(4, 100), sp(2, 14000)] }), fixed, menu), 'Live now', 'one qualifying dish is enough');
  assert.equal(dishStatusLabel(offer({ dishes: [sp(4, 100)] }), fixed, null), 'Live now', 'with the menu unknown only the offer itself is known');
  assert.equal(dishStatusLabel(offer({ dishes: [sp(4, 100)], window }), fixed, menu), 'Outside hours', 'hours come first');
  assert.deepEqual(['Live now', 'Outside hours', 'No dish qualifies'].map(dishStatusTone), ['positive', 'info', 'featured']);
  for (const status of ['scheduled', 'paused', 'ended', 'used_up'] as const) assert.equal(dishStatusLabel(offer({ status }), fixed), null, status);
  assert.equal(dishStatusLabel(offer({ kind: 'percent' }), fixed), null);
});

test('two offers on one dish: the lowest price wins, ties go to the older offer, then the lowest id', () => {
  const typed = new Map([[uuid(1), 19900]]);
  const other = (over: Partial<OwnerOffer> = {}) => offer({ id: 'o2', name: 'Happy hour', createdAt: '2026-12-02T10:00:00.000Z', dishes: [{ menuItemId: uuid(1), specialPricePaise: 17500 }], ...over });
  const note = (others: OwnerOffer[], mine = typed, self: Pick<OwnerOffer, 'id' | 'createdAt'> | null = null) => overlapNotes([uuid(1), uuid(2)], mine, others, self, fixed).get(uuid(1));
  assert.equal(overlapNotes([uuid(1), uuid(2)], typed, [other()], null, fixed).has(uuid(2)), false, 'only shared dishes get a note');
  assert.equal(note([other()]), 'Also in “Happy hour”. When two offers cover one dish, the lowest price wins. Equal prices go to the older offer. Right now “Happy hour” wins at ₹175.');
  assert.match(note([other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 21000 }] })])!, /Customers get this offer’s ₹199 when it is running\.$/);
  assert.match(note([other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 19900 }] })])!, /Right now “Happy hour” wins at ₹199\.$/, 'a new offer is the newest, so it loses a tie');
  assert.match(note([other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 19900 }], createdAt: '2026-12-10T00:00:00.000Z' })], typed, { id: 'o1', createdAt: '2026-12-01T10:00:00.000Z' })!, /Customers get this offer’s ₹199/, 'an older offer wins a tie');
  assert.match(note([other({ id: 'a0', dishes: [{ menuItemId: uuid(1), specialPricePaise: 19900 }], createdAt: '2026-12-01T10:00:00.000Z' })], typed, { id: 'z9', createdAt: '2026-12-01T10:00:00.000Z' })!, /“Happy hour” wins/, 'same time: the lowest id wins');
  assert.match(note([other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 0 }] })])!, /Right now “Happy hour” wins \(free\)\.$/);
  assert.match(overlapNotes([uuid(1)], new Map([[uuid(1), 0]]), [other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 17500 }] })], null, fixed).get(uuid(1))!, /Customers get it for free when this offer is running\.$/, 'a free price reads as free');
  // Offers that are not running or scheduled, or are this one, are not rivals; one that is not live this minute cannot win right now.
  assert.equal(note([other({ status: 'paused' }), other({ status: 'ended' }), other({ status: 'used_up' }), other({ id: 'o1' })], typed, { id: 'o1', createdAt: '2026-12-01T10:00:00.000Z' }), undefined);
  assert.equal(note([other({ kind: 'percent', dishes: undefined })]), undefined);
  assert.match(note([other({ status: 'scheduled' })])!, /Customers get this offer’s ₹199 when it is running\.$/);
  assert.match(note([other({ window: { from: '18:00', to: '22:00', days: [1, 2, 3, 4, 5, 6, 7] } })])!, /Customers get this offer’s/);
  // This offer's own hours count: outside them it cannot win right now.
  const closed = { from: '18:00', to: '22:00', days: [1, 2, 3, 4, 5, 6, 7] }; // it is 12:00 in India
  const noMenu = (others: OwnerOffer[], ownWindow: typeof closed | null) => overlapNotes([uuid(1)], typed, others, null, fixed, null, ownWindow).get(uuid(1));
  assert.match(noMenu([other()], closed)!, /Right now “Happy hour” wins at ₹175\. This offer is outside its hours\.$/);
  assert.match(noMenu([other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 21000 }] })], closed)!, /Right now “Happy hour” wins at ₹210\. This offer is outside its hours\.$/, 'the only live offer wins, even at a higher price');
  assert.match(noMenu([other({ status: 'scheduled' })], closed)!, /\.\s?This offer is outside its hours\.$/); assert.doesNotMatch(noMenu([other({ status: 'scheduled' })], closed)!, /Right now/);
  assert.match(noMenu([other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 21000 }] })], { ...closed, from: '06:00', to: '20:00' })!, /Customers get this offer’s ₹199 when it is running\.$/, 'inside its own hours it wins');
  // A rival whose price is not below its dish's menu price is never applied, so it cannot win or even be mentioned.
  assert.equal(overlapNotes([uuid(1)], typed, [other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 25000 }] })], null, fixed, menu).size, 0);
  assert.match(overlapNotes([uuid(1)], typed, [other({ dishes: [{ menuItemId: uuid(1), specialPricePaise: 17500 }] })], null, fixed, menu).get(uuid(1))!, /wins at ₹175\.$/, 'a rival below the menu price still counts');
  assert.equal(note([other()], new Map()), 'Also in “Happy hour”. When two offers cover one dish, the lowest price wins. Equal prices go to the older offer.', 'no verdict until a price is typed');
  assert.match(note([other(), other({ id: 'o3', name: 'Late night' }), other({ id: 'o4', name: 'Sunday' })])!, /^Also in “Happy hour”, “Late night” and “Sunday”\./);
});

test('a failed second step has plain wording that says the offer is paused', () => {
  for (const code of ['DISH_COUNT', 'DISH_INVALID', 'DISH_DUPLICATE', 'DISH_NOT_FOUND', 'PRICE_NOT_BELOW_MENU', 'NOT_DISH_OFFER', 'OFFER_STALE']) assert.match(dishFailureReason(code), /^[a-z].*[^.]$/, code);
  assert.match(dishFailureReason('PRICE_NOT_BELOW_MENU'), /menu price may have changed/);
  assert.equal(dishFailureReason('OFFER_STALE'), 'someone else changed the offer'); assert.equal(new Set(['DISH_COUNT', 'DISH_INVALID', 'DISH_DUPLICATE', 'DISH_NOT_FOUND', 'PRICE_NOT_BELOW_MENU', 'NOT_DISH_OFFER', 'OFFER_STALE'].map(dishFailureReason)).size, 7, 'each refusal has its own reason');
  assert.equal(dishFailureReason('BACKEND_ERROR'), 'the server could not save them'); assert.equal(dishFailureReason(undefined), 'the server could not save them'); assert.equal(dishFailureReason('toString'), 'the server could not save them');
  assert.equal(dishPartialCreate('a dish was chosen twice'), 'Saved as paused: a dish was chosen twice. Your dishes were not saved. Open the offer to try again.');
  assert.equal(dishPartialEdit('a dish was chosen twice'), 'This offer is now paused because the dishes could not be saved: a dish was chosen twice. Fix and save again, then resume it.');
  assert.match(dishResumeFailed, /dishes were saved.*paused/);
  assert.match(dishOfferLockedMessage, /name and end date, pause it, or end it/); assert.match(dishOfferLockedMessage, /create a new one/);
  assert.equal(leftOutNote, 'Dishes on a special price are left out of percent and flat offers.');
});
