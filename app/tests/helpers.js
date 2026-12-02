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

export function makeTimeline() {
  const m = parseManifest(rawManifest());
  // part 1: 10 sentences at 0,10,...,90; part 2: 5 sentences at 0,10,...,40
  return new Timeline(m, { 1: parseTiming(rawTiming(10)), 2: parseTiming(rawTiming(5)) });
}

export const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** Enough of HTMLAudioElement for player.js. Durations by src. */
export class FakeAudio extends EventTarget {
  constructor(durations) {
    super();
    this.durations = durations;
    this.src = '';
    this.paused = true;
    this.ended = false;
    this.readyState = 0;
    this.currentTime = 0;
    this.duration = NaN;
    this.playbackRate = 1;
    this.defaultPlaybackRate = 1;
    this.playCalls = 0;
    this.error = null;
  }
  load() {
    this.readyState = 0;
    this.ended = false;
    this.currentTime = 0;
    const src = this.src;
    setTimeout(() => {
      if (this.src !== src) return;
      this.readyState = 1;
      this.duration = this.durations[src] ?? NaN;
      this.dispatchEvent(new Event('loadedmetadata'));
    }, 1);
  }
  play() {
    this.playCalls++;
    this.paused = false;
    this.ended = false;
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
  removeAttribute(name) {
    if (name === 'src') this.src = '';
  }
  /** Simulate reaching the end: pause fires before ended, as in the HTML spec. */
  finish() {
    this.currentTime = this.duration;
    this.paused = true;
    this.ended = true;
    this.dispatchEvent(new Event('pause'));
    this.dispatchEvent(new Event('ended'));
  }
  at(t) {
    this.currentTime = t;
    this.dispatchEvent(new Event('timeupdate'));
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
