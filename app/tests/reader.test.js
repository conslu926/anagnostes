import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTiming } from '../js/formats.js';
import {
  headingLevels,
  headingTag,
  layoutPart,
  autoScrollTarget,
  scrollBehavior,
  needsSettle,
  shouldResume,
  RESUME_AFTER_MS,
} from '../js/ui/reader.js';
import { rawManifest, rawTiming } from './helpers.js';
import { createReader, LONG_PRESS_MS } from '../js/ui/reader.js';
import { FakeDocument, FakeNode } from './fakedom.js';

const S = (i, paragraph, text = `S${i}.`) => ({ type: 'sentence', i, text, start: i, end: i + 0.5, paragraph });
const F = (paragraph, text = 'note') => ({ type: 'footnote', text, paragraph });
const kinds = (secs) =>
  secs.map((s) =>
    s.kind === 'paragraph' ? `p${s.paragraph}:${s.sentences.map((x) => x.i).join(',')}` : s.kind === 'heading' ? `${s.tag}:${s.sentence.i}` : `f${s.paragraph}`,
  );

test('module import does not need a DOM', () => {
  assert.equal(typeof globalThis.document, 'undefined');
});

test('headingLevels: per part, top level wins when entries share a sentence', () => {
  const toc = rawManifest().toc;
  assert.deepEqual([...headingLevels(toc, 1)], [
    [0, 0],
    [5, 2],
  ]);
  assert.deepEqual([...headingLevels(toc, 2)], [[0, 1]]);
  assert.equal(headingLevels([], 1).size, 0);
});

test('headingTag maps levels to h2..h4', () => {
  assert.equal(headingTag(0), 'h2');
  assert.equal(headingTag(1), 'h3');
  assert.equal(headingTag(2), 'h4');
  assert.equal(headingTag(7), 'h4');
});

test('layoutPart groups sentences by paragraph and puts the heading in its own block', () => {
  const timing = parseTiming({
    blocks: [S(0, 0, 'The Harbour'), S(1, 1), S(2, 1), F(1, 'fn'), S(3, 2), S(4, 3)],
  });
  const toc = [{ title: 'The Harbour', level: 0, part: 1, sentence: 0 }];
  const secs = layoutPart(timing, toc, 1);
  assert.deepEqual(kinds(secs), ['h2:0', 'p1:1,2', 'f1', 'p2:3', 'p3:4']);
  assert.equal(secs[2].text, 'fn');
  // No TOC entry for this part: sentence 0 is an ordinary paragraph.
  assert.deepEqual(kinds(layoutPart(timing, toc, 2))[0], 'p0:0');
});

test('layoutPart moves a mid-paragraph footnote after its paragraph', () => {
  // rawTiming puts the footnote right after sentence 2, i.e. at the end of paragraph 0.
  const secs = layoutPart(parseTiming(rawTiming(5)), [], 1);
  assert.deepEqual(kinds(secs), ['p0:0,1,2', 'f0', 'p1:3,4']);
  const mid = parseTiming({ blocks: [S(0, 0), F(0, 'a'), S(1, 0), F(0, 'b'), S(2, 1)] });
  const m = layoutPart(mid, [], 1);
  assert.deepEqual(kinds(m), ['p0:0,1', 'f0', 'f0', 'p1:2']);
  assert.deepEqual(
    m.filter((s) => s.kind === 'footnote').map((s) => s.text),
    ['a', 'b'],
  );
});

test('layoutPart keeps endnotes in place and splits a heading out of a shared paragraph', () => {
  const t = parseTiming({ blocks: [S(0, 0), S(1, 0), S(2, 0), F(1, 'end 1'), F(2, 'end 2')] });
  const toc = [{ title: 'x', level: 1, part: 1, sentence: 1 }];
  assert.deepEqual(kinds(layoutPart(t, toc, 1)), ['p0:0', 'h3:1', 'p0:2', 'f1', 'f2']);
  assert.deepEqual(layoutPart(undefined, toc, 1), []);
  assert.deepEqual(layoutPart(parseTiming({ blocks: [] }), toc, 1), []);
});

test('layoutPart handles thousands of sentences in one pass', () => {
  const blocks = [];
  for (let i = 0; i < 20000; i++) blocks.push(S(i, Math.floor(i / 4)));
  const t0 = Date.now();
  const secs = layoutPart(parseTiming({ blocks }), [], 1);
  assert.equal(secs.length, 5000);
  assert.ok(Date.now() - t0 < 1000);
});

