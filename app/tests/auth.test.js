import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Auth,
  initAuth,
  getAccessToken,
  account,
  invalidateToken,
  authStatus,
  renewalState,
  renewQuietly,
  shouldRenew,
  needsSignInChip,
  DRIVE_SCOPE,
  MIN_TOKEN_LIFE_MS,
  RENEW_BEFORE_MS,
  RENEW_INTERVAL_MS,
  QUIET_TIMEOUT_MS,
} from '../js/auth.js';
import { MemoryStorage, tick } from './helpers.js';

/**
 * Enough of `google.accounts.oauth2` for auth.js. Two token clients: `config`/`requests` is the
 * interactive one (prompt ''), `quiet`/`quietRequests` the renewal one (prompt 'none').
 */
function fakeGoogle({ grantedAll = true } = {}) {
  const g = {
    config: null,
    quiet: null,
    requests: [],
    quietRequests: [],
    revoked: [],
    accounts: {
      oauth2: {
        initTokenClient(cfg) {
          const quiet = cfg.prompt === 'none';
          if (quiet) g.quiet = cfg;
          else g.config = cfg;
          return { requestAccessToken: (o) => (quiet ? g.quietRequests : g.requests).push(o) };
        },
        revoke(token, cb) {
          g.revoked.push(token);
          cb?.();
        },
        hasGrantedAllScopes: (resp, scope) => {
          assert.equal(scope, DRIVE_SCOPE);
          return grantedAll;
        },
      },
    },
  };
  return g;
}

function setup({ now = 1_000_000, cached = null, google = fakeGoogle(), about = { emailAddress: 'reader@example.com', displayName: 'Reader' } } = {}) {
  const storage = new MemoryStorage();
  if (cached) storage.setItem('anagnostes.auth', JSON.stringify(cached));
  const clock = { t: now };
  const fetches = [];
  const timers = new Map(); // id -> {fn, at}; fired by fire()
  let nextTimer = 1;
  let loads = 0;
  const auth = new Auth({
    setTimer: (fn, ms) => {
      timers.set(nextTimer, { fn, at: clock.t + ms });
      return nextTimer++;
    },
    clearTimer: (id) => timers.delete(id),
    clientId: 'cid.apps.googleusercontent.com',
    storage,
    loadGis: async () => {
      loads++;
      return google;
    },
    fetch: async (url, init) => {
      fetches.push({ url, auth: init?.headers?.Authorization });
      return new Response(JSON.stringify({ user: about }), { status: 200 });
    },
    now: () => clock.t,
  });
  /** Advance the clock and run the timers that are due. */
  const advance = (ms) => {
    clock.t += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= clock.t) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  return { auth, storage, clock, google, fetches, timers, advance, loads: () => loads };
}

test('a cached token is returned only with at least 2 minutes left', async () => {
  const { auth, clock } = setup({ cached: { token: 'cached', expiresAt: 1_000_000 + MIN_TOKEN_LIFE_MS + 1000, email: 'r@e.com' } });
  assert.equal(await auth.getAccessToken({ interactive: false }), 'cached');
  assert.equal(auth.status().signedIn, true);
  clock.t += 1000; // exactly 2 min left
  assert.equal(await auth.getAccessToken({ interactive: false }), 'cached');
  clock.t += 1;
  assert.equal(await auth.getAccessToken({ interactive: false }), null, '< 2 min left');
  assert.equal(auth.status().signedIn, false);
  assert.deepEqual(auth.account(), { email: 'r@e.com', name: null }, 'the account outlives the token');
});

test('non-interactive without a token starts loading Google, without a popup', async () => {
  const { auth, google, loads } = setup();
  assert.equal(await auth.getAccessToken(), null);
  await tick();
  assert.equal(loads(), 1);
  assert.equal(auth.status().ready, true);
  assert.equal(google.requests.length, 0);
  assert.equal(google.config.client_id, 'cid.apps.googleusercontent.com');
  assert.equal(google.config.scope, DRIVE_SCOPE);
});

