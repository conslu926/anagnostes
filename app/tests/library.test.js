import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripTags,
  formatDuration,
  formatRelative,
  progressLabel,
  itemState,
  downloadState,
  buildShelves,
  inboxRows,
  chapterAt,
  timeLeftLabel,
  continueCard,
  createLibrary,
  convertingInfo,
  convertingLabel,
  sortCards,
  nextSort,
  shelfSummaries,
  countLabel,
  etaLabel,
  workerStatusLine,
  waitingRows,
  rememberInboxItem,
  pruneInboxItems,
  voicesLabel,
} from '../js/ui/library.js';
import { createShelf, setMember, emptyShelves, customShelves, itemShelves } from '../js/shelves.js';
import { parseManifest } from '../js/formats.js';
import { TONES } from '../js/tone.js';
import { rawManifest } from './helpers.js';
import { FakeDocument } from './fakedom.js';

test('stripTags removes Inbox tag prefixes only', () => {
  assert.equal(stripTags('[fr] Le Phare.epub'), 'Le Phare.epub');
  assert.equal(stripTags('[fr][expressive:me] [nodialogue]The Ferry.epub'), 'The Ferry.epub');
  assert.equal(stripTags('Notes [draft].txt'), 'Notes [draft].txt');
  assert.equal(stripTags('Plain.pdf'), 'Plain.pdf');
  assert.equal(stripTags('[fr]'), '[fr]', 'never empty');
  // Like the worker: stop at the first tag it does not know.
  assert.equal(stripTags('[draft] Notes.txt'), '[draft] Notes.txt');
  assert.equal(stripTags('[fr][draft] Notes.txt'), '[draft] Notes.txt');
  assert.equal(stripTags('[EN][Simple] Notes.txt'), 'Notes.txt');
});

test('formatDuration', () => {
  assert.equal(formatDuration(3 * 3600 + 12 * 60), '3 h 12 min');
  assert.equal(formatDuration(45 * 60), '45 min');
  assert.equal(formatDuration(3600), '1 h');
  assert.equal(formatDuration(3599.9), '1 h');
  assert.equal(formatDuration(89), '1 min');
  assert.equal(formatDuration(17.4), '< 1 min');
  assert.equal(formatDuration(0), '0 min');
  assert.equal(formatDuration(NaN), '0 min');
});

test('formatRelative', () => {
  const now = new Date('2026-12-02T12:00:00');
  const ago = (s) => new Date(now.getTime() - s * 1000).toISOString();
  assert.equal(formatRelative(ago(20), now), 'just now');
  assert.equal(formatRelative(ago(120), now), '2 min ago');
  assert.equal(formatRelative(ago(3 * 3600 + 5), now), '3 h ago');
  assert.equal(formatRelative(ago(30 * 3600), now), 'yesterday');
  assert.equal(formatRelative(ago(4 * 86400), now), '4 days ago');
  assert.equal(formatRelative(new Date('2026-11-12T09:00:00'), now), '12 Nov');
  assert.equal(formatRelative(new Date('2025-11-12T09:00:00'), now), '12 Nov 2025');
  assert.equal(formatRelative(ago(-60), now), 'just now', 'clock skew: future counts as now');
  assert.equal(formatRelative('garbage', now), '');
});

test('progressLabel', () => {
  assert.equal(progressLabel(0), 'Not started');
  assert.equal(progressLabel(0.42), '42%');
  assert.equal(progressLabel(0.001), '1%');
  assert.equal(progressLabel(0.999), '99%');
  assert.equal(progressLabel(1), '99%', 'only finishedAt makes an item finished');
  assert.equal(progressLabel(0.5, true), 'Finished');
});

const M = (over = {}) => parseManifest(rawManifest(over)); // 150 s: part 1 100 s, part 2 50 s
const entry = (over = {}) => ({ part: 1, sentence: 0, offset: 30, speed: 1, finishedAt: null, updated: '2026-12-01T10:00:00Z', device: 'x', ...over });

test('itemState and downloadState', () => {
  assert.equal(itemState(undefined, M()), 'new');
  assert.equal(itemState(entry({ offset: 0 }), M()), 'new');
  assert.equal(itemState(entry(), M()), 'progress');
  assert.equal(itemState(entry({ finishedAt: '2026-12-01T11:00:00Z' }), M()), 'finished');
  assert.equal(downloadState({ complete: true }, { playable: false }).download, 'complete');
  assert.deepEqual(downloadState({ complete: false }, { playable: true }), { download: 'partial', downloadLabel: 'Partly downloaded' });
  assert.deepEqual(downloadState({ complete: false }, { playable: true, downloading: true }), { download: 'downloading', downloadLabel: 'Downloading…' });
  assert.equal(downloadState({ complete: false }, { downloading: true }).download, 'downloading');
  assert.deepEqual(downloadState({ complete: false }, { playable: false }), { download: 'waiting', downloadLabel: 'Waiting to download' });
  assert.equal(downloadState({ complete: false }, { playable: false, finished: true }).download, 'removed');
  assert.equal(downloadState({ complete: true }, { downloading: true }).download, 'complete');
});

