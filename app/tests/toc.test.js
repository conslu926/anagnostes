import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest } from '../js/formats.js';
import { buildTocRows, createToc, MAX_INDENT } from '../js/ui/toc.js';
import { makeTimeline, rawManifest } from './helpers.js';

// helpers.js TOC: Part I (L0, 0-150), Chapter 1 (L1, 0-100), Section (L2, 50-100), Chapter 2 (L1, 100-150)

test('rows carry title, indent, length and the current marker', () => {
  const tl = makeTimeline();
  const g = 60;
  const rows = buildTocRows(tl.tocWithDurations(), tl.tocIndexAt(g), g);
  assert.deepEqual(
    rows.map((r) => [r.title, r.indent, r.length, r.current, r.finished]),
    [
      ['Part I', 0, '3 min', false, false],
      ['Chapter 1', 1, '2 min', false, false],
      ['Section', 2, '50 s', true, false],
      ['Chapter 2', 1, '50 s', false, false],
    ],
  );
  assert.deepEqual(
    rows.map((r) => r.start),
    [0, 0, 50, 100],
  );
});

test('finished entries are dimmed; the playing one never is', () => {
  const tl = makeTimeline();
  const g = 120;
  const rows = buildTocRows(tl.tocWithDurations(), tl.tocIndexAt(g), g);
  assert.deepEqual(
    rows.map((r) => r.finished),
    [false, true, true, false],
  );
  assert.equal(rows[3].current, true);
  // At the very end everything has finished except the entry still marked current.
  const end = buildTocRows(tl.tocWithDurations(), tl.tocIndexAt(150), 150);
  assert.deepEqual(
    end.map((r) => [r.current, r.finished]),
    [
      [false, true],
      [false, true],
      [false, true],
      [true, false],
    ],
  );
});

test('before the first entry nothing is current', () => {
  const tl = makeTimeline();
  const toc = tl.tocWithDurations().map((e) => ({ ...e }));
  const rows = buildTocRows(toc, -1, 0);
  assert.ok(rows.every((r) => !r.current));
});

test('indent counts from the shallowest level and is capped', () => {
  const finished = () => false;
  const toc = [1, 2, 3, 9].map((level, k) => ({ title: `t${k}`, level, start: k, duration: 1, finished }));
  assert.deepEqual(
    buildTocRows(toc, 0, 0).map((r) => r.indent),
    [0, 1, 2, MAX_INDENT],
  );
  assert.deepEqual(buildTocRows([], -1, 0), []);
});

test('an item without a TOC hides the button and does nothing else', () => {
  const manifest = parseManifest(rawManifest({ toc: [] }));
  const button = { hidden: false, addEventListener: () => assert.fail('no listener expected') };
  const toc = createToc(button, {}, { manifest, timeline: null, player: null });
  assert.equal(button.hidden, true);
  toc.open();
  toc.close();
  toc.destroy();
});

test('without a TOC the button opens the bookmarks, and shows only while there are some (§2.8)', () => {
  const manifest = parseManifest(rawManifest({ toc: [] }));
  const attrs = {};
  const button = {
    hidden: false,
    ownerDocument: {},
    setAttribute: (k, v) => (attrs[k] = v),
    addEventListener: () => {},
  };
  let list = [];
  const toc = createToc(button, {}, { manifest, timeline: null, player: new EventTarget(), bookmarks: { list: () => list } });
  assert.equal(button.hidden, true);
  assert.equal(attrs['aria-label'], 'Bookmarks');
  list = [{ id: 'b-00000001', part: 1, sentence: 0, color: 'amber', note: '', text: 'x' }];
  toc.refresh();
  assert.equal(button.hidden, false);
  toc.destroy();

  const withToc = createToc({ ...button, hidden: true }, {}, { manifest: parseManifest(rawManifest()), timeline: null, player: new EventTarget(), bookmarks: { list: () => [] } });
  assert.equal(attrs['aria-label'], 'Contents and bookmarks');
  withToc.destroy();
});
