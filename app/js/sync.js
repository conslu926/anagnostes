// Library and progress sync (ARCHITECTURE §5). Lead-owned. Works with any LibrarySource
// (LocalFolderSource now, DriveSource in Step 5) and the Store from store.js. Covers
// (manifest.cover) are fetched right after their manifest, before any media.

import { newerIn } from './progress.js';

/** @typedef {import('./formats.js').Manifest} Manifest */

const DAY_MS = 24 * 3600 * 1000;

/** A stored copy is out of date when the conversion changed (other voice, other parts). */
function sameConversion(a, b) {
  return (
    a.converted === b.converted &&
    a.created === b.created &&
    a.parts.length === b.parts.length &&
    a.parts.every((p, k) => p.audio === b.parts[k].audio && p.duration === b.parts[k].duration)
  );
}

/**
 * Download one item's timings, then its audio part by part (first part first, so playback
 * can start before the rest arrives). Already-stored pieces are skipped.
 * @param {(ev:{id:string, part:number, kind:'timing'|'audio'}) => void} [onPart]
 */
export function ensureMedia(source, store, id, opts = {}) {
  // One download per item at a time: opening an item while sync fetches it shares the work.
  if (!inFlight.has(id)) {
    const p = downloadMedia(source, store, id, opts).finally(() => inFlight.delete(id));
    inFlight.set(id, p);
  }
  return inFlight.get(id);
}

const inFlight = new Map();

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

async function downloadMedia(source, store, id, { onPart, signal } = {}) {
  const item = await store.getItem(id);
  if (!item) throw new Error(`unknown item ${id}`);
  const { manifest } = item;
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
  // Only mark complete if the item was not reconverted while we were downloading.
  const now = await store.getItem(id);
  if (now && sameConversion(now.manifest, manifest)) await store.putItem({ ...now, complete: true });
}

/**
 * Bring the on-device library up to date with the source.
 * New or changed manifests are stored first (so every item shows on the shelves at once),
 * then media is fetched item by item. Items finished more than 7 days ago are not
 * re-downloaded; they come back when opened (ensureMedia).
 * Running out of storage stops all media downloads for this run and sets `quotaExceeded`
 * (the caller should clean up and tell the user) instead of failing item after item.
 * @returns {Promise<{added:string[], updated:string[], failed:{id:string, error:Error}[],
 *   quotaExceeded:boolean}>}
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
  { progress = { items: {} }, now = new Date(), onChange, onPart, signal } = {},
) {
  const result = { added: [], updated: [], failed: [], quotaExceeded: false };
  const remote = await source.listItems();
  for (const { id, manifestUpdated } of remote) {
    signal?.throwIfAborted?.();
    try {
      const stored = await store.getItem(id);
      // No timestamp from the source: fetch the manifest every time rather than never.
      if (stored && manifestUpdated && stored.manifestUpdated === manifestUpdated) {
        // A cover that failed last time (offline, say) is tried again.
        if (await retryCover(source, store, stored)) onChange?.(id);
        continue;
      }
      const manifest = await source.getManifest(id);
      if (stored && !sameConversion(stored.manifest, manifest)) {
        await store.deleteMedia(id);
      }
      const complete = Boolean(stored?.complete) && sameConversion(stored.manifest, manifest);
      await store.putItem({
        id,
        manifest,
        manifestUpdated,
        addedAt: stored?.addedAt ?? now.toISOString(),
        complete,
      });
      (stored ? result.updated : result.added).push(id);
      onChange?.(id);
      // The cover next, before any media, so the shelves fill in fast.
      if (await syncCover(source, store, id, manifest, manifestUpdated, stored)) onChange?.(id);
    } catch (error) {
      result.failed.push({ id, error });
    }
  }
  for (const { id } of remote) {
    signal?.throwIfAborted?.();
    if (result.failed.some((f) => f.id === id)) continue;
    const item = await store.getItem(id);
    if (!item || item.complete || isStale(progress.items?.[id], now)) continue;
    try {
      await ensureMedia(source, store, id, { onPart, signal });
      onChange?.(id);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (isQuotaError(error)) {
        result.quotaExceeded = true;
        break; // every other item would fail the same way, re-downloading parts for nothing
      }
      result.failed.push({ id, error });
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
  for (const item of await store.listItems()) {
    if (keep.includes(item.id) || inFlight.has(item.id)) continue; // open or downloading now
    if (isStale(progress.items?.[item.id], now, days) && (item.complete || (await store.hasAudio(item.id, 1)))) {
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
