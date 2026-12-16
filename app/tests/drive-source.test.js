import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DriveSource, makeDeviceId, SourceError } from '../js/source.js';
import { DriveError, FOLDER_MIME } from '../js/drive.js';
import { MemoryStorage, rawManifest, rawTiming } from './helpers.js';

// ---------------------------------------------------------------- an in-memory Drive

/** Split a Drive query on top-level " and " and evaluate the clauses DriveSource uses. */
function parseQuery(q) {
  const clauses = [];
  let cur = '';
  let inStr = false;
  for (let i = 0; i < q.length; i++) {
    const ch = q[i];
    if (inStr && ch === '\\') {
      cur += ch + q[++i];
      continue;
    }
    if (ch === "'") inStr = !inStr;
    if (!inStr && q.startsWith(' and ', i)) {
      clauses.push(cur.trim());
      cur = '';
      i += 4;
      continue;
    }
    cur += ch;
  }
  clauses.push(cur.trim());
  const lit = (s) => s.trim().slice(1, -1).replace(/\\(.)/g, '$1');
  return clauses.map((c) => {
    let m;
    if ((m = /^'(.*)' in parents$/.exec(c))) {
      const id = lit(`'${m[1]}'`);
      return (f) => f.parents.includes(id);
    }
    if ((m = /^(name|mimeType)\s*(=|!=)\s*('.*')$/.exec(c))) {
      const [, key, op, v] = m;
      const val = lit(v);
      return op === '=' ? (f) => f[key] === val : (f) => f[key] !== val;
    }
    if (c === 'trashed=false') return (f) => !f.trashed;
    throw new Error(`fake drive: unsupported clause ${c}`);
  });
}

class FakeDrive {
  constructor() {
    this.files = new Map();
    this.seq = 0;
    this.calls = [];
    this.fail = null; // (method, args) => Error | undefined
  }
  add({ name, parent = 'root', folder = false, content = '', modifiedTime = '2026-12-01T10:00:00.000Z', createdTime = modifiedTime }) {
    const id = `f${++this.seq}`;
    this.files.set(id, {
      id,
      name,
      parents: [parent],
      mimeType: folder ? FOLDER_MIME : 'application/octet-stream',
      content,
      modifiedTime,
      createdTime,
      trashed: false,
    });
    return id;
  }
  _check(method, args) {
    this.calls.push({ method, args });
    const e = this.fail?.(method, args);
    if (e) throw e;
  }
  async list(q) {
    this._check('list', [q]);
    const tests = parseQuery(q);
    return [...this.files.values()].filter((f) => tests.every((t) => t(f))).map(({ content, trashed, ...meta }) => ({ ...meta }));
  }
  async getMedia(id, as) {
    this._check('getMedia', [id, as]);
    const f = this.files.get(id);
    if (!f) throw new DriveError('File not found', { status: 404 });
    if (as === 'blob') return new Blob([f.content]);
    return f.content;
  }
  async uploadMultipart(parent, name, body, mime) {
    this._check('uploadMultipart', [parent, name, body, mime]);
    if (!this.files.has(parent) || this.files.get(parent).mimeType !== FOLDER_MIME) throw new DriveError('parent not found', { status: 404 });
    const id = this.add({ name, parent, content: typeof body === 'string' ? body : await body.text() });
    this.files.get(id).mimeType = mime;
    return { id, name };
  }
  async upload(parent, name, body, mime, o) {
    return this.uploadMultipart(parent, name, body, mime, o);
  }
  async updateMedia(id, body) {
    this._check('updateMedia', [id, body]);
    const f = this.files.get(id);
    if (!f) throw new DriveError('File not found', { status: 404 });
    f.content = body;
    return { id };
  }
  async deleteFile(id) {
    this._check('deleteFile', [id]);
    if (!this.files.has(id)) throw new DriveError('File not found', { status: 404 });
    // Like Drive: a folder goes with everything in it.
    const gone = new Set([id]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const f of this.files.values()) {
        if (!gone.has(f.id) && f.parents.some((p) => gone.has(p))) {
          gone.add(f.id);
          grew = true;
        }
      }
    }
    for (const g of gone) this.files.delete(g);
    return { serverTime: this.serverTime ?? null };
  }
  /** Calls of one method. */
  count(method) {
    return this.calls.filter((c) => c.method === method).length;
  }
}

