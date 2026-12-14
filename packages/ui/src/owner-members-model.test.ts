import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OwnerMembershipError, ServiceError, type OwnerEvent } from '@market/services';
import { addOwnerProblem, checkAddOwnerForm, checkOwnerPhone, endingText, isOwnerLock, ownerDate, ownerCopy, ownerDetail, ownerEventLine, removeOwnerProblem } from './owner-members-model.ts';

const now = new Date('2026-12-01T10:00:00Z');
const refused = (code: string) => new OwnerMembershipError(code as never, 'server text');

test('phone numbers normalise like the services and refuse everything else', () => {
  for (const text of ['9820077881', ' +91 98200 77881 ', '91-9820077881', '09820077881']) assert.deepEqual(checkOwnerPhone(text), { ok: true, digits: '9820077881' });
  for (const text of ['', '98200', '5820077881', '+44 9820077881', '98200 7788x', '98200778811']) assert.equal(checkOwnerPhone(text).ok, false, text);
});

test('the add form trims the name, counts 120 code points and reports both fields', () => {
  assert.deepEqual(checkAddOwnerForm('  Meena Pawar ', '9820077881'), { ok: true, name: 'Meena Pawar', phone: '9820077881' });
  assert.ok(checkAddOwnerForm('a'.repeat(120), '9820077881').ok);
  assert.deepEqual(checkAddOwnerForm('', '12'), { ok: false, errors: { name: 'Enter the owner\'s name.', phone: 'Enter a 10-digit Indian mobile number.' } });
  assert.deepEqual(checkAddOwnerForm('a'.repeat(121), '9820077881'), { ok: false, errors: { name: 'Use 120 characters or fewer.' } });
});

test('only the last four digits are formatted, and a missing number is left out', () => {
  assert.equal(endingText('3210'), 'ending 3210');
  assert.equal(endingText(null), null);
  assert.equal(ownerDetail({ phoneLast4: '7881', addedAt: '2026-11-02T08:00:00Z' }, now), 'ending 7881 · Added 2 Nov');
  assert.equal(ownerDetail({ phoneLast4: null, addedAt: '2026-11-02T08:00:00Z' }, now), 'Added 2 Nov');
});

test('dates use India time and add the year only when it is not this year', () => {
  assert.equal(ownerDate('2026-11-30T20:00:00Z', now), '1 Dec');
  assert.equal(ownerDate('2025-11-02T08:00:00Z', now), '2 Nov 2025');
  assert.equal(ownerDate('nonsense', now), '');
});

test('history lines name actor, target and last four digits; Former owner shows as stored', () => {
  const event = (patch: Partial<OwnerEvent>): OwnerEvent => ({ id: 1, action: 'added', actorName: 'Suresh Pawar', targetName: 'Meena Pawar', targetPhoneLast4: '7881', createdAt: '2026-11-02T08:00:00Z', ...patch });
  assert.equal(ownerEventLine(event({}), now), 'Suresh Pawar added Meena Pawar (ending 7881) · 2 Nov');
  assert.equal(ownerEventLine(event({ action: 'removed', actorName: 'Former owner', targetPhoneLast4: null }), now), 'Former owner removed Meena Pawar · 2 Nov');
});

test('add errors map to fields, try-later, retry and lock copy', () => {
  assert.deepEqual(addOwnerProblem(refused('INVALID_PHONE')), { kind: 'phone', message: 'Enter a 10-digit Indian mobile number.' });
  assert.equal(addOwnerProblem(refused('INVALID_DISPLAY_NAME')).kind, 'name');
  assert.deepEqual(addOwnerProblem(refused('ALREADY_OWNER')), { kind: 'phone', message: 'This person is already an owner.' });
  assert.deepEqual(addOwnerProblem(refused('TARGET_PENDING_DELETION')), { kind: 'phone', message: 'This person\'s account is being deleted.' });
  assert.deepEqual(addOwnerProblem(refused('RATE_LIMITED')), { kind: 'form', message: 'Too many owners were added recently. Try again later.', retryable: true });
  assert.deepEqual(addOwnerProblem(refused('NETWORK')), { kind: 'form', message: 'Could not add the owner. Check your connection and try again.', retryable: true });
  assert.equal(addOwnerProblem(refused('SIGN_IN_REQUIRED')).kind, 'lock');
  assert.equal(addOwnerProblem(refused('OWNER_ACCESS_REQUIRED')).message, 'You are no longer an owner of this restaurant. Sign in again.');
  assert.equal(addOwnerProblem(new ServiceError('SESSION_CHANGED', 'x')).kind, 'lock');
  assert.equal(addOwnerProblem(refused('INVALID_RESPONSE')).kind, 'form');
  assert.equal(addOwnerProblem(new Error('raw boom')).kind, 'form');
  assert.doesNotMatch(addOwnerProblem(new Error('raw boom')).message, /boom/);
});

test('remove errors map to copy, reload the list when it is stale, and lock on lost access', () => {
  assert.match(removeOwnerProblem(refused('LAST_USABLE_OWNER')).message, /last owner/);
  assert.deepEqual(removeOwnerProblem(refused('TARGET_NOT_OWNER')), { kind: 'form', message: 'This person is no longer an owner. The list has been reloaded.', retryable: false, reload: true });
  assert.match(removeOwnerProblem(refused('CANNOT_REMOVE_SELF')).message, /cannot remove yourself/);
  assert.equal(removeOwnerProblem(refused('NETWORK')).kind, 'form');
  assert.equal(removeOwnerProblem(refused('SIGN_IN_REQUIRED')).kind, 'lock');
  assert.equal(isOwnerLock(refused('LAST_USABLE_OWNER')), false);
});

test('the remove confirmation says access is lost for this restaurant only and keeps the customer-account note (#317)', () => {
  assert.equal(ownerCopy.removeBody, 'They\'ll lose owner access to this restaurant only. Their customer account isn\'t affected.');
  assert.doesNotMatch(ownerCopy.removeBody, /owners' app/);
  assert.match(ownerCopy.removeTitle('W'.repeat(120)), /^Remove W{120} as an owner\?$/);
  assert.match(ownerCopy.reloadFailed, /Could not refresh the owners/);
});
