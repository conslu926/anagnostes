// Library and progress sync (ARCHITECTURE §5). Lead-owned. Works with any LibrarySource
// (LocalFolderSource now, DriveSource in Step 5) and the Store from store.js. Covers
// (manifest.cover) are fetched right after their manifest, before any media.
//
// Voice versions (§2.1): each item's extra versions are media sets of their own under their
// media key (voices.js mediaKey). ensureMedia, fetchAudio, cancelDownload and isDownloading take
// that key wherever they take an id, and the same rules apply to them (keptParts,
// extendsConversion, `offloaded`). A version is downloaded in the background only once this
// device has chosen or opened it: a new version starts `offloaded`, unless the progress entry
// already chooses it (§2.4).

import { newerIn, removedVerdict } from './progress.js';
import { mergeShelves, hasNewer } from './shelves.js';
import { mergePronunciations, hasNewer as hasNewerPronunciations } from './pronunciations.js';
import { mergeBookmarks, hasNewer as hasNewerBookmarks } from './bookmarks.js';
import { mediaKey, versionDiff } from './voices.js';
import { VOICE_VERSIONS } from './config.js';

/** @typedef {import('./formats.js').Manifest} Manifest */

const DAY_MS = 24 * 3600 * 1000;

/**
 * `next` is the conversion of `stored` growing (ARCHITECTURE §2.1 "Converting items"): same
 * `created`/`converted`, and every stored part is still there with the same audio and duration.
 * Then the downloaded media stays and only the new parts are fetched.
 */
export function extendsConversion(stored, next) {
  return (
    stored.converted === next.converted &&
    stored.created === next.created &&
    next.parts.length >= stored.parts.length &&
    stored.parts.every((p, k) => p.audio === next.parts[k].audio && p.duration === next.parts[k].duration)
  );
}

/**
 * Parts of a reconverted item whose stored audio and timing can stay (§2.3 "Reusing unchanged
 * parts", App rule): the old and new part at the same index both have a `hash`, the hashes are
 * equal, and `audio`, `timing` and `duration` are equal. Every other stored part is stale.
 * @param {Manifest} stored
 * @param {Manifest} next
 * @returns {Set<number>} part indices to keep
 */
export function keptParts(stored, next) {
  const keep = new Set();
  for (const p of next?.parts ?? []) {
    const old = stored?.parts?.[p.index - 1];
    if (
      old &&
      old.index === p.index &&
      typeof old.hash === 'string' &&
      typeof p.hash === 'string' &&
      old.hash === p.hash &&
      old.audio === p.audio &&
      old.timing === p.timing &&
      old.duration === p.duration
    ) {
      keep.add(p.index);
    }
  }
  return keep;
}

/** The same conversion with the same parts (other metadata may differ). */
function sameConversion(a, b) {
  return a.parts.length === b.parts.length && extendsConversion(a, b);
}

/** Every part the item will have is listed: not still being converted on the PC. */
const finalParts = (m) => m.status !== 'converting';

/**
 * The last part the item will have has been listed: the manifest is complete, or it is still
 * "converting" but already lists `partsTotal` parts (the worker's last partial manifest).
 */
export function hasAllParts(m) {
  return m?.status !== 'converting' || (Number.isInteger(m.partsTotal) && m.parts.length >= m.partsTotal);
}

/**
 * Playback reached the end of the parts the open item had when it was opened (`current`).
 * `stored` is the manifest on the device now (sync may have brought a newer one).
 * @returns {'finished'|'more'|'wait'}  'more': the device already has the next part;
 *   'wait': the PC is still converting it; 'finished': that was the end of the book.
 */
export function endOfParts(current, stored) {
  const same = stored && extendsConversion(current, stored);
  if (same && stored.parts.length > current.parts.length) return 'more';
  if (hasAllParts(current) || (same && hasAllParts(stored))) return 'finished';
  return 'wait';
}

/**
 * The PC's status says it is past a part this device does not have yet (it updates the status
 * before the background upload lands, or a sync was missed): time for a library sync.
 * @param {import('./formats.js').WorkerStatus|null} status
 * @param {number} storedParts  parts of `status.current.item` on this device (0 when none)
 */
