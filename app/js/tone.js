// Item tones (docs/design.md "Item tones"): each item brings one deep muted colour, used for the
// Continue card, the top of the player, the highlight band and the fallback cover. Pure.
//
// Contrast guarantee: every tone itemTone() returns keeps, at WCAG AA (4.5:1),
//   - --footnote (and so --muted) on the tinted top of the player, night and day, and
//   - the Continue card's secondary text (#f1f0ee at 80 %) on the card's lightest point.
// toneContrast() computes those ratios with the same mixes app.css and library.css use; keep
// the constants below in step with them.

/** The eight muted tones, in the worker's order (ARCHITECTURE §2.1). */
export const TONES = Object.freeze([
  '#5b1e2d', // burgundy
  '#5a2c1f', // mahogany
  '#1c2b4a', // navy
  '#1f3a2e', // bottle green
  '#3f2443', // plum
  '#1d3a42', // deep teal
  '#4a3a22', // umber
  '#2a2d34', // graphite
]);

/** The documented muted range (HSL, percent). */
export const TONE_RANGE = Object.freeze({ sMin: 22, sMax: 42, lMin: 18, lMax: 26 });

// Mirrors of the CSS (app.css tokens, library.css Continue card).
const NIGHT = { bg: '#0c0c0e', text: '#8b8a92', tint: 0.5 }; // --footnote, --tint-mix
const DAY = { bg: '#f4f3f1', text: '#66656b', tint: 0.07 };
const CARD = { text: '#f1f0ee', alpha: 0.8, light: 0.06 }; // text alpha, white in the radial
const AA = 4.5;
const L_FLOOR = 10; // never needed in practice (worst hue stops at 17.5 %), just a bound

const HEX = /^#[0-9a-f]{6}$/i;

/**
 * 32-bit FNV-1a over the UTF-16 code units of `s`, as an unsigned integer.
 * @param {string} s
 * @returns {number}
 */
export function fnv1a(s) {
  let h = 0x811c9dc5;
  const str = String(s ?? '');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// ---------------------------------------------------------------- colour maths (sRGB 0..255)

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hex = (c) => `#${c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;
/** color-mix(in srgb, a t, b): gamma-encoded interpolation, like CSS. */
const mix = (a, b, t) => a.map((v, i) => v * t + b[i] * (1 - t));

function luminance(c) {
  const [r, g, b] = c.map((v) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two sRGB colours. */
export function contrast(a, b) {
  const la = luminance(typeof a === 'string' ? rgb(a) : a);
  const lb = luminance(typeof b === 'string' ? rgb(b) : b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** @returns {[number, number, number]} h 0..360, s and l 0..100 */
export function toHsl(hexColor) {
  const [r, g, b] = rgb(hexColor).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return [h, s * 100, l * 100];
}

function fromHsl(h, s, l) {
  const S = s / 100;
  const L = l / 100;
  const k = (n) => (n + h / 30) % 12;
  const a = S * Math.min(L, 1 - L);
  const f = (n) => L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return hex([f(0) * 255, f(8) * 255, f(4) * 255]);
}

/**
 * The contrast ratios a tone gives the text placed on it.
 * @param {string} tone '#rrggbb'
 * @returns {{nightTop:number, dayTop:number, card:number}}
 */
export function toneContrast(tone) {
  const t = rgb(tone);
  const light = mix([255, 255, 255], t, CARD.light);
  return {
    nightTop: contrast(NIGHT.text, mix(t, rgb(NIGHT.bg), NIGHT.tint)),
    dayTop: contrast(DAY.text, mix(t, rgb(DAY.bg), DAY.tint)),
    card: contrast(mix(rgb(CARD.text), light, CARD.alpha), light),
  };
}

// Darkening helps the light text (night top, card) but not the dark day text; --footnote's
// day value is chosen so the day top holds for the whole range.
const readable = (tone) => {
  const c = toneContrast(tone);
  return c.nightTop >= AA && c.card >= AA;
};

/**
 * Bring any colour into the muted range (saturation 22-42 %, lightness 18-26 %), then darken
 * it until the text on it keeps AA (bright hues such as yellow-green need a little less than
 * 26 %). The eight palette tones are returned as they are.
 * @param {string} color '#rrggbb'
 * @returns {string}
 */
export function clampTone(color) {
  const c = color.toLowerCase();
  if (TONES.includes(c)) return c;
  const [h, s0, l0] = toHsl(c);
  const s = Math.min(TONE_RANGE.sMax, Math.max(TONE_RANGE.sMin, s0));
  let l = Math.min(TONE_RANGE.lMax, Math.max(TONE_RANGE.lMin, l0));
  let out = fromHsl(h, s, l);
  while (!readable(out) && l > L_FLOOR) {
    l -= 0.5;
    out = fromHsl(h, s, l);
  }
  return out;
}

/**
 * The item's tone: `manifest.color` when the worker wrote a valid one (kept in the muted range,
 * see clampTone), else one of the eight tones picked by a stable hash of the id (older
 * manifests have no colour).
 * @param {{id?:string, color?:string|null}|null|undefined} manifest
 * @returns {string} '#rrggbb' (lower case)
 */
export function itemTone(manifest) {
  const c = manifest?.color;
  if (typeof c === 'string' && HEX.test(c)) return clampTone(c);
  return TONES[fnv1a(manifest?.id ?? '') % TONES.length];
}
