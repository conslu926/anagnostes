import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest, parseTiming, parseProgress, FormatError, parseWorkerStatus } from '../js/formats.js';
import { rawManifest, rawTiming } from './helpers.js';

test('manifest parses, adds part starts and recomputes the total', () => {
  const m = parseManifest(JSON.stringify(rawManifest({ totalDuration: 149.9 })));
  assert.equal(m.parts[1].start, 100);
  assert.equal(m.totalDuration, 150);
  assert.equal(m.converted, null);
  assert.equal(m.toc.length, 4);
});

test('manifest toc is sorted by position, keeping writer order at equal positions', () => {
  const raw = rawManifest();
  raw.toc = [raw.toc[3], raw.toc[0], raw.toc[1], raw.toc[2]];
  const m = parseManifest(raw);
  assert.deepEqual(m.toc.map((e) => e.title), ['Part I', 'Chapter 1', 'Section', 'Chapter 2']);
});

test('manifest without toc or author is fine', () => {
  const raw = rawManifest({ author: null });
  delete raw.toc;
  const m = parseManifest(raw);
  assert.deepEqual(m.toc, []);
  assert.equal(m.author, null);
});

for (const [name, over, msg] of [
  ['bad type', { type: 'novel' }, /type/],
  ['bad language', { language: 'German' }, /language/],
  ['no parts', { parts: [] }, /parts/],
  ['index gap', { parts: [{ index: 2, title: 'x', audio: 'a', timing: 't', duration: 1 }] }, /index 2/],
  ['toc part missing', { toc: [{ title: 'x', level: 0, part: 3, sentence: 0 }] }, /part 3/],
  ['negative duration', { parts: [{ index: 1, title: 'x', audio: 'a', timing: 't', duration: -1 }] }, /duration/],
]) {
  test(`manifest rejects ${name}`, () => {
    assert.throws(() => parseManifest(rawManifest(over)), (e) => e instanceof FormatError && msg.test(e.message));
  });
}

test('manifest rejects invalid JSON with a FormatError', () => {
  assert.throws(() => parseManifest('{nope'), FormatError);
});

test('timing parses sentences, footnotes and starts', () => {
  const t = parseTiming(rawTiming(4));
  assert.equal(t.sentences.length, 4);
  assert.equal(t.blocks.length, 5);
  assert.equal(t.blocks[3].type, 'footnote');
  assert.deepEqual([...t.starts], [0, 10, 20, 30]);
});

test('timing rejects gaps in i, overlaps and unknown block types', () => {
  const a = rawTiming(3);
  a.blocks[1].i = 5;
  assert.throws(() => parseTiming(a), /expected 1/);
  const b = rawTiming(3);
  b.blocks[1].start = 3; // sentence 0 ends at 8
  assert.throws(() => parseTiming(b), /before the previous/);
  const c = rawTiming(1);
  c.blocks.push({ type: 'image', text: 'x', paragraph: 0 });
  assert.throws(() => parseTiming(c), /unknown type/);
});

test('timing tolerates touching sentences from 2-decimal rounding', () => {
  const t = rawTiming(2);
  t.blocks[1].start = 7.99; // previous ends at 8
  assert.equal(parseTiming(t).sentences.length, 2);
});

test('progress drops bad entries instead of failing', () => {
  const p = parseProgress({
    version: 1,
    items: {
      good: { part: 2, sentence: 4, offset: 12.5, speed: 1.3, finishedAt: null, updated: '2026-12-01T10:00:00Z', device: 'iphone' },
      noPart: { sentence: 1, updated: '2026-12-01T10:00:00Z' },
      badDate: { part: 1, updated: 'yesterday' },
      oddSpeed: { part: 1, speed: 9, updated: '2026-12-01T10:00:00Z' },
    },
  });
  assert.deepEqual(Object.keys(p.items).sort(), ['good', 'oddSpeed']);
  assert.equal(p.items.oddSpeed.speed, 1);
  assert.deepEqual(parseProgress(null), { version: 1, items: {} });
  assert.throws(() => parseProgress('[1]'), FormatError);
});

test('an unknown language or engine is accepted (a future worker must not hide items)', () => {
  const m = parseManifest(rawManifest({ language: 'de', engine: 'neural' }));
  assert.equal(m.language, 'de');
  assert.equal(m.engine, 'neural');
});

test('manifest cover and color are optional and validated', () => {
  const plain = parseManifest(rawManifest());
  assert.equal(plain.cover, null);
  assert.equal(plain.color, null);
  const m = parseManifest(rawManifest({ cover: 'cover.jpg', color: '#5B1E2D' }));
  assert.equal(m.cover, 'cover.jpg');
  assert.equal(m.color, '#5b1e2d');
  const bad = parseManifest(rawManifest({ cover: '../secret.jpg', color: 'red' }));
  assert.equal(bad.cover, null);
  assert.equal(bad.color, null);
});

test('manifest status and partsTotal: a converting item lists its finished parts (§2.1)', () => {
  const plain = parseManifest(rawManifest());
  assert.equal(plain.status, 'complete');
  assert.equal(plain.partsTotal, null);
  const m = parseManifest(rawManifest({ status: 'converting', partsTotal: 56 }));
  assert.equal(m.status, 'converting');
  assert.equal(m.partsTotal, 56);
  assert.equal(parseManifest(rawManifest({ status: 'complete', partsTotal: 56 })).partsTotal, null, 'only while converting');
  assert.equal(parseManifest(rawManifest({ status: 'converting', partsTotal: 1 })).partsTotal, null, 'fewer than listed: dropped');
  assert.equal(parseManifest(rawManifest({ status: 'converting', partsTotal: 2.5 })).partsTotal, null);
  assert.equal(parseManifest(rawManifest({ status: 'converting', partsTotal: 2 })).partsTotal, 2);
  assert.equal(parseManifest(rawManifest({ status: 'weird' })).status, 'complete');
});

