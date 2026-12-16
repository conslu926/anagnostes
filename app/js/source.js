// Library sources (ARCHITECTURE §4.4). LocalFolderSource reads a Library folder served as
// static files (Step 4: testdata/library/ via scripts/serve-testlib.ps1). DriveSource (Step 5)
// reads the worker's Drive tree through drive.js (ARCHITECTURE §4.5) with the same methods.
//
// A static server cannot list folders, so a local Library carries `index.json`:
//   {"items": [{"id": "<id>", "updated": "<ISO time the manifest was written>"}]}
// written by scripts/make-testlib.py.

import { parseManifest, parseTiming, parseProgress, parseWorkerStatus } from './formats.js';
import { mergeProgress } from './progress.js';
import { parseShelves, mergeShelves, emptyShelves } from './shelves.js';
import { parsePronunciations, mergePronunciations, emptyPronunciations } from './pronunciations.js';
import { quote, FOLDER_MIME } from './drive.js';

export class SourceError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'SourceError';
    this.status = status;
    if (code) this.code = code;
  }
}

export class LocalFolderSource {
  /**
   * @param {string} baseUrl  folder URL; a trailing slash is added if missing
   * @param {{fetch?: typeof fetch, storage?: Storage}} [o]
   */
  constructor(baseUrl, { fetch = globalThis.fetch?.bind(globalThis), storage = globalThis.localStorage } = {}) {
    this.base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    this._fetch = fetch;
    this._storage = storage;
    this._manifests = new Map();
    this.kind = 'local';
    // A static folder cannot be changed from the browser (§4.4 deleteItem).
    this.canDeleteItems = false;
  }

  _url(...parts) {
    return new URL(parts.map(encodeURIComponent).join('/'), new URL(this.base, globalThis.location?.href)).href;
  }

  async _get(url) {
    let res;
    try {
      res = await this._fetch(url, { cache: 'no-cache' });
    } catch (e) {
      throw new SourceError(`cannot reach ${url}: ${e.message}`);
    }
    if (!res.ok) throw new SourceError(`${url}: HTTP ${res.status}`, { status: res.status });
    return res;
  }

  /** @returns {Promise<{id:string, manifestUpdated:string}[]>} */
  async listItems() {
    const res = await this._get(this._url('index.json'));
    let data;
    try {
      data = await res.json();
    } catch (e) {
      throw new SourceError(`index.json is not valid JSON (${e.message})`);
    }
    const items = Array.isArray(data?.items) ? data.items : [];
    return items
      .filter((x) => x && typeof x.id === 'string' && x.id)
      .map((x) => ({ id: x.id, manifestUpdated: typeof x.updated === 'string' ? x.updated : '' }));
  }

  /** @returns {Promise<import('./formats.js').Manifest>} */
  async getManifest(id) {
    const res = await this._get(this._url(id, 'manifest.json'));
    const m = parseManifest(await res.text());
    this._manifests.set(id, m);
    return m;
  }

  async _manifest(id) {
    return this._manifests.get(id) ?? this.getManifest(id);
  }

  /** @returns {Promise<import('./formats.js').Timing>} */
  async getTiming(id, part) {
    const m = await this._manifest(id);
    const p = m.parts[part - 1];
    if (!p) throw new SourceError(`${id}: no part ${part}`);
    const res = await this._get(this._url(id, p.timing));
    return parseTiming(await res.text());
  }

  /** @returns {Promise<Blob>} */
  async getAudio(id, part) {
    const m = await this._manifest(id);
    const p = m.parts[part - 1];
    if (!p) throw new SourceError(`${id}: no part ${part}`);
    const res = await this._get(this._url(id, p.audio));
    return res.blob();
  }

  /**
   * The item's cover image (`manifest.cover`, a file in the item folder), or null when the
   * manifest names none.
   * @returns {Promise<Blob|null>}
   */
  async getCover(id) {
    const m = await this._manifest(id);
    if (!m.cover) return null;
    const res = await this._get(this._url(id, m.cover));
    return res.blob();
  }

  // Progress for a local Library lives on this device only (there is no PC copy to share).
  /** @returns {Promise<{file: import('./formats.js').ProgressFile, etag: string|null}>} */
  async readProgress() {
    let raw = null;
    try {
      raw = this._storage?.getItem('anagnostes.localsource.progress') ?? null;
    } catch {
      raw = null;
    }
    return { file: parseProgress(raw), etag: null };
  }

  async writeProgress(file) {
    const { file: current } = await this.readProgress();
    try {
      this._storage?.setItem('anagnostes.localsource.progress', JSON.stringify(mergeProgress(file, current)));
    } catch {
      /* storage blocked */
    }
  }

