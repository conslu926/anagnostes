import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncLibrary, cleanup, syncProgress, ensureMedia, fetchAudio, syncShelves, syncPronunciations, extendsConversion, keptParts, cancelDownload, isDownloading, hasAllParts, endOfParts, workerAhead, workerAheadKey, waitPollMs, WAIT_POLL_MS, WAIT_IDLE_POLL_MS } from '../js/sync.js';
import { parseManifest, parseTiming } from '../js/formats.js';
import { LocalProgress } from '../js/progress.js';
import { rawManifest, rawTiming, MemoryStorage } from './helpers.js';

class MemoryStore {
  constructor() {
    this.items = new Map();
    this.timings = new Map();
    this.audio = new Map();
  }
  async listItems() {
    return [...this.items.values()];
  }
  async getItem(id) {
    return this.items.get(id);
  }
  async putItem(item) {
    this.items.set(item.id, structuredClone(item));
  }
  async getTiming(id, part) {
    return this.timings.get(`${id}/${part}`);
  }
  async putTiming(id, part, t) {
    this.timings.set(`${id}/${part}`, t);
  }
  async hasAudio(id, part) {
    return this.audio.has(`${id}/${part}`);
  }
  async getAudio(id, part) {
    return this.audio.get(`${id}/${part}`);
  }
  async putAudio(id, part, b) {
    this.audio.set(`${id}/${part}`, b);
  }
  async deleteMedia(id) {
    for (const m of [this.timings, this.audio]) for (const k of [...m.keys()]) if (k.startsWith(`${id}/`)) m.delete(k);
    const it = this.items.get(id);
    if (it) it.complete = false;
  }
  async deleteParts(id, parts) {
    for (const part of parts) {
      this.timings.delete(`${id}/${part}`);
      this.audio.delete(`${id}/${part}`);
    }
    const it = this.items.get(id);
    if (it) it.complete = false;
  }
  async deleteItem(id) {
    await this.deleteMedia(id);
    this.items.delete(id);
  }
}

class FakeSource {
  constructor() {
    this.list = [{ id: 'book-12345678', manifestUpdated: 'v1' }];
    this.manifests = { 'book-12345678': rawManifest() };
    this.calls = [];
    this.progress = { version: 1, items: {} };
    this.writes = 0;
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
    return `blob-${part}`;
  }
  async readProgress() {
    return { file: this.progress, etag: 'e1' };
  }
  async writeProgress(file, etag) {
    this.writes++;
    this.progress = file;
    this.etag = etag;
  }
}

test('sync stores manifests, then timings, then audio first part first', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const r = await syncLibrary(src, store);
  assert.deepEqual(r.added, ['book-12345678']);
  assert.deepEqual(src.calls, ['manifest book-12345678', 'timing 1', 'timing 2', 'audio 1', 'audio 2']);
  assert.equal((await store.getItem('book-12345678')).complete, true);
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [], 'unchanged items are not fetched again');
});

test('a reconversion replaces stored media; a metadata-only change keeps it', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  await syncLibrary(src, store);
  src.list = [{ id: 'book-12345678', manifestUpdated: 'v2' }];
  src.manifests['book-12345678'] = rawManifest({ title: 'Renamed' });
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, ['manifest book-12345678']);
  src.list = [{ id: 'book-12345678', manifestUpdated: 'v3' }];
  src.manifests['book-12345678'] = rawManifest({ converted: '2026-12-02T00:00:00Z' });
  src.calls = [];
  const r = await syncLibrary(src, store);
  assert.deepEqual(r.updated, ['book-12345678']);
  assert.deepEqual(src.calls, ['manifest book-12345678', 'timing 1', 'timing 2', 'audio 1', 'audio 2']);
});

test('one failing item does not stop the others', async () => {
  const src = new FakeSource();
  src.list = [{ id: 'broken', manifestUpdated: 'v1' }, ...src.list];
  src.manifests.broken = { nope: true };
  const store = new MemoryStore();
  const r = await syncLibrary(src, store);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].id, 'broken');
  assert.deepEqual(r.added, ['book-12345678']);
});

