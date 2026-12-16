import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyPronunciations,
  parsePronunciations,
  mergePronunciations,
  hasNewer,
  cleanWritten,
  cleanSay,
  langOf,
  keyOf,
  splitKey,
  setPronunciation,
  deletePronunciation,
  findPronunciation,
  listPronunciations,
  wordMatcher,
  chaptersWith,
  MAX_WRITTEN,
  MAX_SAY,
} from '../js/pronunciations.js';
import { parseTiming } from '../js/formats.js';

const T = (min) => new Date(Date.UTC(2026, 11, 8, 12, min));
const iso = (min) => T(min).toISOString();
const entry = (say, min, deleted = false) => ({ say, updated: iso(min), deleted });

test('cleanWritten / cleanSay: cleaned, 1-60 and 1-200 characters (not UTF-16 units)', () => {
  assert.equal(cleanWritten('  Mus\ttang  '), 'Mus tang');
  assert.equal(cleanWritten('   '), '');
  assert.equal(cleanWritten('x'.repeat(MAX_WRITTEN)), 'x'.repeat(60));
  assert.equal(cleanWritten('x'.repeat(MAX_WRITTEN + 1)), '');
  assert.equal(cleanWritten('😀'.repeat(60)).length, 120, '60 characters even if 120 UTF-16 units');
  assert.equal(cleanSay('y'.repeat(MAX_SAY)), 'y'.repeat(200));
  assert.equal(cleanSay('y'.repeat(MAX_SAY + 1)), '');
  assert.equal(cleanSay(''), '');
});

test('langOf, keyOf, splitKey', () => {
  assert.equal(langOf('en'), 'en');
  assert.equal(langOf('fr-CA'), 'fr');
  assert.equal(langOf('de'), null);
  assert.equal(keyOf('fr', 'Pléiade'), 'fr:Pléiade');
  assert.deepEqual(splitKey('fr:Pléiade'), { lang: 'fr', written: 'Pléiade' });
  assert.deepEqual(splitKey('en:a: b'), { lang: 'en', written: 'a: b' }, 'first colon splits');
  assert.equal(splitKey('de:Haus'), null);
  assert.equal(splitKey('en:'), null);
  assert.equal(splitKey('en: padded'), null);
  assert.equal(splitKey(`en:${'x'.repeat(61)}`), null);
});

test('parsePronunciations keeps good entries and drops the rest (§2.7 lengths)', () => {
  const file = parsePronunciations(
    JSON.stringify({
      version: 1,
      entries: {
        'en:Mustang': entry('mustang', 0),
        'fr:Pléiade': entry('play ad', 1),
        'de:Haus': entry('house', 0),
        'en:NoTime': { say: 'x' },
        'en:Empty': entry('', 0),
        'en:Long': entry('y'.repeat(201), 0),
        [`en:${'w'.repeat(61)}`]: entry('w', 0),
        'en:Gone': { updated: iso(2), deleted: true },
        'en:Odd': 'nope',
      },
    }),
  );
  assert.deepEqual(Object.keys(file.entries), ['en:Mustang', 'fr:Pléiade', 'en:Gone']);
  assert.equal(file.entries['en:Gone'].say, 'Gone', 'a tombstone keeps a valid say');
  assert.equal(file.entries['en:Gone'].deleted, true);
  assert.deepEqual(parsePronunciations('not json'), emptyPronunciations());
  assert.deepEqual(parsePronunciations(null), emptyPronunciations());
  assert.deepEqual(parsePronunciations({ entries: [] }), emptyPronunciations());
});

test('mergePronunciations: newest updated wins per key; nothing dropped; inputs untouched', () => {
  const local = { version: 1, entries: { 'en:A': entry('a1', 5), 'en:B': entry('b1', 1) } };
  const remote = { version: 1, entries: { 'en:A': entry('a2', 4), 'en:B': entry('b2', 2), 'fr:C': entry('c', 0) } };
  const before = JSON.stringify([local, remote]);
  const m = mergePronunciations(local, remote);
  assert.equal(m.entries['en:A'].say, 'a1');
  assert.equal(m.entries['en:B'].say, 'b2');
  assert.equal(m.entries['fr:C'].say, 'c');
  assert.equal(JSON.stringify([local, remote]), before);
  // A newer save beats an older deletion (the tombstone is not permanent).
  const again = mergePronunciations({ version: 1, entries: { 'en:A': entry('new', 9) } }, { version: 1, entries: { 'en:A': entry('a', 8, true) } });
  assert.equal(again.entries['en:A'].deleted, false);
});

