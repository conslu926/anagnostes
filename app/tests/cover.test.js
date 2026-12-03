import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  seededRandom,
  endpaperGeometry,
  wrapTitle,
  endpaperText,
  renderCover,
  disposeCover,
  asImage,
  RING_COUNT,
} from '../js/ui/cover.js';
import { FakeDocument } from './fakedom.js';

test('seededRandom: deterministic per text, in [0, 1)', () => {
  const a = seededRandom('The Ferry');
  const b = seededRandom('The Ferry');
  const c = seededRandom('Le Phare');
  const xs = Array.from({ length: 500 }, () => a());
  assert.deepEqual(Array.from({ length: 500 }, () => b()), xs);
  assert.notDeepEqual(Array.from({ length: 5 }, () => c()), xs.slice(0, 5));
  for (const x of xs) assert.ok(x >= 0 && x < 1, `${x} in range`);
  // Never stuck at zero, even for an empty title.
  const e = seededRandom('');
  assert.ok(new Set(Array.from({ length: 20 }, () => e())).size > 10);
});

test('endpaperGeometry: 26 rings within the design ranges, same every time', () => {
  for (const title of ['The Ferry', 'Why Rivers Meander', '', 'Œuvres complètes, tome II']) {
    const W = 200;
    const H = 300;
    const g = endpaperGeometry({ title, width: W, height: H });
    assert.deepEqual(endpaperGeometry({ title, width: W, height: H }), g);
    assert.ok(g.cx >= 0.3 * W && g.cx <= 0.7 * W);
    assert.ok(g.cy >= 0.25 * H && g.cy <= 0.5 * H);
    assert.equal(g.rings.length, RING_COUNT);
    g.rings.forEach((r, i) => {
      const k = i + 1;
      assert.ok(Math.abs(r.rx / (k * (W / 22)) - 1) <= 0.04 + 1e-9, 'radius step about width / 22');
      assert.ok(r.ratio >= 0.82 && r.ratio <= 0.92);
      assert.ok(Math.abs(r.ry - r.rx * r.ratio) < 1e-9);
      assert.ok(r.rotate >= -15 && r.rotate <= 15);
      assert.match(r.d, /^M[\d.-]+ [\d.-]+(L[\d.-]+ [\d.-]+){47}Z$/);
    });
    assert.ok(g.rings[25].rx > g.rings[0].rx);
  }
  const a = endpaperGeometry({ title: 'A', width: 100, height: 150 });
  const b = endpaperGeometry({ title: 'B', width: 100, height: 150 });
  assert.notEqual(a.cx, b.cx, 'titles look different');
});

test('wrapTitle: two lines on spaces, ellipsis when it does not fit', () => {
  assert.deepEqual(wrapTitle('The Ferry', 15), ['The Ferry']);
  assert.deepEqual(wrapTitle('The Clockmaker’s Daughter', 16), ['The Clockmaker’s', 'Daughter']);
  assert.deepEqual(wrapTitle('One two three four five six seven', 10), ['One two', 'three fou…']);
  assert.deepEqual(wrapTitle('Supercalifragilistic', 8, 2), ['Supercal', 'ifragil…']);
  assert.deepEqual(wrapTitle('  ', 10), []);
  assert.deepEqual(wrapTitle('Short', 10, 1), ['Short']);
  assert.deepEqual(wrapTitle('Two words', 5, 1), ['Two…']);
});

test('endpaperText: what each size carries', () => {
  const big = endpaperText({ kind: 'book', width: 200 });
  assert.equal(big.title, true);
  assert.equal(big.author, true);
  assert.equal(big.titleSize, 20);
  assert.equal(big.authorSize, 11);
  const small = endpaperText({ kind: 'book', width: 100 });
  assert.equal(small.title, true);
  assert.equal(small.author, false);
  assert.equal(endpaperText({ kind: 'article', width: 300 }).author, false, 'articles: title only');
  assert.equal(endpaperText({ kind: 'book', width: 60 }).title, false, 'nothing below 80 px');
});

test('renderCover: Endpaper without a blob, text only via textContent, aria-hidden', () => {
  const doc = new FakeDocument();
  const el = renderCover(doc, { title: '<i>The Ferry', author: 'A. Writer', tone: '#1c2b4a', kind: 'book', width: 200 });
  assert.match(el.className, /cover cover--book/);
  const svg = el.children[0];
  assert.equal(svg.tagName, 'SVG');
  assert.equal(svg.ns, 'http://www.w3.org/2000/svg');
  assert.equal(svg.attrs['aria-hidden'], 'true');
  assert.equal(svg.attrs.viewBox, '0 0 200 300');
  const texts = svg.all((n) => n.tagName === 'TEXT').map((n) => n.textContent);
  assert.deepEqual(texts, ['A. Writer', '<i>The Ferry']);
  assert.equal(svg.all((n) => n.tagName === 'PATH').length, 26);
  const ground = svg.all((n) => n.tagName === 'RECT')[0];
  assert.equal(ground.attrs.fill, '#1c2b4a');
  // Same title, same picture.
  const again = renderCover(doc, { title: '<i>The Ferry', author: 'A. Writer', tone: '#1c2b4a', kind: 'book', width: 200 });
  const d = (e) => e.children[0].all((n) => n.tagName === 'PATH').map((p) => p.attrs.d);
  assert.deepEqual(d(again), d(el));

  const thumb = renderCover(doc, { title: 'Rivers', author: 'X', tone: '#1f3a2e', kind: 'article', width: 120 });
  assert.equal(thumb.children[0].attrs.viewBox, '0 0 120 90');
  assert.deepEqual(thumb.children[0].all((n) => n.tagName === 'TEXT').map((n) => n.textContent), ['Rivers']);
  const tiny = renderCover(doc, { title: 'Rivers', tone: '#1f3a2e', kind: 'book', width: 40 });
  assert.equal(tiny.children[0].all((n) => n.tagName === 'TEXT').length, 0);
});