test('worker status parses, and tolerates odd fields (§2.6)', () => {
  const s = parseWorkerStatus(
    JSON.stringify({
      version: 1,
      state: 'converting',
      message: '',
      updated: '2026-12-03T02:15:03Z',
      current: { inbox: 'Dark Age.epub', item: 'dark-age-3503e678', title: 'Dark Age', part: 12, partsTotal: 56, progress: 0.21, etaSeconds: 9800 },
      queue: [{ inbox: 'Short.txt', kind: 'article' }, { kind: 'book' }, 'x'],
    }),
  );
  assert.equal(s.state, 'converting');
  assert.deepEqual(s.current, { inbox: 'Dark Age.epub', item: 'dark-age-3503e678', title: 'Dark Age', part: 12, partsTotal: 56, progress: 0.21, etaSeconds: 9800, variant: null });
  assert.deepEqual(s.queue, [{ inbox: 'Short.txt', kind: 'article' }]);
  const odd = parseWorkerStatus({ state: 'converting', updated: 'yesterday', current: { part: 0, partsTotal: 'many', progress: 3, etaSeconds: -1 } });
  assert.equal(odd.updated, null);
  assert.deepEqual(odd.current, { inbox: null, item: null, title: null, part: null, partsTotal: null, progress: null, etaSeconds: null, variant: null });
  assert.equal(parseWorkerStatus({ state: 'converting', current: { part: 9, partsTotal: 3 } }).current.partsTotal, null, 'total below part');
  const idle = parseWorkerStatus({ state: 'idle', current: null });
  assert.equal(idle.current, null);
  assert.deepEqual(idle.queue, []);
  assert.throws(() => parseWorkerStatus({ state: 'sleeping' }), FormatError);
  assert.throws(() => parseWorkerStatus('[]'), FormatError);
  assert.throws(() => parseWorkerStatus('{'), FormatError);
});

test('parts[].hash (§2.1 "Part hash"): 16 hex kept (lowercased), anything else dropped to null', () => {
  const m = rawManifest();
  m.parts[0].hash = '0123456789ABCDEF';
  m.parts[1].hash = 'not-a-hash';
  const p = parseManifest(m);
  assert.equal(p.parts[0].hash, '0123456789abcdef');
  assert.equal(p.parts[1].hash, null);
  assert.equal(parseManifest(rawManifest()).parts[0].hash, null, 'absent: null');
  for (const bad of ['0123456789abcde', '0123456789abcdef0', 123, null, 'g123456789abcdef']) {
    const x = rawManifest();
    x.parts[0].hash = bad;
    assert.equal(parseManifest(x).parts[0].hash, null, String(bad));
  }
});

test('progress `removed` (§2.4): a valid time is kept, null kept as written, anything else dropped', () => {
  const entry = (removed) => ({ part: 1, sentence: 0, offset: 0, speed: 1, updated: '2026-12-08T00:00:00Z', device: 'x', removed });
  const p = parseProgress({
    items: {
      a: entry('2026-12-08T00:00:00Z'),
      b: entry(null),
      c: entry('yesterday'),
      d: { part: 1, updated: '2026-12-08T00:00:00Z' },
    },
  });
  assert.equal(p.items.a.removed, '2026-12-08T00:00:00Z');
  assert.equal(p.items.b.removed, null);
  assert.equal('removed' in p.items.c, false);
  assert.equal('removed' in p.items.d, false);
});

test('progress keeps a valid variant; worker status lists voices and the job variant (§2.4, §2.6)', () => {
  const p = parseProgress(
    JSON.stringify({
      version: 1,
      items: {
        a: { part: 1, sentence: 0, offset: 0, speed: 1, finishedAt: null, updated: '2026-12-01T00:00:00Z', device: 'x', variant: 'simple-am_adam' },
        b: { part: 1, sentence: 0, offset: 0, speed: 1, finishedAt: null, updated: '2026-12-01T00:00:00Z', device: 'x', variant: 'Bad Key' },
      },
    }),
  );
  assert.equal(p.items.a.variant, 'simple-am_adam');
  assert.equal('variant' in p.items.b, false);
  const st = parseWorkerStatus({
    state: 'converting',
    updated: '2026-12-01T00:00:00Z',
    current: { item: 'a', name: 'a', part: 1, partsTotal: 3, variant: 'simple-am_adam' },
    queue: [],
    voices: [
      { engine: 'simple', voice: 'am_adam', label: 'Adam', languages: ['en'] },
      { engine: 'expressive', voice: 'me' },
      'junk',
    ],
  });
  assert.equal(st.current.variant, 'simple-am_adam');
  assert.deepEqual(st.voices, [
    { engine: 'simple', voice: 'am_adam', label: 'Adam', languages: ['en'] },
    { engine: 'expressive', voice: 'me', label: 'me', languages: null },
  ]);
  assert.equal(parseWorkerStatus({ state: 'idle', updated: '2026-12-01T00:00:00Z', queue: [] }).voices, null);
});
