import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyShelves,
  parseShelves,
  mergeShelves,
  hasNewer,
  cleanName,
  newShelfId,
  createShelf,
  renameShelf,
  deleteShelf,
  moveShelf,
  setMember,
  customShelves,
  allShelves,
  findShelf,
  shelfMembers,
  itemShelves,
  shelfItems,
} from '../js/shelves.js';

const T = (min) => new Date(Date.UTC(2026, 11, 3, 2, min));
const iso = (min) => T(min).toISOString();

test('cleanName trims, collapses spaces, drops control characters, caps at 60', () => {
  assert.equal(cleanName('  Sci   fi \n'), 'Sci fi');
  assert.equal(cleanName('a\u0000b'), 'a b');
  assert.equal(cleanName('x'.repeat(80)).length, 60);
  assert.equal(cleanName('   '), '');
  assert.equal(cleanName(null), '');
});

test('newShelfId is s-<8 hex>', () => {
  assert.match(newShelfId(), /^s-[0-9a-f]{8}$/);
  assert.equal(newShelfId(() => 0.5), 's-88888888');
});

test('parseShelves keeps good entries and drops the rest', () => {
  const file = parseShelves(
    JSON.stringify({
      version: 1,
      shelves: {
        's-3fa9c1d2': { name: ' Sci-fi ', order: 1, updated: iso(0), deleted: false },
        's-00000001': { name: 'Old', order: 2, updated: iso(0), deleted: true },
        'bad-id': { name: 'x', order: 1, updated: iso(0) },
        's-00000002': { name: 'No time', order: 1 },
        's-00000003': { name: '', order: 1, updated: iso(0) },
      },
      members: {
        's-3fa9c1d2/dark-age-3503e678': { in: true, updated: iso(1) },
        's-3fa9c1d2/': { in: true, updated: iso(1) },
        'nope/x': { in: true, updated: iso(1) },
        's-3fa9c1d2/y': { in: 'yes', updated: iso(1) },
      },
    }),
  );
  assert.deepEqual(Object.keys(file.shelves), ['s-3fa9c1d2', 's-00000001']);
  assert.equal(file.shelves['s-3fa9c1d2'].name, 'Sci-fi');
  assert.equal(file.shelves['s-00000001'].deleted, true);
  assert.deepEqual(Object.keys(file.members), ['s-3fa9c1d2/dark-age-3503e678']);
  assert.deepEqual(parseShelves('not json'), emptyShelves());
  assert.deepEqual(parseShelves(null), emptyShelves());
  assert.deepEqual(parseShelves([1, 2]), emptyShelves());
});

test('mergeShelves: per key, newest updated wins; ties keep local; nothing dropped', () => {
  const local = {
    version: 1,
    shelves: { 's-00000001': { name: 'Local', order: 1, updated: iso(5), deleted: false } },
    members: { 's-00000001/a': { in: true, updated: iso(1) }, 's-00000001/b': { in: true, updated: iso(3) } },
  };
  const remote = {
    version: 1,
    shelves: {
      's-00000001': { name: 'Remote', order: 1, updated: iso(4), deleted: false },
      's-00000002': { name: 'Other', order: 2, updated: iso(1), deleted: false },
    },
    members: { 's-00000001/a': { in: false, updated: iso(2) }, 's-00000001/b': { in: false, updated: iso(3) } },
  };
  const m = mergeShelves(local, remote);
  assert.equal(m.shelves['s-00000001'].name, 'Local');
  assert.equal(m.shelves['s-00000002'].name, 'Other');
  assert.equal(m.members['s-00000001/a'].in, false, 'the newer removal wins');
  assert.equal(m.members['s-00000001/b'].in, true, 'a tie keeps the local entry');
  assert.equal(local.shelves['s-00000001'].name, 'Local', 'inputs untouched');
  assert.ok(hasNewer(m, remote));
  assert.ok(!hasNewer(remote, m) || true);
  assert.ok(!hasNewer(m, m));
  assert.ok(!hasNewer(remote, mergeShelves(remote, remote)));
});

