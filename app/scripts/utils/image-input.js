/**
 * Still-image scanning helpers shared by the "Scan image file" button, drag-and-drop and clipboard
 * paste. Images never leave the device: the bitmap is drawn to a local canvas and handed to the
 * same decoder as camera frames (qrclient.decode -> worker -> BarcodeDetector, then ZBar WASM).
 *
 * The limits are the camera-fallback upload limits (THREAT_MODEL.md §6, invariant 11): an image/*
 * MIME type and a 10 MiB cap before the browser decodes anything, then the 40-megapixel cap on the
 * decoded bitmap before any canvas work or decoder hand-off.
 */
import { MAX_UPLOAD_PIXELS } from '../components/camera/CameraFallbackManager.js';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Longest canvas edge handed to the decoder; larger images are scaled down first. */
export const IMAGE_SCAN_MAX_EDGE = 1280;

/** A second, smaller pass helps when a QR code fills most of a very large photo. */
export const IMAGE_SCAN_FALLBACK_EDGE = 640;

/**
 * A still image is a single, larger decode than a camera frame, so it gets a longer (still
 * bounded) timeout than DECODE_TIMEOUT_MS.
 */
export const IMAGE_DECODE_TIMEOUT_MS = 3000;

/**
 * Validate a candidate file before anything decodes it.
 * @param {{type?: string, size?: number} | null | undefined} file
 * @returns {string | null} a user-facing reason, or null when the file is acceptable
 */
export function validateImageFile(file) {
  if (!file || typeof file.type !== 'string' || !file.type.startsWith('image/')) {
    return 'Choose a supported image file.';
  }
  if (!(file.size <= MAX_IMAGE_BYTES)) {
    return 'Choose an image smaller than 10 MiB.';
  }
  return null;
}

/**
 * The first image file in a DataTransfer (drop) or clipboard (paste). When files are present but
 * none is an image, the first file is returned so validation can explain the refusal.
 * @param {DataTransfer | null | undefined} transfer
 * @returns {File | null}
 */
export function pickImageFile(transfer) {
  if (!transfer) return null;
  const files = Array.from(transfer.files ?? []);
  const image = files.find((file) => typeof file?.type === 'string' && file.type.startsWith('image/'));
  if (image) return image;
  for (const item of Array.from(transfer.items ?? [])) {
    if (item?.kind === 'file' && typeof item.type === 'string' && item.type.startsWith('image/')) {
      const file = item.getAsFile?.();
      if (file) return file;
    }
  }
  return files[0] ?? null;
}

/**
 * Whether a drag carries files (so the page should accept the drop).
 * @param {DataTransfer | null | undefined} transfer
 */
export function dragHasFiles(transfer) {
  return Array.from(transfer?.types ?? []).includes('Files');
}

/**
 * Scale (width, height) down so the longest edge is at most maxEdge; never scales up.
 * @returns {{width: number, height: number}}
 */
export function fitWithin(width, height, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const defaultLoadBitmap = (file) => createImageBitmap(file);

const defaultCreateCanvas = (width, height) => {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

/**
 * Decode a QR code from an image file entirely on the device.
 * @param {File | Blob} file
 * @param {object} options
 * @param {(context: CanvasRenderingContext2D, onFailure?: Function, options?: {timeoutMs?: number})
 *   => Promise<string | undefined>} options.decode - qrclient.decode
 * @param {(file: Blob) => Promise<ImageBitmap>} [options.loadBitmap]
 * @param {(width: number, height: number) => HTMLCanvasElement | OffscreenCanvas} [options.createCanvas]
 * @param {(error: Error) => void} [options.onFailure] - decoder failures (not ordinary misses)
 * @returns {Promise<string | undefined>} the payload, or undefined when no QR code was found
 * @throws {Error} with a user-facing message when the file is refused or cannot be read
 */
export async function decodeImageFile(file, {
  decode,
  loadBitmap = defaultLoadBitmap,
  createCanvas = defaultCreateCanvas,
  onFailure,
  maxPixels = MAX_UPLOAD_PIXELS,
  timeoutMs = IMAGE_DECODE_TIMEOUT_MS,
} = {}) {
  const problem = validateImageFile(file);
  if (problem) throw new Error(problem);

  let bitmap;
  try {
    bitmap = await loadBitmap(file);
  } catch {
    throw new Error('Unable to load the selected image.');
  }

  try {
    const { width, height } = bitmap ?? {};
    if (!(width > 0 && height > 0)) throw new Error('Unable to load the selected image.');
    if (width * height > maxPixels) {
      throw new Error(`Choose an image no larger than ${maxPixels / 1_000_000} megapixels.`);
    }

    const edges = [IMAGE_SCAN_MAX_EDGE];
    if (Math.max(width, height) > IMAGE_SCAN_FALLBACK_EDGE) edges.push(IMAGE_SCAN_FALLBACK_EDGE);
    for (const edge of edges) {
      const size = fitWithin(width, height, edge);
      const canvas = createCanvas(size.width, size.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0, size.width, size.height);
      let failed = false;
      const payload = await decode(context, (error) => {
        failed = true;
        onFailure?.(error);
      }, { timeoutMs });
      if (payload !== undefined && payload !== null) return payload;
      if (failed) return undefined;
    }
    return undefined;
  } finally {
    bitmap?.close?.();
  }
}