const geom = (o) => ({ elHeight: 30, scrollTop: 0, viewHeight: 600, scrollHeight: 5000, ...o });

test('autoScrollTarget leaves a sentence inside the comfort band alone', () => {
  assert.equal(autoScrollTarget(geom({ elTop: 100 })), null); // 100..130 inside 60..420
  assert.equal(autoScrollTarget(geom({ elTop: 1100, scrollTop: 1000 })), null);
});

test('autoScrollTarget puts the sentence at 35% when it leaves the band', () => {
  // Below the band: 450..480 > 420
  assert.equal(autoScrollTarget(geom({ elTop: 450 })), 450 - 210);
  // Above the band (scrolled past it)
  assert.equal(autoScrollTarget(geom({ elTop: 1000, scrollTop: 990 })), 1000 - 210);
  // Far away
  assert.equal(autoScrollTarget(geom({ elTop: 3000 })), 3000 - 210);
});

test('autoScrollTarget clamps to the scrollable range', () => {
  assert.equal(autoScrollTarget(geom({ elTop: 20, scrollTop: 400 })), 0);
  assert.equal(autoScrollTarget(geom({ elTop: 4900, scrollHeight: 5000 })), 4400);
  // Already at the clamp: nothing to do.
  assert.equal(autoScrollTarget(geom({ elTop: 20, scrollTop: 0 })), null);
  assert.equal(autoScrollTarget(geom({ elTop: 20, viewHeight: 0 })), null);
});

test('autoScrollTarget shows the start of a sentence taller than the band', () => {
  const tall = geom({ elHeight: 500 });
  assert.equal(autoScrollTarget({ ...tall, elTop: 100 }), null); // top at 100, between 60 and 210
  assert.equal(autoScrollTarget({ ...tall, elTop: 800 }), 800 - 60);
});

test('scrollBehavior: smooth for short moves, instant for big jumps or reduced motion', () => {
  assert.equal(scrollBehavior(0, 200, 600, false), 'smooth');
  assert.equal(scrollBehavior(0, 601, 600, false), 'auto');
  assert.equal(scrollBehavior(1000, 0, 600, false), 'auto');
  assert.equal(scrollBehavior(0, 200, 600, true), 'auto');
});

test('needsSettle: a second pass only when the jump landed off target', () => {
  assert.equal(needsSettle(null, 500), false); // already comfortable
  assert.equal(needsSettle(501, 500), false);
  assert.equal(needsSettle(503, 500), true);
  assert.equal(needsSettle(440, 500), true);
});

test('shouldResume: after a seek, or after a quiet spell while playing', () => {
  // A seek resumes at once, even while paused and right after a manual scroll.
  assert.equal(shouldResume({ paused: true, playing: false, seeked: true, lastInteraction: 0, now: 1 }), true);
  // Pausing and resuming playback is not a seek: the manual scroll keeps its 8 s grace.
  assert.equal(shouldResume({ paused: true, playing: true, lastInteraction: 0, now: 3000 }), false);
  const base = { paused: true, playing: true, lastInteraction: 1000 };
  assert.equal(shouldResume({ ...base, paused: false, now: 1e9 }), false);
  assert.equal(shouldResume({ ...base, now: 1000 + RESUME_AFTER_MS - 1 }), false);
  assert.equal(shouldResume({ ...base, now: 1000 + RESUME_AFTER_MS }), true);
  assert.equal(shouldResume({ ...base, playing: false, now: 1e9 }), false);
  assert.equal(shouldResume({ ...base, playing: false, seeked: true, now: 1001 }), true);
});

// ---------------------------------------------------------------- long press: our selection (§2.8)

class FakeHighlight {
  constructor(...ranges) {
    this.ranges = ranges;
    this.priority = 0;
  }
}

const TEXTS = ['A game of Quidditch.', 'Harry flew high.', 'The end — fin.'];

/**
 * A reader on a rendered part. Geometry is faked: a caret at (x, y) is character x of sentence
 * floor(y); a range's first line box starts at its start offset on its sentence's row, its last
 * ends at its end offset.
 */
