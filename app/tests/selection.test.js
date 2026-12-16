// The reader's selection: word bounds, fix text, handle drag math, toolbar placement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dragRange, autoScrollStep, toolbarTop, toolbarLeft, EDGE_PX, MAX_SCROLL_STEP } from '../js/ui/selection.js';
import { wordBounds, fixText } from '../js/ui/reader.js';

test('wordBounds: the word around a caret, edge apostrophes and hyphens left out', () => {
  assert.deepEqual(wordBounds('A game of Quidditch.', 12), { start: 10, end: 19 });
  assert.deepEqual(wordBounds('A game of Quidditch.', 19), { start: 10, end: 19 }, 'just after the word');
  assert.equal(wordBounds('Hello,  world', 7), null);
  assert.deepEqual(wordBounds("'quoted'", 3), { start: 1, end: 7 });
  assert.deepEqual(wordBounds('a well-known name', 5), { start: 2, end: 12 });
  assert.equal(wordBounds("''", 1), null);
  assert.equal(wordBounds('', 0), null);
});

test('fixText: trims punctuation, refuses long or multi-line text, drops French elision', () => {
  assert.equal(fixText(' Quidditch. '), 'Quidditch');
  assert.equal(fixText('“Hermione Granger,”'), 'Hermione Granger');
  assert.equal(fixText('l’abbaye', 'fr'), 'abbaye');
  assert.equal(fixText('l’abbaye', 'en'), 'l’abbaye');
  assert.equal(fixText('x'.repeat(61)), '');
  assert.equal(fixText('x'.repeat(60)), 'x'.repeat(60));
  assert.equal(fixText('two\nlines'), '');
  assert.equal(fixText(' — '), '');
});

test('dragRange: snaps the moving end to the word, swaps when crossing, never empty', () => {
  const fixed = { i: 0, off: 10 };
  assert.deepEqual(dragRange(fixed, { i: 1, off: 3 }, { start: 0, end: 5 }), { start: fixed, end: { i: 1, off: 5 }, moving: 'end' });
  assert.deepEqual(dragRange(fixed, { i: 0, off: 3 }, { start: 2, end: 6 }), { start: { i: 0, off: 2 }, end: fixed, moving: 'start' });
  assert.deepEqual(dragRange(fixed, { i: 0, off: 9 }, null), { start: { i: 0, off: 9 }, end: fixed, moving: 'start' }, 'between words: as it is');
  assert.equal(dragRange(fixed, { i: 0, off: 10 }, null), null, 'empty');
  assert.equal(dragRange({ i: 0, off: 6 }, { i: 0, off: 6 }, { start: 2, end: 6 }), null);
});

test('autoScrollStep: faster nearer the edges, nothing in the middle', () => {
  assert.equal(autoScrollStep(400, 0, 800), 0);
  assert.equal(autoScrollStep(0, 0, 800), -MAX_SCROLL_STEP);
  assert.equal(autoScrollStep(-50, 0, 800), -MAX_SCROLL_STEP);
  assert.equal(autoScrollStep(800, 0, 800), MAX_SCROLL_STEP);
  const half = autoScrollStep(EDGE_PX / 2, 0, 800);
  assert.ok(half < 0 && half > -MAX_SCROLL_STEP);
  assert.equal(autoScrollStep(10, 0, 50), 0, 'a tiny view does not scroll');
});

test('toolbarTop: above when there is room, else below the knob; kept in view', () => {
  const v = { viewTop: 0, viewBottom: 600, barHeight: 44, gap: 10, drop: 22 };
  assert.equal(toolbarTop({ ...v, selTop: 300, selBottom: 330 }), 246);
  assert.equal(toolbarTop({ ...v, selTop: 30, selBottom: 60 }), 92, 'no room above: below');
  assert.equal(toolbarTop({ ...v, selTop: 30, selBottom: 590 }), 546, 'kept inside the view');
  assert.equal(toolbarTop({ ...v, selTop: 900, selBottom: 930 }), 846, 'off screen: stays with the text');
  assert.equal(toolbarLeft({ center: 200, left: 0, right: 400, barWidth: 100 }), 150);
  assert.equal(toolbarLeft({ center: 10, left: 0, right: 400, barWidth: 100 }), 10);
  assert.equal(toolbarLeft({ center: 395, left: 0, right: 400, barWidth: 100 }), 290);
});
