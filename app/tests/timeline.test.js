import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest, parseTiming } from '../js/formats.js';
import { Timeline, lastAtOrBefore } from '../js/timeline.js';
import { makeTimeline, rawManifest, rawTiming } from './helpers.js';

test('lastAtOrBefore', () => {
  assert.equal(lastAtOrBefore([0, 10, 20], -1), -1);
  assert.equal(lastAtOrBefore([0, 10, 20], 10), 1);
  assert.equal(lastAtOrBefore([0, 10, 20], 99), 2);
  assert.equal(lastAtOrBefore([], 5), -1);
});

test('global <-> part offset', () => {
  const tl = makeTimeline();
  assert.equal(tl.totalDuration, 150);
  assert.equal(tl.toGlobal(2, 10), 110);
  assert.equal(tl.toGlobal(1, 500), 100); // clamped to the part
  assert.deepEqual(tl.fromGlobal(110), { part: 2, offset: 10 });
  assert.deepEqual(tl.fromGlobal(100), { part: 2, offset: 0 });
  assert.deepEqual(tl.fromGlobal(150), { part: 2, offset: 50 });
  assert.deepEqual(tl.fromGlobal(-5), { part: 1, offset: 0 });
});

test('sentenceAt keeps the sentence lit through its pause', () => {
  const tl = makeTimeline();
  assert.equal(tl.sentenceAt(1, 0), 0);
  assert.equal(tl.sentenceAt(1, 9), 0); // in the pause after sentence 0
  assert.equal(tl.sentenceAt(1, 10), 1);
  assert.equal(tl.sentenceAt(1, 99), 9);
  assert.equal(tl.sentencePosition(1, 3), 30);
  assert.equal(tl.sentencePosition(1, 99), 90); // clamped
});

test('sentenceAt before the first sentence is 0; unknown timing is -1', () => {
  const m = parseManifest(rawManifest());
  const t = rawTiming(2);
  t.blocks[0].start = 1.5;
  const tl = new Timeline(m, { 1: parseTiming(t) });
  assert.equal(tl.sentenceAt(1, 0.2), 0);
  assert.equal(tl.sentenceAt(2, 3), -1);
  assert.equal(tl.sentencePosition(2, 3), 0);
});

test('toc durations nest: an entry lasts until the next at its level or above', () => {
  const tl = makeTimeline();
  const toc = tl.tocWithDurations();
  const by = Object.fromEntries(toc.map((e) => [e.title, e]));
  assert.equal(by['Part I'].start, 0);
  assert.equal(by['Part I'].duration, 150); // nothing else at level 0
  assert.equal(by['Chapter 1'].duration, 100);
  assert.equal(by['Section'].start, 50);
  assert.equal(by['Section'].duration, 50);
  assert.equal(by['Chapter 2'].start, 100);
  assert.equal(by['Chapter 1'].finished(99.9), true);
  assert.equal(by['Chapter 1'].finished(60), false);
  assert.equal(tl.tocIndexAt(0), 1); // deepest of the entries starting at 0
  assert.equal(tl.tocIndexAt(55), 2);
  assert.equal(tl.tocIndexAt(120), 3);
});

test('toc starts refine once a timing arrives', () => {
  const m = parseManifest(rawManifest());
  const tl = new Timeline(m);
  assert.equal(tl.tocWithDurations()[2].start, 0); // part 1 timing unknown
  tl.setTiming(1, parseTiming(rawTiming(10)));
  assert.equal(tl.tocWithDurations()[2].start, 50);
});

test('zero-length part is skipped by fromGlobal', () => {
  const raw = rawManifest();
  raw.parts = [
    { index: 1, title: 'a', audio: 'a', timing: 'a', duration: 10 },
    { index: 2, title: 'b', audio: 'b', timing: 'b', duration: 0 },
    { index: 3, title: 'c', audio: 'c', timing: 'c', duration: 5 },
  ];
  raw.toc = [];
  const tl = new Timeline(parseManifest(raw));
  assert.deepEqual(tl.fromGlobal(10), { part: 3, offset: 0 });
});
