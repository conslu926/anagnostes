// Google sign-in and the access-token lifecycle (ARCHITECTURE §4.5). Nothing else in the app
// knows how tokens are obtained, so a token service could replace this module later.
//
// A static site gets no refresh token, and iOS allows the Google popup only inside a tap. So:
// - the Google Identity Services (GIS) token client is prepared ahead of time (the script is
//   loaded on demand, once) so that a tap can call requestAccessToken() synchronously;
// - the token (about 1 h) is cached in localStorage `anagnostes.auth` as
//   {token, expiresAt, email?, name?} and handed out only while it has >= 2 min left;
// - the email (from Drive `about`, allowed under drive.file) is the next sign-in's login_hint.
// Tokens are never logged.

export const GIS_SRC = 'https://accounts.google.com/gsi/client';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
/** A cached token is used only while it has at least this long to live. */
export const MIN_TOKEN_LIFE_MS = 2 * 60 * 1000;
const KEY = 'anagnostes.auth';
const ABOUT_URL = `https://www.googleapis.com/drive/v3/about?fields=${encodeURIComponent('user(emailAddress,displayName)')}`;

/**
 * Why the last interactive request gave no token:
 * 'not-ready'     the Google script is still loading: ask for one more tap
 * 'load-failed'   the Google script could not be loaded (offline?)
 * 'popup-closed'  the user closed the popup
 * 'popup-blocked' the popup could not open
 * 'denied'        the user refused, or Google returned an error
 * 'scope-denied'  signed in but Drive access was unticked
 * 'no-client'     no client id configured
 * 'signed-out'    signOut() ran while waiting
 * @typedef {'not-ready'|'load-failed'|'popup-closed'|'popup-blocked'|'denied'|'scope-denied'|'no-client'|'signed-out'|null} AuthReason
 */

/** @typedef {{signedIn:boolean, email:string|null, name:string|null, ready:boolean, reason:AuthReason}} AuthStatus */

let gisPromise = null;

/**
 * Load the GIS script: one <script> tag per page, however often this is called.
 * @param {Document} [doc]
 * @returns {Promise<any>} the `google` global
 */
export function loadGisScript(doc = globalThis.document) {
  if (globalThis.google?.accounts?.oauth2) return Promise.resolve(globalThis.google);
  if (gisPromise) return gisPromise;
  gisPromise = new Promise((resolve, reject) => {
    if (!doc) {
      reject(new Error('no document to load Google sign-in into'));
      return;
    }
    let s = doc.querySelector(`script[src="${GIS_SRC}"]`);
    const fresh = !s;
    if (fresh) {
      s = doc.createElement('script');
      s.src = GIS_SRC;
      s.async = true;
    }
    s.addEventListener('load', () => {
      if (globalThis.google?.accounts?.oauth2) resolve(globalThis.google);
      else reject(new Error('Google sign-in did not initialise'));
    });
    s.addEventListener('error', () => {
      s.remove(); // so a later attempt adds a working tag
      reject(new Error('could not load Google sign-in'));
    });
    if (fresh) doc.head.append(s);
  }).catch((e) => {
    gisPromise = null; // allow a retry (e.g. once back online)
    throw e;
  });
  return gisPromise;
}

export class Auth {
  /**
   * @param {{clientId: string, storage?: Storage, loadGis?: () => Promise<any>,
   *   fetch?: typeof fetch, now?: () => number}} o
   */
  constructor({ clientId, storage = safeLocalStorage(), loadGis = () => loadGisScript(), fetch = globalThis.fetch?.bind(globalThis), now = () => Date.now() }) {
    this.clientId = clientId;
    this._storage = storage;
    this._loadGis = loadGis;
    this._fetch = fetch;
    this._now = now;
    this._google = null;
    this._client = null;
    this._loading = null;
    this._loadFailed = false;
    this._waiting = [];
    this._listeners = new Set();
    /** @type {AuthReason} */
    this.reason = null;
  }