test('items finished over 7 days ago are cleaned and not re-downloaded until opened', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  await syncLibrary(src, store);
  const now = new Date('2026-12-20T00:00:00Z');
  const progress = { version: 1, items: { 'book-12345678': { part: 2, sentence: 0, offset: 0, speed: 1, finishedAt: '2026-12-10T00:00:00Z', updated: '2026-12-10T00:00:00Z', device: 'x' } } };
  assert.deepEqual(await cleanup(store, progress, now), ['book-12345678']);
  assert.equal(await store.hasAudio('book-12345678', 1), false);
  assert.ok(await store.getItem('book-12345678'), 'manifest kept');
  src.calls = [];
  await syncLibrary(src, store, { progress, now });
  assert.deepEqual(src.calls, []);
  await ensureMedia(src, store, 'book-12345678');
  assert.equal(await store.hasAudio('book-12345678', 2), true);
  assert.deepEqual(await cleanup(store, progress, new Date('2026-12-12T00:00:00Z')), []);
});

test('progress sync writes back only when this device has newer entries', async () => {
  const src = new FakeSource();
  const local = new LocalProgress(new MemoryStorage());
  const entry = (u, part) => ({ part, sentence: 0, offset: 0, speed: 1, finishedAt: null, updated: u, device: 'x' });
  src.progress = { version: 1, items: { a: entry('2026-12-01T10:00:00Z', 2) } };
  await syncProgress(src, local);
  assert.equal(src.writes, 0);
  assert.equal(local.get('a').part, 2);
  local.set('b', entry('2026-12-01T11:00:00Z', 1));
  await syncProgress(src, local);
  assert.equal(src.writes, 1);
  assert.equal(src.etag, 'e1');
  assert.deepEqual(Object.keys(src.progress.items).sort(), ['a', 'b']);
});

test('overlapping syncs share one run; ensureMedia shares one download', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const [a, b] = await Promise.all([syncLibrary(src, store), syncLibrary(src, store)]);
  assert.equal(a, b);
  assert.equal(src.calls.filter((c) => c === 'audio 1').length, 1);
  await store.deleteMedia('book-12345678');
  src.calls = [];
  await Promise.all([ensureMedia(src, store, 'book-12345678'), ensureMedia(src, store, 'book-12345678')]);
  assert.equal(src.calls.filter((c) => c === 'audio 1').length, 1);
});

test('a download that finishes after a reconversion does not mark the new version complete', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  await store.putItem({ id: 'book-12345678', manifest: parseManifest(rawManifest()), manifestUpdated: 'v1', complete: false });
  const realAudio = src.getAudio.bind(src);
  src.getAudio = async (id, part) => {
    if (part === 2) {
      const it = await store.getItem(id);
      await store.putItem({ ...it, manifest: parseManifest(rawManifest({ converted: 'x' })), complete: false });
    }
    return realAudio(id, part);
  };
  await ensureMedia(src, store, 'book-12345678');
  assert.equal((await store.getItem('book-12345678')).complete, false);
});