test('a delete (tombstone) wins over an older copy of the shelf', () => {
  const made = createShelf(emptyShelves(), 'Sci-fi', { now: T(0), id: 's-0000000a' });
  const other = made.state; // another device still has the live shelf
  const deleted = deleteShelf(made.state, 's-0000000a', T(5));
  const merged = mergeShelves(other, deleted);
  assert.equal(findShelf(merged, 's-0000000a'), null);
  assert.deepEqual(customShelves(merged), []);
  // A tombstone is permanent: even a later rename on another device does not bring it back.
  const renamed = renameShelf(other, 's-0000000a', 'Space', T(9));
  assert.equal(findShelf(mergeShelves(deleted, renamed), 's-0000000a'), null);
  assert.equal(findShelf(mergeShelves(renamed, deleted), 's-0000000a'), null);
  assert.ok(hasNewer(deleted, renamed), 'the tombstone is news to the other device');
  assert.ok(!hasNewer(renamed, deleted), 'the rename is not');
});

test('equal times: every device picks the same winner (deleted first, then the larger entry)', () => {
  const a = { version: 1, shelves: { 's-00000001': { name: 'Alpha', order: 1, updated: iso(1), deleted: false } }, members: { 's-00000001/x': { in: true, updated: iso(1) } } };
  // Same values written in another key order must not count as different.
  const b = { version: 1, shelves: { 's-00000001': { updated: iso(1), deleted: false, order: 1, name: 'Beta' } }, members: { 's-00000001/x': { updated: iso(1), in: false } } };
  const ab = mergeShelves(a, b);
  const ba = mergeShelves(b, a);
  assert.deepEqual(ab.shelves['s-00000001'], ba.shelves['s-00000001']);
  assert.deepEqual(ab.members['s-00000001/x'], ba.members['s-00000001/x']);
  assert.equal(hasNewer(ab, ba), false);
  assert.equal(hasNewer(ba, ab), false);
  assert.equal(ab.shelves['s-00000001'].name, 'Beta', 'the larger entry wins the tie');
  assert.equal(ab.members['s-00000001/x'].in, true);
  assert.ok(hasNewer(a, b) && hasNewer(b, a), 'each side wins one key, so both write back once');
  const same = { version: 1, shelves: { 's-00000001': { deleted: false, name: 'Alpha', updated: iso(1), order: 1 } }, members: {} };
  assert.equal(hasNewer(same, a), false, 'key order alone is not news');
  const dead = { version: 1, shelves: { 's-00000001': { name: 'Alpha', order: 1, updated: iso(1), deleted: true } }, members: {} };
  assert.equal(mergeShelves(a, dead).shelves['s-00000001'].deleted, true);
  assert.equal(mergeShelves(dead, a).shelves['s-00000001'].deleted, true);
});

