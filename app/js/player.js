// Multi-part audio engine (ARCHITECTURE §4.2). Lead-owned. The UI never touches the <audio>
// element; it calls these methods and listens for events.
//
// ONE <audio> element plays every part (main.js even reuses it across items). iOS lets script
// start playback without a tap only on an element that a tap has started before, and with the
// screen locked it will not start a different element at all, so an element-per-part design
// would stop the book at the first part boundary. The next part's URL is fetched ahead (a
// blob: URL, so its data is already on the device) and, at the boundary, the same element gets
// the new `src` and play() in the same task.
//
// Every part but the last (and but parts under 3 s) plays with `loop = true`: WebKit closes the
// page's audio session when an element reaches its natural end, and a locked iPhone does not
// let script reopen it, so the element must never "end" in the middle of a book. It wraps to 0
// instead; a backward jump from the second half of the part to its first seconds that we did
// not make is the end of the part. `ended` still advances too (the last part, very short
// parts, and browsers that ignore `loop`). If the next part cannot be loaded there, the
// position stays at the start of that next part (`_resume`), and play() retries it.
//
// Browser realities this code is written against: `pause`/`play` events are queued tasks and a
// new load cancels queued ones; a pending play() promise rejects with AbortError when the
// element is paused or reloaded; a failed source fires `error` once (possibly before anyone
// waits for it).
//
// Events (CustomEvent, data in `detail`):
//   position      {part, offset, sentence, global, duration}  ~every frame while visible
//   partchange    {part}
//   chapterchange {index, entry}   index into timeline.tocWithDurations(), -1 before the first
//   statechange   {playing}
//   ratechange    {rate}
//   seek          {part, offset, global}  a jump landed (not normal playback or a part change)
//   ended         {}
//   error         {error, part}    only for a part the listener actually needs, never a preload

export const MIN_RATE = 0.5;
export const MAX_RATE = 2;
export const SKIP_SECONDS = 15;
const RESTART_SENTENCE_AFTER = 1.5; // "previous sentence" restarts the current one after this
const RESTART_CHAPTER_AFTER = 3;
const PRELOAD_RETRY_MS = 15000; // after a failed preload, wait this long before trying again
const NETWORK_NO_SOURCE = 3;
// A loop wrap: a backward jump we did not make, from the second half of the part to its first
// WRAP_TO_START seconds. Every jump the Player makes sets _lastTime first, so the window can be
// this wide; a locked iPhone at 2x may see timeupdate only every few seconds of media time.
const WRAP_TO_START = 3;
// Shorter parts do not loop (the wrap could not be told from jitter); they end and `ended`
// advances, which only costs the background-session risk on a part this short.
const MIN_LOOP_PART = 3;
// The lock screen extrapolates from the last position state; refresh it this often anyway.
const POSITION_STATE_MS = 10000;

/**
 * Snap to the 0.05 grid inside [0.5, 2]. The speed control steps by 0.1, and the grid is finer
 * so the SPEC presets 0.75× and 1.25× play exactly.
 */
export function clampRate(r) {
  const x = Number.isFinite(r) ? r : 1;
  return Math.round(Math.min(MAX_RATE, Math.max(MIN_RATE, x)) * 20) / 20;
}

const isAbort = (e) => e?.name === 'AbortError';

let silentSrc = null;
/**
 * A short silent WAV as a data: URL, built once. Used by unlockAudio.
 * @returns {string}
 */
export function silentWav(seconds = 0.5, rate = 8000) {
  if (seconds === 0.5 && rate === 8000 && silentSrc) return silentSrc;
  const n = Math.round(seconds * rate);
  const bytes = new Uint8Array(44 + n * 2); // 16-bit mono PCM, all zero samples
  const v = new DataView(bytes.buffer);
  const ascii = (at, s) => [...s].forEach((c, i) => (bytes[at + i] = c.charCodeAt(0)));
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, 'data');
  v.setUint32(40, n * 2, true);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  const url = `data:audio/wav;base64,${btoa(s)}`;
  if (seconds === 0.5 && rate === 8000) silentSrc = url;
  return url;
}

