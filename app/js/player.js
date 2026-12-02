// Multi-part audio engine (ARCHITECTURE §4.2). Lead-owned. The UI never touches the <audio>
// elements; it calls these methods and listens for events.
//
// Two elements: the current part plays on one while the next part is loaded on the other as
// soon as the current one starts (blob URLs are cheap, and a locked iPhone may throttle the
// timers a later preload would need). On `ended` the elements swap and play() is called in the
// same task, which is what keeps iOS's media session alive with the screen locked.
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
//   seek          {part, offset, global}  a jump landed (not normal playback or a part swap)
//   ended         {}
//   error         {error, part}    only for a part the listener actually needs, never a preload

export const MIN_RATE = 0.5;
export const MAX_RATE = 2;
export const SKIP_SECONDS = 15;
const RESTART_SENTENCE_AFTER = 1.5; // "previous sentence" restarts the current one after this
const RESTART_CHAPTER_AFTER = 3;
const PRELOAD_RETRY_MS = 15000; // after a failed preload, wait this long before trying again
const NETWORK_NO_SOURCE = 3;

/**
 * Snap to the 0.05 grid inside [0.5, 2]. The speed control steps by 0.1, and the grid is finer
 * so the SPEC presets 0.75× and 1.25× play exactly.
 */
export function clampRate(r) {
  const x = Number.isFinite(r) ? r : 1;
  return Math.round(Math.min(MAX_RATE, Math.max(MIN_RATE, x)) * 20) / 20;
}

const isAbort = (e) => e?.name === 'AbortError';