function stored(id, { type = 'book', addedAt = '2026-12-01T00:00:00Z', complete = true, title = id, ...m } = {}) {
  return { id, manifest: M({ id, type, title, ...m }), manifestUpdated: 'v1', addedAt, complete };
}

test('buildShelves splits by type and orders: in progress, new, finished', () => {
  const items = [
    stored('new-old', { addedAt: '2026-11-01T00:00:00Z' }),
    stored('done', {}),
    stored('reading-earlier', {}),
    stored('new-recent', { addedAt: '2026-12-01T00:00:00Z' }),
    stored('reading-now', {}),
    stored('art', { type: 'article', language: 'fr', author: null, complete: false }),
  ];
  const progress = {
    version: 1,
    items: {
      'reading-earlier': entry({ updated: '2026-11-20T00:00:00Z' }),
      'reading-now': entry({ part: 2, offset: 26, updated: '2026-12-01T09:00:00Z' }),
      done: entry({ finishedAt: '2026-11-30T00:00:00Z' }),
    },
  };
  const { books, articles } = buildShelves(items, progress, new Set(['art']));
  assert.equal(buildShelves(items, progress, new Set(['art']), (id) => id === 'art').articles[0].download, 'downloading');
  assert.deepEqual(books.map((c) => c.id), ['reading-now', 'reading-earlier', 'new-recent', 'new-old', 'done']);
  const now = books[0];
  assert.equal(now.status, '84%'); // (100 + 26) / 150
  assert.equal(now.state, 'progress');
  assert.equal(now.duration, '3 min');
  assert.equal(now.author, 'An Author');
  assert.equal(books[2].status, 'Not started');
  assert.equal(books[4].status, 'Finished');
  assert.equal(books[4].fraction, 1);
  assert.equal(books[4].state, 'finished');
  assert.equal(articles.length, 1);
  assert.equal(articles[0].language, 'fr');
  assert.equal(articles[0].author, null);
  assert.equal(articles[0].download, 'partial');
  assert.equal(articles[0].downloadLabel, 'Partly downloaded');
  assert.ok(!('sortTime' in now), 'internal sort key not leaked');
});

test('buildShelves with nothing', () => {
  assert.deepEqual(buildShelves([], { version: 1, items: {} }), { books: [], articles: [] });
});

test('inboxRows: newest first, tags stripped', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const rows = inboxRows(
    [
      { name: '[fr] Old.epub', created: '2026-12-02T11:00:00Z' },
      { name: 'New.pdf', created: '2026-12-02T11:58:00Z' },
      { name: '', created: '2026-12-02T11:58:00Z' },
    ],
    now,
  );
  assert.deepEqual(rows, [
    { name: 'New.pdf', when: '2 min ago' },
    { name: 'Old.epub', when: '1 h ago' },
  ]);
  assert.deepEqual(inboxRows(undefined), []);
});

// ---------------------------------------------------------------- minimal DOM for createLibrary

function fakeStore(items, audio = new Set()) {
  return {
    listItems: async () => items,
    hasAudio: async (id, part) => audio.has(`${id}/${part}`),
  };
}

const fakeProgress = (file) => ({ read: () => file });