/**
 * Call synchronously inside a tap handler, before any await, when playback will start only
 * after async work (the library's Continue card opens the item first). iOS remembers per
 * element that a tap started it and then lets script play it later, so this must be the
 * element the Player will use. An idle element plays a moment of silence (paused again as soon
 * as it starts); one that holds a paused source is started and paused in the same task.
 * @param {HTMLAudioElement|null|undefined} el
 */
export function unlockAudio(el) {
  if (!el || !el.paused) return; // playing: nothing to unlock
  let p;
  try {
    if (el.src) {
      p = el.play();
      el.pause();
    } else {
      const silent = silentWav();
      el.src = silent;
      p = el.play();
      p = p?.then?.(() => {
        if (el.src === silent && !el.paused) el.pause(); // the Player may own it by now
      });
    }
  } catch {
    return;
  }
  p?.catch?.(() => {}); // refused, or superseded by the real source: nothing to do
}

const seekOffset = (d) =>
  Number.isFinite(d?.seekOffset) && d.seekOffset > 0 ? d.seekOffset : SKIP_SECONDS;

export class Player extends EventTarget {
  /**
   * @param {object} o
   * @param {import('./timeline.js').Timeline} o.timeline  with every part's timing loaded
   * @param {(part:number) => string|Promise<string>} o.getAudioUrl  URL (usually a blob: URL)
   * @param {(url:string, part:number) => void} [o.releaseUrl]  called when a URL is no longer used
   * @param {{title:string, author?:string|null, artwork?:MediaImage[]}} [o.meta]  Media Session
   * @param {() => HTMLAudioElement} [o.createAudio]  called once; may return a shared element
   *   (its listeners are removed and its source cleared on destroy)
   * @param {MediaSession|null} [o.mediaSession]
   * @param {boolean} [o.trackButtons]  register previoustrack/nexttrack (= chapters). iOS then
   *   shows track buttons instead of the ±skip ones, so main.js passes false there.
   * @param {{type:string}|null} [o.audioSession]  navigator.audioSession (Safari 16.4+)
   * @param {Document|null} [o.doc]
   * @param {(cb:FrameRequestCallback) => number} [o.raf]
   * @param {() => number} [o.now]
   */
  constructor({
    timeline,
    getAudioUrl,
    releaseUrl,
    meta = { title: '' },
    createAudio = () => new Audio(),
    mediaSession = globalThis.navigator?.mediaSession ?? null,
    trackButtons = true,
    audioSession = globalThis.navigator?.audioSession ?? null,
    doc = globalThis.document ?? null,
    raf = globalThis.requestAnimationFrame?.bind(globalThis),
    now = () => Date.now(),
  }) {
    super();
    this.timeline = timeline;
    this._getAudioUrl = getAudioUrl;
    this._releaseUrl = releaseUrl;
    this._meta = meta;
    this._ms = mediaSession;
    this._doc = doc;
    this._raf = raf;
    this._now = now;
    this._rafId = null;
    this._rate = 1;
    this._playing = false; // what the listener wants, not what the element is doing
    this._part = 0; // part whose source the element holds (0 = none / failed)
    this._loading = null; // {part, promise} of the source being fetched for the element
    this._pending = null; // {part, offset} of a seek still in progress
    // {part, offset} where a part change that could not load its part should resume: the
    // element still holds the part just heard (at its start), which is not where we are.
    this._resume = null;
    this._advancing = false;
    this._token = 0; // latest seek wins
    this._urls = new Map(); // part -> Promise<string>
    this._ready = new Map(); // part -> resolved URL, for the synchronous part change
    this._failedAt = new Map(); // part -> time of the last failed load
    this._lastTime = 0; // element time at the last tick or seek (to recognise a loop wrap)
    this._positionAt = -Infinity; // when the position state was last sent
    this._last = { part: 0, sentence: -2, global: -1, toc: -2, meta: '' };
    this._destroyed = false;
    this._listeners = [];
    // Silence-switch-proof, background-capable audio (Safari 16.4+). Media elements mostly get
    // this already; it matters when the page also holds other audio.
    try {
      if (audioSession && audioSession.type !== 'playback') audioSession.type = 'playback';
    } catch {
      /* read-only or unsupported */
    }
    this.el = createAudio();
    if (!this.el.paused) this.el.pause(); // e.g. unlockAudio's silence, or a previous item
    this.el.loop = false;
    this._wire();
    this._onVisibility = () => this._loop();
    this._doc?.addEventListener?.('visibilitychange', this._onVisibility);
    this._actions = this._makeActions(trackButtons);
    this._registerActions();
    this._updateMetadata(null);
  }