  // Shelves for a local Library also live on this device only.
  /** @returns {Promise<import('./shelves.js').ShelvesFile>} */
  async readShelves() {
    try {
      return parseShelves(this._storage?.getItem('anagnostes.localsource.shelves') ?? null);
    } catch {
      return emptyShelves();
    }
  }

  async writeShelves(file) {
    const current = await this.readShelves();
    try {
      this._storage?.setItem('anagnostes.localsource.shelves', JSON.stringify(mergeShelves(file, current)));
    } catch {
      /* storage blocked */
    }
  }

  // Pronunciation fixes for a local Library also live on this device only.
  /** @returns {Promise<import('./pronunciations.js').PronunciationsFile>} */
  async readPronunciations() {
    try {
      return parsePronunciations(this._storage?.getItem('anagnostes.localsource.pronunciations') ?? null);
    } catch {
      return emptyPronunciations();
    }
  }

  async writePronunciations(file) {
    const current = await this.readPronunciations();
    try {
      this._storage?.setItem('anagnostes.localsource.pronunciations', JSON.stringify(mergePronunciations(file, current)));
    } catch {
      /* storage blocked */
    }
  }

  /** Not possible: the test library is static files. The app does not offer it (canDeleteItems). */
  async deleteItem() {
    throw new SourceError('Deleting needs Google Drive; the local test library is read-only.', { code: 'unsupported' });
  }

  /**
   * `worker-status.json` next to index.json when the test library has one (to try the status
   * line), else null. Never throws.
   * @returns {Promise<import('./formats.js').WorkerStatus|null>}
   */
  async readWorkerStatus() {
    try {
      const res = await this._get(this._url('worker-status.json'));
      return parseWorkerStatus(await res.text());
    } catch {
      return null;
    }
  }

  /** @returns {Promise<{name:string, created:string}[]>} */
  async listInbox() {
    return [];
  }

  async upload() {
    throw new SourceError('Uploading needs Google Drive (Step 5).');
  }

  async requestReconvert() {
    throw new SourceError('Reconverting needs Google Drive (Step 5).');
  }
}

// ---- Google Drive ------------------------------------------------------------------------------

const DEVICE_KEY = 'anagnostes.device';
const LAYOUT_KEY = 'anagnostes.drive.layout';
const PROGRESS_NAME = /^progress-[A-Za-z0-9_-]+\.json$/;
const SHELVES_NAME = /^shelves-[A-Za-z0-9_-]+\.json$/;
const PRONUNCIATIONS_NAME = /^pronunciations-[A-Za-z0-9_-]+\.json$/;
const WORKER_STATUS = 'worker-status.json';
const RECONVERT_NAME = /^(.+)\.reconvert\.json$/;
const ENGINES = new Set(['simple', 'expressive']);
/** Item ids as the worker makes them (§2.1): a slug, a dash, 8 hex digits. */
const ITEM_ID = /^[a-z0-9-]{0,40}-[0-9a-f]{8}$/;

/**
 * This browser's device id, `<kind>-<8 hex>` (e.g. `iphone-3fa9c1d2`), made once and kept in
 * localStorage `anagnostes.device`. It names this device's progress file in Drive (§2.4).
 * @param {string} kind  e.g. 'iphone' | 'desktop'
 * @param {Storage} [storage]
 * @returns {string}
 */
