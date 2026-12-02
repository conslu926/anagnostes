import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Player, clampRate } from '../js/player.js';
import { makeTimeline, FakeAudio, FakeMediaSession, tick } from './helpers.js';

const URLS = { 1: 'blob:p1', 2: 'blob:p2' };

function setup({ ms = new FakeMediaSession() } = {}) {
  const durations = { 'blob:p1': 100, 'blob:p2': 50 };
  const els = [];
  const events = [];
  const player = new Player({
    timeline: makeTimeline(),
    getAudioUrl: async (part) => URLS[part],
    meta: { title: 'A Book', author: 'An Author' },
    createAudio: () => {
      const el = new FakeAudio(durations);
      els.push(el);
      return el;
    },
    mediaSession: ms,
    doc: null,
    raf: null,
  });
  for (const name of ['position', 'partchange', 'chapterchange', 'statechange', 'ratechange', 'ended', 'error']) {
    player.addEventListener(name, (ev) => events.push([name, ev.detail]));
  }
  return { player, els, events, ms };
}

const names = (events) => events.map((e) => e[0]);

test('clampRate snaps to 0.1 inside 0.5..2', () => {
  assert.equal(clampRate(0.2), 0.5);
  assert.equal(clampRate(3), 2);
  assert.equal(clampRate(1.26), 1.3);
  assert.equal(clampRate(NaN), 1);
});

test('open loads the part, seeks and applies rate with natural pitch', async () => {
  const { player, els } = setup();
  await player.open({ part: 1, offset: 35, rate: 1.26 });
  assert.equal(player.part, 1);
  assert.equal(els[0].src, 'blob:p1');
  assert.equal(els[0].currentTime, 35);
  assert.equal(player.sentence, 3);
  assert.equal(player.rate, 1.3);
  for (const el of els) {
    assert.equal(el.playbackRate, 1.3);
    assert.equal(el.preservesPitch, true);
    assert.equal(el.webkitPreservesPitch, true);
  }
});

test('preloads the next part near the end and swaps in the same task on ended', async () => {
  const { player, els, events } = setup();
  await player.open();
  await player.play();
  els[0].at(60);
  await tick();
  assert.equal(els[1].src, '', 'no preload with 40 s left');
  els[0].at(75);
  await tick();
  assert.equal(els[1].src, 'blob:p2');
  assert.equal(els[1].readyState, 1);
  events.length = 0;
  els[0].finish();
  // play() on the next element happened synchronously inside the ended handler
  assert.equal(els[1].playCalls, 1);
  assert.equal(player.part, 2);
  assert.equal(player.playing, true, 'the pause before ended is not a user pause');
  assert.ok(names(events).includes('partchange'));
  assert.equal(player.global, 100);
});

test('ended on the last part stops and emits ended', async () => {
  const { player, els, events } = setup();
  await player.open({ part: 2, offset: 49 });
  await player.play();
  els[0].finish();
  assert.equal(player.playing, false);
  assert.ok(names(events).includes('ended'));
});

test('ended without a preloaded next part still continues', async () => {
  const { player, els } = setup();
  await player.open({ part: 1, offset: 0 });
  await player.play();
  els[0].currentTime = 100; // no timeupdate, so no preload happened
  els[0].finish();
  await tick(10);
  assert.equal(player.part, 2);
  assert.equal(player.current.paused, false);
});

test('seek across parts keeps playing', async () => {
  const { player, els } = setup();
  await player.open();
  await player.play();
  await player.seekGlobal(120);
  assert.equal(player.part, 2);
  assert.equal(player.offset, 20);
  assert.equal(player.playing, true);
  assert.equal(player.current.paused, false);
  await player.seek(1, 5);
  assert.equal(player.part, 1);
  assert.equal(player.playing, true);
  assert.equal(player.offset, 5);
});

test('rapid seeks: the last one wins', async () => {
  const { player } = setup();
  await player.open();
  const a = player.seek(2, 10);
  const b = player.seek(1, 42);
  await Promise.all([a, b]);
  assert.equal(player.part, 1);
  assert.equal(player.offset, 42);
});

test('an outside pause (phone call) updates state; internal pauses do not', async () => {
  const { player, events } = setup();
  await player.open();
  await player.play();
  await player.seek(2, 0); // pauses the old element internally
  assert.equal(player.playing, true);
  events.length = 0;
  player.current.pause();
  assert.equal(player.playing, false);
  assert.deepEqual(events.filter((e) => e[0] === 'statechange').map((e) => e[1]), [{ playing: false }]);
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
    const last = ms.positions.at(-1);
    assert.deepEqual(last, { duration: 150, playbackRate: 1, position: 105 });
    await ms.handlers.play();
    assert.equal(ms.playbackState, 'playing');
    player.destroy();
    assert.equal(ms.handlers.play, null);
  } finally {
    delete globalThis.MediaMetadata;
  }
});

test('a failing audio URL emits error and does not throw', async () => {
  const { player, events } = setup();
  player._getAudioUrl = async () => {
    throw new Error('gone');
  };
  await player.seek(2, 0);
  assert.ok(events.some((e) => e[0] === 'error' && e[1].part === 2));
});

test('skip pressed while a cross-part seek is loading counts from the target', async () => {
  const { player } = setup();
  await player.open({ part: 1, offset: 55 });
  const a = player.seekGlobal(120);
  assert.equal(player.global, 120);
  const b = player.skip(-15);
  await Promise.all([a, b]);
  assert.equal(player.global, 105);
});

test('a superseded cross-part load does not replace the source', async () => {
  const { player, els } = setup();
  await player.open();
  const a = player.seek(2, 10);
  const b = player.seek(1, 42);
  await Promise.all([a, b]);
  await tick(10);
  assert.equal(els[player._cur].src, 'blob:p1');
  assert.equal(player.offset, 42);
});