test('createLibrary: home lists shelves, Waiting for PC, and a shelf grid opens items', async () => {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  const opened = [];
  const shelvesOpened = [];
  const items = [stored('b1', { title: 'The Ferry' }), stored('a1', { type: 'article', language: 'fr', complete: false })];
  const lib = createLibrary(root, {
    store: fakeStore(items, new Set()),
    progress: fakeProgress({ version: 1, items: { b1: entry() } }),
    onOpen: (id) => opened.push(id),
    onOpenShelf: (id) => shelvesOpened.push(id),
    getInbox: async () => [{ name: '[fr] Queued.epub', created: new Date().toISOString() }],
  });
  await lib.refresh();
  const headings = root.all('lib-heading').map((h) => h.textContent);
  assert.deepEqual(headings, ['Waiting for PC', 'Shelves']);
  assert.equal(root.all('lib-inbox-name')[0].textContent, 'Queued.epub');
  assert.match(root.all('lib-inbox-when')[0].textContent, /^Waiting for PC · just now$/);
  const shelfCards = root.all('lib-shelf-card');
  assert.deepEqual(shelfCards.map((c) => c.dataset.shelf), ['books', 'articles']);
  assert.match(shelfCards[0].textContent, /Books 1 item/);
  shelfCards[1].all('lib-shelf-name')[0].click();
  assert.deepEqual(shelvesOpened, ['articles']);

  await lib.show({ shelf: 'books' });
  const tiles = () => root.all('lib-tile');
  assert.equal(root.all('lib-shelf-title')[0].textContent, 'Books');
  assert.equal(tiles().length, 1);
  assert.equal(tiles()[0].dataset.id, 'b1');
  assert.equal(tiles()[0].type, 'button');
  assert.match(tiles()[0].textContent, /The Ferry/);
  assert.equal(root.all('lib-bar-fill')[0].style.width, '20%'); // 30 / 150
  assert.equal(tiles()[0].all('cover--book').length, 1, 'Endpaper, 2:3');

  await lib.show({ shelf: 'articles' });
  assert.equal(tiles().length, 1);
  assert.match(tiles()[0].textContent, /FR/);
  assert.match(tiles()[0].textContent, /Waiting to download/);
  assert.equal(tiles()[0].all('cover--book').length, 1, 'an article without a cover: 2:3 Endpaper too');
  tiles()[0].all('lib-title')[0].click(); // a click anywhere on the tile opens it
  assert.deepEqual(opened, ['a1']);

  items.splice(1, 1); // the article disappears; its built-in shelf leaves home
  await lib.show({ shelf: null });
  assert.deepEqual(root.all('lib-shelf-card').map((c) => c.dataset.shelf), ['books']);

  lib.destroy();
  assert.equal(root.children.length, 0);
});

test('createLibrary: empty state, failing inbox, and refresh races', async () => {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  const items = [];
  const lib = createLibrary(root, {
    store: fakeStore(items),
    progress: fakeProgress({ version: 1, items: {} }),
    onOpen: () => {},
    getInbox: async () => {
      throw new Error('offline');
    },
  });
  await lib.refresh();
  assert.match(root.textContent, /No items yet\./);
  assert.match(root.textContent, /Converted items appear here automatically\./);

  // Two refreshes in flight: the last one's data is what shows.
  let release;
  const slow = new Promise((r) => (release = r));
  const store = {
    calls: 0,
    async listItems() {
      this.calls++;
      if (this.calls === 1) {
        await slow;
        return [stored('stale')];
      }
      return [stored('fresh')];
    },
    hasAudio: async () => false,
  };
  const root2 = doc.createElement('div');
  const lib2 = createLibrary(root2, { store, progress: fakeProgress({ version: 1, items: {} }), onOpen: () => {} });
  lib2.show({ shelf: 'books' });
  const first = lib2.refresh();
  await lib2.refresh();
  release();
  await first;
  assert.deepEqual(root2.all('lib-tile').map((c) => c.dataset.id), ['fresh']);
  lib.destroy();
  lib2.destroy();
});

test('createLibrary: a store error keeps the last render and does not throw', async () => {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  let fail = false;
  const store = {
    listItems: async () => {
      if (fail) throw Object.assign(new Error('lost'), { name: 'UnknownError' });
      return [stored('b1', { complete: false })];
    },
    hasAudio: async () => true,
  };
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a);
  try {
    const lib = createLibrary(root, {
      store,
      progress: fakeProgress({ version: 1, items: {} }),
      onOpen: () => {},
      isDownloading: (id) => id === 'b1',
    });
    await lib.show({ shelf: 'books' });
    assert.match(root.textContent, /Downloading…/);
    fail = true;
    await lib.refresh(); // resolves, no unhandled rejection
    assert.deepEqual(root.all('lib-tile').map((c) => c.dataset.id), ['b1']);
    assert.equal(warned.length, 1);
    lib.destroy();
  } finally {
    console.warn = warn;
  }
});

test('chapterAt and timeLeftLabel', () => {
  const m = M(); // toc: Part I + Chapter 1 at 1/0, Section at 1/5, Chapter 2 at 2/0
  assert.equal(chapterAt(m, entry({ part: 1, sentence: 0 })), 'Chapter 1', 'the deepest entry that starts there');
  assert.equal(chapterAt(m, entry({ part: 1, sentence: 7 })), 'Section');
  assert.equal(chapterAt(m, entry({ part: 2, sentence: 3 })), 'Chapter 2');
  assert.equal(chapterAt(M({ toc: [] }), entry({ part: 2, sentence: 0 })), 'Two', 'no TOC: the part title');
  const hour = M({ totalDuration: 3600, toc: [], parts: [{ index: 1, title: 'One', audio: 'a.mp3', timing: 'a.json', duration: 3600 }] });
  assert.equal(timeLeftLabel(hour, entry({ offset: 1800 })), '30 min left');
  assert.equal(timeLeftLabel(hour, entry({ offset: 1800, speed: 1.5 })), '20 min left', 'at the saved speed');
});