export function workerAhead(status, storedParts) {
  const c = status?.state === 'converting' ? status.current : null;
  if (!c?.item || !Number.isInteger(c.part)) return false;
  return storedParts < c.part - 1;
}

/**
 * One key per (status.updated, current item, current part): a sync for workerAhead runs at most
 * once per key, so a partial manifest that never arrives does not cause a full sync every poll.
 */
export function workerAheadKey(status) {
  const c = status?.current;
  return `${status?.updated ?? ''}\u0000${c?.item ?? ''}\u0000${c?.part ?? ''}`;
}

export const WAIT_POLL_MS = 30 * 1000;
export const WAIT_IDLE_POLL_MS = 5 * 60 * 1000;
const STATUS_STALE_MS = 3 * 60 * 1000;

/**
 * How long a player waiting for the next chapter waits before checking again: 30 s while the
 * PC is converting, 5 min when it is idle, failed, silent for over 3 minutes (off or asleep),
 * or there is no status at all.
 * @param {import('./formats.js').WorkerStatus|null} status
 * @param {Date} [now]
 */
export function waitPollMs(status, now = new Date()) {
  if (status?.state !== 'converting') return WAIT_IDLE_POLL_MS;
  const t = Date.parse(status.updated ?? '');
  if (Number.isNaN(t) || now.getTime() - t > STATUS_STALE_MS) return WAIT_IDLE_POLL_MS;
  return WAIT_POLL_MS;
}

/**
 * Download one item's timings, then its audio part by part (first part first, so playback
 * can start before the rest arrives). Already-stored pieces are skipped.
 * `opened: true` (only when the user opens the item) clears the `offloaded` flag that
 * "Remove downloads" set; other calls leave it, so a background fetch never undoes the removal.
 * @param {{onPart?: (ev:{id:string, part:number, kind:'timing'|'audio'}) => void,
 *   signal?: AbortSignal, opened?: boolean}} [opts]
 */
export function ensureMedia(source, store, id, opts = {}) {
  // One download per item at a time: opening an item while sync fetches it shares the work.
  if (inFlight.has(id) && opts.opened) {
    const joined = inFlight.get(id);
    return clearOffloaded(store, id).then(() => joined);
  }
  if (!inFlight.has(id)) {
    const ctl = new AbortController();
    const outer = opts.signal;
    // Stops at the next part boundary when the caller's signal aborts or cancelDownload(id) runs.
    const signal = {
      get aborted() {
        return ctl.signal.aborted || Boolean(outer?.aborted);
      },
      throwIfAborted() {
        if (ctl.signal.aborted) throw canceledError(id);
        outer?.throwIfAborted?.();
      },
    };
    const p = downloadMedia(source, store, id, { ...opts, signal }).finally(() => {
      inFlight.delete(id);
      controllers.delete(id);
    });
    inFlight.set(id, p);
    controllers.set(id, ctl);
  }
  return inFlight.get(id);
}

const inFlight = new Map();
const controllers = new Map();

function canceledError(id) {
  const e = new Error(`download of ${id} canceled`);
  e.name = 'AbortError';
  e.canceled = true;
  return e;
}

/**
 * Stop this item's download (if one runs) and wait until it has stopped, so nothing is stored
 * for it afterwards. Call before deleting an item's media or the item itself.
 */
export async function cancelDownload(id) {
  const p = inFlight.get(id);
  if (!p) return;
  controllers.get(id)?.abort();
  await p.catch(() => {});
}

/** True while this item's media is being downloaded (for "Downloading…" labels). */
export function isDownloading(id) {
  return inFlight.has(id);
}

/** The device ran out of storage. Downloads stop until space is freed. */
export function isQuotaError(e) {
  return e?.name === 'QuotaExceededError' || e?.code === 22;
}

const partFlight = new Map();

/**
 * Download one part's audio and store it. Concurrent callers (the background download and
 * the player asking for the part it needs now) share one fetch. A failed store write (e.g.
 * quota) does not lose the fetched audio: it comes back as `storeError` next to the blob, so
 * the player can still play it while a background download stops.
 * @returns {Promise<{blob: Blob, storeError: Error|null}>}
 */
