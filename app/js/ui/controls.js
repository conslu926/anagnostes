// Player controls (ARCHITECTURE §4.6): global progress bar, transport row, speed sheet, sleep
// timer, plus the shared slide-up sheet helper that toc.js also uses.
//
// The top of this module is pure (formatting, rate maths, SleepTimer) so node --test can import
// it; nothing here touches `document` until createControls/openSheet is called.

import { clampRate, MIN_RATE, MAX_RATE, SKIP_SECONDS } from '../player.js';
import { lastAtOrBefore } from '../timeline.js';

// ---- pure helpers -------------------------------------------------------------------------------

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Clock-style time: "0:05", "12:04", "1:05:03". Negative/invalid input counts as 0.
 * @param {number} seconds
 * @param {{ceil?: boolean}} [o] round up (for "time left", so 0:00 only shows at the very end)
 */
export function formatClock(seconds, { ceil = false } = {}) {
  const x = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const s = ceil ? Math.ceil(x - 1e-6) : Math.floor(x + 1e-6);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(sec)}` : `${m}:${pad2(sec)}`;
}

/**
 * Compact length for lists: "45 s", "12 min", "1 h 05 min".
 * @param {number} seconds
 */
export function formatDuration(seconds) {
  const s = Math.round(Number.isFinite(seconds) ? Math.max(0, seconds) : 0);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${pad2(m % 60)} min`;
}

/** Spoken form of formatDuration for aria labels: "1 hour 5 minutes". */
export function spokenDuration(seconds) {
  const s = Math.round(Number.isFinite(seconds) ? Math.max(0, seconds) : 0);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (s < 60) return plural(s, 'second');
  const m = Math.round(s / 60);
  if (m < 60) return plural(m, 'minute');
  const h = Math.floor(m / 60);
  return m % 60 ? `${plural(h, 'hour')} ${plural(m % 60, 'minute')}` : plural(h, 'hour');
}

/** Listening time left at `rate` (the audio itself is `total - pos` seconds long). */
export function remainingAtRate(total, pos, rate) {
  const left = Math.max(0, (total || 0) - (pos || 0));
  return left / (rate > 0 ? rate : 1);
}

/** One 0.1 step up (dir = +1) or down (-1), clamped to [0.5, 2]. */
export function stepRate(rate, dir) {
  // Step to the next multiple of 0.1, so 1.25 goes to 1.3 or 1.2 rather than 1.35 / 1.15.
  const tenths = clampRate(rate) * 10;
  const next = dir > 0 ? Math.floor(tenths + 1e-6) + 1 : Math.ceil(tenths - 1e-6) - 1;
  return clampRate(next / 10);
}

/** Button text for a rate: "1.0×", "1.3×", "1.25×". */
export function formatRate(rate) {
  const r = clampRate(rate);
  return `${Number.isInteger(Math.round(r * 100) / 10) ? r.toFixed(1) : r.toFixed(2)}×`;
}

/**
 * Quick presets from SPEC. The player's rate grid is 0.05, so every preset plays exactly; a chip
 * is lit when the current rate equals its value.
 */
export const PRESETS = [0.75, 1, 1.25, 1.5, 2];

/** "0.75×", "1×", "1.25×". */
export function presetLabel(p) {
  return `${p}×`;
}

/** The preset that `rate` corresponds to, or null. */
export function activePreset(rate) {
  const r = clampRate(rate);
  return PRESETS.find((p) => clampRate(p) === r) ?? null;
}

/** Sleep timer choices; `seconds: 0` is Off, `chapter: true` is "End of chapter". */
export const SLEEP_OPTIONS = [
  { label: 'Off', seconds: 0 },
  { label: '5 min', seconds: 5 * 60 },
  { label: '15 min', seconds: 15 * 60 },
  { label: '30 min', seconds: 30 * 60 },
  { label: '45 min', seconds: 45 * 60 },
  { label: '60 min', seconds: 60 * 60 },
  { label: 'End of chapter', chapter: true },
];

const EPS = 1e-6;

/**
 * Where "End of chapter" pauses: the start of the next TOC entry whose level is <= the level of
 * the entry playing at `pos` (the first entry's level before it), so a chapter's own sections do
 * not end it. Without a TOC, the next part start. null = no later chapter (play to the end).
 * @param {{start:number, level:number}[]} toc  timeline.tocWithDurations()
 * @param {number[]} partStarts  global start of each part
 * @param {number} pos  global seconds
 * @returns {number|null}
 */