function selWorld({ playing = false, highlights = true, bookmarks = [], wordPress = true } = {}) {
  const doc = new FakeDocument();
  const registry = new Map();
  doc.defaultView = {
    Element: FakeNode,
    getSelection: () => ({ isCollapsed: true, removeAllRanges() {} }),
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    ...(highlights ? { CSS: { highlights: registry }, Highlight: FakeHighlight } : {}),
  };
  const sentence = (node) => Number(node.parent.dataset.i);
  doc.createRange = () => ({
    setStart(n, o) {
      this.sn = n;
      this.so = o;
    },
    setEnd(n, o) {
      this.en = n;
      this.eo = o;
    },
    getClientRects() {
      const a = sentence(this.sn);
      const b = sentence(this.en);
      return [
        { left: this.so, right: this.so + 1, top: a, bottom: a + 1, width: 1, height: 1 },
        { left: this.eo - 1, right: this.eo, top: b, bottom: b + 1, width: 1, height: 1 },
      ];
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 10, bottom: 1, width: 10, height: 1 };
    },
  });
  const timing = parseTiming({
    blocks: [S(0, 0, TEXTS[0]), S(1, 0, TEXTS[1]), F(0, 'A footnote.'), S(2, 1, TEXTS[2])],
  });
  const timeline = { timing: () => timing, sentenceAt: () => 0 };
  const player = new EventTarget();
  Object.assign(player, { playing, part: 1, sentence: 0, offset: 0, seeks: [] });
  player.seekSentence = (part, i) => player.seeks.push([part, i]);
  const calls = { words: [], ranges: [], opened: [] };
  const root = doc.createElement('div');
  let marks = bookmarks;
  const reader = createReader(root, {
    manifest: { title: 'T', language: 'en', toc: [] },
    timeline,
    player,
    onWordPress: wordPress ? (w) => calls.words.push(w) : null,
    onBookmarkRange: (r) => calls.ranges.push(r),
    getBookmarks: () => marks,
    onBookmarkOpen: (id) => calls.opened.push(id),
  });
  const scroller = root.children[0];
  const article = scroller.children[0];
  const spans = article.all('reader__s');
  const note = article.all('reader__note')[0];
  doc.caretRangeFromPoint = (x, y) => {
    if (y < 0) return { startContainer: note.childNodes[0], startOffset: 1 };
    const span = spans[Math.floor(y)];
    return span ? { startContainer: span.childNodes[0], startOffset: x } : null;
  };
  const press = async (x, y, ev = {}) => {
    const target = spans[Math.max(0, Math.floor(y))];
    for (const f of article.listeners.pointerdown ?? []) f({ type: 'pointerdown', target, clientX: x, clientY: y, button: 0, ...ev });
    await wait(LONG_PRESS_MS + 20);
    for (const f of article.listeners.pointerup ?? []) f({ type: 'pointerup', target, clientX: x, clientY: y });
    // The click that ends the press.
    for (const f of root.listeners.click ?? []) f({ type: 'click', target, detail: 1, clientX: x, clientY: y });
  };
  const click = (target, x = 0, y = 0) => {
    for (const f of root.listeners.click ?? []) f({ type: 'click', target, detail: 1, clientX: x, clientY: y });
  };
  const ui = () => {
    const bar = scroller.all('reader__selbar')[0];
    const btn = (c) => bar?.all(c)[0];
    return {
      bar,
      bookmark: btn('reader__selbtn--bookmark'),
      fix: btn('reader__selbtn--fix'),
      close: btn('reader__selbtn--close'),
      handle: (which) => scroller.all('reader__handle').find((h) => h.dataset.which === which),
    };
  };
  const draft = () => {
    const r = registry.get('bm-draft')?.ranges?.[0];
    return r ? [sentence(r.sn), r.so, sentence(r.en), r.eo] : null;
  };
  const setMarks = (m) => (marks = m);
  return { doc, root, scroller, article, spans, player, reader, calls, press, click, ui, draft, registry, setMarks };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const BM = (over = {}) => ({
  id: 'b-00000001',
  item: 'x',
  part: 1,
  sentence: 0,
  color: 'green',
  note: '',
  text: 'Quidditch',
  created: '2026-12-01T10:00:00.000Z',
  updated: '2026-12-01T10:00:00.000Z',
  deleted: false,
  ...over,
});

