import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Order, OrderLine } from '@market/core';
import { dishDiscountText, itemTotalLabel, orderBill, orderLineLabel, orderLineSpecial, showsSaved, ownerBillLabels, ownerLineLabel, ownerPriceLine, savedText, specialPricesLabel } from './order-pricing-model.ts';

// Money is in paise. Butter chicken: menu Rs 250, special Rs 199 (Happy hour), two portions; Dal tadka Rs 300 with no special.
const happy = { id: 'happy', name: 'Happy hour', kind: 'dish_price' as const, pricePaise: 19900 };
const chicken: OrderLine = { menuItemId: 'chicken', name: 'Butter chicken', quantity: 2, unitPricePaise: 25000, lineTotalPaise: 39800, dishDiscountPaise: 10200, dishOffer: happy };
const dal: OrderLine = { menuItemId: 'dal', name: 'Dal tadka', quantity: 1, unitPricePaise: 30000, lineTotalPaise: 30000 };
const order = (patch: Partial<Order> = {}): Order => ({
  id: 'o1', businessId: 'ammu-sammu', version: 1, status: 'delivered', lines: [chicken, dal], subtotalPaise: 69800, deliveryFeePaise: 2000, totalPaise: 65800, dishDiscountPaise: 10200,
  discountPaise: 6000, offer: { id: 'launch', name: 'Launch offer', code: null, kind: 'percent' }, delivery: { name: 'A', phone: '1', addressLine: 'x' }, createdAtISO: '2026-12-02T10:00:00Z', ...patch,
});

test('a special line: menu and special unit, struck menu total, charged total and saving all come from the line snapshot', () => {
  assert.deepEqual(orderLineSpecial(chicken), { offerName: 'Happy hour', menuUnitPaise: 25000, specialUnitPaise: 19900, menuTotalPaise: 50000, totalPaise: 39800, savingsPaise: 10200 });
});

test('a regular line, or one with a discount but no offer snapshot, has no special', () => {
  assert.equal(orderLineSpecial(dal), null);
  assert.equal(orderLineSpecial({ ...chicken, dishOffer: undefined }), null);
  assert.equal(orderLineSpecial({ ...chicken, dishDiscountPaise: undefined }), null);
  assert.equal(orderLineSpecial({ ...chicken, dishDiscountPaise: 0 }), null);
});

test('a free dish is a special at 0: total 0, saving is the whole menu line', () => {
  const free: OrderLine = { ...chicken, lineTotalPaise: 0, dishDiscountPaise: 50000, dishOffer: { ...happy, pricePaise: 0 } };
  assert.deepEqual(orderLineSpecial(free), { offerName: 'Happy hour', menuUnitPaise: 25000, specialUnitPaise: 0, menuTotalPaise: 50000, totalPaise: 0, savingsPaise: 50000 });
  assert.equal(orderLineLabel(free, orderLineSpecial(free)!), 'Butter chicken: Was 250 rupees, now free each × 2 = ₹0. You saved ₹500');
});

test('a snapshot that disagrees with itself shows no special (the stored line total is what the screen draws)', () => {
  assert.equal(orderLineSpecial({ ...chicken, lineTotalPaise: 39900 }), null, 'line total != unit x qty - discount');
  assert.equal(orderLineSpecial({ ...chicken, dishDiscountPaise: 10000 }), null, 'discount does not match the special price');
  assert.equal(orderLineSpecial({ ...chicken, dishOffer: { ...happy, pricePaise: 25000 } }), null, 'a special at the menu price is not a discount');
  assert.equal(orderLineSpecial({ ...chicken, dishOffer: { ...happy, pricePaise: 30000 } }), null, 'a special above the menu price');
  assert.equal(orderLineSpecial({ ...chicken, quantity: 0, lineTotalPaise: 0, dishDiscountPaise: 1 }), null, 'zero quantity');
  assert.equal(orderLineSpecial({ ...chicken, quantity: 1.5 }), null, 'a fractional quantity');
  assert.equal(orderLineSpecial({ ...chicken, dishDiscountPaise: -10200, lineTotalPaise: 60200 }), null, 'a negative discount');
  assert.equal(orderLineSpecial({ ...chicken, unitPricePaise: Number.MAX_SAFE_INTEGER, quantity: 4 }), null, 'a line that overflows');
});

