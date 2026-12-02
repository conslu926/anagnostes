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
