// Parse and validate the shared file formats (SPEC §4, ARCHITECTURE §2). Lead-owned.
// Pure: no DOM, no fetch. Every parser accepts a JSON string or an already-parsed object.

export class FormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FormatError';
  }
}

const TYPES = new Set(['book', 'article']);

function load(json, what) {
  if (typeof json === 'string') {
    try {
      return JSON.parse(json);
    } catch (e) {
      throw new FormatError(`${what}: not valid JSON (${e.message})`);
    }
  }
  return json;
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(obj, key, where, { optional = false } = {}) {
  const v = obj[key];
  if (v === undefined || v === null) {
    if (optional) return null;
    throw new FormatError(`${where}: missing "${key}"`);
  }
  if (typeof v !== 'string') throw new FormatError(`${where}: "${key}" must be a string`);
  return v;
}

function num(obj, key, where, { min = -Infinity, int = false } = {}) {
  const v = obj[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new FormatError(`${where}: "${key}" must be a number`);
  }
  if (int && !Number.isInteger(v)) throw new FormatError(`${where}: "${key}" must be an integer`);
  if (v < min) throw new FormatError(`${where}: "${key}" must be >= ${min}`);
  return v;
}

function oneOf(obj, key, allowed, where) {
  const v = str(obj, key, where);
  if (!allowed.has(v)) {
    throw new FormatError(`${where}: "${key}" must be one of ${[...allowed].join(', ')}`);
  }
  return v;
}

/**
 * @typedef {{index:number,title:string,audio:string,timing:string,duration:number,start:number,
 *   hash:string|null}} Part
 *   `hash` (§2.1 "Part hash"): 16 lowercase hex, or null when the worker wrote none (or a bad one).
 * @typedef {{title:string,level:number,part:number,sentence:number}} TocEntry
 * @typedef {{id:string,title:string,author:string|null,type:'book'|'article',language:string,
 *   created:string,converted:string|null,engine:string,voice:string,
 *   totalDuration:number,parts:Part[],toc:TocEntry[],cover:string|null,color:string|null,
 *   status:'converting'|'complete',partsTotal:number|null}} Manifest
 *   `status`/`partsTotal` (§2.1 "Converting items"): a book still being converted lists only its
 *   finished parts; `partsTotal` is how many it will have (null when unknown or complete).
 */

/** @returns {Manifest} `parts[].start` is added: seconds from the start of the item. */
export function parseManifest(json) {
  const m = load(json, 'manifest');
  if (!isObj(m)) throw new FormatError('manifest: must be an object');
  const W = 'manifest';
  const out = {
    id: str(m, 'id', W),
    title: str(m, 'title', W),
    author: str(m, 'author', W, { optional: true }),
    type: oneOf(m, 'type', TYPES, W),
    // A language or engine this app version does not know must not hide the whole item.
    language: str(m, 'language', W),
    created: str(m, 'created', W),
    converted: str(m, 'converted', W, { optional: true }),
    engine: str(m, 'engine', W),
    voice: str(m, 'voice', W),
    totalDuration: 0,
    parts: [],
    toc: [],
  };
  // Optional (Step 5): a cover image in the item folder and the item's muted tone. Bad values
  // are dropped rather than hiding the item.
  const cover = m.cover;
  out.cover = typeof cover === 'string' && /^[\w.-]{1,64}\.(jpe?g|png|webp)$/i.test(cover) ? cover : null;
  out.color = typeof m.color === 'string' && /^#[0-9a-f]{6}$/i.test(m.color) ? m.color.toLowerCase() : null;
  if (!out.id) throw new FormatError('manifest: empty "id"');
  if (!/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(out.language)) {
    throw new FormatError('manifest: "language" must be a language code like "en"');
  }
  if (!Array.isArray(m.parts) || m.parts.length === 0) {
    throw new FormatError('manifest: "parts" must be a non-empty array');
  }
  let start = 0;
  m.parts.forEach((p, k) => {
    const w = `manifest.parts[${k}]`;
    if (!isObj(p)) throw new FormatError(`${w}: must be an object`);
    const index = num(p, 'index', w, { min: 1, int: true });
    if (index !== k + 1) throw new FormatError(`${w}: index ${index}, expected ${k + 1}`);
    const duration = num(p, 'duration', w, { min: 0 });
    out.parts.push({
      index,
      title: str(p, 'title', w, { optional: true }) ?? `Part ${index}`,
      audio: str(p, 'audio', w),
      timing: str(p, 'timing', w),
      duration,
      start,
      // Optional; a bad value is dropped (reads as "different", §2.3) rather than hiding the item.
      hash: typeof p.hash === 'string' && /^[0-9a-f]{16}$/i.test(p.hash) ? p.hash.toLowerCase() : null,
    });
    start += duration;
  });
  // The sum of the parts is the truth; the stored total is rounded independently.
  out.totalDuration = start;
  const toc = m.toc ?? [];
  if (!Array.isArray(toc)) throw new FormatError('manifest: "toc" must be an array');
  toc.forEach((e, k) => {
    const w = `manifest.toc[${k}]`;
    if (!isObj(e)) throw new FormatError(`${w}: must be an object`);
    const part = num(e, 'part', w, { min: 1, int: true });
    if (part > out.parts.length) throw new FormatError(`${w}: part ${part} does not exist`);
    out.toc.push({
      title: str(e, 'title', w),
      level: num(e, 'level', w, { min: 0, int: true }),
      part,
      sentence: num(e, 'sentence', w, { min: 0, int: true }),
    });
  });
  // Stable sort keeps the writer's order for entries at the same position (Part I, Chapter 1).
  out.toc.sort((a, b) => a.part - b.part || a.sentence - b.sentence);
  // Converting items (§2.1). Anything but "converting" reads as complete; a bad partsTotal is
  // dropped (like cover/color) rather than hiding the item.
  out.status = m.status === 'converting' ? 'converting' : 'complete';
  out.partsTotal =
    out.status === 'converting' && Number.isInteger(m.partsTotal) && m.partsTotal >= out.parts.length
      ? m.partsTotal
      : null;
  return out;
}

/**
 * @typedef {{type:'sentence',i:number,text:string,start:number,end:number,paragraph:number}} SentenceBlock
 * @typedef {{type:'footnote',text:string,paragraph:number}} FootnoteBlock
 * @typedef {{blocks:(SentenceBlock|FootnoteBlock)[], sentences:SentenceBlock[], starts:Float64Array}} Timing
 */

/** @returns {Timing} `sentences[i]` is the block with that `i`; `starts` is for binary search. */
export function parseTiming(json) {
  const t = load(json, 'timing');
  if (!isObj(t) || !Array.isArray(t.blocks)) {
    throw new FormatError('timing: must be an object with a "blocks" array');
  }
  const blocks = [];
  const sentences = [];
  let prevEnd = -Infinity;
  let prevPara = -1;
  t.blocks.forEach((b, k) => {
    const w = `timing.blocks[${k}]`;
    if (!isObj(b)) throw new FormatError(`${w}: must be an object`);
    const paragraph = num(b, 'paragraph', w, { min: 0, int: true });
    if (paragraph < prevPara) throw new FormatError(`${w}: paragraph goes backwards`);
    prevPara = paragraph;
    const text = str(b, 'text', w);
    if (b.type === 'footnote') {
      blocks.push({ type: 'footnote', text, paragraph });
      return;
    }
    if (b.type !== 'sentence') throw new FormatError(`${w}: unknown type ${JSON.stringify(b.type)}`);
    const i = num(b, 'i', w, { min: 0, int: true });
    if (i !== sentences.length) throw new FormatError(`${w}: sentence i=${i}, expected ${sentences.length}`);
    const start = num(b, 'start', w, { min: 0 });
    const end = num(b, 'end', w, { min: 0 });
    if (end < start) throw new FormatError(`${w}: end before start`);
    // 2-decimal rounding on the writer side may touch, but never overlap by more than that.
    if (start < prevEnd - 0.011) throw new FormatError(`${w}: starts before the previous sentence ends`);
    prevEnd = end;
    const s = { type: 'sentence', i, text, start, end, paragraph };
    blocks.push(s);
    sentences.push(s);
  });
  return { blocks, sentences, starts: Float64Array.from(sentences, (s) => s.start) };
}

/**
 * @typedef {{part:number,sentence:number,offset:number,speed:number,finishedAt:string|null,
 *   updated:string,device:string,removed?:string|null,variant?:string|null}} ProgressEntry
 *   `removed` (§2.4 "Removed items"): an ISO time when the item was deleted everywhere; null or
 *   absent when not (null is kept as written; an invalid value is dropped).
 *   `variant` (§2.4 "Chosen voice"): the voice version last played (`[a-z0-9_-]`); null or absent
 *   = the main version (null is kept as written; an invalid value is dropped).
 * @typedef {{version:1, items:Object<string,ProgressEntry>}} ProgressFile
 */

/**
 * Tolerant: another device may have written something odd, so invalid entries are dropped
 * rather than failing the whole file. Only a non-object top level throws.
 * @returns {ProgressFile}
 */
export function parseProgress(json) {
  const p = load(json, 'progress');
  if (p === null || p === undefined) return { version: 1, items: {} };
  if (!isObj(p)) throw new FormatError('progress: must be an object');
  const items = {};
  if (isObj(p.items)) {
    for (const [id, e] of Object.entries(p.items)) {
      const entry = normalizeEntry(e);
      if (entry) items[id] = entry;
    }
  }
  return { version: 1, items };
}

function normalizeEntry(e) {
  if (!isObj(e)) return null;
  const okNum = (v) => typeof v === 'number' && Number.isFinite(v);
  if (!Number.isInteger(e.part) || e.part < 1) return null;
  if (typeof e.updated !== 'string' || Number.isNaN(Date.parse(e.updated))) return null;
  return {
    part: e.part,
    sentence: Number.isInteger(e.sentence) && e.sentence >= 0 ? e.sentence : 0,
    offset: okNum(e.offset) && e.offset >= 0 ? e.offset : 0,
    speed: okNum(e.speed) && e.speed >= 0.5 && e.speed <= 2 ? e.speed : 1,
    finishedAt:
      typeof e.finishedAt === 'string' && !Number.isNaN(Date.parse(e.finishedAt)) ? e.finishedAt : null,
    updated: e.updated,
    device: typeof e.device === 'string' ? e.device : 'unknown',
    // `removed: null` (brought back by a newer conversion) is kept as written; it reads as absent.
    ...(typeof e.removed === 'string' && !Number.isNaN(Date.parse(e.removed))
      ? { removed: e.removed }
      : e.removed === null
        ? { removed: null }
        : {}),
    ...(typeof e.variant === 'string' && /^[a-z0-9_-]{1,100}$/.test(e.variant)
      ? { variant: e.variant }
      : e.variant === null
        ? { variant: null }
        : {}),
  };
}

/**
 * @typedef {{inbox:string|null, item:string|null, title:string|null, part:number|null,
 *   partsTotal:number|null, progress:number|null, etaSeconds:number|null,
 *   variant:string|null}} WorkerJob
 *   `variant` (§2.6): the voice version the job makes, null for a main version.
 * @typedef {{engine:'simple'|'expressive', voice:string, label:string,
 *   languages:string[]|null}} OfferedVoice
 *   `languages` null when the PC gave none.
 * @typedef {{version:1, state:'idle'|'converting'|'error', message:string, updated:string|null,
 *   current:WorkerJob|null, queue:{inbox:string, kind:string|null}[],
 *   voices:OfferedVoice[]|null}} WorkerStatus
 *   `voices` (§2.6 "Voices on offer"): null when the PC's status has no list (an older worker).
 */

const WORKER_STATES = new Set(['idle', 'converting', 'error']);

/**
 * `state/worker-status.json` (ARCHITECTURE §2.6), written by the PC. Tolerant below the top
 * level: odd fields become null and odd queue entries are dropped. Throws FormatError for
 * something that is not a status at all (not an object, unknown `state`).
 * @returns {WorkerStatus}
 */
export function parseWorkerStatus(json) {
  const s = load(json, 'worker status');
  if (!isObj(s)) throw new FormatError('worker status: must be an object');
  if (!WORKER_STATES.has(s.state)) {
    throw new FormatError(`worker status: "state" must be one of ${[...WORKER_STATES].join(', ')}`);
  }
  const text = (v) => (typeof v === 'string' && v.trim() ? v : null);
  const int = (v, min) => (Number.isInteger(v) && v >= min ? v : null);
  const updated = typeof s.updated === 'string' && !Number.isNaN(Date.parse(s.updated)) ? s.updated : null;
  let current = null;
  if (isObj(s.current)) {
    const c = s.current;
    const part = int(c.part, 1);
    const total = int(c.partsTotal, 1);
    current = {
      inbox: text(c.inbox),
      item: text(c.item),
      title: text(c.title),
      part,
      partsTotal: total !== null && (part === null || total >= part) ? total : null,
      progress: typeof c.progress === 'number' && c.progress >= 0 && c.progress <= 1 ? c.progress : null,
      etaSeconds: typeof c.etaSeconds === 'number' && Number.isFinite(c.etaSeconds) && c.etaSeconds >= 0 ? c.etaSeconds : null,
      variant: typeof c.variant === 'string' && /^[a-z0-9_-]{1,100}$/.test(c.variant) ? c.variant : null,
    };
  }
  // Voices on offer (§2.6): odd entries are dropped, the list itself stays.
  const voices = Array.isArray(s.voices)
    ? s.voices
        .filter((v) => isObj(v) && (v.engine === 'simple' || v.engine === 'expressive') && text(v.voice))
        .map((v) => ({
          engine: v.engine,
          voice: v.voice.trim(),
          label: text(v.label)?.trim() ?? v.voice.trim(),
          languages: Array.isArray(v.languages) ? v.languages.filter((l) => typeof l === 'string' && l.trim()) : null,
        }))
    : null;
  const queue = (Array.isArray(s.queue) ? s.queue : [])
    .filter((q) => isObj(q) && text(q.inbox))
    .map((q) => ({ inbox: q.inbox, kind: text(q.kind) }));
  return {
    version: 1,
    state: s.state,
    message: typeof s.message === 'string' ? s.message : '',
    updated,
    current,
    queue,
    voices,
  };
}
