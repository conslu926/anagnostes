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
 * @param {{part:number, sentence:number, offset:number, speed:number, finishedAt?:string|null}} pos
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
  };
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
