// Google Drive v3 REST helpers for the app (ARCHITECTURE §4.5 "Drive calls"). Pure `fetch`, no
// DOM, no Google client library. The token comes from a getter (auth.js in the app, a stub in
// tests), so nothing here knows how sign-in works.
//
// Errors are DriveError: `status` is the HTTP status (0 for network trouble), `auth: true` means
// "no usable token" (the caller shows "Sign in to sync"). 429/5xx and Drive's 403 rate-limit
// answers are retried with backoff. Tokens are never put in messages or logs.

export const API = 'https://www.googleapis.com/drive/v3';
export const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
/** Drive documents multipart uploads for files up to 5 MB; bigger ones go resumable. */
export const MULTIPART_MAX = 5 * 1024 * 1024;
/** Resumable chunks must be multiples of 256 KiB (except the last). */
export const CHUNK_UNIT = 256 * 1024;
export const DEFAULT_CHUNK = 8 * 1024 * 1024;

const FILE_FIELDS = 'id,name,mimeType,modifiedTime,createdTime,size,parents';
const DEFAULT_LIST_FIELDS = 'files(id,name,mimeType,modifiedTime,createdTime,size,parents)';
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

export class DriveError extends Error {
  /**
   * @param {string} message
   * @param {{status?:number, auth?:boolean, reason?:string, code?:string}} [o]
   */
  constructor(message, { status = 0, auth = false, reason, code } = {}) {
    super(message);
    this.name = 'DriveError';
    this.status = status;
    this.auth = auth;
    if (reason) this.reason = reason;
    if (code) this.code = code;
  }
}

/**
 * A Drive query string literal: `it's` -> `'it\'s'`. Backslashes first, so the escape added for
 * a quote is not escaped again.
 * @param {string} s
 */
