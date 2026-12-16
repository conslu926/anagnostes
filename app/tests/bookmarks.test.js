// Bookmarks (ARCHITECTURE §2.8): parse, merge, edits, reading helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyBookmarks,
  parseBookmarks,
  mergeBookmarks,
  hasNewer,
  addBookmark,
  updateBookmark,
  deleteBookmark,
  deleteItemBookmarks,
  listBookmarks,
  partBookmarks,
  bookmarkAt,
  groupByItem,
  chapterTitleAt,
  snippet,
  cleanNote,
  firstLine,
  colorOf,
  newBookmarkId,
  MAX_NOTE,
  hasRange,
  validRange,
  bookmarkRange,
  sentenceRange,
  isWholeSentence,
  rangeText,
  rangeFields,
  partRanges,
  rangesAt,
  exactRange,
  paintSegments,
  bookmarksInPart,
  comparePos,
  rangeBetween,
} from '../js/bookmarks.js';
import { bookmarkLabel, bookmarksSummary, colorLabel, NO_BOOKMARKS } from '../js/ui/bookmarks.js';

const T0 = '2026-12-01T10:00:00.000Z';
const T1 = '2026-12-01T11:00:00.000Z';
const entry = (over = {}) => ({
  item: 'book-12345678',
  part: 1,
  sentence: 3,
  color: 'amber',
  note: '',
  text: 'A sentence.',
  created: T0,
  updated: T0,
  deleted: false,
  ...over,
});
const file = (bookmarks) => ({ version: 1, bookmarks });

test('parseBookmarks: keeps valid entries, drops bad ones, tolerates garbage', () => {
  assert.deepEqual(parseBookmarks('not json'), emptyBookmarks());
  assert.deepEqual(parseBookmarks([1, 2]), emptyBookmarks());
  assert.deepEqual(parseBookmarks({ bookmarks: [] }), emptyBookmarks());
  const got = parseBookmarks(
    JSON.stringify(
      file({
        'b-0000000a': entry(),
        'b-0000000b': entry({ color: 'teal', note: 'x'.repeat(MAX_NOTE + 10), text: 'y'.repeat(300), created: 'nope' }),
        'bad-id': entry(),
        'b-0000000c': entry({ part: 0 }),
        'b-0000000d': entry({ sentence: -1 }),
        'b-0000000e': entry({ updated: 'never' }),
        'b-0000000f': entry({ item: '' }),
        'b-00000010': 'string',
      }),
    ),
  );
  assert.deepEqual(Object.keys(got.bookmarks).sort(), ['b-0000000a', 'b-0000000b']);
  const b = got.bookmarks['b-0000000b'];
  assert.equal(b.color, 'teal', 'an unknown colour is kept as written');
  assert.equal(colorOf(b), 'amber', 'and shows as amber');
  assert.equal([...b.note].length, MAX_NOTE);
  assert.equal([...b.text].length, 120);
  assert.equal(b.created, b.updated, 'a bad created falls back to updated');
});

test('mergeBookmarks: newest wins; a tie goes to the deletion, then the larger JSON; same either way', () => {
  const a = file({ 'b-00000001': entry({ note: 'old' }), 'b-00000002': entry() });
  const b = file({ 'b-00000001': entry({ note: 'new', updated: T1 }), 'b-00000003': entry({ sentence: 9 }) });
  const m = mergeBookmarks(a, b);
  assert.equal(m.bookmarks['b-00000001'].note, 'new');
  assert.deepEqual(Object.keys(m.bookmarks).sort(), ['b-00000001', 'b-00000002', 'b-00000003']);
  assert.deepEqual(mergeBookmarks(b, a), m);

  const live = file({ 'b-00000001': entry() });
  const dead = file({ 'b-00000001': entry({ deleted: true }) });
  assert.equal(mergeBookmarks(live, dead).bookmarks['b-00000001'].deleted, true);
  assert.equal(mergeBookmarks(dead, live).bookmarks['b-00000001'].deleted, true);

  const blue = file({ 'b-00000001': entry({ color: 'blue' }) });
  const rose = file({ 'b-00000001': entry({ color: 'rose' }) });
  assert.deepEqual(mergeBookmarks(blue, rose), mergeBookmarks(rose, blue));
  assert.deepEqual(a, file({ 'b-00000001': entry({ note: 'old' }), 'b-00000002': entry() }), 'inputs untouched');
});