test('long press (paused) selects the word: draft highlight, handles, toolbar; the end of the press does not seek', async () => {
  const w = selWorld();
  assert.ok(w.article.classList.contains('is-fixable'), 'native selection off while paused');
  await w.press(12, 0.5);
  assert.deepEqual(w.draft(), [0, 10, 0, 19], '"Quidditch"');
  assert.equal(w.registry.get('bm-draft').priority, 1, 'the draft is drawn over bookmarks');
  const u = w.ui();
  assert.equal(u.bar.hidden, false);
  assert.equal(u.bookmark.textContent, 'Bookmark');
  assert.equal(u.fix.hidden, false, 'one word: Fix pronunciation offered');
  assert.equal(u.handle('start').hidden, false);
  assert.equal(u.handle('start').getAttribute('aria-hidden'), 'true');
  assert.deepEqual(w.player.seeks, [], 'the click ending the long press');
  w.click(w.spans[0], 14, 0.5);
  assert.deepEqual(w.player.seeks, [], 'a tap inside the selection keeps it');
  assert.ok(w.draft());
  w.click(w.spans[1], 3, 1.5);
  assert.deepEqual(w.player.seeks, [], 'a tap outside clears it without seeking');
  assert.equal(w.draft(), null);
  assert.equal(u.bar.hidden, true);
  w.click(w.spans[1], 3, 1.5);
  assert.deepEqual(w.player.seeks, [[1, 1]], 'the next tap seeks as before');
  w.reader.destroy();
});

test('toolbar: Bookmark gives the range and covered text; Fix gives the word; close and Escape clear', async () => {
  const w = selWorld();
  await w.press(12, 0.5);
  w.ui().fix.click();
  assert.deepEqual(w.calls.words, ['Quidditch']);
  assert.equal(w.draft(), null, 'an action clears the selection');
  assert.deepEqual(w.player.seeks, []);
  await w.press(2, 1.5);
  w.ui().bookmark.click();
  assert.deepEqual(w.calls.ranges, [{ part: 1, range: { sentence: 1, from: 0, endSentence: 1, to: 5 }, text: 'Harry', bookmark: null }]);
  await w.press(2, 1.5);
  w.ui().close.click();
  assert.equal(w.draft(), null);
  await w.press(2, 1.5);
  w.doc.emit('keydown', { key: 'Escape' });
  assert.equal(w.draft(), null);
  assert.deepEqual(w.player.seeks, []);
  w.reader.destroy();
});

test('between words a long press selects the sentence; on a bookmark, exactly its range (Edit bookmark)', async () => {
  const bm = BM({ from: 2, endSentence: 1, to: 5, note: 'n' });
  const w = selWorld({ bookmarks: [bm] });
  // A note marker goes after the bookmark's last sentence.
  const mark = w.article.all('bm-note-mark')[0];
  assert.ok(mark && mark.previousSibling === w.spans[1]);
  await w.press(9, 2.5); // between "—" and "fin": no word
  assert.deepEqual(w.draft(), [2, 0, 2, 14]);
  await w.press(18, 0.5); // inside the bookmark
  assert.deepEqual(w.draft(), [0, 2, 1, 5]);
  assert.equal(w.ui().bookmark.textContent, 'Edit bookmark');
  assert.equal(w.ui().fix.hidden, true, 'more than one sentence: no Fix pronunciation');
  w.ui().bookmark.click();
  assert.equal(w.calls.ranges[0].bookmark, bm);
  assert.equal(w.calls.ranges[0].text, 'game of Quidditch. Harry');
  w.click(mark);
  assert.deepEqual(w.calls.opened, ['b-00000001'], 'a note marker opens its bookmark');
  w.reader.destroy();
});

test('dragging a handle snaps to words, swaps when crossing, stays in the part', async () => {
  const w = selWorld();
  await w.press(12, 0.5); // Quidditch: 0:10..0:19
  const end = w.ui().handle('end');
  const grip = end.all('reader__handle-grip')[0];
  const ev = (x, y) => ({ pointerId: 7, clientX: x, clientY: y, button: 0, target: grip, currentTarget: end });
  // Grab where the end's line box is (right edge 19, row 0): no grab offset.
  end.emit('pointerdown', ev(19, 0.5));
  assert.equal(end.captured, 7, 'pointer captured');
  assert.equal(w.ui().bar.classList.contains('is-hidden'), true, 'the toolbar steps aside while dragging');
  end.emit('pointermove', ev(3, 1.5)); // inside "Harry"
  assert.deepEqual(w.draft(), [0, 10, 1, 5], 'end snapped to the end of the word');
  end.emit('pointermove', ev(3, 0.5)); // inside "game", before the fixed start
  assert.deepEqual(w.draft(), [0, 2, 0, 10], 'crossed: the dragged handle is the start now, snapped to the word start');
  assert.equal(end.dataset.which, 'start');
  end.emit('pointermove', ev(1, -1)); // a footnote: not a sentence of the part
  assert.deepEqual(w.draft(), [0, 2, 0, 10], 'unchanged');
  end.emit('pointermove', ev(12, 0.5)); // back over the fixed end: the word after it
  assert.deepEqual(w.draft(), [0, 10, 0, 19]);
  assert.equal(end.dataset.which, 'end');
  end.emit('pointerup', ev(10, 0.5));
  assert.equal(end.captured, null);
  assert.equal(w.ui().bar.classList.contains('is-hidden'), false);
  end.click();
  assert.deepEqual(w.player.seeks, [], 'a tap on a handle does not seek');
  assert.ok(w.draft(), 'nor clear');
  w.reader.destroy();
});

