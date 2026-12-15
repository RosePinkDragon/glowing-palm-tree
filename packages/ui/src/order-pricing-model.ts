// Pure helpers for dish special prices on orders already placed (#182 slice D3b): the customer's order page, history, support summary and the owner's order details.
// Everything comes from the order SNAPSHOT (never the live offers) and is display arithmetic on its own fields. Where the fields disagree the stored line total
// is shown with no chip and no special rows, so a screen never shows a number the order does not carry. No JSX, so tests can check the words and numbers.
import { formatINRFromPaise as money, type Order, type OrderLine } from '@market/core';
import { specialPriceText, wasNowLabel } from './dish-special-display.ts';

/** An order line that was charged a special price: the menu line, the line as charged, and what the special took off. */
export interface OrderLineSpecial {
  offerName: string;
  /** One portion at the menu price, and at the special price. */
  menuUnitPaise: number; specialUnitPaise: number;
  /** The line at the menu price (struck through) and as charged (the stored line total). */
  menuTotalPaise: number; totalPaise: number;
  savingsPaise: number;
}

const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The special price this line was charged, or null for a regular line. Only when the snapshot agrees with itself:
 * line total = menu unit price x quantity - dish discount = special price x quantity. With a positive discount that makes the special price lower than the menu price.
 */
export function orderLineSpecial(line: OrderLine): OrderLineSpecial | null {
  const { dishOffer: offer, dishDiscountPaise: discount, quantity, unitPricePaise: unit, lineTotalPaise: total } = line;
  if (!offer || !discount || !whole(discount) || !whole(offer.pricePaise) || !whole(unit) || !whole(total) || !Number.isSafeInteger(quantity) || quantity < 1) return null;
  const menuTotal = unit * quantity;
  if (!Number.isSafeInteger(menuTotal) || total !== menuTotal - discount || offer.pricePaise * quantity !== total) return null;
  return { offerName: offer.name, menuUnitPaise: unit, specialUnitPaise: offer.pricePaise, menuTotalPaise: menuTotal, totalPaise: total, savingsPaise: discount };
}

/** A cancelled order saved nothing (the offer use is given back), so it never says "You saved". */
export const showsSaved = (order: Pick<Order, 'status'>) => order.status !== 'cancelled';
/** "You saved ₹102". */
export const savedText = (paise: number) => `You saved ${money(paise)}`;
/** The owner's wording for the same amount: "Dish discount −₹102". */
export const dishDiscountText = (paise: number) => `Dish discount −${money(paise)}`;

/** Spoken by a screen reader for a customer's special line: "Butter chicken: Was 250 rupees, now 199 rupees each × 2 = ₹398. You saved ₹102". */
export function orderLineLabel(line: OrderLine, special: OrderLineSpecial, saved = true): string {
  return `${line.name}: ${wasNowLabel(special.menuUnitPaise, special.specialUnitPaise)} each × ${line.quantity} = ${money(special.totalPaise)}${saved ? `. ${savedText(special.savingsPaise)}` : ''}`;
}
/** The same for the owner, who also needs the offer's name: "2 × Butter chicken: menu ₹250 each, special ₹199 each, offer Happy hour. Dish discount ₹102. Line total ₹398". */
export function ownerLineLabel(line: OrderLine, special: OrderLineSpecial): string {
  return `${line.quantity} × ${line.name}: ${ownerPriceText(special)}, offer ${special.offerName}. Dish discount ${money(special.savingsPaise)}. Line total ${money(special.totalPaise)}`;
}
/** "Menu ₹250 each · Special ₹199 each" ("Special Free" for a free dish) under the owner's line. */
export function ownerPriceText(special: OrderLineSpecial): string {
  return `menu ${money(special.menuUnitPaise)} each, special ${special.specialUnitPaise === 0 ? 'free' : `${specialPriceText(special.specialUnitPaise)} each`}`;
}
export function ownerPriceLine(special: OrderLineSpecial): string {
  return `Menu ${money(special.menuUnitPaise)} each · Special ${special.specialUnitPaise === 0 ? 'Free' : `${specialPriceText(special.specialUnitPaise)} each`}`;
}

/** The bill of a placed order. `hasSpecial` is false for orders with no dish discount and for snapshots that do not add up; the bill is then as before. */
export interface OrderBill {
  hasSpecial: boolean;
  /** Every dish at its menu price: subtotal + special prices. Equals the subtotal when there is no special. */
  itemTotalPaise: number;
  specialPaise: number;
  /** The stored subtotal: special prices already applied. */
  subtotalPaise: number;
  deliveryFeePaise: number;
  /** The offer or coupon discount, 0 when there was none. */
  discountPaise: number;
  totalPaise: number;
  /** Special prices + the order discount: what "You saved" says. */
  savedPaise: number;
}

/**
 * What the bill shows. Special rows appear only when the order's dish discount is the sum of its valid special lines, the lines add up to the subtotal,
 * and total = subtotal + delivery - discount; otherwise the order is drawn exactly as an order without specials.
 */
export function orderBill(order: Order): OrderBill {
  const discountPaise = order.discountPaise ?? 0;
  const plain: OrderBill = { hasSpecial: false, itemTotalPaise: order.subtotalPaise, specialPaise: 0, subtotalPaise: order.subtotalPaise, deliveryFeePaise: order.deliveryFeePaise, discountPaise, totalPaise: order.totalPaise, savedPaise: 0 };
  const claimed = order.dishDiscountPaise;
  if (!claimed || !whole(claimed)) return plain;
  const specials = order.lines.map(orderLineSpecial);
  const savings = specials.reduce((sum, special) => sum + (special?.savingsPaise ?? 0), 0);
  const lineTotal = order.lines.reduce((sum, line) => sum + line.lineTotalPaise, 0);
  if (savings !== claimed || lineTotal !== order.subtotalPaise || order.totalPaise !== order.subtotalPaise + order.deliveryFeePaise - discountPaise) return plain;
  return { ...plain, hasSpecial: true, itemTotalPaise: order.subtotalPaise + claimed, specialPaise: claimed, savedPaise: claimed + discountPaise };
}

/** "Item total" on Ammu Sammu, "Dishes" on Kokani Dine Inn: the cart's wording, so the bill reads the same before and after ordering. */
export const itemTotalLabel = (voice: 'restaurant' | 'we') => voice === 'we' ? 'Dishes' : 'Item total';
export const specialPricesLabel = 'Special prices';
/** The owner's three rows, so the bill reconciles: menu prices, then the special prices off, then the subtotal. */
export const ownerBillLabels = { itemTotal: 'Item total (menu prices)', special: 'Special prices', subtotal: 'Subtotal', plain: 'Items' } as const;
