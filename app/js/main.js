// Boot, routing and wiring (ARCHITECTURE §4, §5). Lead-owned. The only module with globals.
//
// Routes: #/ = library, #/item/<id> = player.
// Library source: `?lib=<folder URL>` selects a LocalFolderSource (Step 4 test library);
// without it the app also uses the local test library until Drive arrives in Step 5.

import { parseManifest } from './formats.js';
import { Timeline } from './timeline.js';
import { Player } from './player.js';
import { LocalProgress, makeEntry } from './progress.js';
import {
  syncLibrary,
  syncProgress,
  cleanup,
  ensureMedia,
  fetchAudio,
  isDownloading,
  isQuotaError,
} from './sync.js';
import { LocalFolderSource } from './source.js';
import { openStore } from './store.js';
import { createLibrary } from './ui/library.js';
import { createReader } from './ui/reader.js';
import { createToc } from './ui/toc.js';
import { createControls } from './ui/controls.js';

const $ = (sel) => document.querySelector(sel);
const DEVICE = /iPhone|iPad|iPod/.test(navigator.userAgent) ? 'iphone' : 'desktop';
const SAVE_LOCAL_MS = 2000;
// Pauses and part changes reach the shared progress file after this; hiding the app or
// finishing an item sends at once.
const SYNC_PROGRESS_MS = 15000;

const app = {
  store: null,
  source: null,
  progress: new LocalProgress(),
  library: null,
  session: null, // the open item, see openItem()
  opening: null, // token of the item being opened; a newer open or leaving cancels it
  syncing: null,
  lastOpened: null, // id whose library card gets focus back
};

// ---- small helpers ------------------------------------------------------------------------------
let toastTimer = null;
function toast(message, ms = 4000) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('is-visible');
    el.textContent = '';
  }, ms);
}

function libraryUrl() {
  const lib = new URLSearchParams(location.search).get('lib');
  return lib || '../testdata/library/';
}

// Browser-bar colours; keep in step with --bg in css/app.css.
const THEME_COLOR = { light: '#f5efe3', dark: '#1b1816' };

function applyTheme() {
  let theme = null;
  try {
    theme = localStorage.getItem('anagnostes.theme');
  } catch {
    /* storage blocked */
  }
  const forced = theme === 'light' || theme === 'dark';
  if (forced) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  // The theme-color metas follow prefers-color-scheme; a forced theme overrides both.
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    if (!meta.dataset.auto) meta.dataset.auto = meta.content;
    meta.content = forced ? THEME_COLOR[theme] : meta.dataset.auto;
  }
}

// ---- sync ---------------------------------------------------------------------------------------
async function runSync() {
  if (app.syncing) return app.syncing;
  app.syncing = (async () => {
    try {
      if (!(await app.store.getMeta('persisted'))) {
        await app.store.setMeta('persisted', await app.store.persist());
      }
      // Positions first: media downloads can take minutes, and a position saved here in the
      // meantime must not be compared against a stale copy of the other devices' progress.
      try {
        await syncProgress(app.source, app.progress);
        adoptRemotePosition();
      } catch (e) {
        console.warn('progress sync failed', e);
      }
      const result = await syncLibrary(app.source, app.store, {
        progress: app.progress.read(),
        onChange: () => app.library?.refresh(),
      });
      if (result.quotaExceeded) {
        toast('This device is out of storage. Finished items are removed after 7 days; free space to download more.', 8000);
      } else if (result.failed.length) {
        console.warn('sync failures', result.failed);
        toast(`Could not download ${result.failed.length} item(s); will retry.`);
      }
      await cleanup(app.store, app.progress.read(), new Date(), 7, {
        keep: app.session ? [app.session.id] : [],
      });
    } catch (e) {
      console.warn('sync failed', e);
      if (navigator.onLine !== false) toast('Library not reachable; showing what is on this device.');
    } finally {
      app.library?.refresh();
      app.syncing = null;
    }
  })();
  return app.syncing;
}

/**
 * The open item is paused and another device has since saved a newer position: move there,
 * so pressing play does not resume from (and then overwrite) the stale spot.
 */
function adoptRemotePosition() {
  const s = app.session;
  if (!s?.ready || s.player.playing) return;
  const entry = app.progress.get(s.id);
  if (!entry || entry.updated === s.known) return;
  if (s.known && Date.parse(entry.updated) <= Date.parse(s.known)) return;
  s.known = entry.updated;
  s.finishedAt = entry.finishedAt ?? null;
  s.touched = false;
  const pos = startPosition(entry, s.timeline);
  s.adopting = true;
  s.player.setRate(pos.rate);
  s.player
    .seek(pos.part, pos.offset)
    .catch((e) => console.warn(e))
    .finally(() => {
      s.adopting = false;
    });
  toast('Moved to where you stopped on your other device.');
}

