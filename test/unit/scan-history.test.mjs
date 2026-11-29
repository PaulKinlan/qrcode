// Opt-in scan history (app/scripts/utils/scan-history.js) and camera track controls
// (app/scripts/components/camera/track-controls.js): pure policy over injected stores/tracks.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_DEDUPE_WINDOW_MS, ScanHistory, createIndexedDbStore, createMemoryStore, createStoragePreference,
} from '../../app/scripts/utils/scan-history.js';
import { parseQrPayload } from '../../app/scripts/utils/qr-payload.js';
import {
  createLatestValueApplier, describeTrackControls, setTorch, setZoom,
} from '../../app/scripts/components/camera/track-controls.js';

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    map,
  };
}

function makeHistory({ enabled = false, limit = 50 } = {}) {
  let now = 1_000_000;
  const storage = memoryStorage(enabled ? { 'qrsnapper:save-scan-history': 'on' } : {});
  const store = createMemoryStore();
  let destroyed = 0;
  const destroy = store.destroy;
  store.destroy = async () => { destroyed += 1; return destroy(); };
  const history = new ScanHistory({ store, preference: createStoragePreference(storage), now: () => now, limit });
  return { history, storage, store, advance: (ms) => { now += ms; }, destroyed: () => destroyed };
}

test('history is off by default and stores nothing until the user opts in', async () => {
  const { history, store } = makeHistory();
  assert.equal(history.enabled, false);
  assert.equal(await history.record(parseQrPayload('https://example.com/')), null);
  assert.deepEqual(await store.getAll(), []);
  assert.deepEqual(await history.list(), []);
});

test('opting in persists the preference and records newest first', async () => {
  const { history, storage, advance } = makeHistory();
  await history.setEnabled(true);
  assert.equal(storage.getItem('qrsnapper:save-scan-history'), 'on');
  await history.record(parseQrPayload('https://example.com/a'));
  advance(1000);
  const wifi = await history.record(parseQrPayload('WIFI:S:Cafe;T:WPA;P:pw;;'));
  assert.equal(wifi.kind, 'wifi');
  assert.equal(wifi.preview, 'Cafe');
  const entries = await history.list();
  assert.deepEqual(entries.map((entry) => entry.raw), ['WIFI:S:Cafe;T:WPA;P:pw;;', 'https://example.com/a']);
  assert.ok(entries.every((entry) => !('image' in entry)), 'entries hold decoded text only');
});

test('a code held in front of the camera is saved once per dedupe window', async () => {
  const { history, advance } = makeHistory({ enabled: true });
  const result = parseQrPayload('https://example.com/held');
  assert.ok(await history.record(result));
  advance(1000);
  assert.equal(await history.record(result), null);
  advance(HISTORY_DEDUPE_WINDOW_MS);
  assert.ok(await history.record(result), 'the same code later is a new scan');
  assert.equal((await history.list()).length, 2);
});

test('history is capped at the newest entries', async () => {
  const { history, advance } = makeHistory({ enabled: true, limit: 3 });
  for (const n of [1, 2, 3, 4, 5]) {
    await history.record(parseQrPayload(`text ${n}`));
    advance(10);
  }
  assert.deepEqual((await history.list()).map((entry) => entry.raw), ['text 5', 'text 4', 'text 3']);
});

test('delete, clear, and turning history off deletes the database', async () => {
  const { history, storage, destroyed } = makeHistory({ enabled: true });
  const first = await history.record(parseQrPayload('one two'));
  await history.record(parseQrPayload('three four'));
  await history.remove(first.id);
  assert.deepEqual((await history.list()).map((entry) => entry.raw), ['three four']);
  await history.clear();
  assert.deepEqual(await history.list(), []);
  await history.record(parseQrPayload('five six'));
  await history.setEnabled(false);
  assert.equal(destroyed(), 1, 'off deletes the store, not just hides it');
  assert.equal(storage.getItem('qrsnapper:save-scan-history'), null);
  assert.deepEqual(await history.list(), []);
});

test('a storage failure reads as "off" instead of breaking scanning', () => {
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() {} };
  const preference = createStoragePreference(throwing);
  assert.equal(preference.get(), false);
  assert.doesNotThrow(() => preference.set(true));
  assert.equal(createStoragePreference(undefined).get(), false);
});

test('the IndexedDB store never opens a database until it is used', async () => {
  let opens = 0;
  const factory = { open() { opens += 1; throw new Error('should not open'); }, deleteDatabase() {} };
  createIndexedDbStore(factory);
  assert.equal(opens, 0);
  await assert.rejects(createIndexedDbStore(undefined).getAll(), /IndexedDB is not available/);
});

test('track controls are offered only when the camera reports them', () => {
  assert.deepEqual(describeTrackControls(null), { torch: false, torchOn: false, zoom: null });
  assert.deepEqual(describeTrackControls({ getCapabilities: () => ({}), getSettings: () => ({}) }),
    { torch: false, torchOn: false, zoom: null });
  const track = {
    getCapabilities: () => ({ torch: true, zoom: { min: 1, max: 8, step: 0.5 } }),
    getSettings: () => ({ torch: true, zoom: 12 }),
  };
  assert.deepEqual(describeTrackControls(track), { torch: true, torchOn: true, zoom: { min: 1, max: 8, step: 0.5, value: 8 } });
  assert.deepEqual(describeTrackControls({ getCapabilities: () => ({ torch: [false, true] }) }).torch, true);
  assert.equal(describeTrackControls({ getCapabilities: () => ({ zoom: { min: 1, max: 1 } }) }).zoom, null,
    'a fixed zoom is not a control');
  assert.equal(describeTrackControls({ getCapabilities() { throw new Error('nope'); } }).torch, false);
});

test('torch and zoom go through applyConstraints, zoom clamped to the range', async () => {
  const applied = [];
  const track = { applyConstraints: async (constraints) => applied.push(constraints) };
  await setTorch(track, 1);
  assert.equal(await setZoom(track, 99, { min: 1, max: 4 }), 4);
  assert.deepEqual(applied, [{ advanced: [{ torch: true }] }, { advanced: [{ zoom: 4 }] }]);
  await assert.rejects(setZoom(track, 'abc', { min: 1, max: 4 }), RangeError);
});

test('rapid zoom input applies sequentially and only the latest pending value', async () => {
  const applied = [];
  let release;
  const apply = (value) => {
    applied.push(value);
    return value === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve();
  };
  const push = createLatestValueApplier(apply);
  const first = push(1);
  push(2);
  push(3);
  release();
  await first;
  assert.deepEqual(applied, [1, 3]);
});