test('continueCard: the started, unfinished item with the newest progress', () => {
  const items = [
    stored('older', { title: 'Older' }),
    stored('newer', { title: 'Newer', type: 'article', color: '#1f3a2e', cover: 'cover.jpg' }),
    stored('done', {}),
    stored('fresh', {}),
  ];
  const progress = {
    version: 1,
    items: {
      older: entry({ updated: '2026-12-01T08:00:00Z' }),
      newer: entry({ part: 1, sentence: 6, offset: 60, updated: '2026-12-01T09:00:00Z' }),
      done: entry({ finishedAt: '2026-12-01T10:00:00Z', updated: '2026-12-01T10:00:00Z' }),
      fresh: entry({ offset: 0, updated: '2026-12-01T11:00:00Z' }),
    },
  };
  const c = continueCard(items, progress);
  assert.equal(c.id, 'newer');
  assert.equal(c.type, 'article');
  assert.equal(c.tone, '#1f3a2e');
  assert.equal(c.cover, 'cover.jpg');
  assert.equal(c.chapter, 'Section');
  assert.equal(c.status, '40%');
  assert.equal(c.left, '2 min left'); // 90 s
  assert.equal(continueCard(items, { version: 1, items: { done: progress.items.done } }), null);
  assert.equal(continueCard([], progress), null);
  assert.ok(TONES.includes(continueCard(items, { version: 1, items: { older: progress.items.older } }).tone));
});

test('createLibrary: Continue card opens, its play button opens and plays', async () => {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  const opened = [];
  const lib = createLibrary(root, {
    store: fakeStore([stored('b1', { title: 'The Ferry' })]),
    progress: fakeProgress({ version: 1, items: { b1: entry() } }),
    onOpen: (id, opts) => opened.push([id, opts ?? null]),
  });
  await lib.refresh();
  const card = root.all('lib-continue-card')[0];
  assert.ok(card, 'continue card shown');
  assert.ok(TONES.includes(card.style['--tone']));
  assert.match(card.textContent, /The Ferry/);
  assert.match(card.textContent, /Chapter 1/);
  assert.match(card.textContent, /20%/);
  assert.match(card.textContent, /2 min left/);
  root.all('lib-continue-open')[0].all('lib-title')[0].click();
  const play = root.all('lib-play')[0];
  assert.equal(play.tagName, 'BUTTON');
  assert.equal(play.attrs['aria-label'], 'Play The Ferry');
  play.click();
  assert.deepEqual(opened, [
    ['b1', null],
    ['b1', { play: true }],
  ]);
  lib.destroy();
});

test('createLibrary: stored covers become images, read once, released on destroy', async () => {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  const items = [stored('b1', { title: 'The Ferry', cover: 'cover.jpg' }), stored('b2', { title: 'No Cover' })];
  const reads = [];
  const covers = new Map();
  const store = {
    ...fakeStore(items),
    getCover: async (id) => {
      reads.push(id);
      return covers.get(id);
    },
  };
  const made = [];
  const revoked = [];
  const URL0 = globalThis.URL;
  globalThis.URL = class extends URL0 {
    static createObjectURL(b) {
      made.push(b);
      return `blob:${made.length}`;
    }
    static revokeObjectURL(u) {
      revoked.push(u);
    }
  };
  try {
    const lib = createLibrary(root, { store, progress: fakeProgress({ version: 1, items: {} }), onOpen: () => {} });
    await lib.refresh();
    assert.deepEqual(reads, ['b1'], 'only items whose manifest names a cover');
    assert.equal(root.all('cover-img').length, 0, 'not stored yet: Endpaper');
    covers.set('b1', new Blob(['jpeg']));
    await lib.refresh();
    const img = root.all('cover-img');
    assert.equal(img.length, 1);
    assert.equal(img[0].alt, '');
    await lib.refresh();
    assert.deepEqual(reads, ['b1', 'b1'], 'kept once read');
    assert.equal(root.all('cover-img')[0], img[0], 'same element: no reload');
    assert.equal(made.length, 1);
    lib.destroy();
    assert.deepEqual(revoked, ['blob:1']);
  } finally {
    globalThis.URL = URL0;
  }
});

// ---------------------------------------------------------------- shelves, converting, PC status