/** The worker's tree with two items (one without a manifest yet). */
function world() {
  const d = new FakeDrive();
  const root = d.add({ name: 'Anagnostes', folder: true });
  const ids = {
    root,
    inbox: d.add({ name: 'Inbox', parent: root, folder: true }),
    library: d.add({ name: 'Library', parent: root, folder: true }),
    state: d.add({ name: 'state', parent: root, folder: true }),
    failed: d.add({ name: 'Failed', parent: root, folder: true }),
  };
  const book = d.add({ name: 'book-12345678', parent: ids.library, folder: true });
  ids.book = book;
  ids.bookManifest = d.add({
    name: 'manifest.json',
    parent: book,
    content: JSON.stringify(rawManifest()),
    modifiedTime: '2026-12-01T11:00:00.000Z',
  });
  d.add({ name: 'part-001.json', parent: book, content: JSON.stringify(rawTiming(10)) });
  d.add({ name: 'part-002.json', parent: book, content: JSON.stringify(rawTiming(5)) });
  ids.audio1 = d.add({ name: 'part-001.mp3', parent: book, content: 'AUDIO-1' });
  d.add({ name: 'part-002.mp3', parent: book, content: 'AUDIO-2' });
  // Still uploading: no manifest, so not an item yet.
  const partial = d.add({ name: 'half-00000000', parent: ids.library, folder: true });
  d.add({ name: 'part-001.mp3', parent: partial, content: 'x' });
  // A manifest outside Library is ignored.
  d.add({ name: 'manifest.json', parent: ids.failed, content: '{}' });
  return { d, ids };
}

function source(d, over = {}) {
  return new DriveSource({ drive: d, storage: new MemoryStorage(), deviceId: 'iphone-0a1b2c3d', deviceKind: 'iphone', ...over });
}

const entry = (part, updated, device = 'x') => ({ part, sentence: 0, offset: 1, speed: 1, finishedAt: null, updated, device });

// ---------------------------------------------------------------- tests

test('makeDeviceId: <kind>-<8 hex>, made once and kept', () => {
  const storage = new MemoryStorage();
  const id = makeDeviceId('iPhone', storage);
  assert.match(id, /^iphone-[0-9a-f]{8}$/);
  assert.equal(storage.getItem('anagnostes.device'), id);
  assert.equal(makeDeviceId('desktop', storage), id, 'the first id stays');
  assert.match(makeDeviceId('', new MemoryStorage()), /^device-[0-9a-f]{8}$/);
});

test('layout: found by name, cached in storage; missing tree -> code no-layout', async () => {
  const { d, ids } = world();
  const storage = new MemoryStorage();
  const s = source(d, { storage });
  await s.listInbox();
  const cached = JSON.parse(storage.getItem('anagnostes.drive.layout'));
  assert.deepEqual(cached, { root: ids.root, inbox: ids.inbox, library: ids.library, state: ids.state, failed: ids.failed });
  const q = d.calls.find((c) => c.method === 'list').args[0];
  assert.equal(q, `name='Anagnostes' and mimeType='${FOLDER_MIME}' and 'root' in parents and trashed=false`);

  // A second source on the same storage does not look the tree up again.
  const before = d.count('list');
  await source(d, { storage }).listInbox();
  assert.equal(d.count('list'), before + 1);

  const empty = source(new FakeDrive());
  await assert.rejects(empty.listItems(), (e) => e instanceof SourceError && e.code === 'no-layout');
});

test('layout: a stale cached id (404) is looked up again', async () => {
  const { d, ids } = world();
  const storage = new MemoryStorage();
  storage.setItem('anagnostes.drive.layout', JSON.stringify({ root: 'gone', inbox: 'gone-inbox', library: 'gone', state: 'gone' }));
  const s = source(d, { storage });
  d.fail = (method, [q]) => (method === 'list' && q.includes("'gone-inbox'") ? new DriveError('File not found', { status: 404 }) : undefined);
  d.add({ name: 'Notes.txt', parent: ids.inbox, createdTime: '2026-12-02T09:00:00.000Z' });
  const inbox = await s.listInbox();
  assert.deepEqual(inbox.map((x) => x.name), ['Notes.txt']);
  assert.equal(JSON.parse(storage.getItem('anagnostes.drive.layout')).inbox, ids.inbox);
});

test('listItems: Library folders with a manifest, id = folder name, manifestUpdated = modifiedTime', async () => {
  const { d } = world();
  const s = source(d);
  const items = await s.listItems();
  assert.deepEqual(items, [{ id: 'book-12345678', manifestUpdated: '2026-12-01T11:00:00.000Z', versions: [] }]);
  const manifestQueries = d.calls.filter((c) => c.method === 'list' && c.args[0].startsWith("name='manifest.json'"));
  assert.equal(manifestQueries.length, 1, 'one query for every manifest');
});

