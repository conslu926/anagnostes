// Boot, routing and wiring (ARCHITECTURE §4, §5). Lead-owned. The only module with globals.
//
// Routes: #/ = library home (shelves), #/shelf/<id> = one shelf's grid, #/item/<id> = player.
// Library source: `?lib=<folder URL>` selects a LocalFolderSource (Step 4 test library, the dev
// path); otherwise Google Drive (DriveSource) when config.js has a client id, else the local
// test library.

import { parseManifest } from './formats.js';
import { Timeline } from './timeline.js';
import { Player, unlockAudio } from './player.js';
import { LocalProgress, makeEntry, removedEntry, revivedEntry, chosenEntry } from './progress.js';
import {
  syncLibrary,
  syncProgress,
  syncShelves,
  syncPronunciations,
  syncBookmarks,
  cancelDownload,
  endOfParts,
  workerAhead,
  workerAheadKey,
  waitPollMs,
  cleanup,
  ensureMedia,
  fetchAudio,
  isDownloading,
  isQuotaError,
} from './sync.js';
import { LocalFolderSource, DriveSource, makeDeviceId } from './source.js';
import { Drive } from './drive.js';
import {
  initAuth,
  getAccessToken,
  signOut,
  onAuthChange,
  account,
  invalidateToken,
  authStatus,
  preloadAuth,
  renewalState,
  renewQuietly,
  shouldRenew,
  needsSignInChip,
} from './auth.js';
import { GOOGLE_CLIENT_ID, VOICE_VERSIONS } from './config.js';
import { openStore } from './store.js';
import { itemTone } from './tone.js';
import { renderCover, disposeCover } from './ui/cover.js';
import { createLibrary } from './ui/library.js';
import { createReader } from './ui/reader.js';
import { createToc } from './ui/toc.js';
import { createControls } from './ui/controls.js';
import { createUpload } from './ui/upload.js';
import { createSettings, signInFailure } from './ui/settings.js';
import { openItemMenu } from './ui/shelves.js';
import { openRemoveSheet, deleteBlockedReason, rereadBlocked, deleteErrorMessage } from './ui/remove.js';
import { openPronunciationSheet } from './ui/pronounce.js';
import { emptyShelves, mergeShelves, parseShelves } from './shelves.js';
import { emptyPronunciations, mergePronunciations, parsePronunciations, langOf, chaptersWith } from './pronunciations.js';
import { convertingInfo, convertingLabel, rememberInboxItem, pruneInboxItems } from './ui/library.js';
import {
  emptyBookmarks,
  mergeBookmarks,
  parseBookmarks,
  addBookmark,
  updateBookmark,
  deleteBookmark,
  deleteItemBookmarks,
  listBookmarks,
  bookmarksInPart,
  bookmarkAt,
  bookmarkRange,
  partRanges,
  exactRange,
  sentenceRange,
  rangeText,
  groupByItem,
  chapterTitleAt,
} from './bookmarks.js';
import { openBookmarkSheet, openAllBookmarks } from './ui/bookmarks.js';
import { mediaKey, mainVkey, chooseVersion, voicesOnOffer, voiceLabel, pendingVoices, vkeyOf } from './voices.js';
import { openVoicesSheet, openVersionMenu, versionRows, versionDeleteBlocked } from './ui/voices.js';

const $ = (sel) => document.querySelector(sel);
const DEVICE = /iPhone|iPad|iPod/.test(navigator.userAgent) ? 'iphone' : 'desktop';
// iOS/iPadOS (iPadOS reports itself as a Mac with touch). Its lock screen shows track buttons
// instead of the ±skip ones when track handlers exist, so the Player registers none there.
const APPLE_TOUCH =
  DEVICE === 'iphone' || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const SAVE_LOCAL_MS = 2000;
// Pauses and part changes reach the shared progress file after this; hiding the app or
// finishing an item sends at once.
const SYNC_PROGRESS_MS = 15000;
// Shelf changes reach Drive this long after the last one (several taps, one write).
const SYNC_SHELVES_MS = 2000;
// Pronunciation fixes likewise (§2.7).
const SYNC_PRONUNCIATIONS_MS = 2000;
// Bookmarks likewise (§2.8).
const SYNC_BOOKMARKS_MS = 2000;
// The PC's status file is read this often while the library is on screen (§2.6).
const STATUS_POLL_MS = 30000;

const app = {
  store: null,
  source: null,
  progress: new LocalProgress(),
  auth: null, // the auth API when the source is Drive, else null
  inbox: [], // last known "Waiting for PC" list; shown offline and while signed out
  library: null,
  session: null, // the open item, see openItem()
  opening: null, // token of the item being opened; a newer open or leaving cancels it
  syncing: null,
  lastOpened: null, // id whose library card gets focus back
  playOnOpen: null, // id the Continue card's play button opened: start it once loaded
  audio: null, // the one <audio> element every Player uses (see sharedAudio)
  shelves: emptyShelves(), // this device's merged copy of the shelves (§2.5)
  shelvesTimer: null,
  shelvesRun: Promise.resolve(), // shelf syncs, one at a time
  pronunciations: emptyPronunciations(), // this device's merged copy of the fixes (§2.7)
  pronunciationsTimer: null,
  pronunciationsRun: Promise.resolve(), // pronunciation syncs, one at a time
  bookmarks: emptyBookmarks(), // this device's merged copy of the bookmarks (§2.8)
  bookmarksTimer: null,
  bookmarksRun: Promise.resolve(), // bookmark syncs, one at a time
  voiceRequests: {}, // item id -> [{vkey, label, at}]: voices this device asked the PC for (§2.3)
  inboxItems: {}, // Inbox display name -> Library item it became (from the PC status)
  aheadSynced: null, // workerAheadKey of the last sync workerAhead asked for
  workerStatus: null, // last state/worker-status.json (§2.6), or null
  statusTimer: null,
  libraryRoute: '#/', // the library page (home or a shelf) the player's Back returns to
  // {id, part, sentence?, variant?}: open that item at the start of this part (a converted chapter
  // arrived), or at this sentence (a bookmark, a voice switch), in this voice version.
  openAt: null,
};

// ---- small helpers ------------------------------------------------------------------------------
/**
 * One <audio> element for the whole app session. iOS lets script start an element only after
 * a tap has started that same element once (unlockAudio), so every item reuses it.
 */
function sharedAudio() {
  if (!app.audio) app.audio = new Audio();
  return app.audio;
}

const ICON_ARTWORK = [512, 192].map((n) => ({
  src: new URL(`icons/icon-${n}.png?v=2`, location.href).href,
  sizes: `${n}x${n}`,
  type: 'image/png',
}));

/**
 * Lock-screen artwork. The cover goes in alone: WebKit loads artwork like an <img> (so a blob:
 * URL works), but it ranks candidates by their `sizes` and prefers square ones, so a portrait
 * cover listed with the square icons would lose to them. The real size is read here because an
 * entry without `sizes` ranks last. A cover that cannot be decoded falls back to the icon.
 * @returns {Promise<{artwork: MediaImage[], url: string|null}>}  url: revoke on close
 */
async function lockScreenArtwork(blob) {
  if (!blob) return { artwork: ICON_ARTWORK, url: null };
  try {
    const bitmap = await createImageBitmap(blob);
    const sizes = `${bitmap.width}x${bitmap.height}`;
    bitmap.close?.();
    const url = URL.createObjectURL(blob);
    const image = { src: url, sizes };
    if (blob.type) image.type = blob.type;
    return { artwork: [image], url };
  } catch {
    return { artwork: ICON_ARTWORK, url: null };
  }
}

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

function safeStorage() {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
}

function chooseSource() {
  const lib = new URLSearchParams(location.search).get('lib');
  if (lib) return new LocalFolderSource(new URL(lib, location.href).href);
  if (GOOGLE_CLIENT_ID) {
    initAuth({ clientId: GOOGLE_CLIENT_ID });
    app.auth = { account, getAccessToken, signOut, onAuthChange, status: authStatus, preload: preloadAuth };
    const drive = new Drive({ getToken: () => getAccessToken({ interactive: false }), invalidateToken });
    const storage = safeStorage();
    return new DriveSource({ drive, storage, deviceId: makeDeviceId(DEVICE, storage), deviceKind: DEVICE });
  }
  return new LocalFolderSource(new URL('../testdata/library/', location.href).href);
}