  // ---- state ----------------------------------------------------------------------------------
  get current() {
    return this.el;
  }
  get part() {
    this._catchWrap();
    return this._pending?.part ?? this._resume?.part ?? this._part;
  }
  get offset() {
    this._catchWrap();
    if (this._pending) return this._pending.offset;
    if (this._resume) return this._resume.offset;
    return this.el.currentTime || 0;
  }
  get global() {
    return this.part ? this.timeline.toGlobal(this.part, this.offset) : 0;
  }
  get sentence() {
    return this.part ? this.timeline.sentenceAt(this.part, this.offset) : -1;
  }
  get playing() {
    return this._playing;
  }
  get rate() {
    return this._rate;
  }
  get duration() {
    return this.timeline.totalDuration;
  }

  // ---- lifecycle ------------------------------------------------------------------------------
  /** Load a starting position without playing. */
  async open({ part = 1, offset = 0, rate = 1 } = {}) {
    this.setRate(rate);
    await this.seek(part, offset);
  }

  destroy() {
    this._destroyed = true;
    this._playing = false;
    this._token++;
    if (this._rafId !== null) globalThis.cancelAnimationFrame?.(this._rafId);
    const el = this.el;
    for (const [type, fn] of this._listeners) el.removeEventListener(type, fn);
    this._listeners = [];
    if (!el.paused) el.pause();
    el.loop = false;
    el.removeAttribute?.('src');
    try {
      el.load?.(); // drops the old source and any queued events (the element may be reused)
    } catch {
      /* ignore */
    }
    this._doc?.removeEventListener?.('visibilitychange', this._onVisibility);
    const ms = this._ms;
    if (ms) {
      for (const a of ACTIONS) {
        try {
          ms.setActionHandler(a, null);
        } catch {
          /* unsupported action */
        }
      }
      try {
        ms.metadata = null;
        ms.playbackState = 'none';
        ms.setPositionState?.();
      } catch {
        /* ignore */
      }
    }
    for (const part of [...this._urls.keys()]) this._dropUrl(part);
  }

  // ---- transport ------------------------------------------------------------------------------
  async play() {
    if (this._destroyed) return;
    if (!this._pending && this._resume) {
      // A part change failed to load the next part: try it again, not the part just heard.
      const { part, offset } = this._resume;
      this._playing = true;
      this._emitState();
      return this.seek(part, offset);
    }
    if (!this._pending && !this._part) {
      // Nothing loaded (never opened, or the part failed): reload where we were.
      const part = this._last.part || 1;
      this._playing = true;
      this._emitState();
      return this.seek(part, this._last.part ? this.timeline.fromGlobal(this._last.global).offset : 0);
    }
    this._playing = true;
    this._emitState();
    this._loop();
    if (this._pending) return; // the seek in progress starts playback when it lands
    const token = this._token;
    try {
      await this.el.play();
    } catch (error) {
      if (isAbort(error) || token !== this._token) return; // superseded by a seek or pause
      this._fail(error, this.part); // autoplay refused (no user gesture yet) or a bad source
    }
  }

  pause() {
    this._playing = false;
    if (!this.el.paused) this.el.pause();
    this._emitState();
    this._tick(true);
  }

  toggle() {
    return this._playing ? this.pause() : this.play();
  }

  setRate(r) {
    this._rate = clampRate(r);
    this._applyRate(this.el);
    this._emit('ratechange', { rate: this._rate });
    this._updatePositionState();
  }

