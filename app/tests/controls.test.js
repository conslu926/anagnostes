import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest } from '../js/formats.js';
import { Timeline } from '../js/timeline.js';
import {
  formatClock,
  formatDuration,
  spokenDuration,
  remainingAtRate,
  stepRate,
  formatRate,
  PRESETS,
  presetLabel,
  activePreset,
  SLEEP_OPTIONS,
  chapterEndAt,
  isNaturalStep,
  ChapterEndWatcher,
  SleepTimer,
} from '../js/ui/controls.js';
import { makeTimeline, rawManifest } from './helpers.js';

test('formatClock', () => {
  assert.equal(formatClock(0), '0:00');
  assert.equal(formatClock(5.9), '0:05');
  assert.equal(formatClock(724), '12:04');
  assert.equal(formatClock(3903), '1:05:03');
  assert.equal(formatClock(-3), '0:00');
  assert.equal(formatClock(NaN), '0:00');
  assert.equal(formatClock(0.2, { ceil: true }), '0:01');
  assert.equal(formatClock(60, { ceil: true }), '1:00');
  assert.equal(formatClock(59.000001, { ceil: true }), '0:59'); // float noise is not a second
});

test('formatDuration is compact', () => {
  assert.equal(formatDuration(45), '45 s');
  assert.equal(formatDuration(0), '0 s');
  assert.equal(formatDuration(59.4), '59 s');
  assert.equal(formatDuration(60), '1 min');
  assert.equal(formatDuration(12 * 60 + 20), '12 min');
  assert.equal(formatDuration(3900), '1 h 05 min');
  assert.equal(formatDuration(3599), '1 h 00 min');
  assert.equal(formatDuration(2 * 3600 + 30 * 60), '2 h 30 min');
});

test('spokenDuration', () => {
  assert.equal(spokenDuration(1), '1 second');
  assert.equal(spokenDuration(120), '2 minutes');
  assert.equal(spokenDuration(3600), '1 hour');
  assert.equal(spokenDuration(3900), '1 hour 5 minutes');
});

test('remaining time accounts for speed', () => {
  assert.equal(remainingAtRate(150, 50, 1), 100);
  assert.equal(remainingAtRate(150, 50, 2), 50);
  assert.equal(remainingAtRate(150, 200, 1), 0);
  assert.equal(remainingAtRate(150, 0, 0), 150); // bad rate falls back to 1
});

test('stepRate moves on the 0.1 grid and clamps', () => {
  assert.equal(stepRate(1, +1), 1.1);
  assert.equal(stepRate(1.1, +1), 1.2); // no 1.2000000000000002
  assert.equal(stepRate(0.7, -1), 0.6);
  assert.equal(stepRate(0.5, -1), 0.5);
  assert.equal(stepRate(2, +1), 2);
  let r = 0.5;
  for (let k = 0; k < 15; k++) r = stepRate(r, +1);
  assert.equal(r, 2);
});

test('formatRate', () => {
  assert.equal(formatRate(1), '1.0×');
  assert.equal(formatRate(1.3), '1.3×');
  assert.equal(formatRate(1.25), '1.25×');
  assert.equal(stepRate(1.25, +1), 1.3);
  assert.equal(stepRate(1.25, -1), 1.2);
  assert.equal(formatRate(9), '2.0×');
});

test('presets keep their SPEC labels and match the snapped rate', () => {
  assert.deepEqual(PRESETS, [0.75, 1, 1.25, 1.5, 2]);
  assert.deepEqual(PRESETS.map(presetLabel), ['0.75×', '1×', '1.25×', '1.5×', '2×']);
  assert.equal(activePreset(1), 1);
  assert.equal(activePreset(1.25), 1.25); // presets play exactly
  assert.equal(activePreset(1.3), null);
  assert.equal(activePreset(0.75), 0.75);
  assert.equal(activePreset(1.5), 1.5);
  assert.equal(activePreset(1.2), null);
  assert.equal(activePreset(0.7), null);
});

test('sleep options: Off, 5..60 min, end of chapter', () => {
  assert.equal(SLEEP_OPTIONS[0].seconds, 0);
  assert.deepEqual(
    SLEEP_OPTIONS.filter((o) => o.seconds > 0).map((o) => o.seconds / 60),
    [5, 15, 30, 45, 60],
  );
  assert.ok(SLEEP_OPTIONS.at(-1).chapter);
});

// Chapter One (level 0) with a section at 50 (level 1), Chapter Two at 100, its section at 146.
const TOC = [
  { start: 10, level: 0 },
  { start: 50, level: 1 },
  { start: 100, level: 0 },
  { start: 146, level: 1 },
];

test('chapterEndAt: the next entry at the same or a higher level, not a section', () => {
  assert.equal(chapterEndAt(TOC, [0, 120], 20), 100); // in Chapter One, past its section
  assert.equal(chapterEndAt(TOC, [0, 120], 60), 100); // in the section: ends at Chapter Two
  assert.equal(chapterEndAt(TOC, [0, 120], 110), null); // last chapter: play to the end
  assert.equal(chapterEndAt(TOC, [0, 120], 150), null); // in the last chapter's section
  assert.equal(chapterEndAt(TOC, [0, 120], 5), 10); // before the first entry: its start
  assert.equal(chapterEndAt([], [0, 120], 30), 120); // no TOC: the next part
  assert.equal(chapterEndAt([], [0, 120], 130), null);
});