const isDrive = () => app.source?.kind === 'drive';
const NO_LAYOUT = 'Start the PC worker once to create the Drive folders.';
const OUTDATED = 'Anagnostes was updated, reload to continue.';

// ---- Google sign-in chip ----------------------------------------------------------------------
function showSignIn(show, label = 'Sign in to sync') {
  const chip = $('#btn-signin');
  if (!chip || !isDrive()) return;
  chip.hidden = !show;
  if (show) {
    chip.textContent = label;
    preloadAuth(); // so the tap can open Google's popup at once
  }
}

/** The chip after a token problem: hidden while the next tap can still renew quietly. */
function promptSignIn() {
  showSignIn(needsSignInChip(authStatus()));
}

let lastRenewAt = null;

// Taps that never start a quiet renewal: the player (controls, reader), sheets (Settings' Sign
// in / Sign out, Upload: their own sign-in, or a sign-out the renewal must not undo), the chip
// (an interactive sign-in), and the library's play buttons (audio starts in that tap).
const NO_RENEW_TAPS = '#controls, #reader, #sheet-host, #btn-signin, button.lib-play';

/**
 * Capture-phase click on the whole page: a tap renews an expiring token quietly (prompt 'none',
 * inside the gesture as iOS requires). Never preventDefault: the tap does its own job too.
 * Skipped while audio plays (a popup could interrupt it) and offline (it would only show an
 * error popup). Success emits from auth.js and the normal sync follows (onAuthChange); failure
 * emits with renewFailed, which brings the chip back without a toast.
 */
function onAnyTap(e) {
  const skip =
    navigator.onLine === false ||
    Boolean(app.session?.player?.playing) ||
    Boolean(e.target?.closest?.(NO_RENEW_TAPS));
  const now = Date.now();
  if (!shouldRenew(renewalState(), now, lastRenewAt, skip)) return;
  lastRenewAt = now;
  renewQuietly();
}

function onSignInTap() {
  // Nothing may be awaited before this call: iOS opens the Google popup only inside the tap.
  getAccessToken({ interactive: true }).then((token) => {
    if (token) {
      showSignIn(false);
      runSync();
      return;
    }
    const reason = authStatus().reason;
    if (reason === 'not-ready') showSignIn(true, 'Tap again to sign in');
    else if (reason === 'load-failed') toast('Could not reach Google. Check the connection.');
    else if (reason === 'popup-blocked') toast('The sign-in window could not open. Allow pop-ups for this site.');
    else if (reason === 'scope-denied') toast('Anagnostes needs access to its own Drive files to sync.');
  });
}

/** Sign-in and missing-folder errors get their own UI; returns true when handled. */
function handleDriveError(e) {
  if (e?.auth) {
    promptSignIn();
    return true;
  }
  if (e?.code === 'no-layout') {
    toast(NO_LAYOUT, 8000);
    return true;
  }
  return false;
}

// Browser-bar colours; keep in step with --bg in css/app.css.
const THEME_COLOR = { light: '#f4f3f1', dark: '#0c0c0e' };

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
/**
 * Re-read Drive Inbox into app.inbox (and keep a copy for the next launch). The library shows
 * app.inbox, so its frequent refreshes never call Drive. Failures keep the last list.
 */
async function refreshInbox() {
  try {
    app.inbox = await app.source.listInbox();
  } catch (e) {
    if (!e?.auth) console.warn('inbox not refreshed', e);
    return;
  }
  saveInbox();
  const kept = pruneInboxItems(app.inboxItems, app.inbox);
  if (kept !== app.inboxItems) {
    app.inboxItems = kept;
    app.store?.setMeta('inboxItems', kept).catch(() => {});
  }
}

function saveInbox() {
  app.store?.setMeta('inbox', app.inbox).catch(() => {});
}

async function runSync() {
  if (app.syncing) return app.syncing;
  app.syncing = (async () => {
    try {
      if (isDrive()) {
        // Playback never needs a token; without one, use what is stored. The chip shows only
        // when the next tap cannot renew the token quietly (needsSignInChip).
        if (!(await getAccessToken({ interactive: false }))) {
          promptSignIn();
          return;
        }
        showSignIn(false);
      }
      if (!(await app.store.getMeta('persisted'))) {
        await app.store.setMeta('persisted', await app.store.persist());
      }
      // Positions first: media downloads can take minutes, and a position saved here in the
      // meantime must not be compared against a stale copy of the other devices' progress.
      try {
        await syncProgress(app.source, app.progress);
        // An open item another device deleted: close it now, before a periodic save can write
        // over the tombstone during the rest of this sync (the library sync then drops it).
        if (app.session && app.progress.get(app.session.id)?.removed) {
          leaveItem(app.session.id, { save: false });
          toast('That item was deleted on another device.', 6000);
        }
        adoptRemotePosition();
      } catch (e) {
        if (e?.auth || e?.code === 'no-layout') throw e; // the library sync would fail the same way
        console.warn('progress sync failed', e);
      }
      await runShelvesSync();
      await runPronunciationsSync();
      await runBookmarksSync();
      // "Waiting for PC" and the PC's status before media downloads, which can take minutes.
      await Promise.all([refreshInbox(), refreshWorkerStatus()]);
      app.library?.refresh();
      const result = await syncLibrary(app.source, app.store, {
        progress: app.progress.read(),
        onChange: (id) => {
          app.library?.refresh();
          if (id && id === app.session?.id) checkGrowth(app.session);
        },
      });
      afterRemovals(result);
      if (result.quotaExceeded) {
        toast('This device is out of storage. Finished items are removed after 7 days; free space to download more.', 8000);
      } else if (result.failed.some((f) => f.error?.auth)) {
        promptSignIn();
      } else if (result.failed.length) {
        console.warn('sync failures', result.failed);
        toast(`Could not download ${result.failed.length} item(s); will retry.`);
      }
      await cleanup(app.store, app.progress.read(), new Date(), 7, {
        keep: app.session ? [app.session.id, app.session.key] : [],
      });
    } catch (e) {
      console.warn('sync failed', e);
      if (handleDriveError(e)) return;
      if (navigator.onLine !== false) toast('Library not reachable; showing what is on this device.');
    } finally {
      app.library?.refresh();
      app.syncing = null;
    }
  })();
  return app.syncing;
}

// ---- shelves (§2.5) ---------------------------------------------------------------------------
const shelvesApi = {
  read: () => app.shelves,
  /** Apply a local change: keep it on the device, show it, and send it to Drive soon. */
  update(fn) {
    const next = fn(app.shelves, new Date());
    if (!next || next === app.shelves) return;
    app.shelves = next;
    saveShelvesLocally();
    app.library?.refresh();
    clearTimeout(app.shelvesTimer);
    app.shelvesTimer = setTimeout(() => {
      runShelvesSync({ quiet: true });
    }, SYNC_SHELVES_MS);
  },
};

function saveShelvesLocally() {
  app.store?.putShelves(app.shelves).catch((e) => console.warn('shelves not kept', e));
}

/**
 * Merge every device's shelves file with ours and write ours back when it adds something.
 * Without a token it waits for the next sync (never asks to sign in by itself).
 */
function runShelvesSync(opts) {
  const run = app.shelvesRun.then(() => shelvesSyncNow(opts));
  app.shelvesRun = run.catch(() => {});
  return run;
}

async function shelvesSyncNow({ quiet = false } = {}) {
  try {
    if (isDrive() && !(await getAccessToken({ interactive: false }))) return;
    const merged = await syncShelves(app.source, () => app.shelves);
    // A change made while the files were read is merged in again, not lost.
    const next = mergeShelves(app.shelves, merged);
    app.shelves = next;
    saveShelvesLocally();
    app.library?.refresh();
  } catch (e) {
    if (!quiet && (e?.auth || e?.code === 'no-layout')) throw e;
    console.warn('shelves sync failed', e);
  }
}