test('getManifest / getTiming / getAudio list the item folder once', async () => {
  const { d } = world();
  const s = source(d);
  await s.listItems();
  const m = await s.getManifest('book-12345678');
  assert.equal(m.title, 'A Book');
  const listsAfterManifest = d.count('list');
  const t1 = await s.getTiming('book-12345678', 1);
  const t2 = await s.getTiming('book-12345678', 2);
  const audio = await s.getAudio('book-12345678', 1);
  assert.equal(t1.sentences.length, 10);
  assert.equal(t2.sentences.length, 5);
  assert.equal(await audio.text(), 'AUDIO-1');
  assert.equal(d.count('list'), listsAfterManifest, 'no more folder listings');
  await assert.rejects(s.getAudio('book-12345678', 3), /no part 3/);
});

test('a changed manifest drops the item cache (reconversion replaced the parts)', async () => {
  const { d, ids } = world();
  const s = source(d);
  await s.listItems();
  await s.getManifest('book-12345678');
  await s.getAudio('book-12345678', 1);
  // Reconversion: new part-001.mp3 file id, new manifest time.
  d.files.delete(ids.audio1);
  d.add({ name: 'part-001.mp3', parent: ids.book, content: 'AUDIO-1-NEW' });
  d.files.get(ids.bookManifest).modifiedTime = '2026-12-02T08:00:00.000Z';
  const items = await s.listItems();
  assert.equal(items[0].manifestUpdated, '2026-12-02T08:00:00.000Z');
  assert.equal(await (await s.getAudio('book-12345678', 1)).text(), 'AUDIO-1-NEW');
});

test('a part file replaced since the listing (404) is found again', async () => {
  const { d, ids } = world();
  const s = source(d);
  await s.listItems();
  await s.getManifest('book-12345678');
  d.files.delete(ids.audio1);
  d.add({ name: 'part-001.mp3', parent: ids.book, content: 'AUDIO-1-B' });
  assert.equal(await (await s.getAudio('book-12345678', 1)).text(), 'AUDIO-1-B');
});

test('getManifest works before listItems (item opened after a reload)', async () => {
  const { d } = world();
  const s = source(d);
  assert.equal((await s.getManifest('book-12345678')).id, 'book-12345678');
  await assert.rejects(s.getManifest('nope-00000000'), (e) => e.status === 404);
});

test('readProgress merges every device file and skips a bad one', async () => {
  const { d, ids } = world();
  d.add({
    name: 'progress-iphone-0a1b2c3d.json',
    parent: ids.state,
    content: JSON.stringify({ version: 1, items: { a: entry(1, '2026-12-01T10:00:00Z', 'iphone'), b: entry(2, '2026-12-01T12:00:00Z', 'iphone') } }),
  });
  d.add({
    name: 'progress-desktop-11112222.json',
    parent: ids.state,
    content: JSON.stringify({ version: 1, items: { a: entry(3, '2026-12-01T11:00:00Z', 'desktop'), c: entry(1, '2026-12-01T09:00:00Z', 'desktop') } }),
  });
  d.add({ name: 'progress-broken-33334444.json', parent: ids.state, content: '{not json' });
  d.add({ name: 'notes.txt', parent: ids.state, content: 'ignored' });
  const s = source(d);
  const warn = console.warn;
  const warned = [];
  console.warn = (m) => warned.push(m);
  let result;
  try {
    result = await s.readProgress();
  } finally {
    console.warn = warn;
  }
  assert.equal(result.etag, null);
  assert.deepEqual(Object.keys(result.file.items).sort(), ['a', 'b', 'c']);
  assert.equal(result.file.items.a.part, 3, 'newest updated wins');
  assert.equal(result.file.items.b.part, 2);
  assert.equal(warned.length, 1);
  assert.ok(!d.calls.some((c) => c.method === 'getMedia' && d.files.get(c.args[0])?.name === 'notes.txt'));
});

test('readProgress with no files is empty', async () => {
  const { d } = world();
  assert.deepEqual((await source(d).readProgress()).file, { version: 1, items: {} });
});

