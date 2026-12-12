import { File } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { PHOTO_MAX_EDGE, PHOTO_PREPARE_FAILED } from './photo-compress';
import { PHOTO_INPUT_BYTES, PHOTO_INPUT_SIZE_ERROR, validateNativePhoto } from './native-photo-compress';

export async function readNativePhoto(uri: string) {
  const file = new File(uri);
  if (file.size > PHOTO_INPUT_BYTES) throw new Error(PHOTO_INPUT_SIZE_ERROR);
  let bytes: ArrayBuffer;
  try { bytes = await file.arrayBuffer(); } catch { throw new Error(PHOTO_PREPARE_FAILED); }
  return validateNativePhoto(bytes);
}

export async function loadNativePhoto(uri: string) {
  // Expo applies the file orientation on load. Resize the resulting pixels without rotating them again.
  const source = ImageManipulator.manipulate(uri, { maxWidth: PHOTO_MAX_EDGE, maxHeight: PHOTO_MAX_EDGE });
  try {
    const oriented = await source.renderAsync();
    return {
      width: oriented.width,
      height: oriented.height,
      async encode(size: { width: number; height: number }, quality: number) {
        const context = ImageManipulator.manipulate(oriented);
        try {
          const rendered = await context.resize(size).renderAsync();
          try {
            const saved = await rendered.saveAsync({ format: SaveFormat.WEBP, compress: quality });
            const file = new File(saved.uri);
            try { return await file.arrayBuffer(); } finally { file.delete(); }
          } finally {
            rendered.release();
          }
        } finally {
          context.release();
        }
      },
      release: () => oriented.release(),
    };
  } finally {
    source.release();
  }
}