// ---- routing ------------------------------------------------------------------------------------
function route() {
  const m = location.hash.match(/^#\/item\/(.+)$/);
  if (m) openItem(decodeURIComponent(m[1]));
  else showLibrary();
}

function showLibrary() {
  const wasOpen = Boolean(app.session || app.opening);
  closeItem();
  $('#view-player').hidden = true;
  $('#view-library').hidden = false;
  document.title = 'Anagnostes';
  const id = app.lastOpened;
  Promise.resolve(app.library?.refresh()).then(() => {
    // Back from an item: keep keyboard and screen-reader users where they were.
    if (!wasOpen || !id || app.session) return;
    $(`#library button.lib-card[data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: false });
  });
}

// ---- the player view ----------------------------------------------------------------------------
async function loadTimeline(id, manifest) {
  const timeline = new Timeline(manifest);
  for (const p of manifest.parts) {
    let t = await app.store.getTiming(id, p.index);
    if (!t) {
      t = await app.source.getTiming(id, p.index);
      try {
        await app.store.putTiming(id, p.index, t);
      } catch (e) {
        console.warn('could not keep timing', e); // storage full: still playable now
      }
    }
    timeline.setTiming(p.index, t);
  }
  return timeline;
}

/** Where to start: the saved offset if it still lies in the saved sentence, else that sentence. */
function startPosition(entry, timeline) {
  if (!entry || entry.finishedAt) return { part: 1, offset: 0, rate: entry?.speed ?? 1 };
  const part = timeline.clampPart(entry.part);
  const t = timeline.timing(part);
  let offset = entry.offset;
  const s = t?.sentences[entry.sentence];
  if (s) {
    const next = t.sentences[entry.sentence + 1];
    const until = next ? next.start : timeline.partDuration(part);
    // After a reconversion (other voice, other speed) the old offset no longer matches.
    if (!(offset >= s.start - 0.05 && offset < until)) offset = s.start;
  }
  return { part, offset, rate: entry.speed ?? 1 };
}

async function openItem(id) {
  if (app.session?.id === id) return;
  closeItem();
  const token = Symbol(id);
  app.opening = token;
  app.lastOpened = id;
  // Each await below may be overtaken by another open or by going back; then stay silent.
  const current = () => app.opening === token;
  const giveUp = (message) => {
    if (!current()) return;
    app.opening = null;
    toast(message);
    location.hash = '#/';
  };

  let item;
  try {
    item = await app.store.getItem(id);
  } catch (e) {
    console.warn(e);
  }
  if (!current()) return;
  if (!item) return giveUp('That item is not on this device yet.');
  const manifest = item.manifest.parts ? item.manifest : parseManifest(item.manifest);
  // Items cleaned after 7 days (or still downloading) fetch their media in the background.
  if (!item.complete) {
    ensureMedia(app.source, app.store, id).then(
      () => app.library?.refresh(),
      (e) => {
        console.warn('download failed', id, e);
        if (isQuotaError(e)) toast('This device is out of storage.', 6000);
      },
    );
  }
  let timeline;
  try {
    timeline = await loadTimeline(id, manifest);
  } catch (e) {
    console.warn(e);
    return giveUp('Could not load this item. Check the connection and try again.');
  }
  if (!current()) return;
  app.opening = null;

  const player = new Player({
    timeline,
    meta: {
      title: manifest.title,
      author: manifest.author,
      artwork: [
        { src: new URL('icons/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' },
        { src: new URL('icons/icon-192.png', location.href).href, sizes: '192x192', type: 'image/png' },
      ],
    },
    getAudioUrl: async (part) => {
      let blob = await app.store.getAudio(id, part);
      if (!blob) {
        // Shares the background download of this part if one is running.
        const got = await fetchAudio(app.source, app.store, id, part);
        blob = got.blob;
        if (got.storeError) {
          console.warn('could not keep audio', got.storeError);
          if (isQuotaError(got.storeError)) toast('This device is out of storage; playing without saving.', 6000);
        }
      }
      return URL.createObjectURL(blob);
    },
    releaseUrl: (url) => URL.revokeObjectURL(url),
  });

  $('#player-title').textContent = manifest.title;
  $('#player-author').textContent = manifest.author ?? '';
  document.title = `${manifest.title} — Anagnostes`;
  $('#view-library').hidden = true;
  $('#view-player').hidden = false;

  const ctx = { manifest, timeline, player };
  const ui = [
    createReader($('#reader'), ctx),
    createToc($('#btn-toc'), $('#sheet-host'), ctx),
    createControls($('#controls'), $('#sheet-host'), ctx),
  ];
  const entry = app.progress.get(id);
  const session = {
    id,
    manifest,
    timeline,
    player,
    ui,
    finishedAt: entry?.finishedAt ?? null,
    known: entry?.updated ?? null, // `updated` of the entry this session last loaded or saved
    ready: false, // the start position is loaded; events before that are not the user's
    touched: false, // the user played, seeked or changed speed: only then is a save news
    adopting: false, // moving to another device's position (not the user's doing)
    saveTimer: null,
    syncTimer: null,
  };
  app.session = session;

  /** @param {{remote?: false|'soon'|'now'}} [opts] */
  const save = ({ remote = false } = {}) => {
    if (app.session !== session || !session.touched || !player.part) return;
    const e = makeEntry(
      {
        part: player.part,
        sentence: Math.max(0, player.sentence),
        offset: player.offset,
        speed: player.rate,
        finishedAt: session.finishedAt,
      },
      DEVICE,
    );
    app.progress.set(id, e);
    session.known = e.updated;
    if (remote) scheduleProgressSync(session, remote === 'now' ? 0 : SYNC_PROGRESS_MS);
  };
  session.save = save;
  const touch = () => {
    if (session.ready && !session.adopting) session.touched = true;
  };

  player.addEventListener('position', () => {
    if (session.saveTimer) return;
    session.saveTimer = setTimeout(() => {
      session.saveTimer = null;
      save();
    }, SAVE_LOCAL_MS);
  });
  player.addEventListener('statechange', (e) => {
    if (e.detail.playing) {
      touch();
      if (session.touched) session.finishedAt = null; // listening again
    } else {
      save({ remote: 'soon' });
    }
  });
  player.addEventListener('seek', touch);
  player.addEventListener('ratechange', () => {
    touch();
    save();
  });
  player.addEventListener('partchange', () => save({ remote: 'soon' }));
  player.addEventListener('ended', () => {
    session.finishedAt = new Date().toISOString();
    save({ remote: 'now' });
  });
  player.addEventListener('error', (e) => {
    console.warn('player error', e.detail);
    toast(`Could not play part ${e.detail.part}.`);
  });

  try {
    await player.open(startPosition(entry, timeline));
  } catch (e) {
    console.warn(e);
    if (app.session === session) toast('Could not open the audio.');
  }
  session.ready = true;
}

function scheduleProgressSync(session, delay) {
  clearTimeout(session.syncTimer);
  session.syncTimer = setTimeout(() => {
    syncProgress(app.source, app.progress).catch((e) => console.warn('progress sync failed', e));
  }, delay);
}

function closeItem() {
  const s = app.session;
  app.opening = null;
  if (!s) return;
  s.save?.({ remote: 'now' });
  clearTimeout(s.saveTimer);
  for (const part of s.ui) {
    try {
      part?.destroy();
    } catch (e) {
      console.warn(e);
    }
  }
  s.player.destroy();
  app.session = null;
}

// ---- keyboard (desktop) -------------------------------------------------------------------------
// In the text, Space and the up/down arrows scroll as usual; elsewhere they drive the player.
const SCROLL_KEYS = new Set([' ', 'ArrowUp', 'ArrowDown']);

function onKey(e) {
  const p = app.session?.player;
  if (!p || e.defaultPrevented || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
  const target = e.target;
  const tag = target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
  if (target?.closest?.('#sheet-host')) return;
  if (SCROLL_KEYS.has(e.key) && target?.closest?.('#reader')) return;
  const actions = {
    ' ': () => p.toggle(),
    k: () => p.toggle(),
    ArrowLeft: () => p.skip(-15),
    ArrowRight: () => p.skip(15),
    ArrowUp: () => p.prevSentence(),
    ArrowDown: () => p.nextSentence(),
  };
  const fn = actions[e.key];
  if (fn && !(e.key === ' ' && tag === 'BUTTON')) {
    e.preventDefault();
    fn();
  }
}

// ---- boot ---------------------------------------------------------------------------------------
async function boot() {
  applyTheme();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker', e));
  }
  app.source = new LocalFolderSource(new URL(libraryUrl(), location.href).href);
  try {
    app.store = await openStore();
  } catch (e) {
    console.error(e);
    toast('This browser blocks on-device storage, so nothing can be downloaded.', 10000);
    return;
  }
  app.library = createLibrary($('#library'), {
    store: app.store,
    progress: app.progress,
    onOpen: (id) => {
      location.hash = `#/item/${encodeURIComponent(id)}`;
    },
    getInbox: () => app.source.listInbox(),
    isDownloading,
  });
  $('#btn-back')?.addEventListener('click', () => {
    location.hash = '#/';
  });
  window.addEventListener('hashchange', route);
  document.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') runSync();
    else app.session?.save?.({ remote: 'now' });
  });
  window.addEventListener('pagehide', () => app.session?.save?.());
  route();
  runSync();
}

boot();