test('convertingInfo / convertingLabel', () => {
  assert.equal(convertingInfo(M()), null);
  const m = M({ status: 'converting', partsTotal: 56 });
  assert.deepEqual(convertingInfo(m), { done: 2, total: 56 });
  assert.equal(convertingLabel(convertingInfo(m)), 'Converting 2/56');
  assert.equal(convertingLabel(convertingInfo(M({ status: 'converting' }))), 'Converting');
  assert.equal(convertingLabel(null), '');
});

test('buildShelves: a converting item says so, scales its progress, and is not "waiting to download"', () => {
  const items = [stored('c1', { status: 'converting', partsTotal: 8, complete: false })];
  const progress = { version: 1, items: { c1: entry({ part: 2, offset: 50 }) } }; // all of the 2 listed parts
  const [card] = buildShelves(items, progress).books;
  assert.deepEqual(card.converting, { done: 2, total: 8 });
  assert.equal(card.fraction, 0.25);
  assert.equal(card.downloadLabel, '');
  assert.equal(buildShelves(items, progress, new Set(), () => true).books[0].downloadLabel, 'Downloading…');
});

test('sortCards: recently added, title (ignoring a leading article), author (none last)', () => {
  const c = (id, title, author, added) => ({ id, title, author, added });
  const cards = [c('1', 'The Zebra', 'Bo', 1), c('2', 'apple', null, 3), c('3', 'Mango', 'al', 2)];
  assert.deepEqual(sortCards(cards, 'recent').map((x) => x.id), ['2', '3', '1']);
  assert.deepEqual(sortCards(cards, 'title').map((x) => x.id), ['2', '3', '1']);
  assert.deepEqual(sortCards(cards, 'author').map((x) => x.id), ['3', '1', '2']);
  assert.deepEqual(cards.map((x) => x.id), ['1', '2', '3'], 'input untouched');
  assert.equal(nextSort('recent'), 'title');
  assert.equal(nextSort('author'), 'recent');
});

test('shelfSummaries: built-ins with items, every custom shelf, counts and three newest covers', () => {
  const items = [
    stored('b1', { addedAt: '2026-12-01T01:00:00Z' }),
    stored('b2', { addedAt: '2026-12-01T02:00:00Z' }),
    stored('b3', { addedAt: '2026-12-01T03:00:00Z' }),
    stored('b4', { addedAt: '2026-12-01T04:00:00Z' }),
  ];
  const cards = buildShelves(items, { version: 1, items: {} }).books;
  let { state } = createShelf(emptyShelves(), 'Empty one', { id: 's-00000002', now: new Date('2026-12-03T00:00:00Z') });
  ({ state } = createShelf(state, 'Favs', { id: 's-00000001', now: new Date('2026-12-03T00:00:00Z') }));
  state = setMember(state, 's-00000001', 'b1', true);
  state = setMember(state, 's-00000001', 'not-here', true);
  const sums = shelfSummaries(items, cards, state);
  assert.deepEqual(sums.map((s) => [s.id, s.count]), [['books', 4], ['s-00000002', 0], ['s-00000001', 1]]);
  assert.deepEqual(sums[0].covers.map((c) => c.id), ['b4', 'b3', 'b2']);
  assert.equal(countLabel(1), '1 item');
  assert.equal(countLabel(0), '0 items');
});

test('workerStatusLine: converting, stale, error, idle', () => {
  const now = new Date('2026-12-03T02:16:00Z');
  const status = {
    version: 1,
    state: 'converting',
    message: '',
    updated: '2026-12-03T02:15:03Z',
    current: { inbox: '[fr] Dark Age.epub', item: 'dark-age-3503e678', title: 'Dark Age', part: 12, partsTotal: 56, progress: 0.21, etaSeconds: 9800 },
    queue: [{ inbox: 'Short.txt', kind: 'article' }],
  };
  assert.deepEqual(workerStatusLine(status, now), {
    kind: 'converting',
    text: 'Converting Dark Age · chapter 12 of 56 · about 2 h 40 min left',
    queue: '1 more waiting',
  });
  const article = { ...status, queue: [], current: { ...status.current, title: null, part: 1, partsTotal: 1, progress: 0.5, etaSeconds: 30 } };
  assert.deepEqual(workerStatusLine(article, now), { kind: 'converting', text: 'Converting Dark Age.epub · 50% · about 1 min left', queue: '' });
  assert.equal(workerStatusLine({ ...status, updated: '2026-12-03T02:12:00Z' }, now).text, 'PC not responding');
  assert.equal(workerStatusLine({ ...status, state: 'error', message: 'Disk full' }, now).text, 'Disk full');
  assert.equal(workerStatusLine({ ...status, state: 'idle', current: null }, now), null);
  assert.equal(workerStatusLine(null, now), null);
  assert.equal(etaLabel(0), '');
  assert.equal(etaLabel(45 * 60 + 20), 'about 45 min left');
});

