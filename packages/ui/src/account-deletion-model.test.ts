import assert from 'node:assert/strict';
import test from 'node:test';
import { ServiceError } from '@market/services';
import { leaveInsteadHint, type LeaveLink } from './leave-model.ts';
import { ORDER_RECORD_RETENTION_COPY, accountPendingCopy, blockedOrderLabels, blockedPageNote, blockingOrderLink, clearLocalKeys, leaveInsteadCopy, deleteAccountCopy, deleteAccountPage, deletedNotice, pageDeletedNotice, deletionFailure, keysToClear } from './account-deletion-model.ts';

test('the warning names both restaurants, the retention copy once, and says it cannot be undone', () => {
  const copy = deleteAccountCopy('Ammu Sammu', 'Kokani Dine Inn');
  assert.equal(copy.title, 'Delete your account?');
  assert.match(copy.intro, /both the Ammu Sammu and Kokani Dine Inn apps\. It can't be undone\./);
  assert.equal(copy.points.filter(point => point.text.includes(ORDER_RECORD_RETENTION_COPY)).length, 1, 'the period appears in one place, from one constant');
  assert.equal(ORDER_RECORD_RETENTION_COPY, 'up to 1 year');
  assert.ok(copy.points.some(point => /Deleted right away/.test(point.heading) && /name, saved addresses and notification settings/.test(point.text)));
  assert.ok(copy.points.some(point => /Active orders/.test(point.heading)));
  assert.notEqual(copy.confirm, copy.keep);
});

test('the final state never says the deletion is finished', () => {
  assert.match(deletedNotice.title, /being deleted/);
  assert.doesNotMatch(`${deletedNotice.title} ${deletedNotice.message}`, /has been deleted|is deleted|fully deleted|permanently deleted/i);
  assert.match(accountPendingCopy, /being deleted/);
});

test('the public page names the restaurant, reuses the in-app points, and never says the deletion is finished', () => {
  assert.equal(deleteAccountPage.title, 'Delete your account');
  for (const name of ['Ammu Sammu', 'Kokani Dine Inn']) {
    assert.match(deleteAccountPage.eyebrow(name), new RegExp(name)); assert.match(deleteAccountPage.lead(name), new RegExp(name)); assert.match(deleteAccountPage.signedOutStep(name), new RegExp(name));
  }
  assert.match(pageDeletedNotice.title, /being deleted…$/);
  assert.equal(pageDeletedNotice.completes, 'This completes within about a day.');
  assert.doesNotMatch(Object.values(pageDeletedNotice).join(' '), /has been deleted|is deleted|fully deleted|permanently deleted|instantly|immediately/i);
  // The code screen must read the same for a number with no account, so it never states that a code was sent to an account.
  assert.match(deleteAccountPage.signIn.sent, /^If this number has an account/);
  assert.equal(deleteAccountPage.signIn.noCode, 'No code? Check the number is the one you use on WhatsApp, or contact the restaurant.');
  assert.match(deleteAccountPage.demo, /demo restaurant/);
  assert.doesNotMatch(Object.values(deleteAccountPage.signIn).join(' '), /new here|sign up|creates your account/i);
});

test('every failure maps to its own friendly copy, never server text', () => {
  const code = (value: string, cause?: unknown) => new ServiceError('BACKEND_ERROR', 'raw server text private', cause, value);
  assert.deepEqual([deletionFailure(code('ACCOUNT_HAS_ACTIVE_ORDER')).kind, deletionFailure(code('ACCOUNT_HAS_ACTIVE_ORDER')).retry], ['active-order', false]);
  assert.equal(deletionFailure(code('ONLY_OWNER')).kind, 'only-owner');
  assert.equal(deletionFailure(code('SIGN_IN_REQUIRED')).kind, 'sign-in');
  assert.equal(deletionFailure(code('SESSION_CHANGED')).kind, 'sign-in');
  assert.equal(deletionFailure(code('ACCOUNT_LIFECYCLE_PENDING')).kind, 'already-pending');
  assert.deepEqual([deletionFailure(code('ACCOUNT_DELETION_FAILED', new TypeError('Failed to fetch'))).kind, deletionFailure(code('ACCOUNT_DELETION_FAILED', new TypeError('Failed to fetch'))).retry], ['offline', true]);
  assert.deepEqual([deletionFailure(code('ACCOUNT_DELETION_FAILED', { message: 'boom' })).kind, deletionFailure(code('INVALID_RESPONSE')).retry], ['retry', true]);
  for (const error of [code('ACCOUNT_HAS_ACTIVE_ORDER'), code('ONLY_OWNER'), code('SIGN_IN_REQUIRED'), code('ACCOUNT_DELETION_FAILED', { message: 'internal' }), 'string', null]) {
    const failure = deletionFailure(error); assert.doesNotMatch(`${failure.title} ${failure.message}`, /raw server text|internal|private/);
  }
});

test('clearing the phone removes every key, once, and a blocked key neither stops the rest nor throws', async () => {
  const removed: string[] = [];
  const failed = await clearLocalKeys({ removeItem: async key => { if (key === 'b') throw new Error('blocked'); removed.push(key); } }, ['a', 'b', 'c', 'a']);
  assert.deepEqual(removed, ['a', 'c']);
  assert.deepEqual(failed, ['b']);
  assert.deepEqual(await clearLocalKeys({ removeItem: async () => {} }, []), []);
});

test('another account that signed in meanwhile keeps the device-wide cart and checkout attempt', () => {
  const wide = ['market:cart:a', 'market:checkout:a'], own = ['market:leave:a:u1', 'market:own-name:u1'];
  assert.deepEqual(keysToClear(wide, own, 'u1', 'u1'), [...wide, ...own], 'still the same account: everything');
  assert.deepEqual(keysToClear(wide, own, 'u1', null), [...wide, ...own], 'nobody signed in: everything');
  assert.deepEqual(keysToClear(wide, own, 'u1', 'u2'), own, 'a different account: only the deleted account\'s own keys');
});

const link = (slug: LeaveLink['businessSlug'], state: LeaveLink['state'] = 'active'): LeaveLink => ({ businessSlug: slug, businessName: slug === 'ammu-sammu' ? 'Ammu Sammu' : 'Kokani Dine Inn', generation: '11111111-1111-4111-8111-111111111111', state });

test('the Leave instead hint reads as one sentence naming both restaurants', () => {
  const hint = leaveInsteadCopy('Ammu Sammu', 'Kokani Dine Inn');
  assert.equal(hint.text, 'Only want to stop using Ammu Sammu? Leave Ammu Sammu instead and keep your account for Kokani Dine Inn.');
  assert.equal(hint.action, 'Leave Ammu Sammu instead');
});

test('the Leave instead hint shows only when the customer is linked to BOTH restaurants, in either brand', () => {
  const both = [link('ammu-sammu'), link('kokani-dine-inn')];
  assert.equal(leaveInsteadHint(both, 'ammu-sammu', 'Ammu Sammu')?.text, 'Only want to stop using Ammu Sammu? Leave Ammu Sammu instead and keep your account for Kokani Dine Inn.');
  assert.equal(leaveInsteadHint(both, 'kokani-dine-inn', 'Kokani Dine Inn')?.text, 'Only want to stop using Kokani Dine Inn? Leave Kokani Dine Inn instead and keep your account for Ammu Sammu.');
  // One restaurant only, or the other one already left or leaving: nothing to keep, so no hint.
  assert.equal(leaveInsteadHint([link('ammu-sammu')], 'ammu-sammu', 'Ammu Sammu'), null);
  assert.equal(leaveInsteadHint([link('ammu-sammu'), link('kokani-dine-inn', 'left')], 'ammu-sammu', 'Ammu Sammu'), null);
  assert.equal(leaveInsteadHint([link('ammu-sammu'), link('kokani-dine-inn', 'leave_pending')], 'ammu-sammu', 'Ammu Sammu'), null);
  assert.equal(leaveInsteadHint([link('ammu-sammu', 'leave_pending'), link('kokani-dine-inn')], 'ammu-sammu', 'Ammu Sammu'), null);
  assert.equal(leaveInsteadHint([link('kokani-dine-inn')], 'ammu-sammu', 'Ammu Sammu'), null, 'not linked here');
  // Unknown (not read yet, or the read failed) and empty never guess.
  assert.equal(leaveInsteadHint(null, 'ammu-sammu', 'Ammu Sammu'), null);
  assert.equal(leaveInsteadHint([], 'ammu-sammu', 'Ammu Sammu'), null);
});

test('an active order links to that order; none, several or a longer list fall back to the orders list', () => {
  const id = '51f00000-0000-4000-8000-000000000001', id2 = '51f00000-0000-4000-8000-000000000002';
  const order = (over: Record<string, unknown> = {}) => ({ id, orderNumber: 'AMS-2026110041', status: 'preparing', businessId: 'ammu-sammu', ...over });
  assert.deepEqual(blockingOrderLink([order()], false, 'ammu-sammu'), { kind: 'order', id, path: `/orders/${id}`, line: 'Order AMS-2026110041 is being prepared.' });
  assert.equal((blockingOrderLink([order({ status: 'placed', orderNumber: undefined })], false, 'ammu-sammu') as { line: string }).line, 'Your order is waiting for the restaurant.');
  assert.equal((blockingOrderLink([order({ status: 'out_for_delivery' })], false, 'ammu-sammu') as { line: string }).line, 'Order AMS-2026110041 is out for delivery.');
  assert.deepEqual(blockingOrderLink([], false, 'ammu-sammu'), { kind: 'orders' });
  assert.deepEqual(blockingOrderLink([order(), order({ id: id2 })], false, 'ammu-sammu'), { kind: 'orders' }, 'several');
  assert.deepEqual(blockingOrderLink([order()], true, 'ammu-sammu'), { kind: 'orders' }, 'more than one page');
  // Only a still-active order of this restaurant counts, and the id must be a real uuid: nothing odd ever becomes a path.
  assert.deepEqual(blockingOrderLink([order({ status: 'delivered' })], false, 'ammu-sammu'), { kind: 'orders' });
  assert.deepEqual(blockingOrderLink([order({ status: 'cancelled' })], false, 'ammu-sammu'), { kind: 'orders' });
  assert.deepEqual(blockingOrderLink([order({ businessId: 'kokani-dine-inn' })], false, 'ammu-sammu'), { kind: 'orders' });
  assert.deepEqual(blockingOrderLink([order({ id: '../orders?x=1' })], false, 'ammu-sammu'), { kind: 'orders' });
  assert.deepEqual(blockingOrderLink([order({ status: 'delivered' }), order({ id: id2 })], false, 'ammu-sammu'), { kind: 'order', id: id2, path: `/orders/${id2}`, line: 'Order AMS-2026110041 is being prepared.' });
});

test('the web page keeps the design wording for an active order', () => {
  assert.equal(blockedPageNote, 'Finish active orders before requesting deletion.');
  assert.deepEqual(blockedOrderLabels, { sheet: 'Track order', page: 'View this order', list: 'View your orders' });
});