// ---- pronunciation fixes (§2.7) ----------------------------------------------------------------
const pronunciationsApi = {
  read: () => app.pronunciations,
  /** Apply a local change: keep it on the device and send it to Drive soon. */
  update(fn) {
    const next = fn(app.pronunciations, new Date());
    if (!next || next === app.pronunciations) return;
    app.pronunciations = next;
    savePronunciationsLocally();
    clearTimeout(app.pronunciationsTimer);
    app.pronunciationsTimer = setTimeout(() => {
      runPronunciationsSync({ quiet: true });
    }, SYNC_PRONUNCIATIONS_MS);
  },
};

function savePronunciationsLocally() {
  app.store?.putPronunciations(app.pronunciations).catch((e) => console.warn('pronunciations not kept', e));
}

/** Like runShelvesSync: merge every device's file with ours, write ours when it adds something. */
function runPronunciationsSync(opts) {
  const run = app.pronunciationsRun.then(() => pronunciationsSyncNow(opts));
  app.pronunciationsRun = run.catch(() => {});
  return run;
}

/** `strict`: every failure (no token, offline, a failed write) is thrown, for the re-read. */
async function pronunciationsSyncNow({ quiet = false, strict = false } = {}) {
  try {
    if (isDrive() && !(await getAccessToken({ interactive: false }))) {
      if (strict) throw Object.assign(new Error('not signed in'), { auth: true });
      return;
    }
    const merged = await syncPronunciations(app.source, () => app.pronunciations);
    app.pronunciations = mergePronunciations(app.pronunciations, merged);
    savePronunciationsLocally();
  } catch (e) {
    if (strict || (!quiet && (e?.auth || e?.code === 'no-layout'))) throw e;
    console.warn('pronunciations sync failed', e);
  }
}

/**
 * Long press on a word in the reader: the "Fix pronunciation" sheet for the open item, with the
 * count of chapters (parts) whose text has the written form and the offer to re-read them.
 */
function openFixSheet(session, word) {
  if (app.session !== session) return;
  const { id, manifest, timeline } = session;
  openPronunciationSheet($('#sheet-host'), {
    written: word,
    lang: langOf(manifest.language) ?? 'en',
    pronunciations: pronunciationsApi,
    // The open item's timings are all loaded (loadTimeline), so this scans the stored text.
    countChapters: (written) => chaptersWith(manifest.parts.map((p) => ({ index: p.index, timing: timeline.timing(p.index) })), written),
    rereadBlocked: isDrive() ? rereadBlocked(manifest, app.workerStatus, id) : 'Re-reading needs Google Drive.',
    onReread: () => requestReread(id, VOICE_VERSIONS ? session.variant : null),
  });
}

/**
 * Ask the PC to convert the item again with its current engine and voice (§2.7 "Re-reading with
 * fixes"); unchanged parts are reused by hash. Called synchronously in the tap: without a token,
 * Google's sign-in opens here. The fixes are written to Drive first, so the PC's job sees them.
 * @returns {Promise<{ok:boolean, message?:string}>}
 */
function requestReread(id, variant = null) {
  if (!isDrive()) return Promise.resolve({ ok: false, message: 'Re-reading needs Google Drive.' });
  const token = getAccessToken({ interactive: true }); // nothing awaited before this (iOS)
  return (async () => {
    if (!(await token)) return { ok: false, message: signInFailure(authStatus().reason) || 'Sign in to Google first.' };
    // The version being played: its own engine and voice, and `variant` so only it is re-read.
    const item = await app.store.getItem(mediaKey(id, variant)).catch(() => null);
    const m = item?.manifest;
    if (!m) return { ok: false, message: 'This item is no longer on this device.' };
    const blocked = rereadBlocked(m, app.workerStatus, id);
    if (blocked) return { ok: false, message: blocked };
    if (m.engine !== 'simple' && m.engine !== 'expressive') {
      return { ok: false, message: 'This item does not say which voice engine read it, so it cannot be re-read from here.' };
    }
    // The fix must be on Drive before the PC's job starts; if it is not, no re-read is sent.
    try {
      clearTimeout(app.pronunciationsTimer);
      await runPronunciationsSync({ strict: true });
    } catch (e) {
      console.warn('pronunciations not written; no re-read sent', e);
      if (e?.auth) return { ok: false, message: 'Sign in to Google first. The fix is saved on this phone.' };
      return { ok: false, message: 'Could not save the fix to Google Drive, so nothing was re-read. Try again when you are online.' };
    }
    try {
      await app.source.requestReconvert(id, m.engine, m.voice, variant);
    } catch (e) {
      console.warn('re-read request failed', e);
      if (e?.auth) return { ok: false, message: 'Sign in to Google first.' };
      return { ok: false, message: 'Could not reach Google Drive. Try again when you are online.' };
    }
    toast('The PC will re-read only the chapters with this word. The current version stays playable until then.', 8000);
    refreshInbox().then(() => app.library?.refresh());
    return { ok: true };
  })();
}

// ---- bookmarks (§2.8) ---------------------------------------------------------------------------
const bookmarksApi = {
  read: () => app.bookmarks,
  /** Apply a local change: keep it on the device, show it, and send it to Drive soon. */
  update(fn) {
    const next = fn(app.bookmarks, new Date());
    if (!next || next === app.bookmarks) return;
    app.bookmarks = next;
    saveBookmarksLocally();
    showBookmarks();
    clearTimeout(app.bookmarksTimer);
    app.bookmarksTimer = setTimeout(() => {
      runBookmarksSync({ quiet: true });
    }, SYNC_BOOKMARKS_MS);
  },
};

function saveBookmarksLocally() {
  app.store?.putBookmarks(app.bookmarks).catch((e) => console.warn('bookmarks not kept', e));
}

/** The open item's text tints and its contents sheet follow the bookmarks. */
function showBookmarks() {
  try {
    app.session?.reader?.refreshBookmarks();
    app.session?.toc?.refresh();
  } catch (e) {
    console.warn(e);
  }
}

/** Like runShelvesSync: merge every device's file with ours, write ours when it adds something. */
function runBookmarksSync(opts) {
  const run = app.bookmarksRun.then(() => bookmarksSyncNow(opts));
  app.bookmarksRun = run.catch(() => {});
  return run;
}

async function bookmarksSyncNow({ quiet = false } = {}) {
  try {
    if (isDrive() && !(await getAccessToken({ interactive: false }))) return;
    const merged = await syncBookmarks(app.source, () => app.bookmarks);
    // A change made while the files were read is merged in again, not lost.
    const next = mergeBookmarks(app.bookmarks, merged);
    const changed = JSON.stringify(next) !== JSON.stringify(app.bookmarks);
    app.bookmarks = next;
    saveBookmarksLocally();
    if (changed) showBookmarks();
  } catch (e) {
    if (!quiet && (e?.auth || e?.code === 'no-layout')) throw e;
    console.warn('bookmarks sync failed', e);
  }
}

/** The sentence texts of a part of the open item (bookmark offsets count in these, §2.8). */
function sentenceTexts(session, part) {
  return session.timeline.timing(part)?.sentences?.map((s) => s.text) ?? [];
}

/** The text a bookmark covers in its part ('' when the part is not loaded). */
function coveredText(session, b) {
  const texts = sentenceTexts(session, b.part);
  const r = bookmarkRange(b, texts);
  return r ? rangeText(r, texts) : '';
}

/**
 * New bookmark on a range of the open item (`range` from the reader's selection, or a whole
 * sentence), or the sheet of `existing`. Saved without range fields when it is one whole sentence.
 */
function bookmarkText(session, part, range, text, existing = null) {
  if (app.session !== session) return;
  if (existing) {
    editBookmark(existing, text);
    return;
  }
  openBookmarkSheet($('#sheet-host'), {
    text,
    onSave: ({ color, note }) => {
      const texts = sentenceTexts(session, part);
      bookmarksApi.update(
        (st, now) => addBookmark(st, { item: session.id, part, ...range, text, color, note }, { now, texts })?.state ?? st,
      );
      toast('Bookmarked.', 2500);
    },
  });
}