export function fetchAudio(source, store, id, part) {
  const key = `${id}\u0000${part}`;
  if (!partFlight.has(key)) {
    const p = (async () => {
      const blob = await source.getAudio(id, part);
      let storeError = null;
      try {
        await store.putAudio(id, part, blob);
      } catch (e) {
        storeError = e;
      }
      return { blob, storeError };
    })().finally(() => partFlight.delete(key));
    partFlight.set(key, p);
  }
  return partFlight.get(key);
}

/** Downloads were removed from this device by hand; opening the item brings them back. */
async function clearOffloaded(store, id) {
  const item = await store.getItem(id);
  if (item?.offloaded) await store.putItem({ ...item, offloaded: false });
}

async function downloadMedia(source, store, id, { onPart, signal, opened = false } = {}) {
  const item = await store.getItem(id);
  if (!item) throw new Error(`unknown item ${id}`);
  const { manifest } = item;
  if (opened) await clearOffloaded(store, id);
  for (const p of manifest.parts) {
    signal?.throwIfAborted?.();
    if (!(await store.getTiming(id, p.index))) {
      await store.putTiming(id, p.index, await source.getTiming(id, p.index));
      onPart?.({ id, part: p.index, kind: 'timing' });
    }
  }
  for (const p of manifest.parts) {
    signal?.throwIfAborted?.();
    if (!(await store.hasAudio(id, p.index))) {
      const { storeError } = await fetchAudio(source, store, id, p.index);
      if (storeError) throw storeError;
      onPart?.({ id, part: p.index, kind: 'audio' });
    }
  }
  // Only mark complete if the item was not reconverted (or grown) while we were downloading,
  // and never while the PC is still converting it: more parts will come.
  const now = await store.getItem(id);
  if (now && finalParts(now.manifest) && sameConversion(now.manifest, manifest)) {
    await store.putItem({ ...now, complete: true });
  }
}

/**
 * Bring the on-device library up to date with the source.
 * New or changed manifests are stored first (so every item shows on the shelves at once),
 * then media is fetched item by item. Items finished more than 7 days ago are not
 * re-downloaded; they come back when opened (ensureMedia).
 * Running out of storage stops all media downloads for this run and sets `quotaExceeded`
 * (the caller should clean up and tell the user) instead of failing item after item.
 * Items whose progress entry says they were deleted everywhere (§2.4 "Removed items") are
 * deleted here (`removed`), unless the Library has a newer conversion of them (`revived`: the
 * caller writes their entry with `removed: null`). Items whose downloads were removed by hand
 * (`offloaded`) are not downloaded again until opened. A reconversion keeps the parts whose
 * hash did not change (keptParts). Voice versions are synced only with `voiceVersions` (default
 * config.js VOICE_VERSIONS); off, the listing's `versions` are ignored.
 * @returns {Promise<{added:string[], updated:string[], failed:{id:string, error:Error}[],
 *   quotaExceeded:boolean, removed:string[], revived:string[]}>}
 */
export function syncLibrary(source, store, opts = {}) {
  // One sync at a time; a second caller (launch + quick return to the app) joins the first.
  if (!running) running = doSync(source, store, opts).finally(() => (running = null));
  return running;
}

let running = null;

