// Bookmarks (ARCHITECTURE §2.8): `state/bookmarks-<deviceId>.json`, one file per device, merged per
// id: the newest `updated` wins; on a tie a deletion wins, then the larger canonical JSON, so every
// device picks the same winner. Deleting writes a tombstone (`deleted: true`).
//
// A bookmark marks one sentence (part, sentence i), the same in every voice version (§2.1), with
// a colour and an optional note.
//
// Pure: no DOM, no storage, no fetch. Operations return a new state and leave their input alone.
// Time and ids come in as arguments so tests are deterministic.

/**
 * @typedef {{item:string, part:number, sentence:number, color:string, note:string, text:string,
 *   created:string, updated:string, deleted:boolean}} BookmarkEntry
 * @typedef {{version:1, bookmarks:Object<string,BookmarkEntry>}} BookmarksFile
 * @typedef {BookmarkEntry & {id:string}} Bookmark
 */

export const COLORS = Object.freeze(['amber', 'green', 'blue', 'rose', 'violet']);
export const DEFAULT_COLOR = 'amber';
export const COLOR_LABELS = Object.freeze({ amber: 'Amber', green: 'Green', blue: 'Blue', rose: 'Rose', violet: 'Violet' });
export const MAX_NOTE = 2000;
export const MAX_TEXT = 120;
const ID_RE = /^b-[0-9a-f]{8}$/;