/** `text`: what the bookmark covers when the part is loaded (the bookmark keeps only its start). */
function editBookmark(b, text = '') {
  openBookmarkSheet($('#sheet-host'), {
    text: text || b.text,
    bookmark: b,
    onSave: ({ color, note }) => bookmarksApi.update((st, now) => updateBookmark(st, b.id, { color, note }, now)),
    onDelete: () => {
      bookmarksApi.update((st, now) => deleteBookmark(st, b.id, now));
      toast('Bookmark deleted.', 2500);
    },
  });
}

/** The dock's bookmark button: the whole sentence playing now (or its bookmark). Playback goes on. */
function bookmarkPlaying(session) {
  const p = session.player;
  if (app.session !== session || !p.part) return;
  // Read part and offset once: a part change between two reads would pair the old part with
  // the new part's offset.
  const part = p.part;
  const i = Math.max(0, session.timeline.sentenceAt(part, p.offset));
  const texts = sentenceTexts(session, part);
  const range = sentenceRange(i, texts);
  if (!range) {
    const existing = bookmarkAt(app.bookmarks, session.id, part, i);
    bookmarkText(session, part, { sentence: i }, existing?.text ?? '', existing);
    return;
  }
  // The bookmark on exactly this sentence, not one on a word in it.
  const existing = exactRange(partRanges(bookmarksInPart(app.bookmarks, session.id, part), texts), range);
  bookmarkText(session, part, { sentence: i }, texts[i], existing);
}

/** Items on this device as {id, title} (by title) with their manifests by id. */
async function itemTitles() {
  const items = (await app.store.listItems()).filter((it) => it?.manifest);
  items.sort((a, b) => a.manifest.title.localeCompare(b.manifest.title, undefined, { sensitivity: 'base' }));
  return { list: items.map((it) => ({ id: it.id, title: it.manifest.title })), manifests: new Map(items.map((it) => [it.id, it.manifest])) };
}

/** Settings: how many bookmarks, and the list of all of them by item. */
const settingsBookmarks = {
  async summary() {
    const { list } = await itemTitles();
    const groups = groupByItem(app.bookmarks, list);
    return { count: groups.reduce((n, g) => n + g.bookmarks.length, 0), items: groups.length };
  },
  async open() {
    const { list, manifests } = await itemTitles();
    openAllBookmarks($('#sheet-host'), {
      groups: groupByItem(app.bookmarks, list),
      chapterOf: (b) => chapterTitleAt(manifests.get(b.item), b.part, b.sentence),
      onOpen: (b) => {
        app.openAt = { id: b.item, part: b.part, sentence: b.sentence };
        if (app.session?.id === b.item) {
          app.session.player.seekSentence(b.part, b.sentence);
          app.openAt = null;
          return;
        }
        location.hash = `#/item/${encodeURIComponent(b.item)}`;
      },
    });
  },
};

// ---- voice versions (§2.1, §2.3, §2.4, §2.6) ----------------------------------------------------
/** The PC's label for a version key, else the key. */
function labelOfVkey(vkey) {
  const v = (app.workerStatus?.voices ?? []).find((o) => vkeyOf(o.engine, o.voice) === vkey);
  return v?.label ?? vkey;
}

/** The "Voices…" sheet of an item (item menus and the player's voice label). */
async function openVoices(id) {
  let item;
  let versions = [];
  try {
    item = await app.store.getItem(id);
    versions = await app.store.listVersions(id);
  } catch (e) {
    console.warn(e);
  }
  if (!item?.manifest) return;
  const m = item.manifest;
  const session = app.session?.id === id ? app.session : null;
  const chosen = session ? session.variant : chooseVersion(app.progress.get(id), versions.map((v) => v.variant), mainVkey(m));
  const playable = new Set();
  await Promise.all(
    [item, ...versions]
      .filter((r) => !r.complete)
      .map(async (r) => {
        if (await app.store.hasAudio(r.id, 1).catch(() => false)) playable.add(r.id);
      }),
  );
  const offered = app.workerStatus?.voices ?? null;
  const present = [mainVkey(m), ...versions.map((v) => v.variant)];
  const requests = app.voiceRequests[id] ?? [];
  const pending = pendingVoices(app.workerStatus, id, requests, { present, inbox: app.inbox.map((e) => e.name) }).map((p) => ({
    ...p,
    label: p.label || labelOfVkey(p.vkey),
  }));
  // Requests that are done or that the PC no longer lists are forgotten.
  const still = requests.filter((r) => pending.some((p) => p.vkey === r.vkey));
  if (still.length !== requests.length) rememberVoiceRequests(id, still);
  let addBlocked = null;
  if (!isDrive()) addBlocked = 'Adding a voice needs Google Drive.';
  else if (!offered) addBlocked = 'The PC has not said which voices it offers yet. Start the PC worker, then try again.';
  else if (m.status === 'converting') addBlocked = 'The PC is still converting this item. Add a voice once it has finished.';
  openVoicesSheet($('#sheet-host'), {
    title: m.title,
    rows: versionRows(item, versions, { chosen, offered, downloading: isDownloading, playable }),
    offered: voicesOnOffer(offered, { language: m.language, present, pending: pending.map((p) => p.vkey) }),
    pending,
    addBlocked,
    onChoose: (row) => chooseVoice(id, row.variant, row.label),
    onMenu: (row) => openVersionActions(id, m.title, row),
    onAdd: (v) => requestVoice(id, m.title, v),
  });
}

function rememberVoiceRequests(id, list) {
  const next = { ...app.voiceRequests };
  if (list.length) next[id] = list;
  else delete next[id];
  app.voiceRequests = next;
  app.store?.setMeta('voiceRequests', next).catch(() => {});
}

/** One version's actions: play it, remove it from this phone, delete it everywhere. */
function openVersionActions(id, title, row) {
  openVersionMenu($('#sheet-host'), {
    row,
    getBytes: () => app.store.mediaBytes(row.key),
    deleteBlocked: row.main ? null : versionDeleteBlocked(app.workerStatus, id, row.variant),
    unsupported: app.source.canDeleteItems ? null : 'Needs Google Drive: the local test library is read-only.',
    onChoose: () => chooseVoice(id, row.variant, row.label),
    onRemoveLocal: () => removeVersionDownloads(id, row.variant, row.label),
    onDeleteEverywhere: () => deleteVersionEverywhere(id, row.variant, row.label, title),
    onBack: () => openVoices(id),
  });
}

/**
 * Choose the voice version to play (§2.4): in the player it switches now, keeping the place by
 * part and sentence; elsewhere the progress entry records the choice (every device opens it by
 * default) and a version not downloaded yet starts downloading, like opening it.
 */
function chooseVoice(id, variant, label) {
  const s = app.session;
  if (s?.id === id) {
    switchVersion(s, variant);
    return;
  }
  app.progress.set(id, chosenEntry(app.progress.get(id), variant, DEVICE));
  syncProgress(app.source, app.progress).catch((e) => console.warn('progress sync failed', e));
  app.store
    .getItem(mediaKey(id, variant))
    .then((rec) => {
      if (rec && !rec.complete) {
        const run = ensureMedia(app.source, app.store, rec.id, { opened: true });
        app.library?.refresh();
        return run;
      }
      return null;
    })
    .then(
      () => app.library?.refresh(),
      (e) => {
        if (e?.canceled) return;
        console.warn('download failed', e);
        if (isQuotaError(e)) toast('This device is out of storage.', 6000);
        else handleDriveError(e);
      },
    );
  toast(`It plays in ${label} from now on.`, 4000);
}

/**
 * Switch the open item to another voice version: reopen it at the same part and sentence, playing
 * on if it was playing. The new version's position is saved with its `variant`.
 */