test('writeProgress creates this device file once, then overwrites only it', async () => {
  const { d, ids } = world();
  const otherId = d.add({ name: 'progress-desktop-11112222.json', parent: ids.state, content: '{"version":1,"items":{}}' });
  const s = source(d);
  const f1 = { version: 1, items: { a: entry(1, '2026-12-01T10:00:00Z') } };
  await s.writeProgress(f1);
  const mine = [...d.files.values()].filter((f) => f.name === 'progress-iphone-0a1b2c3d.json');
  assert.equal(mine.length, 1);
  assert.deepEqual(mine[0].parents, [ids.state]);
  assert.deepEqual(JSON.parse(mine[0].content), f1);
  assert.equal(d.count('uploadMultipart'), 1);

  const f2 = { version: 1, items: { a: entry(2, '2026-12-01T11:00:00Z') } };
  await s.writeProgress(f2);
  assert.equal(d.count('uploadMultipart'), 1, 'no second file');
  const updates = d.calls.filter((c) => c.method === 'updateMedia');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].args[0], mine[0].id);
  assert.deepEqual(JSON.parse(mine[0].content), f2);
  assert.equal(d.files.get(otherId).content, '{"version":1,"items":{}}', 'other devices untouched');

  // A fresh page finds the existing file by name instead of creating another.
  await source(d).writeProgress(f1);
  assert.equal(d.count('uploadMultipart'), 1);
});

test('writeProgress recreates its file if it was deleted', async () => {
  const { d } = world();
  const s = source(d);
  await s.writeProgress({ version: 1, items: {} });
  const id = [...d.files.values()].find((f) => f.name.startsWith('progress-')).id;
  d.files.delete(id);
  await s.writeProgress({ version: 1, items: {} });
  assert.equal(d.count('uploadMultipart'), 2);
});

test('listInbox strips tags and names reconvert requests', async () => {
  const { d, ids } = world();
  d.add({ name: '[fr][expressive:me] Le Phare.epub', parent: ids.inbox, createdTime: '2026-12-02T08:00:00.000Z' });
  d.add({ name: 'book-12345678.reconvert.json', parent: ids.inbox, createdTime: '2026-12-02T09:00:00.000Z' });
  d.add({ name: 'sub', parent: ids.inbox, folder: true });
  const rows = await source(d).listInbox();
  assert.deepEqual(rows, [
    { name: 'Le Phare.epub', created: '2026-12-02T08:00:00.000Z' },
    { name: 'book-12345678 (new voice)', created: '2026-12-02T09:00:00.000Z' },
  ]);
});

test('upload: a file goes into Inbox with the prefixes', async () => {
  const { d, ids } = world();
  const file = new File(['epub bytes'], 'Le Phare.epub', { type: 'application/epub+zip' });
  const r = await source(d).upload(file, { engine: 'expressive', voice: 'me', language: 'fr', dialogue: false });
  assert.equal(r.name, '[fr][expressive:me][nodialogue] Le Phare.epub');
  assert.equal(r.displayName, 'Le Phare.epub');
  const f = d.files.get(r.id);
  assert.deepEqual(f.parents, [ids.inbox]);
  assert.equal(f.content, 'epub bytes');
  assert.equal(f.mimeType, 'application/epub+zip');
});

test('upload: a link becomes a .url shortcut', async () => {
  const { d } = world();
  const r = await source(d).upload('https://www.example.com/blog/a-post.html?x=1', { engine: 'simple' });
  assert.equal(r.name, '[simple] example.com-blog-a-post.url');
  assert.equal(d.files.get(r.id).content, '[InternetShortcut]\r\nURL=https://www.example.com/blog/a-post.html?x=1\r\n');
  await assert.rejects(source(d).upload('not a link'), /web link/);
});

test('requestReconvert writes <id>.reconvert.json into Inbox, once', async () => {
  const { d, ids } = world();
  const s = source(d);
  await s.requestReconvert('book-12345678', 'expressive', 'me');
  await s.requestReconvert('book-12345678', 'simple');
  const reqs = [...d.files.values()].filter((f) => f.name === 'book-12345678.reconvert.json');
  assert.equal(reqs.length, 1);
  assert.deepEqual(reqs[0].parents, [ids.inbox]);
  assert.deepEqual(JSON.parse(reqs[0].content), { action: 'reconvert', id: 'book-12345678', engine: 'simple' });
  await assert.rejects(s.requestReconvert('x', 'loud'), /unknown engine/);
});

test('auth errors pass through untouched', async () => {
  const { d } = world();
  d.fail = () => new DriveError('Not signed in', { auth: true, status: 401 });
  await assert.rejects(source(d).listItems(), (e) => e.auth === true);
});

test('overlapping first writes create one file, then PATCH it', async () => {
  const { d } = world();
  const s = source(d);
  const a = { version: 1, items: { a: entry(1, '2026-12-01T10:00:00Z') } };
  const b = { version: 1, items: { a: entry(2, '2026-12-01T11:00:00Z') } };
  await Promise.all([s.writeProgress(a), s.writeProgress(b)]);
  const mine = [...d.files.values()].filter((f) => f.name === 'progress-iphone-0a1b2c3d.json');
  assert.equal(mine.length, 1);
  assert.equal(d.count('uploadMultipart'), 1);
  assert.equal(d.count('updateMedia'), 1);
  assert.deepEqual(JSON.parse(mine[0].content), b, 'the later write lands last');
});

