import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DishHasOrdersError, DishInOfferError, ServiceError } from '@market/services';
import { cleanOfferNames, dishDeleteBlockFromError, dishDeleteBlockMessage, dishDeleteCopy, dishInOfferFromError, dishInOfferMessage, inOfferNote, markedUnavailableNote, offerNameList } from './dish-delete-model.ts';

const tail = " so it can't be deleted. You can mark it unavailable instead.";

test('one offer, two offers, three offers, and many offers capped at 3 names plus "and N more"', () => {
  assert.equal(dishInOfferMessage(['Lunch special']), `This dish is part of the offer “Lunch special”,${tail}`);
  assert.equal(dishInOfferMessage(['Lunch special', 'Weekend thali']), `This dish is part of the offers “Lunch special” and “Weekend thali”,${tail}`);
  assert.equal(dishInOfferMessage(['A1', 'B2', 'C3']), `This dish is part of the offers “A1”, “B2” and “C3”,${tail}`);
  assert.equal(dishInOfferMessage(['A1', 'B2', 'C3', 'D4']), `This dish is part of the offers “A1”, “B2”, “C3” and 1 more,${tail}`);
  assert.equal(dishInOfferMessage(['A1', 'B2', 'C3', 'D4', 'E5', 'F6']), `This dish is part of the offers “A1”, “B2”, “C3” and 3 more,${tail}`);
});

test('unknown names still block, and say an offer', () => {
  for (const none of [[], [''], ['  '], [undefined as unknown as string]]) assert.equal(dishInOfferMessage(none), `This dish is part of an offer,${tail}`);
  assert.equal(offerNameList([]), '');
});

test('an unavailable dish is told so instead of being offered the same fix', () => {
  assert.equal(dishInOfferMessage(['Lunch special'], true), "This dish is part of the offer “Lunch special”, so it can't be deleted. It is already marked unavailable, so customers cannot order it.");
  assert.ok(!dishInOfferMessage([], true).includes('You can mark it unavailable instead'));
});

test('names are trimmed, kept once and kept in order; a long unbroken name is not cut', () => {
  assert.deepEqual(cleanOfferNames([' B ', 'A', 'B', '', 7, null, 'A ']), ['B', 'A']);
  assert.deepEqual(cleanOfferNames(null), []); assert.deepEqual(cleanOfferNames(undefined), []);
  const long = 'W'.repeat(40);
  assert.equal(offerNameList([long]), `“${long}”`);
  // The same name twice is one offer to read, so it does not count towards "more".
  assert.equal(offerNameList(['A1', 'A1', 'B2', 'C3', 'D4']), '“A1”, “B2”, “C3” and 1 more');
});

test('the note beside a dish in offers', () => {
  assert.equal(inOfferNote(['Lunch special']), 'In offer: “Lunch special”');
  assert.equal(inOfferNote(['A1', 'B2']), 'In offers: “A1” and “B2”');
  assert.equal(inOfferNote(['A1', 'B2', 'C3', 'D4', 'E5']), 'In offers: “A1”, “B2”, “C3” and 2 more');
  assert.equal(inOfferNote([]), null); assert.equal(inOfferNote(null), null); assert.equal(inOfferNote(undefined), null);
});

test('the refusal is read from the error alone: the typed error, or any error carrying the code', () => {
  assert.deepEqual(dishInOfferFromError(new DishInOfferError(['Lunch special', 'Weekend thali'])), ['Lunch special', 'Weekend thali']);
  assert.deepEqual(dishInOfferFromError(new DishInOfferError([])), [], 'blocked, names unknown');
  assert.deepEqual(dishInOfferFromError(new DishInOfferError()), []);
  assert.deepEqual(dishInOfferFromError({ code: 'DISH_IN_OFFER' }), [], 'a plain error with the code and no names');
  assert.deepEqual(dishInOfferFromError({ code: 'DISH_IN_OFFER', offerNames: ['X', 'X', ' '] }), ['X']);
  assert.deepEqual(dishInOfferFromError({ code: 'DISH_IN_OFFER', offerNames: 'nope' }), []);
});

test('every other error is not a dish-in-offer refusal', () => {
  for (const other of [new ServiceError('BACKEND_ERROR', 'Could not delete menu item: x', undefined, '23503'), new ServiceError('NOT_FOUND', 'gone'), new Error('network'), { code: 'dish_in_offer' }, { code: 23503 }, 'DISH_IN_OFFER', null, undefined, 7]) {
    assert.equal(dishInOfferFromError(other), null, String(other));
  }
});

test('the copy the owner reads', () => {
  assert.equal(dishDeleteCopy.title, "Can't delete this dish"); assert.equal(dishDeleteCopy.markUnavailable, 'Mark unavailable instead'); assert.equal(dishDeleteCopy.keep, 'Keep the dish');
  assert.equal(markedUnavailableNote('Fish thali'), 'Fish thali is now marked unavailable. It stays in its offers; customers cannot order it.');
});

test('a dish on past orders: the reason, and what the owner can do instead', () => {
  assert.equal(dishDeleteBlockMessage({ kind: 'orders' }), "This dish is on past orders, so it can't be deleted. You can mark it unavailable instead: customers can no longer order it, and your order history keeps it.");
  assert.equal(dishDeleteBlockMessage({ kind: 'orders' }, true), "This dish is on past orders, so it can't be deleted. It is already marked unavailable, so customers cannot order it.");
  assert.equal(dishDeleteBlockMessage({ kind: 'offers', names: ['Lunch special'] }), dishInOfferMessage(['Lunch special'])); assert.equal(dishDeleteBlockMessage({ kind: 'offers', names: [] }, true), dishInOfferMessage([], true));
});

test('either refusal is read from the error alone; everything else is not a block', () => {
  assert.deepEqual(dishDeleteBlockFromError(new DishHasOrdersError()), { kind: 'orders' });
  assert.deepEqual(dishDeleteBlockFromError({ code: 'DISH_HAS_ORDERS' }), { kind: 'orders' });
  assert.deepEqual(dishDeleteBlockFromError(new DishInOfferError(['X'])), { kind: 'offers', names: ['X'] });
  assert.deepEqual(dishDeleteBlockFromError({ code: 'DISH_IN_OFFER' }), { kind: 'offers', names: [] });
  for (const other of [new ServiceError('BACKEND_ERROR', 'x', undefined, '23503'), new Error('network'), { code: 'dish_has_orders' }, 'DISH_HAS_ORDERS', null, undefined, 7]) assert.equal(dishDeleteBlockFromError(other), null, String(other));
});