test('interactive: requestAccessToken is called synchronously, the token is cached', async () => {
  const { auth, google, storage, fetches } = setup();
  await auth.preload();
  const changes = [];
  auth.onAuthChange((s) => changes.push(s));

  const p = auth.getAccessToken({ interactive: true });
  // Still inside the "tap": nothing awaited yet.
  assert.equal(google.requests.length, 1);
  assert.deepEqual(google.requests[0], { prompt: '' });

  google.config.callback({ access_token: 'fresh', expires_in: 3599, scope: DRIVE_SCOPE });
  assert.equal(await p, 'fresh');
  const rec = JSON.parse(storage.getItem('anagnostes.auth'));
  assert.equal(rec.token, 'fresh');
  assert.equal(rec.expiresAt, 1_000_000 + 3599 * 1000);
  assert.equal(changes.at(-1).signedIn, true);

  // The account comes from Drive `about` (drive.file allows it), not the userinfo endpoint.
  await tick();
  assert.equal(fetches.length, 1);
  assert.match(fetches[0].url, /drive\/v3\/about/);
  assert.equal(fetches[0].auth, 'Bearer fresh');
  assert.deepEqual(auth.account(), { email: 'reader@example.com', name: 'Reader' });

  // A valid token: no second popup.
  assert.equal(await auth.getAccessToken({ interactive: true }), 'fresh');
  assert.equal(google.requests.length, 1);
});

test('the known email is passed as login_hint', async () => {
  const { auth, google } = setup({ cached: { token: 'old', expiresAt: 0, email: 'r@e.com' } });
  await auth.preload();
  auth.getAccessToken({ interactive: true });
  assert.deepEqual(google.requests[0], { prompt: '', login_hint: 'r@e.com' });
});

test('interactive before the script is ready: null with reason not-ready, then works on the next tap', async () => {
  const { auth, google } = setup();
  const first = await auth.getAccessToken({ interactive: true });
  assert.equal(first, null);
  assert.equal(auth.status().reason, 'not-ready');
  await tick();
  assert.equal(auth.status().ready, true);
  const p = auth.getAccessToken({ interactive: true });
  assert.equal(google.requests.length, 1);
  google.config.callback({ access_token: 't2', expires_in: 3600 });
  assert.equal(await p, 't2');
  assert.equal(auth.status().reason, null);
});

test('closed popup, refusal and unticked Drive access resolve null with a reason', async () => {
  const { auth, google } = setup();
  await auth.preload();
  let p = auth.getAccessToken({ interactive: true });
  google.config.error_callback({ type: 'popup_closed' });
  assert.equal(await p, null);
  assert.equal(auth.status().reason, 'popup-closed');

  p = auth.getAccessToken({ interactive: true });
  google.config.callback({ error: 'access_denied' });
  assert.equal(await p, null);
  assert.equal(auth.status().reason, 'denied');

  const narrow = setup({ google: fakeGoogle({ grantedAll: false }) });
  await narrow.auth.preload();
  p = narrow.auth.getAccessToken({ interactive: true });
  narrow.google.config.callback({ access_token: 'x', expires_in: 3600 });
  assert.equal(await p, null);
  assert.equal(narrow.auth.status().reason, 'scope-denied');
  assert.equal(narrow.storage.getItem('anagnostes.auth'), null, 'nothing cached');
});

test('a failed script load is reported and can be retried', async () => {
  let fail = true;
  const google = fakeGoogle();
  const auth = new Auth({
    clientId: 'cid',
    storage: new MemoryStorage(),
    loadGis: async () => {
      if (fail) throw new Error('offline');
      return google;
    },
  });
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await auth.preload(), false);
  } finally {
    console.warn = origWarn;
  }
  assert.equal(await auth.getAccessToken({ interactive: true }), null);
  assert.equal(auth.status().reason, 'load-failed');
  console.warn = () => {};
  try {
    await tick(); // that tap's retry of the load fails too (still offline)
  } finally {
    console.warn = origWarn;
  }
  fail = false;
  assert.equal(await auth.preload(), true);
});

test('invalidateToken drops the token but keeps the account for login_hint', () => {
  const { auth, storage } = setup({ cached: { token: 'bad', expiresAt: 9e15, email: 'r@e.com' } });
  const changes = [];
  auth.onAuthChange((s) => changes.push(s.signedIn));
  auth.invalidateToken();
  const rec = JSON.parse(storage.getItem('anagnostes.auth'));
  assert.equal(rec.token, undefined);
  assert.equal(rec.email, 'r@e.com');
  assert.deepEqual(changes, [false]);
});

