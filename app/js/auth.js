// Google sign-in and the access-token lifecycle (ARCHITECTURE §4.5). Nothing else in the app
// knows how tokens are obtained, so a token service could replace this module later.
//
// A static site gets no refresh token, and iOS allows the Google popup only inside a tap. So:
// - the Google Identity Services (GIS) token client is prepared ahead of time (the script is
//   loaded on demand, once) so that a tap can call requestAccessToken() synchronously;
// - the token (about 1 h) is cached in localStorage `anagnostes.auth` as
//   {token, expiresAt, email?, name?} and handed out only while it has >= 2 min left;
// - the email (from Drive `about`, allowed under drive.file) is the next sign-in's login_hint;
// - renewal rides on the user's next tap (main.js calls renewQuietly() from a capture listener
//   when shouldRenew() says so): a second token client asks with prompt 'none', so a
//   still-granted account gets a token with no chooser. A failure only shows the chip.
// Tokens are never logged.

export const GIS_SRC = 'https://accounts.google.com/gsi/client';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
/** A cached token is used only while it has at least this long to live. */
export const MIN_TOKEN_LIFE_MS = 2 * 60 * 1000;
/** A tap renews the token once it has less than this left (or none). */
export const RENEW_BEFORE_MS = 10 * 60 * 1000;
/** At most one quiet renewal per this long. */
export const RENEW_INTERVAL_MS = 5 * 60 * 1000;
/** A quiet request with no answer after this has failed (else the chip would never show). */
export const QUIET_TIMEOUT_MS = 60 * 1000;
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
 * 'quiet-failed'  a quiet renewal (prompt 'none') gave no token: show the chip, no message
 * @typedef {'not-ready'|'load-failed'|'popup-closed'|'popup-blocked'|'denied'|'scope-denied'|'no-client'|'signed-out'|'quiet-failed'|null} AuthReason
 */

/**
 * renewFailed: a quiet renewal failed since the last token, so only a sign-in tap can help.
 * Kept in the stored record, so a revoked grant does not retry a failing popup every launch.
 * @typedef {{signedIn:boolean, email:string|null, name:string|null, ready:boolean, reason:AuthReason,
 *   renewFailed:boolean}} AuthStatus
 */

/**
 * account: a remembered, not signed-out account (needed for login_hint); expiresAt: the cached
 * token's expiry or null; ready: the token client exists; pending: a quiet renewal is out.
 * @typedef {{account:boolean, expiresAt:number|null, ready:boolean, pending:boolean, failed:boolean}} RenewalState
 */

/**
 * Should this tap start a quiet renewal? Pure, so the rules are testable.
 * @param {RenewalState} state
 * @param {number} now  ms
 * @param {number|null} lastAttempt  ms of the last quiet attempt, null if none
 * @param {boolean} targetExcluded  main.js skips this tap: player, reader, sheets, the
 *   sign-in chip, play buttons, while audio plays, or offline (no popup may compete with them)
 * @returns {boolean}
 */
export function shouldRenew(state, now, lastAttempt, targetExcluded) {
  if (targetExcluded || !state?.account || !state.ready || state.pending || state.failed) return false;
  if (Number.isFinite(lastAttempt) && now - lastAttempt < RENEW_INTERVAL_MS) return false;
  const left = Number.isFinite(state.expiresAt) ? state.expiresAt - now : -Infinity;
  return left < RENEW_BEFORE_MS;
}

/**
 * Show "Sign in to sync"? Not for a known account whose token merely expired: the next tap
 * renews it quietly. Only when no account is known (or it signed out), that renewal failed, or
 * the Google script could not load (no renewal can run).
 * @param {{signedIn:boolean, email:string|null, renewFailed?:boolean, reason?:AuthReason}} status
 * @returns {boolean}
 */
