// Pronunciation fixes made in the app (ARCHITECTURE §2.7): `state/pronunciations-<deviceId>.json`,
// one file per device, merged per key (`<lang>:<written form>`): the newest `updated` wins; on a
// tie a deletion wins, then the larger canonical JSON, so every device picks the same winner.
// Deleting writes a tombstone (`deleted: true`) that a newer save of the same key replaces.
//
// Pure: no DOM, no storage, no fetch. Operations return a new state and leave their input alone.
// Time comes in as `now` so tests are deterministic.

/**
 * @typedef {{say:string, updated:string, deleted:boolean}} PronunciationEntry
 * @typedef {{version:1, entries:Object<string,PronunciationEntry>}} PronunciationsFile
 * @typedef {{key:string, lang:'en'|'fr', written:string, say:string, updated:string}} Pronunciation
 */

export const LANGS = Object.freeze(['en', 'fr']);
export const MAX_WRITTEN = 60;
export const MAX_SAY = 200;

/** @returns {PronunciationsFile} */
export function emptyPronunciations() {
  return { version: 1, entries: {} };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validTime = (t) => typeof t === 'string' && !Number.isNaN(Date.parse(t));
const time = (e) => {
  const t = Date.parse(e?.updated ?? '');
  return Number.isNaN(t) ? -Infinity : t;
};
// Characters, not UTF-16 units: the worker (Python) counts the same way.
const length = (s) => [...s].length;

/** "  Mus\ttang " -> "Mus tang": control characters and runs of spaces become one space, trimmed. */
export function cleanText(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A written form (a word or short phrase) as stored: cleaned, 1-60 characters; else ''. */
export function cleanWritten(s) {
  const t = cleanText(s);
  return length(t) >= 1 && length(t) <= MAX_WRITTEN ? t : '';
}

/** A respelling as stored: cleaned, 1-200 characters; else ''. */
export function cleanSay(s) {
  const t = cleanText(s);
  return length(t) >= 1 && length(t) <= MAX_SAY ? t : '';
}

/** 'en', 'fr', or 'en-GB' -> 'en'; anything else -> null. */
export function langOf(language) {
  const base = String(language ?? '').toLowerCase().split('-')[0];
  return LANGS.includes(base) ? base : null;
}

/** `<lang>:<written>` */
export function keyOf(lang, written) {
  return `${lang}:${written}`;
}

/** 'en:Mustang' -> {lang:'en', written:'Mustang'}; null for a key that is not valid. */
export function splitKey(key) {
  const m = /^(en|fr):([\s\S]+)$/.exec(String(key ?? ''));
  if (!m) return null;
  const written = m[2];
  if (written !== written.trim() || length(written) > MAX_WRITTEN || /[\u0000-\u001f\u007f]/.test(written)) return null;
  return { lang: m[1], written };
}

/**
 * Tolerant, like parseShelves: another device may have written something odd, so bad entries
 * are dropped. Anything that is not an object reads as empty.
 * @returns {PronunciationsFile}
 */
export function parsePronunciations(json) {
  let data = json;
  if (typeof json === 'string') {
    try {
      data = JSON.parse(json);
    } catch {
      return emptyPronunciations();
    }
  }
  const out = emptyPronunciations();
  if (!isObj(data) || !isObj(data.entries)) return out;
  for (const [key, e] of Object.entries(data.entries)) {
    const k = splitKey(key);
    if (!k || !isObj(e) || !validTime(e.updated)) continue;
    const deleted = e.deleted === true;
    const say = typeof e.say === 'string' && cleanSay(e.say) === e.say ? e.say : '';
    if (!say && !deleted) continue;
    // A tombstone's `say` does not matter, but every entry keeps a valid one for the worker.
    out.entries[key] = { say: say || k.written, updated: e.updated, deleted };
  }
  return out;
}

const canon = (e) => JSON.stringify(Object.keys(e ?? {}).sort().map((k) => [k, e[k]]));

/** Does entry `x` win over `y` for the same key? Newest; tie: deleted; then larger canonical JSON. */
function beats(x, y) {
  const dt = time(x) - time(y);
  if (dt !== 0 && !Number.isNaN(dt)) return dt > 0;
  if (Boolean(x.deleted) !== Boolean(y.deleted)) return Boolean(x.deleted);
  return canon(x) > canon(y);
}

/**
 * Per key, the winner by `beats`. Nothing is dropped. Inputs are not modified.
 * @param {PronunciationsFile} local
 * @param {PronunciationsFile} remote
 * @returns {PronunciationsFile}
 */
export function mergePronunciations(local, remote) {
  const entries = { ...(remote?.entries ?? {}) };
  for (const [k, e] of Object.entries(local?.entries ?? {})) {
    if (!(k in entries) || beats(e, entries[k])) entries[k] = e;
  }
  return { version: 1, entries };
}

/** True when merging `a` into `b` would change `b`: then a write-back adds something. */
export function hasNewer(a, b) {
  for (const [k, e] of Object.entries(a?.entries ?? {})) {
    const other = b?.entries?.[k];
    if (!other || beats(e, other)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- reading

/** Keys of `lang` whose written form equals `written` ignoring capitals (the same entry, §2.7). */
function variants(state, lang, written) {
  const low = written.toLowerCase();
  return Object.keys(state?.entries ?? {}).filter((k) => {
    const s = splitKey(k);
    return s && s.lang === lang && s.written.toLowerCase() === low;
  });
}

/**
 * The live fix for a written form, matched ignoring capitals; when several live keys differ only
 * in capitals the newest wins, tombstones included: when the newest is deleted there is no fix
 * (§2.7, the same rule the worker uses).
 * @returns {Pronunciation|null}
 */
export function findPronunciation(state, lang, written) {
  const w = cleanWritten(written);
  if (!w || !LANGS.includes(lang)) return null;
  // Spellings that differ only in capitals are one fix: the newest of them decides, tombstones
  // included (ties as in the merge), so a deletion on one device hides every spelling.
  let best = null;
  for (const k of variants(state, lang, w)) {
    if (!best || beats(state.entries[k], state.entries[best])) best = k;
  }
  if (!best) return null;
  const e = state.entries[best];
  if (e.deleted) return null;
  return { key: best, lang, written: splitKey(best).written, say: e.say, updated: e.updated };
}

/**
 * Every live fix (one per written form ignoring capitals), by written form, then language.
 * @returns {Pronunciation[]}
 */
export function listPronunciations(state) {
  const seen = new Set();
  const out = [];
  for (const k of Object.keys(state?.entries ?? {})) {
    const s = splitKey(k);
    if (!s) continue;
    const id = `${s.lang}:${s.written.toLowerCase()}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const p = findPronunciation(state, s.lang, s.written);
    if (p) out.push(p);
  }
  return out.sort(
    (a, b) => a.written.localeCompare(b.written, undefined, { sensitivity: 'base' }) || a.lang.localeCompare(b.lang) || a.key.localeCompare(b.key),
  );
}

// ---------------------------------------------------------------- changes

const stamp = (now) => (now instanceof Date ? now : new Date(now ?? Date.now())).toISOString();

/** The newest `updated` (ms) among the spellings, or -Infinity. */
const newestOf = (state, keys) => keys.reduce((m, k) => Math.max(m, time(state.entries[k])), -Infinity);

/**
 * Save a fix. Keys of the same language that differ only in capitals are the same entry, so the
 * others are deleted (tombstoned) and this spelling becomes the one.
 * @param {PronunciationsFile} state
 * @param {string} lang  'en' | 'fr'
 * @param {string} written  a word or short phrase, 1-60 characters
 * @param {string} say  a respelling in plain words, 1-200 characters
 * @param {Date} [now]
 * @returns {{state:PronunciationsFile, key:string}|null} null when something is not valid
 */
export function setPronunciation(state, lang, written, say, now = new Date()) {
  const w = cleanWritten(written);
  const s = cleanSay(say);
  if (!w || !s || !LANGS.includes(lang)) return null;
  const key = keyOf(lang, w);
  const base = state ?? emptyPronunciations();
  const current = findPronunciation(base, lang, w);
  if (current && current.key === key && current.say === s) return { state: base, key };
  // The new spelling must be the newest of its variants (findPronunciation picks the newest, and
  // a tie goes to a tombstone): retire the others 1 ms before it, and stay after anything a
  // skewed clock already wrote.
  const keys = variants(base, lang, w);
  const at = Math.max(Date.parse(stamp(now)), newestOf(base, keys) + 2);
  const t = new Date(at).toISOString();
  const retired = new Date(at - 1).toISOString();
  const entries = { ...base.entries };
  for (const k of keys) {
    if (k !== key && !entries[k].deleted) entries[k] = { ...entries[k], updated: retired, deleted: true };
  }
  entries[key] = { say: s, updated: t, deleted: false };
  return { state: { version: 1, entries }, key };
}

/**
 * Delete the fix for a written form (every spelling that differs only in capitals).
 * @returns {PronunciationsFile} unchanged when there is nothing live to delete
 */
export function deletePronunciation(state, lang, written, now = new Date()) {
  const w = cleanWritten(written);
  if (!w || !findPronunciation(state, lang, w)) return state;
  const keys = variants(state, lang, w);
  const t = new Date(Math.max(Date.parse(stamp(now)), newestOf(state, keys) + 1)).toISOString();
  const entries = { ...state.entries };
  for (const k of keys) {
    if (!entries[k].deleted) entries[k] = { ...entries[k], updated: t, deleted: true };
  }
  return { version: 1, entries };
}

// ---------------------------------------------------------------- chapters a fix touches

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A whole-word, case-insensitive matcher for a written form (spaces in a phrase match any run of
 * spaces). No lookbehind, so older Safari can build it.
 * @returns {RegExp|null}
 */
export function wordMatcher(written) {
  const w = cleanWritten(written);
  if (!w) return null;
  const body = w.split(' ').map(escapeRe).join('\\s+');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${body}(?=$|[^\\p{L}\\p{N}_])`, 'iu');
}

/**
 * Which parts (chapters) of an item contain the written form, scanning the spoken sentences of
 * each stored timing. An estimate: the worker matches acronyms and capitalised abbreviations
 * ending in a full stop exactly, and this ignores capitals everywhere.
 * @param {{index:number, timing:import('./formats.js').Timing|undefined|null}[]} parts
 * @param {string} written
 * @returns {{parts:number[], scanned:number, total:number}}  scanned: parts with a timing
 */
export function chaptersWith(parts, written) {
  const re = wordMatcher(written);
  const out = { parts: [], scanned: 0, total: parts?.length ?? 0 };
  for (const p of parts ?? []) {
    if (!p?.timing) continue;
    out.scanned++;
    if (re && (p.timing.sentences ?? []).some((s) => re.test(s.text))) out.parts.push(p.index);
  }
  return out;
}
