import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripTags,
  formatDuration,
  formatRelative,
  progressLabel,
  itemState,
  downloadState,
  coverGlyph,
  buildShelves,
  inboxRows,
  createLibrary,
} from '../js/ui/library.js';
import { parseManifest } from '../js/formats.js';
import { rawManifest } from './helpers.js';

test('stripTags removes Inbox tag prefixes only', () => {
  assert.equal(stripTags('[fr] Le Phare.epub'), 'Le Phare.epub');
  assert.equal(stripTags('[fr][expressive:me] [nodialogue]The Ferry.epub'), 'The Ferry.epub');
  assert.equal(stripTags('Notes [draft].txt'), 'Notes [draft].txt');
  assert.equal(stripTags('Plain.pdf'), 'Plain.pdf');
  assert.equal(stripTags('[fr]'), '[fr]', 'never empty');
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

test('coverGlyph skips quotes, emoji and punctuation', () => {
  assert.equal(coverGlyph('The Ferry'), 'T');
  assert.equal(coverGlyph('“Quoted” title'), 'Q');
  assert.equal(coverGlyph('📚 Émile'), 'É');
  assert.equal(coverGlyph('« œuvres »'), 'Œ');
  assert.equal(coverGlyph('1984'), '1');
  assert.equal(coverGlyph('— … —'), '¶');
  assert.equal(coverGlyph(''), '¶');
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

class Node_ {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.className = '';
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this._text = '';
    this.listeners = {};
  }
  append(...nodes) {
    for (const n of nodes) {
      n.parent?.children.splice(n.parent.children.indexOf(n), 1);
      n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  set textContent(t) {
    this._text = String(t);
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join(' ');
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(t, f) {
    (this.listeners[t] ??= new Set()).add(f);
  }
  removeEventListener(t, f) {
    this.listeners[t]?.delete(f);
  }
  contains(n) {
    for (let p = n; p; p = p.parent) if (p === this) return true;
    return false;
  }
  closest(sel) {
    const [tag, cls] = sel.split('.');
    for (let p = this; p; p = p.parent) if (p.tagName === tag.toUpperCase() && p.className.split(' ').includes(cls)) return p;
    return null;
  }
  /** Dispatch a click on this node, bubbling. */
  click() {
    for (let p = this; p; p = p.parent) for (const f of p.listeners.click ?? []) f({ target: this });
  }
  all(cls) {
    const out = [];
    const walk = (n) => {
      if (n.className.split(' ').includes(cls)) out.push(n);
      n.children.forEach(walk);
    };
    walk(this);
    return out;
  }
}

class FakeDocument {
  createElement(tag) {
    return new Node_(this, tag);
  }
}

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
  assert.deepEqual(headings, ['Waiting for PC', 'Books', 'Articles']);
  assert.equal(root.all('lib-inbox-name')[0].textContent, 'Queued.epub');
  const cards = root.all('lib-card');
  assert.equal(cards.length, 2);
  assert.equal(cards[0].dataset.id, 'b1');
  assert.equal(cards[0].type, 'button');
  assert.match(cards[0].textContent, /The Ferry/);
  assert.match(cards[0].textContent, /20%/); // 30 / 150
  assert.equal(root.all('lib-bar-fill')[0].style.width, '20%');
  assert.match(cards[1].textContent, /FR/);
  assert.match(cards[1].textContent, /Waiting to download/);
  root.all('lib-title')[1].click(); // a click anywhere on the card opens it
  assert.deepEqual(opened, ['a1']);

  items.splice(1, 1); // the article disappears: its shelf goes too
  await lib.refresh();
  assert.deepEqual(root.all('lib-heading').map((h) => h.textContent), ['Waiting for PC', 'Books']);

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
