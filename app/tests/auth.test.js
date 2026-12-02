import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Auth, initAuth, getAccessToken, account, invalidateToken, authStatus, DRIVE_SCOPE, MIN_TOKEN_LIFE_MS } from '../js/auth.js';
import { MemoryStorage, tick } from './helpers.js';

/** Enough of `google.accounts.oauth2` for auth.js. */
function fakeGoogle({ grantedAll = true } = {}) {
  const g = {
    config: null,
    requests: [],
    revoked: [],
    accounts: {
      oauth2: {
        initTokenClient(cfg) {
          g.config = cfg;
          return { requestAccessToken: (o) => g.requests.push(o) };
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
  let loads = 0;
  const auth = new Auth({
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
  return { auth, storage, clock, google, fetches, loads: () => loads };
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

test('signOut clears the cache and does not revoke (that would sign the PC worker out)', async () => {
  const { auth, storage, google } = setup({ cached: { token: 'live', expiresAt: 9e15, email: 'r@e.com' } });
  await auth.preload();
  auth.signOut();
  assert.deepEqual(google.revoked, []);
  assert.equal(storage.getItem('anagnostes.auth'), null);
  assert.equal(auth.account(), null);
  assert.equal(await auth.getAccessToken(), null);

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