test('cleanup skips the item that is open', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  await syncLibrary(src, store);
  const progress = { version: 1, items: { 'book-12345678': { part: 1, sentence: 0, offset: 0, speed: 1, finishedAt: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z', device: 'x' } } };
  assert.deepEqual(await cleanup(store, progress, new Date('2026-12-01T00:00:00Z'), 7, { keep: ['book-12345678'] }), []);
});

test('a missing manifest timestamp still picks up changes', async () => {
  const src = new FakeSource();
  src.list = [{ id: 'book-12345678', manifestUpdated: '' }];
  const store = new MemoryStore();
  await syncLibrary(src, store);
  src.manifests['book-12345678'] = rawManifest({ title: 'Renamed' });
  await syncLibrary(src, store);
  assert.equal((await store.getItem('book-12345678')).manifest.title, 'Renamed');
});

test('progress write conflicts are retried with a fresh read', async () => {
  const src = new FakeSource();
  const local = new LocalProgress(new MemoryStorage());
  const entry = (u, part) => ({ part, sentence: 0, offset: 0, speed: 1, finishedAt: null, updated: u, device: 'x' });
  local.set('mine', entry('2026-12-01T11:00:00Z', 1));
  let fails = 1;
  const write = src.writeProgress.bind(src);
  src.writeProgress = async (file, etag) => {
    if (fails-- > 0) {
      src.progress = { version: 1, items: { theirs: entry('2026-12-01T12:00:00Z', 5) } };
      throw Object.assign(new Error('etag mismatch'), { conflict: true });
    }
    return write(file, etag);
  };
  await syncProgress(src, local);
  assert.deepEqual(Object.keys(src.progress.items).sort(), ['mine', 'theirs']);
});

test('running out of storage stops all downloads and is reported once', async () => {
  const src = new FakeSource();
  src.list = [{ id: 'a', manifestUpdated: 'v1' }, { id: 'b', manifestUpdated: 'v1' }];
  src.manifests = { a: rawManifest({ id: 'a' }), b: rawManifest({ id: 'b' }) };
  const store = new MemoryStore();
  store.putAudio = async () => {
    throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
  };
  const r = await syncLibrary(src, store);
  assert.equal(r.quotaExceeded, true);
  assert.deepEqual(r.failed, []);
  assert.equal(src.calls.filter((c) => c.startsWith('audio')).length, 1, 'b was not attempted');
});

test('the player and the background download share one fetch of a part', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  await syncLibrary(src, store);
  await store.deleteMedia('book-12345678');
  src.calls = [];
  const [bg, now] = await Promise.all([
    ensureMedia(src, store, 'book-12345678'),
    fetchAudio(src, store, 'book-12345678', 1),
  ]);
  assert.equal(bg, undefined);
  assert.ok(now.blob);
  assert.equal(now.storeError, null);
  assert.equal(src.calls.filter((c) => c === 'audio 1').length, 1);
});

test('a part that cannot be stored is still handed to the player', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  await syncLibrary(src, store);
  await store.deleteMedia('book-12345678');
  store.putAudio = async () => {
    throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
  };
  const got = await fetchAudio(src, store, 'book-12345678', 1);
  assert.ok(got.blob);
  assert.equal(got.storeError.name, 'QuotaExceededError');
});

// ---------------------------------------------------------------- covers

class CoverStore extends MemoryStore {
  constructor() {
    super();
    this.covers = new Map();
  }
  async getCover(id) {
    return this.covers.get(id);
  }
  async hasCover(id) {
    return this.covers.has(id);
  }
  async putCover(id, blob) {
    this.covers.set(id, blob);
  }
  async deleteCover(id) {
    this.covers.delete(id);
  }
}

class CoverSource extends FakeSource {
  constructor() {
    super();
    this.manifests['book-12345678'] = rawManifest({ cover: 'cover.jpg', color: '#1f3a2e' });
    this.coverError = null;
  }
  async getCover(id) {
    this.calls.push(`cover ${id}`);
    if (this.coverError) throw this.coverError;
    const m = this.manifests[id];
    return m.cover ? `image:${m.cover}` : null;
  }
}

const quiet = async (fn) => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = warn;
  }
};

test('the cover is fetched right after its manifest, before any media', async () => {
  const src = new CoverSource();
  const store = new CoverStore();
  const changes = [];
  await syncLibrary(src, store, { onChange: (id) => changes.push([id, store.covers.has(id)]) });
  assert.deepEqual(src.calls, ['manifest book-12345678', 'cover book-12345678', 'timing 1', 'timing 2', 'audio 1', 'audio 2']);
  assert.equal(store.covers.get('book-12345678'), 'image:cover.jpg');
  assert.deepEqual(changes.slice(0, 2), [['book-12345678', false], ['book-12345678', true]], 'shelf refreshed for the manifest, then the cover');
});

test('the cover is fetched again with every changed manifest; removed when it goes', async () => {
  const src = new CoverSource();
  const store = new CoverStore();
  await syncLibrary(src, store);
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [], 'unchanged manifest: cover not fetched again');
  // Reconversion: same cover name (the worker always writes cover.jpg), new image.
  src.list = [{ id: 'book-12345678', manifestUpdated: 'v2' }];
  src.manifests['book-12345678'] = rawManifest({ title: 'Renamed', cover: 'cover.jpg' });
  src.getCover = async function (id) {
    this.calls.push(`cover ${id}`);
    return 'image:cover.jpg-v2';
  };
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, ['manifest book-12345678', 'cover book-12345678']);
  assert.equal(store.covers.get('book-12345678'), 'image:cover.jpg-v2', 'stored blob replaced');
  delete src.getCover;
  // Renamed cover: fetched.
  src.list = [{ id: 'book-12345678', manifestUpdated: 'v3' }];
  src.manifests['book-12345678'] = rawManifest({ cover: 'cover.png' });
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, ['manifest book-12345678', 'cover book-12345678']);
  assert.equal(store.covers.get('book-12345678'), 'image:cover.png');
  // No cover any more: the stored one goes.
  src.list = [{ id: 'book-12345678', manifestUpdated: 'v4' }];
  src.manifests['book-12345678'] = rawManifest();
  await syncLibrary(src, store);
  assert.equal(store.covers.has('book-12345678'), false);
});