test('chapterEndAt before the first entry uses the first entry level', () => {
  const toc = [
    { start: 10, level: 1 },
    { start: 40, level: 1 },
  ];
  assert.equal(chapterEndAt(toc, [0], 0), 10);
});

test('isNaturalStep: playback moves forward no faster than the clock', () => {
  assert.equal(isNaturalStep(10, 10.25, 250, 1), true);
  assert.equal(isNaturalStep(10, 10.5, 250, 2), true);
  assert.equal(isNaturalStep(10, 14, 250, 1), false); // a skip forward
  assert.equal(isNaturalStep(10, 9, 250, 1), false); // backwards
});

test('ChapterEndWatcher fires on playing across the end, not on a seek across it', () => {
  const w = new ChapterEndWatcher(TOC, [0, 120]);
  w.reset(98, 0);
  assert.equal(w.update(99, 1000, 1), false);
  assert.equal(w.update(100.05, 2000, 1), true);

  // A short forward jump across the heading (next sentence) re-aims instead of firing.
  w.reset(97, 0);
  assert.equal(w.update(103, 250, 1), false);
  assert.equal(w.end, null); // now in Chapter Two, the last chapter

  // A section heading inside the chapter does not count.
  w.reset(49, 0);
  assert.equal(w.update(50.2, 1200, 1), false);
  assert.equal(w.end, 100);
});

function fakeClock() {
  const c = {
    t: 0,
    timers: new Map(),
    seq: 0,
    now: () => c.t,
    setTimer: (fn, ms) => {
      const id = ++c.seq;
      c.timers.set(id, { fn, at: c.t + ms });
      return id;
    },
    clearTimer: (id) => c.timers.delete(id),
    advance(ms) {
      const end = c.t + ms;
      for (;;) {
        const due = [...c.timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        c.timers.delete(due[0]);
        c.t = Math.max(c.t, due[1].at);
        due[1].fn();
      }
      c.t = end;
    },
  };
  return c;
}

function makeTimer() {
  const clock = fakeClock();
  let fired = 0;
  const timer = new SleepTimer({
    onFire: () => fired++,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { clock, timer, fired: () => fired };
}

test('SleepTimer counts down only while running, then fires once', () => {
  const { clock, timer, fired } = makeTimer();
  timer.start(60);
  assert.equal(timer.mode, 'time');
  assert.equal(timer.remaining(), 60);
  clock.advance(10_000); // not running yet: frozen
  assert.equal(timer.remaining(), 60);
  timer.setRunning(true);
  clock.advance(20_000);
  assert.equal(timer.remaining(), 40);
  timer.setRunning(false); // paused
  clock.advance(100_000);
  assert.equal(timer.remaining(), 40);
  assert.equal(fired(), 0);
  timer.setRunning(true);
  clock.advance(39_000);
  assert.equal(fired(), 0);
  clock.advance(1_000);
  assert.equal(fired(), 1);
  assert.equal(timer.mode, 'off');
  assert.equal(timer.remaining(), null);
  clock.advance(100_000);
  assert.equal(fired(), 1);
  assert.equal(clock.timers.size, 0);
});

test('SleepTimer: restart, cancel, and Off', () => {
  const { clock, timer, fired } = makeTimer();
  timer.setRunning(true);
  timer.start(10);
  clock.advance(5_000);
  timer.start(30); // replaces the first
  clock.advance(10_000);
  assert.equal(fired(), 0);
  assert.equal(timer.remaining(), 20);
  timer.cancel();
  assert.equal(timer.active, false);
  clock.advance(60_000);
  assert.equal(fired(), 0);
  timer.start(0); // "Off"
  assert.equal(timer.active, false);
  assert.equal(clock.timers.size, 0);
});

test('SleepTimer.poll fires when a background page ran the timeout late', () => {
  const { clock, timer, fired } = makeTimer();
  timer.setRunning(true);
  timer.start(5);
  clock.t += 6_000; // time passed but the timeout callback has not run
  timer.poll();
  assert.equal(fired(), 1);
  assert.equal(clock.timers.size, 0);
});

test('SleepTimer re-arms when the timeout fires early', () => {
  const { clock, timer, fired } = makeTimer();
  timer.setRunning(true);
  timer.start(10);
  const [[id, t]] = [...clock.timers.entries()];
  clock.timers.delete(id);
  clock.t = 9_000; // fire 1 s early
  t.fn();
  assert.equal(fired(), 0);
  clock.advance(1_000);
  assert.equal(fired(), 1);
});

test('SleepTimer end-of-chapter mode', () => {
  const { timer, fired } = makeTimer();
  timer.chapterEnded(); // off: nothing
  assert.equal(fired(), 0);
  timer.startChapter();
  assert.equal(timer.mode, 'chapter');
  assert.equal(timer.remaining(), null);
  timer.setRunning(true);
  timer.poll();
  assert.equal(fired(), 0);
  timer.chapterEnded();
  assert.equal(fired(), 1);
  assert.equal(timer.active, false);
  timer.chapterEnded();
  assert.equal(fired(), 1);
});
