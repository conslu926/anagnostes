// Reader view (ARCHITECTURE §4.6): the text of the current part, the playing sentence
// highlighted and kept in view, tap a sentence to jump there. Footnotes are shown dimmed and
// are never highlighted or tappable.
//
// The pure helpers at the top have no DOM access so node --test can cover them; nothing here
// touches `document` until createReader() is called.
//
// Layout contract: the element given to createReader() must have a bounded height (e.g. a
// flex child with `flex: 1; min-height: 0`); the reader scrolls inside it.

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
 *   player: import('../player.js').Player}} o
 * @returns {{destroy(): void}}
 */
export function createReader(root, { manifest, timeline, player }) {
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
    renderedPart = part;
    spans = [];
    current = -1;
    const timing = timeline.timing(part);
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
    const sel = win?.getSelection?.();
    selectionAtDown = !!sel && !sel.isCollapsed;
    // Grabbing the scrollbar: the press lands on the scroll container itself.
    if (e.target === scroller && e.pointerType === 'mouse') pauseFollowing();
  };
  const onClick = (e) => {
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

  // The player may already be open (normal case) or open later (partchange then renders).
  if (player.part) show(player.part, player.sentence, { instant: true });

  return {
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