test('a failing cover never fails the item, and is tried again on the next sync', async () => {
  const src = new CoverSource();
  const store = new CoverStore();
  src.coverError = Object.assign(new Error('offline'), { status: undefined });
  const r = await quiet(() => syncLibrary(src, store));
  assert.deepEqual(r.failed, []);
  assert.equal((await store.getItem('book-12345678')).complete, true, 'media still downloaded');
  assert.equal(store.covers.has('book-12345678'), false);
  src.coverError = null;
  src.calls = [];
  const changes = [];
  await syncLibrary(src, store, { onChange: (id) => changes.push(id) });
  assert.deepEqual(src.calls, ['cover book-12345678'], 'manifest unchanged: only the cover');
  assert.deepEqual(changes, ['book-12345678']);
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [], 'stored now: nothing fetched');
});

test('a cover the source does not have (404) is not asked for again for that manifest', async () => {
  const src = new CoverSource();
  src.list = [{ id: 'book-12345678', manifestUpdated: 'missing-cover' }];
  const store = new CoverStore();
  src.coverError = Object.assign(new Error('not found'), { status: 404 });
  await quiet(() => syncLibrary(src, store));
  src.calls = [];
  await quiet(() => syncLibrary(src, store));
  assert.deepEqual(src.calls, []);
});

// ---------------------------------------------------------------- converting items (§2.1)

const part = (k, duration = 10) => ({ index: k, title: `Chapter ${k}`, audio: `part-00${k}.mp3`, timing: `part-00${k}.json`, duration });
const growing = (n, total, over = {}) =>
  rawManifest({
    parts: Array.from({ length: n }, (_, k) => part(k + 1)),
    toc: [],
    totalDuration: n * 10,
    ...(total ? { status: 'converting', partsTotal: total } : {}),
    ...over,
  });

test('extendsConversion: same conversion with the stored parts unchanged and maybe more', () => {
  const two = parseManifest(growing(2, 4));
  assert.ok(extendsConversion(two, parseManifest(growing(3, 4))));
  assert.ok(extendsConversion(two, parseManifest(growing(2, 4))));
  assert.ok(!extendsConversion(two, parseManifest(growing(1, 4))), 'fewer parts');
  assert.ok(!extendsConversion(two, parseManifest(growing(3, 4, { converted: '2026-12-05T00:00:00Z' }))), 'reconverted');
  const changed = growing(3, 4);
  changed.parts[1].duration = 11;
  assert.ok(!extendsConversion(two, parseManifest(changed)), 'a stored part changed');
});

test('a converting book that grows keeps its media and fetches only the new parts', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  src.manifests[id] = growing(2, 4);
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [`manifest ${id}`, 'timing 1', 'timing 2', 'audio 1', 'audio 2']);
  assert.equal((await store.getItem(id)).complete, false, 'never complete while converting');

  src.list = [{ id, manifestUpdated: 'v2' }];
  src.manifests[id] = growing(3, 4);
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [`manifest ${id}`, 'timing 3', 'audio 3'], 'parts 1-2 kept');
  assert.equal((await store.getItem(id)).complete, false);

  // Finished: no status, all four parts. Only part 4 is new; now it is complete.
  src.list = [{ id, manifestUpdated: 'v3' }];
  src.manifests[id] = growing(4, 0);
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [`manifest ${id}`, 'timing 4', 'audio 4']);
  const done = await store.getItem(id);
  assert.equal(done.complete, true);
  assert.equal(done.manifest.status, 'complete');

  // A reconversion of the finished book still replaces everything.
  src.list = [{ id, manifestUpdated: 'v4' }];
  src.manifests[id] = growing(4, 0, { converted: '2026-12-09T00:00:00Z' });
  src.calls = [];
  await syncLibrary(src, store);
  assert.equal(src.calls.filter((c) => c.startsWith('audio')).length, 4);
});

