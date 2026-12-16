// Voice versions (ARCHITECTURE §2.1 "Voice versions", §2.3 "Add a voice", §2.4 "Chosen voice",
// §2.6 "Voices on offer"). An item's main version lives in `Library/<id>/`; each extra voice is a
// complete second item in `Library/<id>/voices/<vkey>/`. On the device every version is a media
// set of its own, stored and downloaded under a media key: the item id for the main version,
// `<id>~<vkey>` for an extra one (ids and vkeys never contain "~").
//
// Pure: no DOM, no storage, no fetch.

/** @typedef {import('./formats.js').Manifest} Manifest */
/** @typedef {import('./formats.js').WorkerStatus} WorkerStatus */
/** @typedef {{engine:string, voice:string, label:string, languages:string[]|null}} OfferedVoice */

/** A version key as §2.1 makes it: lowercase letters, digits, "_" and "-". */
export const VKEY_RE = /^[a-z0-9_-]{1,100}$/;
const SEP = '~';

/**
 * `<engine>-<voice>` lowercased, anything outside `[a-z0-9_-]` replaced with `_` (§2.1).
 * @param {string} engine
 * @param {string} voice
 * @returns {string} e.g. 'simple-af_heart', 'expressive-me'
 */
export function vkeyOf(engine, voice) {
  return `${engine ?? ''}-${voice ?? ''}`.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

/** The main version's key, derived from its engine and voice (it has no `variant`). */
export function mainVkey(manifest) {
  return manifest ? vkeyOf(manifest.engine, manifest.voice) : '';
}

/**
 * Where a version's media is stored on the device: the id (main version) or `<id>~<vkey>`.
 * @param {string} id
 * @param {string|null|undefined} variant  null/undefined/'' = the main version
 */
export function mediaKey(id, variant) {
  return variant ? `${id}${SEP}${variant}` : id;
}

/** @returns {{id:string, variant:string|null}} */
export function splitMediaKey(key) {
  const k = String(key ?? '');
  const i = k.indexOf(SEP);
  return i < 0 ? { id: k, variant: null } : { id: k.slice(0, i), variant: k.slice(i + 1) || null };
}

/** True for the media key of an extra version. */
export function isVersionKey(key) {
  return String(key ?? '').includes(SEP);
}

/**
 * How the versions on the device compare with a successful listing of `voices/` (§2.1): which
 * to fetch (new or changed manifest) and which to delete locally (no longer listed). `listed`
 * null or undefined means the listing did not happen: nothing is dropped.
 * @param {{variant:string, manifestUpdated?:string}[]} stored
 * @param {{variant:string, manifestUpdated?:string}[]|null|undefined} listed
 * @returns {{fetch:string[], unchanged:string[], drop:string[]}}
 */
export function versionDiff(stored, listed) {
  const have = new Map((stored ?? []).map((v) => [v.variant, v.manifestUpdated ?? '']));
  const out = { fetch: [], unchanged: [], drop: [] };
  if (!Array.isArray(listed)) return out;
  const seen = new Set();
  for (const v of listed) {
    if (!v || !VKEY_RE.test(v.variant ?? '') || seen.has(v.variant)) continue;
    seen.add(v.variant);
    const at = v.manifestUpdated ?? '';
    // No timestamp from the source: fetch every time rather than never.
    if (have.has(v.variant) && at && have.get(v.variant) === at) out.unchanged.push(v.variant);
    else out.fetch.push(v.variant);
  }
  for (const k of have.keys()) if (!seen.has(k)) out.drop.push(k);
  return out;
}

/**
 * The version to open (§2.4 "Chosen voice"): the progress entry's `variant` when this device has
 * that version, else the main version (null). A `variant` naming the main version's own key is
 * the main version.
 * @param {{variant?:string|null}|undefined} entry
 * @param {Iterable<string>} available  variants of the extra versions on this device
 * @param {string} [mainKey]  mainVkey(main manifest)
 * @returns {string|null}
 */
export function chooseVersion(entry, available, mainKey = '') {
  const want = entry?.variant;
  if (!want || want === mainKey) return null;
  return new Set(available ?? []).has(want) ? want : null;
}

/** 'en-GB' -> 'en'. */
const baseLang = (l) => String(l ?? '').toLowerCase().split('-')[0];

/**
 * The voices "Add a voice" offers for an item (§2.6): those the PC offers for the item's language
 * (a voice without a language list fits every language) that the item does not have yet (its
 * main voice and its versions, `present` as vkeys) and that are not already on their way.
 * @param {OfferedVoice[]|null|undefined} voices  worker status `voices`
 * @param {{language:string, present:Iterable<string>, pending?:Iterable<string>}} o
 * @returns {(OfferedVoice & {vkey:string})[]}
 */
export function voicesOnOffer(voices, { language, present, pending = [] }) {
  const lang = baseLang(language);
  const skip = new Set([...(present ?? []), ...(pending ?? [])]);
  const out = [];
  const seen = new Set();
  for (const v of voices ?? []) {
    if (!v || (v.engine !== 'simple' && v.engine !== 'expressive') || !v.voice) continue;
    const vkey = vkeyOf(v.engine, v.voice);
    if (skip.has(vkey) || seen.has(vkey)) continue;
    const fits = !Array.isArray(v.languages) || v.languages.length === 0 || v.languages.some((l) => baseLang(l) === lang);
    if (!fits) continue;
    seen.add(vkey);
    out.push({ ...v, vkey });
  }
  return out;
}

/**
 * A version's name for people: the PC's label for that engine and voice, else the voice name.
 * @param {{engine:string, voice:string}|null|undefined} manifest
 * @param {OfferedVoice[]|null|undefined} voices
 */
export function voiceLabel(manifest, voices) {
  if (!manifest) return '';
  const hit = (voices ?? []).find((v) => v && v.engine === manifest.engine && v.voice === manifest.voice);
  if (hit?.label) return hit.label;
  const name = String(manifest.voice ?? '').trim();
  if (!name) return manifest.engine === 'expressive' ? 'Expressive voice' : 'Voice';
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** How `Inbox/<id>.voice.json` shows under "Waiting for PC". */
export function voiceRequestDisplay(id) {
  return `${id} (adding a voice)`;
}

export const REQUEST_TTL_MS = 10 * 60 * 1000;

/**
 * Voice versions on their way for one item (§2.3, §2.6): the one the PC is converting now
 * (`current.variant`), and those this device asked for that are still waiting (its request file
 * is in the PC's queue or still in Inbox, or it was asked for in the last 10 minutes, before the
 * PC's status could list it). A version that is already present is no longer pending.
 * @param {WorkerStatus|null} status
 * @param {string} id
 * @param {{vkey:string, label?:string, at:string}[]} requests  this device's requests for the item
 * @param {{present:Iterable<string>, inbox?:Iterable<string>, now?:Date}} o
 *   `inbox`: Inbox file names (raw or display) this device sees
 * @returns {{vkey:string, label:string, state:'converting'|'waiting', part:number|null,
 *   partsTotal:number|null}[]}
 */
export function pendingVoices(status, id, requests, { present, inbox = [], now = new Date() }) {
  const have = new Set(present ?? []);
  const name = `${id}.voice.json`;
  const listed =
    (status?.queue ?? []).some((q) => String(q?.inbox ?? '').trim() === name) ||
    [...inbox].some((n) => {
      const t = String(n ?? '').trim();
      return t === name || t === voiceRequestDisplay(id);
    });
  const out = [];
  const c = status?.state === 'converting' ? status.current : null;
  const busy = c?.item === id && c.variant ? c.variant : null;
  if (busy && !have.has(busy)) {
    const asked = (requests ?? []).find((r) => r.vkey === busy);
    out.push({ vkey: busy, label: asked?.label ?? '', state: 'converting', part: c.part ?? null, partsTotal: c.partsTotal ?? null });
  }
  for (const r of requests ?? []) {
    if (!r?.vkey || have.has(r.vkey) || r.vkey === busy || out.some((o) => o.vkey === r.vkey)) continue;
    const t = Date.parse(r.at ?? '');
    const fresh = !Number.isNaN(t) && now.getTime() - t < REQUEST_TTL_MS;
    if (listed || fresh) out.push({ vkey: r.vkey, label: r.label ?? '', state: 'waiting', part: null, partsTotal: null });
  }
  return out;
}

/**
 * This device's remembered voice requests, without those that are done (the version is present)
 * or forgotten by the PC (not pending any more).
 * @param {Object<string, {vkey:string, label?:string, at:string}[]>} requests  item id -> list
 * @param {(id:string, list:{vkey:string, at:string}[]) => string[]} stillPending  vkeys per item
 * @returns {Object<string, {vkey:string, label?:string, at:string}[]>}
 */
export function pruneRequests(requests, stillPending) {
  const out = {};
  for (const [id, list] of Object.entries(requests ?? {})) {
    const keep = new Set(stillPending(id, list ?? []));
    const kept = (list ?? []).filter((r) => keep.has(r.vkey));
    if (kept.length) out[id] = kept;
  }
  return out;
}