  // ---- cache --------------------------------------------------------------------------------
  _read() {
    try {
      const v = JSON.parse(this._storage?.getItem(KEY) ?? 'null');
      return v && typeof v === 'object' ? v : null;
    } catch {
      return null;
    }
  }

  _write(rec) {
    try {
      if (rec) this._storage?.setItem(KEY, JSON.stringify(rec));
      else this._storage?.removeItem(KEY);
    } catch {
      /* storage blocked: the token lives only as long as this page */
    }
    this._memory = rec;
  }

  _record() {
    return this._read() ?? this._memory ?? null;
  }

  _validToken() {
    const rec = this._record();
    if (!rec?.token || !Number.isFinite(rec.expiresAt)) return null;
    return rec.expiresAt - this._now() >= MIN_TOKEN_LIFE_MS ? rec.token : null;
  }

  // ---- state --------------------------------------------------------------------------------
  /** @returns {AuthStatus} */
  status() {
    const rec = this._record();
    return {
      signedIn: Boolean(this._validToken()),
      email: rec?.email ?? null,
      name: rec?.name ?? null,
      ready: Boolean(this._client),
      reason: this.reason,
    };
  }

  /** @returns {{email:string, name:string|null}|null} the last signed-in account (kept after the token expires) */
  account() {
    const rec = this._record();
    return rec?.email ? { email: rec.email, name: rec.name ?? null } : null;
  }

  /**
   * @param {(s: AuthStatus) => void} fn  called on sign-in, sign-out, token loss, and readiness
   * @returns {() => void} unsubscribe
   */
  onAuthChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit() {
    const s = this.status();
    for (const fn of [...this._listeners]) {
      try {
        fn(s);
      } catch (e) {
        console.warn('auth listener failed', e);
      }
    }
  }

  // ---- GIS ----------------------------------------------------------------------------------
  /**
   * Load the Google script and prepare the token client, so a later tap can open the popup
   * at once. Safe to call often. @returns {Promise<boolean>} ready
   */
  preload() {
    if (this._client) return Promise.resolve(true);
    if (!this.clientId) return Promise.resolve(false);
    if (!this._loading) {
      this._loading = Promise.resolve()
        .then(() => this._loadGis())
        .then((google) => {
          this._init(google);
          this._loadFailed = false;
          this._emit();
          return true;
        })
        .catch((e) => {
          console.warn('Google sign-in unavailable:', e?.message ?? e);
          this._loadFailed = true;
          this._loading = null;
          return false;
        });
    }
    return this._loading;
  }

  _init(google) {
    this._google = google;
    this._client = google.accounts.oauth2.initTokenClient({
      client_id: this.clientId,
      scope: DRIVE_SCOPE,
      prompt: '',
      callback: (resp) => this._onToken(resp),
      error_callback: (err) => this._onError(err),
    });
  }

  _settle(token, reason) {
    this.reason = reason;
    const waiting = this._waiting;
    this._waiting = [];
    for (const resolve of waiting) resolve(token);
  }

  _onToken(resp) {
    if (!resp || resp.error || !resp.access_token) {
      this._settle(null, 'denied');
      return;
    }
    const oauth2 = this._google?.accounts?.oauth2;
    if (typeof oauth2?.hasGrantedAllScopes === 'function' && !oauth2.hasGrantedAllScopes(resp, DRIVE_SCOPE)) {
      this._settle(null, 'scope-denied');
      return;
    }
    const prev = this._record();
    const secs = Number(resp.expires_in);
    const rec = {
      token: resp.access_token,
      expiresAt: this._now() + (Number.isFinite(secs) && secs > 0 ? secs : 3600) * 1000,
      email: prev?.email,
      name: prev?.name,
    };
    this._write(rec);
    this._settle(rec.token, null);
    this._emit();
    this._fetchAccount(rec.token);
  }

  _onError(err) {
    const type = err?.type;
    this._settle(null, type === 'popup_closed' ? 'popup-closed' : type === 'popup_failed_to_open' ? 'popup-blocked' : 'denied');
  }