test('a converting manifest whose finished list stops growing becomes complete only without status', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  src.manifests[id] = growing(2, 2); // all listed, but the worker has not said "complete" yet
  await syncLibrary(src, store);
  assert.equal((await store.getItem(id)).complete, false);
  src.list = [{ id, manifestUpdated: 'v2' }];
  src.manifests[id] = growing(2, 0, { status: 'complete' });
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [`manifest ${id}`], 'nothing re-downloaded');
  assert.equal((await store.getItem(id)).complete, true);
});

// ---------------------------------------------------------------- shelves (§2.5)

test('syncShelves merges, and writes this device file only when it adds something', async () => {
  const { createShelf, emptyShelves } = await import('../js/shelves.js');
  const remoteShelf = createShelf(emptyShelves(), 'Remote', { now: new Date('2026-12-03T01:00:00Z'), id: 's-00000001' }).state;
  const src = {
    remote: remoteShelf,
    writes: [],
    async readShelves() {
      return this.remote;
    },
    async writeShelves(f) {
      this.writes.push(f);
    },
  };
  let local = emptyShelves();
  const merged = await syncShelves(src, () => local);
  assert.deepEqual(Object.keys(merged.shelves), ['s-00000001']);
  assert.equal(src.writes.length, 0, 'nothing new here');
  local = createShelf(merged, 'Mine', { now: new Date('2026-12-03T02:00:00Z'), id: 's-00000002' }).state;
  const again = await syncShelves(src, () => local);
  assert.equal(src.writes.length, 1);
  assert.deepEqual(Object.keys(again.shelves).sort(), ['s-00000001', 's-00000002']);
  assert.deepEqual(await syncShelves({}, () => local), local, 'a source without shelves');
});

test('hasAllParts / endOfParts: finished, more already here, or wait for the PC', () => {
  const m = (n, total, over) => parseManifest(growing(n, total, over));
  assert.ok(hasAllParts(m(2, 0)), 'complete');
  assert.ok(hasAllParts(m(4, 4)), 'the last partial manifest lists every part');
  assert.ok(!hasAllParts(m(2, 4)));
  assert.equal(endOfParts(m(2, 4), m(2, 4)), 'wait');
  assert.equal(endOfParts(m(2, 4), undefined), 'wait');
  assert.equal(endOfParts(m(2, 4), m(3, 4)), 'more');
  assert.equal(endOfParts(m(4, 4), m(4, 4)), 'finished', 'no toast past the last chapter');
  assert.equal(endOfParts(m(2, 4), m(2, 0)), 'finished', 'the stored manifest is now complete');
  assert.equal(endOfParts(m(2, 4), m(3, 4, { converted: 'x' })), 'wait', 'a reconversion is not more of the same');
  assert.equal(endOfParts(m(2, 0), m(2, 0)), 'finished');
});

test('workerAhead: the PC is past a part this device lacks', () => {
  const st = (part, state = 'converting') => ({ state, current: { item: 'b', part } });
  assert.equal(workerAhead(st(12), 11), false, 'converting part 12, 11 done');
  assert.equal(workerAhead(st(12), 10), true);
  assert.equal(workerAhead(st(2), 0), true, 'part 1 is in Drive but not here');
  assert.equal(workerAhead(st(1), 0), false);
  assert.equal(workerAhead(st(12, 'idle'), 0), false);
  assert.equal(workerAhead({ state: 'converting', current: { item: null, part: 5 } }, 0), false);
  assert.equal(workerAhead(null, 0), false);
});