test('while playing the long press stays native; starting playback clears our selection', async () => {
  const w = selWorld({ playing: true });
  assert.equal(w.article.classList.contains('is-fixable'), false);
  await w.press(12, 0.5);
  assert.equal(w.draft(), null);
  w.player.playing = false;
  w.player.dispatchEvent(new Event('statechange'));
  await w.press(12, 0.5);
  assert.ok(w.draft());
  w.player.playing = true;
  w.player.dispatchEvent(new Event('statechange'));
  assert.equal(w.draft(), null);
  assert.equal(w.ui().bar.hidden, true);
  w.reader.destroy();
});

test('a press that moves (scroll) or lifts early is no long press; a short tap seeks', async () => {
  const w = selWorld();
  for (const f of w.article.listeners.pointerdown) f({ type: 'pointerdown', target: w.spans[0], clientX: 12, clientY: 0.5, button: 0 });
  for (const f of w.article.listeners.pointermove) f({ type: 'pointermove', target: w.spans[0], clientX: 12, clientY: 40 });
  await wait(LONG_PRESS_MS + 20);
  assert.equal(w.draft(), null);
  for (const f of w.article.listeners.pointerdown) f({ type: 'pointerdown', target: w.spans[0], clientX: 12, clientY: 0.5, button: 0 });
  for (const f of w.article.listeners.pointerup) f({ type: 'pointerup', target: w.spans[0] });
  w.click(w.spans[0], 12, 0.5);
  assert.deepEqual(w.player.seeks, [[1, 0]]);
  let prevented = 0;
  for (const f of w.article.listeners.selectstart) f({ preventDefault: () => prevented++ });
  assert.equal(prevented, 1, 'paused: no native selection may start');
  w.reader.destroy();
});

test('bookmarks are drawn over their exact text with highlights, newest on top; rebuilt and removed', () => {
  const older = BM({ id: 'b-00000001', color: 'green', from: 2, endSentence: 0, to: 19 });
  const newer = BM({ id: 'b-00000002', color: 'rose', from: 10, endSentence: 0, to: 19, created: '2026-12-02T10:00:00.000Z' });
  const w = selWorld({ bookmarks: [newer, older] });
  const ranges = (name) => (w.registry.get(name)?.ranges ?? []).map((r) => [r.so, r.eo]);
  assert.deepEqual(ranges('bm-green'), [[2, 10]]);
  assert.deepEqual(ranges('bm-rose'), [[10, 19]]);
  assert.equal(w.spans[0].classList.contains('is-bm'), false, 'no sentence tint with highlights');
  // A whole-sentence bookmark (no range) covers its sentence.
  w.setMarks([BM({ id: 'b-00000003', sentence: 1, color: 'blue' })]);
  w.reader.refreshBookmarks();
  assert.deepEqual(ranges('bm-blue'), [[0, 16]]);
  assert.equal(w.registry.has('bm-green'), false, 'an empty colour is removed');
  w.reader.destroy();
  assert.equal(w.registry.size, 0, 'destroy leaves no highlights behind');
});

test('without the Highlight API every sentence a bookmark touches is tinted; the draft tints sentences too', async () => {
  const w = selWorld({
    highlights: false,
    bookmarks: [BM({ color: 'violet', from: 10, endSentence: 1, to: 5 }), BM({ id: 'b-00000009', sentence: 1, color: 'amber', created: '2026-12-03T00:00:00.000Z' })],
  });
  assert.deepEqual(
    w.spans.map((s) => [s.classList.contains('is-bm'), s.dataset.bm]),
    [
      [true, 'violet'],
      [true, 'amber'],
      [false, undefined],
    ],
    'the newest wins on a shared sentence',
  );
  await w.press(2, 2.5);
  assert.equal(w.spans[2].classList.contains('is-draft'), true);
  w.ui().close.click();
  assert.equal(w.spans[2].classList.contains('is-draft'), false);
  w.reader.destroy();
});
