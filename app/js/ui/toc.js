// Table of contents sheet (SPEC §5 Player, ARCHITECTURE §4.6): every TOC entry with its length,
// a marker on the one playing, finished entries dimmed, nested entries indented; tapping one
// jumps there. A second tab lists the item's bookmarks (§2.8); tapping one jumps there too.
// Items without a TOC show only the bookmarks, and hide the button while there are none.

import { formatDuration, spokenDuration, openSheet, h } from './controls.js';
import { chapterTitleAt } from '../bookmarks.js';
import { bookmarkRow, NO_BOOKMARKS } from './bookmarks.js';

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
 *   player:import('../player.js').Player,
 *   bookmarks?: {list: () => import('../bookmarks.js').Bookmark[]}|null}} ctx
 *   `bookmarks.list()`: the item's live bookmarks in reading order (main.js keeps them).
 * @returns {{open(tab?:'contents'|'bookmarks'): void, close(): void, refresh(): void, destroy(): void}}
 */
export function createToc(button, host, { manifest, timeline, player, bookmarks = null }) {
  const hasToc = Boolean(manifest.toc && manifest.toc.length);
  const listBookmarks = () => {
    try {
      return bookmarks?.list() ?? [];
    } catch {
      return [];
    }
  };
  if (!hasToc && !bookmarks) {
    button.hidden = true;
    return { open() {}, close() {}, refresh() {}, destroy() {} };
  }
  // Without a TOC the button opens the bookmarks, and shows only while there are some.
  const refresh = () => {
    button.hidden = !hasToc && listBookmarks().length === 0;
    button.setAttribute('aria-label', hasToc ? 'Contents and bookmarks' : 'Bookmarks');
  };
  refresh(); // the button is shared across items; an earlier one may have hidden it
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

  /** The Bookmarks tab: one row per bookmark (colour, text, note, chapter); a tap jumps there. */
  const bookmarkList = () => {
    const all = listBookmarks();
    if (!all.length) return h(doc, 'p', { class: 'bm-empty', text: NO_BOOKMARKS });
    return h(
      doc,
      'ul',
      { class: 'bm-list', role: 'list' },
      all.map((b) =>
        bookmarkRow(doc, b, {
          chapter: chapterTitleAt(manifest, b.part, b.sentence),
          onClick: () => {
            player.seekSentence(b.part, b.sentence);
            close();
          },
        }),
      ),
    );
  };

  const open = (tab = 'contents') => {
    if (closeSheet) return;
    if (!hasToc) {
      button.setAttribute('aria-expanded', 'true');
      closeSheet = openSheet(host, {
        title: 'Bookmarks',
        content: h(doc, 'div', { class: 'toc-bookmarks' }, [bookmarkList()]),
        className: 'sheet-toc',
        onClose: () => {
          closeSheet = null;
          button.setAttribute('aria-expanded', 'false');
        },
      });
      return;
    }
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
    let content = list;
    let onTab = null;
    if (bookmarks) {
      // Two tabs: the contents, and this item's bookmarks.
      const bmPanel = h(doc, 'div', { class: 'toc-panel', id: 'toc-panel-bookmarks', role: 'tabpanel', 'aria-labelledby': 'toc-tab-bookmarks' }, [bookmarkList()]);
      const tocPanel = h(doc, 'div', { class: 'toc-panel', id: 'toc-panel-contents', role: 'tabpanel', 'aria-labelledby': 'toc-tab-contents' }, [list]);
      const tabBtn = (id, label) =>
        h(doc, 'button', { type: 'button', class: 'chip toc-tab', role: 'tab', id: `toc-tab-${id}`, 'aria-controls': `toc-panel-${id}`, text: label });
      const tabs = { contents: tabBtn('contents', 'Contents'), bookmarks: tabBtn('bookmarks', `Bookmarks${listBookmarks().length ? ` (${listBookmarks().length})` : ''}`) };
      onTab = (which) => {
        for (const [k, b] of Object.entries(tabs)) {
          b.setAttribute('aria-selected', String(k === which));
          b.setAttribute('aria-pressed', String(k === which));
          b.tabIndex = k === which ? 0 : -1;
        }
        tocPanel.hidden = which !== 'contents';
        bmPanel.hidden = which !== 'bookmarks';
      };
      tabs.contents.addEventListener('click', () => onTab('contents'));
      tabs.bookmarks.addEventListener('click', () => onTab('bookmarks'));
      content = h(doc, 'div', { class: 'toc-tabbed' }, [
        h(doc, 'div', { class: 'toc-tabs', role: 'tablist', 'aria-label': 'Contents or bookmarks' }, [tabs.contents, tabs.bookmarks]),
        tocPanel,
        bmPanel,
      ]);
      onTab(tab === 'bookmarks' ? 'bookmarks' : 'contents');
    }
    closeSheet = openSheet(host, {
      title: 'Contents',
      content,
      className: 'sheet-toc',
      initialFocus: tab === 'bookmarks' && bookmarks ? undefined : current?.btn ?? items[0]?.btn,
      onShown: () => {
        if (tab !== 'bookmarks') current?.li.scrollIntoView({ block: 'center' });
      },
      onClose: () => {
        closeSheet = null;
        items = [];
        button.setAttribute('aria-expanded', 'false');
      },
    });
  };

  const close = () => closeSheet?.();

  button.addEventListener('click', () => open(), { signal: ac.signal });
  // The marker follows playback while the sheet is open.
  player.addEventListener('chapterchange', () => closeSheet && render(), { signal: ac.signal });

  return {
    open,
    close,
    refresh,
    destroy() {
      ac.abort();
      closeSheet?.({ instant: true });
    },
  };
}