test('waitPollMs: 30 s while a fresh status says converting, 5 min otherwise', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const at = (ms) => new Date(now.getTime() - ms).toISOString();
  assert.equal(waitPollMs({ state: 'converting', updated: at(10_000) }, now), WAIT_POLL_MS);
  assert.equal(WAIT_POLL_MS, 30_000);
  assert.equal(WAIT_IDLE_POLL_MS, 300_000);
  assert.equal(waitPollMs({ state: 'idle', updated: at(10_000) }, now), WAIT_IDLE_POLL_MS);
  assert.equal(waitPollMs({ state: 'error', updated: at(10_000) }, now), WAIT_IDLE_POLL_MS);
  assert.equal(waitPollMs({ state: 'converting', updated: at(4 * 60_000) }, now), WAIT_IDLE_POLL_MS, 'stale: the PC is off');
  assert.equal(waitPollMs({ state: 'converting', updated: 'nonsense' }, now), WAIT_IDLE_POLL_MS);
  assert.equal(waitPollMs({ state: 'converting' }, now), WAIT_IDLE_POLL_MS);
  assert.equal(waitPollMs(null, now), WAIT_IDLE_POLL_MS);
});

test('workerAheadKey: one key per status time, item and part', () => {
  const s = (updated, item, part) => ({ updated, current: { item, part } });
  const base = workerAheadKey(s('t1', 'a', 3));
  assert.equal(workerAheadKey(s('t1', 'a', 3)), base);
  assert.notEqual(workerAheadKey(s('t2', 'a', 3)), base);
  assert.notEqual(workerAheadKey(s('t1', 'b', 3)), base);
  assert.notEqual(workerAheadKey(s('t1', 'a', 4)), base);
  assert.equal(typeof workerAheadKey(null), 'string');
});

// ---------------------------------------------------------------- part hashes (§2.3 App rule)

const H1 = '0123456789abcdef';
const H2 = 'fedcba9876543210';
const hashed = (hashes, over = {}) =>
  rawManifest({
    parts: [
      { index: 1, title: 'One', audio: 'part-001.mp3', timing: 'part-001.json', duration: 100, ...(hashes[0] ? { hash: hashes[0] } : {}) },
      { index: 2, title: 'Two', audio: 'part-002.mp3', timing: 'part-002.json', duration: 50, ...(hashes[1] ? { hash: hashes[1] } : {}) },
    ],
    ...over,
  });

test('keptParts: both hashes, equal, and the same audio, timing and duration', () => {
  const old = parseManifest(hashed([H1, H2]));
  assert.deepEqual([...keptParts(old, parseManifest(hashed([H1, H2], { converted: '2026-12-09T00:00:00Z' })))], [1, 2]);
  assert.deepEqual([...keptParts(old, parseManifest(hashed([H1, H1])))], [1], 'part 2 changed');
  assert.deepEqual([...keptParts(old, parseManifest(hashed([null, H2])))], [2], 'a missing hash reads as different');
  assert.deepEqual([...keptParts(parseManifest(hashed([null, null])), parseManifest(hashed([null, null])))], [], 'no hashes: nothing kept');
  const longer = hashed([H1, H2]);
  longer.parts[0].duration = 101;
  longer.parts[1].timing = 'part-002b.json';
  assert.deepEqual([...keptParts(old, parseManifest(longer))], []);
  const more = hashed([H1, H2]);
  more.parts.push({ index: 3, title: 'Three', audio: 'part-003.mp3', timing: 'part-003.json', duration: 5, hash: H1 });
  assert.deepEqual([...keptParts(old, parseManifest(more))], [1, 2], 'a new part is never kept');
  assert.deepEqual([...keptParts(old, parseManifest(hashed(['0123456789ABCDEF', H2])))], [1, 2], 'hex case does not matter');
});

test('a reconversion keeps the parts whose hash did not change and downloads only the others', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  src.manifests[id] = hashed([H1, H2]);
  await syncLibrary(src, store);
  src.list = [{ id, manifestUpdated: 'v2' }];
  src.manifests[id] = hashed([H1, '1111111111111111'], { converted: '2026-12-09T00:00:00Z' });
  src.calls = [];
  const r = await syncLibrary(src, store);
  assert.deepEqual(r.updated, [id]);
  assert.deepEqual(src.calls, [`manifest ${id}`, 'timing 2', 'audio 2'], 'part 1 kept');
  assert.equal((await store.getItem(id)).complete, true);

  // Without hashes (older worker), a reconversion still replaces everything.
  src.list = [{ id, manifestUpdated: 'v3' }];
  src.manifests[id] = hashed([null, null], { converted: '2026-12-10T00:00:00Z' });
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [`manifest ${id}`, 'timing 1', 'timing 2', 'audio 1', 'audio 2']);
});