export function needsSignInChip(status) {
  if (!status || status.signedIn) return false;
  // Offline, a failed script load is expected and says nothing about the sign-in.
  const offline = globalThis.navigator?.onLine === false;
  return (
    !status.email ||
    Boolean(status.renewFailed) ||
    (status.reason === 'load-failed' && !offline)
  );
}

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
   *   fetch?: typeof fetch, now?: () => number,
   *   setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (id: any) => void}} o
   */
  constructor({
    clientId,
    storage = safeLocalStorage(),
    loadGis = () => loadGisScript(),
    fetch = globalThis.fetch?.bind(globalThis),
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
  }) {
    this.clientId = clientId;
    this._storage = storage;
    this._loadGis = loadGis;
    this._fetch = fetch;
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._google = null;
    this._client = null; // interactive (prompt '')
    this._quietClient = null; // quiet renewal (prompt 'none'): its own callbacks and waiters
    this._loading = null;
    this._loadFailed = false;
    this._waiting = [];
    this._listeners = new Set();
    /** @type {{epoch:number, waiters:Function[], timer:any}|null} the quiet renewal in flight */
    this._quiet = null;
    // signOut() bumps the epoch; an answer to a request made before it is ignored, so a
    // renewal started by the Sign out tap itself cannot sign the user back in.
    this._epoch = 0;
    this._interactiveEpoch = -1;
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
    const acct = this.account();
    return {
      signedIn: Boolean(this._validToken()),
      email: acct?.email ?? null,
      name: acct?.name ?? null,
      ready: Boolean(this._client),
      reason: this.reason,
      renewFailed: this._renewFailed(),
    };
  }

  _renewFailed() {
    return Boolean(this._record()?.renewFailed);
  }

  /**
   * The last signed-in account (kept after the token expires; null after signOut, although its
   * email stays stored as the next sign-in's login_hint).
   * @returns {{email:string, name:string|null}|null}
   */
  account() {
    const rec = this._record();
    return rec?.email && !rec.signedOut ? { email: rec.email, name: rec.name ?? null } : null;
  }

  /** @returns {RenewalState} */
  renewalState() {
    const rec = this._record();
    return {
      account: Boolean(this.account()),
      expiresAt: rec?.token && Number.isFinite(rec.expiresAt) ? rec.expiresAt : null,
      ready: Boolean(this._quietClient),
      pending: Boolean(this._quiet) || this._waiting.length > 0,
      failed: this._renewFailed(),
    };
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
          if (this.reason === 'load-failed') this.reason = null;
          this._emit();
          return true;
        })
        .catch((e) => {
          console.warn('Google sign-in unavailable:', e?.message ?? e);
          const first = !this._loadFailed;
          this._loadFailed = true;
          this.reason = 'load-failed';
          this._loading = null;
          // Once per failure streak: the chip's own preload retries, and must not loop here.
          if (first) this._emit();
          return false;
        });
    }
    return this._loading;
  }

  _init(google) {
    this._google = google;
    const base = { client_id: this.clientId, scope: DRIVE_SCOPE };
    this._client = google.accounts.oauth2.initTokenClient({
      ...base,
      prompt: '',
      callback: (resp) => this._onToken(resp),
      error_callback: (err) => this._onError(err),
    });
    this._quietClient = google.accounts.oauth2.initTokenClient({
      ...base,
      prompt: 'none',
      callback: (resp) => this._onQuietToken(resp),
      error_callback: () => this._onQuietError(),
    });
  }

  _settle(token, reason) {
    this.reason = reason;
    const waiting = this._waiting;
    this._waiting = [];
    for (const resolve of waiting) resolve(token);
  }

  /**
   * Check a token response and cache it (dropping renewFailed and signedOut).
   * @returns {{token:string}|{reason:AuthReason}}
   */
  _accept(resp) {
    if (!resp || resp.error || !resp.access_token) return { reason: 'denied' };
    const oauth2 = this._google?.accounts?.oauth2;
    if (typeof oauth2?.hasGrantedAllScopes === 'function' && !oauth2.hasGrantedAllScopes(resp, DRIVE_SCOPE)) {
      return { reason: 'scope-denied' };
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
    return { token: rec.token };
  }

  _onToken(resp) {
    if (this._interactiveEpoch !== this._epoch) return; // asked before a sign-out
    const r = this._accept(resp);
    if (!('token' in r)) {
      this._settle(null, r.reason);
      return;
    }
    this._settle(r.token, null);
    this._emit();
    this._fetchAccount(r.token);
  }

  _onError(err) {
    if (this._interactiveEpoch !== this._epoch) return;
    const type = err?.type;
    this._settle(null, type === 'popup_closed' ? 'popup-closed' : type === 'popup_failed_to_open' ? 'popup-blocked' : 'denied');
  }

  _onQuietToken(resp) {
    const q = this._quiet;
    if (!q || q.epoch !== this._epoch) return; // timed out, superseded, or signed out since
    const r = this._accept(resp);
    this._endQuiet(q, 'token' in r ? r.token : null);
  }

  _onQuietError() {
    const q = this._quiet;
    if (q && q.epoch === this._epoch) this._endQuiet(q, null);
  }

  /**
   * Finish a quiet renewal. A failure (incl. interaction_required, a popup error, or no answer
   * in time) is silent: reason 'quiet-failed', renewFailed stored, and an emit so the chip shows.
   */
  _endQuiet(q, token) {
    if (this._quiet !== q) return;
    this._quiet = null;
    this._clearTimer(q.timer);
    if (token) {
      this.reason = null;
    } else {
      this.reason = 'quiet-failed';
      const rec = this._record();
      if (rec?.email) this._write({ ...rec, renewFailed: true });
    }
    for (const resolve of q.waiters) resolve(token);
    this._emit();
    if (token) this._fetchAccount(token);
  }

  /** Forget the quiet request in flight without counting it as failed; its answer is ignored. */
  _dropQuiet() {
    const q = this._quiet;
    if (!q) return;
    this._quiet = null;
    this._clearTimer(q.timer);
    for (const resolve of q.waiters) resolve(null);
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
    // The user asked for sign-in: this request supersedes a quiet one still out (they never
    // share a tap: main.js does not renew on taps that can sign in, i.e. the chip and sheets).
    this._dropQuiet();
    this.reason = null;
    this._interactiveEpoch = this._epoch;
    const result = new Promise((resolve) => this._waiting.push(resolve));
    const hint = this._record()?.email; // kept after signOut too
    // Nothing is awaited before this line: the popup must open inside the user's tap.
    this._client.requestAccessToken(hint ? { prompt: '', login_hint: hint } : { prompt: '' });
    return result;
  }

  /**
   * Renew the token without a chooser, via a second token client with prompt 'none'. Must be
   * called synchronously inside a tap (iOS opens popups only there); the caller decides when
   * (shouldRenew). Resolves the new token, or null with reason 'quiet-failed' (never a toast);
   * no answer within QUIET_TIMEOUT_MS counts as a failure.
   * @returns {Promise<string|null>}
   */
  renewQuietly() {
    const hint = this.account()?.email;
    if (!hint || !this._quietClient || this._quiet) return Promise.resolve(null);
    const q = { epoch: this._epoch, waiters: [], timer: null };
    this._quiet = q;
    const result = new Promise((resolve) => q.waiters.push(resolve));
    q.timer = this._setTimer(() => this._endQuiet(q, null), QUIET_TIMEOUT_MS);
    try {
      this._quietClient.requestAccessToken({ prompt: 'none', login_hint: hint });
    } catch (e) {
      console.warn('quiet sign-in renewal failed', e?.message ?? e);
      this._endQuiet(q, null);
    }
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

  /**
   * Forget the token on this device. Deliberately NOT revoked with Google: a revoke cancels the
   * owner's whole grant to the Cloud project, which also signs the PC worker out (its refresh
   * token dies with it). To remove access everywhere, use myaccount.google.com/permissions.
   * The email stays stored (marked signedOut) only as the next sign-in's login_hint: account()
   * is null and no quiet renewal runs until the user signs in again.
   */
  signOut() {
    this._epoch++;
    this._dropQuiet();
    this._settle(null, 'signed-out');
    const rec = this._record();
    this._write(rec?.email ? { email: rec.email, name: rec.name ?? null, signedOut: true } : null);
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

/** Forget the token on this device (not revoked; see Auth.signOut). */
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
    : { signedIn: false, email: null, name: null, ready: false, reason: 'no-client', renewFailed: false };
}

/** @returns {RenewalState} */
export function renewalState() {
  return current
    ? current.renewalState()
    : { account: false, expiresAt: null, ready: false, pending: false, failed: false };
}

/** Quiet renewal inside a tap (see Auth.renewQuietly). @returns {Promise<string|null>} */
export function renewQuietly() {
  return current ? current.renewQuietly() : Promise.resolve(null);
}

/** Load the Google script ahead of a sign-in tap. @returns {Promise<boolean>} */
export function preloadAuth() {
  return current ? current.preload() : Promise.resolve(false);
}
