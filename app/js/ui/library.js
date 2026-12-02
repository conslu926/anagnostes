// Library view (SPEC §5, ARCHITECTURE §4.6): "Waiting for PC", then two shelves, Books and
// Articles, one card per item whatever its number of parts. The helpers at the top are pure
// (tested with node --test); the DOM is only touched inside createLibrary.

import { fractionDone } from '../progress.js';

/** @typedef {import('../store.js').StoredItem} StoredItem */
/** @typedef {import('../formats.js').ProgressFile} ProgressFile */
/**
 * @typedef {{id:string, title:string, author:string|null, type:'book'|'article', language:string,
 *   duration:string, fraction:number, state:'progress'|'new'|'finished', status:string,
 *   download:'complete'|'downloading'|'partial'|'waiting'|'removed', downloadLabel:string}} Card
 */

// ---------------------------------------------------------------- pure helpers

/** "[fr][expressive] Le Phare.epub" -> "Le Phare.epub" (Inbox tag prefixes, ARCHITECTURE §2.3). */
export function stripTags(name) {
  const s = String(name ?? '').replace(/^\s*(\[[^\]]*\]\s*)+/, '').trim();
  return s || String(name ?? '').trim();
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

/** The cover's letter: the title's first letter or digit (skips quotes, emoji, punctuation). */
export function coverGlyph(title) {
  const m = String(title ?? '').match(/[\p{L}\p{N}]/u);
  return m ? m[0].toLocaleUpperCase() : '¶';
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

/** Inbox entries for "Waiting for PC", newest first. */
export function inboxRows(entries, now = new Date()) {
  return [...(entries ?? [])]
    .filter((e) => e && e.name)
    .sort((a, b) => time(b.created) - time(a.created))
    .map((e) => ({ name: stripTags(e.name), when: formatRelative(e.created, now) }));
}

// ---------------------------------------------------------------- view

/**
 * @param {HTMLElement} root
 * @param {{store: import('../store.js').Store, progress: import('../progress.js').LocalProgress,
 *   onOpen: (id:string) => void, getInbox?: () => Promise<{name:string, created:string}[]>,
 *   isDownloading?: (id:string) => boolean}} deps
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

  const container = el('div', 'lib');
  root.append(container);
  let destroyed = false;
  let generation = 0;

  const onClick = (ev) => {
    const card = ev.target.closest?.('button.lib-card');
    if (card && container.contains(card)) onOpen(card.dataset.id);
  };
  container.addEventListener('click', onClick);

  function renderCard(c) {
    const b = el('button', `lib-card lib-${c.type} is-${c.state}`);
    b.type = 'button';
    b.dataset.id = c.id;

    // A plain "cover": the title's first letter, like a cloth binding.
    const cover = el('span', 'lib-cover', coverGlyph(c.title));
    cover.setAttribute('aria-hidden', 'true');

    const body = el('span', 'lib-body');
    body.append(el('span', 'lib-title', c.title));
    if (c.author) body.append(el('span', 'lib-author', c.author));

    const meta = el('span', 'lib-meta');
    if (c.language === 'fr') {
      const badge = el('span', 'lib-badge', 'FR');
      badge.title = 'French';
      badge.setAttribute('aria-label', 'French');
      meta.append(badge);
    }
    meta.append(el('span', 'lib-duration', c.duration));
    if (c.downloadLabel) meta.append(el('span', `lib-dl lib-dl-${c.download}`, c.downloadLabel));
    body.append(meta);

    const prog = el('span', 'lib-progress');
    const bar = el('span', 'lib-bar');
    bar.setAttribute('aria-hidden', 'true');
    const fill = el('span', 'lib-bar-fill');
    fill.style.width = `${Math.round(c.fraction * 1000) / 10}%`;
    bar.append(fill);
    prog.append(bar, el('span', 'lib-status', c.status));
    body.append(prog);

    b.append(cover, body);
    return b;
  }

  function renderShelf(title, cards) {
    const section = el('section', 'lib-shelf');
    const id = `lib-h-${title.toLowerCase()}`;
    const h = el('h2', 'lib-heading', title);
    h.id = id;
    section.setAttribute('aria-labelledby', id);
    const list = el('ul', 'lib-list');
    for (const c of cards) {
      const li = el('li', 'lib-li');
      li.append(renderCard(c));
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
      li.append(el('span', 'lib-inbox-name', r.name), el('span', 'lib-inbox-when', r.when));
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
      await Promise.all(
        items
          .filter((it) => !it.complete)
          .map(async (it) => {
            if (await store.hasAudio(it.id, 1)) playable.add(it.id);
          }),
      );
    } catch (error) {
      // Storage hiccup: keep showing the last good render rather than an empty shelf.
      console.warn('library: could not read the store', error);
      return;
    }
    // A newer refresh started meanwhile (sync finished again): let it win.
    if (destroyed || mine !== generation) return;

    const { books, articles } = buildShelves(items, progress.read(), playable, isDownloading);
    const rows = inboxRows(inbox);
    const parts = [];
    if (rows.length) parts.push(renderInbox(rows));
    if (books.length) parts.push(renderShelf('Books', books));
    if (articles.length) parts.push(renderShelf('Articles', articles));
    if (!books.length && !articles.length) {
      const empty = el('div', 'lib-empty');
      empty.append(
        el('p', 'lib-empty-title', 'No items yet.'),
        el('p', 'lib-empty-text', 'Converted items appear here automatically.'),
      );
      parts.push(empty);
    }
    container.replaceChildren(...parts);
  }

  function destroy() {
    destroyed = true;
    container.removeEventListener('click', onClick);
    container.remove();
  }

  return { refresh, destroy };
}
