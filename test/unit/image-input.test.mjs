// Still-image scanning helpers (app/scripts/utils/image-input.js) used by "Scan image file",
// drag-and-drop and clipboard paste: the same MIME/size/pixel caps as the camera-fallback upload
// (THREAT_MODEL.md §6, invariant 11), file picking from DataTransfer/clipboard data, scaling, and
// the hand-off to the shared decoder with a bounded timeout.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_DECODE_TIMEOUT_MS, IMAGE_SCAN_FALLBACK_EDGE, IMAGE_SCAN_MAX_EDGE, MAX_IMAGE_BYTES,
  decodeImageFile, dragHasFiles, fitWithin, pickImageFile, validateImageFile,
} from '../../app/scripts/utils/image-input.js';
import { MAX_UPLOAD_PIXELS } from '../../app/scripts/components/camera/CameraFallbackManager.js';

const png = (size = 1024) => ({ type: 'image/png', size, name: 'code.png' });

test('validation uses the camera-fallback upload limits and messages', () => {
  assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024);
  assert.equal(validateImageFile(png()), null);
  assert.equal(validateImageFile(png(MAX_IMAGE_BYTES)), null, 'exactly 10 MiB is allowed');
  assert.match(validateImageFile(png(MAX_IMAGE_BYTES + 1)), /smaller than 10 MiB/);
  assert.match(validateImageFile({ type: 'text/plain', size: 4 }), /supported image file/);
  assert.match(validateImageFile({ type: 'image/png' }), /smaller than 10 MiB/, 'an unknown size is refused');
  assert.match(validateImageFile(null), /supported image file/);
});

test('pickImageFile prefers an image from files, then from items, else reports the first file', () => {
  const text = { type: 'text/plain', size: 3 };
  const image = png();
  assert.equal(pickImageFile({ files: [text, image], items: [] }), image);
  const fromItem = png(10);
  assert.equal(pickImageFile({
    files: [],
    items: [{ kind: 'string', type: 'text/plain' }, { kind: 'file', type: 'image/jpeg', getAsFile: () => fromItem }],
  }), fromItem, 'clipboard images often arrive only as items');
  assert.equal(pickImageFile({ files: [text], items: [] }), text, 'a non-image file is returned so validation explains it');
  assert.equal(pickImageFile({ files: [], items: [{ kind: 'string', type: 'text/plain' }] }), null, 'text paste is ignored');
  assert.equal(pickImageFile(null), null);
});

test('dragHasFiles only accepts file drags', () => {
  assert.equal(dragHasFiles({ types: ['Files'] }), true);
  assert.equal(dragHasFiles({ types: ['text/plain'] }), false);
  assert.equal(dragHasFiles(undefined), false);
});

test('fitWithin scales the longest edge down and never up', () => {
  assert.deepEqual(fitWithin(4000, 3000, 1280), { width: 1280, height: 960 });
  assert.deepEqual(fitWithin(3000, 4000, 1280), { width: 960, height: 1280 });
  assert.deepEqual(fitWithin(300, 200, 1280), { width: 300, height: 200 });
  assert.deepEqual(fitWithin(10000, 1, 100), { width: 100, height: 1 });
});

function harness({ width = 800, height = 600, payloads = ['https://example.com/'], loadError = null, failWith = null } = {}) {
  const calls = { decode: [], canvases: [], drawn: [], closed: 0, loaded: 0 };
  const bitmap = { width, height, close() { calls.closed += 1; } };
  const options = {
    loadBitmap: async (file) => {
      calls.loaded += 1;
      if (loadError) throw loadError;
      return bitmap;
    },
    createCanvas: (w, h) => {
      const canvas = { width: w, height: h };
      canvas.getContext = (type, attrs) => ({
        canvas,
        attrs,
        drawImage: (source, x, y, dw, dh) => calls.drawn.push({ source, x, y, dw, dh }),
      });
      calls.canvases.push(canvas);
      return canvas;
    },
    decode: async (context, onFailure, decodeOptions) => {
      calls.decode.push({ width: context.canvas.width, height: context.canvas.height, decodeOptions,
        willReadFrequently: context.attrs?.willReadFrequently });
      if (failWith) {
        onFailure(failWith);
        return undefined;
      }
      return payloads.shift();
    },
  };
  return { calls, bitmap, options };
}

