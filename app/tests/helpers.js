// Shared fixtures for node --test. Not loaded by the app.
import { parseManifest, parseTiming } from '../js/formats.js';
import { Timeline } from '../js/timeline.js';

export function rawManifest(over = {}) {
  return {
    id: 'book-12345678',
    title: 'A Book',
    author: 'An Author',
    type: 'book',
    language: 'en',
    created: '2026-12-01T10:00:00Z',
    engine: 'expressive',
    voice: 'me',
    totalDuration: 150,
    parts: [
      { index: 1, title: 'One', audio: 'part-001.mp3', timing: 'part-001.json', duration: 100 },
      { index: 2, title: 'Two', audio: 'part-002.mp3', timing: 'part-002.json', duration: 50 },
    ],
    toc: [
      { title: 'Part I', level: 0, part: 1, sentence: 0 },
      { title: 'Chapter 1', level: 1, part: 1, sentence: 0 },
      { title: 'Section', level: 2, part: 1, sentence: 5 },
      { title: 'Chapter 2', level: 1, part: 2, sentence: 0 },
    ],
    ...over,
  };
}

/** n sentences of `len` seconds with a `gap` after each; one footnote after sentence 2. */
export function rawTiming(n, len = 8, gap = 2) {
  const blocks = [];
  for (let i = 0; i < n; i++) {
    const start = i * (len + gap);
    blocks.push({ type: 'sentence', i, text: `Sentence ${i}.`, start, end: start + len, paragraph: Math.floor(i / 3) });
    if (i === 2) blocks.push({ type: 'footnote', text: '1. A note.', paragraph: 0 });
  }
  return { blocks };
}

export function makeTimeline(over = {}) {
  const m = parseManifest(rawManifest(over));
  // part 1: 10 sentences at 0,10,...,90; part 2: 5 sentences at 0,10,...,40
  const timings = {};
  for (const p of m.parts) timings[p.index] = parseTiming(rawTiming(Math.floor(p.duration / 10)));
  return new Timeline(m, timings);
}

export const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/**
 * Enough of HTMLAudioElement for player.js, with the browser behaviours that matter:
 * setting `src` starts a load; `pause`/`play` events are queued tasks that a new load cancels;
 * a pending play() promise rejects with AbortError on pause() or a new load; a source whose
 * duration is 'error' (or unknown) fails with an `error` event. Durations by src.
 */
export class FakeAudio extends EventTarget {
  constructor(durations) {
    super();
    this.durations = durations;
    this._src = '';
    this._gen = 0;
    this._play = null;
    this.paused = true;
    this.ended = false;
    this.readyState = 0;
    this.networkState = 0;
    this.currentTime = 0;
    this.duration = NaN;
    this.playbackRate = 1;
    this.defaultPlaybackRate = 1;
    this.playCalls = 0;
    this.error = null;
    this.loop = false;
    this.fastSeeks = [];
  }
  get src() {
    return this._src;
  }
  set src(v) {
    this._src = v;
    this._load();
  }
  load() {
    this._load();
  }
  _fire(name) {
    this.dispatchEvent(new Event(name));
  }
  /** A queued media-element task: dropped if a new load starts first. */
  _queue(fn, ms = 0) {
    const gen = this._gen;
    setTimeout(() => {
      if (gen === this._gen) fn();
    }, ms);
  }
  _abortPlay() {
    if (!this._play) return;
    const e = new Error('The play() request was interrupted');
    e.name = 'AbortError';
    this._play.reject(e);
    this._play = null;
  }
  _load() {
    this._gen++;
    this._abortPlay();
    this.paused = true;
    this.ended = false;
    this.readyState = 0;
    this.currentTime = 0;
    this.duration = NaN;
    this.error = null;
    const src = this._src;
    if (!src) {
      this.networkState = 3;
      this._fire('emptied');
      return;
    }
    this.networkState = 2;
    this._queue(() => {
      const d = this.durations[src];
      if (typeof d !== 'number') {
        this.error = { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
        this.networkState = 3;
        this._fire('error');
        return;
      }
      this.readyState = 1;
      this.networkState = 1;
      this.duration = d;
      this._fire('loadedmetadata');
    }, 1);
  }
  play() {
    this.playCalls++;
    if (!this._src || this.error) {
      const e = new Error('no supported source');
      e.name = 'NotSupportedError';
      return Promise.reject(e);
    }
    this._abortPlay();
    this.paused = false;
    this.ended = false;
    this._queue(() => this._fire('play'));
    return new Promise((resolve, reject) => {
      const ticket = { resolve, reject };
      this._play = ticket;
      this._queue(() => {
        if (this._play === ticket) {
          this._play = null;
          resolve();
        }
      });
    });
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this._abortPlay();
    this._queue(() => this._fire('pause'));
  }
  removeAttribute(name) {
    if (name === 'src') this._src = '';
  }
  /** Reaching the end: one task that fires pause then ended (the HTML spec order). */
  finish() {
    this.currentTime = this.duration;
    this.paused = true;
    this.ended = true;
    this._fire('pause');
    this._fire('ended');
  }
  at(t) {
    this.currentTime = t;
    this._fire('timeupdate');
  }
  /** With `loop`, reaching the end seeks back to 0 (seeking, then timeupdate) and plays on. */
  wrap() {
    this.currentTime = 0;
    this._fire('seeking');
    this._fire('timeupdate');
  }
  fastSeek(t) {
    this.fastSeeks.push(t);
    this.currentTime = t;
  }
}

export class FakeMediaSession {
  constructor() {
    this.handlers = {};
    this.metadata = null;
    this.playbackState = 'none';
    this.positions = [];
  }
  setActionHandler(name, fn) {
    this.handlers[name] = fn;
  }
  setPositionState(s) {
    this.positions.push(s);
  }
}

export class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.map.set(k, String(v));
  }
  removeItem(k) {
    this.map.delete(k);
  }
}
