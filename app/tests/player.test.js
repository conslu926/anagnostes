import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Player, clampRate, unlockAudio, silentWav } from '../js/player.js';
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

function setup({
  ms = new FakeMediaSession(),
  over = {},
  durations,
  getAudioUrl,
  now,
  trackButtons,
  audioSession = null,
  artwork,
} = {}) {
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
    meta: { title: 'A Book', author: 'An Author', artwork },
    createAudio: () => {
      const el = new FakeAudio(dur);
      els.push(el);
      return el;
    },
    mediaSession: ms,
    trackButtons,
    audioSession,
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
  const { player, els, events, urlCalls } = setup();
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
  assert.deepEqual(urlCalls, [1, 2], 'next part fetched as soon as a part is open');
  assert.equal(els.length, 1, 'one element for every part');
  assert.deepEqual(events.find((e) => e[0] === 'seek')[1], { part: 1, offset: 35, global: 35 });
});

test('ended moves the same element to the next part and plays it in the same task', async () => {
  const { player, els, events } = setup();
  await player.open();
  await player.play();
  await tick();
  events.length = 0;
  const el = els[0];
  const calls = el.playCalls;
  el.finish();
  assert.equal(el.src, 'blob:p2', 'new source on the same element');
  assert.equal(el.playCalls, calls + 1, 'play() ran inside the ended handler');
  assert.equal(els.length, 1);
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
  assert.ok(els.length === 1);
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

test('a preload in flight never replaces the part we jump back to', async () => {
  const slow3 = deferred();
  const { player, els } = setup({
    over: THREE,
    durations: { 'blob:p1': 60, 'blob:p2': 60, 'blob:p3': 60 },
    getAudioUrl: (p) => (p === 3 ? slow3.promise : `blob:p${p}`),
  });
  await player.open();
  await player.play();
  await tick();
  player.current.finish(); // now part 2; the part 3 preload is waiting for its URL
  assert.equal(player.part, 2);
  await player.seek(1, 5);
  slow3.resolve('blob:p3');
  await tick(10);
  assert.equal(player.part, 1);
  assert.equal(player.current.src, 'blob:p1');
  assert.equal(player.offset, 5);
  assert.equal(els.length, 1);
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

// ---- one element, loop wrap, lock screen (iOS background playback) ---------------------------

test('parts before the last loop, so the element never reaches a natural end mid-book', async () => {
  const { player, els } = setup();
  await player.open({ part: 1 });
  assert.equal(els[0].loop, true);
  await player.seek(2, 0);
  assert.equal(els[0].loop, false, 'the last part ends normally');
  await player.seek(1, 0);
  assert.equal(els[0].loop, true);
});

test('a loop wrap at the end of a part moves to the next part in the same task', async () => {
  const { player, els, events } = setup();
  await player.open();
  await player.play();
  await tick();
  const el = els[0];
  el.at(97);
  el.at(99.8);
  events.length = 0;
  const calls = el.playCalls;
  el.wrap();
  assert.equal(el.src, 'blob:p2');
  assert.equal(el.playCalls, calls + 1, 'play() ran inside the seeking handler');
  assert.equal(player.part, 2);
  assert.equal(player.global, 100);
  assert.ok(names(events).includes('partchange'));
  assert.ok(!names(events).includes('seek'), 'a part change is not a seek');
  assert.ok(
    events.filter((e) => e[0] === 'position').every((e) => e[1].part === 2),
    'the wrap never reports the start of the old part',
  );
  await tick();
  assert.equal(player.playing, true);
  assert.equal(errors(events).length, 0);
  assert.equal(els.length, 1);
});

test('a wrap seen only through timeupdate (no seeking event) still advances', async () => {
  const { player, els } = setup();
  await player.open();
  await player.play();
  await tick();
  els[0].at(98);
  els[0].at(0.4); // a throttled hidden page: the next timeupdate is already past the wrap
  assert.equal(player.part, 2);
});

test('our own jump from the end of a part to its start is not a wrap', async () => {
  const { player, els } = setup();
  await player.open({ part: 1, offset: 98 });
  await player.play();
  await tick();
  els[0].at(99);
  await player.seek(1, 0);
  els[0]._fire('seeking');
  els[0].at(0.3);
  assert.equal(player.part, 1);
  assert.equal(els[0].src, 'blob:p1');
  // An outside seek elsewhere in the part is not one either.
  els[0].at(40);
  els[0].currentTime = 0.5;
  els[0]._fire('seeking');
  assert.equal(player.part, 1);
});

test('a wrap before the next URL is ready loads it and continues playing', async () => {
  const slow = deferred();
  const { player, els, events } = setup({ getAudioUrl: (p) => (p === 2 ? slow.promise : `blob:p${p}`) });
  await player.open();
  await player.play();
  els[0].at(99);
  els[0].wrap();
  assert.equal(player.part, 2, 'reported as the next part while it loads');
  assert.equal(els[0].paused, true, 'the old part does not play on from its start');
  slow.resolve('blob:p2');
  await tick(10);
  assert.equal(els[0].src, 'blob:p2');
  assert.equal(els[0].paused, false);
  assert.equal(player.playing, true);
  assert.equal(errors(events).length, 0);
});

test('a refused play() at a part change stops with an error (no silent wedge)', async () => {
  const { player, els, events } = setup();
  await player.open();
  await player.play();
  await tick();
  const el = els[0];
  el.play = () => {
    const e = new Error('not allowed');
    e.name = 'NotAllowedError';
    return Promise.reject(e);
  };
  el.at(99);
  el.wrap();
  await tick();
  assert.equal(player.playing, false);
  assert.deepEqual(errors(events).map((e) => e[1].part), [2]);
});

test('destroy detaches from a shared element so the next item can reuse it', async () => {
  const shared = new FakeAudio({ 'blob:p1': 100, 'blob:p2': 50 });
  const make = () =>
    new Player({
      timeline: makeTimeline(),
      getAudioUrl: (p) => `blob:p${p}`,
      createAudio: () => shared,
      mediaSession: null,
      audioSession: null,
      doc: null,
      raf: null,
    });
  const first = make();
  const seen = [];
  first.addEventListener('position', () => seen.push('first'));
  await first.open();
  await first.play();
  first.destroy();
  assert.equal(shared.src, '');
  assert.equal(shared.paused, true);
  assert.equal(shared.loop, false);
  seen.length = 0;
  const second = make();
  await second.open({ part: 1, offset: 10 });
  shared.at(11);
  shared.finish();
  assert.deepEqual(seen, [], 'the destroyed player no longer listens');
  assert.equal(second.part, 2);
});

test('lock screen: ±skip buttons (no track handlers) when trackButtons is false', async () => {
  const ms = new FakeMediaSession();
  const { player } = setup({ ms, trackButtons: false });
  await player.open({ part: 1, offset: 50 });
  assert.equal(ms.handlers.previoustrack, null);
  assert.equal(ms.handlers.nexttrack, null);
  for (const a of ['play', 'pause', 'stop', 'seekbackward', 'seekforward', 'seekto']) {
    assert.equal(typeof ms.handlers[a], 'function', a);
  }
  await ms.handlers.seekforward({});
  assert.equal(player.global, 65, 'default skip is 15 s');
  await ms.handlers.seekbackward({ seekOffset: 10 });
  assert.equal(player.global, 55, 'the OS seekOffset is honoured');
  await ms.handlers.seekforward({ seekOffset: 0 });
  assert.equal(player.global, 70, 'an invalid offset falls back to 15 s');
});

test('lock screen: handlers are registered again when playback starts', async () => {
  const ms = new FakeMediaSession();
  const { player, els } = setup({ ms });
  await player.open();
  ms.handlers.play = null; // as if iOS had dropped them before the element was Now Playing
  els[0]._fire('playing');
  assert.equal(typeof ms.handlers.play, 'function');
  player.destroy();
  els[0]._fire('playing');
  assert.equal(ms.handlers.play, null, 'not after destroy');
});

test('lock screen: seekto scrubbing uses fastSeek inside the part, a plain seek across parts', async () => {
  const ms = new FakeMediaSession();
  const { player, els } = setup({ ms });
  await player.open();
  await ms.handlers.seekto({ seekTime: 42, fastSeek: true });
  assert.deepEqual(els[0].fastSeeks, [42]);
  assert.equal(player.global, 42);
  await ms.handlers.seekto({ seekTime: 120 });
  assert.equal(player.global, 120);
  assert.deepEqual(els[0].fastSeeks, [42]);
  await ms.handlers.seekto({}); // no seekTime: ignored
  assert.equal(player.global, 120);
});

test('lock screen: position state is global, guarded, and refreshed while playing', async () => {
  let t = 0;
  const ms = new FakeMediaSession();
  const { player, els } = setup({ ms, now: () => t });
  await player.open({ part: 2, offset: 5, rate: 1.5 });
  assert.deepEqual(ms.positions.at(-1), { duration: 150, playbackRate: 1.5, position: 105 });
  await player.play();
  const n = ms.positions.length;
  els[0].at(6);
  assert.equal(ms.positions.length, n, 'not on every timeupdate');
  t = 11000;
  els[0].at(16);
  assert.deepEqual(ms.positions.at(-1), { duration: 150, playbackRate: 1.5, position: 116 });
  // A throwing setPositionState (older iOS) never breaks playback.
  ms.setPositionState = () => {
    throw new TypeError('bad state');
  };
  await player.seek(1, 3);
  assert.equal(player.global, 3);
});

test('lock screen: no position state for an item without a valid duration', async () => {
  const ms = new FakeMediaSession();
  const { player } = setup({
    ms,
    over: { totalDuration: 0, parts: [{ index: 1, title: 'One', audio: 'part-001.mp3', timing: 'part-001.json', duration: 0 }], toc: [] },
    durations: { 'blob:p1': 0 },
  });
  await player.open();
  player.setRate(1.2);
  assert.equal(ms.positions.length, 0);
});

test('lock screen: metadata follows the chapter, keeps artwork, and is cleared on destroy', async () => {
  const ms = new FakeMediaSession();
  globalThis.MediaMetadata = class {
    constructor(o) {
      Object.assign(this, o);
    }
  };
  try {
    const artwork = [{ src: 'blob:cover', sizes: '600x900', type: 'image/jpeg' }];
    const { player, els } = setup({ ms, artwork });
    await player.open({ part: 1, offset: 10 });
    assert.equal(ms.metadata.album, 'Chapter 1');
    assert.equal(ms.metadata.artist, 'An Author');
    assert.deepEqual(ms.metadata.artwork, artwork);
    await player.play();
    els[0].at(99);
    els[0].wrap(); // into part 2 = Chapter 2
    assert.equal(ms.metadata.album, 'Chapter 2');
    assert.equal(ms.playbackState, 'playing');
    player.pause();
    assert.equal(ms.playbackState, 'paused');
    player.destroy();
    assert.equal(ms.metadata, null);
    assert.equal(ms.playbackState, 'none');
  } finally {
    delete globalThis.MediaMetadata;
  }
});

test('the audio session is asked for playback, and a refusal is harmless', () => {
  const session = { type: 'auto' };
  setup({ audioSession: session });
  assert.equal(session.type, 'playback');
  const locked = {
    get type() {
      return 'auto';
    },
    set type(v) {
      throw new Error('read-only');
    },
  };
  assert.doesNotThrow(() => setup({ audioSession: locked }));
});

// ---- unlock (Continue card on iOS) ------------------------------------------------------------

test('silentWav is a valid short PCM WAV data URL', () => {
  const url = silentWav();
  assert.ok(url.startsWith('data:audio/wav;base64,'));
  const bytes = Buffer.from(url.split(',')[1], 'base64');
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.readUInt32LE(24), 8000);
  assert.equal(silentWav(), url, 'built once');
});

test('unlockAudio plays silence on an idle element inside the tap, then pauses it', async () => {
  const el = new FakeAudio({ [silentWav()]: 0.5 });
  unlockAudio(el);
  assert.equal(el.playCalls, 1, 'play() ran synchronously');
  assert.equal(el.src, silentWav());
  await tick(10);
  assert.equal(el.paused, true);
});

test('unlockAudio on a paused element with a source plays and pauses in the same task', () => {
  const el = new FakeAudio({ 'blob:x': 10 });
  el.src = 'blob:x';
  unlockAudio(el);
  assert.equal(el.playCalls, 1);
  assert.equal(el.paused, true);
  assert.equal(el.src, 'blob:x');
  const playing = new FakeAudio({});
  playing.paused = false;
  unlockAudio(playing);
  assert.equal(playing.playCalls, 0, 'a playing element is left alone');
  assert.doesNotThrow(() => unlockAudio(null));
});

test('a Player on a just-unlocked element ignores the silence and plays when asked', async () => {
  const el = new FakeAudio({ [silentWav()]: 0.5, 'blob:p1': 100, 'blob:p2': 50 });
  unlockAudio(el); // in the tap
  const player = new Player({
    timeline: makeTimeline(),
    getAudioUrl: (p) => `blob:p${p}`,
    createAudio: () => el,
    mediaSession: null,
    audioSession: null,
    doc: null,
    raf: null,
  });
  const errs = [];
  player.addEventListener('error', (e) => errs.push(e.detail));
  await tick(10); // the silence's queued events arrive
  assert.equal(player.playing, false);
  await player.open({ part: 1, offset: 20 });
  await player.play();
  await tick();
  assert.equal(el.src, 'blob:p1');
  assert.equal(el.paused, false);
  assert.equal(player.playing, true);
  assert.deepEqual(errs, []);
});

// ---- review round 1: failed part change, short parts, sparse ticks, stale reads ----------------

const SHORT_FIRST = (first) => ({
  totalDuration: first + 50,
  parts: [
    { index: 1, title: 'One', audio: 'part-001.mp3', timing: 'part-001.json', duration: first },
    { index: 2, title: 'Two', audio: 'part-002.mp3', timing: 'part-002.json', duration: 50 },
  ],
  toc: [],
});

test('a part change whose next part fails to load stays at the next part, and play() retries it', async () => {
  let fail = true;
  const { player, els, events } = setup({
    getAudioUrl: (p) => (p === 2 && fail ? Promise.reject(new Error('not downloaded')) : `blob:p${p}`),
  });
  await player.open();
  await player.play();
  await tick(); // the preload of part 2 fails quietly
  const saved = [];
  player.addEventListener('statechange', (e) => {
    if (!e.detail.playing) saved.push([player.part, player.offset, player.global]); // what main.js saves
  });
  els[0].at(99);
  els[0].wrap();
  await tick(10);
  assert.equal(player.playing, false);
  assert.deepEqual(errors(events).map((e) => e[1].part), [2]);
  assert.deepEqual(saved, [[2, 0, 100]], 'saved at the start of part 2, not of part 1');
  assert.deepEqual([player.part, player.offset, player.global, player.sentence], [2, 0, 100, 0]);
  els[0].at(0.4); // the paused element still holds part 1; ticks must not undo the resume point
  assert.equal(player.part, 2);
  fail = false;
  await player.play();
  await tick();
  assert.equal(els[0].src, 'blob:p2');
  assert.deepEqual([player.part, player.offset], [2, 0]);
  assert.equal(player.playing, true);
  assert.equal(els[0].paused, false);
});

test('a seek after a failed part change replaces its resume point', async () => {
  const { player, els } = setup({
    getAudioUrl: (p) => (p === 2 ? Promise.reject(new Error('offline')) : `blob:p${p}`),
  });
  await player.open();
  await player.play();
  await tick();
  els[0].at(99);
  els[0].wrap();
  await tick(10);
  assert.equal(player.part, 2);
  await player.seek(1, 30);
  assert.deepEqual([player.part, player.offset], [1, 30]);
});

test('a part under 3 s does not loop; it ends and advances', async () => {
  const { player, els, events } = setup({
    over: SHORT_FIRST(0.8),
    durations: { 'blob:p1': 0.8, 'blob:p2': 50 },
  });
  await player.open();
  assert.equal(els[0].loop, false);
  await player.play();
  await tick();
  els[0].at(0.5);
  els[0].finish();
  assert.equal(player.part, 2);
  assert.equal(els[0].src, 'blob:p2');
  assert.equal(errors(events).length, 0);
});

test('a short looping part (4 s) wraps on a relative threshold, not on jitter', async () => {
  const { player, els } = setup({ over: SHORT_FIRST(4), durations: { 'blob:p1': 4, 'blob:p2': 50 } });
  await player.open();
  assert.equal(els[0].loop, true);
  await player.play();
  await tick();
  els[0].at(1.2);
  els[0].currentTime = 0.9; // small backward jitter in the first half: not a wrap
  els[0]._fire('seeking');
  assert.equal(player.part, 1);
  els[0].at(3.1);
  els[0].wrap();
  assert.equal(player.part, 2);
});

test('a wrap seen after a sparse tick (mid-part) still advances', async () => {
  const { player, els } = setup();
  await player.open();
  await player.play();
  await tick();
  els[0].at(55); // last tick a locked phone delivered, 45 s before the end
  els[0].wrap();
  assert.equal(player.part, 2);
  assert.equal(els[0].src, 'blob:p2');
});

test('a user seek to 0 from late in a part does not advance', async () => {
  const { player, els } = setup();
  await player.open();
  await player.play();
  await tick();
  els[0].at(80);
  await player.seek(1, 0);
  els[0]._fire('seeking');
  els[0].at(0.5);
  assert.equal(player.part, 1);
  assert.equal(els[0].src, 'blob:p1');
  await scrubTo(player, 0); // the lock-screen scrubber goes through seek() too
  els[0]._fire('seeking');
  assert.equal(player.part, 1);
});

async function scrubTo(player, t) {
  await player.seekGlobal(t, { fast: true });
}

test('a read right after a wrap (before any event) already reports the next part', async () => {
  const { player, els } = setup();
  await player.open();
  await player.play();
  await tick();
  els[0].at(99);
  els[0].currentTime = 0.2; // the loop happened; seeking/timeupdate not dispatched yet
  assert.equal(player.part, 2, 'e.g. a save on visibilitychange');
  assert.equal(player.global, 100);
  assert.equal(els[0].src, 'blob:p2');
});

test('the rate is applied again when the new part starts playing', async () => {
  const { player, els } = setup();
  await player.open({ rate: 1.5 });
  await player.play();
  await tick();
  els[0].at(99);
  els[0].wrap();
  els[0].playbackRate = 1; // older iOS dropped it during the load
  els[0]._fire('playing');
  assert.equal(els[0].playbackRate, 1.5);
  assert.equal(player.rate, 1.5);
});