test('hasNewer: only when the first adds or beats something', () => {
  const a = file({ 'b-00000001': entry() });
  assert.equal(hasNewer(a, a), false);
  assert.equal(hasNewer(a, emptyBookmarks()), true);
  assert.equal(hasNewer(a, file({ 'b-00000001': entry({ updated: T1 }) })), false);
  assert.equal(hasNewer(file({ 'b-00000001': entry({ updated: T1 }) }), a), true);
});

test('addBookmark: validates, cleans, defaults to amber; never reuses an id', () => {
  const now = new Date(T0);
  assert.equal(addBookmark(emptyBookmarks(), { item: '', part: 1, sentence: 0 }, { now }), null);
  assert.equal(addBookmark(emptyBookmarks(), { item: 'x', part: 0, sentence: 0 }, { now }), null);
  assert.equal(addBookmark(emptyBookmarks(), { item: 'x', part: 1, sentence: 1.5 }, { now }), null);
  const r = addBookmark(
    emptyBookmarks(),
    { item: 'x', part: 2, sentence: 4, text: '  Hello\n  world  ', color: 'mauve', note: ' a\r\nb\u0007 ' },
    { now, id: 'b-000000aa' },
  );
  assert.equal(r.id, 'b-000000aa');
  assert.deepEqual(r.state.bookmarks['b-000000aa'], {
    item: 'x',
    part: 2,
    sentence: 4,
    color: 'amber',
    note: 'a\nb',
    text: 'Hello world',
    created: T0,
    updated: T0,
    deleted: false,
  });
  const again = addBookmark(r.state, { item: 'x', part: 1, sentence: 0 }, { now, id: 'b-000000aa' });
  assert.notEqual(again.id, 'b-000000aa');
  assert.match(again.id, /^b-[0-9a-f]{8}$/);
});

test('updateBookmark / deleteBookmark: strictly newer stamps; no-ops keep the same state', () => {
  const st = file({ 'b-00000001': entry({ updated: T1 }) });
  const skewed = new Date(T0); // a clock behind the entry
  const up = updateBookmark(st, 'b-00000001', { color: 'violet', note: 'n' }, skewed);
  assert.equal(up.bookmarks['b-00000001'].color, 'violet');
  assert.ok(Date.parse(up.bookmarks['b-00000001'].updated) > Date.parse(T1));
  assert.equal(updateBookmark(st, 'b-00000001', { color: 'amber', note: '' }), st);
  assert.equal(updateBookmark(st, 'b-00000001', { color: 'nope' }), st);
  assert.equal(updateBookmark(st, 'b-missing0', { color: 'blue' }), st);
  const del = deleteBookmark(st, 'b-00000001', skewed);
  assert.equal(del.bookmarks['b-00000001'].deleted, true);
  assert.equal(deleteBookmark(del, 'b-00000001'), del);
  assert.equal(updateBookmark(del, 'b-00000001', { color: 'blue' }), del);
});

test('deleteItemBookmarks: tombstones every live bookmark of the item, others untouched', () => {
  const st = file({
    'b-00000001': entry(),
    'b-00000002': entry({ sentence: 5 }),
    'b-00000003': entry({ item: 'other-00000000' }),
  });
  const out = deleteItemBookmarks(st, 'book-12345678', new Date(T1));
  assert.equal(out.bookmarks['b-00000001'].deleted, true);
  assert.equal(out.bookmarks['b-00000002'].deleted, true);
  assert.equal(out.bookmarks['b-00000003'].deleted, false);
  assert.equal(deleteItemBookmarks(st, 'none-00000000'), st);
  assert.equal(listBookmarks(out).length, 1);
});