export function chapterEndAt(toc, partStarts, pos) {
  if (!toc.length) return partStarts.find((s) => s > pos + EPS) ?? null;
  let k = -1; // same rule as Timeline.tocIndexAt: the last entry that has started
  for (let i = 0; i < toc.length && toc[i].start <= pos + EPS; i++) k = i;
  const level = toc[Math.max(k, 0)].level;
  for (let j = k + 1; j < toc.length; j++) {
    if (toc[j].level <= level && toc[j].start > pos + EPS) return toc[j].start;
  }
  return null;
}

/**
 * True when moving from `prev` to `cur` global seconds in `wallMs` of real time can be normal
 * playback at `rate` (forward, no faster than the clock allows plus a little slack). A seek that
 * is still loading already reports its target before the player's `seek` event, so this is what
 * keeps a short jump across a heading from counting as "the chapter ended".
 */
export function isNaturalStep(prev, cur, wallMs, rate, slack = 0.75) {
  return cur >= prev - EPS && cur - prev <= (Math.max(0, wallMs) / 1000) * (rate > 0 ? rate : 1) + slack;
}

/**
 * Watches positions for "End of chapter". reset() aims at the end of the chapter playing at a
 * position (timer start, a landed seek, or any jump); update() is a comparison per position event.
 */
export class ChapterEndWatcher {
  /**
   * @param {{start:number, level:number}[]} toc  built once per open item
   * @param {number[]} partStarts
   */
  constructor(toc, partStarts) {
    this.toc = toc;
    this.partStarts = partStarts;
    this.end = null;
    this.g = 0;
    this.t = 0;
  }

  /** @param {number} g global seconds  @param {number} t wall-clock ms */
  reset(g, t) {
    this.g = g;
    this.t = t;
    this.end = chapterEndAt(this.toc, this.partStarts, g);
  }

  /** @returns {boolean} true when normal playback has just reached the chapter end */
  update(g, t, rate) {
    if (!isNaturalStep(this.g, g, t - this.t, rate)) {
      this.reset(g, t); // a jump: the chapter to finish is now the one at g
      return false;
    }
    const hit = this.end !== null && this.g < this.end - EPS && g >= this.end - EPS;
    this.g = g;
    this.t = t;
    return hit;
  }
}

/**
 * Sleep timer. Counts listening time only: the countdown freezes while paused (setRunning(false))
 * so "15 min" means fifteen minutes of audio heard. Clock and timers are injectable for tests.
 */
export class SleepTimer {
  /**
   * @param {object} o
   * @param {() => void} o.onFire                called once when the timer runs out
   * @param {() => number} [o.now]               milliseconds
   * @param {(fn:Function, ms:number) => any} [o.setTimer]
   * @param {(id:any) => void} [o.clearTimer]
   */
  constructor({
    onFire,
    now = () => Date.now(),
    setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimer = (id) => globalThis.clearTimeout(id),
  }) {
    this._onFire = onFire;
    this._now = now;
    this._set = setTimer;
    this._clear = clearTimer;
    this.mode = 'off'; // 'off' | 'time' | 'chapter'
    this._left = 0; // ms left when frozen
    this._deadline = null; // ms timestamp while running
    this._running = false;
    this._id = null;
  }

  get active() {
    return this.mode !== 'off';
  }

  /** Start a countdown of `seconds` (0 = cancel). Starts frozen unless setRunning(true). */
  start(seconds) {
    this.cancel();
    if (!(seconds > 0)) return;
    this.mode = 'time';
    this._left = seconds * 1000;
    if (this._running) this._arm();
  }

  /** Pause at the next chapter boundary (the caller reports crossings with chapterEnded()). */
  startChapter() {
    this.cancel();
    this.mode = 'chapter';
  }

  cancel() {
    this._disarm();
    this.mode = 'off';
    this._left = 0;
  }

  /** Follow playback: the countdown only runs while audio plays. */
  setRunning(running) {
    running = Boolean(running);
    if (running === this._running) return;
    this._running = running;
    if (this.mode !== 'time') return;
    if (running) {
      this._arm();
    } else {
      this._left = this.remainingMs();
      this._disarm();
    }
  }

  /** Milliseconds left in time mode, else 0. */
  remainingMs() {
    if (this.mode !== 'time') return 0;
    if (this._deadline !== null) return Math.max(0, this._deadline - this._now());
    return this._left;
  }