test('a failed progress write does not block the next one', async () => {
  const { d } = world();
  const s = source(d);
  let failOnce = true;
  d.fail = (method) => {
    if (method === 'uploadMultipart' && failOnce) {
      failOnce = false;
      return new DriveError('busy', { status: 503 });
    }
  };
  const first = s.writeProgress({ version: 1, items: {} });
  const second = s.writeProgress({ version: 1, items: { a: entry(1, '2026-12-01T10:00:00Z') } });
  await assert.rejects(first, (e) => e.status === 503);
  await second;
  assert.equal([...d.files.values()].filter((f) => f.name.startsWith('progress-')).length, 1);
});

test('clearCache forgets layout ids, item caches and the own progress file', async () => {
  const { d } = world();
  const storage = new MemoryStorage();
  const s = source(d, { storage });
  await s.listItems();
  await s.getManifest('book-12345678');
  await s.writeProgress({ version: 1, items: {} });
  assert.ok(storage.getItem('anagnostes.drive.layout'));
  s.clearCache();
  assert.equal(storage.getItem('anagnostes.drive.layout'), null);
  const before = d.count('list');
  await s.getAudio('book-12345678', 1); // manifest, folder and layout all looked up again
  assert.ok(d.count('list') >= before + 3);
  const lists = d.count('list');
  await s.writeProgress({ version: 1, items: {} });
  assert.equal(d.count('list'), lists + 1, 'own progress file looked up by name again');
  assert.equal(d.count('uploadMultipart'), 1, 'found, not created again');
});

test('a layout lookup that finishes after clearCache is not cached', async () => {
  const { d } = world();
  const storage = new MemoryStorage();
  const s = source(d, { storage });
  const p = s.listInbox();
  s.clearCache(); // e.g. signed out while the lookup ran
  await p;
  assert.equal(storage.getItem('anagnostes.drive.layout'), null);
});

test('getCover: the file manifest.cover names in the item folder, null without one', async () => {
  const { d, ids } = world();
  const s = source(d);
  await s.listItems();
  assert.equal(await s.getCover('book-12345678'), null, 'no cover in the manifest');
  d.files.get(ids.bookManifest).content = JSON.stringify(rawManifest({ cover: 'cover.jpg', color: '#1C2B4A' }));
  d.add({ name: 'cover.jpg', parent: ids.book, content: 'JPEG' });
  const m = await s.getManifest('book-12345678');
  assert.equal(m.cover, 'cover.jpg');
  assert.equal(m.color, '#1c2b4a');
  assert.equal(await (await s.getCover('book-12345678')).text(), 'JPEG');
});

// ---------------------------------------------------------------- shelves and worker status

const shelvesFile = (name, updated) => ({
  version: 1,
  shelves: { 's-00000001': { name, order: 1, updated, deleted: false } },
  members: { 's-00000001/book-12345678': { in: true, updated } },
});

test('readShelves merges every device shelves file; writeShelves owns one file', async () => {
  const { d, ids } = world();
  d.add({ name: 'shelves-desktop-11112222.json', parent: ids.state, content: JSON.stringify(shelvesFile('Desk', '2026-12-03T02:00:00Z')) });
  d.add({ name: 'shelves-ipad-33334444.json', parent: ids.state, content: JSON.stringify(shelvesFile('Pad', '2026-12-03T03:00:00Z')) });
  d.add({ name: 'shelves-broken-55556666.json', parent: ids.state, content: '{nope' });
  d.add({ name: 'progress-desktop-11112222.json', parent: ids.state, content: '{"version":1,"items":{}}' });
  const s = source(d);
  const merged = await s.readShelves();
  assert.equal(merged.shelves['s-00000001'].name, 'Pad', 'newest wins');
  assert.equal(merged.members['s-00000001/book-12345678'].in, true);

  await s.writeShelves(merged);
  await s.writeShelves(merged);
  const mine = [...d.files.values()].filter((f) => f.name === 'shelves-iphone-0a1b2c3d.json');
  assert.equal(mine.length, 1);
  assert.deepEqual(JSON.parse(mine[0].content), merged);
  assert.equal(d.count('uploadMultipart'), 1, 'created once, then overwritten');
  assert.deepEqual(await source(d).readShelves().then((f) => Object.keys(f.shelves)), ['s-00000001']);
});

test('readShelves with no files is empty', async () => {
  const { d } = world();
  assert.deepEqual(await source(d).readShelves(), { version: 1, shelves: {}, members: {} });
});