test('mergePronunciations: on a tie, deleted wins, then the larger canonical JSON, the same both ways', () => {
  const live = entry('x', 3);
  const dead = entry('x', 3, true);
  const one = (e) => ({ version: 1, entries: { 'en:K': e } });
  assert.equal(mergePronunciations(one(live), one(dead)).entries['en:K'].deleted, true);
  assert.equal(mergePronunciations(one(dead), one(live)).entries['en:K'].deleted, true);
  const a = entry('aaa', 3);
  const b = { deleted: false, updated: iso(3), say: 'bbb' }; // other key order, larger JSON
  assert.equal(mergePronunciations(one(a), one(b)).entries['en:K'].say, 'bbb');
  assert.equal(mergePronunciations(one(b), one(a)).entries['en:K'].say, 'bbb');
});

test('hasNewer: only when a merge would change the other side', () => {
  const remote = { version: 1, entries: { 'en:A': entry('a', 2) } };
  assert.equal(hasNewer(remote, remote), false);
  assert.equal(hasNewer({ version: 1, entries: { 'en:A': entry('a', 1) } }, remote), false);
  assert.equal(hasNewer({ version: 1, entries: { 'en:A': entry('b', 3) } }, remote), true);
  assert.equal(hasNewer({ version: 1, entries: { 'fr:A': entry('a', 0) } }, remote), true);
  assert.equal(hasNewer(mergePronunciations(remote, { version: 1, entries: { 'en:B': entry('b', 0) } }), remote), true);
});

test('setPronunciation: validates, cleans, and makes one entry of spellings that differ in capitals', () => {
  assert.equal(setPronunciation(emptyPronunciations(), 'de', 'Haus', 'house'), null);
  assert.equal(setPronunciation(emptyPronunciations(), 'en', '   ', 'x'), null);
  assert.equal(setPronunciation(emptyPronunciations(), 'en', 'x', 'y'.repeat(201)), null);
  const one = setPronunciation(emptyPronunciations(), 'en', ' Mustang ', ' mus  tang ', T(0));
  assert.equal(one.key, 'en:Mustang');
  assert.deepEqual(one.state.entries['en:Mustang'], { say: 'mus tang', updated: iso(0), deleted: false });
  const same = setPronunciation(one.state, 'en', 'Mustang', 'mus tang', T(5));
  assert.equal(same.state, one.state, 'no change, no new timestamp');
  const lower = setPronunciation(one.state, 'en', 'mustang', 'mustang', T(1));
  assert.equal(lower.state.entries['en:Mustang'].deleted, true, 'the other spelling is retired');
  assert.equal(lower.state.entries['en:mustang'].say, 'mustang');
  assert.equal(findPronunciation(lower.state, 'en', 'MUSTANG').key, 'en:mustang');
  assert.equal(listPronunciations(lower.state).length, 1);
  assert.equal(findPronunciation(lower.state, 'fr', 'mustang'), null, 'per language');
});

test('findPronunciation: the newest spelling decides, tombstones included', () => {
  const state = {
    version: 1,
    entries: { 'en:NASA': entry('nasa', 1), 'en:nasa': entry('nassa', 2) },
  };
  assert.equal(findPronunciation(state, 'en', 'Nasa').say, 'nassa');
  // The newest spelling was deleted: no fix, even though an older spelling is live.
  state.entries['en:nasa'] = entry('nassa', 3, true);
  assert.equal(findPronunciation(state, 'en', 'nasa'), null);
  assert.deepEqual(listPronunciations(state), []);
  // An older tombstone does not hide a newer live spelling.
  state.entries['en:NASA'] = entry('nasa', 4);
  assert.equal(findPronunciation(state, 'en', 'nasa').say, 'nasa');
  // A tie between a live and a deleted spelling goes to the tombstone, as in the merge.
  state.entries['en:nasa'] = entry('nassa', 4, true);
  assert.equal(findPronunciation(state, 'en', 'nasa'), null);
});