test('a valid image is drawn whole onto a local canvas and decoded with the still-image timeout', async () => {
  const { calls, bitmap, options } = harness({ width: 4000, height: 3000 });
  assert.equal(await decodeImageFile(png(), options), 'https://example.com/');
  assert.equal(calls.decode.length, 1);
  assert.deepEqual(calls.decode[0], {
    width: IMAGE_SCAN_MAX_EDGE, height: 960,
    decodeOptions: { timeoutMs: IMAGE_DECODE_TIMEOUT_MS }, willReadFrequently: true,
  });
  assert.deepEqual(calls.drawn[0], { source: bitmap, x: 0, y: 0, dw: 1280, dh: 960 }, 'the whole image, not a centre crop');
  assert.equal(calls.closed, 1, 'the decoded bitmap is released');
});

test('a miss retries once at a smaller size before reporting no QR code', async () => {
  const { calls, options } = harness({ width: 2000, height: 1000, payloads: [undefined, 'found on retry'] });
  assert.equal(await decodeImageFile(png(), options), 'found on retry');
  assert.deepEqual(calls.decode.map(({ width, height }) => [width, height]), [[1280, 640], [IMAGE_SCAN_FALLBACK_EDGE, 320]]);

  const miss = harness({ width: 2000, height: 1000, payloads: [undefined, undefined] });
  assert.equal(await decodeImageFile(png(), miss.options), undefined);
  assert.equal(miss.calls.closed, 1);

  const small = harness({ width: 300, height: 300, payloads: [undefined] });
  assert.equal(await decodeImageFile(png(), small.options), undefined);
  assert.equal(small.calls.decode.length, 1, 'a small image is not re-decoded at the same size');
});

test('a decoder failure is reported once and does not retry', async () => {
  const failure = new Error('worker died');
  const seen = [];
  const { calls, options } = harness({ width: 2000, height: 1000, failWith: failure });
  assert.equal(await decodeImageFile(png(), { ...options, onFailure: (error) => seen.push(error) }), undefined);
  assert.deepEqual(seen, [failure]);
  assert.equal(calls.decode.length, 1);
});

test('refused files never reach the image decoder', async () => {
  const { calls, options } = harness();
  await assert.rejects(decodeImageFile({ type: 'application/pdf', size: 10 }, options), /supported image file/);
  await assert.rejects(decodeImageFile(png(MAX_IMAGE_BYTES + 1), options), /smaller than 10 MiB/);
  assert.equal(calls.loaded, 0, 'MIME and size are checked before the browser decodes anything');
});

test('the 40-megapixel cap applies before any canvas or decoder work, and releases the bitmap', async () => {
  const { calls, options } = harness({ width: 8000, height: 5001 });
  await assert.rejects(decodeImageFile(png(), options), new RegExp(`no larger than ${MAX_UPLOAD_PIXELS / 1e6} megapixels`));
  assert.equal(calls.canvases.length, 0);
  assert.equal(calls.decode.length, 0);
  assert.equal(calls.closed, 1);

  const atCap = harness({ width: 8000, height: 5000 });
  assert.equal(await decodeImageFile(png(), atCap.options), 'https://example.com/', 'exactly 40 MP is allowed');
});

test('unreadable images surface a user-facing message', async () => {
  const { options } = harness({ loadError: new DOMException('bad', 'InvalidStateError') });
  await assert.rejects(decodeImageFile(png(), options), /Unable to load the selected image/);
  const empty = harness({ width: 0, height: 0 });
  await assert.rejects(decodeImageFile(png(), empty.options), /Unable to load the selected image/);
});