test('signOut clears the token, keeps the email only as login_hint, and does not revoke', async () => {
  const { auth, storage, google } = setup({ cached: { token: 'live', expiresAt: 9e15, email: 'r@e.com', name: 'R' } });
  await auth.preload();
  auth.signOut();
  assert.deepEqual(google.revoked, [], 'a revoke would sign the PC worker out');
  const rec = JSON.parse(storage.getItem('anagnostes.auth'));
  assert.equal(rec.token, undefined);
  assert.equal(rec.email, 'r@e.com');
  assert.equal(auth.account(), null, 'signed out: no account');
  assert.equal(auth.status().email, null);
  assert.equal(auth.status().signedIn, false);
  assert.equal(needsSignInChip(auth.status()), true, 'the chip shows after a sign-out');
  assert.equal(await auth.getAccessToken(), null);
  // No quiet renewal after a sign-out...
  assert.equal(auth.renewalState().account, false);
  assert.equal(await auth.renewQuietly(), null);
  assert.equal(google.quietRequests.length, 0);
  // ...but the next real sign-in gets the hint, and the account comes back.
  const p = auth.getAccessToken({ interactive: true });
  assert.deepEqual(google.requests[0], { prompt: '', login_hint: 'r@e.com' });
  google.config.callback({ access_token: 'again', expires_in: 3600 });
  assert.equal(await p, 'again');
  assert.equal(JSON.parse(storage.getItem('anagnostes.auth')).signedOut, undefined);
  assert.equal(auth.account().email, 'r@e.com');

  // Not loaded: still clears.
  const other = setup({ cached: { token: 'live2', expiresAt: 9e15 } });
  other.auth.signOut();
  assert.equal(other.storage.getItem('anagnostes.auth'), null);
  assert.deepEqual(other.google.revoked, []);
});

test('module-level API delegates to the instance from initAuth', async () => {
  const storage = new MemoryStorage();
  storage.setItem('anagnostes.auth', JSON.stringify({ token: 'm', expiresAt: Date.now() + 3600e3, email: 'm@e.com' }));
  initAuth({ clientId: 'cid', storage, loadGis: async () => fakeGoogle() });
  assert.equal(await getAccessToken({ interactive: false }), 'm');
  assert.deepEqual(account(), { email: 'm@e.com', name: null });
  invalidateToken();
  assert.equal(authStatus().signedIn, false);
});

// ---- quiet renewal -------------------------------------------------------------------------------

const NOW = 1_000_000_000;
const known = (over = {}) => ({ account: true, expiresAt: null, ready: true, pending: false, failed: false, ...over });

test('shouldRenew: a known account with no token, or under 10 minutes left', () => {
  assert.equal(shouldRenew(known(), NOW, null, false), true, 'no token');
  assert.equal(shouldRenew(known({ expiresAt: NOW - 1 }), NOW, null, false), true, 'expired');
  assert.equal(shouldRenew(known({ expiresAt: NOW + RENEW_BEFORE_MS - 1 }), NOW, null, false), true, 'under 10 min');
  assert.equal(shouldRenew(known({ expiresAt: NOW + RENEW_BEFORE_MS }), NOW, null, false), false, '10 min left');
  assert.equal(shouldRenew(known({ expiresAt: NOW + 3600e3 }), NOW, null, false), false, 'fresh token');
});

test('shouldRenew: never without an account, a ready client, or while one is out or has failed', () => {
  assert.equal(shouldRenew(known({ account: false }), NOW, null, false), false);
  assert.equal(shouldRenew(known({ ready: false }), NOW, null, false), false);
  assert.equal(shouldRenew(known({ pending: true }), NOW, null, false), false);
  assert.equal(shouldRenew(known({ failed: true }), NOW, null, false), false);
  assert.equal(shouldRenew(null, NOW, null, false), false);
});

test('shouldRenew: taps on the player controls are skipped', () => {
  assert.equal(shouldRenew(known(), NOW, null, true), false);
});

test('shouldRenew: at most one attempt per 5 minutes', () => {
  assert.equal(shouldRenew(known(), NOW, NOW - 1000, false), false);
  assert.equal(shouldRenew(known(), NOW, NOW - RENEW_INTERVAL_MS + 1, false), false);
  assert.equal(shouldRenew(known(), NOW, NOW - RENEW_INTERVAL_MS, false), true);
});

test('needsSignInChip: not for a known account whose token merely expired', () => {
  assert.equal(needsSignInChip({ signedIn: true, email: 'r@e.com', renewFailed: false }), false);
  assert.equal(needsSignInChip({ signedIn: false, email: 'r@e.com', renewFailed: false }), false);
  assert.equal(needsSignInChip({ signedIn: false, email: 'r@e.com', renewFailed: true }), true);
  assert.equal(needsSignInChip({ signedIn: false, email: null, renewFailed: false }), true);
  assert.equal(needsSignInChip(null), false);
});

