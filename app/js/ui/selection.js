// The reader's own text selection (docs/design.md "Bookmarks"): while paused, a long press selects
// a word (or a bookmark's text) and this module draws what goes with it over the text: two drag
// handles at the ends and a small toolbar (Bookmark, Fix pronunciation, close). The native
// selection stays off while paused (iOS would select the whole page), so the handles are ours:
// pointer events with capture, hit-testing through the reader's caret lookup, word snapping,
// handles that swap when they cross, and auto-scroll near the top and bottom edges.
//
// The reader owns the selection itself (which text, the draft highlight); this module only
// places the handles and the toolbar and turns drags into new selections. The pure helpers at
// the top have no DOM access so node --test can cover them.

import { comparePos } from '../bookmarks.js';

/** @typedef {import('../bookmarks.js').TextPos} TextPos */
/** @typedef {{start:TextPos, end:TextPos}} Selection */

/** Auto-scroll starts this close (px) to the scroller's top or bottom edge while dragging. */
export const EDGE_PX = 56;
/** The fastest auto-scroll step per frame (px), reached at the edge itself. */
export const MAX_SCROLL_STEP = 18;
/** Room between the selection and the toolbar (px). */
export const BAR_GAP = 10;
/** How far a handle's knob reaches below its line (px): the toolbar goes below that. */
export const KNOB_DROP = 22;

/**
 * Where a dragged handle lands: the end that is not moving stays; the moving one goes to the word
 * under `hit` (its end when it is after the fixed end, its start when before; the handles swap
 * when they cross). A point between words is used as it is.
 * @param {TextPos} fixed  the other handle
 * @param {TextPos} hit    the text position under the drag point
 * @param {{start:number, end:number}|null} word  the word around `hit` in its sentence
 * @returns {(Selection & {moving:'start'|'end'})|null} null when the selection would be empty
 */
export function dragRange(fixed, hit, word) {
  const ahead = comparePos(hit, fixed) >= 0;
  const p = word ? { i: hit.i, off: ahead ? word.end : word.start } : { i: hit.i, off: hit.off };
  const [start, end] = ahead ? [fixed, p] : [p, fixed];
  if (comparePos(start, end) >= 0) return null;
  return { start, end, moving: ahead ? 'end' : 'start' };
}

/**
 * Auto-scroll speed for a drag point: negative (up) near the top edge, positive near the bottom,
 * faster closer to (or past) the edge; 0 elsewhere.
 */
export function autoScrollStep(y, top, bottom, edge = EDGE_PX, max = MAX_SCROLL_STEP) {
  if (!(bottom - top > edge * 2)) return 0;
  if (y < top + edge) return -Math.ceil(max * Math.min(1, (top + edge - y) / edge));
  if (y > bottom - edge) return Math.ceil(max * Math.min(1, (y - (bottom - edge)) / edge));
  return 0;
}

/**
 * The toolbar's top (same coordinates as the arguments): above the selection when there is room
 * in view, else below it (under the end handle's knob). While the selection is on screen the bar
 * is kept inside the view.
 */
export function toolbarTop({ selTop, selBottom, viewTop, viewBottom, barHeight, gap = BAR_GAP, drop = KNOB_DROP }) {
  const above = selTop - gap - barHeight;
  let y = above >= viewTop + gap ? above : selBottom + drop + gap;
  if (selBottom > viewTop && selTop < viewBottom) {
    y = Math.max(viewTop + gap, Math.min(y, viewBottom - barHeight - gap));
  }
  return y;
}

/** The toolbar's left: centred on `center`, kept `gap` inside [left, right]. */
export function toolbarLeft({ center, left, right, barWidth, gap = BAR_GAP }) {
  const x = center - barWidth / 2;
  return Math.max(left + gap, Math.min(x, right - barWidth - gap));
}

const ICON_CLOSE =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

/**
 * Mount the selection overlay in the reader's scroll container (it scrolls with the text).
 * @param {HTMLElement} scroller  must be positioned (reader.css)
 * @param {{
 *   hitTest:(x:number, y:number) => TextPos|null,
 *   wordAt:(pos:TextPos) => {start:number, end:number}|null,
 *   rects:(sel:Selection) => {first:DOMRect, last:DOMRect, box:DOMRect}|null,
 *   onChange:(sel:Selection) => void,
 *   onAction:(kind:'bookmark'|'fix'|'close') => void,
 *   onAutoScroll?:() => void,
 * }} o
 *   `hitTest`: the text position under a viewport point (null: not in the part's sentences);
 *   `rects`: the selection's first and last line boxes and its bounding box, viewport coordinates.
 * @returns {{show(sel:Selection, o:{label:string, bookmark:boolean, fix:boolean}):void, hide():void,
 *   place():void, owns(target:any):boolean, readonly dragging:boolean, destroy():void}}
 */
