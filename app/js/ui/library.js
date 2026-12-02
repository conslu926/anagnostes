// Library view (SPEC §5, ARCHITECTURE §4.6, docs/design.md "Screens"): the Continue card, then
// two shelves, Books (a cover grid) and Articles (rows with thumbnails), then "Waiting for PC".
// One card per item whatever its number of parts. The helpers at the top are pure (tested with
// node --test); the DOM is only touched inside createLibrary.

import { fractionDone } from '../progress.js';
import { parseInboxTags } from '../source.js';
import { itemTone } from '../tone.js';
import { renderCover, disposeCover } from './cover.js';

/** @typedef {import('../store.js').StoredItem} StoredItem */
/** @typedef {import('../formats.js').ProgressFile} ProgressFile */
/**
 * @typedef {{id:string, title:string, author:string|null, type:'book'|'article', language:string,
 *   duration:string, fraction:number, state:'progress'|'new'|'finished', status:string,
 *   download:'complete'|'downloading'|'partial'|'waiting'|'removed', downloadLabel:string,
 *   tone:string, cover:string|null, version:string}} Card
 *   `cover` is manifest.cover (null: Endpaper), `version` the stored manifestUpdated.
 */

// ---------------------------------------------------------------- pure helpers

/**
 * "[fr][expressive] Le Phare.epub" -> "Le Phare.epub" (Inbox tag prefixes, ARCHITECTURE §2.3).
 * Like the worker, it stops at the first tag it does not know: "[draft] Notes.txt" stays.
 */
export function stripTags(name) {
  return parseInboxTags(name).rest || String(name ?? '').trim();
}

/** 11520 -> "3 h 12 min"; 2700 -> "45 min"; 3600 -> "1 h"; under a minute -> "< 1 min". */
export function formatDuration(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  if (s === 0) return '0 min';
  const totalMin = Math.round(s / 60);
  if (totalMin < 1) return '< 1 min';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "just now", "2 min ago", "3 h ago", "yesterday", "4 days ago", then "12 Nov" (local time). */
export function formatRelative(when, now = new Date()) {
  const t = when instanceof Date ? when.getTime() : Date.parse(when ?? '');
  if (Number.isNaN(t)) return '';
  const diff = Math.max(0, now.getTime() - t) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 24 * 3600) return `${Math.floor(diff / 3600)} h ago`;
  const days = Math.floor(diff / (24 * 3600));
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  const d = new Date(t);
  const label = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === now.getFullYear() ? label : `${label} ${d.getFullYear()}`;
}

/** Shelf status text. A started item never shows 0% or 100% until it is really finished. */
export function progressLabel(fraction, finished = false) {
  if (finished) return 'Finished';
  if (!(fraction > 0)) return 'Not started';
  return `${Math.min(99, Math.max(1, Math.floor(fraction * 100)))}%`;
}

/** @returns {'progress'|'new'|'finished'} */
export function itemState(entry, manifest) {
  if (entry?.finishedAt) return 'finished';
  return entry && fractionDone(entry, manifest) > 0 ? 'progress' : 'new';
}

/**
 * Download state for the card. "Downloading…" only while a download is actually running
 * (`downloading`); an incomplete item can be opened once part 1 audio is here ("Partly
 * downloaded"); a finished item whose media was cleaned up downloads again when opened.
 * @returns {{download:'complete'|'downloading'|'partial'|'removed'|'waiting', downloadLabel:string}}
 */
export function downloadState(item, { playable = false, finished = false, downloading = false } = {}) {
  if (item.complete) return { download: 'complete', downloadLabel: '' };
  if (downloading) return { download: 'downloading', downloadLabel: 'Downloading…' };
  if (playable) return { download: 'partial', downloadLabel: 'Partly downloaded' };
  if (finished) return { download: 'removed', downloadLabel: 'Downloads when opened' };
  return { download: 'waiting', downloadLabel: 'Waiting to download' };
}

const time = (iso) => {
  const t = Date.parse(iso ?? '');
  return Number.isNaN(t) ? 0 : t;
};