export function makeDeviceId(kind, storage = globalThis.localStorage) {
  try {
    const known = storage?.getItem(DEVICE_KEY);
    if (known && /^[a-z0-9]+-[0-9a-f]{8}$/.test(known)) return known;
  } catch {
    /* storage blocked: a fresh id per page load; progress still syncs, under a new file */
  }
  const k = String(kind ?? '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'device';
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(4));
  const id = `${k}-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  try {
    storage?.setItem(DEVICE_KEY, id);
  } catch {
    /* see above */
  }
  return id;
}

const TAG = /^\s*\[([^\]]*)\]\s*/;

/**
 * Leading Inbox tags as the worker reads them (worker/anagnostes/inputs.py parse_hints):
 * case-insensitive, left to right, stopping at the first tag it does not know.
 * @param {string} name
 * @returns {{language:'en'|'fr'|null, engine:'simple'|'expressive'|null, voice:string|null,
 *   dialogue:boolean, rest:string}}
 */
export function parseInboxTags(name) {
  const out = { language: null, engine: null, voice: null, dialogue: true, rest: '' };
  let rest = String(name ?? '');
  for (let m = TAG.exec(rest); m; m = TAG.exec(rest)) {
    const raw = m[1].trim();
    const tag = raw.toLowerCase();
    if (tag === 'fr' || tag === 'en') out.language = tag;
    else if (tag === 'simple' || tag === 'expressive') out.engine = tag;
    else if (tag.startsWith('expressive:')) {
      out.engine = 'expressive';
      out.voice = raw.slice(raw.indexOf(':') + 1).trim() || null;
    } else if (tag === 'nodialogue') out.dialogue = false;
    else break;
    rest = rest.slice(m[0].length);
  }
  out.rest = rest.trim();
  return out;
}

/**
 * "[fr][expressive] Le Phare.epub" -> "Le Phare.epub" (Inbox tag prefixes, §2.3). Only tags the
 * worker knows are removed, stopping at the first unknown one: "[draft] Notes.txt" stays.
 */
export function stripInboxTags(name) {
  return parseInboxTags(name).rest || String(name ?? '').trim();
}

/** A voice name safe inside `[expressive:<voice>]`. */
function cleanVoice(v) {
  return String(v ?? '').replace(/[[\]\\/:*?"<>|\u0000-\u001f]/g, '').trim();
}

/** Longest base name (without tags) put into Inbox; the worker also builds paths from it. */
export const MAX_BASE_NAME = 150;

/**
 * Characters Windows cannot have in a file name replaced (the worker copies failed inputs to
 * disk), and the name capped at MAX_BASE_NAME characters, keeping its extension.
 */
function cleanFileName(name) {
  let s = String(name ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  if (s.length > MAX_BASE_NAME) {
    const ext = /\.[A-Za-z0-9]{1,8}$/.exec(s)?.[0] ?? '';
    s = s.slice(0, MAX_BASE_NAME - ext.length).trimEnd() + ext;
  }
  return s || 'upload';
}

/**
 * Inbox file name with the §2.3 tag prefixes the worker reads:
 * `[fr]`/`[en]`, `[simple]` / `[expressive]` / `[expressive:<voice>]`, `[nodialogue]`.
 * `engine` may also be given as 'expressive:<voice>'. Tags already on the original name are
 * removed first; a choice made here replaces them, an unset option keeps the name's own tag
 * (`[en] Notes.pdf` + French -> `[fr] Notes.pdf`; `[fr] Notes.pdf` + Auto -> `[fr] Notes.pdf`).
 * Unset everywhere: no tag (worker defaults). `dialogue: true` drops a `[nodialogue]` tag.
 * @param {string} name  original file name
 * @param {{engine?:string|null, voice?:string|null, language?:string|null, dialogue?:boolean}} [o]
 * @returns {string} e.g. "[fr][expressive:me][nodialogue] Le Phare.epub"
 */
export function inboxName(name, { engine, voice, language, dialogue } = {}) {
  const own = parseInboxTags(name);
  const tags = [];
  const lang = language === 'fr' || language === 'en' ? language : own.language;
  if (lang) tags.push(`[${lang}]`);
  const chosen = engine === 'simple' || engine === 'expressive' || String(engine ?? '').startsWith('expressive:');
  let eng = chosen ? engine : own.engine;
  let v = chosen ? (voice ?? null) : own.voice;
  if (typeof eng === 'string' && eng.startsWith('expressive:')) {
    v = v ?? eng.slice('expressive:'.length);
    eng = 'expressive';
  }
  if (eng === 'simple') tags.push('[simple]');
  else if (eng === 'expressive') {
    const cv = cleanVoice(v);
    tags.push(cv ? `[expressive:${cv}]` : '[expressive]');
  }
  if (dialogue === false || (dialogue == null && !own.dialogue)) tags.push('[nodialogue]');
  const base = cleanFileName(own.rest || name);
  return tags.length ? `${tags.join('')} ${base}` : base;
}

/**
 * A pasted link as an absolute http(s) URL, or null. "example.com/a" gets https://.
 * @param {string} text
 * @returns {string|null}
 */
export function parseHttpUrl(text) {
  const s = String(text ?? '').trim();
  if (!s || /\s/.test(s)) return null;
  const tryParse = (t) => {
    try {
      const u = new URL(t);
      return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.includes('.') ? u.href : null;
    } catch {
      return null;
    }
  };
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return tryParse(s);
  return tryParse(`https://${s}`);
}

/**
 * File name for a link: host + path, sanitised, at most 60 characters, plus ".url".
 * "https://www.example.com/blog/My Post.html?x=1" -> "example.com-blog-My-Post.url"
 * @param {string} url
 */
export function urlFileName(url) {
  let stem = '';
  try {
    const u = new URL(url);
    let path = u.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      /* keep it encoded */
    }
    stem = `${u.hostname.replace(/^www\./i, '')}${path}`.replace(/\.(html?|php|aspx?)$/i, '');
  } catch {
    stem = '';
  }
  stem = stem
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60)
    .replace(/[-.]+$/g, '');
  return `${stem || 'link'}.url`;
}

