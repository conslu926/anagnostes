import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncLibrary, cleanup, syncProgress, ensureMedia, fetchAudio } from '../js/sync.js';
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
