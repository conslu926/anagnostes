// One continuous timeline across an item's parts (ARCHITECTURE §4.1). Lead-owned, pure.
// Global seconds run from 0 to totalDuration; part boundaries come from manifest durations.

/** @typedef {import('./formats.js').Manifest} Manifest */
/** @typedef {import('./formats.js').Timing} Timing */

const EPS = 1e-6;

/** Index of the last element of sorted `arr` that is <= x, or -1. */
export function lastAtOrBefore(arr, x) {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= x + EPS) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export class Timeline {
  /**
   * @param {Manifest} manifest parsed by parseManifest
   * @param {Object<number,Timing>|Map<number,Timing>} [timings] by 1-based part index; more
   *   can be added later with setTiming.
   */
  constructor(manifest, timings = {}) {
    this.manifest = manifest;
    this.parts = manifest.parts;
    this.partStarts = this.parts.map((p) => p.start);
    this.totalDuration = manifest.totalDuration;
    /** @type {Map<number,Timing>} */
    this.timings = new Map();
    const entries = timings instanceof Map ? timings.entries() : Object.entries(timings);
    for (const [k, v] of entries) this.timings.set(Number(k), v);
    this._toc = null;
  }

  get partCount() {
    return this.parts.length;
  }

  setTiming(part, timing) {
    this.timings.set(part, timing);
    this._toc = null; // entry starts may become exact now
  }

  hasTiming(part) {
    return this.timings.has(part);
  }

  /** @returns {Timing|undefined} */
  timing(part) {
    return this.timings.get(part);
  }

  partDuration(part) {
    return this.parts[part - 1].duration;
  }

  /** Clamp a part number to the item. */
  clampPart(part) {
    return Math.min(Math.max(1, Math.trunc(part) || 1), this.parts.length);
  }

  toGlobal(part, offset) {
    const p = this.clampPart(part);
    const o = Math.min(Math.max(0, offset || 0), this.partDuration(p));
    return this.partStarts[p - 1] + o;
  }

  /** @returns {{part:number, offset:number}} The end of the item maps to the end of the last part. */
  fromGlobal(seconds) {
    const s = Math.min(Math.max(0, seconds || 0), this.totalDuration);
    let k = lastAtOrBefore(this.partStarts, s);
    if (k < 0) k = 0;
    // A zero-length part shares its start with the next one; skip past it.
    while (k < this.parts.length - 1 && this.partDuration(k + 1) <= EPS && s >= this.partStarts[k + 1]) k++;
    return { part: k + 1, offset: Math.min(s - this.partStarts[k], this.partDuration(k + 1)) };
  }

  sentenceCount(part) {
    return this.timings.get(part)?.sentences.length ?? 0;
  }

  /**
   * The sentence to highlight at `offset` in `part`: the last one that has started, so the
   * pause after a sentence keeps it lit. Before the first sentence, 0. -1 when the part's
   * timing is not loaded or has no sentences.
   */
  sentenceAt(part, offset) {
    const t = this.timings.get(part);
    if (!t || t.sentences.length === 0) return -1;
    return Math.max(0, lastAtOrBefore(t.starts, offset));
  }

  /** Start offset of sentence `i` in `part` (0 when the timing is not loaded). */
  sentencePosition(part, i) {
    const t = this.timings.get(part);
    if (!t || t.sentences.length === 0) return 0;
    const k = Math.min(Math.max(0, i), t.sentences.length - 1);
    return t.sentences[k].start;
  }

  /**
   * TOC entries with their global start, duration and a `finished(globalPos)` test. An entry
   * lasts until the next entry at the same or a higher level (so "Part I" spans its chapters).
   * Entries in parts whose timing is not loaded yet start at their part's start.
   */
  tocWithDurations() {
    if (this._toc) return this._toc;
    const toc = this.manifest.toc;
    const starts = toc.map((e) => this.toGlobal(e.part, this.sentencePosition(e.part, e.sentence)));
    const out = toc.map((e, k) => {
      let end = this.totalDuration;
      for (let j = k + 1; j < toc.length; j++) {
        if (toc[j].level <= e.level) {
          end = starts[j];
          break;
        }
      }
      const start = starts[k];
      const duration = Math.max(0, end - start);
      return {
        ...e,
        index: k,
        start,
        duration,
        finished: (pos) => pos >= start + duration - 0.25,
      };
    });
    this._toc = out;
    return out;
  }

  /** Index into tocWithDurations() of the deepest entry playing at `globalPos`, or -1. */
  tocIndexAt(globalPos) {
    const toc = this.tocWithDurations();
    let ans = -1;
    for (let k = 0; k < toc.length; k++) {
      if (toc[k].start <= globalPos + EPS) ans = k;
      else break;
    }
    return ans;
  }
}
