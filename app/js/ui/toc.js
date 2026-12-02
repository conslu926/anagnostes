// Table of contents sheet (SPEC §5 Player, ARCHITECTURE §4.6): every TOC entry with its length,
// a marker on the one playing, finished entries dimmed, nested entries indented; tapping one
// jumps there. Items without a TOC hide the button.

import { formatDuration, spokenDuration, openSheet, h } from './controls.js';

/**
 * @typedef {{index:number, title:string, level:number, indent:number, start:number,
 *   duration:number, length:string, current:boolean, finished:boolean}} TocRow
 */

/**
 * Pure row model for the list. `indent` counts from the shallowest level present, so a TOC
 * whose top level is 1 is not indented as a whole.
 * @param {ReturnType<import('../timeline.js').Timeline['tocWithDurations']>} toc
 * @param {number} currentIndex  timeline.tocIndexAt(global), -1 before the first entry
 * @param {number} globalPos
 * @returns {TocRow[]}
 */
export function buildTocRows(toc, currentIndex, globalPos) {
  if (!toc.length) return [];
  const top = Math.min(...toc.map((e) => e.level));
  return toc.map((e, k) => ({
    index: k,
    title: e.title,
    level: e.level,
    indent: Math.min(e.level - top, MAX_INDENT),
    start: e.start,
    duration: e.duration,
    length: formatDuration(e.duration),
    current: k === currentIndex,
    // The playing entry is never shown as finished, even in its last quarter second.
    finished: k !== currentIndex && e.finished(globalPos),
  }));
}

/** Deeper levels share the last indent step so titles keep room on a phone. */
export const MAX_INDENT = 4;

/**
 * @param {HTMLButtonElement} button  #btn-toc
 * @param {HTMLElement} host  #sheet-host
 * @param {{manifest:import('../formats.js').Manifest, timeline:import('../timeline.js').Timeline,
 *   player:import('../player.js').Player}} ctx
 * @returns {{open(): void, close(): void, destroy(): void}}
 */
export function createToc(button, host, { manifest, timeline, player }) {
  if (!manifest.toc || manifest.toc.length === 0) {
    button.hidden = true;
    return { open() {}, close() {}, destroy() {} };
  }
  button.hidden = false; // the button is shared across items; an earlier one may have hidden it
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  const doc = button.ownerDocument;

  let closeSheet = null;
  let items = []; // [{li, btn, row}] while open
  const ac = new AbortController();

  const render = () => {
    const g = player.global;
    const rows = buildTocRows(timeline.tocWithDurations(), timeline.tocIndexAt(g), g);
    rows.forEach((row, k) => {
      const it = items[k];
      if (!it) return;
      it.li.classList.toggle('is-current', row.current);
      it.li.classList.toggle('is-finished', row.finished);
      if (row.current) it.btn.setAttribute('aria-current', 'true');
      else it.btn.removeAttribute('aria-current');
      it.btn.setAttribute('aria-label', label(row));
    });
  };

  const label = (row) =>
    `${row.title}, ${spokenDuration(row.duration)}${row.current ? ', playing' : row.finished ? ', finished' : ''}`;

  const open = () => {
    if (closeSheet) return;
    const g = player.global;
    // Timings may have loaded since last time; tocWithDurations recomputes after setTiming.
    const rows = buildTocRows(timeline.tocWithDurations(), timeline.tocIndexAt(g), g);
    const list = h(doc, 'ol', { class: 'toc-list' });
    items = rows.map((row) => {
      const btn = h(
        doc,
        'button',
        {
          type: 'button',
          class: 'toc-entry',
          onclick: () => {
            player.seekGlobal(row.start);
            close();
          },
        },
        [
          h(doc, 'span', { class: 'toc-marker', 'aria-hidden': 'true' }),
          h(doc, 'span', { class: 'toc-title', text: row.title }),
          h(doc, 'span', { class: 'toc-length', text: row.length }),
        ],
      );
      const li = h(doc, 'li', { class: `toc-item toc-indent-${row.indent}`, 'data-level': String(row.level) }, [btn]);
      list.append(li);
      return { li, btn, row };
    });
    render();
    button.setAttribute('aria-expanded', 'true');
    const current = items.find((it) => it.row.current) ?? null;
    closeSheet = openSheet(host, {
      title: 'Contents',
      content: list,
      className: 'sheet-toc',
      initialFocus: current?.btn ?? items[0]?.btn,
      onShown: () => current?.li.scrollIntoView({ block: 'center' }),
      onClose: () => {
        closeSheet = null;
        items = [];
        button.setAttribute('aria-expanded', 'false');
      },
    });
  };

  const close = () => closeSheet?.();

  button.addEventListener('click', open, { signal: ac.signal });
  // The marker follows playback while the sheet is open.
  player.addEventListener('chapterchange', () => closeSheet && render(), { signal: ac.signal });

  return {
    open,
    close,
    destroy() {
      ac.abort();
      closeSheet?.({ instant: true });
    },
  };
}