  /** Seconds left in time mode, null otherwise. */
  remaining() {
    return this.mode === 'time' ? this.remainingMs() / 1000 : null;
  }

  /** A chapter ended during playback. */
  chapterEnded() {
    if (this.mode === 'chapter') this._fire();
  }

  /**
   * Fire now if the countdown is over. Called on every position update, because background
   * pages (iOS with the screen locked) may run setTimeout late while audio events keep coming.
   */
  poll() {
    if (this.mode === 'time' && this._deadline !== null && this.remainingMs() <= 0) this._fire();
  }

  _arm() {
    this._disarm();
    this._deadline = this._now() + this._left;
    this._id = this._set(() => {
      this._id = null;
      // Timers can fire early; re-arm for the rest.
      const left = this.remainingMs();
      if (left > 5) {
        this._left = left;
        this._arm();
      } else {
        this._fire();
      }
    }, this._left);
  }

  _disarm() {
    if (this._id !== null) this._clear(this._id);
    this._id = null;
    this._deadline = null;
  }

  _fire() {
    this.cancel();
    this._onFire();
  }
}

// ---- DOM helpers (only called at runtime) -------------------------------------------------------

/**
 * Tiny element builder. `attrs` keys starting with "on" become listeners; `class`, `text`
 * and `html` are special.
 */
export function h(doc, tag, attrs = {}, children = []) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of [].concat(children)) if (c !== null && c !== undefined) el.append(c);
  return el;
}

const ICON_BOOKMARK =
  '<svg class="ctl-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 4.5h10a1 1 0 0 1 1 1v14l-6-3.8-6 3.8v-14a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';

