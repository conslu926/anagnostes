// store.js runs here against a small in-memory IndexedDB fake that implements just what the
// store uses, with the rules that usually bite: array-key ordering, key ranges, transactions
// that go inactive across an await, readonly enforcement, rollback on abort, versionchange.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../js/store.js';
import { parseManifest, parseTiming } from '../js/formats.js';
import { syncLibrary, cleanup, ensureMedia } from '../js/sync.js';
import { rawManifest, rawTiming } from './helpers.js';

// ---------------------------------------------------------------- fake IndexedDB

class FakeDOMException extends Error {
  constructor(name, message = name) {
    super(message);
    this.name = name;
  }
}

function keyType(k) {
  if (typeof k === 'number' && !Number.isNaN(k)) return 1;
  if (typeof k === 'string') return 3;
  if (Array.isArray(k)) {
    k.forEach(keyType);
    return 4;
  }
  throw new FakeDOMException('DataError', `invalid key ${String(k)}`);
}

/** IndexedDB key order: numbers < strings < arrays; arrays element by element. */
function cmp(a, b) {
  const ta = keyType(a);
  const tb = keyType(b);
  if (ta !== tb) return ta - tb;
  if (ta === 4) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = cmp(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

class FakeKeyRange {
  constructor(lower, upper, lowerOpen, upperOpen) {
    Object.assign(this, { lower, upper, lowerOpen, upperOpen });
  }
  static bound(lower, upper, lowerOpen = false, upperOpen = false) {
    if (cmp(lower, upper) > 0) throw new FakeDOMException('DataError', 'lower > upper');
    return new FakeKeyRange(lower, upper, lowerOpen, upperOpen);
  }
  static only(k) {
    return FakeKeyRange.bound(k, k);
  }
  includes(k) {
    const lo = cmp(k, this.lower);
    const hi = cmp(k, this.upper);
    return (this.lowerOpen ? lo > 0 : lo >= 0) && (this.upperOpen ? hi < 0 : hi <= 0);
  }
}

function matcher(q) {
  if (q === undefined) return () => true;
  if (q instanceof FakeKeyRange) return (k) => q.includes(k);
  keyType(q);
  return (k) => cmp(k, q) === 0;
}

class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
  }
}

class FakeObjectStore {
  constructor(tx, info) {
    this.tx = tx;
    this.info = info;
  }
  _sorted(m) {
    return this.info.records.filter((r) => m(r.key)).sort((a, b) => cmp(a.key, b.key));
  }
  // Like the browser, invalid keys and ranges throw DataError synchronously from the call;
  // only failures while executing (constraints, quota, I/O) arrive later as request errors.
  get(q) {
    this.tx._check(false);
    const m = matcher(q);
    this.info.reads++;
    return this.tx._request(this.info, false, () => {
      const r = this._sorted(m)[0];
      return r ? structuredClone(r.value) : undefined;
    });
  }
  getAll(q) {
    this.tx._check(false);
    const m = matcher(q);
    this.info.reads++;
    return this.tx._request(this.info, false, () => this._sorted(m).map((r) => structuredClone(r.value)));
  }
  count(q) {
    this.tx._check(false);
    const m = matcher(q);
    return this.tx._request(this.info, false, () => this._sorted(m).length);
  }
  _key(value, key) {
    const kp = this.info.keyPath;
    if (kp && key !== undefined) throw new FakeDOMException('DataError', 'key given with keyPath');
    const k = kp ? value?.[kp] : key;
    keyType(k);
    return k;
  }
  _write(value, key, overwrite) {
    this.tx._check(true);
    const k = this._key(value, key);
    const clone = structuredClone(value);
    return this.tx._request(this.info, true, () => {
      const recs = this.info.records;
      const i = recs.findIndex((r) => cmp(r.key, k) === 0);
      if (i >= 0 && !overwrite) throw new FakeDOMException('ConstraintError', 'key already exists');
      const rec = { key: structuredClone(k), value: clone };
      if (i >= 0) recs[i] = rec;
      else recs.push(rec);
      this.tx.wrote = true;
      return k;
    });
  }
  put(value, key) {
    return this._write(value, key, true);
  }
  add(value, key) {
    return this._write(value, key, false);
  }
  delete(q) {
    this.tx._check(true);
    const m = matcher(q);
    return this.tx._request(this.info, true, () => {
      this.info.records = this.info.records.filter((r) => !m(r.key));
      this.tx.wrote = true;
    });
  }
}