  /** Email + name for the settings sheet and login_hint; a different account may have been picked. */
  async _fetchAccount(token) {
    if (!this._fetch) return;
    try {
      const res = await this._fetch(ABOUT_URL, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const user = (await res.json())?.user ?? {};
      const rec = this._record();
      if (!rec || rec.token !== token) return; // signed out or replaced meanwhile
      this._write({ ...rec, email: user.emailAddress ?? rec.email, name: user.displayName ?? rec.name });
      this._emit();
    } catch {
      /* email is only a nicety */
    }
  }

  // ---- public -------------------------------------------------------------------------------
  /**
   * A token, or null.
   * interactive:false returns the cached token if it has >= 2 min left, else null (and starts
   * loading the Google script so a sign-in tap can work at once).
   * interactive:true must be called inside a tap handler: when no cached token is good, it calls
   * requestAccessToken() synchronously (iOS opens popups only within the tap). If the Google
   * script is not ready yet it resolves null with reason 'not-ready': ask for one more tap.
   * @param {{interactive?: boolean}} [o]
   * @returns {Promise<string|null>}
   */
  getAccessToken({ interactive = false } = {}) {
    const cached = this._validToken();
    if (cached) return Promise.resolve(cached);
    if (!interactive) {
      this.preload();
      return Promise.resolve(null);
    }
    if (!this.clientId) {
      this.reason = 'no-client';
      return Promise.resolve(null);
    }
    if (!this._client) {
      this.reason = this._loadFailed ? 'load-failed' : 'not-ready';
      this.preload();
      return Promise.resolve(null);
    }
    this.reason = null;
    const result = new Promise((resolve) => this._waiting.push(resolve));
    const hint = this._record()?.email;
    // Nothing is awaited before this line: the popup must open inside the user's tap.
    this._client.requestAccessToken(hint ? { prompt: '', login_hint: hint } : { prompt: '' });
    return result;
  }

  /** Forget the cached token (Drive answered 401); the account stays as the next login_hint. */
  invalidateToken() {
    const rec = this._record();
    if (!rec?.token) return;
    const { token, expiresAt, ...rest } = rec;
    this._write(rest.email ? rest : null);
    this._emit();
  }

  /** Revoke the token with Google (when the script is loaded) and clear the cache. */
  signOut() {
    const rec = this._record();
    this._settle(null, 'signed-out');
    try {
      const oauth2 = this._google?.accounts?.oauth2;
      if (rec?.token && typeof oauth2?.revoke === 'function') oauth2.revoke(rec.token, () => {});
    } catch {
      /* revocation is best effort; the cache is cleared anyway */
    }
    this._write(null);
    this._emit();
  }
}

function safeLocalStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

// ---- module-level API (ARCHITECTURE §4.5) -----------------------------------------------------
let current = null;

/**
 * Set up auth for this page (replaces any earlier instance; tests call it repeatedly).
 * @param {{clientId: string, storage?: Storage, loadGis?: () => Promise<any>, fetch?: typeof fetch,
 *   now?: () => number}} o
 * @returns {Auth}
 */
export function initAuth(o) {
  current = new Auth(o);
  return current;
}

/** @param {{interactive?: boolean}} [o] @returns {Promise<string|null>} */
export function getAccessToken(o) {
  return current ? current.getAccessToken(o) : Promise.resolve(null);
}

/** Revoke and forget the token. */
export function signOut() {
  current?.signOut();
}

/** @param {(s: AuthStatus) => void} fn @returns {() => void} unsubscribe */
export function onAuthChange(fn) {
  return current ? current.onAuthChange(fn) : () => {};
}

/** @returns {{email:string, name:string|null}|null} */
export function account() {
  return current ? current.account() : null;
}

/** Drop the cached token after a 401. */
export function invalidateToken() {
  current?.invalidateToken();
}

/** @returns {AuthStatus} */
export function authStatus() {
  return current
    ? current.status()
    : { signedIn: false, email: null, name: null, ready: false, reason: 'no-client' };
}

/** Load the Google script ahead of a sign-in tap. @returns {Promise<boolean>} */
export function preloadAuth() {
  return current ? current.preload() : Promise.resolve(false);
}