test('readWorkerStatus: parsed file, null without one or when invalid, found again after a replace', async () => {
  const { d, ids } = world();
  const s = source(d);
  assert.equal(await s.readWorkerStatus(), null);
  const status = { version: 1, state: 'converting', updated: '2026-12-03T02:15:03Z', current: { inbox: 'Dark Age.epub', item: 'dark-age-3503e678', part: 12, partsTotal: 56 }, queue: [] };
  const first = d.add({ name: 'worker-status.json', parent: ids.state, content: JSON.stringify(status) });
  assert.equal((await s.readWorkerStatus()).current.part, 12);
  const lists = d.count('list');
  await s.readWorkerStatus();
  assert.equal(d.count('list'), lists, 'the file id is kept between polls');
  d.files.delete(first);
  d.add({ name: 'worker-status.json', parent: ids.state, content: JSON.stringify({ ...status, current: { ...status.current, part: 13 } }) });
  assert.equal((await s.readWorkerStatus()).current.part, 13);
  const bad = [...d.files.values()].find((f) => f.name === 'worker-status.json');
  bad.content = '{"state":"dreaming"}';
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await s.readWorkerStatus(), null);
  } finally {
    console.warn = warn;
  }
});

// ---------------------------------------------------------------- deleting an item everywhere

test('deleteItem deletes Library/<id>/ with everything in it in one call', async () => {
  const { d, ids } = world();
  d.add({ name: 'source', parent: ids.book, folder: true });
  const s = source(d);
  await s.listItems();
  assert.deepEqual(await s.deleteItem('book-12345678'), { alreadyGone: false, serverTime: null });
  assert.equal(d.count('deleteFile'), 1);
  assert.deepEqual(d.calls.find((c) => c.method === 'deleteFile').args, [ids.book]);
  assert.equal(d.files.has(ids.bookManifest), false);
  assert.deepEqual(await s.listItems(), []);
  assert.ok(d.files.has(ids.library), 'the Library itself stays');
});

test('deleteItem: a folder already gone counts as deleted; 403 and network errors pass through', async () => {
  const { d } = world();
  const s = source(d);
  assert.deepEqual(await s.deleteItem('nothing-00000000'), { alreadyGone: true, serverTime: null });
  assert.equal(d.count('deleteFile'), 0);
  // Listed, then deleted elsewhere before our call: Drive answers 404.
  d.fail = (method) => (method === 'deleteFile' ? new DriveError('File not found', { status: 404 }) : undefined);
  assert.deepEqual(await s.deleteItem('book-12345678'), { alreadyGone: true, serverTime: null });
  d.fail = (method) => (method === 'deleteFile' ? new DriveError('Insufficient permissions', { status: 403 }) : undefined);
  await assert.rejects(s.deleteItem('book-12345678'), (e) => e.status === 403);
  d.fail = (method) => (method === 'deleteFile' ? new DriveError('Google Drive is not reachable.', { code: 'network' }) : undefined);
  await assert.rejects(s.deleteItem('book-12345678'), (e) => e.code === 'network');
  d.fail = () => new DriveError('Not signed in', { auth: true, status: 401 });
  await assert.rejects(s.deleteItem('book-12345678'), (e) => e.auth === true);
});

test('deleteItem removes a waiting reconvert request first, so the PC cannot bring the item back', async () => {
  const { d, ids } = world();
  const req = d.add({ name: 'book-12345678.reconvert.json', parent: ids.inbox, content: '{"action":"reconvert"}' });
  const other = d.add({ name: 'other-87654321.reconvert.json', parent: ids.inbox, content: '{}' });
  d.serverTime = '2026-12-08T12:00:00.000Z';
  const s = source(d);
  assert.deepEqual(await s.deleteItem('book-12345678'), { alreadyGone: false, serverTime: '2026-12-08T12:00:00.000Z' });
  const order = d.calls.filter((c) => c.method === 'deleteFile').map((c) => c.args[0]);
  assert.deepEqual(order, [req, ids.book]);
  assert.ok(d.files.has(other), 'other requests stay');
  // Only the request left (folder already gone): still removed, and the item counts as gone.
  const { d: d2, ids: ids2 } = world();
  d2.deleteFile(ids2.book);
  const req2 = d2.add({ name: 'book-12345678.reconvert.json', parent: ids2.inbox });
  assert.deepEqual(await source(d2).deleteItem('book-12345678'), { alreadyGone: true, serverTime: null });
  assert.equal(d2.files.has(req2), false);
});

