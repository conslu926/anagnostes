// Reader view (ARCHITECTURE §4.6): the text of the current part, the playing sentence
// highlighted and kept in view, tap a sentence to jump there. Footnotes are shown dimmed and
// are never highlighted or tappable. While paused, a long press selects the word under the finger
// (or the bookmark it is on) with our own selection: drag handles and a toolbar to bookmark the
// text or fix its pronunciation (ui/selection.js); while playing nothing but the browser handles a
// long press. Bookmarks (§2.8) are drawn over exactly the text they cover in their colour (the CSS
// Custom Highlight API; without it, a tint on every sentence they touch) and, with a note, a
// small note marker after them.
//
// The pure helpers at the top have no DOM access so node --test can cover them; nothing here
// touches `document` until createReader() is called.
//
// Layout contract: the element given to createReader() must have a bounded height (e.g. a
// flex child with `flex: 1; min-height: 0`); the reader scrolls inside it.

import {
  COLORS,
  colorOf,
  partRanges,
  paintSegments,
  rangesAt,
  exactRange,
  rangeBetween,
  rangeStart,
  rangeEnd,
  rangeText,
  sentenceRange,
  comparePos,
} from '../bookmarks.js';
import { noteMarker } from './bookmarks.js';
import { createSelectionUi } from './selection.js';

/** @typedef {import('../formats.js').Timing} Timing */
/** @typedef {import('../formats.js').TocEntry} TocEntry */
/** @typedef {import('../formats.js').SentenceBlock} SentenceBlock */

/**
 * @typedef {{kind:'heading', level:number, tag:string, paragraph:number, sentence:SentenceBlock}} HeadingSection
 * @typedef {{kind:'paragraph', paragraph:number, sentences:SentenceBlock[]}} ParagraphSection
 * @typedef {{kind:'footnote', paragraph:number, text:string}} FootnoteSection
 * @typedef {HeadingSection|ParagraphSection|FootnoteSection} Section
 */

/** Where the current sentence's top should sit, as a fraction of the scroll area's height. */
export const ANCHOR = 0.35;
/** The current sentence is left alone while it stays inside this band of the view. */
export const COMFORT_TOP = 0.1;
export const COMFORT_BOTTOM = 0.7;
/** Auto-scroll resumes after this long with no scroll interaction while playing. */
export const RESUME_AFTER_MS = 8000;
/** After an instant jump, re-measure once if the sentence landed this far (px) off target. */
export const SETTLE_PX = 2;

/**
 * Sentence index -> heading level for the TOC entries in `part`. When several entries point at
 * one sentence ("Part I" and "Chapter 1" at sentence 0) the top level wins.
 * @param {TocEntry[]} toc
 * @param {number} part
 * @returns {Map<number, number>}
 */
export function headingLevels(toc, part) {
  const out = new Map();
  for (const e of toc ?? []) {
    if (e.part !== part) continue;
    const prev = out.get(e.sentence);
    if (prev === undefined || e.level < prev) out.set(e.sentence, e.level);
  }
  return out;
}

/** TOC level -> heading element: 0 -> h2, 1 -> h3, deeper -> h4. */
export function headingTag(level) {
  return `h${Math.min(4, 2 + Math.max(0, level | 0))}`;
}

/**
 * Group a part's blocks into what the reader renders, in reading order: headings (a sentence a
 * TOC entry points at, in its own block), paragraphs (consecutive sentences sharing a
 * `paragraph` index) and footnotes. A footnote is placed after the paragraph it belongs to,
 * even when the writer put it between that paragraph's sentences; one whose paragraph has no
 * sentences (endnotes) stays where it is.
 * @param {Timing|undefined} timing
 * @param {TocEntry[]} toc
 * @param {number} part
 * @returns {Section[]}
 */
export function layoutPart(timing, toc, part) {
  if (!timing) return [];
  const levels = headingLevels(toc, part);
  /** @type {Section[]} */
  const out = [];
  /** @type {ParagraphSection|null} */
  let cur = null;
  /** @type {FootnoteSection[]} */
  let pending = [];
  const flush = () => {
    if (cur) out.push(cur);
    cur = null;
    if (pending.length) out.push(...pending);
    pending = [];
  };
  for (const b of timing.blocks) {
    if (b.type === 'footnote') {
      const note = { kind: 'footnote', paragraph: b.paragraph, text: b.text };
      if (cur && cur.paragraph === b.paragraph) pending.push(note);
      else {
        flush();
        out.push(note);
      }
      continue;
    }
    const level = levels.get(b.i);
    if (level !== undefined) {
      flush();
      out.push({ kind: 'heading', level, tag: headingTag(level), paragraph: b.paragraph, sentence: b });
      continue;
    }
    if (cur && cur.paragraph === b.paragraph) {
      cur.sentences.push(b);
    } else {
      flush();
      cur = { kind: 'paragraph', paragraph: b.paragraph, sentences: [b] };
    }
  }
  flush();
  return out;
}