  // ---- seeking --------------------------------------------------------------------------------
  /**
   * Jump to `offset` seconds into `part`. Keeps playing if it was playing.
   * `fast` (lock-screen scrubbing) uses fastSeek where the element has it.
   */
  async seek(part, offset = 0, { fast = false } = {}) {
    if (this._destroyed) return;
    const tl = this.timeline;
    const p = tl.clampPart(part);
    const o = Math.min(Math.max(0, offset || 0), tl.partDuration(p));
    const token = ++this._token;
    const before = this._part;
    const el = this.el;
    this._resume = null; // a new destination replaces any failed part change
    this._pending = { part: p, offset: o };
    if (this._part !== p) {
      if (!el.paused) el.pause();
      const error = await this._load(p);
      if (token !== this._token || this._destroyed) return;
      if (error) {
        this._fail(error, p);
        return;
      }
    }
    await this._whenReady(el);
    if (token !== this._token || this._destroyed) return;
    if (this._part !== p || el.error) {
      this._fail(el.error ?? new Error(`part ${p} could not be loaded`), p);
      return;
    }
    this._applyRate(el);
    this._lastTime = o; // so our own jump is never taken for a loop wrap
    try {
      if (fast && typeof el.fastSeek === 'function') el.fastSeek(o);
      else el.currentTime = o;
    } catch {
      /* not seekable yet; stays at 0 */
    }
    this._pending = null;
    if (p !== before) this._emit('partchange', { part: p });
    this._emit('seek', { part: p, offset: o, global: tl.toGlobal(p, o) });
    if (this._playing) {
      this._loop();
      try {
        await el.play();
      } catch (error) {
        if (!isAbort(error) && token === this._token) this._fail(error, p);
      }
    }
    if (token !== this._token) return;
    this._tick(true);
    this._updatePositionState();
    this._preloadNext();
  }

  seekGlobal(seconds, opts) {
    const { part, offset } = this.timeline.fromGlobal(seconds);
    return this.seek(part, offset, opts);
  }

  seekSentence(part, i) {
    return this.seek(part, this.timeline.sentencePosition(part, i));
  }

  /** Move by `delta` seconds of audio (negative = back), across parts. */
  skip(delta) {
    return this.seekGlobal(this.global + delta);
  }

  nextSentence() {
    const tl = this.timeline;
    const part = this.part;
    const i = tl.sentenceAt(part, this.offset);
    if (i >= 0 && i + 1 < tl.sentenceCount(part)) return this.seekSentence(part, i + 1);
    if (part < tl.partCount) return this.seek(part + 1, 0);
    return Promise.resolve();
  }

  prevSentence() {
    const tl = this.timeline;
    const part = this.part;
    const i = tl.sentenceAt(part, this.offset);
    if (i < 0) return this.seek(part, 0);
    const into = this.offset - tl.sentencePosition(part, i);
    if (into > RESTART_SENTENCE_AFTER * this._rate) return this.seekSentence(part, i);
    if (i > 0) return this.seekSentence(part, i - 1);
    if (part > 1) {
      const n = tl.sentenceCount(part - 1);
      return n > 0 ? this.seekSentence(part - 1, n - 1) : this.seek(part - 1, 0);
    }
    return this.seek(1, 0);
  }

  /** Next TOC entry, or the next part when the item has no TOC. */
  nextChapter() {
    const tl = this.timeline;
    const toc = tl.tocWithDurations();
    const g = this.global;
    if (toc.length === 0) {
      return this.part < tl.partCount ? this.seek(this.part + 1, 0) : Promise.resolve();
    }
    const next = toc.find((e) => e.start > g + 0.5);
    return next ? this.seekGlobal(next.start) : Promise.resolve();
  }

  /** Start of this chapter, or the previous one when already near its start. */
  prevChapter() {
    const tl = this.timeline;
    const toc = tl.tocWithDurations();
    const g = this.global;
    if (toc.length === 0) {
      if (this.offset > RESTART_CHAPTER_AFTER || this.part === 1) return this.seek(this.part, 0);
      return this.seek(this.part - 1, 0);
    }
    const k = tl.tocIndexAt(g);
    if (k < 0) return this.seekGlobal(0);
    const here = toc[k].start;
    if (g - here > RESTART_CHAPTER_AFTER) return this.seekGlobal(here);
    const prev = [...toc].reverse().find((e) => e.start < here - 0.01);
    return this.seekGlobal(prev ? prev.start : 0);
  }