test('deleteItem deletes every Library folder with exactly that name, and nothing outside Library', async () => {
  const { d, ids } = world();
  const twin = d.add({ name: 'book-12345678', parent: ids.library, folder: true });
  const elsewhere = d.add({ name: 'book-12345678', parent: ids.failed, folder: true });
  const s = source(d);
  assert.equal((await s.deleteItem('book-12345678')).alreadyGone, false);
  assert.equal(d.files.has(ids.book), false);
  assert.equal(d.files.has(twin), false);
  assert.ok(d.files.has(elsewhere));
  assert.equal(d.count('deleteFile'), 2);
});

test('deleteItem refuses anything that is not an item id before calling Drive', async () => {
  const { d } = world();
  const s = source(d);
  for (const bad of ['', 'Book-12345678', 'book-1234567', 'book-1234567g', "x' or name!='", '../x-12345678', `${'a'.repeat(41)}-12345678`, null]) {
    await assert.rejects(s.deleteItem(bad), (e) => e instanceof SourceError, String(bad));
  }
  assert.equal(d.calls.length, 0);
  // The shortest valid id (empty slug) passes validation.
  assert.deepEqual(await s.deleteItem('-0123abcd'), { alreadyGone: true, serverTime: null });
});

// ---------------------------------------------------------------- pronunciations (§2.7)

const pronFile = (say, updated) => ({ version: 1, entries: { 'en:Mustang': { say, updated, deleted: false } } });

test('readPronunciations merges every device file; writePronunciations owns one file', async () => {
  const { d, ids } = world();
  d.add({ name: 'pronunciations-desktop-11112222.json', parent: ids.state, content: JSON.stringify(pronFile('mus tang', '2026-12-08T01:00:00Z')) });
  d.add({ name: 'pronunciations-ipad-33334444.json', parent: ids.state, content: JSON.stringify(pronFile('mustang', '2026-12-08T02:00:00Z')) });
  d.add({ name: 'pronunciations-broken-55556666.json', parent: ids.state, content: '{nope' });
  d.add({ name: 'shelves-desktop-11112222.json', parent: ids.state, content: '{"version":1}' });
  const s = source(d);
  const merged = await s.readPronunciations();
  assert.deepEqual(Object.keys(merged.entries), ['en:Mustang']);
  assert.equal(merged.entries['en:Mustang'].say, 'mustang', 'newest wins');
  await s.writePronunciations(merged);
  await s.writePronunciations(merged);
  const mine = [...d.files.values()].filter((f) => f.name === 'pronunciations-iphone-0a1b2c3d.json');
  assert.equal(mine.length, 1);
  assert.deepEqual(JSON.parse(mine[0].content), merged);
  assert.equal(d.count('uploadMultipart'), 1, 'created once, then overwritten');
  assert.deepEqual(await source(d).readPronunciations().then((f) => f.entries['en:Mustang'].say), 'mustang');
  const { d: empty } = world();
  assert.deepEqual(await source(empty).readPronunciations(), { version: 1, entries: {} });
});

// ---------------------------------------------------------------- voice versions (§2.1, §2.3)

/** world() plus Library/book/voices/simple-am_adam/ with a manifest, and an empty version folder. */
function versionWorld() {
  const w = world();
  const { d, ids } = w;
  ids.voices = d.add({ name: 'voices', parent: ids.book, folder: true });
  ids.adam = d.add({ name: 'simple-am_adam', parent: ids.voices, folder: true });
  d.add({
    name: 'manifest.json',
    parent: ids.adam,
    content: JSON.stringify(rawManifest({ engine: 'simple', voice: 'am_adam' })),
    modifiedTime: '2026-12-02T11:00:00.000Z',
  });
  d.add({ name: 'part-001.mp3', parent: ids.adam, content: 'ADAM-1' });
  d.add({ name: 'part-001.json', parent: ids.adam, content: JSON.stringify(rawTiming(10)) });
  // Still uploading: no manifest yet, so not a version yet.
  d.add({ name: 'simple-af_heart', parent: ids.voices, folder: true });
  return w;
}

test('listItems lists each item’s voice versions; media keys read from voices/<vkey>/', async () => {
  const { d } = versionWorld();
  const s = source(d, { voiceVersions: true });
  const items = await s.listItems();
  assert.deepEqual(items, [
    { id: 'book-12345678', manifestUpdated: '2026-12-01T11:00:00.000Z', versions: [{ variant: 'simple-am_adam', manifestUpdated: '2026-12-02T11:00:00.000Z' }] },
  ]);
  const m = await s.getManifest('book-12345678~simple-am_adam');
  assert.equal(m.voice, 'am_adam');
  assert.equal(await (await s.getAudio('book-12345678~simple-am_adam', 1)).text(), 'ADAM-1');
  assert.equal((await s.getTiming('book-12345678~simple-am_adam', 1)).sentences.length, 10);
});

