import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Drive, DriveError, quote, backoffMs, nextOffsetFromRange, CHUNK_UNIT, MULTIPART_MAX } from '../js/drive.js';

/** fetch stand-in: answers from a queue of handlers and records every call. */
function fakeFetch(handlers) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const headers = new Headers(init.headers ?? {});
    const call = { url: String(url), method: (init.method ?? 'GET').toUpperCase(), headers, body: init.body };
    calls.push(call);
    const h = handlers.shift();
    if (!h) throw new Error(`unexpected request ${call.method} ${call.url}`);
    return h(call);
  };
  fn.calls = calls;
  return fn;
}

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function makeDrive(handlers, over = {}) {
  const fetch = fakeFetch(handlers);
  const state = { invalidated: 0, sleeps: [] };
  const drive = new Drive({
    getToken: async () => 'tok-1',
    invalidateToken: () => state.invalidated++,
    fetch,
    sleep: async (ms) => state.sleeps.push(ms),
    ...over,
  });
  return { drive, fetch, state };
}

test('quote escapes backslashes and single quotes for Drive queries', () => {
  assert.equal(quote('plain'), "'plain'");
  assert.equal(quote("it's"), "'it\\'s'");
  assert.equal(quote('a\\b'), "'a\\\\b'");
  assert.equal(quote("\\'"), "'\\\\\\''", 'backslash first, then the quote');
});

test('backoffMs grows, caps, and honours Retry-After', () => {
  const r0 = () => 0;
  assert.equal(backoffMs(0, null, r0), 500);
  assert.equal(backoffMs(1, null, r0), 1000);
  assert.equal(backoffMs(2, null, r0), 2000);
  assert.equal(backoffMs(10, null, r0), 8000);
  assert.equal(backoffMs(0, '3', r0), 3000);
  assert.equal(backoffMs(0, '999', r0), 30000);
});

test('nextOffsetFromRange', () => {
  assert.equal(nextOffsetFromRange('bytes=0-262143'), 262144);
  assert.equal(nextOffsetFromRange(null), 0);
});

test('requests carry the bearer token; list follows pages', async () => {
  const { drive, fetch } = makeDrive([
    () => json({ files: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'p2' }),
    () => json({ files: [{ id: 'c' }] }),
  ]);
  const files = await drive.list("name='x'", 'files(id)');
  assert.deepEqual(files.map((f) => f.id), ['a', 'b', 'c']);
  assert.equal(fetch.calls.length, 2);
  for (const c of fetch.calls) assert.equal(c.headers.get('Authorization'), 'Bearer tok-1');
  const u1 = new URL(fetch.calls[0].url);
  assert.equal(u1.searchParams.get('q'), "name='x'");
  assert.equal(u1.searchParams.get('fields'), 'nextPageToken,files(id)');
  assert.equal(u1.searchParams.get('pageToken'), null);
  assert.equal(new URL(fetch.calls[1].url).searchParams.get('pageToken'), 'p2');
});

test('a 401 invalidates the token and throws auth:true', async () => {
  const { drive, state } = makeDrive([() => json({ error: { message: 'Invalid Credentials' } }, 401)]);
  await assert.rejects(drive.getMedia('f1', 'text'), (e) => e instanceof DriveError && e.auth === true && e.status === 401);
  assert.equal(state.invalidated, 1);
});

test('no token: auth error without touching the network', async () => {
  const { drive, fetch } = makeDrive([], { getToken: async () => null });
  await assert.rejects(drive.list("name='x'"), (e) => e.auth === true);
  assert.equal(fetch.calls.length, 0);
});

test('503 and rate-limit 403 are retried with backoff, then succeed', async () => {
  const { drive, fetch, state } = makeDrive([
    () => json({ error: { message: 'busy' } }, 503),
    () => json({ error: { message: 'slow down', errors: [{ reason: 'userRateLimitExceeded' }] } }, 403),
    () => new Response('hello', { status: 200 }),
  ]);
  assert.equal(await drive.getMedia('f1', 'text'), 'hello');
  assert.equal(fetch.calls.length, 3);
  assert.equal(state.sleeps.length, 2);
});

test('503 gives up after 3 retries; other 4xx are not retried', async () => {
  const busy = () => json({ error: { message: 'busy' } }, 503);
  const a = makeDrive([busy, busy, busy, busy]);
  await assert.rejects(a.drive.getMedia('f1'), (e) => e.status === 503 && !e.auth);
  assert.equal(a.fetch.calls.length, 4);

  const b = makeDrive([() => json({ error: { message: 'File not found: f1.' } }, 404)]);
  await assert.rejects(b.drive.getMedia('f1'), (e) => e.status === 404 && /File not found/.test(e.message));
  assert.equal(b.fetch.calls.length, 1);
});