function switchVersion(session, variant) {
  if (app.session !== session || (session.variant ?? null) === (variant ?? null)) return;
  const p = session.player;
  app.openAt = { id: session.id, variant: variant ?? null, part: p.part || 1, sentence: Math.max(0, p.sentence) };
  app.playOnOpen = p.playing ? session.id : null;
  closeItem();
  openItem(session.id);
}

/**
 * "Remove from this phone" for one version: its media goes, it downloads again when played. The
 * player leaves it first when it is playing (an extra voice: back to the main one).
 */
async function removeVersionDownloads(id, variant, label) {
  const key = mediaKey(id, variant);
  if (app.session?.key === key) {
    if (variant) switchVersion(app.session, null);
    else leaveItem(id);
  }
  await cancelDownload(key);
  await app.store.deleteMedia(key);
  const rec = await app.store.getItem(key);
  if (rec) await app.store.putItem({ ...rec, complete: false, offloaded: true });
  app.library?.refresh();
  toast(`Removed the downloads of the ${label} voice. They come back when you play it.`, 6000);
}

/**
 * "Delete everywhere" for one extra version: its `voices/<vkey>/` folder in Drive, then this
 * device's copy (other devices drop it when their listing no longer shows it, §2.1). Called
 * synchronously in the confirm tap: without a token, Google's sign-in opens here.
 * @returns {Promise<{ok:boolean, message?:string}>}
 */
function deleteVersionEverywhere(id, variant, label, title) {
  if (!app.source.canDeleteItems) {
    return Promise.resolve({ ok: false, message: 'Needs Google Drive: the local test library is read-only.' });
  }
  const token = getAccessToken({ interactive: true }); // nothing awaited before this (iOS)
  return (async () => {
    if (!(await token)) return { ok: false, message: signInFailure(authStatus().reason) || 'Sign in to Google to delete it.' };
    await refreshWorkerStatus();
    const blocked = versionDeleteBlocked(app.workerStatus, id, variant);
    if (blocked) return { ok: false, message: blocked };
    try {
      await app.source.deleteVersion(id, variant);
    } catch (e) {
      if (e?.status !== 404) {
        console.warn('delete failed', e);
        if (e?.auth) promptSignIn();
        return { ok: false, message: deleteErrorMessage(e) };
      }
    }
    const key = mediaKey(id, variant);
    if (app.session?.key === key) switchVersion(app.session, null);
    try {
      await cancelDownload(key);
      await app.store.deleteItem(key);
    } catch (e) {
      console.warn('local copy not deleted; the next sync drops it', e);
    }
    app.library?.refresh();
    toast(`Deleted the ${label} voice of “${title}” from Drive and every device.`, 6000);
    return { ok: true };
  })();
}

/**
 * "Add a voice": `Inbox/<id>.voice.json` for the PC (§2.3). Called synchronously in the tap:
 * without a token, Google's sign-in opens here.
 * @returns {Promise<{ok:boolean, message?:string}>}
 */
function requestVoice(id, title, v) {
  if (!isDrive()) return Promise.resolve({ ok: false, message: 'Adding a voice needs Google Drive.' });
  const token = getAccessToken({ interactive: true }); // nothing awaited before this (iOS)
  return (async () => {
    if (!(await token)) return { ok: false, message: signInFailure(authStatus().reason) || 'Sign in to Google first.' };
    try {
      await app.source.requestVoice(id, v.engine, v.voice);
    } catch (e) {
      console.warn('voice request failed', e);
      if (e?.code === 'busy') return { ok: false, message: e.message };
      if (e?.auth) return { ok: false, message: 'Sign in to Google first.' };
      return { ok: false, message: 'Could not reach Google Drive. Try again when you are online.' };
    }
    const list = (app.voiceRequests[id] ?? []).filter((r) => r.vkey !== v.vkey);
    rememberVoiceRequests(id, [...list, { vkey: v.vkey, label: v.label, at: new Date().toISOString() }]);
    toast(`The PC will make “${title}” in ${v.label}. It shows under Voices when it is ready.`, 8000);
    refreshInbox().then(() => app.library?.refresh());
    return { ok: true };
  })();
}

// ---- removing items (§2.4 "Removed items") ------------------------------------------------------
/** The "Remove…" sheet of an item (tile and player "⋯" menus). */
async function openRemove(id) {
  let item;
  try {
    item = await app.store.getItem(id);
  } catch (e) {
    console.warn(e);
  }
  if (!item?.manifest) return;
  const m = item.manifest;
  openRemoveSheet($('#sheet-host'), {
    title: m.title,
    getBytes: () => itemBytes(id),
    getEstimate: () => app.store.estimate(),
    blocked: deleteBlockedReason(m, app.workerStatus, id),
    unsupported: app.source.canDeleteItems ? null : 'Needs Google Drive: the local test library is read-only.',
    onRemoveDownloads: () => removeDownloads(id, m.title),
    onDeleteEverywhere: () => deleteEverywhere(id, m.title),
  });
}

/**
 * Leave the player when it shows this item (its media is about to go). `save: false` when the
 * item was deleted everywhere: a last position written now would beat the tombstone.
 */
function leaveItem(id, { save = true } = {}) {
  if (app.session?.id !== id && !(app.opening && app.lastOpened === id)) return;
  closeItem({ save });
  location.hash = app.libraryRoute || '#/';
}

/** Stored audio of an item in every voice version. */
async function itemBytes(id) {
  const versions = await app.store.listVersions(id).catch(() => []);
  const all = await Promise.all([id, ...versions.map((v) => v.id)].map((k) => app.store.mediaBytes(k)));
  return all.reduce((n, b) => n + b, 0);
}

/**
 * "Remove downloads from this phone": media goes (every voice version's), the tile stays and
 * downloads when opened.
 */
async function removeDownloads(id, title) {
  leaveItem(id);
  const versions = await app.store.listVersions(id).catch(() => []);
  for (const key of [id, ...versions.map((v) => v.id)]) {
    await cancelDownload(key);
    await app.store.deleteMedia(key);
    const rec = await app.store.getItem(key);
    if (rec) await app.store.putItem({ ...rec, complete: false, offloaded: true });
  }
  app.library?.refresh();
  toast(`Removed the downloads of “${title}”. It downloads again when you open it.`, 6000);
}

/**
 * "Delete everywhere": the Library folder in Drive (permanently), then the progress tombstone
 * (other devices delete their copies when they sync) and everything on this device. Called
 * synchronously in the confirm tap: without a token, Google's sign-in opens here.
 * @returns {Promise<{ok:boolean, message?:string}>}
 */
function deleteEverywhere(id, title) {
  if (!app.source.canDeleteItems) {
    return Promise.resolve({ ok: false, message: 'Needs Google Drive: the local test library is read-only.' });
  }
  const token = getAccessToken({ interactive: true }); // nothing awaited before this (iOS)
  return (async () => {
    if (!(await token)) return { ok: false, message: signInFailure(authStatus().reason) || 'Sign in to Google to delete it.' };
    // The PC may have started on it since the sheet opened.
    await refreshWorkerStatus();
    const item = await app.store.getItem(id).catch(() => null);
    const blocked = deleteBlockedReason(item?.manifest, app.workerStatus, id);
    if (blocked) return { ok: false, message: blocked };
    let serverTime = null;
    try {
      ({ serverTime = null } = (await app.source.deleteItem(id)) ?? {}); // already gone counts as deleted
    } catch (e) {
      if (e?.status !== 404) {
        console.warn('delete failed', e);
        if (e?.auth) promptSignIn();
        return { ok: false, message: deleteErrorMessage(e) };
      }
    }
    leaveItem(id, { save: false });
    // Stamped with Drive's clock when it gave one, so a phone clock that is off does not decide.
    const at = Date.parse(serverTime ?? '');
    app.progress.set(id, removedEntry(app.progress.get(id), DEVICE, new Date(Number.isNaN(at) ? Date.now() : at)));
    // The item's bookmarks go with it (§2.8), and so do voices asked for it.
    bookmarksApi.update((st, now) => deleteItemBookmarks(st, id, now));
    if (app.voiceRequests[id]) rememberVoiceRequests(id, []);
    try {
      await cancelDownload(id);
      await app.store.deleteItem(id);
    } catch (e) {
      console.warn('local copy not deleted; the next sync tries again', e);
    }
    app.library?.refresh();
    syncProgress(app.source, app.progress).catch((e) => console.warn('progress sync failed', e));
    toast(`Deleted “${title}” from Drive and every device.`, 6000);
    return { ok: true };
  })();
}