test('spoken labels: customer and owner', () => {
  const special = orderLineSpecial(chicken)!;
  assert.equal(orderLineLabel(chicken, special), 'Butter chicken: Was 250 rupees, now 199 rupees each × 2 = ₹398. You saved ₹102');
  assert.equal(ownerLineLabel(chicken, special), '2 × Butter chicken: menu ₹250 each, special ₹199 each, offer Happy hour. Dish discount ₹102. Line total ₹398');
  assert.equal(ownerPriceLine(special), 'Menu ₹250 each · Special ₹199 each');
  assert.equal(savedText(10200), 'You saved ₹102');
  assert.equal(dishDiscountText(10200), 'Dish discount −₹102');
  const free = orderLineSpecial({ ...chicken, lineTotalPaise: 0, dishDiscountPaise: 50000, dishOffer: { ...happy, pricePaise: 0 } })!;
  assert.equal(ownerPriceLine(free), 'Menu ₹250 each · Special Free');
  assert.equal(ownerLineLabel(chicken, free), '2 × Butter chicken: menu ₹250 each, special free, offer Happy hour. Dish discount ₹500. Line total ₹0');
});

test('the bill: item total 800 at menu prices, special prices -102, delivery 20, discount -60, total 658, saved 162', () => {
  assert.deepEqual(orderBill(order()), { hasSpecial: true, itemTotalPaise: 80000, specialPaise: 10200, subtotalPaise: 69800, deliveryFeePaise: 2000, discountPaise: 6000, totalPaise: 65800, savedPaise: 16200 });
});

test('the bill reconciles: item total - special prices = subtotal, subtotal + delivery - discount = total', () => {
  const bill = orderBill(order());
  assert.equal(bill.itemTotalPaise - bill.specialPaise, bill.subtotalPaise);
  assert.equal(bill.subtotalPaise + bill.deliveryFeePaise - bill.discountPaise, bill.totalPaise);
});

test('a special with no order discount: saved is the special prices alone', () => {
  const bill = orderBill(order({ discountPaise: undefined, offer: undefined, totalPaise: 71800 }));
  assert.deepEqual([bill.hasSpecial, bill.discountPaise, bill.savedPaise, bill.totalPaise], [true, 0, 10200, 71800]);
});

test('an order with no dish discount is drawn as before: no special rows, item total is the subtotal, nothing saved by dish prices', () => {
  const plain = order({ lines: [dal], subtotalPaise: 30000, totalPaise: 26000, dishDiscountPaise: undefined, discountPaise: 6000 });
  assert.deepEqual(orderBill(plain), { hasSpecial: false, itemTotalPaise: 30000, specialPaise: 0, subtotalPaise: 30000, deliveryFeePaise: 2000, discountPaise: 6000, totalPaise: 26000, savedPaise: 0 });
  assert.equal(orderBill(order({ lines: [dal], subtotalPaise: 30000, totalPaise: 32000, dishDiscountPaise: 0, discountPaise: undefined })).hasSpecial, false);
});

test('a snapshot that does not add up gets the plain bill: dish discount, lines, subtotal or total off', () => {
  assert.equal(orderBill(order({ dishDiscountPaise: 10000 })).hasSpecial, false, 'order discount is not the sum of the lines');
  assert.equal(orderBill(order({ lines: [{ ...chicken, lineTotalPaise: 39900 }, dal] })).hasSpecial, false, 'a line that disagrees');
  assert.equal(orderBill(order({ subtotalPaise: 70000 })).hasSpecial, false, 'lines do not add up to the subtotal');
  assert.equal(orderBill(order({ subtotalPaise: 70000, totalPaise: 66000 })).hasSpecial, false, 'lines do not add up to the subtotal even though the total matches it');
  assert.equal(orderBill(order({ totalPaise: 66000 })).hasSpecial, false, 'total is not subtotal + delivery - discount');
  assert.equal(orderBill(order({ dishDiscountPaise: -10200 })).hasSpecial, false);
  assert.equal(orderBill(order({ dishDiscountPaise: 1.5 })).hasSpecial, false);
  assert.deepEqual(orderBill(order({ dishDiscountPaise: 10000 })).itemTotalPaise, 69800, 'the plain bill shows the stored subtotal as the item total');
});

test('labels: Ammu Sammu says Item total, Kokani Dine Inn says Dishes; the owner reconciles in three rows', () => {
  assert.equal(itemTotalLabel('restaurant'), 'Item total');
  assert.equal(itemTotalLabel('we'), 'Dishes');
  assert.equal(specialPricesLabel, 'Special prices');
  assert.deepEqual(ownerBillLabels, { itemTotal: 'Item total (menu prices)', special: 'Special prices', subtotal: 'Subtotal', plain: 'Items' });
});

test('a cancelled order saved nothing: showsSaved is false for it only, and the spoken label can leave the saving out', () => {
  assert.equal(showsSaved({ status: 'cancelled' }), false);
  for (const status of ['placed', 'accepted', 'preparing', 'out_for_delivery', 'delivered'] as const) assert.equal(showsSaved({ status }), true);
  const line = chicken;
  const special = orderLineSpecial(line)!;
  assert.match(orderLineLabel(line, special), /You saved/);
  assert.doesNotMatch(orderLineLabel(line, special, false), /You saved/);
  assert.match(orderLineLabel(line, special, false), /= ₹/);
});