/** Windows Internet Shortcut content for a link (the worker reads `URL=`). */
export function urlShortcut(url) {
  return `[InternetShortcut]\r\nURL=${url}\r\n`;
}

/** MIME type for an upload by extension, when the browser gives none. */
export function mimeFor(name) {
  const ext = String(name ?? '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return (
    {
      epub: 'application/epub+zip',
      pdf: 'application/pdf',
      html: 'text/html',
      htm: 'text/html',
      txt: 'text/plain',
      md: 'text/markdown',
      url: 'application/internet-shortcut',
    }[ext] ?? 'application/octet-stream'
  );
}

/** How an Inbox file shows under "Waiting for PC". */
export function inboxDisplayName(name) {
  const m = RECONVERT_NAME.exec(String(name ?? ''));
  if (m) return `${m[1]} (new voice)`;
  return stripInboxTags(name);
}

/**
 * The worker's Drive tree as a LibrarySource (ARCHITECTURE §4.4, §4.5, §2.4). The app never
 * creates folders: it finds `Anagnostes/` (made by the worker; drive.file shows only this Cloud
 * project's files) and its Inbox/Library/state/Failed children by name, and caches the ids.
 *
 * Errors from Drive pass through (DriveError, `auth: true` when sign-in is needed). A missing
 * tree throws SourceError with `code: 'no-layout'`.
 */
export class DriveSource {
  /**
   * @param {{drive: import('./drive.js').Drive, storage?: Storage, deviceId?: string,
   *   deviceKind?: string}} o
   */
  constructor({ drive, storage = globalThis.localStorage, deviceId, deviceKind = 'device' }) {
    this.drive = drive;
    this._storage = storage;
    this.deviceKind = deviceKind;
    this.deviceId = deviceId || makeDeviceId(deviceKind, storage);
    this.kind = 'drive';
    this._layout = null;
    this._layoutP = null;
    this._items = new Map(); // id -> {folderId, fileId?, modifiedTime?}
    this._files = new Map(); // id -> Promise<Map<name, file>>
    this._manifests = new Map(); // id -> Manifest
    this._ownFileId = null;
    this._writes = Promise.resolve(); // progress writes, one at a time
    this._shelvesFileId = null;
    this._shelfWrites = Promise.resolve(); // shelves writes, one at a time
    this._pronunciationsFileId = null;
    this._pronunciationWrites = Promise.resolve(); // pronunciation writes, one at a time
    this.canDeleteItems = true;
    this._statusFileId = null;
    this._gen = 0; // bumped by clearCache(); late answers from before it are dropped
  }

  get _ownName() {
    return `progress-${this.deviceId}.json`;
  }

  // ---- layout -------------------------------------------------------------------------------
  _readCachedLayout() {
    try {
      const v = JSON.parse(this._storage?.getItem(LAYOUT_KEY) ?? 'null');
      return v && v.root && v.inbox && v.library && v.state ? v : null;
    } catch {
      return null;
    }
  }

  /**
   * Forget every cached Drive id (folder layout, item folders and files, this device's
   * progress file). Call on sign-out and when another Google account signs in.
   */
  clearCache() {
    this._gen++;
    this._forgetLayout();
    this._manifests.clear();
  }

  _forgetLayout() {
    this._layout = null;
    this._layoutP = null;
    this._items.clear();
    this._files.clear();
    this._ownFileId = null;
    this._shelvesFileId = null;
    this._pronunciationsFileId = null;
    this._statusFileId = null;
    try {
      this._storage?.removeItem(LAYOUT_KEY);
    } catch {
      /* storage blocked */
    }
  }