class FakeTransaction {
  constructor(db, names, mode) {
    this.db = db;
    this.names = names;
    this.mode = mode;
    this.active = true;
    this.done = false;
    this.pending = 0;
    this.wrote = false;
    this.error = null;
    this.oncomplete = this.onerror = this.onabort = null;
    // Rollback copy for abort.
    this.snapshot = names.map((n) => [n, [...db.info.stores.get(n).records]]);
    db.factory.log.push({ stores: [...names].sort(), mode });
    // Like the browser: once the creating task's microtasks run, the transaction is inactive.
    Promise.resolve().then(() => (this.active = false));
    this._scheduleCommit();
  }
  objectStore(name) {
    if (!this.names.includes(name)) throw new FakeDOMException('NotFoundError', name);
    return new FakeObjectStore(this, this.db.info.stores.get(name));
  }
  _check(write) {
    if (this.done || !this.active) throw new FakeDOMException('TransactionInactiveError');
    if (write && this.mode !== 'readwrite') throw new FakeDOMException('ReadOnlyError');
  }
  _request(info, write, fn) {
    this._check(write);
    const req = new FakeRequest();
    this.pending++;
    queueMicrotask(() => {
      if (this.done) return;
      this.active = true;
      let ok = true;
      try {
        const injected = this.db.factory._takeFailure(info.name);
        if (injected) throw injected;
        req.result = fn();
      } catch (e) {
        ok = false;
        req.error = e;
      }
      try {
        if (ok) {
          req.onsuccess?.({ type: 'success', target: req });
        } else {
          // The error event bubbles from the request to the transaction; tx.error is only
          // set afterwards, when the (unprevented) error aborts the transaction.
          const ev = { type: 'error', target: req };
          req.onerror?.(ev);
          this.onerror?.(ev);
          this._abort(req.error);
        }
      } finally {
        this.active = false;
        this.pending--;
        this._scheduleCommit();
      }
    });
    return req;
  }
  _scheduleCommit() {
    setImmediate(() => {
      if (this.done || this.pending > 0) return;
      if (this.wrote && this.db.factory.quotaOnCommit) {
        // Chromium reports a full disk this way: no request error, the commit aborts.
        this.db.factory.quotaOnCommit = false;
        this._abort(new FakeDOMException('QuotaExceededError', 'quota exceeded'));
        return;
      }
      this.done = true;
      this.oncomplete?.();
    });
  }
  _abort(e) {
    if (this.done) return;
    this.done = true;
    for (const [n, recs] of this.snapshot) this.db.info.stores.get(n).records = recs;
    this.error = e;
    this.onabort?.({ type: 'abort', target: this });
  }
}

class FakeDB {
  constructor(factory, info) {
    this.factory = factory;
    this.info = info;
    this.closed = false;
    this.upgrading = false;
    this.onversionchange = this.onclose = null;
    const stores = info.stores;
    this.objectStoreNames = { contains: (n) => stores.has(n) };
  }
  createObjectStore(name, { keyPath } = {}) {
    if (!this.upgrading) throw new FakeDOMException('InvalidStateError', 'not in upgrade');
    this.info.stores.set(name, { name, keyPath, records: [], reads: 0 });
  }
  transaction(names, mode = 'readonly') {
    if (this.closed) throw new FakeDOMException('InvalidStateError', 'connection is closed');
    const list = Array.isArray(names) ? names : [names];
    for (const n of list) if (!this.info.stores.has(n)) throw new FakeDOMException('NotFoundError', n);
    return new FakeTransaction(this, list, mode);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.info.connections.delete(this);
    this.factory._resume();
  }
  /** Test hook: the browser drops the connection (fires `close`, unlike close()). */
  lose() {
    this.close();
    this.onclose?.();
  }
}