test('a converting book that grows still keeps everything, hashes or not', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  src.manifests[id] = growing(2, 4);
  await syncLibrary(src, store);
  src.list = [{ id, manifestUpdated: 'v2' }];
  src.manifests[id] = growing(3, 4);
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [`manifest ${id}`, 'timing 3', 'audio 3']);
});

// ---------------------------------------------------------------- removed items (§2.4)

const removedProgress = (id, removed, extra = {}) => ({
  version: 1,
  items: { [id]: { part: 1, sentence: 0, offset: 0, speed: 1, finishedAt: null, updated: removed, device: 'x', removed, ...extra } },
});

test('an item deleted everywhere is deleted here and not downloaded again', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  await syncLibrary(src, store);
  // Still listed (another device's delete not visible yet), but converted before the removal.
  src.calls = [];
  const r = await syncLibrary(src, store, { progress: removedProgress(id, '2026-12-05T00:00:00.000Z') });
  assert.deepEqual(r.removed, [id]);
  assert.equal(await store.getItem(id), undefined);
  assert.equal(await store.hasAudio(id, 1), false);
  assert.deepEqual(src.calls, [], 'the unchanged stored manifest decides; nothing fetched');
  const again = await syncLibrary(src, store, { progress: removedProgress(id, '2026-12-05T00:00:00.000Z') });
  assert.deepEqual(again.removed, [], 'nothing left to delete');
  assert.deepEqual(again.added, []);
  assert.equal(await store.getItem(id), undefined);
});

test('an item deleted everywhere and gone from the Library is deleted here', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  await syncLibrary(src, store);
  src.list = [];
  const kept = await syncLibrary(src, store);
  assert.ok(await store.getItem(id), 'gone from the Library without a removal: kept');
  assert.deepEqual(kept.removed, []);
  const r = await syncLibrary(src, store, { progress: removedProgress(id, '2026-12-05T00:00:00.000Z') });
  assert.deepEqual(r.removed, [id]);
  assert.equal(await store.getItem(id), undefined);
});

test('a newer conversion brings a removed item back (revived), the same file added again', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  src.manifests[id] = rawManifest({ created: '2026-12-06T00:00:00Z' });
  const r = await syncLibrary(src, store, { progress: removedProgress(id, '2026-12-05T00:00:00.000Z') });
  assert.deepEqual(r.revived, [id]);
  assert.deepEqual(r.added, [id]);
  assert.equal((await store.getItem(id)).complete, true, 'downloaded as usual');
  // A reconversion (converted) after the removal counts too; one at the same time does not.
  src.manifests[id] = rawManifest({ created: '2026-12-01T00:00:00Z', converted: '2026-12-05T00:00:01Z' });
  src.list = [{ id, manifestUpdated: 'v2' }];
  assert.deepEqual((await syncLibrary(src, store, { progress: removedProgress(id, '2026-12-05T00:00:00.000Z') })).revived, [id]);
  src.manifests[id] = rawManifest({ created: '2026-12-05T00:00:00Z' });
  src.list = [{ id, manifestUpdated: 'v3' }];
  const same = await syncLibrary(src, store, { progress: removedProgress(id, '2026-12-05T00:00:00.000Z') });
  assert.deepEqual(same.removed, [id]);
  // Once the entry says removed: null again, it is an ordinary item.
  src.list = [{ id, manifestUpdated: 'v4' }];
  const back = await syncLibrary(src, store, { progress: removedProgress(id, '2026-12-05T00:00:00.000Z', { removed: null }) });
  assert.deepEqual(back.added, [id]);
  assert.deepEqual(back.revived, []);
});

// ---------------------------------------------------------------- downloads removed by hand

