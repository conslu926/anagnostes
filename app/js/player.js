// Multi-part audio engine (ARCHITECTURE §4.2). Lead-owned. The UI never touches the <audio>
// elements; it calls these methods and listens for events.
//
// Two elements: the current part plays on one while the next part loads on the other once
// <= 30 s remain. On `ended` the elements swap and play() is called in the same task, which is
// what keeps iOS's media session alive with the screen locked.
//
// Events (CustomEvent, data in `detail`):
//   position     {part, offset, sentence, global, duration}  ~every frame while visible
//   partchange   {part}
//   chapterchange {index, entry}   index into timeline.tocWithDurations(), -1 before the first
//   statechange  {playing}
//   ratechange   {rate}
//   ended        {}
//   error        {error, part}

export const MIN_RATE = 0.5;
export const MAX_RATE = 2;
export const SKIP_SECONDS = 15;
const PRELOAD_SECONDS = 30;
const RESTART_SENTENCE_AFTER = 1.5; // "previous sentence" restarts the current one after this
const RESTART_CHAPTER_AFTER = 3;

/** Snap to the 0.1 grid inside [0.5, 2]. */
export function clampRate(r) {
  const x = Number.isFinite(r) ? r : 1;
  return Math.round(Math.min(MAX_RATE, Math.max(MIN_RATE, x)) * 10) / 10;
}

