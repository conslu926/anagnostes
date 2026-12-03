// Shelves (ARCHITECTURE §2.5): Books and Articles are built in (every item of that type,
// computed); custom shelves are tags kept in `state/shelves-<deviceId>.json`, one file per
// device, merged per key (each shelf id, each `shelf/item` membership): newest `updated` wins,
// equal times are broken the same way on every device. A deleted shelf (`deleted: true`) is
// permanent and wins over any live copy; members toggle (`in: false`) by plain newest-wins.
//
// Pure: no DOM, no storage, no fetch. Every operation returns a new state and leaves its input
// alone. Time comes in as `now` so tests are deterministic.

/**
 * @typedef {{name:string, order:number, updated:string, deleted:boolean}} ShelfEntry
 * @typedef {{in:boolean, updated:string}} MemberEntry
 * @typedef {{version:1, shelves:Object<string,ShelfEntry>, members:Object<string,MemberEntry>}} ShelvesFile
 * @typedef {{id:string, name:string, builtin:boolean, type?:'book'|'article', order:number}} Shelf
 */

export const BUILTIN_SHELVES = Object.freeze([
  Object.freeze({ id: 'books', name: 'Books', builtin: true, type: 'book', order: -2 }),
  Object.freeze({ id: 'articles', name: 'Articles', builtin: true, type: 'article', order: -1 }),
]);

export const MAX_NAME = 60;
const SHELF_ID = /^s-[0-9a-f]{8}$/;

/** @returns {ShelvesFile} */
export function emptyShelves() {
  return { version: 1, shelves: {}, members: {} };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validTime = (t) => typeof t === 'string' && !Number.isNaN(Date.parse(t));
const time = (e) => {
  const t = Date.parse(e?.updated ?? '');
  return Number.isNaN(t) ? -Infinity : t;
};

/** "  Sci   fi " -> "Sci fi"; at most 60 characters; '' when nothing is left. */
export function cleanName(name) {
  return String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME)
    .trim();
}

