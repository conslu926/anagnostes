import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Player, clampRate } from '../js/player.js';
import { makeTimeline, FakeAudio, FakeMediaSession, tick } from './helpers.js';

const THREE = {
  totalDuration: 180,
  parts: [1, 2, 3].map((index) => ({
    index,
    title: `P${index}`,
    audio: `part-00${index}.mp3`,
    timing: `part-00${index}.json`,
    duration: 60,
  })),
  toc: [],
};

/** Deferred promise, to hold a URL fetch open. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

function setup({ ms = new FakeMediaSession(), over = {}, durations, getAudioUrl, now } = {}) {
  const dur = durations ?? { 'blob:p1': 100, 'blob:p2': 50, 'blob:p3': 60 };
  const els = [];
  const events = [];
  const urlCalls = [];
  const player = new Player({
    timeline: makeTimeline(over),
    getAudioUrl: (part) => {
      urlCalls.push(part);
      return getAudioUrl ? getAudioUrl(part) : `blob:p${part}`;
    },
    meta: { title: 'A Book', author: 'An Author' },
    createAudio: () => {
      const el = new FakeAudio(dur);
      els.push(el);
      return el;
    },
    mediaSession: ms,
    doc: null,
    raf: null,
    now,
  });
  for (const name of ['position', 'partchange', 'chapterchange', 'statechange', 'ratechange', 'seek', 'ended', 'error']) {
    player.addEventListener(name, (ev) => events.push([name, ev.detail]));
  }
  return { player, els, events, ms, urlCalls };
}

const names = (events) => events.map((e) => e[0]);
const errors = (events) => events.filter((e) => e[0] === 'error');

test('clampRate snaps to 0.05 inside 0.5..2 (presets 0.75 and 1.25 are exact)', () => {
  assert.equal(clampRate(0.2), 0.5);
  assert.equal(clampRate(3), 2);
  assert.equal(clampRate(1.26), 1.25);
  assert.equal(clampRate(1.28), 1.3);
  assert.equal(clampRate(0.75), 0.75);
  assert.equal(clampRate(NaN), 1);
});

test('open loads the part, seeks, applies rate with natural pitch, preloads the next', async () => {
  const { player, els, events } = setup();
  await player.open({ part: 1, offset: 35, rate: 1.28 });
  assert.equal(player.part, 1);
  assert.equal(player.current.src, 'blob:p1');
  assert.equal(player.current.currentTime, 35);
  assert.equal(player.sentence, 3);
  assert.equal(player.rate, 1.3);
  for (const el of els) {
    assert.equal(el.playbackRate, 1.3);
    assert.equal(el.preservesPitch, true);
    assert.equal(el.webkitPreservesPitch, true);
  }
  await tick();
  assert.equal(els[1].src, 'blob:p2', 'next part preloaded as soon as a part is open');
  assert.deepEqual(events.find((e) => e[0] === 'seek')[1], { part: 1, offset: 35, global: 35 });
});

test('ended swaps to the preloaded part and plays it in the same task', async () => {
  const { player, els, events } = setup();
  await player.open();
  await player.play();
  await tick();
  events.length = 0;
  els[0].finish();
  assert.equal(els[1].playCalls, 1, 'play() ran inside the ended handler');
  assert.equal(player.part, 2);
  assert.equal(player.global, 100);
  assert.ok(names(events).includes('partchange'));
  assert.ok(!names(events).includes('seek'));
  await tick();
  assert.equal(player.playing, true, 'the pause before ended is not a user pause');
  assert.equal(errors(events).length, 0);
});

test('ended on the last part stops and emits ended', async () => {
  const { player, els, events } = setup();
  await player.open({ part: 2, offset: 49 });
  await player.play();
  player.current.finish();
  await tick();
  assert.equal(player.playing, false);
  assert.ok(names(events).includes('ended'));
  assert.ok(els.length === 2);
});

test('ended before the preload arrived still continues', async () => {
  const slow = deferred();
  const { player, events } = setup({ getAudioUrl: (p) => (p === 2 ? slow.promise : `blob:p${p}`) });
  await player.open();
  await player.play();
  player.current.finish();
  slow.resolve('blob:p2');
  await tick(10);
  assert.equal(player.part, 2);
  assert.equal(player.current.paused, false);
  assert.equal(player.playing, true);
  assert.equal(errors(events).length, 0);
});

test('a preload in flight never replaces the element we jump back to', async () => {
  const slow3 = deferred();
  const { player, els } = setup({
    over: THREE,
    durations: { 'blob:p1': 60, 'blob:p2': 60, 'blob:p3': 60 },
    getAudioUrl: (p) => (p === 3 ? slow3.promise : `blob:p${p}`),
  });
  await player.open();
  await player.play();
  await tick();
  player.current.finish(); // now part 2 on B; part 3 preload into A is waiting for its URL
  assert.equal(player.part, 2);
  await player.seek(1, 5); // A still holds part 1: swap back to it
  slow3.resolve('blob:p3');
  await tick(10);
  assert.equal(player.part, 1);
  assert.equal(player.current.src, 'blob:p1');
  assert.equal(player.offset, 5);
  assert.ok(els.some((e) => e.src === 'blob:p2'));
});

test('a part that fails to decode reports an error instead of wedging', async () => {
  const { player, events } = setup({ durations: { 'blob:p1': 100, 'blob:p2': 'error' } });
  await player.open();
  await player.play();
  await tick(10); // the preload of part 2 fails quietly
  assert.equal(errors(events).length, 0, 'a failed preload is not reported');
  player.current.finish();
  await tick(20);
  assert.equal(player.playing, false);
  assert.deepEqual(errors(events).map((e) => e[1].part), [2]);
  // A later seek to it settles (fails again) rather than hanging.
  await Promise.race([player.seek(2, 0), tick(200).then(() => assert.fail('seek hung'))]);
  assert.equal(errors(events).length, 2);
  await player.seek(1, 10); // and the player still works
  assert.equal(player.part, 1);
  assert.equal(player.offset, 10);
});

test('a failed preload backs off instead of retrying every tick', async () => {
  let t = 0;
  const { player, urlCalls, events } = setup({
    now: () => t,
    getAudioUrl: (p) => (p === 2 ? Promise.reject(new Error('not downloaded')) : `blob:p${p}`),
  });
  await player.open();
  await player.play();
  for (let i = 0; i < 60; i++) {
    player.current.at(i);
    await tick(0);
  }
  assert.equal(urlCalls.filter((p) => p === 2).length, 1);
  assert.equal(errors(events).length, 0);
  t = 20000;
  player.current.at(61);
  await tick();
  assert.equal(urlCalls.filter((p) => p === 2).length, 2, 'retried after the back-off');
});

test('an outside pause stops; our own pauses during seeks do not', async () => {
  const { player, events } = setup({ over: THREE, durations: { 'blob:p1': 60, 'blob:p2': 60, 'blob:p3': 60 } });
  await player.open();
  await player.play();
  await player.seek(3, 0); // pauses the old element; its pause event is queued
  await player.seek(1, 0);
  await tick(10);
  assert.equal(player.playing, true);
  events.length = 0;
  player.current.pause(); // a phone call
  await tick();
  assert.equal(player.playing, false);
  assert.deepEqual(events.filter((e) => e[0] === 'statechange').map((e) => e[1]), [{ playing: false }]);
  await player.play();
  await tick();
  player.current.pause(); // and again: nothing swallowed the second one
  await tick();
  assert.equal(player.playing, false);
});

test('rapid cross-part seeks while playing end playing, with no error', async () => {
  const { player, events } = setup({ over: THREE, durations: { 'blob:p1': 60, 'blob:p2': 60, 'blob:p3': 60 } });
  await player.open();
  await player.play();
  const a = player.seek(3, 10);
  const b = player.seek(2, 20);
  const c = player.seek(1, 42);
  await Promise.all([a, b, c]);
  await tick(10);
  assert.equal(player.part, 1);
  assert.equal(player.offset, 42);
  assert.equal(player.playing, true);
  assert.equal(player.current.paused, false);
  assert.equal(errors(events).length, 0);
});

test('play() while open() is still loading starts playback when it lands', async () => {
  const { player, events } = setup();
  const opening = player.open({ part: 2, offset: 10 });
  const playing = player.play();
  await Promise.all([opening, playing]);
  await tick();
  assert.equal(player.part, 2);
  assert.equal(player.current.paused, false);
  assert.equal(player.playing, true);
  assert.equal(errors(events).length, 0);
});

test('skip pressed while a cross-part seek is loading counts from the target', async () => {
  const { player } = setup();
  await player.open({ part: 1, offset: 55 });
  await player.seek(1, 55);
  const a = player.seekGlobal(130);
  assert.equal(player.global, 130);
  const b = player.skip(-15);
  await Promise.all([a, b]);
  assert.equal(player.global, 115);
});

test('sentence navigation crosses parts and restarts after 1.5 s', async () => {
  const { player } = setup();
  await player.open({ part: 1, offset: 92 });
  await player.nextSentence();
  assert.deepEqual([player.part, player.offset], [2, 0]);
  await player.prevSentence();
  assert.deepEqual([player.part, player.offset], [1, 90]);
  await player.seek(1, 33);
  await player.prevSentence(); // 3 s into sentence 3 -> restart it
  assert.equal(player.offset, 30);
  await player.prevSentence(); // at its start -> sentence 2
  assert.equal(player.offset, 20);
});

test('chapter navigation follows the TOC', async () => {
  const { player } = setup();
  await player.open({ part: 1, offset: 10 });
  await player.nextChapter();
  assert.equal(player.global, 50); // Section
  await player.nextChapter();
  assert.equal(player.global, 100); // Chapter 2
  await player.skip(20);
  await player.prevChapter(); // 20 s in -> start of Chapter 2
  assert.equal(player.global, 100);
  await player.prevChapter(); // at the start -> Section
  assert.equal(player.global, 50);
});

test('chapterchange and media session', async () => {
  const ms = new FakeMediaSession();
  globalThis.MediaMetadata = class {
    constructor(o) {
      Object.assign(this, o);
    }
  };
  try {
    const { player, events } = setup({ ms });
    await player.open({ part: 1, offset: 55 });
    const ch = events.filter((e) => e[0] === 'chapterchange').at(-1)[1];
    assert.equal(ch.entry.title, 'Section');
    assert.equal(ms.metadata.album, 'Section');
    assert.equal(ms.metadata.title, 'A Book');
    for (const a of ['play', 'pause', 'seekbackward', 'seekforward', 'previoustrack', 'nexttrack', 'seekto']) {
      assert.equal(typeof ms.handlers[a], 'function', a);
    }
    await ms.handlers.seekto({ seekTime: 120 });
    assert.equal(player.global, 120);
    await ms.handlers.seekbackward({});
    assert.equal(player.global, 105);
    assert.deepEqual(ms.positions.at(-1), { duration: 150, playbackRate: 1, position: 105 });
    await ms.handlers.play();
    assert.equal(ms.playbackState, 'playing');
    player.destroy();
    assert.equal(ms.handlers.play, null);
  } finally {
    delete globalThis.MediaMetadata;
  }
});

test('blob URLs are released when no element needs them, and all on destroy', async () => {
  const released = [];
  const els = [];
  const player = new Player({
    timeline: makeTimeline(THREE),
    getAudioUrl: (p) => `blob:p${p}`,
    releaseUrl: (url) => released.push(url),
    createAudio: () => {
      const el = new FakeAudio({ 'blob:p1': 60, 'blob:p2': 60, 'blob:p3': 60 });
      els.push(el);
      return el;
    },
    mediaSession: null,
    doc: null,
    raf: null,
  });
  await player.open({ part: 1 });
  await tick();
  await player.seek(3, 0); // part 1 or 2 is now on neither element
  await tick();
  assert.ok(released.length >= 1);
  player.destroy();
  await tick();
  assert.deepEqual([...new Set(released)].sort(), ['blob:p1', 'blob:p2', 'blob:p3']);
});