/**
 * After a library sync: items another device deleted everywhere are gone from this one (leave
 * the player if it showed one); items brought back by a newer conversion get `removed: null`.
 */
function afterRemovals(result) {
  for (const id of result.removed ?? []) {
    if (app.session?.id === id) {
      leaveItem(id, { save: false });
      toast('That item was deleted on another device.', 6000);
    }
  }
  let revived = false;
  for (const id of result.revived ?? []) {
    const e = app.progress.get(id);
    if (e?.removed) {
      app.progress.set(id, revivedEntry(e, DEVICE));
      revived = true;
    }
  }
  if (revived) syncProgress(app.source, app.progress).catch((e) => console.warn('progress sync failed', e));
}

// ---- PC status (§2.6) --------------------------------------------------------------------------
/**
 * Read the PC's status file; failures (offline, signed out) keep the last one silently.
 * @returns {Promise<'changed'|'same'|'none'>}  'none': no token, no source support, or failed
 */
async function refreshWorkerStatus() {
  if (typeof app.source?.readWorkerStatus !== 'function') return 'none';
  try {
    if (isDrive() && !(await getAccessToken({ interactive: false }))) return 'none';
    const before = app.workerStatus;
    app.workerStatus = await app.source.readWorkerStatus();
    const known = rememberInboxItem(app.inboxItems, app.workerStatus);
    if (known !== app.inboxItems) {
      app.inboxItems = known;
      app.store?.setMeta('inboxItems', known).catch(() => {});
    }
    return statusKey(before) !== statusKey(app.workerStatus) ? 'changed' : 'same';
  } catch (e) {
    if (!e?.auth) console.warn('worker status not read', e);
    return 'none';
  }
}

const statusKey = (s) => (s ? JSON.stringify([s.state, s.updated, s.current, s.queue?.length, s.message]) : '');
const partKey = (s) => (s?.current ? `${s.current.item}\u0000${s.current.part}` : '');

/**
 * Read the PC's status and sync the library when the PC has moved on (another chapter is in
 * Drive) or is ahead of what this device has (at most once per status/part, see workerAheadKey).
 * @returns {Promise<{read:'changed'|'same'|'none', synced:boolean}>}
 */
async function pollWorkerStatus() {
  const before = partKey(app.workerStatus);
  const beforeState = app.workerStatus?.state;
  const read = await refreshWorkerStatus();
  if (read === 'none') return { read, synced: false };
  let sync = read === 'changed' && (partKey(app.workerStatus) !== before || app.workerStatus?.state !== beforeState);
  const item = app.workerStatus?.current?.item;
  if (!sync && item) {
    // The PC updates its status before the chapter's upload lands; catch up once it has.
    const stored = await app.store.getItem(item).catch(() => null);
    const key = workerAheadKey(app.workerStatus);
    if (key !== app.aheadSynced && workerAhead(app.workerStatus, stored?.manifest?.parts?.length ?? 0)) {
      app.aheadSynced = key;
      sync = true;
    }
  }
  if (sync) runSync();
  return { read, synced: sync };
}

