/**
 * Camera track controls (torch and zoom) as plain, testable functions.
 *
 * Both are optional MediaStreamTrack capabilities: they are only offered when the active track
 * reports them through getCapabilities(), and every apply goes through applyConstraints() so a
 * device that refuses a value fails visibly instead of silently.
 */

const call = (target, method) => {
  try {
    return typeof target?.[method] === 'function' ? target[method]() ?? {} : {};
  } catch {
    return {};
  }
};

/**
 * Describe which controls the active video track supports.
 * @param {MediaStreamTrack | null | undefined} track
 * @returns {{torch: boolean, torchOn: boolean,
 *   zoom: {min: number, max: number, step: number, value: number} | null}}
 */
export function describeTrackControls(track) {
  const capabilities = call(track, 'getCapabilities');
  const settings = call(track, 'getSettings');
  const torchCapability = capabilities.torch;
  const torch = torchCapability === true || (Array.isArray(torchCapability) && torchCapability.includes(true));

  let zoom = null;
  const range = capabilities.zoom;
  if (range && Number.isFinite(range.min) && Number.isFinite(range.max) && range.max > range.min) {
    const step = Number.isFinite(range.step) && range.step > 0 ? range.step : (range.max - range.min) / 100;
    const current = Number.isFinite(settings.zoom) ? settings.zoom : range.min;
    zoom = { min: range.min, max: range.max, step, value: clamp(current, range.min, range.max) };
  }

  return { torch, torchOn: torch && settings.torch === true, zoom };
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Turn the torch on or off.
 * @param {MediaStreamTrack} track
 * @param {boolean} on
 */
export async function setTorch(track, on) {
  await track.applyConstraints({ advanced: [{ torch: Boolean(on) }] });
}

/**
 * Apply a zoom level, clamped to the track's range.
 * @param {MediaStreamTrack} track
 * @param {number} value
 * @param {{min: number, max: number}} range
 * @returns {Promise<number>} the value applied
 */
export async function setZoom(track, value, range) {
  const zoom = clamp(Number(value), range.min, range.max);
  if (!Number.isFinite(zoom)) throw new RangeError('Zoom level must be a number');
  await track.applyConstraints({ advanced: [{ zoom }] });
  return zoom;
}

/**
 * Coalesce rapid slider input into sequential applies: while one applyConstraints() is in
 * flight, only the latest requested value is kept and applied next.
 * @param {(value: number) => Promise<unknown>} apply
 * @param {(error: unknown) => void} [onError]
 */
export function createLatestValueApplier(apply, onError = () => {}) {
  let pending = null;
  let running = false;
  const pump = async () => {
    running = true;
    while (pending !== null) {
      const value = pending;
      pending = null;
      try {
        await apply(value);
      } catch (error) {
        onError(error);
      }
    }
    running = false;
  };
  return (value) => {
    pending = value;
    if (!running) return pump();
    return undefined;
  };
}