test('waitingRows: the job the PC has mapped to a Library item is hidden; the current one shows progress', () => {
  const now = new Date('2026-12-03T02:16:00Z');
  const inbox = [
    { name: 'Dark Age.epub', created: '2026-12-03T01:00:00Z' },
    { name: 'Short.txt', created: '2026-12-03T02:00:00Z' },
  ];
  const status = {
    state: 'converting',
    updated: '2026-12-03T02:15:03Z',
    current: { inbox: '[expressive] Dark Age.epub', item: 'dark-age-3503e678', part: 3, partsTotal: 56, progress: 0.04 },
    queue: [],
  };
  const before = waitingRows(inbox, status, new Set(), now);
  assert.deepEqual(before.map((r) => [r.name, r.current, r.detail]), [
    ['Short.txt', false, ''],
    ['Dark Age.epub', true, 'Converting · chapter 3 of 56 · 4%'],
  ]);
  const after = waitingRows(inbox, status, new Set(['dark-age-3503e678']), now);
  assert.deepEqual(after.map((r) => r.name), ['Short.txt']);
  assert.equal(waitingRows(inbox, null, new Set(), now).length, 2);
});

/** A document with what openSheet needs on top of the fake DOM. */
function sheetDoc() {
  const doc = new FakeDocument();
  doc.defaultView = { setTimeout, clearTimeout, matchMedia: () => ({ matches: true }) };
  doc.listeners = {};
  doc.addEventListener = (t, f) => (doc.listeners[t] ??= new Set()).add(f);
  doc.removeEventListener = (t, f) => doc.listeners[t]?.delete(f);
  doc.body = doc.createElement('body');
  return doc;
}

function shelvesApi(initial = emptyShelves()) {
  const api = {
    state: initial,
    updates: 0,
    read: () => api.state,
    update(fn) {
      api.state = fn(api.state, new Date('2026-12-03T02:00:00Z'));
      api.updates++;
    },
  };
  return api;
}

test('createLibrary: tiles show converting, magazine covers; ⋯ opens the shelf sheet and toggles', async () => {
  const doc = sheetDoc();
  const root = doc.createElement('div');
  const host = doc.createElement('div');
  const items = [
    stored('c1', { title: 'Dark Age', status: 'converting', partsTotal: 56, complete: false }),
    stored('a1', { type: 'article', title: 'Why Rivers Meander', author: 'Ana', cover: 'cover.jpg' }),
  ];
  const shelves = shelvesApi(createShelf(emptyShelves(), 'Science', { id: 's-00000001' }).state);
  const URL0 = globalThis.URL;
  globalThis.URL = class extends URL0 {
    static createObjectURL() {
      return 'blob:x';
    }
    static revokeObjectURL() {}
  };
  try {
    const lib = createLibrary(root, {
      store: { ...fakeStore(items), getCover: async (id) => (id === 'a1' ? new Blob(['j'], { type: 'image/jpeg' }) : undefined) },
      progress: fakeProgress({ version: 1, items: {} }),
      onOpen: () => {},
      shelves,
      host,
    });
    await lib.show({ shelf: 'books' });
    const tile = root.all('lib-tile')[0];
    assert.equal(tile.all('lib-converting-text')[0].textContent, 'Converting 2/56');
    assert.equal(tile.all('lib-converting-bar')[0].all('lib-bar-fill')[0].style.width, '3.6%');

    await lib.show({ shelf: 'articles' });
    assert.equal(root.all('cover--magazine').length, 1);
    assert.equal(root.all('cover-mag-title')[0].textContent, 'Why Rivers Meander');

    const more = root.all('lib-more')[0];
    assert.equal(more.attrs['aria-label'], 'Shelves for Why Rivers Meander');
    more.click();
    const option = () => host.all('shelf-option').find((b) => b.attrs['data-shelf'] === 's-00000001');
    assert.ok(option(), 'the sheet lists the custom shelf');
    assert.equal(option().attrs['aria-pressed'], 'false');
    option().click();
    assert.deepEqual([...itemShelves(shelves.state, 'a1')], ['s-00000001']);
    assert.equal(option().attrs['aria-pressed'], 'true');

    // "New shelf" in the sheet makes a shelf with the item on it.
    host.all('shelf-new')[0].click();
    const input = host.all((n) => n.tagName === 'INPUT')[0];
    input.value = '  Rivers ';
    host.all('shelf-form')[0].emit('submit', { preventDefault() {} });
    const made = customShelves(shelves.state).find((s) => s.name === 'Rivers');
    assert.ok(made);
    assert.ok(itemShelves(shelves.state, 'a1').has(made.id));
    lib.destroy();
  } finally {
    globalThis.URL = URL0;
  }
});

