// Library view (SPEC §5, ARCHITECTURE §2.5, §2.6, §4.6, docs/design.md "Screens").
// Home: the Continue card, the PC status line, "Waiting for PC", then the shelves (Books,
// Articles, custom shelves) as cards. A shelf (#/shelf/<id>) is a grid of 2:3 tiles. One tile
// per item whatever its number of parts. The helpers at the top are pure (tested with
// node --test); the DOM is only touched inside createLibrary.

import { fractionDone } from '../progress.js';
import { parseInboxTags } from '../source.js';
import { itemTone } from '../tone.js';
import { renderCover, disposeCover } from './cover.js';
import { allShelves, findShelf, shelfItems, emptyShelves } from '../shelves.js';
import { openShelfPicker, openShelfNameSheet, openShelfMenu, openItemMenu } from './shelves.js';

/** @typedef {import('../store.js').StoredItem} StoredItem */
/** @typedef {import('../formats.js').ProgressFile} ProgressFile */
/**
 * @typedef {{id:string, title:string, author:string|null, type:'book'|'article', language:string,
 *   duration:string, fraction:number, state:'progress'|'new'|'finished', status:string,
 *   download:'complete'|'downloading'|'partial'|'waiting'|'removed', downloadLabel:string,
 *   tone:string, cover:string|null, version:string, added:number,
 *   converting:{done:number, total:number}|null, voices:number}} Card
 *   `cover` is manifest.cover (null: Endpaper), `version` the stored manifestUpdated, `added`
 *   the time it came to this device (ms), `converting` set while the PC is still converting it.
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
 * downloaded"); a finished item whose media was cleaned up downloads again when opened, and so
 * does one whose downloads the listener removed (`item.offloaded`: "Not downloaded").
 * @returns {{download:'complete'|'downloading'|'partial'|'removed'|'waiting', downloadLabel:string}}
 */
