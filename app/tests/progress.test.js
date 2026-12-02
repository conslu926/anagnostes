import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeProgress, newerIn, makeEntry, fractionDone, LocalProgress } from '../js/progress.js';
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
