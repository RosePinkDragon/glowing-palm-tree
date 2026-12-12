import { encodeAttempts, fitWithin, PHOTO_LIMIT_BYTES, PHOTO_PREPARE_FAILED, PHOTO_TARGET_BYTES, pickEncoded, shouldKeepOriginal } from './photo-compress.ts';

export const PHOTO_INPUT_BYTES = 5 * 1024 * 1024;
export const PHOTO_INPUT_SIZE_ERROR = 'Choose a photo up to 5 MB.';
export const PHOTO_INPUT_DIMENSION_ERROR = 'Choose a photo up to 16 megapixels and 8192 pixels on either side.';
const MAX_PIXELS = 16_000_000;
const MAX_EDGE = 8192;

type Dimensions = { width: number; height: number };
type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';

function readJpegSize(data: DataView): Dimensions {
  for (let offset = 2; offset + 3 < data.byteLength;) {
    if (data.getUint8(offset++) !== 0xff) break;
    while (offset < data.byteLength && data.getUint8(offset) === 0xff) offset++;
    if (offset + 3 > data.byteLength) break;
    const marker = data.getUint8(offset++);
    const length = data.getUint16(offset);
    if (marker === 0xda || marker === 0xd9 || length < 2 || offset + length > data.byteLength) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      return { width: data.getUint16(offset + 5), height: data.getUint16(offset + 3) };
    }
    offset += length;
  }
  throw new Error(PHOTO_PREPARE_FAILED);
}

function readWebpSize(data: DataView, start: number, end: number, framesAllowed: boolean): Dimensions {
  const u24 = (i: number) => data.getUint8(i) | data.getUint8(i + 1) << 8 | data.getUint8(i + 2) << 16;
  let canvas: Dimensions | undefined;
  let image: Dimensions | undefined;
  const assertWithin = (size: Dimensions, bounds: Dimensions, x = 0, y = 0) => {
    if (size.width + x > bounds.width || size.height + y > bounds.height) throw new Error(PHOTO_PREPARE_FAILED);
  };
  for (let offset = start; offset < end;) {
    if (offset + 8 > end) throw new Error(PHOTO_PREPARE_FAILED);
    const chunk = data.getUint32(offset);
    const size = data.getUint32(offset + 4, true);
    const body = offset + 8;
    offset = body + size + (size % 2);
    if (offset > end) throw new Error(PHOTO_PREPARE_FAILED);
    if (chunk === 0x56503858 && size === 10 && framesAllowed && body === start + 8) { // VP8X
      canvas = { width: u24(body + 4) + 1, height: u24(body + 7) + 1 };
      checkDimensions(canvas);
    } else if (chunk === 0x56503820 && size >= 10 && u24(body + 3) === 0x2a019d) { // VP8
      image = { width: data.getUint16(body + 6, true) & 0x3fff, height: data.getUint16(body + 8, true) & 0x3fff };
      checkDimensions(image);
      if (canvas) assertWithin(image, canvas);
    } else if (chunk === 0x5650384c && size >= 5 && data.getUint8(body) === 0x2f) { // VP8L
      const bits = data.getUint32(body + 1, true);
      image = { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      checkDimensions(image);
      if (canvas) assertWithin(image, canvas);
    } else if (chunk === 0x414e4d46 && framesAllowed && canvas && size >= 16) { // ANMF
      const frame = { width: u24(body + 6) + 1, height: u24(body + 9) + 1 };
      assertWithin(frame, canvas, 2 * u24(body), 2 * u24(body + 3));
      assertWithin(readWebpSize(data, body + 16, body + size, false), frame);
      image = canvas;
    }
  }
  if (!image) throw new Error(PHOTO_PREPARE_FAILED);
  return canvas ?? image;
}

function checkDimensions({ width, height }: Dimensions) {
  if (width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) throw new Error(PHOTO_INPUT_DIMENSION_ERROR);
  if (!width || !height) throw new Error(PHOTO_PREPARE_FAILED);
}

export function validateNativePhoto(bytes: ArrayBuffer): { type: ImageType; bytes: ArrayBuffer } {
  if (bytes.byteLength > PHOTO_INPUT_BYTES) throw new Error(PHOTO_INPUT_SIZE_ERROR);
  const data = new DataView(bytes);
  let type: ImageType;
  let dimensions: Dimensions;
  if (bytes.byteLength >= 4 && data.getUint16(0) === 0xffd8) {
    type = 'image/jpeg';
    dimensions = readJpegSize(data);
  } else if (bytes.byteLength >= 33 && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a &&
      data.getUint32(8) === 13 && data.getUint32(12) === 0x49484452) {
    type = 'image/png';
    dimensions = { width: data.getUint32(16), height: data.getUint32(20) };
  } else if (bytes.byteLength >= 20 && data.getUint32(0) === 0x52494646 && data.getUint32(8) === 0x57454250 &&
      data.getUint32(4, true) + 8 === bytes.byteLength) {
    type = 'image/webp';
    dimensions = readWebpSize(data, 12, bytes.byteLength, true);
  } else {
    throw new Error(PHOTO_PREPARE_FAILED);
  }
  checkDimensions(dimensions);
  return { type, bytes };
}

type Encoder = Dimensions & {
  encode(size: Dimensions, quality: number): Promise<ArrayBuffer>;
  release(): void;
};

export async function prepareNativePhoto(photo: ReturnType<typeof validateNativePhoto>, load: () => Promise<Encoder>): Promise<ArrayBuffer> {
  if (shouldKeepOriginal({ bytes: photo.bytes.byteLength, type: photo.type })) return photo.bytes;
  let encoder: Encoder | undefined;
  try {
    encoder = await load();
    checkDimensions(encoder);
    const fits: { size: number; bytes: ArrayBuffer }[] = [];
    for (const { edge, quality } of encodeAttempts()) {
      const size = fitWithin(encoder.width, encoder.height, edge);
      const bytes = await encoder.encode(size, quality);
      if (bytes.byteLength > 0 && bytes.byteLength <= PHOTO_LIMIT_BYTES) fits.push({ size: bytes.byteLength, bytes });
      if (bytes.byteLength > 0 && bytes.byteLength <= PHOTO_TARGET_BYTES) break;
    }
    const best = pickEncoded(fits);
    if (!best) throw new Error('No encoding fits');
    return best.bytes;
  } catch {
    throw new Error(PHOTO_PREPARE_FAILED);
  } finally {
    encoder?.release();
  }
}