test('renderCover: an image blob becomes an <img alt=""> whose URL is released on dispose or error', () => {
  const doc = new FakeDocument();
  const made = [];
  const revoked = [];
  const urls = {
    createObjectURL: (b) => {
      made.push(b);
      return `blob:${made.length}`;
    },
    revokeObjectURL: (u) => revoked.push(u),
  };
  const el = renderCover(doc, { title: 'T', tone: '#2a2d34', kind: 'book', blob: new Blob(['x'], { type: 'image/png' }), urls });
  const img = el.children[0];
  assert.equal(img.tagName, 'IMG');
  assert.equal(img.alt, '');
  assert.equal(img.src, 'blob:1');
  assert.equal(made[0].type, 'image/png', 'a typed copy is what gets a URL');
  disposeCover(el);
  disposeCover(el);
  assert.deepEqual(revoked, ['blob:1'], 'released once');

  const broken = renderCover(doc, { title: 'T', tone: '#2a2d34', kind: 'book', blob: new Blob(['bad']), urls });
  assert.equal(made[1].type, 'image/jpeg', 'no type: taken as JPEG');
  broken.children[0].emit('error');
  assert.deepEqual(revoked, ['blob:1', 'blob:2']);
  assert.equal(broken.children[0].tagName, 'SVG', 'falls back to the Endpaper');
});

test('asImage: only JPEG, PNG, WebP or untyped blobs; anything else is the Endpaper', async () => {
  for (const type of ['image/jpeg', 'image/png', 'image/webp', 'IMAGE/JPEG']) {
    const out = asImage(new Blob(['x'], { type }));
    assert.equal(out.type, type.toLowerCase());
    assert.equal(await out.text(), 'x');
  }
  assert.equal(asImage(new Blob(['x'])).type, 'image/jpeg');
  for (const type of ['text/html', 'image/svg+xml', 'application/octet-stream']) {
    assert.equal(asImage(new Blob(['x'], { type })), null, type);
  }
  assert.equal(asImage('not a blob'), null);
  assert.equal(asImage(null), null);

  const doc = new FakeDocument();
  const made = [];
  const urls = { createObjectURL: (b) => (made.push(b), 'blob:x'), revokeObjectURL: () => {} };
  const el = renderCover(doc, { title: 'T', tone: '#2a2d34', kind: 'book', blob: new Blob(['<script>'], { type: 'text/html' }), urls });
  assert.equal(el.children[0].tagName, 'SVG');
  assert.equal(made.length, 0);
});

test('renderCover magazine: image over title and byline (text only), URL owned; no image -> 2:3 Endpaper', () => {
  const doc = new FakeDocument();
  const made = [];
  const revoked = [];
  const urls = {
    createObjectURL: (b) => {
      made.push(b);
      return `blob:${made.length}`;
    },
    revokeObjectURL: (u) => revoked.push(u),
  };
  const title = '<b>Why</b> Rivers Meander';
  const el = renderCover(doc, { title, author: 'Ana Lyse', tone: '#1f3a2e', kind: 'magazine', blob: new Blob(['x'], { type: 'image/jpeg' }), width: 104, urls });
  assert.ok(el.classList.contains('cover--magazine'));
  assert.ok(el.classList.contains('cover--book'), '2:3 like every tile');
  assert.equal(el.style['--tone'], '#1f3a2e');
  const [img, text] = el.children;
  assert.equal(img.tagName, 'IMG');
  assert.equal(img.alt, '');
  assert.equal(text.attrs['aria-hidden'], 'true');
  assert.equal(text.all('cover-mag-title')[0].textContent, title, 'as text, never markup');
  assert.equal(text.all('cover-mag-byline')[0].textContent, 'Ana Lyse');
  assert.equal(text.all('cover-mag-title')[0].style['font-size'], '10.4px');
  disposeCover(el);
  assert.deepEqual(revoked, ['blob:1']);

  const noAuthor = renderCover(doc, { title: 'T', tone: '#1f3a2e', kind: 'magazine', blob: new Blob(['x']), urls });
  assert.equal(noAuthor.all('cover-mag-byline').length, 0);
  noAuthor.children[0].emit('error');
  assert.equal(noAuthor.children[0].tagName, 'SVG', 'a broken image falls back to the Endpaper');
  assert.ok(!noAuthor.classList.contains('cover--magazine'));
  assert.deepEqual(revoked, ['blob:1', 'blob:2']);

  const plain = renderCover(doc, { title: 'T', tone: '#1f3a2e', kind: 'magazine', width: 104, urls });
  assert.ok(plain.classList.contains('cover--book'));
  assert.equal(plain.children[0].attrs.viewBox, '0 0 104 156', 'Endpaper at 2:3');
});
