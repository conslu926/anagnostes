// Covers (docs/design.md "Covers"): the item's own image when it has one, else the Endpaper
// fallback, an inline SVG of seeded concentric rings on the item tone with the title (and, on
// large book covers, the author) set near the bottom.
//
// The geometry helpers at the top are pure (node --test). renderCover builds DOM with
// createElement/createElementNS and textContent only: titles never pass through markup.

import { fnv1a } from '../tone.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MODULUS = 2147483647; // 2^31 - 1 (Park-Miller)
const INK = '#f1ece6';

export const RING_COUNT = 26;
/** Ring path resolution; at the largest radius a segment's sagitta stays well under a pixel. */
const RING_POINTS = 48;

// ---------------------------------------------------------------- pure helpers

/**
 * The design's seeded generator: FNV-1a of the text, then s = s * 16807 % (2^31 - 1).
 * @param {string} text
 * @returns {() => number} uniform in [0, 1)
 */
export function seededRandom(text) {
  let s = fnv1a(text) % MODULUS;
  if (s === 0) s = 1; // zero is a fixed point of the generator
  return () => {
    s = (s * 16807) % MODULUS; // < 2^46: exact in a double
    return (s - 1) / (MODULUS - 1);
  };
}

/**
 * Ring geometry for one cover. Centre at 30-70 % of the width and 25-50 % of the height; ring k
 * has radius about k * width / 22, an x:y ratio of 1 : 0.82-0.92 and a rotation of -15..15 deg;
 * a gentle wobble makes each ellipse slightly irregular.
 * @param {{title:string, width:number, height:number}} o
 * @returns {{cx:number, cy:number, step:number,
 *   rings:{rx:number, ry:number, ratio:number, rotate:number, wobble:number[], d:string}[]}}
 */
export function endpaperGeometry({ title, width, height }) {
  const rnd = seededRandom(title);
  const W = width > 0 ? width : 100;
  const H = height > 0 ? height : 150;
  const cx = W * (0.3 + 0.4 * rnd());
  const cy = H * (0.25 + 0.25 * rnd());
  const step = W / 22;
  const rings = [];
  for (let k = 1; k <= RING_COUNT; k++) {
    const rx = k * step * (0.96 + 0.08 * rnd());
    const ratio = 0.82 + 0.1 * rnd();
    const ry = rx * ratio;
    const rotate = -15 + 30 * rnd();
    // Two low harmonics, each at most 2.5 % of the radius.
    const wobble = [0.025 * rnd(), 2 * Math.PI * rnd(), 0.025 * rnd(), 2 * Math.PI * rnd()];
    rings.push({ rx, ry, ratio, rotate, wobble, d: ringPath(cx, cy, rx, ry, wobble) });
  }
  return { cx, cy, step, rings };
}

const r1 = (x) => Math.round(x * 10) / 10;

function ringPath(cx, cy, rx, ry, [a2, p2, a3, p3]) {
  let d = '';
  for (let j = 0; j < RING_POINTS; j++) {
    const t = (2 * Math.PI * j) / RING_POINTS;
    const f = 1 + a2 * Math.sin(2 * t + p2) + a3 * Math.sin(3 * t + p3);
    d += `${j ? 'L' : 'M'}${r1(cx + rx * f * Math.cos(t))} ${r1(cy + ry * f * Math.sin(t))}`;
  }
  return `${d}Z`;
}

/**
 * Break a title into at most `maxLines` lines of about `maxChars` characters, on spaces where
 * possible; what does not fit ends the last line with an ellipsis.
 * @param {string} text
 * @param {number} maxChars
 * @param {number} [maxLines]
 * @returns {string[]}
 */