/** `s-<8 hex>`, random. @param {() => number} [random] */
export function newShelfId(random = Math.random) {
  let hex = '';
  if (random === Math.random && globalThis.crypto?.getRandomValues) {
    hex = [...globalThis.crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('');
  } else {
    for (let k = 0; k < 8; k++) hex += Math.floor(random() * 16).toString(16);
  }
  return `s-${hex}`;
}

/**
 * Tolerant, like parseProgress: another device may have written something odd, so bad entries
 * are dropped. Anything that is not an object reads as empty.
 * @returns {ShelvesFile}
 */
export function parseShelves(json) {
  let data = json;
  if (typeof json === 'string') {
    try {
      data = JSON.parse(json);
    } catch {
      return emptyShelves();
    }
  }
  const out = emptyShelves();
  if (!isObj(data)) return out;
  if (isObj(data.shelves)) {
    for (const [id, e] of Object.entries(data.shelves)) {
      if (!SHELF_ID.test(id) || !isObj(e) || !validTime(e.updated)) continue;
      const deleted = e.deleted === true;
      const name = cleanName(e.name);
      if (!name && !deleted) continue;
      out.shelves[id] = {
        name: name || 'Shelf',
        order: typeof e.order === 'number' && Number.isFinite(e.order) ? e.order : 0,
        updated: e.updated,
        deleted,
      };
    }
  }
  if (isObj(data.members)) {
    for (const [key, e] of Object.entries(data.members)) {
      const slash = key.indexOf('/');
      if (slash < 0 || !SHELF_ID.test(key.slice(0, slash)) || !key.slice(slash + 1)) continue;
      if (!isObj(e) || typeof e.in !== 'boolean' || !validTime(e.updated)) continue;
      out.members[key] = { in: e.in, updated: e.updated };
    }
  }
  return out;
}

// The same entry text whatever order its keys were written in, for the tie-break.
const canon = (e) => JSON.stringify(Object.keys(e ?? {}).sort().map((k) => [k, e[k]]));

/**
 * Does entry `x` win over `y` for the same key? A deleted shelf always wins (shelf ids are
 * random and never reused, so a tombstone is permanent); otherwise the newest `updated`; on
 * equal times the larger canonical JSON, so every device picks the same winner.
 * @param {boolean} tombstones  apply the deleted-wins rule (shelves, not members)
 */
function beats(x, y, tombstones) {
  if (tombstones && Boolean(x.deleted) !== Boolean(y.deleted)) return Boolean(x.deleted);
  const dt = time(x) - time(y);
  if (dt !== 0 && !Number.isNaN(dt)) return dt > 0;
  return canon(x) > canon(y);
}

function mergeMap(local = {}, remote = {}, tombstones = false) {
  const out = { ...remote };
  for (const [k, e] of Object.entries(local)) {
    if (!(k in out) || beats(e, out[k], tombstones)) out[k] = e;
  }
  return out;
}

/**
 * Per key: a deleted shelf always wins over a live one; otherwise the newest `updated` wins,
 * and equal times go to the larger canonical JSON (deterministic on every device). Members
 * are plain newest-wins (they toggle). Nothing is dropped. Inputs are not modified.
 * @param {ShelvesFile} local
 * @param {ShelvesFile} remote
 * @returns {ShelvesFile}
 */
export function mergeShelves(local, remote) {
  return {
    version: 1,
    shelves: mergeMap(local?.shelves, remote?.shelves, true),
    members: mergeMap(local?.members, remote?.members, false),
  };
}

/**
 * True when merging `a` into `b` would change `b` (an entry `b` lacks or one that wins over
 * b's): then a write-back adds something. Uses the merge's own rule, so devices converge.
 */
export function hasNewer(a, b) {
  for (const [key, tombstones] of [['shelves', true], ['members', false]]) {
    for (const [k, e] of Object.entries(a?.[key] ?? {})) {
      const other = b?.[key]?.[k];
      if (!other || beats(e, other, tombstones)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- reading

/**
 * Custom shelves that are not deleted, by `order`, then name.
 * @param {ShelvesFile} state
 * @returns {Shelf[]}
 */
export function customShelves(state) {
  return Object.entries(state?.shelves ?? {})
    .filter(([, e]) => !e.deleted)
    .map(([id, e]) => ({ id, name: e.name, builtin: false, order: e.order }))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Books, Articles, then the custom shelves. @returns {Shelf[]} */
export function allShelves(state) {
  return [...BUILTIN_SHELVES.map((s) => ({ ...s })), ...customShelves(state)];
}

/** @returns {Shelf|null} a built-in or a live custom shelf */
export function findShelf(state, id) {
  const b = BUILTIN_SHELVES.find((s) => s.id === id);
  if (b) return { ...b };
  const e = state?.shelves?.[id];
  return e && !e.deleted ? { id, name: e.name, builtin: false, order: e.order } : null;
}

/** Item ids on a custom shelf. @returns {Set<string>} */
export function shelfMembers(state, shelfId) {
  const out = new Set();
  const prefix = `${shelfId}/`;
  for (const [k, e] of Object.entries(state?.members ?? {})) {
    if (e.in && k.startsWith(prefix)) out.add(k.slice(prefix.length));
  }
  return out;
}

/** Ids of the live custom shelves an item is on. @returns {Set<string>} */
export function itemShelves(state, itemId) {
  const out = new Set();
  for (const s of customShelves(state)) if (state.members?.[`${s.id}/${itemId}`]?.in) out.add(s.id);
  return out;
}

/**
 * The items on a shelf: built-ins by type (every item of it), custom shelves by membership.
 * Members that are not in `items` (not in this Library) are ignored. Unknown shelf -> null.
 * @template {{id:string, manifest?:{type:string}}} T
 * @param {string} shelfId
 * @param {T[]} items
 * @param {ShelvesFile} state
 * @returns {T[]|null}
 */
export function shelfItems(shelfId, items, state) {
  const shelf = findShelf(state, shelfId);
  if (!shelf) return null;
  const list = (items ?? []).filter((it) => it?.manifest);
  if (shelf.builtin) {
    return list.filter((it) => (shelf.type === 'book' ? it.manifest.type === 'book' : it.manifest.type !== 'book'));
  }
  const members = shelfMembers(state, shelfId);
  return list.filter((it) => members.has(it.id));
}

// ---------------------------------------------------------------- changes

const stamp = (now) => (now instanceof Date ? now : new Date(now ?? Date.now())).toISOString();

function withShelf(state, id, fields, now) {
  const base = state ?? emptyShelves();
  return {
    version: 1,
    shelves: { ...base.shelves, [id]: { ...base.shelves?.[id], ...fields, updated: stamp(now) } },
    members: { ...base.members },
  };
}

/**
 * A new shelf at the end of the list.
 * @param {ShelvesFile} state
 * @param {string} name
 * @param {{now?:Date, id?:string}} [o]
 * @returns {{state:ShelvesFile, id:string}|null} null when the name is empty
 */
export function createShelf(state, name, { now = new Date(), id = newShelfId() } = {}) {
  const clean = cleanName(name);
  if (!clean || !SHELF_ID.test(id)) return null;
  const orders = customShelves(state).map((s) => s.order);
  const order = orders.length ? Math.max(...orders) + 1 : 1;
  return { state: withShelf(state, id, { name: clean, order, deleted: false }, now), id };
}

/** @returns {ShelvesFile} unchanged when the shelf is unknown or the name is empty/the same */
export function renameShelf(state, id, name, now = new Date()) {
  const clean = cleanName(name);
  const e = state?.shelves?.[id];
  if (!e || e.deleted || !clean || clean === e.name) return state;
  return withShelf(state, id, { name: clean }, now);
}

/** Tombstone; memberships are left as they are (they no longer show). */
export function deleteShelf(state, id, now = new Date()) {
  const e = state?.shelves?.[id];
  if (!e || e.deleted) return state;
  return withShelf(state, id, { deleted: true }, now);
}

/**
 * Move a custom shelf one place up (-1) or down (+1). Only the moved shelf changes: it gets an
 * `order` between its new neighbours (so a move on one device and an edit of another shelf on
 * another device both survive the merge). When the neighbours share an order, or the midpoint
 * is no longer strictly between them, the shelves are renumbered 1..n instead (rare).
 */
export function moveShelf(state, id, dir, now = new Date()) {
  const list = customShelves(state);
  const k = list.findIndex((s) => s.id === id);
  const j = k + (dir < 0 ? -1 : 1);
  if (k < 0 || j < 0 || j >= list.length) return state;
  // The new neighbours, once the shelf sits at j.
  const before = dir < 0 ? list[j - 1] : list[j];
  const after = dir < 0 ? list[j] : list[j + 1];
  let order;
  if (before && after) order = (before.order + after.order) / 2;
  else if (before) order = before.order + 1;
  else order = after.order - 1;
  const between = (!before || order > before.order) && (!after || order < after.order);
  if (between && Number.isFinite(order)) return withShelf(state, id, { order }, now);
  [list[k], list[j]] = [list[j], list[k]];
  let next = state;
  list.forEach((s, i) => {
    if (s.order !== i + 1) next = withShelf(next, s.id, { order: i + 1 }, now);
  });
  return next;
}

/** Put an item on a custom shelf (`inShelf` true) or take it off. */
export function setMember(state, shelfId, itemId, inShelf, now = new Date()) {
  const e = state?.shelves?.[shelfId];
  if (!e || e.deleted || !itemId) return state;
  const key = `${shelfId}/${itemId}`;
  if (Boolean(state.members?.[key]?.in) === Boolean(inShelf)) return state;
  return {
    version: 1,
    shelves: { ...state.shelves },
    members: { ...state.members, [key]: { in: Boolean(inShelf), updated: stamp(now) } },
  };
}