/** While the library is on screen: read the status every 30 s (see pollWorkerStatus). */
function startStatusPolling() {
  clearInterval(app.statusTimer);
  app.statusTimer = setInterval(async () => {
    if (document.visibilityState !== 'visible' || $('#view-library').hidden) return;
    const { read } = await pollWorkerStatus();
    // 'same' still redraws ("PC not responding" appears by the clock alone); without a token
    // nothing was read, so nothing changed.
    if (read !== 'none') app.library?.refresh();
  }, STATUS_POLL_MS);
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
  // The offset belongs to the version the other device played (§2.4).
  const pos = startPosition(entry, s.timeline, { bySentence: (entry.variant ?? null) !== (s.variant ?? null) });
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
  if (m) return openItem(decodeURIComponent(m[1]));
  const shelf = location.hash.match(/^#\/shelf\/(.+)$/);
  showLibrary(shelf ? decodeURIComponent(shelf[1]) : null);
}

function showLibrary(shelf = null) {
  const wasOpen = Boolean(app.session || app.opening);
  closeItem();
  app.libraryRoute = shelf ? `#/shelf/${encodeURIComponent(shelf)}` : '#/';
  $('#view-player').hidden = true;
  $('#view-library').hidden = false;
  document.title = 'Anagnostes';
  const id = app.lastOpened;
  Promise.resolve(app.library?.show({ shelf })).then(() => {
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

/**
 * Where to start: the saved offset if it still lies in the saved sentence, else that sentence.
 * `bySentence`: the entry was saved in another voice version, so only its sentence counts (§2.4).
 */
function startPosition(entry, timeline, { bySentence = false } = {}) {
  if (!entry || entry.finishedAt) return { part: 1, offset: 0, rate: entry?.speed ?? 1 };
  const part = timeline.clampPart(entry.part);
  const t = timeline.timing(part);
  let offset = entry.offset;
  const s = t?.sentences[entry.sentence];
  if (s) {
    const next = t.sentences[entry.sentence + 1];
    const until = next ? next.start : timeline.partDuration(part);
    // After a reconversion (other voice, other speed) the old offset no longer matches.
    if (bySentence || !(offset >= s.start - 0.05 && offset < until)) offset = s.start;
  } else if (bySentence) {
    offset = 0;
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
  const mainManifest = item.manifest.parts ? item.manifest : parseManifest(item.manifest);
  const autoplay = app.playOnOpen === id;
  app.playOnOpen = null;
  const entry = app.progress.get(id);
  const at = app.openAt?.id === id ? app.openAt : null;
  app.openAt = null;
  // The voice version to play (§2.4): asked for (a switch), else the chosen one when this device
  // has it, else the main version.
  let versions = [];
  if (VOICE_VERSIONS) {
    try {
      versions = await app.store.listVersions(id);
    } catch (e) {
      console.warn(e);
    }
    if (!current()) return;
  }
  let variant =
    at && 'variant' in at
      ? versions.some((v) => v.variant === at.variant)
        ? at.variant
        : null
      : chooseVersion(entry, versions.map((v) => v.variant), mainVkey(mainManifest));
  // Read alongside the timings; a missing or unreadable cover shows the Endpaper. Versions share
  // the item's cover.
  const coverBlob = mainManifest.cover ? app.store.getCover(id).catch(() => null) : Promise.resolve(null);
  // Items cleaned after 7 days (or still downloading) fetch their media in the background.
  const download = (rec) => {
    if (rec.complete) return;
    ensureMedia(app.source, app.store, rec.id, { opened: true }).then(
      () => app.library?.refresh(),
      (e) => {
        if (e?.canceled) return; // removed meanwhile
        console.warn('download failed', rec.id, e);
        if (isQuotaError(e)) toast('This device is out of storage.', 6000);
        else handleDriveError(e);
      },
    );
  };
  let rec = variant ? versions.find((v) => v.variant === variant) : item;
  let manifest = variant ? (rec.manifest.parts ? rec.manifest : parseManifest(rec.manifest)) : mainManifest;
  download(rec);
  let timeline;
  try {
    timeline = await loadTimeline(rec.id, manifest);
  } catch (e) {
    console.warn(e);
    if (!variant) return giveUp('Could not load this item. Check the connection and try again.');
    // The chosen voice cannot be read now (offline, say): the main version instead.
    if (!current()) return;
    variant = null;
    rec = item;
    manifest = mainManifest;
    download(rec);
    try {
      timeline = await loadTimeline(id, manifest);
    } catch (e2) {
      console.warn(e2);
      return giveUp('Could not load this item. Check the connection and try again.');
    }
    toast('The chosen voice is not on this device yet; playing the main voice.', 5000);
  }
  if (!current()) return;
  const key = rec.id;
  const coverImage = await coverBlob; // settled already: read while the timings loaded
  if (!current()) return;
  const art = await lockScreenArtwork(coverImage);
  if (!current()) {
    if (art.url) URL.revokeObjectURL(art.url);
    return;
  }
  app.opening = null;

  const player = new Player({
    timeline,
    meta: { title: manifest.title, author: manifest.author, artwork: art.artwork },
    createAudio: sharedAudio,
    trackButtons: !APPLE_TOUCH,
    getAudioUrl: async (part) => {
      let blob = await app.store.getAudio(key, part);
      if (!blob) {
        // Shares the background download of this part if one is running.
        const got = await fetchAudio(app.source, app.store, key, part);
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

  // The item's tone tints the top of the player and the highlight band (design.md).
  const tone = itemTone(mainManifest);
  $('#view-player').style.setProperty('--tone', tone);
  const cover = renderCover(document, {
    title: manifest.title,
    author: manifest.author,
    tone,
    kind: manifest.type === 'book' ? 'book' : 'article',
    blob: coverImage,
    width: 34,
  });
  $('#player-cover').replaceChildren(cover);
  $('#player-title').textContent = manifest.title;
  $('#player-author').textContent = manifest.author ?? '';
  document.title = `${manifest.title} — Anagnostes`;
  $('#view-library').hidden = true;
  $('#view-player').hidden = false;

  const ctx = { manifest, timeline, player };
  const reader = createReader($('#reader'), {
    ...ctx,
    onBookmarkRange: ({ part, range, text, bookmark }) => bookmarkText(app.session, part, range, text, bookmark),
    onWordPress: (word) => openFixSheet(app.session, word),
    getBookmarks: (part) => bookmarksInPart(app.bookmarks, id, part),
    onBookmarkOpen: (bid) => {
      const b = app.bookmarks.bookmarks[bid];
      if (b && !b.deleted && app.session) editBookmark({ id: bid, ...b }, coveredText(app.session, b));
    },
  });
  const toc = createToc($('#btn-toc'), $('#sheet-host'), { ...ctx, bookmarks: { list: () => listBookmarks(app.bookmarks, id) } });
  const ui = [
    reader,
    toc,
    createControls($('#controls'), $('#sheet-host'), {
      ...ctx,
      onBookmark: () => bookmarkPlaying(app.session),
      // The voice label and its Voices sheet only once voice versions are on (config.js).
      voice: VOICE_VERSIONS ? { label: voiceLabel(manifest, app.workerStatus?.voices), onOpen: () => openVoices(id) } : null,
    }),
  ];
  showConverting(manifest);
  const session = {
    id,
    key, // where this version's media is stored (voices.js mediaKey)
    variant, // the voice version playing, null = the main version (§2.4)
    reader,
    toc,
    manifest,
    timeline,
    player,
    ui,
    finishedAt: entry?.finishedAt ?? null,
    known: entry?.updated ?? null, // `updated` of the entry this session last loaded or saved
    cover,
    artworkUrl: art.url,
    ready: false, // the start position is loaded; events before that are not the user's
    touched: false, // the user played, seeked or changed speed: only then is a save news
    adopting: false, // moving to another device's position (not the user's doing)
    saveTimer: null,
    syncTimer: null,
  };
  app.session = session;

  /** @param {{remote?: false|'soon'|'now'}} [opts] */
  const save = ({ remote = false } = {}) => {
    if (app.session !== session || session.discarded || !session.touched || !player.part) return;
    // Deleted everywhere (here or merged in from another device): a position written now would
    // be newer than the tombstone and bring the item back on every device.
    if (app.progress.get(id)?.removed) {
      session.discarded = true;
      return;
    }
    const e = makeEntry(
      {
        part: player.part,
        sentence: Math.max(0, player.sentence),
        offset: player.offset,
        speed: player.rate,
        finishedAt: session.finishedAt,
        variant: session.variant,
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
  player.addEventListener('seek', () => {
    touch();
    // The listener moved away from the end: do not jump to a new chapter when it arrives.
    if (session.ready && !session.adopting && session.waitingForMore) stopWaiting(session);
  });
  player.addEventListener('ratechange', () => {
    touch();
    save();
  });
  player.addEventListener('partchange', () => save({ remote: 'soon' }));
  session.finish = () => {
    session.finishedAt = new Date().toISOString();
    save({ remote: 'now' });
  };
  player.addEventListener('ended', () => {
    // The end of what the PC has converted so far is not the end of the book (§2.1).
    if (session.manifest.status === 'converting') {
      save({ remote: 'soon' });
      endOfConvertedParts(session);
      return;
    }
    session.finish();
  });
  player.addEventListener('error', (e) => {
    console.warn('player error', e.detail);
    // Starting from the Continue card outside a tap may be refused: then it just stays paused.
    if (autoplay && e.detail.error?.name === 'NotAllowedError') return;
    toast(`Could not play part ${e.detail.part}.`);
  });

  try {
    // The saved offset belongs to the version it was saved in (§2.4).
    const start = startPosition(entry, timeline, { bySentence: (entry?.variant ?? null) !== variant });
    let pos = start;
    if (at) {
      const part = timeline.clampPart(at.part);
      const s = Number.isInteger(at.sentence) ? timeline.timing(part)?.sentences[at.sentence] : null;
      pos = { part, offset: s ? s.start : 0, rate: start.rate };
    }
    await player.open(pos);
  } catch (e) {
    console.warn(e);
    if (app.session === session) toast('Could not open the audio.');
  }
  session.ready = true;
  if (at && app.session === session) {
    session.touched = true; // moved on by itself, or to a bookmark or another voice: save it
    if ('variant' in at) save({ remote: 'soon' }); // the voice chosen now (§2.4)
  }
  if (autoplay && app.session === session) player.play().catch(() => {});
}

/** "Converting 12/56" under the title in the player header while the PC is still at it. */
function showConverting(manifest) {
  const label = $('#player-status');
  if (!label) return;
  const text = convertingLabel(convertingInfo(manifest));
  label.textContent = text;
  label.hidden = !text;
}

/**
 * Playback of a converting item reached the end of its parts: finished (that was the last
 * chapter), go on (the next chapter is already on the device), or wait for the PC, checking
 * Drive every 30 s even in the player.
 */
async function endOfConvertedParts(session) {
  const stored = await app.store
    .getItem(session.key)
    .then((it) => it?.manifest)
    .catch(() => null);
  if (app.session !== session) return;
  const what = endOfParts(session.manifest, stored);
  if (what === 'finished') {
    session.finish();
    return;
  }
  session.waitingForMore = true;
  if (what === 'more') {
    checkGrowth(session);
    return;
  }
  toast(`Chapter ${session.manifest.parts.length + 1} is still being converted.`, 6000);
  startWaiting(session);
  runSync(); // perhaps it is in Drive already
}

/**
 * While waiting at the end of a converting item: check the PC's status every 30 s (5 min when
 * it is idle, failed or silent), skipping ticks while the app is hidden, and sync only when
 * the status changed or says the PC is ahead of this device.
 */
function startWaiting(session) {
  clearTimeout(session.waitTimer);
  const tick = async () => {
    if (app.session !== session || !session.waitingForMore) return stopWaiting(session);
    if (!document.hidden) {
      const { read, synced } = await pollWorkerStatus();
      if (read === 'changed' || synced) await runSync(); // joins the sync already started
      if (app.session !== session || !session.waitingForMore) return;
      checkGrowth(session);
    }
    if (session.waitingForMore) session.waitTimer = setTimeout(tick, waitPollMs(app.workerStatus));
  };
  session.waitTimer = setTimeout(tick, waitPollMs(app.workerStatus));
}

function stopWaiting(session) {
  session.waitingForMore = false;
  clearTimeout(session.waitTimer);
  session.waitTimer = null;
}

/**
 * Sync stored a new manifest for the open item. A converting book that grew: update the
 * header and, if playback stopped at the end of what was there, go on with the next chapter.
 * Same parts but a new status (the worker finished): the session's manifest takes it, and a
 * listener waiting at the end has finished the book.
 * @returns {Promise<boolean>} true when it moved on to a new chapter
 */
async function checkGrowth(session) {
  let item;
  try {
    item = await app.store.getItem(session.key);
  } catch {
    return false;
  }
  if (app.session !== session) return false;
  if (!item?.manifest) {
    // The voice playing was deleted everywhere (another device): go on in the main voice.
    if (session.variant) {
      toast('That voice was deleted on another device; playing the main voice.', 6000);
      switchVersion(session, null);
    }
    return false;
  }
  const m = item.manifest;
  const known = session.manifest.parts.length;
  const verdict = endOfParts(session.manifest, m);
  if (verdict !== 'more') {
    if (m.parts.length === known && (m.status !== session.manifest.status || m.partsTotal !== session.manifest.partsTotal)) {
      // Same parts, same timeline: only the status moves on.
      session.manifest.status = m.status;
      session.manifest.partsTotal = m.partsTotal;
      showConverting(session.manifest);
      if (session.waitingForMore && verdict === 'finished' && !session.player.playing) {
        stopWaiting(session);
        session.finish();
      }
    }
    return false;
  }
  showConverting(m);
  if (!session.waitingForMore || session.player.playing) return false;
  // Reopen with the longer manifest at the start of the first new chapter, and play on.
  stopWaiting(session);
  app.openAt = { id: session.id, part: known + 1, ...(session.variant ? { variant: session.variant } : {}) };
  app.playOnOpen = session.id;
  closeItem();
  openItem(session.id);
  toast(`Chapter ${known + 1} is ready.`);
  return true;
}

function scheduleProgressSync(session, delay) {
  clearTimeout(session.syncTimer);
  session.syncTimer = setTimeout(() => {
    syncProgress(app.source, app.progress).catch((e) => {
      console.warn('progress sync failed', e);
      if (e?.auth) promptSignIn();
    });
  }, delay);
}

/** `save: false` drops the last position (the item was deleted everywhere). */
function closeItem({ save = true } = {}) {
  const s = app.session;
  app.opening = null;
  if (!s) return;
  // Not saving also covers the pause event the player sends while it is torn down.
  if (save) s.save?.({ remote: 'now' });
  else s.discarded = true;
  clearTimeout(s.saveTimer);
  stopWaiting(s);
  for (const part of s.ui) {
    try {
      part?.destroy();
    } catch (e) {
      console.warn(e);
    }
  }
  s.player.destroy(); // clears the lock-screen metadata first, so the artwork URL is unused
  if (s.artworkUrl) URL.revokeObjectURL(s.artworkUrl);
  disposeCover(s.cover);
  $('#player-cover')?.replaceChildren();
  const status = $('#player-status');
  if (status) status.hidden = true;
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

// ---- library header: Add, Settings, sign-in chip ------------------------------------------------
function mountLibraryHeader() {
  const host = $('#sheet-host');
  const add = $('#btn-add');
  if (add && isDrive()) {
    add.hidden = false;
    createUpload(add, host, {
      source: app.source,
      // Called inside the Upload tap: a cached token answers at once, else Google's popup opens.
      authorize: () => getAccessToken({ interactive: true }),
      onUploaded: ({ message, name }) => {
        toast(message, 6000);
        // Show it under "Waiting for PC" at once, then take Drive's list.
        if (name) app.inbox = [...app.inbox, { name, created: new Date().toISOString() }];
        saveInbox();
        app.library?.refresh();
        refreshInbox().then(() => app.library?.refresh());
      },
    });
  }
  const settings = $('#btn-settings');
  if (settings) {
    settings.hidden = false;
    createSettings(settings, host, {
      store: app.store,
      auth: app.auth,
      applyTheme,
      pronunciations: pronunciationsApi,
      bookmarks: settingsBookmarks,
    });
  }
  if (isDrive()) {
    $('#btn-signin')?.addEventListener('click', onSignInTap);
    let email = authStatus().email;
    onAuthChange((s) => {
      // Signed out, or another Google account: cached Drive ids and the Inbox list are not
      // this account's.
      if (email && s.email !== email) {
        app.source.clearCache();
        app.inbox = [];
        saveInbox();
        app.library?.refresh();
      }
      email = s.email;
      if (s.signedIn) {
        showSignIn(false);
        runSync(); // single-flight; covers a sign-in from Settings or a quiet renewal
      } else {
        promptSignIn();
      }
    });
    document.addEventListener('click', onAnyTap, { capture: true });
    // The token client must exist before the first tap for a quiet renewal to run in it.
    if (account()) preloadAuth();
  }
}

// ---- boot ---------------------------------------------------------------------------------------
async function boot() {
  applyTheme();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker', e));
  }
  app.source = chooseSource();
  try {
    app.store = await openStore('anagnostes', {
      // Another tab (a newer version of the app) upgraded the on-device database.
      onOutdated: () => toast(OUTDATED, 60000),
    });
  } catch (e) {
    console.error(e);
    if (e?.name !== 'VersionError') toast('This browser blocks on-device storage, so nothing can be downloaded.', 10000);
    return;
  }
  try {
    const known = await app.store.getMeta('inboxItems');
    if (known && typeof known === 'object') app.inboxItems = known;
  } catch {
    /* none remembered */
  }
  try {
    const saved = await app.store.getShelves();
    if (saved) app.shelves = parseShelves(saved);
  } catch {
    /* none kept yet: they come with the first sync */
  }
  try {
    const saved = await app.store.getPronunciations();
    if (saved) app.pronunciations = parsePronunciations(saved);
  } catch {
    /* none kept yet: they come with the first sync */
  }
  try {
    const saved = await app.store.getBookmarks();
    if (saved) app.bookmarks = parseBookmarks(saved);
  } catch {
    /* none kept yet: they come with the first sync */
  }
  try {
    const saved = await app.store.getMeta('voiceRequests');
    if (saved && typeof saved === 'object') app.voiceRequests = saved;
  } catch {
    /* none remembered */
  }
  if (isDrive()) {
    try {
      const saved = await app.store.getMeta('inbox');
      if (Array.isArray(saved)) app.inbox = saved;
    } catch {
      /* no saved list: it comes with the first sync */
    }
  }
  app.library = createLibrary($('#library'), {
    store: app.store,
    progress: app.progress,
    onOpen: (id, { play = false } = {}) => {
      // Still inside the Continue tap: opening the item awaits storage, and iOS refuses a
      // play() that late unless this tap has started the element once already.
      if (play) unlockAudio(sharedAudio());
      app.playOnOpen = play ? id : null;
      location.hash = `#/item/${encodeURIComponent(id)}`;
    },
    getInbox: async () => app.inbox,
    isDownloading,
    shelves: shelvesApi,
    getWorkerStatus: () => app.workerStatus,
    getInboxItems: () => app.inboxItems,
    onOpenShelf: (id) => {
      location.hash = `#/shelf/${encodeURIComponent(id)}`;
    },
    onHome: () => {
      location.hash = '#/';
    },
    host: $('#sheet-host'),
    onRemove: (id) => openRemove(id),
    onVoices: VOICE_VERSIONS ? (id) => openVoices(id) : null,
  });
  mountLibraryHeader();
  $('#btn-back')?.addEventListener('click', () => {
    location.hash = app.libraryRoute || '#/';
  });
  $('#btn-item-more')?.addEventListener('click', () => {
    const s = app.session;
    if (s) {
      openItemMenu($('#sheet-host'), {
        itemId: s.id,
        itemTitle: s.manifest.title,
        shelves: shelvesApi,
        onRemove: () => openRemove(s.id),
        onVoices: VOICE_VERSIONS ? () => openVoices(s.id) : null,
      });
    }
  });
  window.addEventListener('hashchange', route);
  document.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') runSync();
    else app.session?.save?.({ remote: 'now' });
  });
  window.addEventListener('pagehide', () => app.session?.save?.());
  // Launched offline, the Google script failed to load; coming back online retries it.
  window.addEventListener('online', () => runSync());
  route();
  runSync();
  startStatusPolling();
}

boot();