/**
 * The scrollTop that brings the current sentence comfortably into view, or null when it is
 * already comfortable. All values are in scroll-content pixels (elTop is relative to the top
 * of the scrolled content, not the viewport).
 * @param {{elTop:number, elHeight:number, scrollTop:number, viewHeight:number, scrollHeight:number,
 *   anchor?:number, comfortTop?:number, comfortBottom?:number}} g
 * @returns {number|null}
 */
export function autoScrollTarget({
  elTop,
  elHeight,
  scrollTop,
  viewHeight,
  scrollHeight,
  anchor = ANCHOR,
  comfortTop = COMFORT_TOP,
  comfortBottom = COMFORT_BOTTOM,
}) {
  if (!(viewHeight > 0)) return null;
  const top = elTop - scrollTop;
  const bottom = top + elHeight;
  const bandTop = comfortTop * viewHeight;
  const bandBottom = comfortBottom * viewHeight;
  // A sentence taller than the band is comfortable once its start is between the band top and
  // the anchor: reading starts at its first line.
  const tall = elHeight > bandBottom - bandTop;
  const comfortable = tall
    ? top >= bandTop && top <= anchor * viewHeight
    : top >= bandTop && bottom <= bandBottom;
  if (comfortable) return null;
  const want = elTop - (tall ? bandTop : anchor * viewHeight);
  const max = Math.max(0, scrollHeight - viewHeight);
  const target = Math.round(Math.min(Math.max(0, want), max));
  return Math.abs(target - scrollTop) < 1 ? null : target;
}

/**
 * Smooth scrolling for short moves; instant for big jumps (more than a screen) and for users
 * who prefer reduced motion.
 * @returns {'smooth'|'auto'}
 */
export function scrollBehavior(from, to, viewHeight, reducedMotion) {
  if (reducedMotion) return 'auto';
  return Math.abs(to - from) > viewHeight ? 'auto' : 'smooth';
}

/**
 * Should a paused auto-scroll start following again? A seek always resumes (the player's
 * `seek` event); otherwise only a quiet spell while playing does.
 * @param {{paused:boolean, playing:boolean, seeked?:boolean, lastInteraction:number, now:number,
 *   after?:number}} s
 */
export function shouldResume({ paused, playing, seeked = false, lastInteraction, now, after = RESUME_AFTER_MS }) {
  if (!paused) return false;
  if (seeked) return true;
  return playing && now - lastInteraction >= after;
}

/**
 * Does an instant scroll need a second pass? Paragraphs far from the view are skipped by
 * `content-visibility: auto` and measured at their placeholder height, so a long jump can land
 * a little off once the paragraphs around the target are laid out for real.
 * @param {number|null} target  autoScrollTarget() measured after the jump
 * @param {number} scrollTop
 */
export function needsSettle(target, scrollTop, tolerance = SETTLE_PX) {
  return target !== null && Math.abs(target - scrollTop) > tolerance;
}

/** A long press on a word (paused only) selects it; same timing as the tiles. */
export const LONG_PRESS_MS = 550;
export const MOVE_CANCEL_PX = 10;
/** A native selection made during a press at least this old counts as the long press (iOS). */
export const NATIVE_PRESS_MS = 350;

