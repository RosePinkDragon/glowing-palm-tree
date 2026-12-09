import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canCopy, copyText, dialMode, phoneCopyValue, phoneDisplay, pointerIsCoarse, type MatchMedia } from './phone-action-model.ts';

const media = (...matching: string[]): MatchMedia => query => ({ matches: matching.includes(query) });

test('web: a coarse pointer (phone or tablet) keeps the tel link', () => {
  assert.equal(dialMode({ os: 'web', matchMedia: media('(pointer: coarse)') }), 'link');
  assert.equal(dialMode({ os: 'web', matchMedia: media('(any-pointer: coarse)') }), 'link');
});
test('web: a fine-pointer desktop browser gets plain text', () => {
  assert.equal(dialMode({ os: 'web', matchMedia: media('(pointer: fine)', '(any-pointer: fine)') }), 'text');
  assert.equal(dialMode({ os: 'web', matchMedia: media() }), 'text');
});
test('web: when the browser cannot tell, the existing link is kept', () => {
  assert.equal(pointerIsCoarse(undefined), null);
  assert.equal(dialMode({ os: 'web' }), 'link');
  assert.equal(dialMode({ os: 'web', matchMedia: () => { throw new Error('unsupported'); } }), 'link');
});
test('native: canOpenURL false gives text; true or not yet known keeps the link', () => {
  assert.equal(dialMode({ os: 'ios', canOpen: false }), 'text');
  assert.equal(dialMode({ os: 'android', canOpen: false }), 'text');
  assert.equal(dialMode({ os: 'ios', canOpen: true }), 'link');
  assert.equal(dialMode({ os: 'android', canOpen: null }), 'link');
  assert.equal(dialMode({ os: 'android' }), 'link');
  // Pointer type is a web-only signal.
  assert.equal(dialMode({ os: 'ios', canOpen: true, matchMedia: media() }), 'link');
});
test('clipboard missing, partial or refusing: Copy is unavailable and nothing throws', async () => {
  assert.equal(canCopy(undefined), false);
  assert.equal(canCopy(null), false);
  assert.equal(canCopy({}), false);
  assert.equal(await copyText(undefined, '+919876543210'), false);
  assert.equal(await copyText({}, '+919876543210'), false);
  assert.equal(await copyText({ writeText: () => Promise.reject(new Error('denied')) }, '+919876543210'), false);
  assert.equal(await copyText({ writeText: () => { throw new Error('sync'); } }, '+919876543210'), false);
});
test('clipboard present: the number is written and Copy reports success', async () => {
  const written: string[] = [];
  const clipboard = { writeText: async (text: string) => { written.push(text); } };
  assert.equal(canCopy(clipboard), true);
  assert.equal(await copyText(clipboard, '+919876543210'), true);
  assert.deepEqual(written, ['+919876543210']);
});
test('the number is shown readably and copied in dialable form', () => {
  assert.equal(phoneDisplay('tel:+919876543210'), '+91 98765 43210');
  assert.equal(phoneCopyValue('tel:+919876543210'), '+919876543210');
  assert.equal(phoneDisplay('tel:+912356222333'), '+91 23562 22333');
});
