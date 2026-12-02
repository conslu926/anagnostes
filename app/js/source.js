// Library sources (ARCHITECTURE §4.4). LocalFolderSource reads a Library folder served as
// static files (Step 4: testdata/library/ via scripts/serve-testlib.ps1). DriveSource comes in
// Step 5 with the same methods.
//
// A static server cannot list folders, so a local Library carries `index.json`:
//   {"items": [{"id": "<id>", "updated": "<ISO time the manifest was written>"}]}
// written by scripts/make-testlib.py.

import { parseManifest, parseTiming, parseProgress } from './formats.js';
import { mergeProgress } from './progress.js';

export class SourceError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = 'SourceError';
    this.status = status;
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