const WORD_CHAR = /[\p{L}\p{N}\p{M}'’-]/u;
const EDGE_CHAR = /['’-]/u;
// French elision: "l’abbaye" -> "abbaye", "qu’il" -> "il".
const ELISION = /^(?:[cdjlmnst]|qu|jusqu|lorsqu|puisqu)['’](?=\p{L})/iu;

/**
 * Where the word around a caret offset is: letters, digits, apostrophes and hyphens inside a
 * word; leading and trailing apostrophes/hyphens left out. A caret just after a word belongs to
 * that word.
 * @param {string} text
 * @param {number} offset
 * @returns {{start:number, end:number}|null} null when the caret is not on a word
 */
export function wordBounds(text, offset) {
  const s = String(text ?? '');
  let i = Math.max(0, Math.min(Number.isFinite(offset) ? Math.floor(offset) : 0, s.length));
  if ((i >= s.length || !WORD_CHAR.test(s[i])) && i > 0 && WORD_CHAR.test(s[i - 1])) i--;
  if (i >= s.length || !WORD_CHAR.test(s[i])) return null;
  let a = i;
  let b = i + 1;
  while (a > 0 && WORD_CHAR.test(s[a - 1])) a--;
  while (b < s.length && WORD_CHAR.test(s[b])) b++;
  while (a < b && EDGE_CHAR.test(s[a])) a++;
  while (b > a && EDGE_CHAR.test(s[b - 1])) b--;
  return a < b ? { start: a, end: b } : null;
}

/**
 * The word around a caret offset in a text node's text (see wordBounds). French items also drop
 * an elided article ("l’", "qu’").
 * @param {string} text
 * @param {number} offset
 * @param {string} [lang]
 * @returns {string} '' when the caret is not on a word
 */
export function wordAt(text, offset, lang = '') {
  const w = wordBounds(text, offset);
  if (!w) return '';
  const word = String(text).slice(w.start, w.end);
  return String(lang).toLowerCase().startsWith('fr') ? word.replace(ELISION, '') : word;
}

/** The longest text "Fix pronunciation" takes (§2.7 written form). */
export const MAX_FIX_TEXT = 60;

/**
 * What "Fix pronunciation" gets from a selection: the text with the punctuation and spaces
 * around it trimmed (and, in French, an elided article dropped); '' when it is too long, spans
 * lines, or holds no letter or digit.
 * @param {string} text
 * @param {string} [lang]
 */
export function fixText(text, lang = '') {
  let t = String(text ?? '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (!t || /[\r\n]/.test(text) || t.length > MAX_FIX_TEXT) return '';
  if (String(lang).toLowerCase().startsWith('fr')) t = t.replace(ELISION, '');
  return t;
}

// Keys that scroll a focused scroll container.
const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
]);

/**
 * Mount the reader in `root`.
 * @param {HTMLElement} root
 * @param {{manifest: import('../formats.js').Manifest, timeline: import('../timeline.js').Timeline,
 *   player: import('../player.js').Player, onWordPress?: (word:string) => void,
 *   onBookmarkRange?: (s:{part:number, range:import('../bookmarks.js').TextRange, text:string,
 *     bookmark:import('../bookmarks.js').Bookmark|null}) => void,
 *   getBookmarks?: (part:number) => Iterable<import('../bookmarks.js').Bookmark>,
 *   onBookmarkOpen?: (id:string) => void}} o
 *   A long press while paused selects text when either callback is given (omit both to keep long
 *   presses native). The toolbar's Bookmark calls `onBookmarkRange` (`bookmark`: the one covering
 *   exactly this text, to edit; `text`: the covered text); Fix pronunciation (a selection within
 *   one sentence, ≤ 60 chars) calls `onWordPress` with the selected text.
 *   `getBookmarks(part)`: the part's bookmarks (a Map by sentence is accepted too);
 *   `onBookmarkOpen(id)`: a tap on a note marker. Call refreshBookmarks() after a change.
 * @returns {{destroy(): void, refreshBookmarks(): void}}
 */
export function createReader(
  root,
  { manifest, timeline, player, onWordPress = null, onBookmarkRange = null, getBookmarks = null, onBookmarkOpen = null },
) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const now = () => (win?.performance ? win.performance.now() : Date.now());
  const motionQuery = win?.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;

  root.classList.add('reader');
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', manifest.title ? `Text of ${manifest.title}` : 'Text');
  if (manifest.language) root.setAttribute('lang', manifest.language);

  const scroller = doc.createElement('div');
  scroller.className = 'reader__scroll';
  // Focusable so keyboard users can scroll the text; sentences themselves are not tab stops.
  scroller.tabIndex = 0;
  const article = doc.createElement('div');
  article.className = 'reader__text';
  scroller.append(article);

  const back = doc.createElement('button');
  back.type = 'button';
  back.className = 'reader__back';
  back.hidden = true;
  back.innerHTML =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">' +
    '<path d="M12 5v14M6 13l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.2" ' +
    'stroke-linecap="round" stroke-linejoin="round"/></svg><span>Back to current</span>';
  root.append(scroller, back);

  /** @type {HTMLElement[]} span per sentence index of the rendered part */
  let spans = [];
  let renderedPart = 0;
  let noteMarks = []; // the note markers in the rendered part (bookmarks with a note)
  let texts = []; // sentence texts of the rendered part (bookmark offsets count in these)
  /** @type {import('../bookmarks.js').RangedBookmark[]} */
  let ranged = []; // the rendered part's bookmarks with their ranges, older first
  /** @type {{start:import('../bookmarks.js').TextPos, end:import('../bookmarks.js').TextPos}|null} */
  let selection = null; // our own selection (paused only)
  let draftSpans = []; // fallback draft tint
  let current = -1;
  let following = true; // auto-scroll on
  let lastInteraction = 0;
  let selectionAtDown = false;
  let settleFrame = 0;
  const raf = win?.requestAnimationFrame?.bind(win) ?? ((cb) => setTimeout(cb, 16));
  const cancelRaf = win?.cancelAnimationFrame?.bind(win) ?? clearTimeout;

  function sentenceSpan(s) {
    const span = doc.createElement('span');
    span.className = 'reader__s';
    span.dataset.part = String(renderedPart);
    span.dataset.i = String(s.i);
    span.textContent = s.text;
    spans[s.i] = span;
    return span;
  }

  function render(part) {
    clearSelection();
    renderedPart = part;
    spans = [];
    current = -1;
    const timing = timeline.timing(part);
    texts = timing?.sentences?.map((s) => s.text) ?? [];
    const sections = layoutPart(timing, manifest.toc, part);
    const frag = doc.createDocumentFragment();
    for (const sec of sections) {
      if (sec.kind === 'heading') {
        const h = doc.createElement(sec.tag);
        h.className = 'reader__h';
        h.append(sentenceSpan(sec.sentence));
        frag.append(h);
      } else if (sec.kind === 'paragraph') {
        const p = doc.createElement('p');
        p.className = 'reader__p';
        sec.sentences.forEach((s, k) => {
          if (k > 0) p.append(' ');
          p.append(sentenceSpan(s));
        });
        frag.append(p);
      } else {
        const n = doc.createElement('p');
        n.className = 'reader__note';
        n.textContent = sec.text;
        frag.append(n);
      }
    }
    article.replaceChildren(frag);
    scroller.scrollTop = 0;
    applyBookmarks();
  }

  // ---- bookmarks and the draft: drawn over their exact text --------------------------------------
  // The Custom Highlight API paints ranges without touching the DOM; one highlight per colour, fed
  // with non-overlapping pieces (paintSegments), so the newest bookmark is on top. Without it,
  // every sentence a bookmark touches gets the old whole-sentence tint.
  const registry = win?.CSS?.highlights ?? null;
  const HighlightCtor = win?.Highlight ?? null;
  const useHighlights = !!registry && typeof HighlightCtor === 'function' && typeof doc.createRange === 'function';
  const HL_DRAFT = 'bm-draft';
  const hlName = (color) => `bm-${color}`;

  function setHighlight(name, ranges, priority = 0) {
    if (!useHighlights) return;
    if (!ranges.length) {
      registry.delete(name);
      return;
    }
    const hl = new HighlightCtor(...ranges);
    hl.priority = priority;
    registry.set(name, hl);
  }

  /** The text nodes of an element, in order (a sentence span normally has one). */
  function textNodes(el) {
    const out = [];
    const walk = (n) => {
      for (const c of n?.childNodes ?? []) {
        if (c.nodeType === 3) out.push(c);
        else walk(c);
      }
    };
    walk(el);
    return out;
  }

  /** The DOM point of character `off` of sentence i: [node, offset in node]. */
  function domPoint(i, off) {
    const span = spans[i];
    let rest = off;
    let last = null;
    for (const t of textNodes(span)) {
      const n = t.data.length;
      if (rest <= n) return [t, rest];
      rest -= n;
      last = t;
    }
    return last ? [last, last.data.length] : [span, 0];
  }

  /** A DOM Range for a text range of the rendered part, or null. */
  function domRange(r) {
    if (!spans[r.sentence] || !spans[r.endSentence]) return null;
    try {
      const range = doc.createRange();
      range.setStart(...domPoint(r.sentence, r.from));
      range.setEnd(...domPoint(r.endSentence, r.to));
      return range;
    } catch {
      return null;
    }
  }

  function paintBookmarks() {
    for (const span of spans) {
      if (span?.classList.contains('is-bm')) {
        span.classList.remove('is-bm');
        delete span.dataset.bm;
      }
    }
    if (useHighlights) {
      const by = new Map(COLORS.map((c) => [c, []]));
      for (const seg of paintSegments(ranged)) {
        const r = domRange(seg);
        if (r) by.get(seg.color).push(r);
      }
      for (const [c, rs] of by) setHighlight(hlName(c), rs);
      return;
    }
    // Older first: the newest bookmark on a sentence sets its colour.
    for (const { bookmark, range } of ranged) {
      for (let i = range.sentence; i <= range.endSentence; i++) {
        const span = spans[i];
        if (!span) continue;
        span.classList.add('is-bm');
        span.dataset.bm = colorOf(bookmark);
      }
    }
  }

  /** Draw the rendered part's bookmarks and put note markers after their last sentence. */
  function applyBookmarks() {
    for (const old of noteMarks) old.remove();
    noteMarks = [];
    ranged = [];
    if (typeof getBookmarks === 'function') {
      try {
        const got = getBookmarks(renderedPart) ?? [];
        ranged = partRanges(got instanceof Map ? got.values() : got, texts).filter(
          ({ range }) => spans[range.sentence] && spans[range.endSentence],
        );
      } catch {
        ranged = [];
      }
    }
    paintBookmarks();
    const lastAfter = new Map();
    for (const { bookmark, range } of ranged) {
      if (!bookmark.note) continue;
      const mark = noteMarker(doc, bookmark);
      (lastAfter.get(range.endSentence) ?? spans[range.endSentence]).after(mark);
      lastAfter.set(range.endSentence, mark);
      noteMarks.push(mark);
    }
    if (selection) showSelection(); // "Edit bookmark" may have changed
  }

  function setCurrent(i) {
    if (i === current) return;
    const old = spans[current];
    if (old) {
      old.classList.remove('is-current');
      old.removeAttribute('aria-current');
    }
    current = i;
    const span = spans[i];
    if (span) {
      span.classList.add('is-current');
      span.setAttribute('aria-current', 'true');
    }
  }

  // Measured from live rects, never cached offsets: with content-visibility the layout of
  // skipped paragraphs changes as they come into view.
  function currentTarget() {
    const span = spans[current];
    if (!span) return null;
    const sRect = scroller.getBoundingClientRect();
    const r = span.getBoundingClientRect();
    const scrollTop = scroller.scrollTop;
    return autoScrollTarget({
      elTop: r.top - sRect.top + scrollTop,
      elHeight: r.height,
      scrollTop,
      viewHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
    });
  }

  function scrollToCurrent({ instant = false } = {}) {
    if (!following) return;
    const target = currentTarget();
    if (target === null) return;
    const scrollTop = scroller.scrollTop;
    const behavior = instant
      ? 'auto'
      : scrollBehavior(scrollTop, target, scroller.clientHeight, !!motionQuery?.matches);
    scroller.scrollTo({ top: target, behavior });
    if (behavior === 'auto') settleSoon();
  }

  function settleSoon() {
    if (settleFrame) cancelRaf(settleFrame);
    settleFrame = raf(() => {
      settleFrame = 0;
      if (!following) return;
      const target = currentTarget();
      if (needsSettle(target, scroller.scrollTop)) scroller.scrollTo({ top: target, behavior: 'auto' });
    });
  }

  function pauseFollowing() {
    lastInteraction = now();
    if (!following) return;
    following = false;
    back.hidden = false;
    pointBack();
  }

  // The button's arrow points to where the current sentence is.
  function pointBack() {
    const span = spans[current];
    const up = !!span && span.getBoundingClientRect().bottom < scroller.getBoundingClientRect().top;
    back.classList.toggle('is-up', up);
  }

  function resumeFollowing({ instant = false } = {}) {
    following = true;
    back.hidden = true;
    scrollToCurrent({ instant });
  }

  // ---- player events ----------------------------------------------------------------------------
  function show(part, sentence, { instant = false } = {}) {
    if (part !== renderedPart) {
      render(part);
      instant = true;
    }
    if (sentence !== current) {
      setCurrent(sentence);
      if (following) scrollToCurrent({ instant });
      else pointBack();
    }
  }

  function follow() {
    following = true;
    back.hidden = true;
  }

  const onPosition = (e) => {
    const d = e.detail;
    // A new part replaces the text, so the reader's scroll position means nothing any more.
    const newPart = d.part !== renderedPart;
    if (newPart || shouldResume({ paused: !following, playing: player.playing, lastInteraction, now: now() })) {
      follow();
      show(d.part, d.sentence);
      scrollToCurrent();
      return;
    }
    show(d.part, d.sentence);
  };

  // Every jump (tap, skip, next/previous sentence, TOC, scrubbing, lock screen) lands here.
  const onSeek = (e) => {
    const { part, offset } = e.detail;
    follow();
    show(part, timeline.sentenceAt(part, offset));
    scrollToCurrent();
  };

  const onPartChange = (e) => {
    const part = e.detail.part;
    follow();
    show(part, timeline.sentenceAt(part, player.offset), { instant: true });
  };

  // ---- user input -------------------------------------------------------------------------------
  const onUserScroll = () => pauseFollowing();
  const onScroll = () => {
    // Momentum after a flick keeps the pause fresh; programmatic scrolls happen only while
    // following, so they never land here.
    if (following) return;
    lastInteraction = now();
    pointBack();
  };
  const onKeyDown = (e) => {
    if (e.target === scroller && SCROLL_KEYS.has(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey) {
      pauseFollowing();
    }
  };
  const onPointerDown = (e) => {
    // iOS often sends no click after a long press: a press anywhere in the reader starts afresh,
    // so the next tap outside the text is not swallowed.
    if (!article.contains(e.target)) suppressClick = false;
    const sel = win?.getSelection?.();
    selectionAtDown = !!sel && !sel.isCollapsed;
    // Grabbing the scrollbar: the press lands on the scroll container itself.
    if (e.target === scroller && e.pointerType === 'mouse') pauseFollowing();
  };
  const onClick = (e) => {
    const target = e.target instanceof win.Element ? e.target : null;
    // The toolbar and the handles handle their own taps.
    if (target && selUi?.owns(target)) return;
    // A keyboard or VoiceOver activation (detail 0) is never the end of a long press.
    if (suppressClick && e.detail !== 0) {
      suppressClick = false;
      return;
    }
    const mark = target ? target.closest('.bm-note-mark') : null;
    if (mark && article.contains(mark)) {
      clearSelection();
      onBookmarkOpen?.(mark.dataset.bookmark);
      return;
    }
    // With our selection up, a tap is never a jump: outside the selection it clears it.
    if (selection) {
      const pos = Number.isFinite(e.clientX) ? posAt(e.clientX, e.clientY) : null;
      if (!pos || comparePos(pos, selection.start) < 0 || comparePos(pos, selection.end) > 0) clearSelection();
      return;
    }
    const sel = win?.getSelection?.();
    // A tap that dismisses a selection, or a drag that made one, is not a jump.
    if (selectionAtDown || (sel && !sel.isCollapsed)) {
      selectionAtDown = false;
      return;
    }
    const span = e.target instanceof win.Element ? e.target.closest('.reader__s') : null;
    if (!span || !article.contains(span)) return;
    const part = Number(span.dataset.part);
    const i = Number(span.dataset.i);
    if (!Number.isInteger(part) || !Number.isInteger(i)) return;
    player.seekSentence(part, i); // its `seek` event resumes following
  };
  const onBack = (e) => {
    e.stopPropagation();
    resumeFollowing();
  };

  // ---- long press: our own selection (paused only) ------------------------------------------------
  // While playing nothing is done with a press, so the browser's own long press (text selection)
  // is untouched; while paused a long press is ours, and the text is not selectable at all (iOS
  // would otherwise select the whole page): the selection, its handles and toolbar are ours.
  let press = null;
  let suppressClick = false;
  const pressable = typeof onBookmarkRange === 'function' || typeof onWordPress === 'function';
  const fixable = () => pressable && !player.playing;
  const markFixable = () => article.classList.toggle('is-fixable', fixable());
  const cancelPress = () => {
    if (press) clearTimeout(press.timer);
    press = null;
  };

  /** The caret under a point (Safari has caretRangeFromPoint): {node, offset} or null. */
  function caretAt(x, y) {
    // WebKit puts no caret in user-select: none text, so the text is selectable again for the
    // length of this call only (synchronous: nothing is drawn, iOS cannot start a selection).
    const locked = article.classList.contains('is-fixable');
    if (locked) article.classList.remove('is-fixable');
    try {
      if (typeof doc.caretPositionFromPoint === 'function') {
        const p = doc.caretPositionFromPoint(x, y);
        return p?.offsetNode ? { node: p.offsetNode, offset: p.offset ?? 0 } : null;
      }
      if (typeof doc.caretRangeFromPoint === 'function') {
        const r = doc.caretRangeFromPoint(x, y);
        return r?.startContainer ? { node: r.startContainer, offset: r.startOffset ?? 0 } : null;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (locked) markFixable();
    }
  }

  /** Character offset in a sentence span of `offset` within its text node `node`. */
  function offsetIn(span, node, offset) {
    let before = 0;
    for (const t of textNodes(span)) {
      if (t === node) return before + offset;
      before += t.data.length;
    }
    return offset; // a span with one text node the walk did not see
  }

  /**
   * The text position under a viewport point in the rendered part's sentences, or null (a
   * footnote, a margin). The space between two sentences counts as the end of the first.
   * @returns {import('../bookmarks.js').TextPos|null}
   */
  function posAt(x, y) {
    const c = caretAt(x, y);
    const node = c?.node;
    if (!node || node.nodeType !== 3 || !article.contains(node)) return null;
    const span = node.parentElement?.closest?.('.reader__s');
    if (span) {
      const i = Number(span.dataset.i);
      if (!Number.isInteger(i) || spans[i] !== span) return null;
      const len = texts[i]?.length ?? 0;
      return { i, off: Math.max(0, Math.min(offsetIn(span, node, c.offset), len)) };
    }
    for (let p = node.previousSibling; p; p = p.previousSibling) {
      if (p.classList?.contains('reader__s')) {
        const i = Number(p.dataset.i);
        return spans[i] === p ? { i, off: texts[i]?.length ?? 0 } : null;
      }
    }
    return null;
  }

  const wordAround = (pos) => wordBounds(texts[pos.i] ?? '', pos.off);
  const selRange = () => rangeBetween(selection.start, selection.end);

  /** What a long press at a point selects: the bookmark there, else the word, else the sentence. */
  function selectionAt(x, y, span) {
    const pos = posAt(x, y);
    if (pos) {
      const hit = rangesAt(ranged, pos)[0];
      if (hit) return { start: rangeStart(hit.range), end: rangeEnd(hit.range) };
      const w = wordAround(pos);
      if (w) return { start: { i: pos.i, off: w.start }, end: { i: pos.i, off: w.end } };
    }
    const i = pos ? pos.i : Number(span?.dataset?.i);
    const r = Number.isInteger(i) && spans[i] ? sentenceRange(i, texts) : null;
    return r && r.to > 0 ? { start: rangeStart(r), end: rangeEnd(r) } : null;
  }

  // The selection UI is built on the first selection.
  let selUi = null;
  const onEscape = (e) => {
    if (e.key === 'Escape' && selection) clearSelection();
  };

  function paintDraft() {
    if (useHighlights) {
      const r = selection ? domRange(selRange()) : null;
      setHighlight(HL_DRAFT, r ? [r] : [], 1);
      return;
    }
    for (const span of draftSpans) span.classList.remove('is-draft');
    draftSpans = [];
    if (!selection) return;
    for (let i = selection.start.i; i <= selection.end.i; i++) {
      if (!spans[i]) continue;
      spans[i].classList.add('is-draft');
      draftSpans.push(spans[i]);
    }
  }

  function selectionRects(sel) {
    const r = domRange(rangeBetween(sel.start, sel.end));
    if (!r?.getClientRects) return null;
    const all = [...r.getClientRects()];
    const lines = all.filter((x) => x.width > 0);
    const list = lines.length ? lines : all;
    if (!list.length) return null;
    return { first: list[0], last: list[list.length - 1], box: r.getBoundingClientRect() };
  }

  function showSelection() {
    if (!selection) return;
    selUi ??= createSelectionUi(scroller, {
      hitTest: posAt,
      wordAt: wordAround,
      rects: selectionRects,
      onChange: (sel) => setSelection(sel),
      onAction,
      onAutoScroll: () => pauseFollowing(),
    });
    const range = selRange();
    const fix = typeof onWordPress === 'function' && range.sentence === range.endSentence && !!fixText(rangeText(range, texts), manifest.language);
    selUi.show(selection, {
      label: exactRange(ranged, range) ? 'Edit bookmark' : 'Bookmark',
      bookmark: typeof onBookmarkRange === 'function',
      fix,
    });
  }

  function setSelection(sel) {
    if (!selection) doc.addEventListener('keydown', onEscape);
    selection = sel;
    paintDraft();
    showSelection();
  }

  function clearSelection() {
    if (!selection) return;
    selection = null;
    doc.removeEventListener('keydown', onEscape);
    paintDraft();
    selUi?.hide();
  }

  function onAction(kind) {
    if (!selection) return;
    const range = selRange();
    const text = rangeText(range, texts);
    const part = renderedPart;
    const bookmark = exactRange(ranged, range);
    clearSelection();
    if (kind === 'bookmark') onBookmarkRange?.({ part, range, text, bookmark });
    else if (kind === 'fix') {
      const word = fixText(text, manifest.language);
      if (word) onWordPress?.(word);
    }
  }

  function firePress(x, y, { span = null } = {}) {
    cancelPress();
    if (!fixable()) return;
    const sel = selectionAt(x, y, span);
    if (!sel) return;
    suppressClick = true; // the click that ends this press; cleared by the next press
    // No native selection may sit under ours; iOS may still set one as the finger lifts.
    const clearNative = () => win?.getSelection?.()?.removeAllRanges?.();
    clearNative();
    setTimeout(clearNative, 350);
    setSelection(sel);
  }

  const onPressStart = (e) => {
    suppressClick = false;
    cancelPress();
    if (!fixable() || (e.button ?? 0) > 0) return;
    const span = e.target instanceof win.Element ? e.target.closest('.reader__s') : null;
    if (!span || !article.contains(span)) return;
    const x = e.clientX;
    const y = e.clientY;
    press = { x, y, span, at: now(), timer: setTimeout(() => firePress(x, y, { span }), LONG_PRESS_MS) };
  };
  const onPressMove = (e) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > MOVE_CANCEL_PX) cancelPress();
  };
  // iOS may take the press over for its own text selection (pointercancel): a press that old
  // with a fresh selection in the text is still a long press (ours replaces it).
  const nativeSelection = () => {
    const sel = win?.getSelection?.();
    return !!sel && !sel.isCollapsed && !!sel.anchorNode && article.contains(sel.anchorNode);
  };
  const onPressCancel = () => {
    if (press && now() - press.at >= NATIVE_PRESS_MS && nativeSelection()) firePress(press.x, press.y, { span: press.span });
    else cancelPress();
  };
  // Paused, a long press is ours: no text selection may start in the text (CSS does the same
  // through .is-fixable; this covers browsers that ignore user-select on a long press).
  const onSelectStart = (e) => {
    if (fixable()) e.preventDefault();
  };
  const onStateChange = () => {
    if (player.playing) {
      cancelPress();
      clearSelection();
    }
    markFixable();
  };

  player.addEventListener('position', onPosition);
  player.addEventListener('partchange', onPartChange);
  player.addEventListener('seek', onSeek);
  scroller.addEventListener('wheel', onUserScroll, { passive: true });
  scroller.addEventListener('touchmove', onUserScroll, { passive: true });
  scroller.addEventListener('scroll', onScroll, { passive: true });
  scroller.addEventListener('keydown', onKeyDown);
  root.addEventListener('pointerdown', onPointerDown);
  root.addEventListener('click', onClick);
  back.addEventListener('click', onBack);
  if (pressable) {
    article.addEventListener('pointerdown', onPressStart);
    article.addEventListener('pointermove', onPressMove);
    article.addEventListener('pointerup', cancelPress);
    article.addEventListener('pointercancel', onPressCancel);
    article.addEventListener('selectstart', onSelectStart);
    player.addEventListener('statechange', onStateChange);
    markFixable();
  }

  // The player may already be open (normal case) or open later (partchange then renders).
  if (player.part) show(player.part, player.sentence, { instant: true });

  return {
    refreshBookmarks() {
      applyBookmarks();
    },
    destroy() {
      player.removeEventListener('position', onPosition);
      player.removeEventListener('partchange', onPartChange);
      player.removeEventListener('seek', onSeek);
      if (settleFrame) cancelRaf(settleFrame);
      settleFrame = 0;
      scroller.removeEventListener('wheel', onUserScroll);
      scroller.removeEventListener('touchmove', onUserScroll);
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('keydown', onKeyDown);
      root.removeEventListener('pointerdown', onPointerDown);
      root.removeEventListener('click', onClick);
      back.removeEventListener('click', onBack);
      cancelPress();
      clearSelection();
      selUi?.destroy();
      selUi = null;
      if (useHighlights) for (const c of COLORS) registry.delete(hlName(c));
      article.removeEventListener('pointerdown', onPressStart);
      article.removeEventListener('pointermove', onPressMove);
      article.removeEventListener('pointerup', cancelPress);
      article.removeEventListener('pointercancel', onPressCancel);
      article.removeEventListener('selectstart', onSelectStart);
      player.removeEventListener('statechange', onStateChange);
      scroller.remove();
      back.remove();
      spans = [];
      root.classList.remove('reader');
      root.removeAttribute('role');
      root.removeAttribute('aria-label');
      root.removeAttribute('lang');
    },
  };
}
