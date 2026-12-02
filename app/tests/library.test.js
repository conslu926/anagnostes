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
} from '../js/ui/library.js';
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

test('createLibrary renders shelves, hides empty ones, and opens items', async () => {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  const opened = [];
  const items = [stored('b1', { title: 'The Ferry' }), stored('a1', { type: 'article', language: 'fr', complete: false })];
  const lib = createLibrary(root, {
    store: fakeStore(items, new Set()),
    progress: fakeProgress({ version: 1, items: { b1: entry() } }),
    onOpen: (id) => opened.push(id),
    getInbox: async () => [{ name: '[fr] Queued.epub', created: new Date().toISOString() }],
  });
  await lib.refresh();
  const headings = root.all('lib-heading').map((h) => h.textContent);
  assert.deepEqual(headings, ['Books', 'Articles', 'Waiting for PC']);
  assert.equal(root.all('lib-inbox-name')[0].textContent, 'Queued.epub');
  assert.match(root.all('lib-inbox-when')[0].textContent, /^Waiting for PC · just now$/);
  const shelfCards = () => root.all('lib-card').filter((c) => !c.classList.contains('lib-continue-open'));
  const cards = shelfCards();
  assert.equal(cards.length, 2);
  assert.ok(cards[0].classList.contains('lib-book'));
  assert.ok(cards[1].classList.contains('lib-article'));
  assert.equal(cards[0].dataset.id, 'b1');
  assert.equal(cards[0].type, 'button');
  assert.match(cards[0].textContent, /The Ferry/);
  assert.match(cards[0].textContent, /20%/); // 30 / 150
  assert.equal(root.all('lib-bar-fill')[0].style.width, '20%');
  assert.match(cards[1].textContent, /FR/);
  assert.match(cards[1].textContent, /Waiting to download/);
  cards[1].all('lib-title')[0].click(); // a click anywhere on the card opens it
  assert.deepEqual(opened, ['a1']);
  // Covers: no image stored, so the Endpaper (book 2:3, article 4:3).
  assert.equal(cards[0].all('cover--book').length, 1);
  assert.equal(cards[1].all('cover--article').length, 1);

  items.splice(1, 1); // the article disappears: its shelf goes too
  await lib.refresh();
  assert.deepEqual(root.all('lib-heading').map((h) => h.textContent), ['Books', 'Waiting for PC']);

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
  const first = lib2.refresh();
  await lib2.refresh();
  release();
  await first;
  assert.deepEqual(root2.all('lib-card').map((c) => c.dataset.id), ['fresh']);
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
    await lib.refresh();
    assert.match(root.textContent, /Downloading…/);
    fail = true;
    await lib.refresh(); // resolves, no unhandled rejection
    assert.deepEqual(root.all('lib-card').map((c) => c.dataset.id), ['b1']);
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
