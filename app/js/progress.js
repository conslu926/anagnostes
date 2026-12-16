// Reading positions: merge rules (ARCHITECTURE §2.4) and the on-device copy. Lead-owned.

import { parseProgress } from './formats.js';

/** @typedef {import('./formats.js').ProgressFile} ProgressFile */
/** @typedef {import('./formats.js').ProgressEntry} ProgressEntry */

function time(entry) {
  const t = Date.parse(entry?.updated ?? '');
  return Number.isNaN(t) ? -Infinity : t;
}

/**
 * Per item, the newest `updated` wins; on a tie the local entry stays. Items are never
 * dropped by a merge. Inputs are not modified.
 * @param {ProgressFile} local
 * @param {ProgressFile} remote
 * @returns {ProgressFile}
 */
export function mergeProgress(local, remote) {
  const items = { ...(remote?.items ?? {}) };
  for (const [id, entry] of Object.entries(local?.items ?? {})) {
    if (!(id in items) || time(entry) >= time(items[id])) items[id] = entry;
  }
  return { version: 1, items };
}

/** Ids whose entry in `a` is newer than in `b` (or missing from `b`): what a write-back adds. */
export function newerIn(a, b) {
  return Object.keys(a?.items ?? {}).filter((id) => {
    const other = b?.items?.[id];
    return !other || time(a.items[id]) > time(other);
  });
}

/**
 * @param {{part:number, sentence:number, offset:number, speed:number, finishedAt?:string|null,
 *   variant?:string|null}} pos  `variant`: the voice version playing (§2.4); absent = main
 * @param {string} device
 * @param {Date} [now]
 * @returns {ProgressEntry}
 */
export function makeEntry(pos, device, now = new Date()) {
  return {
    part: pos.part,
    sentence: pos.sentence,
    offset: Math.round(pos.offset * 100) / 100,
    speed: Math.round(pos.speed * 20) / 20,
    finishedAt: pos.finishedAt ?? null,
    updated: now.toISOString(),
    device,
    ...(pos.variant ? { variant: pos.variant } : {}),
  };
}

/**
 * The entry a device writes when the listener chooses another voice version outside the player
 * (§2.4 "Chosen voice"): the same place by part and sentence, offset 0 (it belongs to the version
 * that was playing; opening the new one re-seeks by sentence), `updated` = now.
 * @param {ProgressEntry|undefined} entry
 * @param {string|null} variant  null = the main version
 * @param {string} device
 * @param {Date} [now]
 * @returns {ProgressEntry}
 */
export function chosenEntry(entry, variant, device, now = new Date()) {
  const prev = Date.parse(entry?.updated ?? '');
  const t = Math.max(now.getTime(), Number.isNaN(prev) ? 0 : prev + 1);
  const { variant: _old, ...rest } = entry ?? {};
  return {
    part: 1,
    sentence: 0,
    speed: 1,
    finishedAt: null,
    ...rest,
    offset: 0,
    updated: new Date(t).toISOString(),
    device,
    ...(variant ? { variant } : {}),
  };
}

/**
 * The tombstone a device writes when it deletes an item everywhere (§2.4 "Removed items"): the
 * entry it had (or a start position), with `removed` = when (Drive's clock if known) and
 * `updated` strictly newer than the entry it replaces, so the merge can never prefer that one.
 * @param {ProgressEntry|undefined} entry
 * @param {string} device
 * @param {Date} [removedAt]  when it was deleted (Drive's clock when known)
 * @param {Date} [now]        this device's clock
 * @returns {ProgressEntry}
 */
export function removedEntry(entry, device, removedAt = new Date(), now = new Date()) {
  const prev = Date.parse(entry?.updated ?? '');
  const upd = Math.max(now.getTime(), removedAt.getTime(), Number.isNaN(prev) ? 0 : prev + 1);
  return {
    part: entry?.part ?? 1,
    sentence: entry?.sentence ?? 0,
    offset: entry?.offset ?? 0,
    speed: entry?.speed ?? 1,
    finishedAt: entry?.finishedAt ?? null,
    updated: new Date(upd).toISOString(),
    device,
    removed: removedAt.toISOString(),
  };
}

/**
 * The entry a device writes when a newer conversion brings a removed item back: `removed: null`
 * with `updated` = now, the old position kept.
 * @param {ProgressEntry} entry
 * @param {string} device
 * @param {Date} [now]
 * @returns {ProgressEntry}
 */
export function revivedEntry(entry, device, now = new Date()) {
  return { ...entry, removed: null, updated: now.toISOString(), device };
}

/**
 * What to do with an item whose merged progress entry may say it was deleted everywhere (§2.4):
 * 'keep' (not removed), 'remove' (delete the local copy and hide it), or 'revive' (the manifest
 * in the Library was converted after the removal: the same file was added again, so it is
 * wanted; write `removed: null`). `manifest` is the one in the Library, or null when the Library
 * no longer has the item.
 * @param {ProgressEntry|undefined} entry
 * @param {{created:string, converted?:string|null}|null} manifest
 * @returns {'keep'|'remove'|'revive'}
 */
export function removedVerdict(entry, manifest) {
  if (!entry?.removed) return 'keep';
  const removed = Date.parse(entry.removed);
  if (!manifest || Number.isNaN(removed)) return 'remove';
  const made = Math.max(
    ...[manifest.converted, manifest.created].map((t) => Date.parse(t ?? '')).filter((t) => !Number.isNaN(t)),
  );
  return made > removed ? 'revive' : 'remove';
}

/**
 * Fraction of an item listened to, 0..1, for the library shelves.
 * @param {ProgressEntry|undefined} entry
 * @param {import('./formats.js').Manifest} manifest
 */
export function fractionDone(entry, manifest) {
  if (!entry) return 0;
  if (entry.finishedAt) return 1;
  const part = manifest.parts[entry.part - 1];
  if (!part || manifest.totalDuration <= 0) return 0;
  return Math.min(1, Math.max(0, (part.start + Math.min(entry.offset, part.duration)) / manifest.totalDuration));
}

const KEY = 'anagnostes.progress';

/**
 * The device's own progress file, kept in localStorage (small, synchronous, survives reloads).
 * `storage` is injectable for tests.
 */
export class LocalProgress {
  constructor(storage = globalThis.localStorage, key = KEY) {
    this.storage = storage;
    this.key = key;
  }

  /** @returns {ProgressFile} */
  read() {
    try {
      return parseProgress(this.storage?.getItem(this.key) ?? null);
    } catch {
      return { version: 1, items: {} };
    }
  }

  /** @param {ProgressFile} file */
  write(file) {
    try {
      this.storage?.setItem(this.key, JSON.stringify(file));
    } catch {
      // Storage full or blocked (private mode): positions just won't survive a reload.
    }
  }

  /** @returns {ProgressEntry|undefined} */
  get(id) {
    return this.read().items[id];
  }

  /** @param {ProgressEntry} entry */
  set(id, entry) {
    const file = this.read();
    file.items[id] = entry;
    this.write(file);
  }

  /** Merge a remote file in and keep the result locally. @returns {ProgressFile} */
  merge(remote) {
    const merged = mergeProgress(this.read(), remote);
    this.write(merged);
    return merged;
  }
}