test('list, part map, groups, chapter titles', () => {
  const st = file({
    'b-00000001': entry({ part: 2, sentence: 0 }),
    'b-00000002': entry({ part: 1, sentence: 7 }),
    'b-00000003': entry({ part: 1, sentence: 7, color: 'blue', updated: T1 }), // same sentence, newer
    'b-00000004': entry({ part: 1, sentence: 1, deleted: true }),
    'b-00000005': entry({ item: 'gone-00000000' }),
  });
  assert.deepEqual(listBookmarks(st, 'book-12345678').map((b) => b.id), ['b-00000002', 'b-00000003', 'b-00000001']);
  const m = partBookmarks(st, 'book-12345678', 1);
  assert.deepEqual([...m.keys()], [7]);
  assert.equal(m.get(7).color, 'blue');
  assert.equal(bookmarkAt(st, 'book-12345678', 1, 1), null);
  const groups = groupByItem(st, [{ id: 'book-12345678', title: 'Book' }, { id: 'empty-0000000', title: 'E' }]);
  assert.deepEqual(groups.map((g) => [g.title, g.bookmarks.length]), [['Book', 3]]);

  const manifest = {
    parts: [{ title: 'One' }, { title: 'Two' }],
    toc: [
      { title: 'Part I', level: 0, part: 1, sentence: 0 },
      { title: 'Ch 1', level: 1, part: 1, sentence: 0 },
      { title: 'Ch 2', level: 1, part: 1, sentence: 10 },
    ],
  };
  assert.equal(chapterTitleAt(manifest, 1, 3), 'Ch 1');
  assert.equal(chapterTitleAt(manifest, 1, 10), 'Ch 2');
  assert.equal(chapterTitleAt(manifest, 2, 0), 'Ch 2');
  assert.equal(chapterTitleAt({ parts: [{ title: 'One' }], toc: [] }, 1, 0), 'One');
  assert.equal(chapterTitleAt(null, 1, 0), '');
});

test('snippet, note helpers, ids, labels', () => {
  assert.equal(snippet('a  b\n c'), 'a b c');
  const long = snippet('é'.repeat(200));
  assert.equal([...long].length, 120);
  assert.ok(long.endsWith('…'));
  assert.equal(cleanNote('  \n '), '');
  assert.equal(firstLine('\n  first \nsecond'), 'first');
  assert.equal(newBookmarkId(() => [0, 1, 254, 255]), 'b-0001feff');
  assert.equal(colorLabel('nope'), 'Amber');
  assert.equal(bookmarkLabel({ color: 'rose', text: 'Hi.', note: 'n1\nn2' }, 'Ch 1'), 'Rose bookmark. Hi.. Note: n1. Ch 1');
  assert.equal(bookmarksSummary(0, 0), NO_BOOKMARKS);
  assert.equal(bookmarksSummary(1, 1), '1 bookmark');
  assert.equal(bookmarksSummary(5, 2), '5 bookmarks in 2 items');
});

// ---------------------------------------------------------------- ranges (§2.8)
const TX = ['A game of Quidditch.', 'Harry flew high.', 'The end.'];

test('parseBookmarks keeps a well-formed range and ignores a malformed one, keeping the bookmark', () => {
  const got = parseBookmarks(
    file({
      'b-00000001': entry({ sentence: 0, from: 2, endSentence: 1, to: 5 }),
      'b-00000002': entry({ sentence: 1, from: 3, endSentence: 1, to: 3 }), // empty
      'b-00000003': entry({ sentence: 2, from: 0, endSentence: 1, to: 4 }), // ends before it starts
      'b-00000004': entry({ sentence: 0, from: 1, to: 4 }), // not all three
      'b-00000005': entry({ sentence: 0, from: -1, endSentence: 0, to: 4 }),
      'b-00000006': entry({ sentence: 0, from: 1.5, endSentence: 0, to: 4, note: 'kept' }),
    }),
  );
  const b = got.bookmarks;
  assert.equal(Object.keys(b).length, 6, 'no bookmark is dropped');
  assert.deepEqual([b['b-00000001'].from, b['b-00000001'].endSentence, b['b-00000001'].to], [2, 1, 5]);
  for (const id of ['b-00000002', 'b-00000003', 'b-00000004', 'b-00000005', 'b-00000006']) {
    assert.equal('from' in b[id] || 'endSentence' in b[id] || 'to' in b[id], false, id);
  }
  assert.equal(b['b-00000006'].note, 'kept');
});