test('setPronunciation: the saved spelling is the newest even against a clock that ran ahead', () => {
  // Another device stamped "Mustang" later than this phone's clock.
  const ahead = { version: 1, entries: { 'en:Mustang': entry('mus tang', 30) } };
  const r = setPronunciation(ahead, 'en', 'mustang', 'mustang', T(1));
  assert.equal(findPronunciation(r.state, 'en', 'MUSTANG').say, 'mustang');
  const tomb = r.state.entries['en:Mustang'];
  const live = r.state.entries['en:mustang'];
  assert.equal(tomb.deleted, true);
  assert.ok(Date.parse(tomb.updated) > Date.parse(iso(30)), 'the tombstone beats the old entry in the merge');
  assert.ok(Date.parse(live.updated) > Date.parse(tomb.updated));
  // Merged on another device the result is the same.
  const merged = mergePronunciations(ahead, r.state);
  assert.equal(findPronunciation(merged, 'en', 'mustang').say, 'mustang');
  // Deleting after that hides every spelling, even with a clock behind both.
  const d = deletePronunciation(r.state, 'en', 'Mustang', T(0));
  assert.equal(findPronunciation(d, 'en', 'mustang'), null);
  assert.equal(findPronunciation(mergePronunciations(r.state, d), 'en', 'mustang'), null);
});

test('deletePronunciation tombstones every spelling; unchanged when nothing is live', () => {
  let s = setPronunciation(emptyPronunciations(), 'fr', 'Pléiade', 'play ad', T(0)).state;
  s = { ...s, entries: { ...s.entries, 'fr:pléiade': entry('plé', 0) } };
  const d = deletePronunciation(s, 'fr', 'PLÉIADE', T(4));
  assert.deepEqual(
    Object.values(d.entries).map((e) => [e.deleted, e.updated]),
    [
      [true, iso(4)],
      [true, iso(4)],
    ],
  );
  assert.equal(d.entries['fr:Pléiade'].say, 'play ad', 'the say stays valid');
  assert.equal(deletePronunciation(d, 'fr', 'Pléiade', T(5)), d);
  assert.deepEqual(listPronunciations(d), []);
  // Saved again later: live again.
  const back = setPronunciation(d, 'fr', 'Pléiade', 'plé-yad', T(6)).state;
  assert.equal(findPronunciation(back, 'fr', 'pléiade').say, 'plé-yad');
});

test('listPronunciations: live fixes by written form, then language', () => {
  let s = emptyPronunciations();
  s = setPronunciation(s, 'fr', 'Zola', 'zo la', T(0)).state;
  s = setPronunciation(s, 'en', 'apple', 'ap pull', T(0)).state;
  s = setPronunciation(s, 'en', 'Zola', 'zoh la', T(0)).state;
  s = setPronunciation(s, 'en', 'Gone', 'x', T(0)).state;
  s = deletePronunciation(s, 'en', 'Gone', T(1));
  assert.deepEqual(
    listPronunciations(s).map((p) => p.key),
    ['en:apple', 'en:Zola', 'fr:Zola'],
  );
});

const timing = (...texts) => parseTiming({ blocks: texts.map((text, i) => ({ type: 'sentence', i, text, start: i, end: i + 0.5, paragraph: 0 })) });

test('wordMatcher: whole words, ignoring capitals, phrases across spaces', () => {
  const re = wordMatcher('quidditch');
  assert.ok(re.test('A game of Quidditch.'));
  assert.ok(!re.test('quidditches all round'));
  assert.ok(!re.test('superquidditch'));
  assert.ok(wordMatcher('Pléiade').test('la pléiade,'));
  assert.ok(wordMatcher('abbaye').test("l'abbaye"), 'an elided article is not part of the word');
  assert.ok(wordMatcher('New  York').test('to new\nyork'));
  assert.ok(wordMatcher('C++').test('in C++ code'), 'regex characters are literal');
  assert.equal(wordMatcher('  '), null);
});

test('chaptersWith: the parts whose stored sentences have the word; missing timings not scanned', () => {
  const parts = [
    { index: 1, timing: timing('Nothing here.', 'Still nothing.') },
    { index: 2, timing: timing('The Mustang roared.') },
    { index: 3, timing: undefined },
    { index: 4, timing: timing('mustang, MUSTANG!') },
  ];
  assert.deepEqual(chaptersWith(parts, 'Mustang'), { parts: [2, 4], scanned: 3, total: 4 });
  assert.deepEqual(chaptersWith(parts, 'zebra'), { parts: [], scanned: 3, total: 4 });
  // Footnotes are never spoken, so they do not count.
  const note = parseTiming({ blocks: [{ type: 'sentence', i: 0, text: 'Hi.', start: 0, end: 1, paragraph: 0 }, { type: 'footnote', text: 'Mustang', paragraph: 0 }] });
  assert.deepEqual(chaptersWith([{ index: 1, timing: note }], 'Mustang').parts, []);
});
