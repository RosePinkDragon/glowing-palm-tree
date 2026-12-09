// #310: shrink a dish photo on the owner's device before upload (web). The Edge Function stays the authority:
// it decodes, orients, strips metadata and re-encodes whatever arrives, so this only saves upload bytes on weak networks.
export const PHOTO_MAX_EDGE = 1280;
/** Aim for this many bytes; accept up to LIMIT. */
export const PHOTO_TARGET_BYTES = 250 * 1024;
export const PHOTO_LIMIT_BYTES = 300 * 1024;
export const PHOTO_PREPARE_FAILED = 'This photo could not be prepared. Choose another JPEG, PNG or WebP.';

/** Scale to fit inside a max x max box, keeping the aspect ratio. Never enlarges. */
export function fitWithin(width: number, height: number, max = PHOTO_MAX_EDGE): { width: number; height: number } {
  if (!(width > 0) || !(height > 0) || !(max > 0)) throw new RangeError('Image size must be positive.');
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Already small enough that re-encoding cannot help, so nothing is decoded here: the server still decodes, resizes and strips it.
 * A JPEG always re-encodes, because camera metadata lives there.
 */
export function shouldKeepOriginal(input: { bytes: number; type: string }): boolean {
  return input.type !== 'image/jpeg' && input.bytes <= PHOTO_LIMIT_BYTES;
}

/** Encode attempts from best quality to smallest: full size first, then smaller edges with lower quality. */
export function encodeAttempts(): { edge: number; quality: number }[] {
  return [1280, 1024, 800].flatMap(edge => [0.82, 0.72, 0.6, 0.48].map(quality => ({ edge, quality })));
}

/** The first result within the target, else the smallest within the hard limit, else none. */
export function pickEncoded<T extends { size: number }>(results: readonly T[]): T | undefined {
  const fits = results.filter(result => result.size > 0 && result.size <= PHOTO_LIMIT_BYTES);
  return fits.find(result => result.size <= PHOTO_TARGET_BYTES) ?? fits.sort((a, b) => a.size - b.size)[0];
}

type Encoded = { blob: Blob; size: number };
async function encode(bitmap: ImageBitmap, edge: number, quality: number, type: 'image/webp' | 'image/jpeg'): Promise<Blob | null> {
  const size = fitWithin(bitmap.width, bitmap.height, edge);
  const draw = (context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) => {
    if (type === 'image/jpeg') { context.fillStyle = '#fff'; context.fillRect(0, 0, size.width, size.height); }
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, size.width, size.height);
  };
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(size.width, size.height), context = canvas.getContext('2d');
    if (!context) return null;
    draw(context);
    return canvas.convertToBlob({ type, quality });
  }
  const canvas = document.createElement('canvas'); canvas.width = size.width; canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  draw(context);
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}

/**
 * Orient, resize and re-encode (WebP, JPEG where WebP can't be encoded). Canvas output carries no EXIF.
 * Resolves with the bytes to upload; throws PHOTO_PREPARE_FAILED and never returns the original unless it is already small and not a JPEG.
 */
export async function preparePhotoForUpload(file: Blob): Promise<ArrayBuffer> {
  let bitmap: ImageBitmap | undefined;
  try {
    if (shouldKeepOriginal({ bytes: file.size, type: file.type })) return await file.arrayBuffer();
    // 'from-image' applies the EXIF orientation while decoding.
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    let type: 'image/webp' | 'image/jpeg' = 'image/webp';
    const results: Encoded[] = [];
    for (const { edge, quality } of encodeAttempts()) {
      let blob = await encode(bitmap, edge, quality, type);
      if (blob && blob.type !== type && type === 'image/webp') { type = 'image/jpeg'; blob = await encode(bitmap, edge, quality, type); }
      if (!blob || blob.type !== type) continue;
      results.push({ blob, size: blob.size });
      if (blob.size <= PHOTO_TARGET_BYTES) break;
    }
    const best = pickEncoded(results);
    if (!best) throw new Error('no encoding fits');
    return await best.blob.arrayBuffer();
  } catch { throw new Error(PHOTO_PREPARE_FAILED); } finally { bitmap?.close(); }
}
