// On-device storage (ARCHITECTURE §4.3, §4.6): IndexedDB database `anagnostes`.
//
//   items    keyPath "id"   StoredItem = { id, manifest, manifestUpdated, addedAt, complete, offloaded? }
//            (`offloaded`: the listener removed its downloads; sync leaves it until it is opened)
//   timings  key [id, part] parseTiming output (plain objects + a Float64Array)
//   audio    key [id, part] Blob
//   covers   key id         Blob (the item's cover image; added in version 2)
//   meta     key string     any structured-clonable value ("shelves": the shelves copy, §2.5;
//                           "pronunciations": the pronunciation fixes copy, §2.7; "bookmarks":
//                           the bookmarks copy, §2.8)
//   versions keyPath "id"   StoredVersion = StoredItem of an extra voice version (§2.1) whose id
//                           is its media key `<item id>~<vkey>`, plus { item, variant }
//                           (added in version 3)
//
// Every method that takes an item id also takes a version's media key (voices.js mediaKey):
// items and versions share the timings, audio and covers stores, keyed by that key, and
// getItem/putItem/deleteMedia/deleteParts/deleteItem go to the `versions` store for a version
// key. listItems() lists main versions only; listVersions() the extra ones.
//
// Timings and audio use out-of-line array keys so the values are stored as-is, and one key
// range [id, 0]..[id, Infinity] covers every part of one item (and nothing of another id,
// because array keys compare element by element).
//
// The IndexedDB factory, IDBKeyRange and navigator.storage are injectable so node tests can
// run this exact code against an in-memory fake.

import { isVersionKey, mediaKey } from './voices.js';

// Version 2 adds `covers`, version 3 `versions`. Upgrades only create what is missing, so
// existing data stays.
const DB_VERSION = 3;
// Errors after which a fresh connection usually works: a closed connection, or iOS Safari's
// "Connection to Indexed Database server lost" after the app was suspended.
const RETRYABLE = new Set(['InvalidStateError', 'UnknownError']);

/** @typedef {{id:string, manifest:import('./formats.js').Manifest, manifestUpdated:string, addedAt:string, complete:boolean, offloaded?:boolean}} StoredItem */
/** @typedef {StoredItem & {item:string, variant:string}} StoredVersion */

/** The object store a record lives in: `versions` for a version's media key. */
const recordStore = (key) => (isVersionKey(key) ? 'versions' : 'items');

function requestPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb(idb, name, onLost) {
  return new Promise((resolve, reject) => {
    const req = idb.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' });
      for (const s of ['timings', 'audio', 'meta', 'covers']) {
        if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      }
      if (!db.objectStoreNames.contains('versions')) db.createObjectStore('versions', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab (a newer app version) wants to upgrade: step aside instead of blocking it.
      db.onversionchange = () => {
        db.close();
        onLost(db);
      };
      // The browser closed the connection abnormally (storage cleared, server lost).
      db.onclose = () => onLost(db);
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    // Stays pending until the other connection closes; nothing to do but wait.
    req.onblocked = () => console.warn(`IndexedDB "${name}": upgrade blocked by another tab`);
  });
}

export class Store {
  /** Use openStore(). */
  constructor(name, idb, keyRange, storage, onOutdated) {
    this.name = name;
    this._idb = idb;
    this._range = keyRange;
    this._storage = storage;
    this._onOutdated = onOutdated;
    this._outdated = false;
    this._dbPromise = null;
  }

  _db() {
    if (!this._dbPromise) {
      const p = openDb(this._idb, this.name, (db) => {
        // Only forget the connection that was lost, not a newer one.
        p.then((current) => {
          if (current === db && this._dbPromise === p) this._dbPromise = null;
        });
      });
      this._dbPromise = p;
      p.catch((e) => {
        if (this._dbPromise === p) this._dbPromise = null;
        // A newer app version (another tab, or a fresh service worker) upgraded the database:
        // this code cannot use it. Say so once; every call keeps failing with VersionError
        // until the page is reloaded.
        if (e?.name === 'VersionError' && !this._outdated) {
          this._outdated = true;
          try {
            this._onOutdated?.();
          } catch (err) {
            console.warn(err);
          }
        }
      });
    }
    return this._dbPromise;
  }

  /**
   * Run `fn(tx)` in one transaction; resolves with what `fn`'s returned request (if any)
   * produced, once the transaction has committed. All requests must be issued from `fn` or
   * from request callbacks (IndexedDB transactions do not survive an `await`).
   */
  async _tx(stores, mode, fn, retry = true) {
    const dbPromise = this._db();
    const db = await dbPromise;
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(stores, mode);
        let result;
        tx.oncomplete = () => resolve(result);
        // A failed request's error event bubbles here before the transaction aborts, so
        // tx.error is still null now: the failing request carries the error. A failure at
        // commit (e.g. QuotaExceededError) only fires `abort`, with tx.error set.
        tx.onerror = (ev) => reject(ev?.target?.error ?? tx.error ?? abortError());
        tx.onabort = () => reject(tx.error ?? abortError());
        const req = fn(tx);
        if (req) req.onsuccess = () => (result = req.result);
      });
    } catch (e) {
      if (retry && RETRYABLE.has(e?.name)) {
        // Forget this connection only if nobody has replaced it meanwhile.
        if (this._dbPromise === dbPromise) this._dbPromise = null;
        try {
          db.close();
        } catch {
          // already closed
        }
        return this._tx(stores, mode, fn, false);
      }
      throw e;
    }
  }

  _itemRange(id) {
    return this._range.bound([id, 0], [id, Infinity]);
  }

  // Every version key of an item sorts between `<id>~` and `<id>~\uffff`.
  _versionKeys(id) {
    return this._range.bound(mediaKey(id, ' '), mediaKey(id, '\uffff'));
  }

  _versionMedia(id) {
    return this._range.bound([mediaKey(id, ' '), 0], [mediaKey(id, '\uffff'), Infinity]);
  }

  /** Main versions only. @returns {Promise<StoredItem[]>} */
  listItems() {
    return this._tx('items', 'readonly', (tx) => tx.objectStore('items').getAll());
  }

  /**
   * The extra voice versions on this device, of one item or of all.
   * @param {string} [id]
   * @returns {Promise<StoredVersion[]>}
   */
  listVersions(id) {
    return this._tx('versions', 'readonly', (tx) =>
      id === undefined ? tx.objectStore('versions').getAll() : tx.objectStore('versions').getAll(this._versionKeys(id)),
    );
  }

  /** An item (its id) or a version (its media key). @returns {Promise<StoredItem|StoredVersion|undefined>} */
  getItem(id) {
    const s = recordStore(id);
    return this._tx(s, 'readonly', (tx) => tx.objectStore(s).get(id));
  }

  /** Replaces the record (a version when `item.id` is a version key). @param {StoredItem} item */
  async putItem(item) {
    const s = recordStore(item?.id);
    await this._tx(s, 'readwrite', (tx) => tx.objectStore(s).put(item));
  }

  /** @returns {Promise<import('./formats.js').Timing|undefined>} */
  getTiming(id, part) {
    return this._tx('timings', 'readonly', (tx) => tx.objectStore('timings').get([id, part]));
  }

  async putTiming(id, part, timing) {
    await this._tx('timings', 'readwrite', (tx) => tx.objectStore('timings').put(timing, [id, part]));
  }

  /** @returns {Promise<Blob|undefined>} */
  getAudio(id, part) {
    return this._tx('audio', 'readonly', (tx) => tx.objectStore('audio').get([id, part]));
  }

  async putAudio(id, part, blob) {
    await this._tx('audio', 'readwrite', (tx) => tx.objectStore('audio').put(blob, [id, part]));
  }

  /** Counts instead of reading, so the Blob is never loaded. @returns {Promise<boolean>} */
  async hasAudio(id, part) {
    const n = await this._tx('audio', 'readonly', (tx) => tx.objectStore('audio').count([id, part]));
    return n > 0;
  }

  /** @returns {Promise<Blob|undefined>} the item's cover image */
  getCover(id) {
    return this._tx('covers', 'readonly', (tx) => tx.objectStore('covers').get(id));
  }

  async putCover(id, blob) {
    await this._tx('covers', 'readwrite', (tx) => tx.objectStore('covers').put(blob, id));
  }

  /** Counts instead of reading, so the Blob is never loaded. @returns {Promise<boolean>} */
  async hasCover(id) {
    const n = await this._tx('covers', 'readonly', (tx) => tx.objectStore('covers').count(id));
    return n > 0;
  }

  async deleteCover(id) {
    await this._tx('covers', 'readwrite', (tx) => tx.objectStore('covers').delete(id));
  }

  /**
   * Drop an item's timings and audio; the item stays with `complete = false`. Atomic. The cover
   * stays too, so a cleaned item still looks the same on the shelf.
   */
  async deleteMedia(id) {
    const range = this._itemRange(id);
    const s = recordStore(id);
    await this._tx([s, 'timings', 'audio'], 'readwrite', (tx) => {
      tx.objectStore('timings').delete(range);
      tx.objectStore('audio').delete(range);
      const items = tx.objectStore(s);
      const get = items.get(id);
      get.onsuccess = () => {
        if (get.result) items.put({ ...get.result, complete: false });
      };
    });
  }

  /**
   * Drop the timings and audio of some parts (a reconversion changed them, §2.3); the item stays
   * with `complete = false`. Atomic.
   * @param {string} id
   * @param {number[]} parts
   */
  async deleteParts(id, parts) {
    const s = recordStore(id);
    await this._tx([s, 'timings', 'audio'], 'readwrite', (tx) => {
      for (const part of parts) {
        tx.objectStore('timings').delete([id, part]);
        tx.objectStore('audio').delete([id, part]);
      }
      const items = tx.objectStore(s);
      const get = items.get(id);
      get.onsuccess = () => {
        if (get.result) items.put({ ...get.result, complete: false });
      };
    });
  }

  /**
   * Bytes of this item's stored audio (what removing its downloads frees; timings are small).
   * @returns {Promise<number>}
   */
  async mediaBytes(id) {
    const blobs = await this._tx('audio', 'readonly', (tx) => tx.objectStore('audio').getAll(this._itemRange(id)));
    return (blobs ?? []).reduce((n, b) => n + (Number.isFinite(b?.size) ? b.size : 0), 0);
  }

  /**
   * Remove an item with its media and cover, and every voice version of it; given a version's
   * media key, only that version. Atomic.
   */
  async deleteItem(id) {
    const range = this._itemRange(id);
    if (isVersionKey(id)) {
      await this._tx(['versions', 'timings', 'audio', 'covers'], 'readwrite', (tx) => {
        tx.objectStore('timings').delete(range);
        tx.objectStore('audio').delete(range);
        tx.objectStore('covers').delete(id);
        tx.objectStore('versions').delete(id);
      });
      return;
    }
    await this._tx(['items', 'versions', 'timings', 'audio', 'covers'], 'readwrite', (tx) => {
      for (const r of [range, this._versionMedia(id)]) {
        tx.objectStore('timings').delete(r);
        tx.objectStore('audio').delete(r);
      }
      tx.objectStore('covers').delete(id);
      tx.objectStore('covers').delete(this._versionKeys(id));
      tx.objectStore('versions').delete(this._versionKeys(id));
      tx.objectStore('items').delete(id);
    });
  }

  getMeta(key) {
    return this._tx('meta', 'readonly', (tx) => tx.objectStore('meta').get(key));
  }

  async setMeta(key, value) {
    await this._tx('meta', 'readwrite', (tx) => tx.objectStore('meta').put(value, key));
  }

  /**
   * This device's copy of the shelves (§2.5), kept in `meta` under "shelves".
   * @returns {Promise<import('./shelves.js').ShelvesFile|undefined>}
   */
  getShelves() {
    return this.getMeta('shelves');
  }

  /** @param {import('./shelves.js').ShelvesFile} file */
  putShelves(file) {
    return this.setMeta('shelves', file);
  }

  /**
   * This device's copy of the pronunciation fixes (§2.7), kept in `meta` under "pronunciations".
   * @returns {Promise<import('./pronunciations.js').PronunciationsFile|undefined>}
   */
  getPronunciations() {
    return this.getMeta('pronunciations');
  }

  /** @param {import('./pronunciations.js').PronunciationsFile} file */
  putPronunciations(file) {
    return this.setMeta('pronunciations', file);
  }

  /**
   * This device's copy of the bookmarks (§2.8), kept in `meta` under "bookmarks".
   * @returns {Promise<import('./bookmarks.js').BookmarksFile|undefined>}
   */
  getBookmarks() {
    return this.getMeta('bookmarks');
  }

  /** @param {import('./bookmarks.js').BookmarksFile} file */
  putBookmarks(file) {
    return this.setMeta('bookmarks', file);
  }

  /** @returns {Promise<{usage:number, quota:number}|null>} */
  async estimate() {
    if (typeof this._storage?.estimate !== 'function') return null;
    try {
      const { usage = 0, quota = 0 } = await this._storage.estimate();
      return { usage, quota };
    } catch {
      return null;
    }
  }

  /** Ask the browser not to evict our data. @returns {Promise<boolean>} */
  async persist() {
    if (typeof this._storage?.persist !== 'function') return false;
    try {
      return Boolean(await this._storage.persist());
    } catch {
      return false;
    }
  }

  /** Close the connection (tests, or before deleting the database). */
  async close() {
    const p = this._dbPromise;
    this._dbPromise = null;
    if (p) (await p.catch(() => null))?.close();
  }
}

function abortError() {
  const e = new Error('transaction aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * Open (creating or upgrading if needed) the on-device store.
 * @param {string} [name]
 * @param {{indexedDB?: IDBFactory, IDBKeyRange?: typeof IDBKeyRange, storage?: StorageManager,
 *   onOutdated?: () => void}} [env]
 *   indexedDB, IDBKeyRange and storage are injectable for tests (default: the browser globals);
 *   `onOutdated` is called once when the database turns out to be newer than this code (a newer
 *   app version upgraded it), so the page can ask for a reload.
 * @returns {Promise<Store>}
 */
export async function openStore(name = 'anagnostes', env = {}) {
  const idb = env.indexedDB ?? globalThis.indexedDB;
  const keyRange = env.IDBKeyRange ?? globalThis.IDBKeyRange;
  const storage = 'storage' in env ? env.storage : globalThis.navigator?.storage;
  if (!idb || !keyRange) throw new Error('IndexedDB is not available in this browser');
  const store = new Store(name, idb, keyRange, storage, env.onOutdated);
  await store._db(); // fail early (private mode, blocked storage) rather than on first use
  return store;
}