export function downloadState(item, { playable = false, finished = false, downloading = false } = {}) {
  if (item.complete) return { download: 'complete', downloadLabel: '' };
  if (downloading) return { download: 'downloading', downloadLabel: 'Downloading…' };
  if (item.offloaded) return { download: 'removed', downloadLabel: 'Not downloaded' };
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
 * @param {Map<string, number>} [voiceCounts] voice versions known per item, the main one included
 * @returns {{books: Card[], articles: Card[]}}
 */
export function buildShelves(items, progress, playable = new Set(), isDownloading = () => false, voiceCounts = new Map()) {
  const rank = { progress: 0, new: 1, finished: 2 };
  const cards = items
    .filter((it) => it?.manifest)
    .map((it) => {
      const m = it.manifest;
      const entry = progress?.items?.[it.id];
      const state = itemState(entry, m);
      const converting = convertingInfo(m);
      // While converting, the listed parts are only part of the book: scale by parts.
      const fraction = fractionDone(entry, m) * (converting ? converting.done / converting.total : 1);
      const downloading = !it.complete && Boolean(isDownloading(it.id));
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
        // A converting item is never "complete"; its tile says "Converting" instead.
        ...(converting && !downloading
          ? { download: 'converting', downloadLabel: '' }
          : downloadState(it, { playable: playable.has(it.id), finished: state === 'finished', downloading })),
        tone: itemTone(m),
        cover: m.cover ?? null,
        version: it.manifestUpdated ?? '',
        added: time(it.addedAt),
        converting,
        voices: voiceCounts.get(it.id) ?? 1,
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
 * `{done, total}` parts for an item the PC is still converting (§2.1), else null.
 * @param {import('../formats.js').Manifest} m
 */
export function convertingInfo(m) {
  if (m?.status !== 'converting') return null;
  const done = m.parts?.length ?? 0;
  return { done, total: Math.max(done, m.partsTotal ?? done) };
}

/** "Converting 12/56" (just "Converting" when the total is not known). */
export function convertingLabel(info) {
  if (!info) return '';
  return info.total > info.done ? `Converting ${info.done}/${info.total}` : 'Converting';
}

export const SORTS = Object.freeze([
  Object.freeze({ id: 'recent', label: 'Recently added' }),
  Object.freeze({ id: 'title', label: 'Title' }),
  Object.freeze({ id: 'author', label: 'Author' }),
]);

/** The sort after `mode` (the toggle cycles through SORTS). */
export function nextSort(mode) {
  const k = SORTS.findIndex((s) => s.id === mode);
  return SORTS[(k + 1) % SORTS.length].id;
}

// Leading articles do not decide where a title sorts ("The Clockmaker" under C).
const sortKey = (t) => String(t ?? '').replace(/^(?:(?:the|an?|les?|la)\s+|l['’]\s*)/i, '').trim();
const byTitle = (a, b) => sortKey(a.title).localeCompare(sortKey(b.title), undefined, { sensitivity: 'base' });

/**
 * Cards for a shelf grid: 'recent' = newest added first; 'title'; 'author' (by surname-ish:
 * the whole author string; none last), then title.
 * @param {Card[]} cards
 * @param {'recent'|'title'|'author'} mode
 * @returns {Card[]}
 */
export function sortCards(cards, mode = 'recent') {
  const list = [...(cards ?? [])];
  if (mode === 'title') return list.sort((a, b) => byTitle(a, b) || a.id.localeCompare(b.id));
  if (mode === 'author') {
    return list.sort((a, b) => {
      if (!a.author !== !b.author) return a.author ? -1 : 1;
      const c = a.author && b.author ? a.author.localeCompare(b.author, undefined, { sensitivity: 'base' }) : 0;
      return c || byTitle(a, b) || a.id.localeCompare(b.id);
    });
  }
  return list.sort((a, b) => b.added - a.added || byTitle(a, b) || a.id.localeCompare(b.id));
}

/** "2 voices": the tile mark of an item with voice versions (§2.1). */
export function voicesLabel(n) {
  return `${n} voices`;
}

/** "1 item", "12 items". */
export function countLabel(n) {
  return n === 1 ? '1 item' : `${n} items`;
}

/**
 * The shelf cards on home: Books and Articles (only when they have items), then every custom
 * shelf (also empty ones, so a new shelf shows), each with its count and the cards of its three
 * most recently added items (the fanned covers).
 * @param {StoredItem[]} items
 * @param {Card[]} cards  buildShelves' cards for the same items
 * @param {import('../shelves.js').ShelvesFile} state
 * @returns {{id:string, name:string, builtin:boolean, count:number, covers:Card[]}[]}
 */
export function shelfSummaries(items, cards, state) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const out = [];
  for (const shelf of allShelves(state)) {
    const members = (shelfItems(shelf.id, items, state) ?? []).map((it) => byId.get(it.id)).filter(Boolean);
    if (shelf.builtin && members.length === 0) continue;
    out.push({
      id: shelf.id,
      name: shelf.name,
      builtin: shelf.builtin,
      count: members.length,
      covers: sortCards(members, 'recent').slice(0, 3),
    });
  }
  return out;
}

/** 9800 s -> "about 2 h 40 min left": to 10 minutes above an hour, to the minute below. */
export function etaLabel(seconds) {
  if (!(seconds > 0)) return '';
  const min = seconds / 60;
  const rounded = min >= 60 ? Math.round(min / 10) * 10 : Math.max(1, Math.round(min));
  return `about ${formatDuration(rounded * 60)} left`;
}

export const STALE_MS = 3 * 60 * 1000;

/**
 * The PC status line on home (§2.6), or null when there is nothing to say (idle, no file).
 * "Converting Dark Age · chapter 12 of 56 · about 2 h 40 min left" (+ "2 more waiting"), or
 * "PC not responding" when a converting status is older than 3 minutes.
 * @param {import('../formats.js').WorkerStatus|null} status
 * @param {Date} [now]
 * @returns {{kind:'converting'|'stale'|'error', text:string, queue:string}|null}
 */
export function workerStatusLine(status, now = new Date()) {
  if (!status || status.state === 'idle') return null;
  const waiting = status.queue?.length ?? 0;
  const queue = waiting ? `${waiting} more waiting` : '';
  if (status.state === 'error') {
    return { kind: 'error', text: status.message?.trim() || 'The PC ran into a problem.', queue };
  }
  const t = Date.parse(status.updated ?? '');
  if (Number.isNaN(t) || now.getTime() - t > STALE_MS) {
    return { kind: 'stale', text: 'PC not responding', queue };
  }
  const c = status.current;
  if (!c) return { kind: 'converting', text: 'Converting', queue };
  const name = c.title ?? (c.inbox ? stripTags(c.inbox) : '');
  const bits = [name ? `Converting ${name}` : 'Converting'];
  if (c.part && c.partsTotal > 1) bits.push(`chapter ${c.part} of ${c.partsTotal}`);
  else if (c.progress !== null && c.progress !== undefined) bits.push(`${Math.floor(c.progress * 100)}%`);
  const eta = etaLabel(c.etaSeconds);
  if (eta) bits.push(eta);
  return { kind: 'converting', text: bits.join(' · '), queue };
}

/**
 * Remember which Library item an Inbox entry became (worker status `current`), so the entry
 * stays hidden after the PC moves on to the next job while its original is still in Inbox.
 * @param {Object<string,string>} known  Inbox display name -> item id
 * @param {import('../formats.js').WorkerStatus|null} status
 * @returns {Object<string,string>} `known` itself when nothing is new
 */
export function rememberInboxItem(known, status) {
  const c = status?.current;
  if (!c?.inbox || !c?.item) return known ?? {};
  const name = stripTags(c.inbox);
  if (known?.[name] === c.item) return known;
  return { ...(known ?? {}), [name]: c.item };
}

/** Drop remembered names that are no longer in Inbox (the original was deleted when done). */
export function pruneInboxItems(known, entries) {
  const names = new Set((entries ?? []).map((e) => stripTags(e?.name)));
  const out = {};
  for (const [name, item] of Object.entries(known ?? {})) if (names.has(name)) out[name] = item;
  return Object.keys(out).length === Object.keys(known ?? {}).length ? known ?? {} : out;
}

/**
 * "Waiting for PC" rows: Inbox entries, newest first, minus those the PC has already turned
 * into a Library item on this device (worker status `current.item`, or a mapping remembered
 * from an earlier status: its tile shows it, §2.1). The entry being converted carries its
 * progress.
 * @param {{name:string, created:string}[]} entries  display names (tags stripped or not)
 * @param {import('../formats.js').WorkerStatus|null} status
 * @param {Set<string>} itemIds  ids in the Library on this device
 * @param {Date} [now]
 * @param {Object<string,string>} [known]  remembered Inbox name -> item id (rememberInboxItem)
 * @returns {{name:string, when:string, current:boolean, detail:string}[]}
 */
export function waitingRows(entries, status, itemIds = new Set(), now = new Date(), known = {}) {
  const c = status?.state === 'converting' ? status.current : null;
  const currentName = c?.inbox ? stripTags(c.inbox) : null;
  const mapped = Boolean(c?.item && itemIds.has(c.item));
  const out = [];
  for (const row of inboxRows(entries, now)) {
    const current = currentName !== null && row.name === currentName;
    if (current && mapped) continue;
    if (known?.[row.name] && itemIds.has(known[row.name])) continue;
    let detail = '';
    if (current) {
      const bits = ['Converting'];
      if (c.part && c.partsTotal > 1) bits.push(`chapter ${c.part} of ${c.partsTotal}`);
      if (c.progress !== null && c.progress !== undefined) bits.push(`${Math.floor(c.progress * 100)}%`);
      detail = bits.join(' · ');
    }
    out.push({ ...row, current, detail });
  }
  return out;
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
const COVER_WIDTH = { continue: 88, tile: 104, fan: 46 };
const LONG_PRESS_MS = 550;
const MOVE_CANCEL_PX = 10;

/**
 * @param {HTMLElement} root
 * @param {{store: import('../store.js').Store, progress: import('../progress.js').LocalProgress,
 *   onOpen: (id:string, opts?:{play?:boolean}) => void,
 *   getInbox?: () => Promise<{name:string, created:string}[]>,
 *   isDownloading?: (id:string) => boolean,
 *   shelves?: {read: () => import('../shelves.js').ShelvesFile,
 *     update: (fn:(s:import('../shelves.js').ShelvesFile, now:Date) => import('../shelves.js').ShelvesFile) => void},
 *   getWorkerStatus?: () => (import('../formats.js').WorkerStatus|null),
 *   getInboxItems?: () => Object<string,string>,
 *   onOpenShelf?: (id:string) => void, onHome?: () => void, host?: HTMLElement,
 *   onRemove?: (id:string) => void, onVoices?: (id:string) => void}} deps
 *   `onOpen(id, {play: true})` comes from the Continue card's play button (open and start).
 *   `isDownloading(id)` (optional, default always false) says whether a download of that item
 *   is running right now; only then does its tile read "Downloading…". Call refresh() when
 *   it changes. `shelves` reads and changes the shelves (main.js keeps, stores and syncs
 *   them); `host` is #sheet-host for the shelf sheets; `onOpenShelf`/`onHome` navigate
 *   (main.js sets the hash and calls show()). With `onRemove`, a tile's "⋯" and long press open
 *   the item menu (Add to shelf…, Voices… with `onVoices`, Remove…) instead of going straight
 *   to "Add to shelf".
 * @returns {{refresh: () => Promise<void>, show: (view:{shelf?:string|null}) => Promise<void>,
 *   destroy: () => void}}
 */
export function createLibrary(
  root,
  {
    store,
    progress,
    onOpen,
    getInbox = async () => [],
    isDownloading = () => false,
    shelves = null,
    getWorkerStatus = () => null,
    getInboxItems = () => ({}),
    onOpenShelf = () => {},
    onHome = () => {},
    host = null,
    onRemove = null,
    onVoices = null,
  },
) {
  const doc = root.ownerDocument;
  const win = doc.defaultView ?? globalThis;
  const el = (tag, cls, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const button = (cls, text) => {
    const b = el('button', cls, text);
    b.type = 'button';
    return b;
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
  const readShelves = () => {
    try {
      return shelves?.read() ?? emptyShelves();
    } catch {
      return emptyShelves();
    }
  };

  const container = el('div', 'lib');
  root.append(container);
  let destroyed = false;
  let generation = 0;
  let view = { shelf: null };
  let sort = 'recent';
  let lastItems = [];
  let lastCards = [];
  let voiceCounts = new Map(); // item id -> number of voice versions on this device (main included)

  // Cover images by item id, read from the store once per (manifest version, cover name).
  /** @type {Map<string, {key:string, blob:Blob}>} */
  const coverBlobs = new Map();
  // Cover elements by slot and id, reused across refreshes so images do not reload (flicker)
  // each time sync reports progress.
  /** @type {Map<string, {key:string, el:HTMLElement}>} */
  const coverEls = new Map();
  let usedCovers = new Set();

  // ---- shelf sheets
  const titleOf = (id) => lastCards.find((c) => c.id === id)?.title ?? '';
  function pickShelves(id) {
    if (!host || !shelves) return;
    if (onRemove) {
      openItemMenu(host, {
        itemId: id,
        itemTitle: titleOf(id),
        shelves,
        onRemove: () => onRemove(id),
        onVoices: onVoices ? () => onVoices(id) : null,
      });
      return;
    }
    openShelfPicker(host, { itemId: id, itemTitle: titleOf(id), shelves });
  }
  function newShelf() {
    if (!host || !shelves) return;
    openShelfNameSheet(host, { shelves, mode: 'new' });
  }
  function shelfMenu(id) {
    if (!host || !shelves) return;
    openShelfMenu(host, { shelves, shelfId: id, onDeleted: () => onHome() });
  }

  // ---- taps
  let suppressClick = false;
  const onClick = (ev) => {
    // A keyboard or VoiceOver activation (detail 0) is never the end of a long press.
    if (suppressClick && ev.detail !== 0) {
      suppressClick = false;
      return; // the click that ends a long press
    }
    const t = ev.target;
    const hit = (sel) => {
      const n = t.closest?.(sel);
      return n && container.contains(n) ? n : null;
    };
    let n;
    if ((n = hit('button.lib-play'))) return onOpen(n.dataset.id, { play: true });
    if ((n = hit('button.lib-more'))) return pickShelves(n.dataset.id);
    if ((n = hit('button.lib-card'))) return onOpen(n.dataset.id);
    if ((n = hit('button.lib-shelf-card'))) return onOpenShelf(n.dataset.shelf);
    if (hit('button.lib-new-shelf')) return newShelf();
    if (hit('button.lib-back')) return onHome();
    if ((n = hit('button.lib-shelf-menu'))) return shelfMenu(n.dataset.shelf);
    if (hit('button.lib-sort')) {
      sort = nextSort(sort);
      render();
    }
  };
  container.addEventListener('click', onClick);

  // Long press on a tile (touch) or a right click opens its shelves.
  let press = null;
  const cancelPress = () => {
    if (press) win.clearTimeout?.(press.timer);
    press = null;
  };
  const onPointerDown = (ev) => {
    suppressClick = false; // a new press: whatever the last long press left behind is over
    const tile = ev.target.closest?.('button.lib-tile');
    cancelPress();
    if (!tile || !container.contains(tile) || ev.button > 0) return;
    const id = tile.dataset.id;
    press = {
      x: ev.clientX,
      y: ev.clientY,
      timer: win.setTimeout?.(() => {
        press = null;
        suppressClick = true; // the click that ends this press; cleared by the next press
        pickShelves(id);
      }, LONG_PRESS_MS),
    };
  };
  const onPointerMove = (ev) => {
    if (press && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > MOVE_CANCEL_PX) cancelPress();
  };
  const onContextMenu = (ev) => {
    const tile = ev.target.closest?.('button.lib-tile');
    if (!tile || !container.contains(tile)) return;
    ev.preventDefault?.();
    if (press) return; // the long-press timer opens it
    pickShelves(tile.dataset.id);
  };
  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', cancelPress);
  container.addEventListener('pointercancel', cancelPress);
  container.addEventListener('contextmenu', onContextMenu);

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

  const bar = (fraction, cls = 'lib-bar') => {
    const b = el('span', cls);
    b.setAttribute('aria-hidden', 'true');
    const fill = el('span', 'lib-bar-fill');
    fill.style.width = `${Math.round(fraction * 1000) / 10}%`;
    b.append(fill);
    return b;
  };

  const CHECK = [['path', { d: 'M5 12.5l4.2 4.2L19 7' }]];
  const PLAY = [['path', { d: 'M8 5.6v12.8a1 1 0 0 0 1.5.86l10.3-6.4a1 1 0 0 0 0-1.72L9.5 4.74A1 1 0 0 0 8 5.6z' }]];
  const MORE = [
    ['circle', { cx: '5.5', cy: '12', r: '1.6' }],
    ['circle', { cx: '12', cy: '12', r: '1.6' }],
    ['circle', { cx: '18.5', cy: '12', r: '1.6' }],
  ];
  const BACK = [['path', { d: 'M15 5l-7 7 7 7' }]];
  const CHEVRON = [['path', { d: 'M9 5l7 7-7 7' }]];
  const PLUS = [['path', { d: 'M12 5v14M5 12h14' }]];

  function renderContinue(c) {
    const section = el('section', 'lib-continue');
    const h = el('h2', 'visually-hidden', 'Continue listening');
    h.id = 'lib-h-continue';
    section.setAttribute('aria-labelledby', h.id);

    const card = el('div', 'lib-continue-card tone-scope');
    card.style.setProperty('--tone', c.tone);

    const open = button(`lib-card lib-continue-open is-${c.type}`);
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

    const play = button('lib-play');
    play.dataset.id = c.id;
    play.setAttribute('aria-label', `Play ${c.title}`);
    play.append(icon(PLAY, 'lib-play-icon'));

    card.append(open, play);
    section.append(h, card);
    return section;
  }

  function renderStatus(line) {
    const p = el('p', `lib-pc lib-pc-${line.kind}`);
    p.setAttribute('role', 'status');
    p.append(el('span', 'lib-pc-dot'), el('span', 'lib-pc-text', line.text));
    if (line.queue) p.append(el('span', 'lib-pc-queue', line.queue));
    return p;
  }

  /** One 2:3 tile: book cover, magazine cover (article with an image) or Endpaper. */
  function renderTile(c) {
    const wrap = el('div', `lib-tile-wrap is-${c.state}`);
    const b = button(`lib-card lib-tile lib-${c.type === 'book' ? 'book' : 'article'} is-${c.state}`);
    b.dataset.id = c.id;
    const art = el('span', 'lib-cover-wrap');
    art.append(cover('tile', c, c.type === 'book' ? 'book' : 'magazine', COVER_WIDTH.tile));
    // Badges in one row at the top, so they never cover an Endpaper's title at the bottom.
    const badges = el('span', 'lib-cover-badges');
    if (c.language === 'fr') badges.append(frBadge());
    if (c.converting) badges.append(el('span', 'lib-converting-text', convertingLabel(c.converting)));
    if (c.voices > 1) badges.append(el('span', 'lib-badge lib-voices', voicesLabel(c.voices)));
    if (badges.children.length) art.append(badges);
    if (c.state === 'finished') art.append(icon(CHECK, 'lib-check'));
    if (c.converting) art.append(bar(c.converting.done / c.converting.total, 'lib-converting-bar'));
    b.append(art, el('span', 'lib-title', c.title));
    if (c.author) b.append(el('span', 'lib-author', c.author));
    // Read out, not shown: the grid keeps to cover, title, author and a progress line.
    b.append(el('span', 'visually-hidden', [c.type === 'book' ? 'Book' : 'Article', c.duration].join(', ')));
    if (c.state === 'progress') b.append(bar(c.fraction));
    const meta = el('span', 'lib-meta');
    if (c.state === 'new') meta.append(el('span', 'lib-status lib-new', 'New'));
    else meta.append(el('span', 'lib-status visually-hidden', c.status));
    if (c.downloadLabel) meta.append(el('span', `lib-dl lib-dl-${c.download}`, c.downloadLabel));
    b.append(meta);
    wrap.append(b);
    if (shelves && host) {
      const more = button('lib-more');
      more.dataset.id = c.id;
      more.setAttribute('aria-label', onRemove ? `More for ${c.title}` : `Shelves for ${c.title}`);
      more.setAttribute('aria-haspopup', 'dialog');
      more.append(icon(MORE, 'lib-more-icon'));
      wrap.append(more);
    }
    return wrap;
  }

  function renderGrid(cards) {
    const list = el('ul', 'lib-grid');
    for (const c of cards) {
      const li = el('li', 'lib-li');
      li.append(renderTile(c));
      list.append(li);
    }
    return list;
  }

  function renderWaiting(rows) {
    const section = el('section', 'lib-inbox');
    const h = el('h2', 'lib-heading', 'Waiting for PC');
    h.id = 'lib-h-inbox';
    section.setAttribute('aria-labelledby', h.id);
    const list = el('ul', 'lib-inbox-list');
    for (const r of rows) {
      const li = el('li', `lib-inbox-row${r.current ? ' is-current' : ''}`);
      const when = r.detail || (r.when ? `Waiting for PC · ${r.when}` : 'Waiting for PC');
      li.append(el('span', 'lib-inbox-name', r.name), el('span', 'lib-inbox-when', when));
      list.append(li);
    }
    section.append(h, list);
    return section;
  }

  function renderShelfCard(s) {
    const b = button('lib-shelf-card');
    b.dataset.shelf = s.id;
    const fan = el('span', `lib-fan lib-fan-${s.covers.length}`);
    fan.setAttribute('aria-hidden', 'true');
    s.covers.forEach((c, k) => {
      const slot = el('span', `lib-fan-item lib-fan-item-${k}`);
      slot.append(cover(`fan-${s.id}`, c, 'book', COVER_WIDTH.fan));
      fan.append(slot);
    });
    if (!s.covers.length) fan.append(el('span', 'lib-fan-empty'));
    const body = el('span', 'lib-shelf-body');
    body.append(el('span', 'lib-shelf-name', s.name), el('span', 'lib-shelf-count', countLabel(s.count)));
    b.append(fan, body, icon(CHEVRON, 'lib-shelf-chevron'));
    return b;
  }

  function renderShelves(summaries) {
    const section = el('section', 'lib-shelves');
    const h = el('h2', 'lib-heading', 'Shelves');
    h.id = 'lib-h-shelves';
    section.setAttribute('aria-labelledby', h.id);
    const list = el('ul', 'lib-shelf-list');
    for (const s of summaries) {
      const li = el('li', 'lib-li');
      li.append(renderShelfCard(s));
      list.append(li);
    }
    section.append(h, list);
    if (shelves && host) {
      const add = button('btn lib-new-shelf');
      add.append(icon(PLUS, 'lib-new-icon'), el('span', null, 'New shelf'));
      section.append(add);
    }
    return section;
  }

  function renderEmpty(title, text) {
    const empty = el('div', 'lib-empty');
    empty.append(el('p', 'lib-empty-title', title), el('p', 'lib-empty-text', text));
    return empty;
  }

  function renderHome({ items, cards, inbox, status, state }) {
    const file = progress.read();
    const current = continueCard(items, file);
    const line = workerStatusLine(status);
    let known = {};
    try {
      known = getInboxItems() ?? {};
    } catch {
      known = {};
    }
    const rows = waitingRows(inbox, status, new Set(items.map((it) => it.id)), new Date(), known);
    const parts = [];
    if (current) parts.push(renderContinue(current));
    if (line) parts.push(renderStatus(line));
    if (rows.length) parts.push(renderWaiting(rows));
    if (!cards.length) parts.push(renderEmpty('No items yet.', 'Converted items appear here automatically.'));
    const summaries = shelfSummaries(items, cards, state);
    if (summaries.length || shelves) parts.push(renderShelves(summaries));
    return parts;
  }

  function renderShelfView({ items, cards, state }) {
    const shelf = findShelf(state, view.shelf);
    const head = el('div', 'lib-shelf-head');
    const back = button('icon-btn lib-back');
    back.setAttribute('aria-label', 'Back to shelves');
    back.append(icon(BACK));
    head.append(back);
    if (!shelf) {
      head.append(el('h2', 'lib-shelf-title', 'Shelf not found'));
      return [head, renderEmpty('This shelf was deleted.', 'Go back to see your shelves.')];
    }
    const members = new Set((shelfItems(shelf.id, items, state) ?? []).map((it) => it.id));
    const shown = sortCards(
      cards.filter((c) => members.has(c.id)),
      sort,
    );
    const title = el('div', 'lib-shelf-heading');
    const h = el('h2', 'lib-shelf-title', shelf.name);
    h.id = 'lib-h-shelf';
    title.append(h, el('span', 'lib-shelf-count', countLabel(shown.length)));
    head.append(title);
    const sortBtn = button('chip lib-sort', SORTS.find((s) => s.id === sort)?.label ?? 'Recently added');
    sortBtn.setAttribute('aria-label', `Sorted by ${sortBtn.textContent}. Change sort`);
    head.append(sortBtn);
    if (!shelf.builtin && shelves && host) {
      const menu = button('icon-btn lib-shelf-menu');
      menu.dataset.shelf = shelf.id;
      menu.setAttribute('aria-label', `Edit shelf ${shelf.name}`);
      menu.setAttribute('aria-haspopup', 'dialog');
      menu.append(icon(MORE));
      head.append(menu);
    }
    const section = el('section', 'lib-shelf-view');
    section.setAttribute('aria-labelledby', h.id);
    if (shown.length) section.append(renderGrid(shown));
    else if (shelf.builtin) section.append(renderEmpty('Nothing here yet.', 'Converted items appear here automatically.'));
    else section.append(renderEmpty('Nothing on this shelf yet.', 'Add items with the ⋯ button on a tile, or from the player.'));
    return [head, section];
  }

  let lastData = null;

  function render() {
    if (!lastData || destroyed) return;
    usedCovers = new Set();
    const state = readShelves();
    const data = { ...lastData, state };
    const parts = view.shelf ? renderShelfView(data) : renderHome(data);
    container.classList.toggle('is-shelf', Boolean(view.shelf));
    container.replaceChildren(...parts);
    dropUnusedCovers();
  }

  async function refresh() {
    const mine = ++generation;
    let items;
    let inbox;
    const playable = new Set();
    try {
      let versions;
      [items, inbox, versions] = await Promise.all([
        store.listItems(),
        Promise.resolve()
          .then(() => getInbox())
          .catch(() => []),
        // Counted only when the Voices sheet is wired (voice versions on, config.js).
        onVoices && typeof store.listVersions === 'function' ? store.listVersions().catch(() => []) : [],
      ]);
      voiceCounts = new Map();
      for (const v of versions ?? []) voiceCounts.set(v.item, (voiceCounts.get(v.item) ?? 1) + 1);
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

    items = items.filter((it) => it?.manifest);
    const { books, articles } = buildShelves(items, progress.read(), playable, isDownloading, voiceCounts);
    let status = null;
    try {
      status = getWorkerStatus() ?? null;
    } catch {
      status = null;
    }
    lastItems = items;
    lastCards = [...books, ...articles];
    lastData = { items: lastItems, cards: lastCards, inbox, status };
    render();
  }

  /** Switch between home ({shelf: null}) and a shelf grid; re-renders from the last data. */
  async function show({ shelf = null } = {}) {
    const changed = view.shelf !== shelf;
    view = { shelf };
    if (changed) sort = 'recent';
    if (lastData) render();
    return refresh();
  }

  function destroy() {
    destroyed = true;
    cancelPress();
    container.removeEventListener('click', onClick);
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('pointermove', onPointerMove);
    container.removeEventListener('pointerup', cancelPress);
    container.removeEventListener('pointercancel', cancelPress);
    container.removeEventListener('contextmenu', onContextMenu);
    container.remove();
    usedCovers = new Set();
    dropUnusedCovers();
    coverBlobs.clear();
  }

  return { refresh, show, destroy };
}