const svg = (body, cls = 'ctl-icon') =>
  `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;

export const ICONS = {
  play: svg('<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" fill="currentColor"/>'),
  pause: svg('<rect x="6" y="5" width="4" height="14" rx="1.2" fill="currentColor"/><rect x="14" y="5" width="4" height="14" rx="1.2" fill="currentColor"/>'),
  prev: svg('<rect x="5" y="6" width="2.4" height="12" rx="1" fill="currentColor"/><path d="M19 6.9v10.2a.9.9 0 0 1-1.4.75L10 12.75a.9.9 0 0 1 0-1.5l7.6-5.1a.9.9 0 0 1 1.4.75z" fill="currentColor"/>'),
  next: svg('<rect x="16.6" y="6" width="2.4" height="12" rx="1" fill="currentColor"/><path d="M5 6.9v10.2a.9.9 0 0 0 1.4.75l7.6-5.1a.9.9 0 0 0 0-1.5L6.4 6.15A.9.9 0 0 0 5 6.9z" fill="currentColor"/>'),
  back: svg(
    '<path d="M12 4.5a7.5 7.5 0 1 1-7.3 9.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' +
      '<path d="M12 1.8v5.4L8.4 4.5z" fill="currentColor"/>' +
      `<text x="12.4" y="15.6" text-anchor="middle" font-size="7.2" font-weight="700" fill="currentColor" font-family="'Instrument Sans', system-ui, sans-serif">${SKIP_SECONDS}</text>`,
  ),
  fwd: svg(
    '<path d="M12 4.5a7.5 7.5 0 1 0 7.3 9.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' +
      '<path d="M12 1.8v5.4l3.6-2.7z" fill="currentColor"/>' +
      `<text x="11.6" y="15.6" text-anchor="middle" font-size="7.2" font-weight="700" fill="currentColor" font-family="'Instrument Sans', system-ui, sans-serif">${SKIP_SECONDS}</text>`,
  ),
  moon: svg('<path d="M19.5 14.6A7.6 7.6 0 0 1 9.4 4.5a7.6 7.6 0 1 0 10.1 10.1z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'),
};

/** Keep receiving a pointer's moves outside the element; harmless if the pointer is gone. */
function capture(el, pointerId) {
  try {
    el.setPointerCapture?.(pointerId);
  } catch {
    /* pointer already released */
  }
}

// ---- shared sheet -------------------------------------------------------------------------------

const openSheets = new WeakMap(); // host -> close() of the sheet showing in it
let sheetSeq = 0;
const SWIPE_CLOSE_PX = 70;

/**
 * Show a slide-up sheet in `host`; one per host, so opening another closes the first. Closes on
 * backdrop tap, Escape, the close button, or a downward swipe from the handle/header.
 * @param {HTMLElement} host  #sheet-host
 * @param {{title:string, content:Node, onClose?:() => void, className?:string,
 *   initialFocus?:HTMLElement, onShown?:() => void}} o  onShown runs once the sheet is visible
 * @returns {() => void} close function (idempotent)
 */
export function openSheet(host, { title, content, onClose, onShown, className = '', initialFocus }) {
  openSheets.get(host)?.({ instant: true });
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  const titleId = `sheet-title-${++sheetSeq}`;
  const restoreFocus = doc.activeElement;
  const wasHidden = host.hidden;

  const handle = h(doc, 'div', { class: 'sheet-handle', 'aria-hidden': 'true' });
  const closeBtn = h(doc, 'button', {
    type: 'button',
    class: 'icon-btn sheet-close',
    'aria-label': 'Close',
    html: ICONS.close,
  });
  const header = h(doc, 'div', { class: 'sheet-header' }, [
    h(doc, 'h2', { class: 'sheet-title', id: titleId, text: title }),
    closeBtn,
  ]);
  const body = h(doc, 'div', { class: 'sheet-body' }, [content]);
  const backdrop = h(doc, 'div', { class: 'sheet-backdrop' });
  const sheet = h(
    doc,
    'div',
    { class: `sheet ${className}`.trim(), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, tabindex: '-1' },
    [handle, header, body],
  );

  let closed = false;
  const reduced = win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  const close = ({ instant = false } = {}) => {
    if (closed) return;
    closed = true;
    if (openSheets.get(host) === close) openSheets.delete(host);
    doc.removeEventListener('keydown', onKey, true);
    sheet.classList.remove('is-open');
    backdrop.classList.remove('is-open');
    const remove = () => {
      backdrop.remove();
      sheet.remove();
      if (!openSheets.has(host)) {
        host.classList.remove('is-open');
        host.hidden = wasHidden;
      }
    };
    if (!openSheets.has(host)) doc.body?.classList.remove('sheet-open');
    if (instant || reduced) remove();
    else win.setTimeout(remove, 300); // after the 0.28 s slide-down in app.css
    if (!instant && restoreFocus?.isConnected) restoreFocus.focus?.({ preventScroll: true });
    onClose?.();
  };

  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      // Keep focus inside the sheet.
      const f = [...sheet.querySelectorAll('button, [href], input, [tabindex]:not([tabindex="-1"])')].filter(
        (el) => !el.disabled && el.offsetParent !== null,
      );
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && (doc.activeElement === first || doc.activeElement === sheet)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && doc.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  // Swipe down from the handle or header to dismiss.
  let drag = null;
  const onDown = (e) => {
    if (e.target.closest('button')) return;
    drag = { id: e.pointerId, y: e.clientY, dy: 0, t: e.timeStamp };
    sheet.classList.add('is-dragging');
    capture(e.currentTarget, e.pointerId);
  };
  const onMove = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dy = Math.max(0, e.clientY - drag.y);
    sheet.style.transform = `translateY(${drag.dy}px)`;
  };
  const onUp = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { dy, t } = drag;
    const fast = dy > 20 && dy / Math.max(1, e.timeStamp - t) > 0.5;
    drag = null;
    sheet.classList.remove('is-dragging');
    sheet.style.transform = '';
    if (e.type === 'pointerup' && (dy > SWIPE_CLOSE_PX || fast)) close();
  };
  for (const el of [handle, header]) {
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  }

  backdrop.addEventListener('click', () => close());
  closeBtn.addEventListener('click', () => close());
  doc.addEventListener('keydown', onKey, true);

  host.hidden = false;
  host.classList.add('is-open');
  host.append(backdrop, sheet);
  openSheets.set(host, close);
  // Next frame so the transition runs from the closed position.
  doc.body?.classList.add('sheet-open');
  // Focus only after .is-open: a closed sheet is visibility:hidden and cannot take focus.
  const show = () => {
    if (closed) return;
    backdrop.classList.add('is-open');
    sheet.classList.add('is-open');
    (initialFocus ?? sheet).focus({ preventScroll: true });
    onShown?.();
  };
  void sheet.offsetHeight; // commit the closed position so the slide-up transition runs
  show();
  return close;
}

// ---- controls -----------------------------------------------------------------------------------

/**
 * Transport, global progress bar, speed sheet and sleep timer for one open item.
 * @param {HTMLElement} root  #controls
 * @param {HTMLElement} host  #sheet-host
 * @param {{manifest:import('../formats.js').Manifest, timeline:import('../timeline.js').Timeline,
 *   player:import('../player.js').Player, sleepOptions?:typeof SLEEP_OPTIONS,
 *   onBookmark?:(() => void)|null, voice?:{label:string, onOpen:() => void}|null}} ctx
 *   sleepOptions overrides the sleep choices (the dev harness adds a short one). `onBookmark`
 *   adds the bookmark button (the sentence playing now) to the utility row; `voice` the current
 *   voice's label there, a tap opens the Voices sheet.
 * @returns {{destroy(): void}}
 */
export function createControls(root, host, { manifest, timeline, player, sleepOptions = SLEEP_OPTIONS, onBookmark = null, voice = null }) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const total = timeline.totalDuration;
  const ac = new AbortController();
  const on = (target, name, fn) => target.addEventListener(name, fn, { signal: ac.signal });

  // -- progress bar
  const fill = h(doc, 'div', { class: 'ctl-fill' });
  // The thumb sits in a full-width rail so translateX(%) is a fraction of the track; moving it
  // and the fill with transforms avoids a layout on every position event.
  const rail = h(doc, 'div', { class: 'ctl-rail' }, [h(doc, 'div', { class: 'ctl-thumb' })]);
  const ticks = h(doc, 'div', { class: 'ctl-ticks', 'aria-hidden': 'true' });
  const track = h(doc, 'div', { class: 'ctl-track' }, [fill, ticks, rail]);
  const slider = h(
    doc,
    'div',
    {
      class: 'ctl-slider',
      role: 'slider',
      tabindex: '0',
      'aria-label': 'Position in the whole item',
      'aria-valuemin': '0',
      'aria-valuemax': String(Math.round(total)),
    },
    [track],
  );
  const elapsedEl = h(doc, 'span', { class: 'ctl-time ctl-elapsed' });
  const chapterEl = h(doc, 'span', { class: 'ctl-chapter' });
  const leftBtn = h(doc, 'button', { type: 'button', class: 'ctl-time ctl-left' });
  const progress = h(doc, 'div', { class: 'ctl-progress' }, [
    slider,
    h(doc, 'div', { class: 'ctl-times' }, [elapsedEl, chapterEl, leftBtn]),
  ]);

  // Built once per open item (createReader/main load every timing before the UI is created).
  const toc = timeline.tocWithDurations();
  const tocStarts = toc.map((e) => e.start);
  const partStarts = timeline.parts.map((p) => p.start);

  // Thin marks at chapter starts (top TOC level only, and only when they stay readable).
  if (toc.length && total > 0) {
    const top = Math.min(...toc.map((e) => e.level));
    const marks = toc.filter((e) => e.level === top && e.start > 0.5 && e.start < total - 0.5);
    if (marks.length <= 60) {
      for (const e of marks) {
        ticks.append(h(doc, 'span', { class: 'ctl-tick', style: `left:${((e.start / total) * 100).toFixed(3)}%` }));
      }
    }
  }

  // -- transport (design.md): previous sentence, -15, play, +15, next sentence; below it a quiet
  // utility row with speed (left) and the sleep timer (right).
  const btn = (cls, label, icon, fn) =>
    h(doc, 'button', { type: 'button', class: `ctl-btn ${cls}`, 'aria-label': label, html: icon, onclick: fn });
  const playBtn = btn('ctl-play', 'Play', ICONS.play, () => player.toggle());
  const transport = h(doc, 'div', { class: 'ctl-transport' }, [
    btn('ctl-prev', 'Previous sentence', ICONS.prev, () => player.prevSentence()),
    btn('ctl-back', `Back ${SKIP_SECONDS} seconds`, ICONS.back, () => player.skip(-SKIP_SECONDS)),
    playBtn,
    btn('ctl-fwd', `Forward ${SKIP_SECONDS} seconds`, ICONS.fwd, () => player.skip(SKIP_SECONDS)),
    btn('ctl-next', 'Next sentence', ICONS.next, () => player.nextSentence()),
  ]);

  const speedBtn = h(doc, 'button', {
    type: 'button',
    class: 'ctl-pill ctl-speed',
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
  });
  const sleepText = h(doc, 'span', { class: 'ctl-sleep-text' });
  const sleepBtn = h(doc, 'button', {
      type: 'button',
      class: 'ctl-pill ctl-sleep',
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      html: ICONS.moon,
    }, [sleepText]);
  const voiceBtn = voice
    ? h(doc, 'button', {
        type: 'button',
        class: 'ctl-pill ctl-voice',
        'aria-haspopup': 'dialog',
        'aria-label': `Voice: ${voice.label}. Change voice`,
        text: voice.label,
        onclick: () => voice.onOpen(),
      })
    : null;
  const bookmarkBtn = onBookmark
    ? h(doc, 'button', {
        type: 'button',
        class: 'ctl-pill ctl-bookmark',
        'aria-haspopup': 'dialog',
        'aria-label': 'Bookmark the sentence playing now',
        html: ICON_BOOKMARK,
        onclick: () => onBookmark(),
      })
    : null;
  const extras = h(doc, 'div', { class: 'ctl-extras' }, [
    h(doc, 'div', { class: 'ctl-extras-group' }, [speedBtn, voiceBtn]),
    h(doc, 'div', { class: 'ctl-extras-group' }, [bookmarkBtn, sleepBtn]),
  ]);

  const wrap = h(doc, 'div', { class: 'ctl' }, [progress, transport, extras]);
  root.replaceChildren(wrap);

  // -- state & rendering
  let dragging = null; // {id, value} while scrubbing with a pointer
  let showTotal = false;
  let closeSheet = null;
  let renderSheet = null; // refresh hook of the open speed/sleep sheet

  // Write-through caches: position events arrive every frame, so touch the DOM only on change.
  const shown = new Map();
  const put = (el, key, value, write) => {
    let m = shown.get(el);
    if (!m) shown.set(el, (m = {}));
    if (m[key] === value) return;
    m[key] = value;
    write(value);
  };
  const setText = (el, v) => put(el, '#text', v, () => (el.textContent = v));
  const setAttr = (el, name, v) => put(el, name, v, () => el.setAttribute(name, v));
  const setStyle = (el, prop, v) => put(el, prop, v, () => (el.style[prop] = v));

  const chapterTitle = (g) => {
    const k = toc.length ? lastAtOrBefore(tocStarts, g) : -1;
    if (k >= 0) return toc[k].title;
    return timeline.parts[timeline.fromGlobal(g).part - 1]?.title ?? '';
  };

  const renderBar = (g, title) => {
    const frac = total > 0 ? Math.min(1, Math.max(0, g / total)) : 0;
    setStyle(fill, 'transform', `scaleX(${frac.toFixed(5)})`);
    setStyle(rail, 'transform', `translateX(${(frac * 100).toFixed(3)}%)`);
    // Screen readers only need whole seconds.
    const sec = Math.floor(g + EPS);
    setAttr(slider, 'aria-valuenow', String(sec));
    setAttr(slider, 'aria-valuetext', `${formatClock(sec)} of ${formatClock(total, { ceil: true })}, ${title}`);
  };

  const renderTimes = (g, title) => {
    setText(elapsedEl, formatClock(g));
    setText(chapterEl, title);
    // While scrubbing, the elapsed time and chapter show the target, highlighted.
    put(progress, 'scrub', Boolean(dragging), (v) => progress.classList.toggle('is-scrubbing', v));
    const rate = player.rate;
    if (showTotal) {
      setText(leftBtn, formatClock(total, { ceil: true }));
      setAttr(leftBtn, 'aria-label', `Total length ${spokenDuration(total)}. Show time left.`);
    } else {
      const left = remainingAtRate(total, g, rate);
      const text = `−${formatClock(left, { ceil: true })}`;
      if (shown.get(leftBtn)?.['#text'] !== text) {
        const at = rate === 1 ? '' : ` at ${formatRate(rate)}`;
        setAttr(leftBtn, 'aria-label', `${spokenDuration(left)} left${at}. Show total length.`);
      }
      setText(leftBtn, text);
    }
  };

  const renderAt = (g) => {
    const title = chapterTitle(g);
    renderBar(g, title);
    renderTimes(g, title);
  };

  const renderPosition = () => {
    if (!dragging) renderAt(player.global);
  };

  const renderPlay = () => {
    const playing = player.playing;
    playBtn.innerHTML = playing ? ICONS.pause : ICONS.play;
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    playBtn.classList.toggle('is-playing', playing);
  };

  const renderSpeed = () => {
    speedBtn.textContent = formatRate(player.rate);
    speedBtn.setAttribute('aria-label', `Speed ${formatRate(player.rate)}`);
  };

  // -- sleep timer
  let sleepTick = null;
  let sleepChoice = -1; // index into sleepOptions while a timer is set
  const timer = new SleepTimer({
    onFire: () => {
      player.pause();
      renderSleep();
      renderSheet?.();
    },
  });
  timer.setRunning(player.playing);
  const watcher = new ChapterEndWatcher(toc, partStarts);
  const now = () => win.performance?.now() ?? Date.now();

  const renderSleep = () => {
    let text = '';
    let label = 'Sleep timer';
    if (timer.mode === 'time') {
      text = formatClock(timer.remaining(), { ceil: true });
      label = `Sleep timer, ${spokenDuration(timer.remaining())} left`;
    } else if (timer.mode === 'chapter') {
      text = 'End of ch.';
      label = 'Sleep timer, end of chapter';
    }
    sleepText.textContent = text;
    sleepBtn.setAttribute('aria-label', label);
    sleepBtn.classList.toggle('is-active', timer.active);
    // A 1 s refresh only while a countdown is showing.
    if (timer.mode === 'time' && sleepTick === null) {
      sleepTick = win.setInterval(() => {
        renderSleep();
        if (renderSheet === renderSleepSheet) renderSheet?.();
      }, 1000);
    } else if (timer.mode !== 'time' && sleepTick !== null) {
      win.clearInterval(sleepTick);
      sleepTick = null;
    }
  };

  // -- sheets
  const showSheet = (opener, title, content, render, className, initialFocus) => {
    closeSheet?.();
    renderSheet = render;
    render();
    opener.setAttribute('aria-expanded', 'true');
    closeSheet = openSheet(host, {
      title,
      content,
      className,
      initialFocus,
      onClose: () => {
        opener.setAttribute('aria-expanded', 'false');
        closeSheet = null;
        renderSheet = null;
      },
    });
  };

  let renderSleepSheet = null;

  const openSpeed = () => {
    const value = h(doc, 'output', { class: 'speed-value', 'aria-live': 'polite' });
    const minus = h(doc, 'button', { type: 'button', class: 'speed-step', 'aria-label': 'Slower', text: '−', onclick: () => player.setRate(stepRate(player.rate, -1)) });
    const plus = h(doc, 'button', { type: 'button', class: 'speed-step', 'aria-label': 'Faster', text: '+', onclick: () => player.setRate(stepRate(player.rate, +1)) });
    const range = h(doc, 'input', {
      type: 'range',
      class: 'speed-range',
      min: String(MIN_RATE),
      max: String(MAX_RATE),
      step: '0.1',
      'aria-label': 'Playback speed',
      oninput: (e) => player.setRate(Number(e.target.value)),
    });
    const chips = PRESETS.map((p) =>
      h(doc, 'button', { type: 'button', class: 'chip speed-chip', 'data-rate': String(p), text: presetLabel(p), onclick: () => player.setRate(p) }),
    );
    const content = h(doc, 'div', { class: 'speed-sheet' }, [
      h(doc, 'div', { class: 'speed-stepper' }, [minus, value, plus]),
      range,
      h(doc, 'div', { class: 'speed-scale', 'aria-hidden': 'true' }, [h(doc, 'span', { text: `${MIN_RATE}×` }), h(doc, 'span', { text: `${MAX_RATE}×` })]),
      h(doc, 'div', { class: 'speed-chips', role: 'group', 'aria-label': 'Presets' }, chips),
    ]);
    const render = () => {
      const r = player.rate;
      value.textContent = formatRate(r);
      if (Number(range.value) !== r) range.value = String(r);
      range.setAttribute('aria-valuetext', formatRate(r));
      minus.disabled = r <= MIN_RATE;
      plus.disabled = r >= MAX_RATE;
      const act = activePreset(r);
      for (const c of chips) {
        const on = Number(c.dataset.rate) === act;
        c.classList.toggle('is-active', on);
        c.setAttribute('aria-pressed', String(on));
      }
    };
    showSheet(speedBtn, 'Speed', content, render, 'sheet-speed', chips[PRESETS.indexOf(activePreset(player.rate))] ?? range);
  };

  const openSleep = () => {
    const status = h(doc, 'p', { class: 'sleep-status', 'aria-live': 'polite' });
    const opts = sleepOptions.map((o, k) =>
      h(doc, 'button', {
        type: 'button',
        class: 'chip sleep-option',
        text: o.label,
        onclick: () => {
          if (o.chapter) {
            timer.startChapter();
            watcher.reset(player.global, now());
          } else if (o.seconds > 0) timer.start(o.seconds);
          else timer.cancel();
          sleepChoice = timer.active ? k : -1;
          timer.setRunning(player.playing);
          renderSleep();
          closeSheet?.();
        },
      }),
    );
    const content = h(doc, 'div', { class: 'sleep-sheet' }, [status, h(doc, 'div', { class: 'sleep-options' }, opts)]);
    const render = () => {
      if (timer.mode === 'time') {
        status.textContent = `Pausing in ${formatClock(timer.remaining(), { ceil: true })}${player.playing ? '' : ' of listening (paused)'}.`;
      } else if (timer.mode === 'chapter') {
        status.textContent = 'Pausing at the end of this chapter.';
      } else {
        status.textContent = 'Pause playback after:';
      }
      sleepOptions.forEach((o, k) => {
        const on = timer.active ? k === sleepChoice : !o.chapter && !(o.seconds > 0);
        opts[k].classList.toggle('is-active', on);
        opts[k].setAttribute('aria-pressed', String(on));
      });
    };
    renderSleepSheet = render;
    showSheet(sleepBtn, 'Sleep timer', content, render, 'sheet-sleep', opts[0]);
  };

  // -- scrubbing
  const valueAt = (clientX) => {
    const r = track.getBoundingClientRect();
    const frac = r.width > 0 ? (clientX - r.left) / r.width : 0;
    return Math.min(1, Math.max(0, frac)) * total;
  };
  const showDrag = renderAt;
  on(slider, 'pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    slider.focus({ preventScroll: true });
    capture(slider, e.pointerId);
    dragging = { id: e.pointerId, value: valueAt(e.clientX) };
    slider.classList.add('is-dragging');
    showDrag(dragging.value);
  });
  on(slider, 'pointermove', (e) => {
    if (!dragging || e.pointerId !== dragging.id) return;
    dragging.value = valueAt(e.clientX);
    showDrag(dragging.value);
  });
  const endDrag = (e, commit) => {
    if (!dragging || e.pointerId !== dragging.id) return;
    const target = dragging.value;
    dragging = null;
    slider.classList.remove('is-dragging');
    if (commit) {
      showDrag(target); // hold the target until the seek reports back
      player.seekGlobal(target);
    } else {
      renderPosition();
    }
  };
  on(slider, 'pointerup', (e) => endDrag(e, true));
  on(slider, 'pointercancel', (e) => endDrag(e, false));
  on(slider, 'keydown', (e) => {
    const g = player.global;
    const steps = {
      ArrowLeft: -SKIP_SECONDS,
      ArrowDown: -SKIP_SECONDS,
      ArrowRight: SKIP_SECONDS,
      ArrowUp: SKIP_SECONDS,
      PageDown: -60,
      PageUp: 60,
    };
    let target = null;
    if (e.key in steps) target = g + steps[e.key];
    else if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = Math.max(0, total - 1);
    if (target === null) return;
    e.preventDefault(); // main.js skips keys that were already handled
    target = Math.min(total, Math.max(0, target));
    showDrag(target);
    player.seekGlobal(target);
  });

  on(leftBtn, 'click', () => {
    showTotal = !showTotal;
    renderAt(dragging ? dragging.value : player.global);
  });
  on(speedBtn, 'click', openSpeed);
  on(sleepBtn, 'click', openSleep);

  // -- player events
  on(player, 'position', (e) => {
    if (timer.mode === 'chapter' && watcher.update(e.detail.global, now(), player.rate)) {
      timer.chapterEnded();
    }
    timer.poll();
    renderPosition();
  });
  // A landed jump is never "playing to the end of the chapter": re-aim from where it landed.
  on(player, 'seek', (e) => {
    if (timer.mode === 'chapter') watcher.reset(e.detail.global, now());
  });
  on(player, 'statechange', () => {
    timer.setRunning(player.playing);
    renderPlay();
    renderSleep();
    renderSheet?.();
  });
  on(player, 'ratechange', () => {
    renderSpeed();
    renderPosition();
    renderSheet?.();
  });
  on(player, 'chapterchange', renderPosition);
  on(player, 'ended', () => {
    timer.cancel();
    renderSleep();
  });

  renderPosition();
  renderPlay();
  renderSpeed();
  renderSleep();

  return {
    destroy() {
      ac.abort();
      timer.cancel();
      if (sleepTick !== null) win.clearInterval(sleepTick);
      closeSheet?.({ instant: true });
      wrap.remove();
    },
  };
}