test('needsSignInChip: shown when the Google script could not load', () => {
  assert.equal(needsSignInChip({ signedIn: false, email: 'r@e.com', renewFailed: false, reason: 'load-failed' }), true);
});

test('renewalState reflects the cache and the client', async () => {
  const { auth } = setup({ cached: { token: 'old', expiresAt: 5, email: 'r@e.com' } });
  assert.deepEqual(auth.renewalState(), { account: true, expiresAt: 5, ready: false, pending: false, failed: false });
  await auth.preload();
  assert.equal(auth.renewalState().ready, true);
  const none = setup();
  assert.equal(none.auth.renewalState().account, false);
});

test('renewQuietly: prompt none with login_hint on its own client, synchronously', async () => {
  const { auth, google, storage, timers } = setup({ cached: { token: 'old', expiresAt: 0, email: 'r@e.com' } });
  await auth.preload();
  assert.equal(google.quiet.prompt, 'none');
  assert.equal(google.config.prompt, '');
  assert.equal(needsSignInChip(auth.status()), false, 'expired with a known account: no chip at launch');
  const changes = [];
  auth.onAuthChange((s) => changes.push(s));
  const p = auth.renewQuietly();
  assert.deepEqual(google.quietRequests, [{ prompt: 'none', login_hint: 'r@e.com' }]);
  assert.equal(google.requests.length, 0, 'not the interactive client');
  assert.equal(auth.renewalState().pending, true);
  assert.equal(await auth.renewQuietly(), null, 'one at a time');
  assert.equal(google.quietRequests.length, 1);

  google.quiet.callback({ access_token: 'renewed', expires_in: 3600 });
  assert.equal(await p, 'renewed');
  assert.equal(JSON.parse(storage.getItem('anagnostes.auth')).token, 'renewed');
  assert.equal(changes.at(-1).signedIn, true, 'emitted, so the normal sync runs');
  assert.equal(auth.renewalState().pending, false);
  assert.equal(auth.status().reason, null);
  assert.equal(timers.size, 0, 'the timeout is cleared');
});

test('renewQuietly: interaction_required fails silently, is remembered, and brings the chip back', async () => {
  const { auth, google, storage } = setup({ cached: { email: 'r@e.com' } });
  await auth.preload();
  const changes = [];
  auth.onAuthChange((s) => changes.push(s));
  const p = auth.renewQuietly();
  google.quiet.callback({ error: 'interaction_required' });
  assert.equal(await p, null);
  const s = auth.status();
  assert.equal(s.reason, 'quiet-failed', 'not a reason that shows a toast');
  assert.equal(s.renewFailed, true);
  assert.equal(needsSignInChip(s), true);
  assert.equal(changes.at(-1).renewFailed, true, 'emitted so the chip appears');
  assert.equal(auth.renewalState().failed, true, 'no more quiet attempts');
  assert.equal(auth.account().email, 'r@e.com', 'the account is kept');
  assert.equal(JSON.parse(storage.getItem('anagnostes.auth')).renewFailed, true, 'kept for the next launch');

  // The next launch: the chip at once, no quiet attempt.
  const relaunch = new Auth({ clientId: 'cid', storage, loadGis: async () => fakeGoogle() });
  assert.equal(needsSignInChip(relaunch.status()), true);
  await relaunch.preload();
  assert.equal(shouldRenew(relaunch.renewalState(), Date.now(), null, false), false);

  // The chip's sign-in then works as before and clears the failure.
  const q = auth.getAccessToken({ interactive: true });
  assert.deepEqual(google.requests.at(-1), { prompt: '', login_hint: 'r@e.com' });
  google.config.callback({ access_token: 'ok', expires_in: 3600 });
  assert.equal(await q, 'ok');
  assert.equal(auth.status().renewFailed, false);
  assert.equal(JSON.parse(storage.getItem('anagnostes.auth')).renewFailed, undefined);
});

test('renewQuietly: a popup error is silent too', async () => {
  const { auth, google } = setup({ cached: { email: 'r@e.com' } });
  await auth.preload();
  const p = auth.renewQuietly();
  google.quiet.error_callback({ type: 'popup_failed_to_open' });
  assert.equal(await p, null);
  assert.equal(auth.status().reason, 'quiet-failed');
});

test('renewQuietly: no answer within the timeout counts as a failure; a late answer is ignored', async () => {
  const { auth, google, advance, storage } = setup({ cached: { email: 'r@e.com' } });
  await auth.preload();
  const p = auth.renewQuietly();
  advance(QUIET_TIMEOUT_MS - 1);
  assert.equal(auth.renewalState().pending, true);
  advance(1);
  assert.equal(await p, null);
  assert.equal(auth.renewalState().pending, false);
  assert.equal(auth.status().renewFailed, true);
  assert.equal(needsSignInChip(auth.status()), true);
  google.quiet.callback({ access_token: 'late', expires_in: 3600 });
  assert.equal(JSON.parse(storage.getItem('anagnostes.auth')).token, undefined);
});