test('hasRange / validRange / bookmarkRange: out of bounds shows the whole start sentence', () => {
  assert.equal(hasRange({ sentence: 0, from: 0, endSentence: 0, to: 1 }), true);
  assert.equal(hasRange({ sentence: 0, from: 1, endSentence: 0, to: 1 }), false);
  assert.equal(hasRange({ sentence: 1, from: 5, endSentence: 2, to: 0 }), true, 'end of one sentence to the start of the next');
  assert.equal(validRange({ sentence: 0, from: 2, endSentence: 1, to: 5 }, TX), true);
  assert.equal(validRange({ sentence: 0, from: 2, endSentence: 1, to: 17 }, TX), false, 'past the end text');
  assert.equal(validRange({ sentence: 0, from: 21, endSentence: 0, to: 22 }, TX), false);
  assert.equal(validRange({ sentence: 2, from: 0, endSentence: 3, to: 1 }, TX), false, 'no such sentence');
  assert.deepEqual(bookmarkRange(entry({ sentence: 0, from: 2, endSentence: 1, to: 5 }), TX), { sentence: 0, from: 2, endSentence: 1, to: 5 });
  assert.deepEqual(bookmarkRange(entry({ sentence: 1 }), TX), { sentence: 1, from: 0, endSentence: 1, to: 16 });
  assert.deepEqual(bookmarkRange(entry({ sentence: 1, from: 0, endSentence: 1, to: 99 }), TX), { sentence: 1, from: 0, endSentence: 1, to: 16 });
  assert.equal(bookmarkRange(entry({ sentence: 9 }), TX), null);
  assert.deepEqual(sentenceRange(2, TX), { sentence: 2, from: 0, endSentence: 2, to: 8 });
  assert.equal(sentenceRange(3, TX), null);
  assert.equal(isWholeSentence({ sentence: 2, from: 0, endSentence: 2, to: 8 }, TX), true);
  assert.equal(isWholeSentence({ sentence: 2, from: 0, endSentence: 2, to: 7 }, TX), false);
});

test('rangeText, positions, rangeFields', () => {
  assert.equal(rangeText({ sentence: 0, from: 10, endSentence: 0, to: 19 }, TX), 'Quidditch');
  assert.equal(rangeText({ sentence: 0, from: 10, endSentence: 2, to: 3 }, TX), 'Quidditch. Harry flew high. The');
  assert.ok(comparePos({ i: 0, off: 20 }, { i: 1, off: 0 }) < 0);
  assert.deepEqual(rangeBetween({ i: 1, off: 2 }, { i: 0, off: 4 }), { sentence: 0, from: 4, endSentence: 1, to: 2 });
  assert.deepEqual(rangeFields({ sentence: 1, from: 0, endSentence: 1, to: 16 }, TX), { sentence: 1 }, 'a whole sentence: no range fields');
  assert.deepEqual(rangeFields({ sentence: 1, from: 0, endSentence: 1, to: 5 }, TX), { sentence: 1, from: 0, endSentence: 1, to: 5 });
  assert.deepEqual(rangeFields({ sentence: 1, from: 0, endSentence: 1, to: 50 }, TX), { sentence: 1 }, 'does not fit');
});

