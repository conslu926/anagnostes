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