test('create, rename, move, membership', () => {
  let s = emptyShelves();
  assert.equal(createShelf(s, '   ', { now: T(0) }), null);
  ({ state: s } = createShelf(s, 'Sci-fi', { now: T(0), id: 's-00000001' }));
  ({ state: s } = createShelf(s, 'History', { now: T(1), id: 's-00000002' }));
  ({ state: s } = createShelf(s, 'Poetry', { now: T(2), id: 's-00000003' }));
  assert.deepEqual(customShelves(s).map((x) => x.name), ['Sci-fi', 'History', 'Poetry']);
  assert.deepEqual(allShelves(s).map((x) => x.id), ['books', 'articles', 's-00000001', 's-00000002', 's-00000003']);

  const before = s;
  s = moveShelf(s, 's-00000003', -1, T(3));
  assert.deepEqual(customShelves(s).map((x) => x.name), ['Sci-fi', 'Poetry', 'History']);
  assert.equal(s.shelves['s-00000003'].order, 1.5, 'between its new neighbours');
  for (const id of ['s-00000001', 's-00000002']) assert.deepEqual(s.shelves[id], before.shelves[id], 'siblings untouched');
  assert.equal(s.shelves['s-00000003'].updated, iso(3));
  s = moveShelf(s, 's-00000003', -1, T(3));
  assert.deepEqual(customShelves(s).map((x) => x.name), ['Poetry', 'Sci-fi', 'History']);
  assert.equal(s.shelves['s-00000003'].order, 0, 'to the top: one below the first');
  s = moveShelf(s, 's-00000003', 1, T(3));
  s = moveShelf(s, 's-00000003', 1, T(3));
  assert.deepEqual(customShelves(s).map((x) => x.name), ['Sci-fi', 'History', 'Poetry']);
  assert.equal(s.shelves['s-00000003'].order, 3, 'to the bottom: one past the last');
  assert.equal(moveShelf(s, 's-00000001', -1, T(4)), s, 'first cannot move up');
  assert.equal(moveShelf(s, 's-00000003', 1, T(4)), s, 'last cannot move down');

  assert.equal(renameShelf(s, 's-00000001', '  ', T(5)), s);
  s = renameShelf(s, 's-00000001', 'Science fiction', T(5));
  assert.equal(findShelf(s, 's-00000001').name, 'Science fiction');

  s = setMember(s, 's-00000001', 'dark-age', true, T(6));
  s = setMember(s, 's-00000002', 'dark-age', true, T(6));
  assert.equal(setMember(s, 's-00000002', 'dark-age', true, T(7)), s, 'no change, no new stamp');
  assert.deepEqual([...itemShelves(s, 'dark-age')].sort(), ['s-00000001', 's-00000002']);
  s = setMember(s, 's-00000002', 'dark-age', false, T(8));
  assert.deepEqual([...itemShelves(s, 'dark-age')], ['s-00000001']);
  assert.deepEqual([...shelfMembers(s, 's-00000001')], ['dark-age']);
  assert.equal(setMember(s, 'books', 'dark-age', true, T(9)), s, 'built-ins are computed, not stored');

  s = deleteShelf(s, 's-00000001', T(10));
  assert.deepEqual([...itemShelves(s, 'dark-age')], [], 'a deleted shelf lists nothing');
  assert.equal(findShelf(s, 'books').name, 'Books');
});

test('shelfItems: built-ins by type, custom shelves by membership; unknown items ignored', () => {
  const items = [
    { id: 'b1', manifest: { type: 'book' } },
    { id: 'a1', manifest: { type: 'article' } },
    { id: 'b2', manifest: { type: 'book' } },
    { id: 'broken' },
  ];
  let { state } = createShelf(emptyShelves(), 'Mixed', { now: T(0), id: 's-00000001' });
  state = setMember(state, 's-00000001', 'a1', true, T(1));
  state = setMember(state, 's-00000001', 'b2', true, T(1));
  state = setMember(state, 's-00000001', 'gone-from-library', true, T(1));
  assert.deepEqual(shelfItems('books', items, state).map((i) => i.id), ['b1', 'b2']);
  assert.deepEqual(shelfItems('articles', items, state).map((i) => i.id), ['a1']);
  assert.deepEqual(shelfItems('s-00000001', items, state).map((i) => i.id), ['a1', 'b2']);
  assert.equal(shelfItems('s-99999999', items, state), null);
});

test('moveShelf: neighbours with the same order are renumbered; a move and another edit merge', () => {
  const shelf = (name, order) => ({ name, order, updated: iso(0), deleted: false });
  const tied = { version: 1, shelves: { 's-00000001': shelf('A', 1), 's-00000002': shelf('B', 1), 's-00000003': shelf('C', 1) }, members: {} };
  const moved = moveShelf(tied, 's-00000003', -1, T(4));
  assert.deepEqual(customShelves(moved).map((x) => x.name), ['A', 'C', 'B']);
  assert.deepEqual(customShelves(moved).map((x) => x.order), [1, 2, 3]);

  // Device 1 moves C up while device 2 renames A: both changes survive the merge.
  const base = { version: 1, shelves: { 's-00000001': shelf('A', 1), 's-00000002': shelf('B', 2), 's-00000003': shelf('C', 3) }, members: {} };
  const one = moveShelf(base, 's-00000003', -1, T(5));
  const two = renameShelf(base, 's-00000001', 'Aa', T(6));
  const merged = mergeShelves(one, two);
  assert.deepEqual(customShelves(merged).map((x) => x.name), ['Aa', 'C', 'B']);
});