test('network errors: GET retried, POST not (it could create a duplicate)', async () => {
  const boom = () => {
    throw new TypeError('Failed to fetch');
  };
  const a = makeDrive([boom, () => json({ files: [] })]);
  assert.deepEqual(await a.drive.list("name='x'"), []);

  const b = makeDrive([boom]);
  await assert.rejects(b.drive.uploadMultipart('p', 'n.txt', 'hi', 'text/plain'), (e) => e.code === 'network');
  assert.equal(b.fetch.calls.length, 1);
});

test('uploadMultipart sends metadata and content as multipart/related', async () => {
  const { drive, fetch } = makeDrive([() => json({ id: 'new1', name: 'n.txt' })]);
  const progress = [];
  const f = await drive.uploadMultipart('parent1', 'n.txt', 'hello', 'text/plain', { onProgress: (p) => progress.push(p) });
  assert.equal(f.id, 'new1');
  const c = fetch.calls[0];
  assert.equal(c.method, 'POST');
  assert.match(c.url, /upload\/drive\/v3\/files\?uploadType=multipart/);
  const boundary = /boundary=(\S+)/.exec(c.headers.get('Content-Type'))[1];
  const text = await c.body.text();
  assert.ok(text.startsWith(`--${boundary}\r\n`));
  assert.ok(text.includes('{"name":"n.txt","parents":["parent1"],"mimeType":"text/plain"}'));
  assert.ok(text.includes('\r\n\r\nhello\r\n'));
  assert.ok(text.endsWith(`--${boundary}--\r\n`));
  assert.deepEqual(progress.at(-1), { loaded: 5, total: 5 });
});

test('updateMedia PATCHes the content of an existing file', async () => {
  const { drive, fetch } = makeDrive([() => json({ id: 'f9' })]);
  await drive.updateMedia('f9', '{"a":1}', 'application/json');
  const c = fetch.calls[0];
  assert.equal(c.method, 'PATCH');
  assert.match(c.url, /upload\/drive\/v3\/files\/f9\?uploadType=media/);
  assert.equal(c.headers.get('Content-Type'), 'application/json');
  assert.equal(c.body, '{"a":1}');
});

test('upload picks multipart up to 5 MB and resumable above', async () => {
  const small = makeDrive([() => json({ id: 's' })]);
  await small.drive.upload('p', 'a.txt', new Blob(['x'.repeat(100)]), 'text/plain');
  assert.match(small.fetch.calls[0].url, /uploadType=multipart/);

  const big = makeDrive([
    () => new Response(null, { status: 200, headers: { Location: 'https://upload.example/session1' } }),
    () => json({ id: 'b' }, 200),
  ], { chunkSize: 64 * 1024 * 1024 });
  await big.drive.upload('p', 'a.pdf', new Blob([new Uint8Array(MULTIPART_MAX + 1)]), 'application/pdf');
  assert.match(big.fetch.calls[0].url, /uploadType=resumable/);
});

test('resumable: chunks are multiples of 256 KiB and resume after a failed chunk', async () => {
  const total = CHUNK_UNIT * 2 + 1000; // 3 chunks of 256 KiB, 256 KiB, 1000 B
  const blob = new Blob([new Uint8Array(total)]);
  const session = 'https://upload.example/session2';
  const handlers = [
    (c) => {
      assert.equal(c.method, 'POST');
      assert.equal(c.headers.get('X-Upload-Content-Length'), String(total));
      assert.equal(c.headers.get('X-Upload-Content-Type'), 'application/pdf');
      return new Response(null, { status: 200, headers: { Location: session } });
    },
    // chunk 1 ok
    () => new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK_UNIT - 1}` } }),
    // chunk 2 fails
    () => json({ error: { message: 'backend error' } }, 503),
    // status query: the server has only the first chunk
    (c) => {
      assert.equal(c.headers.get('Content-Range'), `bytes */${total}`);
      assert.equal(c.body, undefined);
      return new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK_UNIT - 1}` } });
    },
    // chunk 2 again
    () => new Response(null, { status: 308, headers: { Range: `bytes=0-${2 * CHUNK_UNIT - 1}` } }),
    // last chunk
    () => json({ id: 'done1', name: 'x.pdf' }, 200),
  ];
  const { drive, fetch } = makeDrive(handlers);
  const progress = [];
  // An odd chunk size is rounded down to a 256 KiB multiple.
  const f = await drive.uploadResumable('p', 'x.pdf', blob, 'application/pdf', {
    chunkSize: CHUNK_UNIT + 12345,
    onProgress: (p) => progress.push(p.loaded),
  });
  assert.equal(f.id, 'done1');
  const puts = fetch.calls.filter((c) => c.method === 'PUT' && c.body);
  assert.deepEqual(
    puts.map((c) => c.headers.get('Content-Range')),
    [
      `bytes 0-${CHUNK_UNIT - 1}/${total}`,
      `bytes ${CHUNK_UNIT}-${2 * CHUNK_UNIT - 1}/${total}`,
      `bytes ${CHUNK_UNIT}-${2 * CHUNK_UNIT - 1}/${total}`,
      `bytes ${2 * CHUNK_UNIT}-${total - 1}/${total}`,
    ],
  );
  for (const c of puts.slice(0, -1)) assert.equal(c.body.size % CHUNK_UNIT, 0);
  assert.equal(puts.at(-1).body.size, 1000);
  assert.equal(puts[0].url, session);
  assert.equal(progress.at(-1), total);
});

