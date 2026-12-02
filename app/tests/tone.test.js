import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TONES, itemTone, fnv1a } from '../js/tone.js';

test('the eight muted tones of design.md, in the worker order', () => {
  assert.deepEqual(TONES, ['#5b1e2d', '#5a2c1f', '#1c2b4a', '#1f3a2e', '#3f2443', '#1d3a42', '#4a3a22', '#2a2d34']);
});

test('fnv1a: known values', () => {
  assert.equal(fnv1a(''), 0x811c9dc5);
  assert.equal(fnv1a('a'), 0xe40c292c);
  assert.equal(fnv1a('foobar'), 0xbf9cf968);
});

test('itemTone: the manifest colour when valid, else a stable pick from the eight', () => {
  assert.equal(itemTone({ id: 'x', color: '#1C2B4A' }), '#1c2b4a');
  const a = itemTone({ id: 'the-ferry-a6214f48', color: null });
  assert.ok(TONES.includes(a));
  assert.equal(itemTone({ id: 'the-ferry-a6214f48' }), a, 'deterministic');
  assert.ok(TONES.includes(itemTone({ id: 'x', color: 'red' })), 'bad colour ignored');
  assert.ok(TONES.includes(itemTone(null)));
  // The hash spreads ids over the palette.
  const seen = new Set();
  for (let i = 0; i < 200; i++) seen.add(itemTone({ id: `item-${i}` }));
  assert.equal(seen.size, 8);
});

import { clampTone, toneContrast, toHsl, TONE_RANGE } from '../js/tone.js';

test('clampTone: palette tones untouched; others pushed into the muted range', () => {
  for (const t of TONES) assert.equal(clampTone(t), t);
  for (const c of ['#ff0000', '#00ff00', '#ffff00', '#ffffff', '#000000', '#808080', '#3366cc', '#e0c060']) {
    const out = clampTone(c);
    assert.match(out, /^#[0-9a-f]{6}$/);
    const [, s, l] = toHsl(out);
    // Rounding to 8-bit channels moves HSL a little.
    if (c !== '#ffffff' && c !== '#000000' && c !== '#808080') {
      assert.ok(s >= TONE_RANGE.sMin - 1.5 && s <= TONE_RANGE.sMax + 1.5, `${c} -> ${out} s=${s}`);
    }
    assert.ok(l <= TONE_RANGE.lMax + 0.5, `${c} -> ${out} l=${l}`);
    assert.ok(l >= 17 - 0.5, `${c} -> ${out} l=${l}`);
  }
  assert.equal(itemTone({ id: 'x', color: '#FF0000' }), clampTone('#ff0000'));
});

test('every tone itemTone can return keeps AA for the text on it', () => {
  const check = (t) => {
    const c = toneContrast(t);
    assert.ok(c.nightTop >= 4.5, `${t} night ${c.nightTop}`);
    assert.ok(c.dayTop >= 4.5, `${t} day ${c.dayTop}`);
    assert.ok(c.card >= 4.5, `${t} card ${c.card}`);
  };
  TONES.forEach(check);
  for (let h = 0; h < 360; h += 5) {
    for (const s of [0, 30, 60, 100]) {
      for (const l of [10, 22, 26, 40, 70]) {
        const sl = (s / 100) * Math.min(l / 100, 1 - l / 100);
        const f = (n) => {
          const k = (n + h / 30) % 12;
          return Math.round((l / 100 - sl * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255);
        };
        const color = `#${[f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
        check(itemTone({ id: 'x', color }));
      }
    }
  }
});