export class Player extends EventTarget {
  /**
   * @param {object} o
   * @param {import('./timeline.js').Timeline} o.timeline
   * @param {(part:number) => string|Promise<string>} o.getAudioUrl  URL (usually a blob: URL)
   * @param {(url:string, part:number) => void} [o.releaseUrl]  called for each URL on destroy()
   * @param {{title:string, author?:string|null, artwork?:MediaImage[]}} [o.meta]  Media Session
   * @param {() => HTMLAudioElement} [o.createAudio]
   * @param {MediaSession|null} [o.mediaSession]
   * @param {Document|null} [o.doc]
   * @param {(cb:FrameRequestCallback) => number} [o.raf]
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
  }) {
    super();
    this.timeline = timeline;
    this._getAudioUrl = getAudioUrl;
    this._releaseUrl = releaseUrl;
    this._meta = meta;
    this._ms = mediaSession;
    this._doc = doc;
    this._raf = raf;
    this._rafId = null;
    this._rate = 1;
    this._playing = false;
    this._cur = 0;
    this._elPart = [0, 0]; // part whose source each element holds
    this._loading = [0, 0]; // part each element is fetching a URL for
    this._pending = null; // {part, offset} of a seek still loading
    this._urls = new Map(); // part -> Promise<string>
    this._ignorePause = 0;
    this._token = 0; // latest seek wins
    this._last = { part: 0, sentence: -2, global: -1, toc: -2 };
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
    for (const el of this.els) {
      this._quietPause(el);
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
    for (const [part, p] of this._urls) p.then((url) => this._releaseUrl?.(url, part), () => {});
    this._urls.clear();
  }

  // ---- transport ------------------------------------------------------------------------------
  async play() {
    if (this._destroyed || !this.part) return;
    this._playing = true;
    this._emitState();
    this._loop();
    try {
      await this.current.play();
    } catch (error) {
      // Autoplay refused (no user gesture yet) or the source failed.
      this._playing = false;
      this._emitState();
      this._emit('error', { error, part: this.part });
    }
  }

  pause() {
    this._playing = false;
    this._quietPause(this.current);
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
    const tl = this.timeline;
    const p = tl.clampPart(part);
    const o = Math.min(Math.max(0, offset || 0), tl.partDuration(p));
    const token = ++this._token;
    this._pending = { part: p, offset: o };
    this._loading[this._cur] = 0; // cancel a load an earlier seek started on this element
    const changed = p !== this._elPart[this._cur];
    if (changed) {
      const other = 1 - this._cur;
      this._quietPause(this.current);
      if (this._elPart[other] === p) {
        this._cur = other;
      } else {
        await this._loadInto(this._cur, p);
        if (token !== this._token) return;
        if (this._elPart[this._cur] !== p) {
          // The audio could not be loaded (error already emitted); stay stopped.
          this._pending = null;
          this._playing = false;
          this._emitState();
          return;
        }
      }
    }
    await this._whenReady(this.current);
    if (token !== this._token || this._destroyed) return;
    this._applyRate(this.current);
    try {
      this.current.currentTime = o;
    } catch {
      /* not seekable yet; stays at 0 */
    }
    this._pending = null;
    if (changed) this._emit('partchange', { part: p });
    if (this._playing) {
      try {
        await this.current.play();
      } catch (error) {
        this._playing = false;
        this._emitState();
        this._emit('error', { error, part: p });
      }
    }
    this._tick(true);
    this._updatePositionState();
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

  _url(part) {
    if (!this._urls.has(part)) {
      const p = Promise.resolve().then(() => this._getAudioUrl(part));
      p.catch(() => this._urls.delete(part)); // allow a retry
      this._urls.set(part, p);
    }
    return this._urls.get(part);
  }

  async _loadInto(k, part) {
    if (this._elPart[k] === part || this._loading[k] === part) return;
    this._loading[k] = part;
    let url;
    try {
      url = await this._url(part);
    } catch (error) {
      if (this._loading[k] === part) this._loading[k] = 0;
      this._emit('error', { error, part });
      return;
    }
    if (this._loading[k] !== part || this._destroyed) return; // superseded
    this._loading[k] = 0;
    const el = this.els[k];
    el.src = url;
    this._elPart[k] = part;
    this._applyRate(el);
    el.load?.();
  }

  _whenReady(el) {
    if (el.readyState >= 1 || !el.src) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        el.removeEventListener('loadedmetadata', done);
        el.removeEventListener('error', done);
        resolve();
      };
      el.addEventListener('loadedmetadata', done);
      el.addEventListener('error', done);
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

  _quietPause(el) {
    if (!el.paused) {
      this._ignorePause++;
      el.pause();
    }
  }

  _wire(el, k) {
    el.preload = 'auto';
    el.addEventListener('timeupdate', () => {
      if (k === this._cur) this._tick();
    });
    el.addEventListener('ended', () => {
      if (k === this._cur) this._advance();
    });
    el.addEventListener('pause', () => {
      if (this._ignorePause > 0) {
        this._ignorePause--;
        return;
      }
      // The pause that precedes `ended`, or a stale element: not a user pause.
      if (k !== this._cur || el.ended) return;
      // Paused from outside (a phone call, headphones unplugged, the OS).
      if (this._playing) {
        this._playing = false;
        this._emitState();
      }
    });
    el.addEventListener('play', () => {
      if (k === this._cur && !this._playing) {
        this._playing = true;
        this._emitState();
        this._loop();
      }
    });
    el.addEventListener('error', () => {
      if (this._elPart[k]) this._emit('error', { error: el.error, part: this._elPart[k] });
    });
  }

  /** Current part finished: start the next one in this same task when it is preloaded. */
  _advance() {
    const tl = this.timeline;
    const part = this.part;
    if (part >= tl.partCount) {
      this._playing = false;
      this._tick(true);
      this._emitState();
      this._emit('ended', {});
      return;
    }
    const next = part + 1;
    const other = 1 - this._cur;
    if (this._elPart[other] === next && this.els[other].readyState >= 1) {
      this._cur = other;
      const el = this.current;
      if (el.currentTime > 0) el.currentTime = 0;
      this._applyRate(el);
      if (this._playing) {
        const p = el.play();
        p?.catch?.((error) => {
          this._playing = false;
          this._emitState();
          this._emit('error', { error, part: next });
        });
      }
      this._emit('partchange', { part: next });
      this._tick(true);
      this._updatePositionState();
    } else {
      // Not preloaded (very short part or slow storage): load, then continue.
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
    if (force || sentence !== last.sentence || part !== last.part || Math.abs(global - last.global) >= 0.25) {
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
    // Preload the next part on the idle element.
    const el = this.current;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : tl.partDuration(part);
    const other = 1 - this._cur;
    if (part < tl.partCount && dur - offset <= PRELOAD_SECONDS && this._elPart[other] !== part + 1) {
      this._loadInto(other, part + 1);
    }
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

const ACTIONS = ['play', 'pause', 'seekbackward', 'seekforward', 'previoustrack', 'nexttrack', 'seekto'];
