import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeProgress, newerIn, makeEntry, fractionDone, LocalProgress, removedEntry, revivedEntry, removedVerdict } from '../js/progress.js';
import { parseManifest } from '../js/formats.js';
import { rawManifest, MemoryStorage } from './helpers.js';

const e = (updated, part = 1) => ({ part, sentence: 0, offset: 0, speed: 1, finishedAt: null, updated, device: 'x' });

test('merge: newest wins per item, nothing is dropped, ties keep local', () => {
  const local = { version: 1, items: { a: e('2026-12-01T10:00:00Z', 1), b: e('2026-12-01T09:00:00Z', 1), t: e('2026-12-01T08:00:00Z', 1) } };
  const remote = { version: 1, items: { a: e('2026-12-01T09:00:00Z', 2), b: e('2026-12-01T11:00:00Z', 2), c: e('2026-12-01T01:00:00Z', 3), t: e('2026-12-01T08:00:00Z', 9) } };
  const m = mergeProgress(local, remote);
  assert.equal(m.items.a.part, 1);
  assert.equal(m.items.b.part, 2);
  assert.equal(m.items.c.part, 3);
  assert.equal(m.items.t.part, 1);
  assert.equal(local.items.b.part, 1); // inputs untouched
  assert.deepEqual(newerIn(local, remote), ['a']);
  assert.deepEqual(newerIn(m, remote), ['a']);
});

test('makeEntry rounds and stamps', () => {
  const x = makeEntry({ part: 2, sentence: 7, offset: 12.3456, speed: 1.2999 }, 'iphone', new Date('2026-12-01T10:00:00Z'));
  assert.deepEqual(x, { part: 2, sentence: 7, offset: 12.35, speed: 1.3, finishedAt: null, updated: '2026-12-01T10:00:00.000Z', device: 'iphone' });
});

test('fractionDone', () => {
  const m = parseManifest(rawManifest());
  assert.equal(fractionDone(undefined, m), 0);
  assert.equal(fractionDone({ ...e('2026-12-01T10:00:00Z', 2), offset: 25 }, m), 125 / 150);
  assert.equal(fractionDone({ ...e('2026-12-01T10:00:00Z'), finishedAt: '2026-12-01T10:00:00Z' }, m), 1);
});

test('LocalProgress round-trips and survives garbage', () => {
  const s = new MemoryStorage();
  const lp = new LocalProgress(s);
  assert.deepEqual(lp.read().items, {});
  lp.set('a', e('2026-12-01T10:00:00Z'));
  assert.equal(lp.get('a').part, 1);
  lp.merge({ version: 1, items: { a: e('2026-12-02T10:00:00Z', 4) } });
  assert.equal(lp.get('a').part, 4);
  s.setItem('anagnostes.progress', '{garbage');
  assert.deepEqual(lp.read().items, {});
});

// ---------------------------------------------------------------- removed items (§2.4)

test('removedEntry: the old position with removed = updated = now; a start position without one', () => {
  const now = new Date('2026-12-08T12:00:00.000Z');
  const old = { part: 3, sentence: 41, offset: 812.37, speed: 1.3, finishedAt: null, updated: '2026-12-01T00:00:00Z', device: 'desktop' };
  assert.deepEqual(removedEntry(old, 'iphone', now, now), { ...old, updated: now.toISOString(), device: 'iphone', removed: now.toISOString() });
  assert.deepEqual(removedEntry(undefined, 'iphone', now, now), {
    part: 1, sentence: 0, offset: 0, speed: 1, finishedAt: null, updated: now.toISOString(), device: 'iphone', removed: now.toISOString(),
  });
});

