import assert from 'node:assert/strict';
import test from 'node:test';
import { advancePhoneChange, codeIsComplete, initialPhoneChange, numberFieldProblem, phoneChangeCopy, phoneChangeFailure, phoneChangeIsDirty, successNotice, type PhoneChangeState } from './phone-change-model.ts';

const failing = (code: string) => Object.assign(new Error('server words must never show'), { code });
const run = (events: Parameters<typeof advancePhoneChange>[1][], from: PhoneChangeState = initialPhoneChange) => events.reduce(advancePhoneChange, from);

test('every service code gets specific copy and a place to show it, never the server wording', () => {
  assert.deepEqual(phoneChangeFailure(failing('NUMBER_IN_USE'), 'start'), { message: 'That number already has an account. Use a different number.', kind: 'field' });
  assert.equal(phoneChangeFailure(failing('SAME_NUMBER'), 'start').kind, 'field');
  assert.equal(phoneChangeFailure(failing('REAUTHENTICATION_REQUIRED'), 'start').kind, 'reauth');
  assert.equal(phoneChangeFailure(failing('WRONG_OR_EXPIRED_CODE'), 'confirm').kind, 'code');
  assert.match(phoneChangeFailure(failing('WRONG_OR_EXPIRED_CODE'), 'confirm').message, /send a new code/);
  assert.equal(phoneChangeFailure(failing('NOT_ON_WHATSAPP'), 'start').kind, 'field', 'a wrong new number is fixed on the number field');
  assert.equal(phoneChangeFailure(failing('NOT_ON_WHATSAPP'), 'proof-send').kind, 'retry', 'the current number is not editable here');
  assert.equal(phoneChangeFailure(failing('SIGN_IN_REQUIRED'), 'start').kind, 'sign-in');
  assert.match(phoneChangeFailure(failing('SIGN_IN_REQUIRED'), 'start').message, /Sign in again/);
  for (const action of ['start', 'confirm'] as const) {
    const limited = phoneChangeFailure(failing('RATE_LIMITED'), action);
    assert.equal(limited.message, phoneChangeCopy.rateLimited); assert.match(limited.message, /3 times in 15 minutes/); assert.match(limited.message, /Wait a while/);
    assert.doesNotMatch(limited.message, /\d+ (?:seconds|minutes) from now|in \d+ seconds/, 'no exact wait is promised');
  }
  for (const code of ['NUMBER_IN_USE', 'SIGN_IN_REQUIRED', 'RATE_LIMITED', 'GENERIC', 'SOMETHING_NEW', 'INVALID_RESPONSE', 'SESSION_CHANGED']) {
    assert.doesNotMatch(phoneChangeFailure(failing(code), 'start').message, /server words/);
  }
});

test('an unknown or network failure says to retry, and promises nothing changed only where that is certain', () => {
  const start = phoneChangeFailure(new Error('Failed to fetch'), 'start');
  assert.equal(start.kind, 'retry'); assert.match(start.message, /Your number has not changed/);
  const confirm = phoneChangeFailure(failing('GENERIC'), 'confirm');
  assert.equal(confirm.kind, 'retry'); assert.doesNotMatch(confirm.message, /has not changed/, 'a lost confirm answer may have succeeded');
  assert.equal(phoneChangeFailure(null, 'proof-verify').kind, 'retry');
});

test('the number field refuses malformed and unchanged numbers before any code is spent', () => {
  assert.deepEqual(numberFieldProblem('', '919876543210'), { target: null, message: 'Enter your 10-digit mobile number.' });
  assert.match(numberFieldProblem('12345', '919876543210').message, /valid 10-digit/);
  assert.deepEqual(numberFieldProblem('98765 43210', '919876543210'), { target: null, message: phoneChangeCopy.sameNumber }, 'the account stores it without the plus');
  assert.deepEqual(numberFieldProblem('+91 98765-43210', '+919876543210'), { target: null, message: phoneChangeCopy.sameNumber });
  assert.deepEqual(numberFieldProblem('9123456780', '919876543210'), { target: '+919123456780', message: '' });
  assert.deepEqual(numberFieldProblem('9123456780', null), { target: '+919123456780', message: '' });
});

test('proving the current number, then the new one: the typed number survives the proof step', () => {
  let state = run([{ type: 'edit-number', value: '91234 56780' }]);
  assert.equal(state.field, '9123456780');
  state = run([{ type: 'proof-needed' }], state);
  assert.equal(state.step, 'reauth'); assert.equal(state.proofSent, false); assert.equal(state.field, '9123456780');
  state = run([{ type: 'proof-sent' }, { type: 'edit-code', value: '12 34-56 78' }], state);
  assert.equal(state.proofSent, true); assert.equal(state.code, '123456'); assert.equal(codeIsComplete(state.code), true);
  state = run([{ type: 'proved' }], state);
  assert.deepEqual([state.step, state.code, state.proofSent, state.field], ['number', '', false, '9123456780']);
  state = run([{ type: 'code-sent', target: '+919123456780' }], state);
  assert.deepEqual([state.step, state.target, state.code], ['code', '+919123456780', '']);
});

test('failures land where the customer can fix them', () => {
  let state = run([{ type: 'edit-number', value: '9123456780' }, { type: 'code-sent', target: '+919123456780' }, { type: 'edit-code', value: '111111' }]);
  const wrong = phoneChangeFailure(failing('WRONG_OR_EXPIRED_CODE'), 'confirm');
  state = run([{ type: 'failed', failure: wrong }], state);
  assert.deepEqual([state.step, state.code, state.failure], ['code', '', wrong], 'a wrong code empties the field and stays on the code step');
  state = run([{ type: 'edit-code', value: '2' }], state);
  assert.equal(state.failure, null, 'typing clears the message');
  const inUse = phoneChangeFailure(failing('NUMBER_IN_USE'), 'confirm');
  state = run([{ type: 'failed', failure: inUse }], state);
  assert.deepEqual([state.step, state.target, state.code, state.field, state.failure], ['number', null, '', '9123456780', inUse], 'a number problem goes back to the number field, which keeps what was typed');
  const offline = phoneChangeFailure(failing('GENERIC'), 'start');
  assert.equal(run([{ type: 'failed', failure: offline }], state).step, 'number');
  state = run([{ type: 'code-sent', target: '+919123456780' }, { type: 'edit-code', value: '5' }, { type: 'failed', failure: phoneChangeFailure(failing('RATE_LIMITED'), 'confirm') }]);
  assert.deepEqual([state.step, state.code], ['code', '5'], 'a retry failure keeps the code step and what was typed');
  state = run([{ type: 'other-number' }], state);
  assert.deepEqual([state.step, state.target, state.code, state.failure], ['number', null, '', null]);
});

test('only typed input makes Cancel ask first', () => {
  assert.equal(phoneChangeIsDirty(initialPhoneChange), false);
  assert.equal(phoneChangeIsDirty(run([{ type: 'proof-needed' }])), false, 'being asked to prove the current number is not a change');
  assert.equal(phoneChangeIsDirty(run([{ type: 'edit-number', value: '9' }])), true);
  assert.equal(phoneChangeIsDirty(run([{ type: 'edit-number', value: '9' }, { type: 'edit-number', value: '' }])), false, 'typing and clearing is not a change');
  assert.equal(phoneChangeIsDirty(run([{ type: 'proof-needed' }, { type: 'edit-code', value: '4' }])), true);
});

test('the success note names the new number', () => assert.equal(successNotice('+91 91234 56780'), 'Your number is now +91 91234 56780.'));