async function doSync(
  source,
  store,
  { progress = { items: {} }, now = new Date(), onChange, onPart, signal, voiceVersions = VOICE_VERSIONS } = {},
) {
  const result = { added: [], updated: [], failed: [], quotaExceeded: false, removed: [], revived: [] };
  const remote = await source.listItems();
  const entries = progress.items ?? {};
  const dropItem = async (id) => {
    await cancelDownload(id);
    await store.deleteItem(id);
    result.removed.push(id);
    onChange?.(id);
  };
  /**
   * Store a new or changed manifest for `key` (an item or a version): a reconversion keeps the
   * parts whose hash did not change, a converting item that grew keeps what it has.
   */
  const storeManifest = async (key, manifest, manifestUpdated, stored, extra = {}, { offloaded = false } = {}) => {
    if (stored && !extendsConversion(stored.manifest, manifest)) {
      const keep = keptParts(stored.manifest, manifest);
      if (keep.size && typeof store.deleteParts === 'function') {
        await store.deleteParts(key, stored.manifest.parts.map((p) => p.index).filter((k) => !keep.has(k)));
      } else {
        await store.deleteMedia(key);
      }
    }
    // Read again: "Remove downloads" may have flagged (and emptied) the item meanwhile.
    const latest = (await store.getItem(key)) ?? stored;
    const complete = Boolean(latest?.complete) && finalParts(manifest) && sameConversion(latest.manifest, manifest);
    await store.putItem({
      id: key,
      ...extra,
      manifest,
      manifestUpdated,
      addedAt: stored?.addedAt ?? now.toISOString(),
      complete,
      ...(latest?.offloaded || (!latest && offloaded) ? { offloaded: true } : {}),
    });
  };
  const canVersion = voiceVersions && typeof store.listVersions === 'function';
  for (const { id, manifestUpdated, versions } of remote) {
    signal?.throwIfAborted?.();
    let present = false;
    try {
      const stored = await store.getItem(id);
      // No timestamp from the source: fetch the manifest every time rather than never.
      const unchanged = Boolean(stored && manifestUpdated && stored.manifestUpdated === manifestUpdated);
      let manifest = null;
      if (entries[id]?.removed) {
        // Deleted everywhere by some device; only a newer conversion in the Library brings it back.
        manifest = unchanged ? stored.manifest : await source.getManifest(id);
        if (removedVerdict(entries[id], manifest) !== 'revive') {
          if (stored) await dropItem(id);
          continue;
        }
        result.revived.push(id);
      }
      present = true;
      if (unchanged) {
        // A cover that failed last time (offline, say) is tried again.
        if (await retryCover(source, store, stored)) onChange?.(id);
      } else {
        manifest ??= await source.getManifest(id);
        await storeManifest(id, manifest, manifestUpdated, stored);
        (stored ? result.updated : result.added).push(id);
        onChange?.(id);
        // The cover next, before any media, so the shelves fill in fast.
        if (await syncCover(source, store, id, manifest, manifestUpdated, stored)) onChange?.(id);
      }
    } catch (error) {
      result.failed.push({ id, error });
    }
    if (present && canVersion && Array.isArray(versions)) {
      await syncVersions(id, versions).catch((error) => result.failed.push({ id: mediaKey(id, 'voices'), error }));
    }
  }
  /**
   * The voice versions of one item against a successful listing (§2.1): new or changed manifests
   * are stored (a new one `offloaded` unless it is the chosen voice), versions no longer listed are
   * deleted on this device. Versions share the item's cover; none is fetched for them.
   */
  async function syncVersions(id, listed) {
    const stored = await store.listVersions(id);
    const diff = versionDiff(stored, listed);
    for (const variant of diff.drop) {
      const key = mediaKey(id, variant);
      await cancelDownload(key);
      await store.deleteItem(key);
      onChange?.(id);
    }
    for (const variant of diff.fetch) {
      const key = mediaKey(id, variant);
      try {
        const before = stored.find((v) => v.variant === variant);
        const manifest = await source.getManifest(key);
        const updated = listed.find((v) => v.variant === variant)?.manifestUpdated ?? '';
        await storeManifest(key, manifest, updated, before, { item: id, variant }, { offloaded: entries[id]?.variant !== variant });
        (before ? result.updated : result.added).push(key);
        onChange?.(id);
      } catch (error) {
        result.failed.push({ id: key, error });
      }
    }
  }
  // Removed everywhere and gone from the Library: delete what this device still has.
  try {
    const listed = new Set(remote.map((r) => r.id));
    for (const it of await store.listItems()) {
      if (!listed.has(it.id) && entries[it.id]?.removed) await dropItem(it.id);
    }
  } catch (error) {
    console.warn('removed items not cleaned up', error); // tried again on the next sync
  }
  for (const { id } of remote) {
    signal?.throwIfAborted?.();
    if (result.failed.some((f) => f.id === id)) continue;
    const item = await store.getItem(id);
    if (!item || item.complete || item.offloaded || isStale(progress.items?.[id], now)) continue;
    try {
      await ensureMedia(source, store, id, { onPart, signal });
      onChange?.(id);
    } catch (error) {
      if (error?.canceled) continue; // removed by the listener meanwhile
      if (signal?.aborted) throw error;
      if (isQuotaError(error)) {
        result.quotaExceeded = true;
        break; // every other item would fail the same way, re-downloading parts for nothing
      }
      result.failed.push({ id, error });
    }
  }
  // Voice versions this device chose or opened (the others stay `offloaded` until then).
  if (canVersion && !result.quotaExceeded) {
    const listedIds = new Set(remote.map((r) => r.id));
    let versions = [];
    try {
      versions = await store.listVersions();
    } catch (error) {
      console.warn('voice versions not read', error);
    }
    for (const v of versions) {
      signal?.throwIfAborted?.();
      if (!listedIds.has(v.item) || v.complete || v.offloaded || isStale(progress.items?.[v.item], now)) continue;
      if (result.failed.some((f) => f.id === v.id || f.id === v.item)) continue;
      try {
        await ensureMedia(source, store, v.id, { onPart, signal });
        onChange?.(v.item);
      } catch (error) {
        if (error?.canceled) continue;
        if (signal?.aborted) throw error;
        if (isQuotaError(error)) {
          result.quotaExceeded = true;
          break;
        }
        result.failed.push({ id: v.id, error });
      }
    }
  }
  return result;
}

