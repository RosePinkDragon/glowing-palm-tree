import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PHOTO_INPUT_BYTES, PHOTO_INPUT_DIMENSION_ERROR, PHOTO_INPUT_SIZE_ERROR, prepareNativePhoto, validateNativePhoto } from './native-photo-compress.ts';
import { encodeAttempts, PHOTO_LIMIT_BYTES, PHOTO_MAX_EDGE, PHOTO_PREPARE_FAILED, PHOTO_TARGET_BYTES } from './photo-compress.ts';

function jpeg(width: number, height: number) {
  const data = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 4, 0, 0, 0xff, 0xc0, 0, 8, 8, 0, 0, 0, 0, 1]);
  const view = new DataView(data.buffer);
  view.setUint16(13, height);
  view.setUint16(15, width);
  return data.buffer;
}

function png(width: number, height: number, size = 33) {
  const data = new Uint8Array(size);
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(data.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return data.buffer;
}

function webp(width: number, height: number, canvas?: number) {
  const data = new Uint8Array(canvas ? 44 : 26);
  const view = new DataView(data.buffer);
  view.setUint32(0, 0x52494646);
  view.setUint32(4, data.byteLength - 8, true);
  view.setUint32(8, 0x57454250);
  if (canvas) {
    view.setUint32(12, 0x56503858);
    view.setUint32(16, 10, true);
    data[24] = canvas - 1;
    data[27] = canvas - 1;
  }
  const offset = canvas ? 30 : 12;
  view.setUint32(offset, 0x5650384c);
  view.setUint32(offset + 4, 5, true);
  data[offset + 8] = 0x2f;
  view.setUint32(offset + 9, (width - 1) | (height - 1) << 14, true);
  return data.buffer;
}

test('native selection identifies photo bytes and refuses oversized files or dimensions before the decoder', () => {
  for (const [make, type] of [[jpeg, 'image/jpeg'], [png, 'image/png'], [webp, 'image/webp']] as const) {
    const valid = make(4000, 4000);
    assert.deepEqual(validateNativePhoto(valid), { bytes: valid, type });
    for (const size of [[4001, 4000], [8193, 1]]) {
      assert.throws(() => validateNativePhoto(make(size[0], size[1])), { message: PHOTO_INPUT_DIMENSION_ERROR });
    }
  }
  assert.throws(() => validateNativePhoto(new ArrayBuffer(PHOTO_INPUT_BYTES + 1)), { message: PHOTO_INPUT_SIZE_ERROR });
  assert.doesNotThrow(() => validateNativePhoto(png(8192, 1, PHOTO_INPUT_BYTES)));
});

test('truncated and inconsistent native headers use the shared photo preparation error', () => {
  for (const bytes of [new ArrayBuffer(0), jpeg(80, 60).slice(0, 13), png(0, 32), webp(600, 600).slice(0, 25), webp(900, 800, 200)]) {
    assert.throws(() => validateNativePhoto(bytes), { message: PHOTO_PREPARE_FAILED });
  }
  assert.equal(validateNativePhoto(webp(200, 180, 200)).type, 'image/webp');
});

test('small native PNG and WebP files retain the exact original bytes without loading a decoder', async () => {
  for (const bytes of [png(48, 48, PHOTO_LIMIT_BYTES), webp(200, 180, 200)]) {
    const result = await prepareNativePhoto(validateNativePhoto(bytes), async () => assert.fail('unexpected decoding'));
    assert.equal(result, bytes);
  }
});

test('JPEG and large PNG use the shared attempts with the decoded orientation and return an in-budget encoding', async () => {
  for (const input of [jpeg(1600, 1200), png(1600, 1200, PHOTO_LIMIT_BYTES + 1)]) {
    const calls: unknown[] = [];
    const output = new ArrayBuffer(PHOTO_TARGET_BYTES);
    const result = await prepareNativePhoto(validateNativePhoto(input), async () => ({
      // The decoder has applied a portrait EXIF orientation.
      width: 1200, height: 1600,
      async encode(size, quality) {
        calls.push([size, quality]);
        return calls.length === 1 ? new ArrayBuffer(PHOTO_TARGET_BYTES + 1) : output;
      },
      release: () => { calls.push('release'); },
    }));
    assert.equal(result, output);
    assert.deepEqual(calls, [
      [{ width: 960, height: PHOTO_MAX_EDGE }, encodeAttempts()[0].quality],
      [{ width: 960, height: PHOTO_MAX_EDGE }, encodeAttempts()[1].quality],
      'release',
    ]);
  }
});

test('the smallest in-budget encoding is used as a fallback, and failed preparation never returns the original', async () => {
  const input = validateNativePhoto(jpeg(48, 48));
  const best = new ArrayBuffer(PHOTO_TARGET_BYTES + 1);
  let calls = 0;
  let released = 0;
  const encode = async () => ++calls === 2 ? best : new ArrayBuffer(PHOTO_LIMIT_BYTES);
  const release = () => { released++; };
  const encoder = { width: 48, height: 48, encode, release };
  assert.equal(await prepareNativePhoto(input, async () => encoder), best);
  assert.equal(calls, encodeAttempts().length);
  await assert.rejects(prepareNativePhoto(input, async () => ({ ...encoder,
    encode: async () => new ArrayBuffer(PHOTO_LIMIT_BYTES + 1) })), { message: PHOTO_PREPARE_FAILED });
  await assert.rejects(prepareNativePhoto(input, async () => ({ ...encoder,
    encode: async () => { throw new Error('native encoder error'); } })), { message: PHOTO_PREPARE_FAILED });
  await assert.rejects(prepareNativePhoto(input, async () => { throw new Error('native loader error'); }), { message: PHOTO_PREPARE_FAILED });
  assert.equal(released, 3);
});