/**
 * Sort stored items into shelves. In each shelf: in progress (most recently listened first),
 * then new (most recently added first), then finished (most recently finished first).
 * @param {StoredItem[]} items
 * @param {ProgressFile} progress
 * @param {Set<string>} [playable] ids of incomplete items whose part 1 audio is stored
 * @param {(id:string) => boolean} [isDownloading] true while a download of that item runs
 * @returns {{books: Card[], articles: Card[]}}
 */
export function buildShelves(items, progress, playable = new Set(), isDownloading = () => false) {
  const rank = { progress: 0, new: 1, finished: 2 };
  const cards = items
    .filter((it) => it?.manifest)
    .map((it) => {
      const m = it.manifest;
      const entry = progress?.items?.[it.id];
      const state = itemState(entry, m);
      const fraction = fractionDone(entry, m);
      const sortTime =
        state === 'progress' ? time(entry.updated) : state === 'finished' ? time(entry.finishedAt) : time(it.addedAt);
      return {
        id: it.id,
        title: m.title,
        author: m.author ?? null,
        type: m.type,
        language: m.language,
        duration: formatDuration(m.totalDuration),
        fraction: state === 'finished' ? 1 : fraction,
        state,
        status: progressLabel(fraction, state === 'finished'),
        ...downloadState(it, {
          playable: playable.has(it.id),
          finished: state === 'finished',
          downloading: !it.complete && Boolean(isDownloading(it.id)),
        }),
        tone: itemTone(m),
        cover: m.cover ?? null,
        version: it.manifestUpdated ?? '',
        sortTime,
      };
    })
    .sort((a, b) => rank[a.state] - rank[b.state] || b.sortTime - a.sortTime || a.title.localeCompare(b.title))
    .map(({ sortTime, ...card }) => card);
  return {
    books: cards.filter((c) => c.type === 'book'),
    articles: cards.filter((c) => c.type !== 'book'),
  };
}

/**
 * The title of the chapter a position is in: the last TOC entry at or before (part, sentence)
 * (the deepest one when several start together), else the part's title.
 * @param {import('../formats.js').Manifest} manifest
 * @param {{part:number, sentence:number}|undefined} entry
 */
export function chapterAt(manifest, entry) {
  const part = entry?.part ?? 1;
  const sentence = entry?.sentence ?? 0;
  let title = null;
  for (const e of manifest?.toc ?? []) {
    if (e.part < part || (e.part === part && e.sentence <= sentence)) title = e.title;
    else break;
  }
  return title ?? manifest?.parts?.[part - 1]?.title ?? '';
}

/** Listening time left at the saved speed: "1 h 12 min left". */
export function timeLeftLabel(manifest, entry) {
  const total = manifest?.totalDuration > 0 ? manifest.totalDuration : 0;
  const speed = entry?.speed > 0 ? entry.speed : 1;
  return `${formatDuration((total * (1 - fractionDone(entry, manifest))) / speed)} left`;
}

/**
 * The Continue card: the unfinished, started item played most recently (newest progress
 * `updated`), or null.
 * @param {StoredItem[]} items
 * @param {ProgressFile} progress
 * @returns {{id:string, title:string, author:string|null, type:'book'|'article', tone:string,
 *   cover:string|null, version:string, fraction:number, status:string, chapter:string,
 *   left:string}|null}
 */
export function continueCard(items, progress) {
  let best = null;
  let bestTime = -Infinity;
  for (const it of items ?? []) {
    const m = it?.manifest;
    const entry = progress?.items?.[it?.id];
    if (!m || itemState(entry, m) !== 'progress') continue;
    const t = time(entry.updated);
    if (t > bestTime) {
      best = { it, m, entry };
      bestTime = t;
    }
  }
  if (!best) return null;
  const { it, m, entry } = best;
  const fraction = fractionDone(entry, m);
  return {
    id: it.id,
    title: m.title,
    author: m.author ?? null,
    type: m.type === 'book' ? 'book' : 'article',
    tone: itemTone(m),
    cover: m.cover ?? null,
    version: it.manifestUpdated ?? '',
    fraction,
    status: progressLabel(fraction),
    chapter: chapterAt(m, entry),
    left: timeLeftLabel(m, entry),
  };
}