test('resumable: a short Range (server kept part of a chunk) resends from there', async () => {
  const total = CHUNK_UNIT * 2;
  const { drive, fetch } = makeDrive([
    () => new Response(null, { status: 200, headers: { Location: 'https://upload.example/s3' } }),
    () => new Response(null, { status: 308, headers: { Range: 'bytes=0-99' } }),
    () => json({ id: 'ok' }, 201),
  ]);
  await drive.uploadResumable('p', 'y.pdf', new Blob([new Uint8Array(total)]), 'application/pdf', { chunkSize: total });
  const puts = fetch.calls.filter((c) => c.method === 'PUT');
  assert.equal(puts[1].headers.get('Content-Range'), `bytes 100-${total - 1}/${total}`);
});

test('resumable: without a readable Location it falls back to multipart', async () => {
  const { drive, fetch } = makeDrive([
    () => new Response(null, { status: 200 }),
    () => json({ id: 'mp' }),
  ]);
  const f = await drive.uploadResumable('p', 'z.pdf', new Blob([new Uint8Array(10)]), 'application/pdf');
  assert.equal(f.id, 'mp');
  assert.match(fetch.calls[1].url, /uploadType=multipart/);
});

test('resumable: an expired session is reported', async () => {
  const { drive } = makeDrive([
    () => new Response(null, { status: 200, headers: { Location: 'https://upload.example/s4' } }),
    () => json({ error: { message: 'gone' } }, 410),
  ]);
  await assert.rejects(
    drive.uploadResumable('p', 'z.pdf', new Blob([new Uint8Array(10)]), 'application/pdf'),
    (e) => e.code === 'upload-expired',
  );
});

test('about returns the user', async () => {
  const { drive, fetch } = makeDrive([() => json({ user: { emailAddress: 'a@b.c', displayName: 'A' } })]);
  assert.deepEqual(await drive.about(), { emailAddress: 'a@b.c', displayName: 'A' });
  assert.match(decodeURIComponent(fetch.calls[0].url), /fields=user\(emailAddress,displayName\)/);
});

test('deleteFile sends DELETE files/<id>; a 404 comes back as status 404; network failures are retried', async () => {
  const { drive, fetch } = makeDrive([() => new Response(null, { status: 204 })]);
  assert.deepEqual(await drive.deleteFile('fold er'), { serverTime: null }, 'no Date header: no server time');
  assert.equal(fetch.calls[0].method, 'DELETE');
  assert.equal(fetch.calls[0].url, 'https://www.googleapis.com/drive/v3/files/fold%20er');
  const gone = makeDrive([() => json({ error: { message: 'File not found' } }, 404)]);
  await assert.rejects(gone.drive.deleteFile('x'), (e) => e.status === 404);
  const flaky = makeDrive([
    () => {
      throw new TypeError('offline');
    },
    () => new Response(null, { status: 204 }),
  ]);
  await flaky.drive.deleteFile('x');
  assert.equal(flaky.fetch.calls.length, 2);
  const denied = makeDrive([() => json({ error: { message: 'Insufficient permissions', errors: [{ reason: 'insufficientFilePermissions' }] } }, 403)]);
  await assert.rejects(denied.drive.deleteFile('x'), (e) => e.status === 403);
});

test("deleteFile returns Drive's clock from the Date header (for the removed tombstone)", async () => {
  const dated = makeDrive([() => new Response(null, { status: 204, headers: { Date: 'Tue, 08 Dec 2026 12:00:00 GMT' } })]);
  assert.deepEqual(await dated.drive.deleteFile('x'), { serverTime: '2026-12-08T12:00:00.000Z' });
  const junk = makeDrive([() => new Response(null, { status: 204, headers: { Date: 'soon' } })]);
  assert.deepEqual(await junk.drive.deleteFile('x'), { serverTime: null });
});