class FakeIDBFactory {
  constructor() {
    this.dbs = new Map();
    this.waiting = [];
    this.log = [];
    this.blockedCount = 0;
    this.failures = []; // test hook: [{store, error}] fails the next request on that store
    this.quotaOnCommit = false; // test hook: the next writing commit aborts with QuotaExceededError
  }
  _takeFailure(store) {
    const i = this.failures.findIndex((f) => f.store === store);
    return i < 0 ? null : this.failures.splice(i, 1)[0].error;
  }
  open(name, version = 1) {
    const req = new FakeRequest();
    req.onupgradeneeded = req.onblocked = null;
    setImmediate(() => this._open(req, name, version));
    return req;
  }
  _open(req, name, version) {
    let info = this.dbs.get(name);
    if (info && version < info.version) {
      req.error = new FakeDOMException('VersionError');
      req.onerror?.();
      return;
    }
    if (info && version > info.version && info.connections.size > 0) {
      for (const c of [...info.connections]) c.onversionchange?.({ oldVersion: info.version, newVersion: version });
      if (info.connections.size > 0) {
        this.blockedCount++;
        req.onblocked?.();
        this.waiting.push(() => this._open(req, name, version));
        return;
      }
    }
    if (!info) {
      info = { version: 0, stores: new Map(), connections: new Set() };
      this.dbs.set(name, info);
    }
    const db = new FakeDB(this, info);
    info.connections.add(db);
    req.result = db;
    if (version > info.version) {
      const oldVersion = info.version;
      db.upgrading = true;
      req.onupgradeneeded?.({ oldVersion, newVersion: version });
      db.upgrading = false;
      info.version = version;
    }
    req.onsuccess?.();
  }
  _resume() {
    const w = this.waiting;
    this.waiting = [];
    for (const f of w) f();
  }
}

function env(over = {}) {
  return { indexedDB: new FakeIDBFactory(), IDBKeyRange: FakeKeyRange, storage: undefined, ...over };
}

// ---------------------------------------------------------------- helpers

const manifest = (over) => parseManifest(rawManifest(over));
const item = (id, over = {}) => ({
  id,
  manifest: manifest({ id }),
  manifestUpdated: 'v1',
  addedAt: '2026-12-01T00:00:00.000Z',
  complete: true,
  ...over,
});

// ---------------------------------------------------------------- tests

test('creates the six object stores at version 3', async () => {
  const e = env();
  await openStore('anagnostes', e);
  const info = e.indexedDB.dbs.get('anagnostes');
  assert.equal(info.version, 3);
  assert.deepEqual([...info.stores.keys()].sort(), ['audio', 'covers', 'items', 'meta', 'timings', 'versions']);
  assert.equal(info.stores.get('items').keyPath, 'id');
  assert.equal(info.stores.get('versions').keyPath, 'id');
});

