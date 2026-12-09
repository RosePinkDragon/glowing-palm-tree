import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAttempts, fitWithin, pickEncoded, PHOTO_LIMIT_BYTES, PHOTO_TARGET_BYTES, shouldKeepOriginal } from './photo-compress.ts';

test('fitWithin scales the longest edge to 1280 and keeps the aspect ratio', () => {
  assert.deepEqual(fitWithin(4000, 3000), { width: 1280, height: 960 });
  assert.deepEqual(fitWithin(3000, 4000), { width: 960, height: 1280 });
  assert.deepEqual(fitWithin(1281, 1281), { width: 1280, height: 1280 });
  assert.deepEqual(fitWithin(8192, 100), { width: 1280, height: 16 });
});

test('fitWithin never enlarges, never reaches zero and rejects empty sizes', () => {
  assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 });
  assert.deepEqual(fitWithin(1280, 1280), { width: 1280, height: 1280 });
  assert.deepEqual(fitWithin(16000, 1), { width: 1280, height: 1 });
  assert.deepEqual(fitWithin(4000, 3000, 1024), { width: 1024, height: 768 });
  assert.throws(() => fitWithin(0, 10), RangeError);
  assert.throws(() => fitWithin(10, Number.NaN), RangeError);
});

test('only a small non-JPEG is sent as it is', () => {
  const small = { bytes: 100_000, type: 'image/png' };
  assert.equal(shouldKeepOriginal(small), true);
  assert.equal(shouldKeepOriginal({ ...small, type: 'image/webp' }), true);
  assert.equal(shouldKeepOriginal({ ...small, type: 'image/jpeg' }), false, 'JPEGs may carry camera metadata');
  assert.equal(shouldKeepOriginal({ ...small, bytes: PHOTO_LIMIT_BYTES + 1 }), false);
  assert.equal(shouldKeepOriginal({ ...small, bytes: PHOTO_LIMIT_BYTES }), true);
});

test('encode attempts start at 1280 px and the best quality, then only get smaller', () => {
  const attempts = encodeAttempts();
  assert.deepEqual(attempts[0], { edge: 1280, quality: 0.82 });
  assert.ok(attempts.every(a => a.edge <= 1280 && a.quality > 0 && a.quality <= 1));
  for (let i = 1; i < attempts.length; i++) assert.ok(attempts[i].edge < attempts[i - 1].edge || attempts[i].quality < attempts[i - 1].quality);
});

test('pickEncoded prefers the target, then the smallest within the limit, else nothing', () => {
  assert.equal(pickEncoded([{ size: PHOTO_LIMIT_BYTES - 1 }, { size: PHOTO_TARGET_BYTES }])?.size, PHOTO_TARGET_BYTES);
  assert.equal(pickEncoded([{ size: PHOTO_LIMIT_BYTES }, { size: PHOTO_LIMIT_BYTES - 5 }])?.size, PHOTO_LIMIT_BYTES - 5);
  assert.equal(pickEncoded([{ size: PHOTO_LIMIT_BYTES + 1 }, { size: 0 }]), undefined);
  assert.equal(pickEncoded([]), undefined);
});