/** Inbox entries for "Waiting for PC", newest first. */
export function inboxRows(entries, now = new Date()) {
  return [...(entries ?? [])]
    .filter((e) => e && e.name)
    .sort((a, b) => time(b.created) - time(a.created))
    .map((e) => ({ name: stripTags(e.name), when: formatRelative(e.created, now) }));
}


// ---------------------------------------------------------------- view

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Widths covers are drawn at (CSS px); they decide what text an Endpaper carries. */
const COVER_WIDTH = { continue: 88, book: 104, article: 88 };

/**
 * @param {HTMLElement} root
 * @param {{store: import('../store.js').Store, progress: import('../progress.js').LocalProgress,
 *   onOpen: (id:string, opts?:{play?:boolean}) => void,
 *   getInbox?: () => Promise<{name:string, created:string}[]>,
 *   isDownloading?: (id:string) => boolean}} deps
 *   `onOpen(id, {play: true})` comes from the Continue card's play button (open and start).
 *   `isDownloading(id)` (optional, default always false) says whether a download of that item
 *   is running right now; only then does its card read "Downloading…". Call refresh() when
 *   it changes.
 * @returns {{refresh: () => Promise<void>, destroy: () => void}}
 */
export function createLibrary(
  root,
  { store, progress, onOpen, getInbox = async () => [], isDownloading = () => false },
) {
  const doc = root.ownerDocument;
  const el = (tag, cls, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const icon = (paths, cls) => {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    if (cls) svg.setAttribute('class', cls);
    for (const [tag, attrs] of paths) {
      const p = doc.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) p.setAttribute(k, v);
      svg.append(p);
    }
    return svg;
  };

  const container = el('div', 'lib');
  root.append(container);
  let destroyed = false;
  let generation = 0;

  // Cover images by item id, read from the store once per (manifest version, cover name).
  /** @type {Map<string, {key:string, blob:Blob}>} */
  const coverBlobs = new Map();
  // Cover elements by slot and id, reused across refreshes so images do not reload (flicker)
  // each time sync reports progress.
  /** @type {Map<string, {key:string, el:HTMLElement}>} */
  const coverEls = new Map();
  let usedCovers = new Set();

  const onClick = (ev) => {
    const play = ev.target.closest?.('button.lib-play');
    if (play && container.contains(play)) {
      onOpen(play.dataset.id, { play: true });
      return;
    }
    const card = ev.target.closest?.('button.lib-card');
    if (card && container.contains(card)) onOpen(card.dataset.id);
  };
  container.addEventListener('click', onClick);

  const blobKey = (c) => `${c.version}\u0000${c.cover}`;

  async function loadCovers(items) {
    if (typeof store.getCover !== 'function') return;
    await Promise.all(
      items.map(async (it) => {
        const name = it.manifest?.cover;
        if (!name) {
          coverBlobs.delete(it.id);
          return;
        }
        const key = `${it.manifestUpdated ?? ''}\u0000${name}`;
        if (coverBlobs.get(it.id)?.key === key) return;
        try {
          const blob = await store.getCover(it.id);
          // Not stored yet (sync fetches it next): Endpaper for now, read again next refresh.
          if (blob) coverBlobs.set(it.id, { key, blob });
          else coverBlobs.delete(it.id);
        } catch (e) {
          console.warn('library: could not read a cover', e);
        }
      }),
    );
  }

  /** A cover for one slot, reused from the last render when nothing about it changed. */
  function cover(slot, c, kind, width) {
    const stored = c.cover ? coverBlobs.get(c.id) : null;
    const blob = stored && stored.key === blobKey(c) ? stored.blob : null;
    const key = [blob ? blobKey(c) : 'endpaper', c.tone, c.title, c.author ?? '', kind, width].join('\u0000');
    const slotId = `${slot}\u0000${c.id}`;
    usedCovers.add(slotId);
    const known = coverEls.get(slotId);
    if (known?.key === key) return known.el;
    if (known) disposeCover(known.el);
    const node = renderCover(doc, { title: c.title, author: c.author, tone: c.tone, kind, blob, width });
    coverEls.set(slotId, { key, el: node });
    return node;
  }

  function dropUnusedCovers() {
    for (const [slotId, { el: node }] of coverEls) {
      if (usedCovers.has(slotId)) continue;
      disposeCover(node);
      coverEls.delete(slotId);
    }
  }

  const frBadge = () => {
    const badge = el('span', 'lib-badge', 'FR');
    badge.title = 'French';
    badge.setAttribute('aria-label', 'French');
    return badge;
  };

  const bar = (fraction) => {
    const b = el('span', 'lib-bar');
    b.setAttribute('aria-hidden', 'true');
    const fill = el('span', 'lib-bar-fill');
    fill.style.width = `${Math.round(fraction * 1000) / 10}%`;
    b.append(fill);
    return b;
  };

  const CHECK = [['path', { d: 'M5 12.5l4.2 4.2L19 7' }]];
  const PLAY = [['path', { d: 'M8 5.6v12.8a1 1 0 0 0 1.5.86l10.3-6.4a1 1 0 0 0 0-1.72L9.5 4.74A1 1 0 0 0 8 5.6z' }]];

  function renderContinue(c) {
    const section = el('section', 'lib-continue');
    const h = el('h2', 'visually-hidden', 'Continue listening');
    h.id = 'lib-h-continue';
    section.setAttribute('aria-labelledby', h.id);

    const card = el('div', 'lib-continue-card tone-scope');
    card.style.setProperty('--tone', c.tone);

    const open = el('button', `lib-card lib-continue-open is-${c.type}`);
    open.type = 'button';
    open.dataset.id = c.id;
    const art = el('span', 'lib-continue-cover');
    art.append(cover('continue', c, c.type, COVER_WIDTH.continue));
    const body = el('span', 'lib-continue-body');
    body.append(el('span', 'lib-continue-kicker', 'Continue'), el('span', 'lib-title', c.title));
    if (c.chapter && c.chapter !== c.title) body.append(el('span', 'lib-chapter', c.chapter));
    const prog = el('span', 'lib-continue-progress');
    prog.append(bar(c.fraction));
    const meta = el('span', 'lib-continue-meta');
    meta.append(el('span', 'lib-status', c.status), el('span', 'lib-left', c.left));
    body.append(prog, meta);
    open.append(art, body);

    const play = el('button', 'lib-play');
    play.type = 'button';
    play.dataset.id = c.id;
    play.setAttribute('aria-label', `Play ${c.title}`);
    play.append(icon(PLAY, 'lib-play-icon'));

    card.append(open, play);
    section.append(h, card);
    return section;
  }

  function renderBook(c) {
    const b = el('button', `lib-card lib-book is-${c.state}`);
    b.type = 'button';
    b.dataset.id = c.id;
    const art = el('span', 'lib-cover-wrap');
    art.append(cover('shelf', c, 'book', COVER_WIDTH.book));
    if (c.language === 'fr') art.append(frBadge());
    if (c.state === 'finished') art.append(icon(CHECK, 'lib-check'));
    b.append(art, el('span', 'lib-title', c.title));
    // Read out, not shown: the grid keeps to cover, title and a progress line.
    b.append(el('span', 'visually-hidden', [c.author, c.duration].filter(Boolean).join(', ')));
    if (c.state === 'progress') b.append(bar(c.fraction));
    const meta = el('span', 'lib-meta');
    if (c.state === 'new') meta.append(el('span', 'lib-status lib-new', 'New'));
    else meta.append(el('span', 'lib-status visually-hidden', c.status));
    if (c.downloadLabel) meta.append(el('span', `lib-dl lib-dl-${c.download}`, c.downloadLabel));
    b.append(meta);
    return b;
  }

  function renderArticle(c) {
    const b = el('button', `lib-card lib-article is-${c.state}`);
    b.type = 'button';
    b.dataset.id = c.id;
    const body = el('span', 'lib-body');
    body.append(el('span', 'lib-title', c.title));
    const meta = el('span', 'lib-meta');
    if (c.language === 'fr') meta.append(frBadge());
    const bits = [c.author, c.duration, c.state === 'new' ? 'New' : c.status].filter(Boolean);
    meta.append(el('span', 'lib-meta-text', bits.join(' · ')));
    if (c.downloadLabel) meta.append(el('span', `lib-dl lib-dl-${c.download}`, c.downloadLabel));
    body.append(meta);
    if (c.state === 'progress') body.append(bar(c.fraction));
    const art = el('span', 'lib-thumb');
    art.append(cover('shelf', c, 'article', COVER_WIDTH.article));
    if (c.state === 'finished') art.append(icon(CHECK, 'lib-check'));
    b.append(body, art);
    return b;
  }

  function renderShelf(title, cards, kind) {
    const section = el('section', `lib-shelf lib-shelf-${kind}`);
    const id = `lib-h-${title.toLowerCase()}`;
    const h = el('h2', 'lib-heading', title);
    h.id = id;
    section.setAttribute('aria-labelledby', id);
    const list = el('ul', kind === 'book' ? 'lib-grid' : 'lib-rows');
    for (const c of cards) {
      const li = el('li', 'lib-li');
      li.append(kind === 'book' ? renderBook(c) : renderArticle(c));
      list.append(li);
    }
    section.append(h, list);
    return section;
  }

  function renderInbox(rows) {
    const section = el('section', 'lib-inbox');
    const h = el('h2', 'lib-heading', 'Waiting for PC');
    h.id = 'lib-h-inbox';
    section.setAttribute('aria-labelledby', h.id);
    const list = el('ul', 'lib-inbox-list');
    for (const r of rows) {
      const li = el('li', 'lib-inbox-row');
      const when = el('span', 'lib-inbox-when', r.when ? `Waiting for PC · ${r.when}` : 'Waiting for PC');
      li.append(el('span', 'lib-inbox-name', r.name), when);
      list.append(li);
    }
    section.append(h, list);
    return section;
  }

  async function refresh() {
    const mine = ++generation;
    let items;
    let inbox;
    const playable = new Set();
    try {
      [items, inbox] = await Promise.all([
        store.listItems(),
        Promise.resolve()
          .then(() => getInbox())
          .catch(() => []),
      ]);
      await Promise.all([
        ...items
          .filter((it) => !it.complete)
          .map(async (it) => {
            if (await store.hasAudio(it.id, 1)) playable.add(it.id);
          }),
        loadCovers(items),
      ]);
    } catch (error) {
      // Storage hiccup: keep showing the last good render rather than an empty shelf.
      console.warn('library: could not read the store', error);
      return;
    }
    // A newer refresh started meanwhile (sync finished again): let it win.
    if (destroyed || mine !== generation) return;

    const file = progress.read();
    const { books, articles } = buildShelves(items, file, playable, isDownloading);
    const current = continueCard(items, file);
    const rows = inboxRows(inbox);
    usedCovers = new Set();
    const parts = [];
    if (current) parts.push(renderContinue(current));
    if (books.length) parts.push(renderShelf('Books', books, 'book'));
    if (articles.length) parts.push(renderShelf('Articles', articles, 'article'));
    if (rows.length) parts.push(renderInbox(rows));
    if (!books.length && !articles.length) {
      const empty = el('div', 'lib-empty');
      empty.append(
        el('p', 'lib-empty-title', 'No items yet.'),
        el('p', 'lib-empty-text', 'Converted items appear here automatically.'),
      );
      parts.splice(rows.length ? parts.length - 1 : parts.length, 0, empty);
    }
    container.replaceChildren(...parts);
    dropUnusedCovers();
  }

  function destroy() {
    destroyed = true;
    container.removeEventListener('click', onClick);
    container.remove();
    usedCovers = new Set();
    dropUnusedCovers();
    coverBlobs.clear();
  }

  return { refresh, destroy };
}