test('addBookmark stores a range (and its covered text), but not for a whole sentence', () => {
  const now = new Date(T0);
  const a = addBookmark(emptyBookmarks(), { item: 'it', part: 1, sentence: 0, from: 10, endSentence: 0, to: 19, text: 'Quidditch' }, { now, id: 'b-00000001', texts: TX });
  const e = a.state.bookmarks['b-00000001'];
  assert.deepEqual([e.sentence, e.from, e.endSentence, e.to, e.text], [0, 10, 0, 19, 'Quidditch']);
  const w = addBookmark(emptyBookmarks(), { item: 'it', part: 1, sentence: 1, from: 0, endSentence: 1, to: 16, text: TX[1] }, { now, id: 'b-00000002', texts: TX });
  assert.equal('from' in w.state.bookmarks['b-00000002'], false);
  const bad = addBookmark(emptyBookmarks(), { item: 'it', part: 1, sentence: 1, from: 4, endSentence: 0, to: 1, text: 'x' }, { now, id: 'b-00000003' });
  assert.ok(bad, 'a malformed range is dropped, not the bookmark');
  assert.equal('from' in bad.state.bookmarks['b-00000003'], false);
  // Editing keeps the range.
  const u = updateBookmark(a.state, 'b-00000001', { color: 'rose' }, new Date(T1));
  assert.equal(u.bookmarks['b-00000001'].to, 19);
  assert.deepEqual(bookmarksInPart(u, 'it', 1).map((b) => b.id), ['b-00000001']);
  assert.deepEqual(bookmarksInPart(u, 'it', 2), []);
});

const RB = (id, created, over) => ({ id, ...entry({ created, updated: created, ...over }) });

test('partRanges (older first), rangesAt (newest first), exactRange', () => {
  const older = RB('b-00000001', T0, { sentence: 0, from: 2, endSentence: 1, to: 5, color: 'green' });
  const newer = RB('b-00000002', T1, { sentence: 0, from: 10, endSentence: 0, to: 19, color: 'rose' });
  const whole = RB('b-00000003', T0, { sentence: 2 });
  const gone = RB('b-00000004', T1, { sentence: 2, deleted: true });
  const missing = RB('b-00000005', T1, { sentence: 7 });
  const ranged = partRanges([newer, whole, older, gone, missing], TX);
  assert.deepEqual(ranged.map((r) => r.bookmark.id), ['b-00000001', 'b-00000003', 'b-00000002']);
  assert.deepEqual(rangesAt(ranged, { i: 0, off: 12 }).map((r) => r.bookmark.id), ['b-00000002', 'b-00000001']);
  assert.deepEqual(rangesAt(ranged, { i: 0, off: 19 }).map((r) => r.bookmark.id), ['b-00000002', 'b-00000001'], 'the end counts');
  assert.deepEqual(rangesAt(ranged, { i: 0, off: 1 }), []);
  assert.equal(exactRange(ranged, { sentence: 0, from: 10, endSentence: 0, to: 19 }), newer);
  assert.equal(exactRange(ranged, { sentence: 2, from: 0, endSentence: 2, to: 8 }), whole);
  assert.equal(exactRange(ranged, { sentence: 0, from: 10, endSentence: 0, to: 18 }), null);
});

test('paintSegments: non-overlapping pieces, the newest bookmark on top', () => {
  const older = RB('b-00000001', T0, { sentence: 0, from: 2, endSentence: 1, to: 5, color: 'green' });
  const newer = RB('b-00000002', T1, { sentence: 0, from: 10, endSentence: 0, to: 19, color: 'rose' });
  const segs = paintSegments(partRanges([older, newer], TX)).map((s) => [s.sentence, s.from, s.endSentence, s.to, s.color]);
  assert.deepEqual(segs, [
    [0, 2, 0, 10, 'green'],
    [0, 10, 0, 19, 'rose'],
    [0, 19, 1, 5, 'green'],
  ]);
  // The other way round, the older one is hidden where the newer covers it.
  const big = RB('b-00000003', T1, { sentence: 0, from: 0, endSentence: 1, to: 16, color: 'teal' });
  const small = RB('b-00000004', T0, { sentence: 0, from: 10, endSentence: 0, to: 19, color: 'blue' });
  assert.deepEqual(
    paintSegments(partRanges([big, small], TX)).map((s) => [s.sentence, s.from, s.endSentence, s.to, s.color, s.id]),
    [[0, 0, 1, 16, 'amber', 'b-00000003']],
    'joined into one piece; an unknown colour paints amber',
  );
  // Separate bookmarks with a gap.
  const a = RB('b-00000005', T0, { sentence: 0, from: 0, endSentence: 0, to: 1 });
  const b = RB('b-00000006', T0, { sentence: 2 });
  assert.equal(paintSegments(partRanges([a, b], TX)).length, 2);
  assert.deepEqual(paintSegments([]), []);
});