test('renewQuietly: nothing without an account or before the client is ready', async () => {
  const none = setup();
  await none.auth.preload();
  assert.equal(await none.auth.renewQuietly(), null);
  assert.equal(none.google.quietRequests.length, 0);
  const early = setup({ cached: { email: 'r@e.com' } });
  assert.equal(await early.auth.renewQuietly(), null);
  assert.equal(early.google.quietRequests.length, 0);
});

test('a renewal answered after signOut does not sign the user back in', async () => {
  const { auth, google, storage, timers } = setup({ cached: { email: 'r@e.com' } });
  await auth.preload();
  const p = auth.renewQuietly(); // started by the Sign out tap itself
  auth.signOut();
  assert.equal(await p, null);
  assert.equal(timers.size, 0);
  google.quiet.callback({ access_token: 'zombie', expires_in: 3600 });
  google.quiet.error_callback({ type: 'popup_closed' });
  assert.equal(auth.status().signedIn, false);
  assert.equal(auth.account(), null);
  assert.equal(JSON.parse(storage.getItem('anagnostes.auth')).token, undefined);
  assert.equal(JSON.parse(storage.getItem('anagnostes.auth')).renewFailed, undefined);

  // The same for an interactive request still out at sign-out.
  const q = auth.getAccessToken({ interactive: true });
  auth.signOut();
  assert.equal(await q, null);
  google.config.callback({ access_token: 'zombie2', expires_in: 3600 });
  assert.equal(auth.status().signedIn, false);
});

test('quiet and interactive requests never settle each other', async () => {
  const { auth, google } = setup({ cached: { email: 'r@e.com' } });
  await auth.preload();
  const quiet = auth.renewQuietly();
  // A sign-in tap later supersedes the quiet request (it resolves null, not as a failure).
  const signIn = auth.getAccessToken({ interactive: true });
  assert.equal(await quiet, null);
  assert.equal(auth.status().renewFailed, false);
  // The interactive request still out counts as pending, so no quiet popup replaces it.
  assert.equal(auth.renewalState().pending, true);
  google.quiet.error_callback({ type: 'popup_closed' }); // its late answer changes nothing
  assert.equal(auth.status().reason, null);
  google.config.callback({ access_token: 'mine', expires_in: 3600 });
  assert.equal(await signIn, 'mine');

  // An interactive error does not touch a quiet request in flight.
  const { auth: a2, google: g2 } = setup({ cached: { email: 'r@e.com' } });
  await a2.preload();
  const i2 = a2.getAccessToken({ interactive: true });
  const q2 = a2.renewQuietly();
  g2.config.error_callback({ type: 'popup_closed' });
  assert.equal(await i2, null);
  assert.equal(a2.renewalState().pending, true);
  g2.quiet.callback({ access_token: 'q', expires_in: 3600 });
  assert.equal(await q2, 'q');
});

test('a failed script load emits once so the chip shows, and clears when it loads', async () => {
  let fail = true;
  const google = fakeGoogle();
  const storage = new MemoryStorage();
  storage.setItem('anagnostes.auth', JSON.stringify({ email: 'r@e.com' }));
  const auth = new Auth({
    clientId: 'cid',
    storage,
    loadGis: async () => {
      if (fail) throw new Error('offline');
      return google;
    },
  });
  const changes = [];
  auth.onAuthChange((s) => changes.push(s));
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    await auth.preload();
    await auth.preload();
  } finally {
    console.warn = origWarn;
  }
  assert.equal(changes.length, 1, 'one emit per failure streak (no retry loop)');
  assert.equal(changes[0].reason, 'load-failed');
  assert.equal(needsSignInChip(changes[0]), true);
  fail = false;
  await auth.preload();
  assert.equal(changes.at(-1).reason, null);
  assert.equal(needsSignInChip(changes.at(-1)), false);
});

test('module-level renewal API delegates to the instance', async () => {
  const google = fakeGoogle();
  initAuth({ clientId: 'cid', storage: new MemoryStorage(), loadGis: async () => google });
  assert.equal(renewalState().account, false);
  assert.equal(await renewQuietly(), null);
  assert.equal(authStatus().renewFailed, false);
});