test('deleteVersion deletes voices/<vkey>/ only; gone already counts as deleted', async () => {
  const { d, ids } = versionWorld();
  const s = source(d, { voiceVersions: true });
  await s.listItems();
  assert.deepEqual(await s.deleteVersion('book-12345678', 'simple-am_adam'), { alreadyGone: false, serverTime: null });
  assert.equal(d.files.has(ids.adam), false);
  assert.equal(d.files.has(ids.bookManifest), true, 'the item stays');
  assert.equal(d.files.has(ids.voices), true);
  assert.deepEqual(await s.deleteVersion('book-12345678', 'simple-am_adam'), { alreadyGone: true, serverTime: null });
  await assert.rejects(s.deleteVersion('book-12345678', '../x'));
  await assert.rejects(s.deleteVersion('../x', 'simple-am_adam'));
});

test('requestVoice writes <id>.voice.json; the same voice again replaces it, another is busy', async () => {
  const { d, ids } = world();
  const s = source(d, { voiceVersions: true });
  await s.requestVoice('book-12345678', 'simple', 'am_adam');
  await s.requestVoice('book-12345678', 'simple', 'am_adam');
  const reqs = [...d.files.values()].filter((f) => f.name === 'book-12345678.voice.json');
  assert.equal(reqs.length, 1);
  assert.deepEqual(reqs[0].parents, [ids.inbox]);
  assert.deepEqual(JSON.parse(reqs[0].content), { action: 'voice', id: 'book-12345678', engine: 'simple', voice: 'am_adam' });
  await assert.rejects(s.requestVoice('book-12345678', 'simple', 'af_heart'), (e) => e instanceof SourceError && e.code === 'busy');
  await assert.rejects(s.requestVoice('book-12345678', 'loud', 'x'));
});

test('requestReconvert passes the variant of the version to re-read', async () => {
  const { d } = world();
  await source(d, { voiceVersions: true }).requestReconvert('book-12345678', 'simple', 'am_adam', 'simple-am_adam');
  const f = [...d.files.values()].find((x) => x.name === 'book-12345678.reconvert.json');
  assert.equal(JSON.parse(f.content).variant, 'simple-am_adam');
});

test('voice versions off (config.js default): no voices/ listing, no variant, no voice requests', async () => {
  const { d } = versionWorld();
  const s = source(d);
  assert.equal(s.voiceVersions, false);
  const items = await s.listItems();
  assert.deepEqual(items, [{ id: 'book-12345678', manifestUpdated: '2026-12-01T11:00:00.000Z', versions: [] }]);
  const queries = d.calls.filter((c) => c.method === 'list').map((c) => c.args[0]);
  assert.ok(!queries.some((q) => q.startsWith('mimeType=')), 'no listing of every folder');
  await s.requestReconvert('book-12345678', 'simple', 'am_adam', 'simple-am_adam');
  const f = [...d.files.values()].find((x) => x.name === 'book-12345678.reconvert.json');
  assert.deepEqual(JSON.parse(f.content), { action: 'reconvert', id: 'book-12345678', engine: 'simple', voice: 'am_adam' });
  await assert.rejects(s.requestVoice('book-12345678', 'simple', 'am_adam'), (e) => e instanceof SourceError && e.code === 'unsupported');
  assert.ok(![...d.files.values()].some((x) => x.name.endsWith('.voice.json')));
});

test('bookmarks: every device file read and merged; only our own one written', async () => {
  const { d, ids } = world();
  const other = { version: 1, bookmarks: { 'b-00000001': { item: 'book-12345678', part: 1, sentence: 2, color: 'blue', note: '', text: 'x', created: '2026-12-01T00:00:00Z', updated: '2026-12-01T00:00:00Z', deleted: false } } };
  d.add({ name: 'bookmarks-desktop-11111111.json', parent: ids.state, content: JSON.stringify(other) });
  d.add({ name: 'bookmarks-bad.json', parent: ids.state, content: '{}' });
  const s = source(d);
  const merged = await s.readBookmarks(); // every device's file, merged; bad ones read as empty
  assert.deepEqual(Object.keys(merged.bookmarks), ['b-00000001']);
  assert.equal(merged.bookmarks['b-00000001'].color, 'blue');
  await s.writeBookmarks(other);
  await s.writeBookmarks(other);
  const mine = [...d.files.values()].filter((f) => f.name === 'bookmarks-iphone-0a1b2c3d.json');
  assert.equal(mine.length, 1);
  assert.deepEqual(mine[0].parents, [ids.state]);
});