/** @returns {BookmarksFile} */
export function emptyBookmarks() {
  return { version: 1, bookmarks: {} };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validTime = (t) => typeof t === 'string' && !Number.isNaN(Date.parse(t));
const time = (e) => {
  const t = Date.parse(e?.updated ?? '');
  return Number.isNaN(t) ? -Infinity : t;
};
// Characters, not UTF-16 units.
const chars = (s) => [...String(s ?? '')];

/** The colour a bookmark shows in: its own when known, else amber (§2.8). */
export function colorOf(b) {
  return COLORS.includes(b?.color) ? b.color : DEFAULT_COLOR;
}

/** A note as stored: control characters other than line breaks and tabs dropped, ≤ 2000 chars. */
export function cleanNote(s) {
  const t = String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim();
  return chars(t).slice(0, MAX_NOTE).join('');
}

/**
 * What a bookmark keeps of its sentence: the first ≤ 120 characters, spaces collapsed; a longer
 * sentence is cut at 119 with "…".
 */
export function snippet(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  const c = chars(t);
  if (c.length <= MAX_TEXT) return t;
  return `${c.slice(0, MAX_TEXT - 1).join('').trimEnd()}…`;
}

/** The note's first non-empty line ('' when there is no note). */
export function firstLine(note) {
  return (
    String(note ?? '')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  );
}

/** A fresh id `b-<8 hex>` from `random` (4 bytes). */
export function newBookmarkId(random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))) {
  return `b-${[...random(4)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Tolerant, like the other state files: another device may have written something odd, so bad
 * entries are dropped; a note or text that is too long is cut. Anything that is not an object
 * reads as empty.
 * @returns {BookmarksFile}
 */
export function parseBookmarks(json) {
  let data = json;
  if (typeof json === 'string') {
    try {
      data = JSON.parse(json);
    } catch {
      return emptyBookmarks();
    }
  }
  const out = emptyBookmarks();
  if (!isObj(data) || !isObj(data.bookmarks)) return out;
  for (const [id, e] of Object.entries(data.bookmarks)) {
    if (!ID_RE.test(id) || !isObj(e) || !validTime(e.updated)) continue;
    if (typeof e.item !== 'string' || !e.item || e.item.length > 200) continue;
    if (!Number.isInteger(e.part) || e.part < 1 || !Number.isInteger(e.sentence) || e.sentence < 0) continue;
    out.bookmarks[id] = {
      item: e.item,
      part: e.part,
      sentence: e.sentence,
      // An unknown colour is kept as written (a newer app may know it) and shows as amber.
      color: typeof e.color === 'string' && e.color.length <= 20 ? e.color : DEFAULT_COLOR,
      note: typeof e.note === 'string' ? chars(e.note).slice(0, MAX_NOTE).join('') : '',
      text: typeof e.text === 'string' ? snippet(e.text) : '',
      created: validTime(e.created) ? e.created : e.updated,
      updated: e.updated,
      deleted: e.deleted === true,
    };
  }
  return out;
}

const canon = (e) => JSON.stringify(Object.keys(e ?? {}).sort().map((k) => [k, e[k]]));

/** Does entry `x` win over `y` for the same id? Newest; tie: deleted; then larger canonical JSON. */
function beats(x, y) {
  const dt = time(x) - time(y);
  if (dt !== 0 && !Number.isNaN(dt)) return dt > 0;
  if (Boolean(x.deleted) !== Boolean(y.deleted)) return Boolean(x.deleted);
  return canon(x) > canon(y);
}

/**
 * Per id, the winner by `beats`. Nothing is dropped. Inputs are not modified.
 * @param {BookmarksFile} local
 * @param {BookmarksFile} remote
 * @returns {BookmarksFile}
 */
export function mergeBookmarks(local, remote) {
  const bookmarks = { ...(remote?.bookmarks ?? {}) };
  for (const [k, e] of Object.entries(local?.bookmarks ?? {})) {
    if (!(k in bookmarks) || beats(e, bookmarks[k])) bookmarks[k] = e;
  }
  return { version: 1, bookmarks };
}

/** True when merging `a` into `b` would change `b`: then a write-back adds something. */
export function hasNewer(a, b) {
  for (const [k, e] of Object.entries(a?.bookmarks ?? {})) {
    const other = b?.bookmarks?.[k];
    if (!other || beats(e, other)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- reading

/** Every live bookmark, optionally of one item, in reading order (part, sentence, created). */
export function listBookmarks(state, itemId = null) {
  const out = [];
  for (const [id, e] of Object.entries(state?.bookmarks ?? {})) {
    if (e.deleted || (itemId !== null && e.item !== itemId)) continue;
    out.push({ id, ...e });
  }
  return out.sort(
    (a, b) => a.part - b.part || a.sentence - b.sentence || a.created.localeCompare(b.created) || a.id.localeCompare(b.id),
  );
}

/**
 * The live bookmarks of one part by sentence: when two devices marked the same sentence, the
 * newest shows.
 * @returns {Map<number, Bookmark>}
 */
export function partBookmarks(state, itemId, part) {
  const out = new Map();
  for (const b of listBookmarks(state, itemId)) {
    if (b.part !== part) continue;
    const prev = out.get(b.sentence);
    if (!prev || beats(b, prev)) out.set(b.sentence, b);
  }
  return out;
}

/** The bookmark shown on a sentence, or null. */
export function bookmarkAt(state, itemId, part, sentence) {
  return partBookmarks(state, itemId, part).get(sentence) ?? null;
}

/**
 * Live bookmarks grouped by item, for the list reachable from the library: only items on this
 * device (others are kept but not shown, §2.8), items in the order of `items`.
 * @param {BookmarksFile} state
 * @param {{id:string, title:string}[]} items
 * @returns {{id:string, title:string, bookmarks:Bookmark[]}[]}
 */
export function groupByItem(state, items) {
  const all = listBookmarks(state);
  const out = [];
  for (const it of items ?? []) {
    const bookmarks = all.filter((b) => b.item === it.id);
    if (bookmarks.length) out.push({ id: it.id, title: it.title, bookmarks });
  }
  return out;
}

/**
 * The chapter a sentence is in: the last TOC entry at or before it (the deepest when several start
 * together), else the part's title.
 * @param {import('./formats.js').Manifest|null|undefined} manifest
 */
export function chapterTitleAt(manifest, part, sentence) {
  let title = null;
  for (const e of manifest?.toc ?? []) {
    if (e.part < part || (e.part === part && e.sentence <= sentence)) title = e.title;
    else break;
  }
  return title ?? manifest?.parts?.[part - 1]?.title ?? '';
}

// ---------------------------------------------------------------- changes

const stamp = (now) => (now instanceof Date ? now : new Date(now ?? Date.now())).toISOString();

/** Strictly after `entry.updated`, so the change wins even over a skewed clock. */
const after = (entry, now) => new Date(Math.max(Date.parse(stamp(now)), time(entry) + 1)).toISOString();

/**
 * Add a bookmark.
 * @param {BookmarksFile} state
 * @param {{item:string, part:number, sentence:number, text:string, color?:string, note?:string}} b
 * @param {{now?:Date, id?:string}} [o]  `id` for tests (else random, never one in use)
 * @returns {{state:BookmarksFile, id:string}|null} null when something is not valid
 */
export function addBookmark(state, b, { now = new Date(), id = null } = {}) {
  if (typeof b?.item !== 'string' || !b.item) return null;
  if (!Number.isInteger(b.part) || b.part < 1 || !Number.isInteger(b.sentence) || b.sentence < 0) return null;
  const base = state ?? emptyBookmarks();
  let key = id;
  while (!key || !ID_RE.test(key) || base.bookmarks[key]) key = newBookmarkId();
  const t = stamp(now);
  const entry = {
    item: b.item,
    part: b.part,
    sentence: b.sentence,
    color: COLORS.includes(b.color) ? b.color : DEFAULT_COLOR,
    note: cleanNote(b.note),
    text: snippet(b.text),
    created: t,
    updated: t,
    deleted: false,
  };
  return { state: { version: 1, bookmarks: { ...base.bookmarks, [key]: entry } }, id: key };
}

/**
 * Change a bookmark's colour and/or note. Unchanged (same state) when it does not exist, is
 * deleted, or nothing differs.
 * @param {{color?:string, note?:string}} change
 * @returns {BookmarksFile}
 */
export function updateBookmark(state, id, change, now = new Date()) {
  const e = state?.bookmarks?.[id];
  if (!e || e.deleted) return state;
  const color = change?.color !== undefined && COLORS.includes(change.color) ? change.color : e.color;
  const note = change?.note !== undefined ? cleanNote(change.note) : e.note;
  if (color === e.color && note === e.note) return state;
  return { version: 1, bookmarks: { ...state.bookmarks, [id]: { ...e, color, note, updated: after(e, now) } } };
}

/** Delete one bookmark (a tombstone). Unchanged when there is nothing live to delete. */
export function deleteBookmark(state, id, now = new Date()) {
  const e = state?.bookmarks?.[id];
  if (!e || e.deleted) return state;
  return { version: 1, bookmarks: { ...state.bookmarks, [id]: { ...e, deleted: true, updated: after(e, now) } } };
}

/**
 * Every live bookmark of an item written as deleted: the item was deleted everywhere (§2.8).
 * @returns {BookmarksFile} unchanged when the item has none
 */
export function deleteItemBookmarks(state, itemId, now = new Date()) {
  let bookmarks = null;
  for (const [id, e] of Object.entries(state?.bookmarks ?? {})) {
    if (e.item !== itemId || e.deleted) continue;
    bookmarks ??= { ...state.bookmarks };
    bookmarks[id] = { ...e, deleted: true, updated: after(e, now) };
  }
  return bookmarks ? { version: 1, bookmarks } : state;
}