test('an item whose downloads were removed is not downloaded by sync, only when opened', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  await syncLibrary(src, store);
  await store.deleteMedia(id);
  await store.putItem({ ...(await store.getItem(id)), offloaded: true });
  src.calls = [];
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, []);
  // A reconversion keeps the flag: still nothing downloaded.
  src.list = [{ id, manifestUpdated: 'v2' }];
  src.manifests[id] = rawManifest({ converted: '2026-12-09T00:00:00Z' });
  await syncLibrary(src, store);
  assert.deepEqual(src.calls, [`manifest ${id}`]);
  assert.equal((await store.getItem(id)).offloaded, true);
  // A fetch that is not the user opening the item leaves the flag alone.
  await ensureMedia(src, store, id);
  assert.equal((await store.getItem(id)).offloaded, true);
  await store.deleteMedia(id);
  await store.putItem({ ...(await store.getItem(id)), complete: false });
  // Opening it brings it back and clears the flag.
  src.calls = [];
  await ensureMedia(src, store, id, { opened: true });
  assert.equal((await store.getItem(id)).offloaded, false);
  assert.equal((await store.getItem(id)).complete, true);
  assert.deepEqual(src.calls, ['timing 1', 'timing 2', 'audio 1', 'audio 2']);
});

test('opening an item while its download runs still clears the offloaded flag', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  await syncLibrary(src, store);
  await store.deleteMedia(id);
  await store.putItem({ ...(await store.getItem(id)), complete: false, offloaded: true });
  const first = ensureMedia(src, store, id);
  const opened = ensureMedia(src, store, id, { opened: true });
  await Promise.all([first, opened]);
  assert.equal((await store.getItem(id)).offloaded, false);
});

test('"Remove downloads" during a sync that is fetching a new manifest is not lost', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  await syncLibrary(src, store);
  assert.equal((await store.getItem(id)).complete, true);
  src.list = [{ id, manifestUpdated: 'v2' }];
  const getManifest = src.getManifest.bind(src);
  src.getManifest = async (i) => {
    // The user removes the downloads while the manifest is on its way.
    await store.deleteMedia(i);
    await store.putItem({ ...(await store.getItem(i)), complete: false, offloaded: true });
    return getManifest(i);
  };
  src.calls = [];
  await syncLibrary(src, store);
  const item = await store.getItem(id);
  assert.equal(item.offloaded, true);
  assert.equal(item.complete, false);
  assert.deepEqual(src.calls, [`manifest ${id}`], 'nothing downloaded again');
});

test('cancelDownload stops a running download at the next part and waits for it', async () => {
  const src = new FakeSource();
  const store = new MemoryStore();
  const id = 'book-12345678';
  await store.putItem({ id, manifest: parseManifest(rawManifest()), manifestUpdated: 'v1', addedAt: 'x', complete: false });
  let release;
  const gate = new Promise((r) => (release = r));
  const getAudio = src.getAudio.bind(src);
  src.getAudio = async (i, part) => {
    if (part === 1) await gate;
    return getAudio(i, part);
  };
  const run = ensureMedia(src, store, id);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(isDownloading(id), true);
  const stopped = cancelDownload(id);
  release();
  await stopped;
  await assert.rejects(run, (e) => e.canceled === true);
  assert.equal(isDownloading(id), false);
  assert.equal(await store.hasAudio(id, 1), true, 'the part in flight finished');
  assert.equal(await store.hasAudio(id, 2), false, 'nothing after it');
  await cancelDownload('not-running'); // no-op
});

// ---------------------------------------------------------------- pronunciations (§2.7)

test('syncPronunciations merges, and writes this device file only when it adds something', async () => {
  const { setPronunciation, emptyPronunciations } = await import('../js/pronunciations.js');
  const remote = setPronunciation(emptyPronunciations(), 'en', 'Mustang', 'mustang', new Date('2026-12-08T01:00:00Z')).state;
  const src = {
    writes: [],
    async readPronunciations() {
      return remote;
    },
    async writePronunciations(f) {
      this.writes.push(f);
    },
  };
  let local = emptyPronunciations();
  const merged = await syncPronunciations(src, () => local);
  assert.deepEqual(Object.keys(merged.entries), ['en:Mustang']);
  assert.equal(src.writes.length, 0);
  local = setPronunciation(merged, 'fr', 'Pléiade', 'play ad', new Date('2026-12-08T02:00:00Z')).state;
  const again = await syncPronunciations(src, () => local);
  assert.equal(src.writes.length, 1);
  assert.deepEqual(Object.keys(again.entries).sort(), ['en:Mustang', 'fr:Pléiade']);
  assert.deepEqual(await syncPronunciations({}, () => local), local, 'a source without pronunciations');
});
