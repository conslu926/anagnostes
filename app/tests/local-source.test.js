import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalFolderSource } from '../js/source.js';
import { MemoryStorage, rawManifest } from './helpers.js';

function server(files) {
  const asked = [];
  const fetch = async (url) => {
    asked.push(url);
    const path = new URL(url).pathname.replace(/^\/lib\//, '');
    if (!(path in files)) return new Response('missing', { status: 404 });
    return new Response(files[path]);
  };
  return { fetch, asked };
}

test('LocalFolderSource.getCover fetches <item>/<manifest.cover>; null without a cover', async () => {
  const { fetch, asked } = server({
    'with-cover/manifest.json': JSON.stringify(rawManifest({ id: 'with-cover', cover: 'cover.jpg' })),
    'with-cover/cover.jpg': 'JPEG',
    'plain/manifest.json': JSON.stringify(rawManifest({ id: 'plain' })),
  });
  const s = new LocalFolderSource('http://test/lib', { fetch, storage: new MemoryStorage() });
  assert.equal(await (await s.getCover('with-cover')).text(), 'JPEG');
  assert.deepEqual(asked, ['http://test/lib/with-cover/manifest.json', 'http://test/lib/with-cover/cover.jpg']);
  assert.equal(await s.getCover('plain'), null);
});

test('LocalFolderSource.getCover: a missing file is a SourceError with status 404', async () => {
  const { fetch } = server({
    'x/manifest.json': JSON.stringify(rawManifest({ id: 'x', cover: 'cover.jpg' })),
  });
  const s = new LocalFolderSource('http://test/lib/', { fetch, storage: new MemoryStorage() });
  await assert.rejects(s.getCover('x'), (e) => e.name === 'SourceError' && e.status === 404);
});

test('LocalFolderSource: shelves stay on the device; worker status is optional', async () => {
  const { fetch } = server({
    'worker-status.json': JSON.stringify({ version: 1, state: 'idle', updated: '2026-12-03T02:00:00Z', current: null, queue: [] }),
  });
  const storage = new MemoryStorage();
  const s = new LocalFolderSource('http://test/lib/', { fetch, storage });
  assert.deepEqual(await s.readShelves(), { version: 1, shelves: {}, members: {} });
  const file = { version: 1, shelves: { 's-00000001': { name: 'Mine', order: 1, updated: '2026-12-03T02:00:00Z', deleted: false } }, members: {} };
  await s.writeShelves(file);
  assert.deepEqual(await new LocalFolderSource('http://test/lib/', { fetch, storage }).readShelves(), file);
  assert.equal((await s.readWorkerStatus()).state, 'idle');
  const none = new LocalFolderSource('http://test/other/', { fetch: server({}).fetch, storage });
  assert.equal(await none.readWorkerStatus(), null);
});

test('LocalFolderSource: pronunciations stay on the device; deleting is not supported', async () => {
  const storage = new MemoryStorage();
  const { fetch } = server({});
  const s = new LocalFolderSource('http://test/lib/', { fetch, storage });
  assert.deepEqual(await s.readPronunciations(), { version: 1, entries: {} });
  const file = { version: 1, entries: { 'fr:Pléiade': { say: 'play ad', updated: '2026-12-08T00:00:00.000Z', deleted: false } } };
  await s.writePronunciations(file);
  assert.deepEqual(await new LocalFolderSource('http://test/lib/', { fetch, storage }).readPronunciations(), file);
  assert.equal(s.canDeleteItems, false);
  await assert.rejects(s.deleteItem('x'), (e) => e.code === 'unsupported');
});