  async _lookupLayout() {
    const roots = await this.drive.list(
      `name='Anagnostes' and mimeType='${FOLDER_MIME}' and 'root' in parents and trashed=false`,
      'files(id,name,createdTime)',
    );
    const noLayout = () =>
      new SourceError('Start the PC worker once to create the Drive folders.', { code: 'no-layout' });
    if (!roots.length) throw noLayout();
    // Two trees should not happen; the oldest is the worker's original.
    roots.sort((a, b) => String(a.createdTime ?? '').localeCompare(String(b.createdTime ?? '')));
    const root = roots[0].id;
    const kids = await this.drive.list(
      `${quote(root)} in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
      'files(id,name)',
    );
    const byName = new Map(kids.map((f) => [f.name, f.id]));
    const layout = {
      root,
      inbox: byName.get('Inbox'),
      library: byName.get('Library'),
      state: byName.get('state'),
      failed: byName.get('Failed') ?? null,
    };
    if (!layout.inbox || !layout.library || !layout.state) throw noLayout();
    return layout;
  }

  async _getLayout() {
    if (this._layout) return this._layout;
    const cached = this._readCachedLayout();
    if (cached) {
      this._layout = cached;
      return cached;
    }
    if (!this._layoutP) {
      const gen = this._gen;
      const p = this._lookupLayout().then(
        (l) => {
          if (this._layoutP === p) this._layoutP = null;
          // Looked up for an account that has since signed out: use it once, cache nothing.
          if (gen !== this._gen) return l;
          this._layout = l;
          try {
            this._storage?.setItem(LAYOUT_KEY, JSON.stringify(l));
          } catch {
            /* storage blocked: looked up again next launch */
          }
          return l;
        },
        (e) => {
          if (this._layoutP === p) this._layoutP = null;
          throw e;
        },
      );
      this._layoutP = p;
    }
    return this._layoutP;
  }

  /** Run fn(layout); a 404 means a cached folder id went stale: look the tree up once more. */
  async _withLayout(fn) {
    const layout = await this._getLayout();
    try {
      return await fn(layout);
    } catch (e) {
      if (e?.status !== 404) throw e;
      this._forgetLayout();
      return fn(await this._getLayout());
    }
  }

  // ---- library ------------------------------------------------------------------------------
  _dropItem(id) {
    this._files.delete(id);
    this._manifests.delete(id);
  }

  /**
   * Items = Library folders holding a manifest.json; the folder name is the item id and the
   * manifest's modifiedTime is `manifestUpdated`.
   * @returns {Promise<{id:string, manifestUpdated:string}[]>}
   */
  async listItems() {
    return this._withLayout(async (L) => {
      const [folders, manifests] = await Promise.all([
        this.drive.list(`${quote(L.library)} in parents and mimeType='${FOLDER_MIME}' and trashed=false`, 'files(id,name)'),
        this.drive.list(`name='manifest.json' and trashed=false`, 'files(id,parents,modifiedTime)'),
      ]);
      const folderName = new Map(folders.map((f) => [f.id, f.name]));
      const found = new Map();
      for (const m of manifests) {
        const folderId = (m.parents ?? []).find((p) => folderName.has(p));
        if (!folderId) continue; // a manifest elsewhere (not in Library/<id>/)
        const id = folderName.get(folderId);
        const prev = found.get(id);
        if (prev && String(prev.modifiedTime ?? '') >= String(m.modifiedTime ?? '')) continue;
        found.set(id, { folderId, fileId: m.id, modifiedTime: m.modifiedTime ?? '' });
      }
      for (const [id, info] of found) {
        const known = this._items.get(id);
        // A new manifest means a reconversion: part files may have changed.
        if (known && (known.modifiedTime !== info.modifiedTime || known.folderId !== info.folderId)) this._dropItem(id);
        this._items.set(id, info);
      }
      return [...found].map(([id, info]) => ({ id, manifestUpdated: info.modifiedTime }));
    });
  }

  async _folderId(id) {
    const known = this._items.get(id);
    if (known) return known.folderId;
    return this._withLayout(async (L) => {
      const hits = await this.drive.list(
        `name=${quote(id)} and ${quote(L.library)} in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
        'files(id,name)',
      );
      if (!hits.length) throw new SourceError(`${id}: not in the Drive Library`, { status: 404 });
      this._items.set(id, { folderId: hits[0].id });
      return hits[0].id;
    });
  }

  /** The item folder's files by name, listed once per item (until its manifest changes). */
  _folderFiles(id, { fresh = false } = {}) {
    if (fresh) this._files.delete(id);
    if (!this._files.has(id)) {
      const p = (async () => {
        const folderId = await this._folderId(id);
        const files = await this.drive.list(`${quote(folderId)} in parents and trashed=false`, 'files(id,name,modifiedTime,size)');
        return new Map(files.map((f) => [f.name, f]));
      })();
      p.catch(() => {
        if (this._files.get(id) === p) this._files.delete(id);
      });
      this._files.set(id, p);
    }
    return this._files.get(id);
  }

  async _download(id, name, as) {
    let file = (await this._folderFiles(id)).get(name);
    if (!file) file = (await this._folderFiles(id, { fresh: true })).get(name);
    if (!file) throw new SourceError(`${id}: ${name} is missing in Drive`, { status: 404 });
    try {
      return await this.drive.getMedia(file.id, as);
    } catch (e) {
      if (e?.status !== 404) throw e;
      // Replaced by a reconversion since we listed the folder.
      const again = (await this._folderFiles(id, { fresh: true })).get(name);
      if (!again) throw new SourceError(`${id}: ${name} is missing in Drive`, { status: 404 });
      return this.drive.getMedia(again.id, as);
    }
  }

  /** @returns {Promise<import('./formats.js').Manifest>} */
  async getManifest(id) {
    this._dropItem(id); // called when the manifest changed: list the folder afresh
    const m = parseManifest(await this._download(id, 'manifest.json', 'text'));
    this._manifests.set(id, m);
    return m;
  }

  async _manifest(id) {
    return this._manifests.get(id) ?? this.getManifest(id);
  }

  /** @returns {Promise<import('./formats.js').Timing>} */
  async getTiming(id, part) {
    const p = (await this._manifest(id)).parts[part - 1];
    if (!p) throw new SourceError(`${id}: no part ${part}`);
    return parseTiming(await this._download(id, p.timing, 'text'));
  }

  /** @returns {Promise<Blob>} */
  async getAudio(id, part) {
    const p = (await this._manifest(id)).parts[part - 1];
    if (!p) throw new SourceError(`${id}: no part ${part}`);
    return this._download(id, p.audio, 'blob');
  }

  /**
   * The item's cover image (the file `manifest.cover` names in the item folder), or null when
   * the manifest names none.
   * @returns {Promise<Blob|null>}
   */
  async getCover(id) {
    const m = await this._manifest(id);
    if (!m.cover) return null;
    return this._download(id, m.cover, 'blob');
  }

  // ---- progress (§2.4: one file per device) -------------------------------------------------
  /**
   * Every device's `state/progress-*.json`, merged (newest `updated` per item wins). A file that
   * is not valid progress is skipped.
   * @returns {Promise<{file: import('./formats.js').ProgressFile, etag: null}>}
   */
  async readProgress() {
    return this._withLayout(async (L) => {
      // Listing all of state/ and filtering here: Drive's `name contains` matches word prefixes only.
      const files = (await this.drive.list(`${quote(L.state)} in parents and trashed=false`, 'files(id,name,modifiedTime)')).filter(
        (f) => PROGRESS_NAME.test(f.name ?? ''),
      );
      const own = files.find((f) => f.name === this._ownName);
      if (own) this._ownFileId = own.id;
      const parsed = await Promise.all(
        files.map(async (f) => {
          let text;
          try {
            text = await this.drive.getMedia(f.id, 'text');
          } catch (e) {
            if (e?.status === 404) return null; // deleted since the listing
            throw e; // offline or signed out: better no merge than a partial one
          }
          try {
            return parseProgress(text);
          } catch (e) {
            console.warn(`skipping ${f.name}: ${e.message}`);
            return null;
          }
        }),
      );
      let file = { version: 1, items: {} };
      for (const p of parsed) if (p) file = mergeProgress(file, p);
      return { file, etag: null };
    });
  }

  /**
   * Overwrite this device's own progress file (created on first write). Nobody else writes it,
   * so a plain overwrite loses nothing. Writes run one at a time: two overlapping first writes
   * (hide -> save now, then visible -> sync) would otherwise both create the file. A failed
   * write does not block the next one.
   * @param {import('./formats.js').ProgressFile} file
   */
  writeProgress(file) {
    const run = this._writes.then(() => this._writeProgressNow(file));
    this._writes = run.catch(() => {});
    return run;
  }

  async _writeProgressNow(file) {
    const body = JSON.stringify(file);
    await this._withLayout(async (L) => {
      if (!this._ownFileId) {
        const hits = await this.drive.list(`name=${quote(this._ownName)} and ${quote(L.state)} in parents and trashed=false`, 'files(id,name)');
        this._ownFileId = hits[0]?.id ?? null;
      }
      if (this._ownFileId) {
        try {
          await this.drive.updateMedia(this._ownFileId, body, 'application/json');
          return;
        } catch (e) {
          if (e?.status !== 404) throw e;
          this._ownFileId = null; // deleted by hand: create it again
        }
      }
      const created = await this.drive.uploadMultipart(L.state, this._ownName, body, 'application/json');
      this._ownFileId = created?.id ?? null;
    });
  }

  // ---- shelves (§2.5: one file per device) --------------------------------------------------
  get _shelvesName() {
    return `shelves-${this.deviceId}.json`;
  }

  /**
   * Every device's `state/shelves-*.json`, merged per key (newest `updated` wins). A file that
   * cannot be read as shelves counts as empty.
   * @returns {Promise<import('./shelves.js').ShelvesFile>}
   */
  readShelves() {
    return this._readStateFiles(SHELVES_NAME, this._shelvesName, '_shelvesFileId', parseShelves, mergeShelves, emptyShelves());
  }

  /**
   * Read every `state/<name>` matching `pattern` (one per device), parse and merge them; `ownName`
   * is this device's file, whose id is cached in `this[idKey]`.
   */
  async _readStateFiles(pattern, ownName, idKey, parse, merge, empty) {
    return this._withLayout(async (L) => {
      const files = (await this.drive.list(`${quote(L.state)} in parents and trashed=false`, 'files(id,name,modifiedTime)')).filter(
        (f) => pattern.test(f.name ?? ''),
      );
      const own = files.find((f) => f.name === ownName);
      if (own) this[idKey] = own.id;
      const parsed = await Promise.all(
        files.map(async (f) => {
          try {
            return parse(await this.drive.getMedia(f.id, 'text'));
          } catch (e) {
            if (e?.status === 404) return null; // deleted since the listing
            throw e; // offline or signed out: better no merge than a partial one
          }
        }),
      );
      let file = empty;
      for (const p of parsed) if (p) file = merge(file, p);
      return file;
    });
  }

  /**
   * Overwrite this device's own shelves file (created on first write); one write at a time.
   * @param {import('./shelves.js').ShelvesFile} file
   */
  writeShelves(file) {
    const run = this._shelfWrites.then(() => this._writeOwnState(this._shelvesName, JSON.stringify(file), '_shelvesFileId'));
    this._shelfWrites = run.catch(() => {});
    return run;
  }

  // ---- pronunciation fixes (§2.7: one file per device) --------------------------------------
  get _pronunciationsName() {
    return `pronunciations-${this.deviceId}.json`;
  }

  /**
   * Every device's `state/pronunciations-*.json`, merged per key (§2.7). A file that cannot be
   * read as pronunciations counts as empty.
   * @returns {Promise<import('./pronunciations.js').PronunciationsFile>}
   */
  readPronunciations() {
    return this._readStateFiles(
      PRONUNCIATIONS_NAME,
      this._pronunciationsName,
      '_pronunciationsFileId',
      parsePronunciations,
      mergePronunciations,
      emptyPronunciations(),
    );
  }

  /**
   * Overwrite this device's own pronunciations file (created on first write); one write at a time.
   * @param {import('./pronunciations.js').PronunciationsFile} file
   */
  writePronunciations(file) {
    const run = this._pronunciationWrites.then(() =>
      this._writeOwnState(this._pronunciationsName, JSON.stringify(file), '_pronunciationsFileId'),
    );
    this._pronunciationWrites = run.catch(() => {});
    return run;
  }

  /** Create or overwrite `state/<name>`; `idKey` caches its file id on this object. */
  async _writeOwnState(name, body, idKey) {
    await this._withLayout(async (L) => {
      if (!this[idKey]) {
        const hits = await this.drive.list(`name=${quote(name)} and ${quote(L.state)} in parents and trashed=false`, 'files(id,name)');
        this[idKey] = hits[0]?.id ?? null;
      }
      if (this[idKey]) {
        try {
          await this.drive.updateMedia(this[idKey], body, 'application/json');
          return;
        } catch (e) {
          if (e?.status !== 404) throw e;
          this[idKey] = null; // deleted by hand: create it again
        }
      }
      const created = await this.drive.uploadMultipart(L.state, name, body, 'application/json');
      this[idKey] = created?.id ?? null;
    });
  }

  // ---- worker status (§2.6) -----------------------------------------------------------------
  /**
   * The PC's `state/worker-status.json`, parsed, or null when there is none or it cannot be
   * read as a status. Drive errors (offline, signed out) pass through; callers polling it
   * should ignore them rather than ask for a sign-in.
   * @returns {Promise<import('./formats.js').WorkerStatus|null>}
   */
  async readWorkerStatus() {
    return this._withLayout(async (L) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!this._statusFileId) {
          const hits = await this.drive.list(
            `name=${quote(WORKER_STATUS)} and ${quote(L.state)} in parents and trashed=false`,
            'files(id,name,modifiedTime)',
          );
          if (!hits.length) return null;
          this._statusFileId = hits[0].id;
        }
        let text;
        try {
          text = await this.drive.getMedia(this._statusFileId, 'text');
        } catch (e) {
          if (e?.status !== 404) throw e;
          this._statusFileId = null; // replaced by a new file: look it up again
          continue;
        }
        try {
          return parseWorkerStatus(text);
        } catch (e) {
          console.warn(`worker status ignored: ${e.message}`);
          return null;
        }
      }
      return null;
    });
  }

  // ---- deleting an item everywhere (§2.4 "Removed items") --------------------------------------
  /**
   * Permanently delete `Library/<id>/` (manifest, parts, cover and the cached original in
   * `source/`) with one files.delete per folder. A pending `Inbox/<id>.reconvert.json` goes first,
   * so the PC cannot bring the item back. Every Library folder with exactly that name is deleted
   * (Drive allows duplicates). A folder that is already gone (404, or not found by name) counts as
   * deleted. Other errors pass through (DriveError: `auth`, 403, network).
   * `serverTime` is Drive's clock from the last DELETE response (null when it sent none), so the
   * tombstone is not stamped with a skewed phone clock.
   * @param {string} id
   * @returns {Promise<{alreadyGone:boolean, serverTime:string|null}>}
   */
  async deleteItem(id) {
    if (typeof id !== 'string' || !ITEM_ID.test(id)) throw new SourceError(`not an item id: ${String(id).slice(0, 60)}`);
    let serverTime = null;
    const del = async (fileId) => {
      try {
        const r = await this.drive.deleteFile(fileId);
        if (r?.serverTime) serverTime = r.serverTime;
        return true;
      } catch (e) {
        if (e?.status !== 404) throw e;
        return false;
      }
    };
    let deleted = 0;
    await this._withLayout(async (L) => {
      deleted = 0;
      const name = `${id}.reconvert.json`;
      const requests = await this.drive.list(`name=${quote(name)} and ${quote(L.inbox)} in parents and trashed=false`, 'files(id,name,parents)');
      for (const f of requests) {
        if (f.name === name && (!f.parents || f.parents.includes(L.inbox))) await del(f.id);
      }
      // Looked up by name rather than from the cache: the folder may have been replaced.
      const folders = await this.drive.list(
        `name=${quote(id)} and ${quote(L.library)} in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
        'files(id,name,parents)',
      );
      for (const f of folders) {
        if (f.name !== id || (f.parents && !f.parents.includes(L.library))) continue;
        if (await del(f.id)) deleted += 1;
      }
    });
    this._items.delete(id);
    this._dropItem(id);
    return { alreadyGone: deleted === 0, serverTime };
  }

  // ---- Inbox --------------------------------------------------------------------------------
  /** @returns {Promise<{name:string, created:string}[]>} "Waiting for PC" (tags stripped) */
  async listInbox() {
    return this._withLayout(async (L) => {
      const files = await this.drive.list(
        `${quote(L.inbox)} in parents and trashed=false and mimeType != '${FOLDER_MIME}'`,
        'files(id,name,createdTime)',
      );
      return files.map((f) => ({ name: inboxDisplayName(f.name), created: f.createdTime ?? '' }));
    });
  }

  /**
   * Put a file or a link into Inbox for the PC, named with the §2.3 prefixes.
   * @param {File|Blob|string} input  a File (with .name) or a URL string
   * @param {{engine?:string|null, voice?:string|null, language?:string|null, dialogue?:boolean,
   *   onProgress?: (p:{loaded:number,total:number}) => void}} [o]
   * @returns {Promise<{id:string, name:string, displayName:string}>}
   */
  async upload(input, { engine, voice, language, dialogue, onProgress } = {}) {
    let name;
    let body;
    let mime;
    if (typeof input === 'string') {
      const url = parseHttpUrl(input);
      if (!url) throw new SourceError('That does not look like a web link (http or https).');
      name = urlFileName(url);
      body = urlShortcut(url);
      mime = 'application/internet-shortcut';
    } else if (input && typeof input.size === 'number') {
      name = input.name || 'upload';
      body = input;
      mime = input.type || mimeFor(name);
    } else {
      throw new SourceError('Nothing to upload.');
    }
    const fullName = inboxName(name, { engine, voice, language, dialogue });
    const created = await this._withLayout((L) => this.drive.upload(L.inbox, fullName, body, mime, { onProgress }));
    return { id: created?.id ?? '', name: fullName, displayName: stripInboxTags(fullName) };
  }

  /**
   * Ask the PC to convert an item again in another voice: `Inbox/<id>.reconvert.json` (§2.3).
   * @param {string} id
   * @param {'simple'|'expressive'} engine
   * @param {string} [voice]
   */
  async requestReconvert(id, engine, voice) {
    if (!ENGINES.has(engine)) throw new SourceError(`unknown engine ${engine}`);
    const name = `${id}.reconvert.json`;
    const req = { action: 'reconvert', id, engine };
    if (voice) req.voice = voice;
    const body = JSON.stringify(req);
    await this._withLayout(async (L) => {
      const hits = await this.drive.list(`name=${quote(name)} and ${quote(L.inbox)} in parents and trashed=false`, 'files(id,name)');
      if (hits.length) await this.drive.updateMedia(hits[0].id, body, 'application/json');
      else await this.drive.uploadMultipart(L.inbox, name, body, 'application/json');
    });
  }
}