  // ---- internals ------------------------------------------------------------------------------
  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  _emitState() {
    if (this._ms) this._ms.playbackState = this._playing ? 'playing' : 'paused';
    this._emit('statechange', { playing: this._playing });
    this._updatePositionState();
  }

  /** Playback of `part` cannot continue: stop and tell the listener. */
  _fail(error, part) {
    this._pending = null;
    if (this._playing) {
      this._playing = false;
      this._emitState();
    }
    this._emit('error', { error, part });
  }

  _url(part) {
    if (!this._urls.has(part)) {
      const p = Promise.resolve().then(() => this._getAudioUrl(part));
      p.then(
        (url) => {
          if (this._urls.get(part) === p) this._ready.set(part, url);
        },
        () => {
          if (this._urls.get(part) === p) this._urls.delete(part); // allow a retry
        },
      );
      this._urls.set(part, p);
    }
    return this._urls.get(part);
  }

  _dropUrl(part) {
    const p = this._urls.get(part);
    if (!p) return;
    this._urls.delete(part);
    this._ready.delete(part);
    p.then(
      (url) => this._releaseUrl?.(url, part),
      () => {},
    );
  }

  /** Release URLs of parts the element neither holds, nor is about to hold, nor plays next. */
  _gcUrls() {
    const keep = new Set([this._part, this._loading?.part, this._pending?.part]);
    if (this._part) keep.add(this._part + 1);
    for (const part of [...this._urls.keys()]) if (!keep.has(part)) this._dropUrl(part);
  }

  /**
   * Give the element the source of `part`. Resolves to an Error when its URL could not be had,
   * else null (also when a later load superseded this one; that seek reports for itself).
   * @returns {Promise<Error|null>}
   */
  _load(part) {
    if (this._loading?.part === part) return this._loading.promise;
    const loading = { part, promise: null };
    loading.promise = (async () => {
      let url;
      try {
        url = await this._url(part);
      } catch (error) {
        this._failedAt.set(part, this._now());
        return error ?? new Error(`part ${part} could not be loaded`);
      } finally {
        if (this._loading === loading) this._loading = null;
      }
      if (this._destroyed || this._pending?.part !== part) return null; // superseded
      this._setSource(part, url);
      return null;
    })();
    this._loading = loading;
    return loading.promise;
  }

  _setSource(part, url) {
    const el = this.el;
    this._part = part;
    this._failedAt.delete(part);
    // Never let a part before the last reach its natural end (see the header comment).
    const tl = this.timeline;
    el.loop = part < tl.partCount && tl.partDuration(part) >= MIN_LOOP_PART;
    el.src = url; // starts the load; an extra load() would restart it
    this._applyRate(el);
    this._lastTime = 0;
    this._gcUrls();
  }

  /** Fetch the next part's URL ahead, so the part change needs no await. */
  _preloadNext() {
    const part = this._part;
    if (!part || this._pending || this._destroyed || part >= this.timeline.partCount) return;
    const next = part + 1;
    if (this._urls.has(next)) return;
    const failed = this._failedAt.get(next);
    if (failed !== undefined && this._now() - failed < PRELOAD_RETRY_MS) return;
    this._url(next).then(
      () => this._gcUrls(), // the listener may have jumped elsewhere meanwhile
      () => this._failedAt.set(next, this._now()),
    );
  }

