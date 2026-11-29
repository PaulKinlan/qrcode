/**
 * Opt-in, on-device scan history.
 *
 * Nothing is stored unless the user ticks "Save scan history on this device": while the preference
 * is off no IndexedDB database is opened (or created), and turning it off deletes the database.
 * Entries hold the decoded payload text only - never an image or camera frame - and are rendered
 * back through the same textContent-only result card, so every sink keeps its click-time gate
 * (THREAT_MODEL.md §6, invariant 14).
 */
import { summarizeResult } from './qr-payload.js';

export const HISTORY_LIMIT = 50;
export const HISTORY_PREFERENCE_KEY = 'qrsnapper:save-scan-history';
export const HISTORY_DB_NAME = 'qrsnapper-history';
export const HISTORY_STORE_NAME = 'scans';

/** The camera re-detects a code held in view; only one entry per code within this window. */
export const HISTORY_DEDUPE_WINDOW_MS = 60_000;

/**
 * A boolean preference in Web Storage. Storage can throw (disabled, private mode, quota), and a
 * failure must read as "off" rather than break scanning.
 * @param {Storage | undefined} storage
 * @param {string} [key]
 */
export function createStoragePreference(storage, key = HISTORY_PREFERENCE_KEY) {
  return {
    get() {
      try {
        return storage?.getItem(key) === 'on';
      } catch {
        return false;
      }
    },
    set(enabled) {
      try {
        if (enabled) storage?.setItem(key, 'on');
        else storage?.removeItem(key);
      } catch {
        // Unpersistable: the in-memory toggle state still applies for this page load.
      }
    },
  };
}

const requestToPromise = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/**
 * A minimal IndexedDB-backed store: getAll/add/delete/clear plus destroy (delete the database).
 * The database is opened lazily, on first use, so a disabled history never creates one.
 * @param {IDBFactory | undefined} factory
 */
export function createIndexedDbStore(factory = globalThis.indexedDB, {
  name = HISTORY_DB_NAME,
  storeName = HISTORY_STORE_NAME,
} = {}) {
  let dbPromise = null;

  const open = () => {
    if (!factory) return Promise.reject(new Error('IndexedDB is not available in this browser.'));
    dbPromise ??= new Promise((resolve, reject) => {
      const request = factory.open(name, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: 'id', autoIncrement: true });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('The scan history database is blocked by another tab.'));
    }).catch((error) => {
      dbPromise = null;
      throw error;
    });
    return dbPromise;
  };

  const run = async (mode, operation) => {
    const db = await open();
    const transaction = db.transaction(storeName, mode);
    const result = await requestToPromise(operation(transaction.objectStore(storeName)));
    if (mode === 'readwrite') {
      await new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error ?? new Error('Transaction aborted'));
      });
    }
    return result;
  };

  return {
    getAll: () => run('readonly', (store) => store.getAll()),
    add: (entry) => run('readwrite', (store) => store.add(entry)),
    delete: (id) => run('readwrite', (store) => store.delete(id)),
    clear: () => run('readwrite', (store) => store.clear()),
    async destroy() {
      if (!factory) return;
      if (dbPromise) {
        try {
          (await dbPromise).close();
        } catch {
          // A failed open has nothing to close.
        }
        dbPromise = null;
      }
      await requestToPromise(factory.deleteDatabase(name));
    },
  };
}

/** An in-memory store with the same contract (tests, and browsers without IndexedDB). */
export function createMemoryStore() {
  let entries = [];
  let nextId = 1;
  return {
    async getAll() { return entries.map((entry) => ({ ...entry })); },
    async add(entry) {
      const id = nextId++;
      entries.push({ ...entry, id });
      return id;
    },
    async delete(id) { entries = entries.filter((entry) => entry.id !== id); },
    async clear() { entries = []; },
    async destroy() { entries = []; },
  };
}

/**
 * Scan history policy over a store: opt-in, de-duplicated, newest first, capped.
 */
export class ScanHistory {
  /**
   * @param {{store: ReturnType<typeof createMemoryStore>, preference: ReturnType<typeof createStoragePreference>,
   *   now?: () => number, limit?: number}} options
   */
  constructor({ store, preference, now = () => Date.now(), limit = HISTORY_LIMIT }) {
    this.store = store;
    this.preference = preference;
    this.now = now;
    this.limit = limit;
    this.enabled = preference.get();
  }

  /**
   * Turn saving on or off. Off deletes everything already saved.
   * @param {boolean} enabled
   */
  async setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    this.preference.set(this.enabled);
    if (!this.enabled) await this.store.destroy();
  }

  /**
   * Save a parsed scan result, if saving is enabled.
   * @param {{raw: string, kind: string}} result
   * @returns {Promise<object | null>} the stored entry, or null when nothing was stored
   */
  async record(result) {
    if (!this.enabled || typeof result?.raw !== 'string' || result.raw === '') return null;
    const savedAt = this.now();
    const entries = await this.list();
    const latest = entries[0];
    if (latest && latest.raw === result.raw && savedAt - latest.savedAt < HISTORY_DEDUPE_WINDOW_MS) {
      return null;
    }
    const entry = { raw: result.raw, kind: result.kind ?? 'text', preview: summarizeResult(result), savedAt };
    entry.id = await this.store.add(entry);
    // Keep the newest `limit` entries (the new one included).
    for (const stale of [entry, ...entries].slice(this.limit)) {
      await this.store.delete(stale.id);
    }
    return entry;
  }

  /** Saved entries, newest first. Empty (and no database opened) while disabled. */
  async list() {
    if (!this.enabled) return [];
    const entries = await this.store.getAll();
    return entries.sort((a, b) => (b.savedAt - a.savedAt) || (b.id - a.id));
  }

  async remove(id) {
    if (!this.enabled) return;
    await this.store.delete(id);
  }

  async clear() {
    if (!this.enabled) return;
    await this.store.clear();
  }
}