export function wrapTitle(text, maxChars, maxLines = 2) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  const max = Math.max(1, Math.floor(maxChars));
  const lines = [];
  let line = '';
  let k = 0;
  while (k < words.length && lines.length < maxLines) {
    const w = words[k];
    const next = line ? `${line} ${w}` : w;
    if (next.length <= max) {
      line = next;
      k++;
    } else if (!line) {
      // A single word longer than a line: break it.
      lines.push(w.slice(0, max));
      words[k] = w.slice(max);
    } else {
      lines.push(line);
      line = '';
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (k < words.length && lines.length) {
    const last = lines.length - 1;
    const cut = lines[last].slice(0, Math.max(0, max - 1)).replace(/[\s,;:.-]+$/, '');
    lines[last] = `${cut}…`;
  }
  return lines;
}

/**
 * What text an Endpaper of this size carries (design.md): book covers >= 150 px wide get the
 * title (10 % of the width) and the author (5.5 %); smaller covers and article thumbnails the
 * title only; nothing below 80 px.
 * @param {{kind:'book'|'article', width:number}} o
 * @returns {{title:boolean, author:boolean, titleSize:number, authorSize:number, maxChars:number}}
 */
export function endpaperText({ kind, width }) {
  const W = width > 0 ? width : 0;
  if (W < 80) return { title: false, author: false, titleSize: 0, authorSize: 0, maxChars: 0 };
  const large = kind === 'book' && W >= 150;
  const titleSize = large ? W * 0.1 : Math.max(9, W * 0.105);
  // Literata's average advance is a little over half an em; the text block is 82 % wide.
  const maxChars = Math.max(4, Math.floor((W * 0.82) / (titleSize * 0.52)));
  return { title: true, author: large, titleSize, authorSize: large ? W * 0.055 : 0, maxChars };
}

// ---------------------------------------------------------------- DOM

const owned = new WeakMap(); // cover element -> {url, revoke}
let gradientSeq = 0;

function svgEl(doc, tag, attrs = {}) {
  const n = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

/**
 * The Endpaper SVG (aria-hidden; the title is given as text next to every cover).
 * @param {Document} doc
 * @param {{title:string, author?:string|null, tone:string, kind:'book'|'article', width:number}} o
 * @returns {SVGSVGElement}
 */
export function renderEndpaper(doc, { title, author, tone, kind, width }) {
  const W = Math.max(1, Math.round(width || 100));
  const H = Math.round(kind === 'article' ? (W * 3) / 4 : (W * 3) / 2);
  const svg = svgEl(doc, 'svg', {
    class: 'endpaper',
    viewBox: `0 0 ${W} ${H}`,
    preserveAspectRatio: 'xMidYMid slice',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  const id = `endpaper-fade-${++gradientSeq}`;
  const grad = svgEl(doc, 'linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1 });
  for (const [offset, opacity] of [
    [0.58, 0],
    [0.8, 0.8],
    [1, 1],
  ]) {
    grad.append(svgEl(doc, 'stop', { offset, 'stop-color': tone, 'stop-opacity': opacity }));
  }
  const defs = svgEl(doc, 'defs');
  defs.append(grad);
  svg.append(defs, svgEl(doc, 'rect', { width: W, height: H, fill: tone }));

  const geo = endpaperGeometry({ title: String(title ?? ''), width: W, height: H });
  const rings = svgEl(doc, 'g', {
    fill: 'none',
    stroke: INK,
    'stroke-opacity': 0.13,
    'stroke-width': r1(Math.max(0.6, W / 160)),
  });
  for (const r of geo.rings) {
    rings.append(svgEl(doc, 'path', { d: r.d, transform: `rotate(${r1(r.rotate)} ${r1(geo.cx)} ${r1(geo.cy)})` }));
  }
  svg.append(rings, svgEl(doc, 'rect', { width: W, height: H, fill: `url(#${id})` }));

  const t = endpaperText({ kind, width: W });
  if (t.title) {
    const x = r1(W * 0.09);
    let baseline = H - W * 0.085;
    if (t.author && author) {
      const a = svgEl(doc, 'text', {
        x,
        y: r1(baseline),
        fill: INK,
        'fill-opacity': 0.7,
        'font-family': '"Instrument Sans", system-ui, sans-serif',
        'font-size': r1(t.authorSize),
      });
      a.textContent = wrapTitle(author, (W * 0.82) / (t.authorSize * 0.5), 1)[0] ?? '';
      svg.append(a);
      baseline -= t.authorSize * 1.9;
    }
    const lines = wrapTitle(title, t.maxChars, 2);
    const lh = t.titleSize * 1.18;
    lines.forEach((line, i) => {
      const n = svgEl(doc, 'text', {
        x,
        y: r1(baseline - (lines.length - 1 - i) * lh),
        fill: INK,
        'font-family': 'Literata, Georgia, serif',
        'font-size': r1(t.titleSize),
        'font-weight': 600,
      });
      n.textContent = line;
      svg.append(n);
    });
  }
  return svg;
}

/**
 * A cover: the stored image (object URL, `alt=""`, shown as it is) or the Endpaper fallback
 * (also for a blob that is not a JPEG, PNG or WebP image).
 * An image that fails to decode falls back to the Endpaper. Call disposeCover() when the
 * element is replaced or thrown away, so its object URL is released.
 * @param {Document} doc
 * @param {{title:string, author?:string|null, tone:string, kind:'book'|'article'|'magazine',
 *   blob?:Blob|null, width?:number,
 *   urls?:{createObjectURL:(b:Blob)=>string, revokeObjectURL:(u:string)=>void}}} o
 *   `width` is the size it is drawn at, in CSS px (decides what text the Endpaper carries).
 *   'magazine' is a 2:3 article tile: the image over the title (renderMagazine), or the
 *   Endpaper without an image.
 * @returns {HTMLElement}
 */
export function renderCover(doc, { title, author = null, tone, kind = 'book', blob = null, width = 100, urls = globalThis.URL }) {
  const magazine = kind === 'magazine';
  // A magazine tile without its image is an ordinary 2:3 Endpaper.
  const shape = kind === 'article' ? 'article' : 'book';
  const box = doc.createElement('span');
  box.className = `cover cover--${shape}`;
  const endpaper = () => renderEndpaper(doc, { title, author, tone, kind: shape, width });
  const image = asImage(blob);
  if (image && magazine && typeof urls?.createObjectURL === 'function') {
    return renderMagazine(doc, box, { title, author, tone, width, image, urls, endpaper });
  }
  if (image && typeof urls?.createObjectURL === 'function') {
    const url = urls.createObjectURL(image);
    owned.set(box, { url, revoke: () => urls.revokeObjectURL?.(url) });
    const img = doc.createElement('img');
    img.className = 'cover-img';
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    img.addEventListener?.('error', () => {
      disposeCover(box);
      box.classList?.add('is-fallback');
      box.replaceChildren(endpaper());
    });
    img.src = url;
    box.append(img);
  } else {
    box.classList?.add('is-fallback');
    box.append(endpaper());
  }
  return box;
}

/**
 * The magazine cover (design.md "Tiles"): an article's lead image fills the top 58 % of a 2:3
 * tile (object-fit: cover), below it the title in Literata and the byline in Instrument Sans,
 * light on the item tone. aria-hidden text: the title is given next to every tile.
 */
function renderMagazine(doc, box, { title, author, tone, width, image, urls, endpaper }) {
  const W = width > 0 ? width : 100;
  box.classList.add('cover--magazine');
  box.style?.setProperty?.('--tone', tone);
  const url = urls.createObjectURL(image);
  owned.set(box, { url, revoke: () => urls.revokeObjectURL?.(url) });
  const img = doc.createElement('img');
  img.className = 'cover-img cover-mag-img';
  img.alt = '';
  img.decoding = 'async';
  img.draggable = false;
  img.addEventListener?.('error', () => {
    disposeCover(box);
    box.classList?.remove('cover--magazine');
    box.classList?.add('is-fallback');
    box.replaceChildren(endpaper());
  });
  img.src = url;
  const text = doc.createElement('span');
  text.className = 'cover-mag-text';
  text.setAttribute('aria-hidden', 'true');
  const t = doc.createElement('span');
  t.className = 'cover-mag-title';
  t.textContent = String(title ?? '');
  t.style?.setProperty?.('font-size', `${Math.round(Math.max(9, W * 0.1) * 10) / 10}px`);
  text.append(t);
  if (author) {
    const a = doc.createElement('span');
    a.className = 'cover-mag-byline';
    a.textContent = String(author);
    a.style?.setProperty?.('font-size', `${Math.round(Math.max(8, W * 0.068) * 10) / 10}px`);
    text.append(a);
  }
  box.append(img, text);
  return box;
}

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * A stored cover as a Blob of an image type, or null. Only JPEG, PNG and WebP (or no type,
 * taken as JPEG) are shown; the copy carries the type explicitly, so the object URL can never
 * be served as anything but an image (e.g. HTML from a misnamed Drive file).
 * @param {unknown} blob
 * @returns {Blob|null}
 */
export function asImage(blob) {
  if (typeof Blob === 'undefined' || !(blob instanceof Blob)) return null;
  const type = String(blob.type ?? '').toLowerCase().split(';')[0].trim();
  if (type && !IMAGE_TYPES.has(type)) return null;
  return new Blob([blob], { type: type || 'image/jpeg' });
}

/** Release a cover's object URL (idempotent; harmless for Endpaper covers). */
export function disposeCover(el) {
  const o = el ? owned.get(el) : null;
  if (!o) return;
  owned.delete(el);
  o.revoke();
}