test('createLibrary: a custom shelf grid, sort toggle, back, and empty custom shelves on home', async () => {
  const doc = sheetDoc();
  const root = doc.createElement('div');
  const host = doc.createElement('div');
  const items = [stored('b1', { title: 'Zed', addedAt: '2026-12-01T01:00:00Z' }), stored('b2', { title: 'Alpha', addedAt: '2026-12-01T00:00:00Z' }), stored('b3', { title: 'Mid' })];
  let state = createShelf(emptyShelves(), 'Favs', { id: 's-00000001' }).state;
  state = createShelf(state, 'Later', { id: 's-00000002' }).state;
  state = setMember(state, 's-00000001', 'b1', true);
  state = setMember(state, 's-00000001', 'b2', true);
  const shelves = shelvesApi(state);
  let home = 0;
  const lib = createLibrary(root, {
    store: fakeStore(items),
    progress: fakeProgress({ version: 1, items: {} }),
    onOpen: () => {},
    onHome: () => home++,
    shelves,
    host,
  });
  await lib.refresh();
  assert.deepEqual(root.all('lib-shelf-name').map((n) => n.textContent), ['Books', 'Favs', 'Later']);
  assert.equal(root.all('lib-new-shelf').length, 1);

  await lib.show({ shelf: 's-00000001' });
  assert.equal(root.all('lib-shelf-title')[0].textContent, 'Favs');
  assert.deepEqual(root.all('lib-tile').map((t) => t.dataset.id), ['b1', 'b2'], 'newest added first');
  root.all('lib-sort')[0].click();
  assert.equal(root.all('lib-sort')[0].textContent, 'Title');
  assert.deepEqual(root.all('lib-tile').map((t) => t.dataset.id), ['b2', 'b1']);
  assert.equal(root.all('lib-shelf-menu').length, 1, 'custom shelves can be edited');
  root.all('lib-back')[0].click();
  assert.equal(home, 1);

  await lib.show({ shelf: 'books' });
  assert.equal(root.all('lib-shelf-menu').length, 0, 'built-ins cannot');
  await lib.show({ shelf: 's-99999999' });
  assert.match(root.textContent, /This shelf was deleted/);
  lib.destroy();
});

test('createLibrary: a long press on a tile opens its shelves instead of the item', async () => {
  const doc = sheetDoc();
  const root = doc.createElement('div');
  const host = doc.createElement('div');
  const opened = [];
  const lib = createLibrary(root, {
    store: fakeStore([stored('b1', { title: 'Zed' })]),
    progress: fakeProgress({ version: 1, items: {} }),
    onOpen: (id) => opened.push(id),
    shelves: shelvesApi(),
    host,
  });
  await lib.show({ shelf: 'books' });
  const tile = root.all('lib-tile')[0];
  const lib0 = root.children[0];
  const down = { target: tile.all('lib-title')[0], clientX: 10, clientY: 10, button: 0 };
  for (const f of lib0.listeners.pointerdown) f(down);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(host.all('sheet-title')[0]?.textContent, 'Add to shelf');
  tile.click(); // the click that ends the press
  assert.deepEqual(opened, []);
  tile.click();
  assert.deepEqual(opened, ['b1']);
  lib.destroy();
});

test('createLibrary: a keyboard or VoiceOver activation after a long press still opens the item', async () => {
  const doc = sheetDoc();
  const root = doc.createElement('div');
  const host = doc.createElement('div');
  const opened = [];
  const lib = createLibrary(root, {
    store: fakeStore([stored('b1', { title: 'Zed' })]),
    progress: fakeProgress({ version: 1, items: {} }),
    onOpen: (id) => opened.push(id),
    shelves: shelvesApi(),
    host,
  });
  await lib.show({ shelf: 'books' });
  const tile = root.all('lib-tile')[0];
  const lib0 = root.children[0];
  const down = { target: tile.all('lib-title')[0], clientX: 10, clientY: 10, button: 0 };
  for (const f of lib0.listeners.pointerdown) f(down);
  await new Promise((r) => setTimeout(r, 600));
  // No pointerup or pointerdown in between: an activation with detail 0 is not the end of the press.
  for (const f of lib0.listeners.click) f({ type: 'click', target: tile, detail: 0 });
  assert.deepEqual(opened, ['b1']);
  lib.destroy();
});