export function createSelectionUi(scroller, { hitTest, wordAt, rects, onChange, onAction, onAutoScroll = null }) {
  const doc = scroller.ownerDocument;
  const win = doc.defaultView;
  const raf = win?.requestAnimationFrame?.bind(win) ?? ((cb) => setTimeout(cb, 16));
  const cancelRaf = win?.cancelAnimationFrame?.bind(win) ?? clearTimeout;

  const handle = (which) => {
    const el = doc.createElement('div');
    el.className = 'reader__handle reader__selui';
    el.setAttribute('aria-hidden', 'true');
    el.dataset.which = which;
    const stem = doc.createElement('span');
    stem.className = 'reader__handle-stem';
    const knob = doc.createElement('span');
    knob.className = 'reader__handle-knob';
    // The 44 px touch target around the knob (the stem over the text stays pressable).
    const grip = doc.createElement('span');
    grip.className = 'reader__handle-grip';
    el.append(stem, knob, grip);
    el.hidden = true;
    return el;
  };
  let hStart = handle('start');
  let hEnd = handle('end');

  const button = (cls, label, html = null) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = `reader__selbtn ${cls}`;
    if (html) {
      b.innerHTML = html;
      b.setAttribute('aria-label', label);
    } else b.textContent = label;
    return b;
  };
  const bar = doc.createElement('div');
  bar.className = 'reader__selbar reader__selui';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Selected text');
  const bBookmark = button('reader__selbtn--bookmark', 'Bookmark');
  const bFix = button('reader__selbtn--fix', 'Fix pronunciation');
  const bClose = button('reader__selbtn--close', 'Clear selection', ICON_CLOSE);
  bar.append(bBookmark, bFix, bClose);
  bar.hidden = true;
  scroller.append(hStart, hEnd, bar);

  /** @type {Selection|null} */
  let sel = null;
  /** @type {{which:'start'|'end', id:number, el:any, dx:number, dy:number, x:number, y:number}|null} */
  let drag = null;
  let scrollFrame = 0;
  let placeFrame = 0;

  const act = (kind) => (e) => {
    e.stopPropagation?.();
    onAction(kind);
  };
  const onBookmark = act('bookmark');
  const onFix = act('fix');
  const onClose = act('close');
  bBookmark.addEventListener('click', onBookmark);
  bFix.addEventListener('click', onFix);
  bClose.addEventListener('click', onClose);

  // ---- placing ---------------------------------------------------------------------------------
  function place() {
    if (!sel) return;
    const r = rects(sel);
    if (!r) return;
    const s = scroller.getBoundingClientRect();
    // Scroll-content coordinates: the overlay lives inside the scroller.
    const ox = (scroller.scrollLeft || 0) - s.left;
    const oy = (scroller.scrollTop || 0) - s.top;
    const put = (el, x, top, height) => {
      el.style.left = `${Math.round(x + ox)}px`;
      el.style.top = `${Math.round(top + oy)}px`;
      el.style.setProperty('--line', `${Math.round(height)}px`);
      el.hidden = false;
    };
    put(hStart, r.first.left, r.first.top, r.first.height);
    put(hEnd, r.last.right, r.last.top, r.last.height);
    if (bar.hidden) return;
    const top = toolbarTop({
      selTop: r.first.top,
      selBottom: r.last.bottom,
      viewTop: s.top,
      viewBottom: s.bottom,
      barHeight: bar.offsetHeight || 44,
    });
    const left = toolbarLeft({ center: r.box.left + r.box.width / 2, left: s.left, right: s.right, barWidth: bar.offsetWidth || 0 });
    bar.style.left = `${Math.round(left + ox)}px`;
    bar.style.top = `${Math.round(top + oy)}px`;
  }

  // Paragraphs far from view are laid out late (content-visibility), so text can move under the
  // overlay while scrolling: re-place once per frame.
  function placeSoon() {
    if (!sel || placeFrame) return;
    placeFrame = raf(() => {
      placeFrame = 0;
      place();
    });
  }

  // ---- dragging a handle -----------------------------------------------------------------------
  function track() {
    if (!drag || !sel) return;
    const hit = hitTest(drag.x + drag.dx, drag.y + drag.dy);
    if (!hit) return;
    const fixed = drag.which === 'start' ? sel.end : sel.start;
    const next = dragRange(fixed, hit, wordAt(hit));
    if (!next) return;
    if (next.moving !== drag.which) {
      // Crossed over: the dragged handle is now the other end.
      [hStart, hEnd] = [hEnd, hStart];
      hStart.dataset.which = 'start';
      hEnd.dataset.which = 'end';
      drag.which = next.moving;
    }
    if (comparePos(next.start, sel.start) === 0 && comparePos(next.end, sel.end) === 0) return;
    onChange({ start: next.start, end: next.end });
  }

  function autoScroll() {
    scrollFrame = 0;
    if (!drag) return;
    const s = scroller.getBoundingClientRect();
    const step = autoScrollStep(drag.y, s.top, s.bottom);
    if (!step) return;
    const before = scroller.scrollTop;
    scroller.scrollTop = before + step;
    if (scroller.scrollTop === before) return; // at the end
    onAutoScroll?.();
    track();
    scrollFrame = raf(autoScroll);
  }

  const onDown = (e) => {
    if (!sel || (e.button ?? 0) > 0) return;
    const el = e.currentTarget ?? (e.target?.closest?.('.reader__handle') || null);
    if (!el) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    const r = rects(sel);
    if (!r) return;
    const which = el === hStart ? 'start' : 'end';
    // Hit-test where the text is, not under the finger: the grab offset is kept for the drag, so
    // the point stays on the line above the knob, in view.
    const line = which === 'start' ? r.first : r.last;
    const px = which === 'start' ? line.left : line.right;
    const py = line.top + line.height / 2;
    drag = { which, id: e.pointerId, el, dx: px - e.clientX, dy: py - e.clientY, x: e.clientX, y: e.clientY };
    try {
      el.setPointerCapture?.(e.pointerId);
    } catch {
      // A synthetic or already-ended pointer: the drag still works while it stays on the handle.
    }
    bar.classList.add('is-hidden');
  };
  const onMove = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.preventDefault?.();
    drag.x = e.clientX;
    drag.y = e.clientY;
    track();
    if (!scrollFrame) scrollFrame = raf(autoScroll);
  };
  const onUp = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    try {
      drag.el.releasePointerCapture?.(e.pointerId);
    } catch {
      // Already released.
    }
    drag = null;
    if (scrollFrame) cancelRaf(scrollFrame);
    scrollFrame = 0;
    bar.classList.remove('is-hidden');
    place();
  };
  // The click that ends a drag must not reach the reader (it would clear the selection or seek).
  const stop = (e) => e.stopPropagation?.();
  for (const el of [hStart, hEnd]) {
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('click', stop);
  }
  scroller.addEventListener('scroll', placeSoon, { passive: true });
  win?.addEventListener?.('resize', placeSoon);

  return {
    get dragging() {
      return drag !== null;
    },
    show(next, { label, bookmark, fix }) {
      sel = next;
      bBookmark.textContent = label;
      bBookmark.hidden = !bookmark;
      bFix.hidden = !fix;
      bar.hidden = false;
      place();
    },
    hide() {
      sel = null;
      drag = null;
      if (scrollFrame) cancelRaf(scrollFrame);
      if (placeFrame) cancelRaf(placeFrame);
      scrollFrame = placeFrame = 0;
      hStart.hidden = hEnd.hidden = bar.hidden = true;
      bar.classList.remove('is-hidden');
    },
    place,
    owns(target) {
      return !!target?.closest?.('.reader__selui') && scroller.contains(target);
    },
    destroy() {
      this.hide();
      for (const el of [hStart, hEnd]) {
        el.removeEventListener('pointerdown', onDown);
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
        el.removeEventListener('click', stop);
        el.remove();
      }
      bBookmark.removeEventListener('click', onBookmark);
      bFix.removeEventListener('click', onFix);
      bClose.removeEventListener('click', onClose);
      bar.remove();
      scroller.removeEventListener('scroll', placeSoon);
      win?.removeEventListener?.('resize', placeSoon);
    },
  };
}
