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

// ---------------------------------------------------------------- long press on a word


function readerWorld({ playing = false } = {}) {
  const doc = new FakeDocument();
  let selection = { isCollapsed: true, removed: 0, removeAllRanges() { this.removed++; } };
  doc.defaultView = {
    Element: FakeNode,
    getSelection: () => selection,
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
  };
  const root = doc.createElement('div');
  const player = new EventTarget();
  player.playing = playing;
  player.part = 0; // not open yet: nothing is rendered or measured
  player.seeks = [];
  player.seekSentence = (part, i) => player.seeks.push([part, i]);
  const words = [];
  const reader = createReader(root, { manifest: { title: 'T', language: 'en', toc: [] }, timeline: {}, player, onWordPress: (w) => words.push(w) });
  const article = root.children[0].children[0];
  const span = doc.createElement('span');
  span.className = 'reader__s';
  span.dataset.part = '1';
  span.dataset.i = '0';
  article.append(span);
  const text = { nodeType: 3, data: 'A game of Quidditch.', parent: span, parentElement: span };
  doc.caretRangeFromPoint = () => ({ startContainer: text, startOffset: 13 });
  const press = (type, ev = {}) => {
    for (const f of article.listeners[type] ?? []) f({ type, target: span, clientX: 10, clientY: 10, button: 0, ...ev });
  };
  const click = (ev = {}) => {
    for (const f of root.listeners.click ?? []) f({ type: 'click', target: span, detail: 1, ...ev });
  };
  return { doc, root, article, player, words, reader, press, click, sel: () => selection, setSel: (s) => (selection = s) };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('long press (paused) on a word asks to fix it; the click that ends it does not seek', async () => {
  const w = readerWorld();
  assert.ok(w.article.classList.contains('is-fixable'), 'callout suppressed only while paused');
  w.press('pointerdown');
  await wait(LONG_PRESS_MS + 50);
  assert.deepEqual(w.words, ['Quidditch']);
  assert.equal(w.sel().removed, 1, 'the selection behind the sheet is cleared');
  w.click();
  assert.deepEqual(w.player.seeks, [], 'the end of the long press');
  w.click();
  assert.deepEqual(w.player.seeks, [[1, 0]], 'the next tap seeks as before');
  w.reader.destroy();
});

test('paused, no text selection may start; the word under the finger is still read', async () => {
  const w = readerWorld();
  let classDuringCaret = null;
  w.doc.caretRangeFromPoint = () => {
    classDuringCaret = w.article.classList.contains('is-fixable');
    return { startContainer: { nodeType: 3, data: 'A game of Quidditch.', parent: w.article.children[0], parentElement: w.article.children[0] }, startOffset: 13 };
  };
  let prevented = 0;
  w.press('selectstart', { preventDefault: () => prevented++ });
  assert.equal(prevented, 1, 'paused: selection blocked');
  w.press('pointerdown');
  await wait(LONG_PRESS_MS + 50);
  assert.deepEqual(w.words, ['Quidditch']);
  assert.equal(classDuringCaret, false, 'text selectable again while the caret is read');
  assert.ok(w.article.classList.contains('is-fixable'), 'and locked again after');
  await wait(400);
  assert.equal(w.sel().removed, 2, 'the selection is cleared again once the finger lifts');
  w.player.playing = true;
  w.player.dispatchEvent(new Event('statechange'));
  w.press('selectstart', { preventDefault: () => prevented++ });
  assert.equal(prevented, 1, 'playing: selection left to the browser');
  w.reader.destroy();
});

test('a short tap seeks; a press that moves (scroll) or lifts early is no long press', async () => {
  const w = readerWorld();
  w.press('pointerdown');
  w.press('pointerup');
  w.click();
  assert.deepEqual(w.player.seeks, [[1, 0]]);
  w.press('pointerdown');
  w.press('pointermove', { clientX: 10, clientY: 40 });
  await wait(LONG_PRESS_MS + 50);
  assert.deepEqual(w.words, []);
  w.reader.destroy();
});

test('while playing a long press is left to the browser; pausing makes it ours again', async () => {
  const w = readerWorld({ playing: true });
  assert.equal(w.article.classList.contains('is-fixable'), false);
  w.press('pointerdown');
  await wait(LONG_PRESS_MS + 50);
  assert.deepEqual(w.words, []);
  // Started while paused, then playback starts: the press is dropped.
  w.player.playing = false;
  w.player.dispatchEvent(new Event('statechange'));
  assert.ok(w.article.classList.contains('is-fixable'));
  w.press('pointerdown');
  w.player.playing = true;
  w.player.dispatchEvent(new Event('statechange'));
  await wait(LONG_PRESS_MS + 50);
  assert.deepEqual(w.words, []);
  w.reader.destroy();
});

test('iOS taking the press over for its selection (pointercancel) still counts once the press is long', async () => {
  const w = readerWorld();
  w.press('pointerdown');
  await wait(400);
  w.setSel({ isCollapsed: false, anchorNode: w.article.children[0], toString: () => 'Quidditch', removed: 0, removeAllRanges() { this.removed++; } });
  w.press('pointercancel');
  assert.deepEqual(w.words, ['Quidditch']);
  // A quick pointercancel (a scroll starting) is not.
  w.press('pointerdown');
  w.press('pointercancel');
  await wait(LONG_PRESS_MS + 50);
  assert.deepEqual(w.words, ['Quidditch']);
  w.reader.destroy();
});

// ---------------------------------------------------------------- sentence actions, bookmarks (§2.8)

test('long press (paused) with onSentencePress gives the sentence and the word; a note marker opens its bookmark', async () => {
  const doc = new FakeDocument();
  doc.defaultView = {
    Element: FakeNode,
    getSelection: () => ({ isCollapsed: true, removeAllRanges() {} }),
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
  };
  const root = doc.createElement('div');
  const player = new EventTarget();
  player.playing = false;
  player.part = 0;
  player.seeks = [];
  player.seekSentence = (part, i) => player.seeks.push([part, i]);
  const pressed = [];
  const opened = [];
  const timeline = { timing: () => ({ sentences: [{ text: 'A game of Quidditch.' }] }) };
  const reader = createReader(root, {
    manifest: { title: 'T', language: 'en', toc: [] },
    timeline,
    player,
    onSentencePress: (s) => pressed.push(s),
    getBookmarks: () => new Map(),
    onBookmarkOpen: (id) => opened.push(id),
  });
  assert.equal(typeof reader.refreshBookmarks, 'function');
  reader.refreshBookmarks(); // nothing rendered yet: no error
  const article = root.children[0].children[0];
  assert.ok(article.classList.contains('is-fixable'));
  const span = doc.createElement('span');
  span.className = 'reader__s';
  span.dataset.part = '1';
  span.dataset.i = '0';
  article.append(span);
  // No word under the press (between words): the sentence actions still open.
  doc.caretRangeFromPoint = () => null;
  for (const f of article.listeners.pointerdown ?? []) f({ type: 'pointerdown', target: span, clientX: 1, clientY: 1, button: 0 });
  await wait(LONG_PRESS_MS + 50);
  assert.deepEqual(pressed, [{ part: 1, i: 0, text: 'A game of Quidditch.', word: '' }]);
  for (const f of root.listeners.click ?? []) f({ type: 'click', target: span, detail: 1 });
  assert.deepEqual(player.seeks, [], 'the click ending the press does not seek');

  const mark = doc.createElement('button');
  mark.className = 'bm-note-mark';
  mark.dataset.bookmark = 'b-00000001';
  article.append(mark);
  for (const f of root.listeners.click ?? []) f({ type: 'click', target: mark, detail: 1 });
  assert.deepEqual(opened, ['b-00000001']);
  assert.deepEqual(player.seeks, [], 'a tap on the marker does not seek');
  reader.destroy();
});