export function quote(s) {
  return `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Wait before retry `attempt` (0-based): 0.5 s, 1 s, 2 s … (max 8 s) plus jitter, or Retry-After. */
export function backoffMs(attempt, retryAfter = null, random = Math.random) {
  const secs = Number(retryAfter);
  if (retryAfter != null && Number.isFinite(secs) && secs >= 0) return Math.min(30, secs) * 1000;
  return Math.min(8000, 500 * 2 ** attempt) + Math.floor(random() * 250);
}

/** `Range: bytes=0-524287` -> 524288 (the next byte to send); missing -> 0 (nothing stored). */
export function nextOffsetFromRange(range) {
  const m = /bytes=(\d+)-(\d+)/.exec(range ?? '');
  return m ? Number(m[2]) + 1 : 0;
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function errorInfo(res) {
  try {
    const data = await res.clone().json();
    const err = data?.error ?? {};
    return { message: typeof err.message === 'string' ? err.message : '', reason: err.errors?.[0]?.reason ?? err.status };
  } catch {
    return { message: '', reason: undefined };
  }
}

function retryable(status, reason) {
  return status === 408 || status === 429 || status >= 500 || (status === 403 && RATE_REASONS.has(reason));
}

function randomBoundary() {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `anagnostes-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export class Drive {
  /**
   * @param {{getToken: () => (string|null|Promise<string|null>), invalidateToken?: () => void,
   *   fetch?: typeof fetch, sleep?: (ms:number) => Promise<void>, retries?: number,
   *   chunkSize?: number}} o
   *   `getToken` returns a token without user interaction, or null (-> DriveError auth:true).
   *   `invalidateToken` is called on a 401 so the cached token is not reused.
   */
  constructor({ getToken, invalidateToken = () => {}, fetch = globalThis.fetch?.bind(globalThis), sleep = defaultSleep, retries = 3, chunkSize = DEFAULT_CHUNK }) {
    this._getToken = getToken;
    this._invalidate = invalidateToken;
    this._fetch = fetch;
    this._sleep = sleep;
    this.retries = retries;
    this.chunkSize = chunkSize;
  }

  async _authHeaders(init) {
    const token = await this._getToken();
    if (!token) throw new DriveError('Not signed in to Google Drive.', { auth: true, status: 401 });
    const headers = new Headers(init.headers ?? {});
    headers.set('Authorization', `Bearer ${token}`);
    return headers;
  }

  _unauthorized() {
    try {
      this._invalidate();
    } catch {
      /* the auth module's problem; the error below still reaches the UI */
    }
    return new DriveError('Google sign-in expired.', { status: 401, auth: true });
  }

  /**
   * One authorised request; returns the response whatever its status, except 401 (throws auth)
   * and network failure (resolves null). Used where the caller reads non-OK statuses itself.
   */
  async _raw(url, init = {}) {
    const headers = await this._authHeaders(init);
    let res;
    try {
      // redirect stays 'follow': a resumable 308 has no Location, and fetch returns such a
      // response as is; 'manual' would turn it into an unreadable opaque redirect.
      res = await this._fetch(url, { ...init, headers });
    } catch {
      return null;
    }
    if (res.status === 401) throw this._unauthorized();
    return res;
  }

  /**
   * Authorised request with retries. Network failures are retried only when `retryNetwork`
   * (default: GET/PATCH, which are safe to repeat; a repeated POST could create a duplicate).
   * @returns {Promise<Response>} an OK response
   */
  async request(url, init = {}, { retryNetwork } = {}) {
    const method = (init.method ?? 'GET').toUpperCase();
    const again = retryNetwork ?? (method === 'GET' || method === 'PATCH');
    for (let attempt = 0; ; attempt++) {
      const res = await this._raw(url, init);
      if (!res) {
        if (again && attempt < this.retries) {
          await this._sleep(backoffMs(attempt));
          continue;
        }
        throw new DriveError('Google Drive is not reachable.', { code: 'network' });
      }
      if (res.ok) return res;
      const info = await errorInfo(res);
      if (retryable(res.status, info.reason) && attempt < this.retries) {
        await this._sleep(backoffMs(attempt, res.headers.get('Retry-After')));
        continue;
      }
      throw new DriveError(`Drive: ${info.message || `HTTP ${res.status}`}`, { status: res.status, reason: info.reason });
    }
  }

  /**
   * files.list over every page.
   * @param {string} q  Drive query (build literals with quote())
   * @param {string} [fields]  the `files(...)` part; nextPageToken is added
   * @returns {Promise<object[]>}
   */
  async list(q, fields = DEFAULT_LIST_FIELDS) {
    const out = [];
    let pageToken = null;
    do {
      const p = new URLSearchParams({ q, fields: `nextPageToken,${fields}`, pageSize: '1000', spaces: 'drive' });
      if (pageToken) p.set('pageToken', pageToken);
      const data = await (await this.request(`${API}/files?${p}`)).json();
      if (Array.isArray(data?.files)) out.push(...data.files);
      pageToken = data?.nextPageToken || null;
    } while (pageToken);
    return out;
  }

  /**
   * Download a file's content (files.get?alt=media).
   * @param {string} fileId
   * @param {'response'|'blob'|'text'|'json'} [as]
   */
  async getMedia(fileId, as = 'response') {
    const res = await this.request(`${API}/files/${encodeURIComponent(fileId)}?alt=media`);
    if (as === 'blob') return res.blob();
    if (as === 'text') return res.text();
    if (as === 'json') return res.json();
    return res;
  }

  /** @returns {Promise<{emailAddress?:string, displayName?:string}>} the signed-in user */
  async about() {
    const res = await this.request(`${API}/about?fields=${encodeURIComponent('user(emailAddress,displayName)')}`);
    return (await res.json())?.user ?? {};
  }

  /**
   * Create a file with metadata and content in one request (files up to 5 MB).
   * @param {string} parentId
   * @param {string} name
   * @param {Blob|string} body
   * @param {string} mime
   * @param {{onProgress?: (p:{loaded:number, total:number}) => void}} [o]
   * @returns {Promise<object>} the created file (FILE_FIELDS)
   */
  async uploadMultipart(parentId, name, body, mime, { onProgress } = {}) {
    const total = typeof body === 'string' ? new Blob([body]).size : body.size;
    onProgress?.({ loaded: 0, total });
    const boundary = randomBoundary();
    const meta = { name, parents: [parentId], mimeType: mime };
    const payload = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`,
      body,
      `\r\n--${boundary}--\r\n`,
    ]);
    const res = await this.request(`${UPLOAD_API}/files?uploadType=multipart&fields=${FILE_FIELDS}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: payload,
    });
    const file = await res.json();
    onProgress?.({ loaded: total, total });
    return file;
  }

  /**
   * Resumable upload in chunks (multiples of 256 KiB, 8 MiB by default). After a failed chunk
   * the session is asked how much it has (`Content-Range: bytes * /N`) and the upload goes on
   * from there.
   * @param {string} parentId
   * @param {string} name
   * @param {Blob} blob
   * @param {string} mime
   * @param {{onProgress?: (p:{loaded:number, total:number}) => void, chunkSize?: number}} [o]
   * @returns {Promise<object>} the created file
   */
  async uploadResumable(parentId, name, blob, mime, { onProgress, chunkSize = this.chunkSize } = {}) {
    const total = blob.size;
    if (total === 0) return this.uploadMultipart(parentId, name, blob, mime, { onProgress });
    const size = Math.max(CHUNK_UNIT, Math.floor(chunkSize / CHUNK_UNIT) * CHUNK_UNIT);
    const start = await this.request(
      `${UPLOAD_API}/files?uploadType=resumable&fields=${FILE_FIELDS}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': mime,
          'X-Upload-Content-Length': String(total),
        },
        body: JSON.stringify({ name, parents: [parentId], mimeType: mime }),
      },
      { retryNetwork: true }, // starting a session creates nothing yet
    );
    const session = start.headers.get('Location');
    if (!session) {
      // The page could not read the session URL (Location not exposed to CORS). Fall back to a
      // single multipart request: no resume and no progress, and Drive documents multipart only
      // up to 5 MB, so a large file may be refused; still better than failing outright.
      return this.uploadMultipart(parentId, name, blob, mime, { onProgress });
    }

    const done = async (res) => {
      onProgress?.({ loaded: total, total });
      return res.json();
    };
    const fail = async (res, what) => {
      const info = res ? await errorInfo(res) : { message: '' };
      const status = res?.status ?? 0;
      // 404/410: the session expired (about a week) or was cancelled; the caller starts over.
      const code = status === 404 || status === 410 ? 'upload-expired' : res ? undefined : 'network';
      return new DriveError(`Upload ${what}: ${info.message || (res ? `HTTP ${status}` : 'no connection')}`, { status, code });
    };

    let offset = 0;
    let failures = 0;
    let stalls = 0;
    onProgress?.({ loaded: 0, total });
    for (;;) {
      const end = Math.min(offset + size, total);
      const res = await this._raw(session, {
        method: 'PUT',
        headers: { 'Content-Range': `bytes ${offset}-${end - 1}/${total}` },
        body: blob.slice(offset, end),
      });
      if (res && (res.status === 200 || res.status === 201)) return done(res);
      if (res && res.status === 308) {
        const next = nextOffsetFromRange(res.headers.get('Range'));
        // No progress after a chunk the server accepted: an unreadable Range header would loop
        // forever, so give up after a few rounds.
        if (next <= offset) {
          if (++stalls > this.retries) throw new DriveError('Upload made no progress.', { code: 'stalled' });
        } else {
          stalls = 0;
        }
        offset = next;
        failures = 0;
        onProgress?.({ loaded: offset, total });
        continue;
      }
      if (res && !retryable(res.status, (await errorInfo(res)).reason)) throw await fail(res, 'failed');
      if (++failures > this.retries) throw await fail(res, 'failed after retries');
      await this._sleep(backoffMs(failures - 1, res?.headers.get('Retry-After')));
      // Ask the session what it has, then resend from there.
      const status = await this._raw(session, { method: 'PUT', headers: { 'Content-Range': `bytes */${total}` } });
      if (status && (status.status === 200 || status.status === 201)) return done(status);
      if (status && status.status === 308) {
        offset = nextOffsetFromRange(status.headers.get('Range'));
        onProgress?.({ loaded: offset, total });
      } else if (status && (status.status === 404 || status.status === 410)) {
        throw await fail(status, 'expired');
      }
      // Otherwise (no answer, 5xx) resend the same chunk on the next round.
    }
  }

  /**
   * Upload choosing multipart (≤ 5 MB) or resumable.
   * @param {string} parentId
   * @param {string} name
   * @param {Blob|string} body
   * @param {string} mime
   * @param {{onProgress?: (p:{loaded:number, total:number}) => void}} [o]
   */
  upload(parentId, name, body, mime, o = {}) {
    const blob = typeof body === 'string' ? new Blob([body], { type: mime }) : body;
    return blob.size <= MULTIPART_MAX
      ? this.uploadMultipart(parentId, name, body, mime, o)
      : this.uploadResumable(parentId, name, blob, mime, o);
  }

  /**
   * Replace a file's content, keeping its id and name (PATCH upload).
   * @param {string} fileId
   * @param {Blob|string} body
   * @param {string} mime
   */
  async updateMedia(fileId, body, mime) {
    const res = await this.request(`${UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=${FILE_FIELDS}`, {
      method: 'PATCH',
      headers: { 'Content-Type': mime },
      body,
    });
    return res.json();
  }

  /**
   * Permanently delete a file, or a folder with everything in it the user owns (files.delete:
   * no trash). Repeating it is safe (a second call gets 404), so network failures are retried.
   * @param {string} fileId
   * @returns {Promise<{serverTime:string|null}>} Drive's clock from the answer's Date header
   *   (ISO), so a time stamped from it does not depend on this device's clock
   */
  async deleteFile(fileId) {
    const res = await this.request(`${API}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' }, { retryNetwork: true });
    const t = Date.parse(res.headers?.get?.('Date') ?? '');
    return { serverTime: Number.isNaN(t) ? null : new Date(t).toISOString() };
  }
}