test('createLibrary: the PC status line and the converting Inbox entry on home', async () => {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  const status = {
    version: 1,
    state: 'converting',
    message: '',
    updated: new Date().toISOString(),
    current: { inbox: 'Dark Age.epub', item: 'dark-age-3503e678', title: 'Dark Age', part: 1, partsTotal: 56, progress: 0.01, etaSeconds: null },
    queue: [],
  };
  const lib = createLibrary(root, {
    store: fakeStore([]),
    progress: fakeProgress({ version: 1, items: {} }),
    onOpen: () => {},
    getInbox: async () => [{ name: 'Dark Age.epub', created: new Date().toISOString() }],
    getWorkerStatus: () => status,
  });
  await lib.refresh();
  assert.equal(root.all('lib-pc-text')[0].textContent, 'Converting Dark Age · chapter 1 of 56');
  assert.equal(root.all('lib-inbox-when')[0].textContent, 'Converting · chapter 1 of 56 · 1%');
  lib.destroy();
});

test('rememberInboxItem / pruneInboxItems: an Inbox entry stays hidden after the PC moves on', () => {
  const now = new Date('2026-12-03T02:16:00Z');
  const busy = { state: 'converting', updated: '2026-12-03T02:15:00Z', current: { inbox: '[fr] Dark Age.epub', item: 'dark-age', part: 3, partsTotal: 9 }, queue: [] };
  let known = rememberInboxItem({}, busy);
  assert.deepEqual(known, { 'Dark Age.epub': 'dark-age' });
  assert.equal(rememberInboxItem(known, busy), known, 'nothing new: same object');
  assert.equal(rememberInboxItem(known, { state: 'idle', current: null }), known);
  const inbox = [{ name: 'Dark Age.epub', created: '2026-12-03T01:00:00Z' }, { name: 'Next.txt', created: '2026-12-03T02:00:00Z' }];
  // The PC has moved on to Next.txt; Dark Age's original is still in Inbox until it is complete.
  const moved = { ...busy, current: { inbox: 'Next.txt', item: null, part: 1, partsTotal: null } };
  assert.deepEqual(waitingRows(inbox, moved, new Set(['dark-age']), now, known).map((r) => r.name), ['Next.txt']);
  assert.deepEqual(waitingRows(inbox, moved, new Set(), now, known).map((r) => r.name), ['Next.txt', 'Dark Age.epub'], 'not on this device yet: still shown');
  assert.equal(pruneInboxItems(known, inbox), known);
  known = pruneInboxItems(known, [{ name: 'Next.txt' }]);
  assert.deepEqual(known, {});
});

test('downloadState: downloads removed by hand read "Not downloaded" (unless downloading again)', () => {
  assert.deepEqual(downloadState({ complete: false, offloaded: true }), { download: 'removed', downloadLabel: 'Not downloaded' });
  assert.equal(downloadState({ complete: false, offloaded: true }, { downloading: true }).download, 'downloading');
});

test('createLibrary: with onRemove, a tile ⋯ and a long press open the item menu with Remove…', async () => {
  const doc = sheetDoc();
  const root = doc.createElement('div');
  const host = doc.createElement('div');
  const removed = [];
  const lib = createLibrary(root, {
    store: fakeStore([stored('b1', { title: 'Zed' })]),
    progress: fakeProgress({ version: 1, items: {} }),
    onOpen: () => {},
    shelves: shelvesApi(),
    host,
    onRemove: (id) => removed.push(id),
  });
  await lib.show({ shelf: 'books' });
  const more = root.all('lib-more')[0];
  assert.equal(more.attrs['aria-label'], 'More for Zed');
  more.click();
  assert.equal(host.all('sheet-title')[0].textContent, 'Zed');
  const names = host.all('shelf-option-name');
  assert.deepEqual(names.map((n) => n.textContent), ['Add to shelf…', 'Remove…']);
  names[1].click();
  assert.deepEqual(removed, ['b1']);
  names[0].click();
  assert.equal(host.all('sheet-title')[0].textContent, 'Add to shelf');

  const tile = root.all('lib-tile')[0];
  const lib0 = root.children[0];
  for (const f of lib0.listeners.pointerdown) f({ target: tile.all('lib-title')[0], clientX: 10, clientY: 10, button: 0 });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(host.all('sheet-title')[0].textContent, 'Zed', 'the long press opens the same menu');
  lib.destroy();
});

test('buildShelves counts the voice versions of each item ("2 voices", §2.1)', () => {
  const items = [stored('one', {}), stored('two', {})];
  const { books } = buildShelves(items, { version: 1, items: {} }, new Set(), () => false, new Map([['two', 2]]));
  assert.deepEqual(books.map((c) => [c.id, c.voices]).sort(), [['one', 1], ['two', 2]]);
  assert.equal(voicesLabel(2), '2 voices');
});