test('upgrading a version 1 database adds covers and keeps every record', async () => {
  const e = env();
  // A version 1 database as the previous app version made it.
  await new Promise((resolve, reject) => {
    const req = e.indexedDB.open('anagnostes', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('items', { keyPath: 'id' });
      for (const n of ['timings', 'audio', 'meta']) db.createObjectStore(n);
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(['items', 'audio', 'meta'], 'readwrite');
      tx.objectStore('items').put(item('a'));
      tx.objectStore('audio').put(new Blob(['x']), ['a', 1]);
      tx.objectStore('meta').put('kept', 'k');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
  const store = await openStore('anagnostes', e);
  const info = e.indexedDB.dbs.get('anagnostes');
  assert.equal(info.version, 3);
  assert.ok(info.stores.has('covers'));
  assert.ok(info.stores.has('versions'));
  assert.equal((await store.getItem('a')).id, 'a');
  assert.equal(await store.hasAudio('a', 1), true);
  assert.equal(await store.getMeta('k'), 'kept');
  assert.equal(await store.getCover('a'), undefined);
  await store.putCover('a', new Blob(['jpeg']));
  assert.equal(await (await store.getCover('a')).text(), 'jpeg');
});

test('covers: put, get, has, delete; kept by deleteMedia, removed by deleteItem', async () => {
  const store = await openStore('t', env());
  await store.putItem(item('a'));
  await store.putItem(item('b'));
  assert.equal(await store.hasCover('a'), false);
  await store.putCover('a', new Blob(['cover-a']));
  await store.putCover('b', new Blob(['cover-b']));
  assert.equal(await store.hasCover('a'), true);
  assert.equal(await (await store.getCover('a')).text(), 'cover-a');
  await store.putAudio('a', 1, new Blob(['x']));
  await store.deleteMedia('a');
  assert.equal(await store.hasAudio('a', 1), false);
  assert.equal(await (await store.getCover('a')).text(), 'cover-a', 'a cleaned item keeps its cover');
  await store.deleteItem('a');
  assert.equal(await store.getCover('a'), undefined);
  assert.equal(await store.hasCover('b'), true, 'other items untouched');
  await store.deleteCover('b');
  assert.equal(await store.hasCover('b'), false);
});

test('items: put, get, list; records are copies; put replaces', async () => {
  const store = await openStore('t', env());
  assert.equal(await store.getItem('a'), undefined);
  assert.deepEqual(await store.listItems(), []);
  const a = item('a');
  await store.putItem(a);
  await store.putItem(item('b'));
  const got = await store.getItem('a');
  assert.deepEqual(got, a);
  got.complete = false;
  assert.equal((await store.getItem('a')).complete, true, 'stored copy is not shared');
  await store.putItem({ ...a, complete: false, manifestUpdated: 'v2' });
  assert.deepEqual((await store.listItems()).map((x) => [x.id, x.complete, x.manifestUpdated]), [
    ['a', false, 'v2'],
    ['b', true, 'v1'],
  ]);
});

test('timings keep their Float64Array; audio Blobs round-trip', async () => {
  const store = await openStore('t', env());
  const timing = parseTiming(rawTiming(4));
  await store.putTiming('a', 1, timing);
  const back = await store.getTiming('a', 1);
  assert.ok(back.starts instanceof Float64Array);
  assert.deepEqual([...back.starts], [0, 10, 20, 30]);
  assert.equal(back.sentences[3].text, 'Sentence 3.');
  assert.equal(await store.getTiming('a', 2), undefined);

  await store.putAudio('a', 1, new Blob(['mp3 bytes'], { type: 'audio/mpeg' }));
  const blob = await store.getAudio('a', 1);
  assert.equal(blob.type, 'audio/mpeg');
  assert.equal(await blob.text(), 'mp3 bytes');
  assert.equal(await store.getAudio('a', 2), undefined);
});

test('hasAudio answers without reading the blob', async () => {
  const e = env();
  const store = await openStore('t', e);
  await store.putAudio('a', 1, new Blob(['x']));
  const audio = e.indexedDB.dbs.get('t').stores.get('audio');
  const reads = audio.reads;
  assert.equal(await store.hasAudio('a', 1), true);
  assert.equal(await store.hasAudio('a', 2), false);
  assert.equal(await store.hasAudio('b', 1), false);
  assert.equal(audio.reads, reads, 'no get/getAll on the audio store');
});

test('deleteMedia drops every part of that item only, keeps it with complete = false', async () => {
  const e = env();
  const store = await openStore('t', e);
  // Ids that share a prefix or sort next to "book" must survive.
  const ids = ['book', 'book-2', 'boo', 'book/1', 'bookz'];
  for (const id of ids) {
    await store.putItem(item(id));
    for (const part of [1, 2, 1000]) {
      await store.putTiming(id, part, parseTiming(rawTiming(1)));
      await store.putAudio(id, part, new Blob([`${id}/${part}`]));
    }
  }
  e.indexedDB.log.length = 0;
  await store.deleteMedia('book');
  assert.deepEqual(e.indexedDB.log, [{ stores: ['audio', 'items', 'timings'], mode: 'readwrite' }], 'one transaction');
  for (const part of [1, 2, 1000]) {
    assert.equal(await store.hasAudio('book', part), false);
    assert.equal(await store.getTiming('book', part), undefined);
  }
  const kept = await store.getItem('book');
  assert.equal(kept.complete, false);
  assert.equal(kept.manifest.title, 'A Book', 'manifest kept');
  for (const id of ids.slice(1)) {
    assert.equal((await store.getItem(id)).complete, true, id);
    for (const part of [1, 2, 1000]) {
      assert.equal(await store.hasAudio(id, part), true, `${id}/${part}`);
      assert.ok(await store.getTiming(id, part), `${id}/${part}`);
    }
  }
  await store.deleteMedia('nothing-here'); // no item: no error, nothing created
  assert.equal(await store.getItem('nothing-here'), undefined);
});

test('deleteItem removes the item and its media', async () => {
  const store = await openStore('t', env());
  await store.putItem(item('a'));
  await store.putItem(item('b'));
  await store.putTiming('a', 1, parseTiming(rawTiming(1)));
  await store.putAudio('a', 1, new Blob(['x']));
  await store.putAudio('b', 1, new Blob(['y']));
  await store.deleteItem('a');
  assert.equal(await store.getItem('a'), undefined);
  assert.equal(await store.hasAudio('a', 1), false);
  assert.equal(await store.getTiming('a', 1), undefined);
  assert.equal(await store.hasAudio('b', 1), true);
  assert.deepEqual((await store.listItems()).map((x) => x.id), ['b']);
});

test('meta: get and set any clonable value', async () => {
  const store = await openStore('t', env());
  assert.equal(await store.getMeta('lastSync'), undefined);
  await store.setMeta('lastSync', '2026-12-02T10:00:00Z');
  await store.setMeta('seen', { 'a-1': '2026-12-01' });
  assert.equal(await store.getMeta('lastSync'), '2026-12-02T10:00:00Z');
  assert.deepEqual(await store.getMeta('seen'), { 'a-1': '2026-12-01' });
});

test('data survives reopening', async () => {
  const e = env();
  const s1 = await openStore('t', e);
  await s1.putItem(item('a'));
  await s1.putAudio('a', 1, new Blob(['x']));
  await s1.close();
  const s2 = await openStore('t', e);
  assert.equal((await s2.getItem('a')).id, 'a');
  assert.equal(await s2.hasAudio('a', 1), true);
});

test('an invalid key is rejected with DataError (thrown synchronously by put)', async () => {
  const store = await openStore('t', env());
  await store.putItem(item('a'));
  await assert.rejects(store.putItem({ notAnId: true }), { name: 'DataError' });
  await assert.rejects(store.putAudio('a', NaN, new Blob(['x'])), { name: 'DataError' });
  assert.deepEqual((await store.listItems()).map((x) => x.id), ['a']);
});

test('an asynchronous request failure rejects with the request error and rolls back', async () => {
  const store = await openStore('t', env());
  await store.putItem(item('a'));
  // add() of an existing key fails while executing (ConstraintError), after a put in the
  // same transaction; at that moment tx.error is still null.
  await assert.rejects(
    store._tx('items', 'readwrite', (tx) => {
      tx.objectStore('items').put(item('b'));
      return tx.objectStore('items').add(item('a'));
    }),
    { name: 'ConstraintError' },
  );
  assert.deepEqual((await store.listItems()).map((x) => x.id), ['a'], 'the put of b was rolled back');
});

test('QuotaExceededError surfaces by name, as a request error or a commit abort', async () => {
  const e = env();
  const store = await openStore('t', e);
  e.indexedDB.failures.push({ store: 'audio', error: new FakeDOMException('QuotaExceededError') });
  await assert.rejects(store.putAudio('a', 1, new Blob(['x'])), { name: 'QuotaExceededError' });
  e.indexedDB.quotaOnCommit = true;
  await assert.rejects(store.putAudio('a', 1, new Blob(['x'])), { name: 'QuotaExceededError' });
  assert.equal(await store.hasAudio('a', 1), false, 'nothing stored');
  await store.putAudio('a', 1, new Blob(['x']));
  assert.equal(await store.hasAudio('a', 1), true, 'the store still works afterwards');
});

test('an UnknownError request failure (iOS "connection lost") is retried once on a new connection', async () => {
  const e = env();
  const store = await openStore('t', e);
  await store.putItem(item('a'));
  const info = e.indexedDB.dbs.get('t');
  const first = [...info.connections][0];
  e.indexedDB.failures.push({ store: 'items', error: new FakeDOMException('UnknownError') });
  assert.equal((await store.getItem('a')).id, 'a');
  assert.ok(first.closed, 'old connection closed');
  assert.equal(info.connections.size, 1);
  // Twice in a row: the retry is single, so the second failure surfaces by name.
  e.indexedDB.failures.push({ store: 'items', error: new FakeDOMException('UnknownError') });
  e.indexedDB.failures.push({ store: 'items', error: new FakeDOMException('UnknownError') });
  await assert.rejects(store.getItem('a'), { name: 'UnknownError' });
});

test('a newer version in another tab is not blocked: the store closes on versionchange', async () => {
  let outdated = 0;
  const e = env({ onOutdated: () => outdated++ });
  const store = await openStore('t', e);
  await store.putItem(item('a'));
  const req = e.indexedDB.open('t', 4);
  await new Promise((resolve, reject) => {
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
  });
  assert.equal(e.indexedDB.blockedCount, 0);
  // This (old) code cannot open a newer database: it fails instead of hanging, and says once
  // that the page needs a reload.
  await assert.rejects(store.getItem('a'), { name: 'VersionError' });
  await assert.rejects(store.getItem('a'), { name: 'VersionError' });
  assert.equal(outdated, 1);
});

test('opening a database a newer app version made reports onOutdated', async () => {
  const e = env();
  await new Promise((resolve) => {
    const req = e.indexedDB.open('t', 9);
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
  });
  let outdated = 0;
  await assert.rejects(openStore('t', { ...e, onOutdated: () => outdated++ }), { name: 'VersionError' });
  assert.equal(outdated, 1);
});

test('a lost or closed connection is reopened transparently', async () => {
  const e = env();
  const store = await openStore('t', e);
  await store.putItem(item('a'));
  const info = e.indexedDB.dbs.get('t');
  [...info.connections][0].lose(); // browser-initiated close
  assert.equal((await store.getItem('a')).id, 'a');
  [...info.connections][0].close(); // closed without notice: transaction() throws InvalidStateError
  assert.equal((await store.getItem('a')).id, 'a');
  assert.equal(info.connections.size, 1);
});

test('estimate and persist use navigator.storage when present', async () => {
  const none = await openStore('t', env());
  assert.equal(await none.estimate(), null);
  assert.equal(await none.persist(), false);
  const storage = { estimate: async () => ({ usage: 1200, quota: 50000, usageDetails: {} }), persist: async () => true };
  const some = await openStore('t', env({ storage }));
  assert.deepEqual(await some.estimate(), { usage: 1200, quota: 50000 });
  assert.equal(await some.persist(), true);
  const broken = { estimate: async () => { throw new Error('no'); }, persist: async () => { throw new Error('no'); } };
  const b = await openStore('t', env({ storage: broken }));
  assert.equal(await b.estimate(), null);
  assert.equal(await b.persist(), false);
});

test('openStore fails clearly without IndexedDB', async () => {
  await assert.rejects(openStore('t', { indexedDB: null, IDBKeyRange: null }), /not available/);
});

// The same scenarios sync.test.js runs against its MemoryStore, now against the real store.
class FakeSource {
  constructor() {
    this.list = [{ id: 'book-12345678', manifestUpdated: 'v1' }];
    this.manifests = { 'book-12345678': rawManifest() };
    this.calls = [];
  }
  async listItems() {
    return this.list;
  }
  async getManifest(id) {
    this.calls.push(`manifest ${id}`);
    return parseManifest(this.manifests[id]);
  }
  async getTiming(id, part) {
    this.calls.push(`timing ${part}`);
    return parseTiming(rawTiming(3));
  }
  async getAudio(id, part) {
    this.calls.push(`audio ${part}`);
    return new Blob([`audio-${part}`]);
  }
}

test('sync.js against the real store: download, reconversion, cleanup, re-download', async () => {
  const src = new FakeSource();
  const store = await openStore('t', env());
  const id = 'book-12345678';
  await syncLibrary(src, store, { now: new Date('2026-12-01T00:00:00Z') });
  assert.deepEqual(src.calls, [`manifest ${id}`, 'timing 1', 'timing 2', 'audio 1', 'audio 2']);
  const stored = await store.getItem(id);
  assert.equal(stored.complete, true);
  assert.equal(stored.addedAt, '2026-12-01T00:00:00.000Z');

  src.list = [{ id, manifestUpdated: 'v2' }];
  src.manifests[id] = rawManifest({ converted: '2026-12-02T00:00:00Z' });
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [`manifest ${id}`, 'timing 1', 'timing 2', 'audio 1', 'audio 2']);
  assert.equal((await store.getItem(id)).addedAt, '2026-12-01T00:00:00.000Z', 'addedAt kept');

  const progress = { version: 1, items: { [id]: { part: 2, sentence: 0, offset: 0, speed: 1, finishedAt: '2026-12-10T00:00:00Z', updated: '2026-12-10T00:00:00Z', device: 'x' } } };
  const now = new Date('2026-12-20T00:00:00Z');
  assert.deepEqual(await cleanup(store, progress, now), [id]);
  assert.equal(await store.hasAudio(id, 1), false);
  assert.equal(await store.getTiming(id, 2), undefined);
  assert.equal((await store.getItem(id)).complete, false);
  assert.deepEqual(await cleanup(store, progress, now), [], 'nothing left to clean');

  src.calls = [];
  await syncLibrary(src, store, { progress, now });
  assert.deepEqual(src.calls, [], 'stale finished items are not re-downloaded by sync');
  await ensureMedia(src, store, id);
  assert.deepEqual(src.calls, ['timing 1', 'timing 2', 'audio 1', 'audio 2']);
  assert.equal(await (await store.getAudio(id, 2)).text(), 'audio-2');
  assert.equal((await store.getItem(id)).complete, true);
});

test('shelves: kept in meta under "shelves"', async () => {
  const store = await openStore('t', env());
  assert.equal(await store.getShelves(), undefined);
  const file = { version: 1, shelves: { 's-00000001': { name: 'Mine', order: 1, updated: '2026-12-03T02:00:00Z', deleted: false } }, members: {} };
  await store.putShelves(file);
  assert.deepEqual(await store.getShelves(), file);
  assert.deepEqual(await store.getMeta('shelves'), file);
});

test('deleteParts drops only those parts of that item, in one transaction, and clears complete', async () => {
  const e = env();
  const store = await openStore('t', e);
  for (const id of ['book', 'book-2']) {
    await store.putItem(item(id));
    for (const part of [1, 2, 3]) {
      await store.putTiming(id, part, parseTiming(rawTiming(1)));
      await store.putAudio(id, part, new Blob([`${id}/${part}`]));
    }
  }
  e.indexedDB.log.length = 0;
  await store.deleteParts('book', [2, 3]);
  assert.deepEqual(e.indexedDB.log, [{ stores: ['audio', 'items', 'timings'], mode: 'readwrite' }], 'one transaction');
  assert.equal(await store.hasAudio('book', 1), true);
  assert.ok(await store.getTiming('book', 1));
  for (const part of [2, 3]) {
    assert.equal(await store.hasAudio('book', part), false);
    assert.equal(await store.getTiming('book', part), undefined);
  }
  assert.equal((await store.getItem('book')).complete, false);
  assert.equal(await store.hasAudio('book-2', 2), true, 'another item untouched');
  assert.equal((await store.getItem('book-2')).complete, true);
});

test('mediaBytes sums the stored audio of that item only', async () => {
  const store = await openStore('t', env());
  await store.putItem(item('a'));
  await store.putAudio('a', 1, new Blob(['12345']));
  await store.putAudio('a', 2, new Blob(['123']));
  await store.putAudio('a-2', 1, new Blob(['1234567890']));
  assert.equal(await store.mediaBytes('a'), 8);
  assert.equal(await store.mediaBytes('none'), 0);
});

test('pronunciations: this device copy in meta', async () => {
  const store = await openStore('t', env());
  assert.equal(await store.getPronunciations(), undefined);
  const file = { version: 1, entries: { 'en:Mustang': { say: 'mustang', updated: '2026-12-08T00:00:00.000Z', deleted: false } } };
  await store.putPronunciations(file);
  assert.deepEqual(await store.getPronunciations(), file);
  assert.deepEqual(await store.getMeta('pronunciations'), file);
});

// ---------------------------------------------------------------- voice versions and bookmarks

test('upgrading a version 2 database adds versions and keeps every record', async () => {
  const e = env();
  await new Promise((resolve, reject) => {
    const req = e.indexedDB.open('anagnostes', 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('items', { keyPath: 'id' });
      for (const n of ['timings', 'audio', 'meta', 'covers']) db.createObjectStore(n);
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(['items', 'audio', 'meta', 'covers'], 'readwrite');
      tx.objectStore('items').put(item('a'));
      tx.objectStore('audio').put(new Blob(['x']), ['a', 1]);
      tx.objectStore('covers').put(new Blob(['c']), 'a');
      tx.objectStore('meta').put('kept', 'k');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
  const store = await openStore('anagnostes', e);
  assert.equal(e.indexedDB.dbs.get('anagnostes').version, 3);
  assert.equal((await store.getItem('a')).id, 'a');
  assert.equal(await store.hasAudio('a', 1), true);
  assert.equal(await (await store.getCover('a')).text(), 'c');
  assert.equal(await store.getMeta('k'), 'kept');
  assert.deepEqual(await store.listVersions(), []);
});

test('versions: own records by media key, own media; listItems shows main versions only', async () => {
  const store = await openStore('t', env());
  await store.putItem(item('a'));
  await store.putItem(item('ab'));
  const v = { ...item('a~simple-x'), item: 'a', variant: 'simple-x' };
  await store.putItem(v);
  await store.putItem({ ...item('ab~simple-y'), item: 'ab', variant: 'simple-y' });
  assert.deepEqual((await store.listItems()).map((i) => i.id).sort(), ['a', 'ab']);
  assert.deepEqual((await store.listVersions('a')).map((i) => i.id), ['a~simple-x'], 'not the versions of "ab"');
  assert.equal((await store.listVersions()).length, 2);
  assert.equal((await store.getItem('a~simple-x')).variant, 'simple-x');
  await store.putAudio('a', 1, new Blob(['main']));
  await store.putAudio('a~simple-x', 1, new Blob(['ver']));
  await store.deleteMedia('a~simple-x');
  assert.equal(await store.hasAudio('a~simple-x', 1), false);
  assert.equal(await store.hasAudio('a', 1), true, 'the main version keeps its media');
  assert.equal((await store.getItem('a~simple-x')).complete, false);
  await store.putAudio('a~simple-x', 1, new Blob(['ver']));
  await store.deleteItem('a~simple-x');
  assert.equal(await store.getItem('a~simple-x'), undefined);
  assert.ok(await store.getItem('a'), 'deleting a version keeps the item');
  // Deleting the item takes its versions with it, and nothing of another item.
  await store.putItem(v);
  await store.putAudio('a~simple-x', 1, new Blob(['ver']));
  await store.deleteItem('a');
  assert.deepEqual((await store.listVersions()).map((i) => i.id), ['ab~simple-y']);
  assert.equal(await store.hasAudio('a~simple-x', 1), false);
});

test('bookmarks: this device copy in meta', async () => {
  const store = await openStore('t', env());
  assert.equal(await store.getBookmarks(), undefined);
  const file = { version: 1, bookmarks: {} };
  await store.putBookmarks(file);
  assert.deepEqual(await store.getMeta('bookmarks'), file);
});

test('sync with voice versions: new ones offloaded unless chosen; dropped when no longer listed', async () => {
  const src = new FakeSource();
  const store = await openStore('t', env());
  const id = 'book-12345678';
  const a = `${id}~simple-af_heart`;
  const b = `${id}~simple-am_adam`;
  src.manifests[a] = rawManifest({ engine: 'simple', voice: 'af_heart' });
  src.manifests[b] = rawManifest({ engine: 'simple', voice: 'am_adam' });
  src.list = [{ id, manifestUpdated: 'v1', versions: [{ variant: 'simple-af_heart', manifestUpdated: 'v1' }, { variant: 'simple-am_adam', manifestUpdated: 'v1' }] }];
  const progress = { version: 1, items: { [id]: { part: 1, sentence: 0, offset: 0, speed: 1, finishedAt: null, updated: '2026-12-01T00:00:00Z', device: 'x', variant: 'simple-am_adam' } } };
  await syncLibrary(src, store, { progress, voiceVersions: true });
  const va = await store.getItem(a);
  assert.equal(va.offloaded, true, 'a version not chosen waits until played');
  assert.equal(va.item, id);
  assert.equal(va.variant, 'simple-af_heart');
  assert.equal(await store.hasAudio(a, 1), false);
  const vb = await store.getItem(b);
  assert.ok(!vb.offloaded);
  assert.equal(vb.complete, true, 'the chosen version is downloaded');
  assert.equal(await (await store.getAudio(b, 1)).text(), 'audio-1');

  // Unchanged: no manifest fetched again. A listing that failed (no versions) drops nothing.
  src.calls = [];
  src.list = [{ id, manifestUpdated: 'v1', versions: [{ variant: 'simple-af_heart', manifestUpdated: 'v1' }, { variant: 'simple-am_adam', manifestUpdated: 'v1' }] }];
  await syncLibrary(src, store, { progress, voiceVersions: true });
  assert.deepEqual(src.calls, []);
  src.list = [{ id, manifestUpdated: 'v1' }];
  await syncLibrary(src, store, { progress, voiceVersions: true });
  assert.equal((await store.listVersions(id)).length, 2);

  // Gone from Drive: deleted here, media and all.
  src.list = [{ id, manifestUpdated: 'v1', versions: [{ variant: 'simple-af_heart', manifestUpdated: 'v1' }] }];
  await syncLibrary(src, store, { progress, voiceVersions: true });
  assert.deepEqual((await store.listVersions(id)).map((v) => v.variant), ['simple-af_heart']);
  assert.equal(await store.hasAudio(b, 1), false);

  // Opening the offloaded one downloads it.
  await ensureMedia(src, store, a, { opened: true });
  assert.equal((await store.getItem(a)).complete, true);
  assert.equal((await store.getItem(a)).offloaded, false);
});

test('voice versions off (config.js default): a listing with versions stores none of them', async () => {
  const src = new FakeSource();
  const store = await openStore('t', env());
  const id = 'book-12345678';
  src.manifests[`${id}~simple-af_heart`] = rawManifest({ engine: 'simple', voice: 'af_heart' });
  src.list = [{ id, manifestUpdated: 'v1', versions: [{ variant: 'simple-af_heart', manifestUpdated: 'v1' }] }];
  await syncLibrary(src, store, { progress: { version: 1, items: {} } });
  assert.ok(await store.getItem(id), 'the item itself syncs');
  assert.deepEqual(await store.listVersions(), []);
  assert.ok(!src.calls.some((c) => c.includes('~')), 'no version manifest fetched');
});