// Covers the source does not have (404) for a given manifest version, so they are not asked
// for again on every sync of this session.
const coverMissing = new Set();
const coverKey = (id, updated) => `${id}\u0000${updated ?? ''}`;

/**
 * Bring the stored cover in line with a new or changed manifest: fetch it whenever the
 * manifest names one (the worker always calls it "cover.jpg", so a reconversion can replace
 * the image under the same name), drop it when the manifest no longer names one. A cover
 * never fails an item: errors are logged and the shelf shows the Endpaper fallback.
 * @returns {Promise<boolean>} true when the stored cover changed
 */
async function syncCover(source, store, id, manifest, manifestUpdated, previous) {
  if (typeof source.getCover !== 'function' || typeof store.putCover !== 'function') return false;
  const before = previous?.manifest?.cover ?? null;
  try {
    if (!manifest.cover) {
      if (!before) return false;
      await store.deleteCover(id);
      return true;
    }
    // A source without timestamps re-reads every manifest: same version, same name, stored.
    const sameVersion = previous && previous.manifestUpdated === manifestUpdated;
    if (sameVersion && before === manifest.cover && (await store.hasCover(id))) return false;
    if (coverMissing.has(coverKey(id, manifestUpdated))) return false;
    const blob = await source.getCover(id);
    if (!blob) return false;
    await store.putCover(id, blob);
    return true;
  } catch (e) {
    if (e?.status === 404) coverMissing.add(coverKey(id, manifestUpdated));
    console.warn(`cover of ${id} not stored`, e);
    return false;
  }
}

/** An unchanged item whose manifest names a cover that is not stored: fetch it now. */
async function retryCover(source, store, item) {
  if (!item.manifest?.cover || typeof store.hasCover !== 'function') return false;
  try {
    if (await store.hasCover(item.id)) return false;
  } catch {
    return false;
  }
  return syncCover(source, store, item.id, item.manifest, item.manifestUpdated, null);
}

function isStale(entry, now, days = 7) {
  if (!entry?.finishedAt) return false;
  const t = Date.parse(entry.finishedAt);
  return !Number.isNaN(t) && now.getTime() - t > days * DAY_MS;
}

/**
 * Free space: drop audio and timings of items finished more than `days` ago. The manifest
 * stays, so the item still shows and re-downloads when opened.
 * @returns {Promise<string[]>} the ids cleaned
 */