test('removedEntry: updated is always newer than the entry it replaces, even with a slow clock', () => {
  // Drive's Date header has whole seconds and the phone's clock may lag: a position saved a moment
  // ago must still lose to the tombstone in the merge.
  const server = new Date('2026-12-08T12:00:00.000Z');
  const old = e('2026-12-08T12:00:00.640Z');
  const t = removedEntry(old, 'iphone', server, new Date('2026-12-08T11:59:59.000Z'));
  assert.equal(t.removed, server.toISOString());
  assert.equal(t.updated, '2026-12-08T12:00:00.641Z');
  assert.equal(mergeProgress({ version: 1, items: { a: old } }, { version: 1, items: { a: t } }).items.a.removed, server.toISOString());
});

test('a tombstone spreads by the normal merge, and a revived entry (removed: null) replaces it', () => {
  const t0 = new Date('2026-12-08T12:00:00.000Z');
  const local = { version: 1, items: { a: e('2026-12-08T11:00:00Z') } };
  const remote = { version: 1, items: { a: removedEntry(local.items.a, 'desktop', t0, t0) } };
  const merged = mergeProgress(local, remote);
  assert.equal(merged.items.a.removed, t0.toISOString());
  const back = revivedEntry(merged.items.a, 'iphone', new Date('2026-12-09T00:00:00.000Z'));
  assert.equal(back.removed, null);
  assert.equal(back.part, 1);
  assert.equal(mergeProgress({ version: 1, items: { a: back } }, merged).items.a.removed, null);
  assert.deepEqual(newerIn({ version: 1, items: { a: back } }, merged), ['a']);
});

test('removedVerdict: keep, remove, or revive when the Library has a newer conversion', () => {
  const removed = { ...e('2026-12-05T00:00:00Z'), removed: '2026-12-05T00:00:00Z' };
  const m = (created, converted = null) => ({ created, converted });
  assert.equal(removedVerdict(e('2026-12-05T00:00:00Z'), m('2026-12-01T00:00:00Z')), 'keep');
  assert.equal(removedVerdict({ ...removed, removed: null }, null), 'keep');
  assert.equal(removedVerdict(undefined, null), 'keep');
  assert.equal(removedVerdict(removed, null), 'remove', 'not in the Library');
  assert.equal(removedVerdict(removed, m('2026-12-01T00:00:00Z')), 'remove');
  assert.equal(removedVerdict(removed, m('2026-12-05T00:00:00Z')), 'remove', 'same time is not newer');
  assert.equal(removedVerdict(removed, m('2026-12-06T00:00:00Z')), 'revive', 'added again');
  assert.equal(removedVerdict(removed, m('2026-12-01T00:00:00Z', '2026-12-07T00:00:00Z')), 'revive', 'reconverted after');
  assert.equal(removedVerdict(removed, m('bad', 'worse')), 'remove');
});

test('makeEntry keeps the voice version; chosenEntry records a choice, newer, offset reset (§2.4)', async () => {
  const { chosenEntry } = await import('../js/progress.js');
  const x = makeEntry({ part: 2, sentence: 7, offset: 1, speed: 1, variant: 'simple-am_adam' }, 'iphone', new Date('2026-12-01T10:00:00Z'));
  assert.equal(x.variant, 'simple-am_adam');
  assert.equal('variant' in makeEntry({ part: 1, sentence: 0, offset: 0, speed: 1, variant: null }, 'iphone'), false);
  const before = { ...e('2026-12-01T12:00:00Z', 3), sentence: 9, offset: 40, variant: 'simple-am_adam' };
  const c = chosenEntry(before, 'expressive-me', 'iphone', new Date('2026-12-01T11:00:00Z'));
  assert.deepEqual([c.part, c.sentence, c.offset, c.variant, c.device], [3, 9, 0, 'expressive-me', 'iphone']);
  assert.ok(Date.parse(c.updated) > Date.parse(before.updated), 'wins even over a skewed clock');
  assert.equal('variant' in chosenEntry(before, null, 'iphone'), false, 'the main version: no variant');
  assert.equal(chosenEntry(undefined, 'simple-x', 'iphone').part, 1);
});