  /** Resolves once metadata is in, or the load has failed or was never started. */
  _whenReady(el) {
    const settled = () =>
      el.readyState >= 1 || !el.src || el.error || el.networkState === NETWORK_NO_SOURCE;
    if (settled()) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        el.removeEventListener('loadedmetadata', done);
        el.removeEventListener('error', done);
        el.removeEventListener('emptied', check);
        resolve();
      };
      const check = () => settled() && done();
      el.addEventListener('loadedmetadata', done);
      el.addEventListener('error', done);
      el.addEventListener('emptied', check);
    });
  }

  _applyRate(el) {
    el.defaultPlaybackRate = this._rate;
    el.playbackRate = this._rate;
    // Natural pitch at every speed; the prefixed names cover older Safari and Firefox.
    el.preservesPitch = true;
    el.webkitPreservesPitch = true;
    el.mozPreservesPitch = true;
  }

  _on(type, fn) {
    this.el.addEventListener(type, fn);
    this._listeners.push([type, fn]);
  }

  _wire() {
    const el = this.el;
    el.preload = 'auto';
    this._on('timeupdate', () => this._tick());
    this._on('seeking', () => this._catchWrap());
    this._on('ended', () => {
      if (this._part && !this._pending) this._advance();
    });
    this._on('pause', () => {
      // Our own pauses, the pause queued before `ended`, a pause that a later play() already
      // undid, or one during a seek: none of these is the listener pausing.
      if (!this._part || el.ended || !el.paused || this._pending || !this._playing) return;
      // Paused from outside: a phone call, headphones removed, the OS.
      this._playing = false;
      this._emitState();
      this._tick(true);
    });
    this._on('play', () => {
      if (this._part && !el.paused && !this._playing && !this._pending) {
        this._playing = true; // started from outside (e.g. the OS)
        this._emitState();
        this._loop();
      }
    });
    this._on('playing', () => {
      // iOS may ignore handlers registered before the element became "Now Playing", and older
      // iOS drops a playbackRate set while a new source had no data yet.
      this._applyRate(el);
      this._registerActions();
      this._updatePositionState();
    });
    this._on('error', () => {
      const part = this._part;
      if (!part) return;
      this._part = 0;
      this._failedAt.set(part, this._now());
      this._dropUrl(part);
      // A pending seek reports it itself.
      if (!this._pending) this._fail(el.error, part);
    });
  }

  /**
   * The element looped back to the start of its part without us asking. Every jump the Player
   * makes (seek, part change) sets _lastTime first, so a backward jump we did not make, from
   * the second half of the part to its first seconds, can only be the loop.
   */
  _wrapped() {
    const el = this.el;
    if (!el.loop || !this._part || this._pending || this._resume || this._destroyed) return false;
    const to = el.currentTime || 0;
    const from = this._lastTime;
    const end =
      Number.isFinite(el.duration) && el.duration > 0
        ? el.duration
        : this.timeline.partDuration(this._part);
    const jump = Math.min(1, end / 2);
    return from >= end / 2 && to < Math.min(WRAP_TO_START, end / 2) && from - to > jump;
  }

  /** Act on a wrap before anyone reads the position (e.g. a save on visibilitychange). */
  _catchWrap() {
    if (this._advancing || !this._wrapped()) return;
    this._advancing = true;
    try {
      this._advance();
    } finally {
      this._advancing = false;
    }
  }

  /**
   * The current part finished (it wrapped or ended): start the next one on the same element
   * in this same task when its URL is ready, which is what a locked iPhone allows.
   */
  _advance() {
    const tl = this.timeline;
    const part = this._part;
    if (!part || this._pending) return;
    const el = this.el;
    if (part >= tl.partCount) {
      this._playing = false;
      this._tick(true);
      this._emitState();
      this._emit('ended', {});
      return;
    }
    const next = part + 1;
    const url = this._ready.get(next);
    if (!url) {
      // Not fetched yet (storage slow, or it failed): load it, then continue. Should that
      // fail, the position is the start of the next part, not the start of the one just heard.
      this.seek(next, 0);
      this._resume = { part: next, offset: 0 };
      return;
    }
    // Pause first (a pause keeps the audio session; it has already wrapped to 0 anyway).
    if (!el.paused) el.pause();
    this._setSource(next, url);
    const token = this._token;
    if (this._playing) {
      el.play()?.catch?.((error) => {
        if (!isAbort(error) && token === this._token) this._fail(error, next);
      });
    }
    this._emit('partchange', { part: next });
    this._tick(true);
    this._updatePositionState();
    this._preloadNext();
  }

  _loop() {
    if (this._rafId !== null || !this._raf || !this._playing) return;
    if (this._doc && this._doc.visibilityState === 'hidden') return; // timeupdate drives it
    const step = () => {
      this._rafId = null;
      this._tick();
      if (this._playing && !this._destroyed && this._doc?.visibilityState !== 'hidden') {
        this._rafId = this._raf(step);
      }
    };
    this._rafId = this._raf(step);
  }

  _tick(force = false) {
    if (this._destroyed) return;
    if (this._wrapped()) {
      this._catchWrap(); // ticks for the new part itself
      return;
    }
    const part = this.part;
    if (!part) return;
    const tl = this.timeline;
    const offset = this.offset;
    if (!this._pending && !this._resume) this._lastTime = offset;
    const sentence = tl.sentenceAt(part, offset);
    const global = tl.toGlobal(part, offset);
    const last = this._last;
    if (
      force ||
      sentence !== last.sentence ||
      part !== last.part ||
      Math.abs(global - last.global) >= 0.25
    ) {
      last.part = part;
      last.sentence = sentence;
      last.global = global;
      this._emit('position', { part, offset, sentence, global, duration: tl.totalDuration });
    }
    const toc = tl.tocIndexAt(global);
    const entry = toc >= 0 ? tl.tocWithDurations()[toc] : null;
    if (toc !== last.toc) {
      last.toc = toc;
      this._emit('chapterchange', { index: toc, entry });
    }
    // Lock-screen "album" = the chapter, or the part title when there is no TOC.
    const metaKey = toc >= 0 ? `t${toc}` : `p${part}`;
    if (metaKey !== last.meta) {
      last.meta = metaKey;
      this._updateMetadata(entry);
    }
    if (this._playing && this._now() - this._positionAt >= POSITION_STATE_MS) {
      this._updatePositionState();
    }
    this._preloadNext();
  }

  // ---- Media Session --------------------------------------------------------------------------
  _makeActions(trackButtons) {
    return {
      play: () => this.play(),
      pause: () => this.pause(),
      stop: () => this.pause(),
      seekbackward: (d) => this.skip(-seekOffset(d)),
      seekforward: (d) => this.skip(seekOffset(d)),
      seekto: (d) =>
        Number.isFinite(d?.seekTime)
          ? this.seekGlobal(d.seekTime, { fast: Boolean(d.fastSeek) })
          : undefined,
      // With these set iOS swaps the ±skip buttons for track buttons; chapters are in the app.
      previoustrack: trackButtons ? () => this.prevChapter() : null,
      nexttrack: trackButtons ? () => this.nextChapter() : null,
    };
  }

  _registerActions() {
    const ms = this._ms;
    if (!ms || this._destroyed) return;
    for (const [action, fn] of Object.entries(this._actions)) {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        /* action not supported by this browser */
      }
    }
  }

  _updateMetadata(entry) {
    const ms = this._ms;
    if (!ms || typeof globalThis.MediaMetadata !== 'function') return;
    try {
      ms.metadata = new globalThis.MediaMetadata({
        title: this._meta.title ?? '',
        artist: this._meta.author ?? '',
        album: entry?.title ?? this.timeline.parts[(this.part || 1) - 1]?.title ?? '',
        artwork: this._meta.artwork ?? [],
      });
    } catch {
      /* ignore */
    }
  }

  /** The whole item as one track: global position over total duration. */
  _updatePositionState() {
    const ms = this._ms;
    if (typeof ms?.setPositionState !== 'function' || !this.part || this._destroyed) return;
    const duration = this.timeline.totalDuration;
    const playbackRate = this._rate;
    const position = this.global;
    if (!(Number.isFinite(duration) && duration > 0)) return;
    if (!(Number.isFinite(playbackRate) && playbackRate > 0) || !Number.isFinite(position)) return;
    this._positionAt = this._now();
    try {
      ms.setPositionState({
        duration,
        playbackRate,
        position: Math.min(Math.max(0, position), duration),
      });
    } catch {
      /* older iOS throws on some states; the next update fixes it */
    }
  }
}

const ACTIONS = [
  'play',
  'pause',
  'stop',
  'seekbackward',
  'seekforward',
  'previoustrack',
  'nexttrack',
  'seekto',
];