export async function cleanup(store, progress, now = new Date(), days = 7, { keep = [] } = {}) {
  const cleaned = [];
  const all = [...(await store.listItems())];
  // Voice versions (§2.1) go with their item: finished is finished in every voice.
  if (typeof store.listVersions === 'function') all.push(...(await store.listVersions()));
  for (const item of all) {
    if (keep.includes(item.id) || inFlight.has(item.id)) continue; // open or downloading now
    if (isStale(progress.items?.[item.item ?? item.id], now, days) && (item.complete || (await store.hasAudio(item.id, 1)))) {
      await store.deleteMedia(item.id);
      cleaned.push(item.id);
    }
  }
  return cleaned;
}

/**
 * Merge the source's progress file with this device's, and write it back when this device
 * has newer entries. `writeProgress` throws an error with `conflict: true` when the file
 * changed since it was read (Drive etag); the read-merge-write is then retried here.
 * @param {import('./progress.js').LocalProgress} local
 * @returns {Promise<import('./formats.js').ProgressFile>} the merged file
 */
export async function syncProgress(source, local, { attempts = 3 } = {}) {
  for (let k = 1; ; k++) {
    const { file: remote, etag } = await source.readProgress();
    const merged = local.merge(remote);
    if (newerIn(merged, remote).length === 0) return merged;
    try {
      await source.writeProgress(merged, etag);
      return merged;
    } catch (e) {
      // Another device wrote in between (etag mismatch): read, merge and try again.
      if (!e?.conflict || k >= attempts) throw e;
    }
  }
}

/**
 * Shelves (§2.5): merge every device's file with this device's copy, and write the result to
 * this device's own file when it adds something. `getLocal()` is read after the remote read,
 * so a change made meanwhile is part of the merge.
 * @param {{readShelves:() => Promise<import('./shelves.js').ShelvesFile>,
 *   writeShelves:(f:import('./shelves.js').ShelvesFile) => Promise<void>}} source
 * @param {() => import('./shelves.js').ShelvesFile} getLocal
 * @returns {Promise<import('./shelves.js').ShelvesFile>} the merged state
 */
export async function syncShelves(source, getLocal) {
  if (typeof source.readShelves !== 'function') return getLocal();
  const remote = await source.readShelves();
  const merged = mergeShelves(getLocal(), remote);
  if (hasNewer(merged, remote) && typeof source.writeShelves === 'function') await source.writeShelves(merged);
  return merged;
}

/**
 * Bookmarks (§2.8): like syncPronunciations, merge every device's file with this device's copy
 * and write this device's own file when the merge adds something to what was read.
 * @param {{readBookmarks:() => Promise<import('./bookmarks.js').BookmarksFile>,
 *   writeBookmarks:(f:import('./bookmarks.js').BookmarksFile) => Promise<void>}} source
 * @param {() => import('./bookmarks.js').BookmarksFile} getLocal
 * @returns {Promise<import('./bookmarks.js').BookmarksFile>} the merged state
 */
export async function syncBookmarks(source, getLocal) {
  if (typeof source.readBookmarks !== 'function') return getLocal();
  const remote = await source.readBookmarks();
  const merged = mergeBookmarks(getLocal(), remote);
  if (hasNewerBookmarks(merged, remote) && typeof source.writeBookmarks === 'function') await source.writeBookmarks(merged);
  return merged;
}

/**
 * Pronunciation fixes (§2.7): like syncShelves, merge every device's file with this device's
 * copy and write this device's own file when the merge adds something to what was read.
 * @param {{readPronunciations:() => Promise<import('./pronunciations.js').PronunciationsFile>,
 *   writePronunciations:(f:import('./pronunciations.js').PronunciationsFile) => Promise<void>}} source
 * @param {() => import('./pronunciations.js').PronunciationsFile} getLocal
 * @returns {Promise<import('./pronunciations.js').PronunciationsFile>} the merged state
 */
export async function syncPronunciations(source, getLocal) {
  if (typeof source.readPronunciations !== 'function') return getLocal();
  const remote = await source.readPronunciations();
  const merged = mergePronunciations(getLocal(), remote);
  if (hasNewerPronunciations(merged, remote) && typeof source.writePronunciations === 'function') {
    await source.writePronunciations(merged);
  }
  return merged;
}