export class Player extends EventTarget {
  /**
   * @param {object} o
   * @param {import('./timeline.js').Timeline} o.timeline  with every part's timing loaded
   * @param {(part:number) => string|Promise<string>} o.getAudioUrl  URL (usually a blob: URL)
   * @param {(url:string, part:number) => void} [o.releaseUrl]  called when a URL is no longer used
   * @param {{title:string, author?:string|null, artwork?:MediaImage[]}} [o.meta]  Media Session
   * @param {() => HTMLAudioElement} [o.createAudio]
   * @param {MediaSession|null} [o.mediaSession]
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
    this._cur = 0;
    this._elPart = [0, 0]; // part whose source each element holds (0 = none / failed)
    this._loading = [0, 0]; // part each element is fetching a URL for
    this._pending = null; // {part, offset} of a seek still in progress
    this._token = 0; // latest seek wins
    this._urls = new Map(); // part -> Promise<string>
    this._failedAt = new Map(); // part -> time of the last failed load
    this._last = { part: 0, sentence: -2, global: -1, toc: -2, meta: '' };
    this._destroyed = false;
    this.els = [createAudio(), createAudio()];
    this.els.forEach((el, k) => this._wire(el, k));
    this._onVisibility = () => this._loop();
    this._doc?.addEventListener?.('visibilitychange', this._onVisibility);
    this._setupMediaSession();
  }

  // ---- state ----------------------------------------------------------------------------------
  get current() {
    return this.els[this._cur];
  }
  get part() {
    return this._pending?.part ?? this._elPart[this._cur];
  }
  get offset() {
    return this._pending ? this._pending.offset : this.current.currentTime || 0;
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
    for (const el of this.els) {
      if (!el.paused) el.pause();
      el.removeAttribute?.('src');
      try {
        el.load?.();
      } catch {
        /* ignore */
      }
    }
    this._doc?.removeEventListener?.('visibilitychange', this._onVisibility);
    if (this._ms) {
      for (const a of ACTIONS) {
        try {
          this._ms.setActionHandler(a, null);
        } catch {
          /* unsupported action */
        }
      }
      this._ms.playbackState = 'none';
    }
    for (const part of [...this._urls.keys()]) this._dropUrl(part);
  }

  // ---- transport ------------------------------------------------------------------------------
  async play() {
    if (this._destroyed) return;
    if (!this._pending && !this._elPart[this._cur]) {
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
      await this.current.play();
    } catch (error) {
      if (isAbort(error) || token !== this._token) return; // superseded by a seek or pause
      this._fail(error, this.part); // autoplay refused (no user gesture yet) or a bad source
    }
  }

  pause() {
    this._playing = false;
    if (!this.current.paused) this.current.pause();
    this._emitState();
    this._tick(true);
  }

  toggle() {
    return this._playing ? this.pause() : this.play();
  }

  setRate(r) {
    this._rate = clampRate(r);
    this.els.forEach((el) => this._applyRate(el));
    this._emit('ratechange', { rate: this._rate });
    this._updatePositionState();
  }

  // ---- seeking --------------------------------------------------------------------------------
  /** Jump to `offset` seconds into `part`. Keeps playing if it was playing. */
  async seek(part, offset = 0) {
    if (this._destroyed) return;
    const tl = this.timeline;
    const p = tl.clampPart(part);
    const o = Math.min(Math.max(0, offset || 0), tl.partDuration(p));
    const token = ++this._token;
    const before = this._elPart[this._cur];
    this._pending = { part: p, offset: o };
    if (this._elPart[this._cur] !== p) {
      const other = 1 - this._cur;
      if (!this.current.paused) this.current.pause();
      if (this._elPart[other] === p && !this.els[other].error) {
        this._cur = other;
      } else {
        await this._loadInto(this._cur, p, { preload: false });
        if (token !== this._token) return;
      }
    }
    // A preload must never land on the element we are about to play.
    this._loading[this._cur] = 0;
    const el = this.current;
    await this._whenReady(el);
    if (token !== this._token || this._destroyed) return;
    if (this._elPart[this._cur] !== p || el.error) {
      this._fail(el.error ?? new Error(`part ${p} could not be loaded`), p);
      return;
    }
    this._applyRate(el);
    try {
      el.currentTime = o;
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

  seekGlobal(seconds) {
    const { part, offset } = this.timeline.fromGlobal(seconds);
    return this.seek(part, offset);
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
      p.catch(() => {
        if (this._urls.get(part) === p) this._urls.delete(part); // allow a retry
      });
      this._urls.set(part, p);
    }
    return this._urls.get(part);
  }

  _dropUrl(part) {
    const p = this._urls.get(part);
    if (!p) return;
    this._urls.delete(part);
    p.then(
      (url) => this._releaseUrl?.(url, part),
      () => {},
    );
  }

  /** Release URLs of parts that no element holds or is about to hold. */
  _gcUrls() {
    const keep = new Set([...this._elPart, ...this._loading, this._pending?.part ?? 0]);
    for (const part of [...this._urls.keys()]) if (!keep.has(part)) this._dropUrl(part);
  }

  /**
   * Give element k the source of `part`. A preload never writes to the current element, does
   * not report errors (the part is not needed yet) and backs off after a failure.
   */
  async _loadInto(k, part, { preload }) {
    if (this._elPart[k] === part || this._loading[k] === part) return;
    if (preload) {
      const failed = this._failedAt.get(part);
      if (failed !== undefined && this._now() - failed < PRELOAD_RETRY_MS) return;
    }
    this._loading[k] = part;
    let url;
    try {
      url = await this._url(part);
    } catch (error) {
      if (this._loading[k] === part) this._loading[k] = 0;
      this._failedAt.set(part, this._now());
      if (!preload) this._fail(error, part);
      return;
    }
    if (this._loading[k] !== part || this._destroyed) return; // superseded
    this._loading[k] = 0;
    if (preload && k === this._cur) return;
    const el = this.els[k];
    this._elPart[k] = part;
    this._failedAt.delete(part);
    el.src = url; // starts the load; an extra load() would restart it
    this._applyRate(el);
    this._gcUrls();
  }

  _preloadNext() {
    const part = this._elPart[this._cur];
    if (!part || this._pending || part >= this.timeline.partCount) return;
    const other = 1 - this._cur;
    if (this._elPart[other] !== part + 1) this._loadInto(other, part + 1, { preload: true });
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

  _wire(el, k) {
    el.preload = 'auto';
    el.addEventListener('timeupdate', () => {
      if (k === this._cur) this._tick();
    });
    el.addEventListener('ended', () => {
      if (k === this._cur && !this._pending) this._advance();
    });
    el.addEventListener('pause', () => {
      // Our own pauses, the pause queued before `ended`, a stale element, a pause that a later
      // play() already undid, or one during a seek: none of these is the listener pausing.
      if (k !== this._cur || el.ended || !el.paused || this._pending || !this._playing) return;
      // Paused from outside: a phone call, headphones removed, the OS.
      this._playing = false;
      this._emitState();
      this._tick(true);
    });
    el.addEventListener('play', () => {
      if (k === this._cur && !this._playing && !this._pending) {
        this._playing = true; // started from outside (e.g. the OS)
        this._emitState();
        this._loop();
      }
    });
    el.addEventListener('error', () => {
      const part = this._elPart[k];
      if (!part) return;
      this._elPart[k] = 0;
      this._failedAt.set(part, this._now());
      this._dropUrl(part);
      // A preload failing is not news; a pending seek reports it itself.
      if (k === this._cur && !this._pending) this._fail(el.error, part);
    });
  }

  /** Current part finished: start the next one in this same task when it is preloaded. */
  _advance() {
    const tl = this.timeline;
    const part = this._elPart[this._cur];
    if (part >= tl.partCount) {
      this._playing = false;
      this._tick(true);
      this._emitState();
      this._emit('ended', {});
      return;
    }
    const next = part + 1;
    const other = 1 - this._cur;
    const el = this.els[other];
    if (this._elPart[other] === next && el.readyState >= 1 && !el.error) {
      this._cur = other;
      this._loading[other] = 0;
      if (el.currentTime > 0) el.currentTime = 0;
      this._applyRate(el);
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
    } else {
      // Not preloaded (storage slow, or the preload failed): load it, then continue.
      this.seek(next, 0);
    }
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
    const part = this.part;
    if (!part || this._destroyed) return;
    const tl = this.timeline;
    const offset = this.offset;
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
    this._preloadNext();
  }

  // ---- Media Session --------------------------------------------------------------------------
  _setupMediaSession() {
    const ms = this._ms;
    if (!ms) return;
    const handlers = {
      play: () => this.play(),
      pause: () => this.pause(),
      seekbackward: (d) => this.skip(-(d?.seekOffset || SKIP_SECONDS)),
      seekforward: (d) => this.skip(d?.seekOffset || SKIP_SECONDS),
      previoustrack: () => this.prevChapter(),
      nexttrack: () => this.nextChapter(),
      seekto: (d) => (Number.isFinite(d?.seekTime) ? this.seekGlobal(d.seekTime) : undefined),
    };
    for (const [action, fn] of Object.entries(handlers)) {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        /* action not supported by this browser */
      }
    }
    this._updateMetadata(null);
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

  _updatePositionState() {
    const ms = this._ms;
    if (!ms?.setPositionState || !this.part) return;
    const duration = this.timeline.totalDuration;
    if (!(duration > 0)) return;
    try {
      ms.setPositionState({
        duration,
        playbackRate: this._rate,
        position: Math.min(Math.max(0, this.global), duration),
      });
    } catch {
      /* invalid state during a load; next update fixes it */
    }
  }
}

const ACTIONS = [
  'play',
  'pause',
  'seekbackward',
  'seekforward',
  'previoustrack',
  'nexttrack',
  'seekto',
];
