// Bookmark sheets (ARCHITECTURE §2.8, docs/design.md "Bookmarks"): the sentence actions a long
// press opens, the bookmark sheet (colour swatches, an optional note, Save / Delete), the rows the
// contents sheet and the all-bookmarks list share, and that list (from Settings), grouped by item.
// Pure helpers first (node --test); the sheets are built on openSheet (ui/controls.js). Sentence
// text and notes only reach the DOM through textContent / textarea values.

import { openSheet, h } from './controls.js';
import { COLORS, COLOR_LABELS, MAX_NOTE, colorOf, firstLine } from '../bookmarks.js';

export const NO_BOOKMARKS = 'No bookmarks yet. Long-press a sentence while paused, or tap the bookmark button while it plays.';

/** "Amber" etc.; an unknown colour reads as amber, the colour it shows in. */
export function colorLabel(color) {
  return COLOR_LABELS[colorOf({ color })];
}

/** Spoken label of a bookmark row: colour, text, note, chapter. */
export function bookmarkLabel(b, chapter = '') {
  const bits = [`${colorLabel(b.color)} bookmark`, b.text || 'Sentence'];
  const note = firstLine(b.note);
  if (note) bits.push(`Note: ${note}`);
  if (chapter) bits.push(chapter);
  return bits.join('. ');
}

/** "3 bookmarks" / "1 bookmark in 2 items" style summary for Settings. */
export function bookmarksSummary(count, items) {
  if (!(count > 0)) return NO_BOOKMARKS;
  const b = count === 1 ? '1 bookmark' : `${count} bookmarks`;
  if (!(items > 1)) return b;
  return `${b} in ${items} items`;
}

/** The label of the long-press action that fixes a word. */
export function fixLabel(word) {
  return `Fix pronunciation of “${word}”`;
}

// ---- view -----------------------------------------------------------------------------------

const ICON_NOTE =
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 4.5h12a1.5 1.5 0 0 1 1.5 1.5v9l-4.5 4.5H6A1.5 1.5 0 0 1 4.5 18V6A1.5 1.5 0 0 1 6 4.5z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M8.5 9.5h7M8.5 13h4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';

/** The note marker after a bookmarked sentence that has a note (reader.js). */
export function noteMarker(doc, b) {
  return h(doc, 'button', {
    type: 'button',
    class: `bm-note-mark bm-${colorOf(b)}`,
    'data-bookmark': b.id,
    'aria-label': `Note: ${firstLine(b.note)}`,
    html: ICON_NOTE,
  });
}

/**
 * One bookmark as a list row: colour dot, text, the note's first line, the chapter.
 * @returns {HTMLLIElement}
 */
export function bookmarkRow(doc, b, { chapter = '', onClick }) {
  const note = firstLine(b.note);
  const btn = h(doc, 'button', { type: 'button', class: 'bm-row', 'aria-label': bookmarkLabel(b, chapter) }, [
    h(doc, 'span', { class: `bm-dot bm-${colorOf(b)}`, 'aria-hidden': 'true' }),
    h(doc, 'span', { class: 'bm-row-body', 'aria-hidden': 'true' }, [
      h(doc, 'span', { class: 'bm-row-text', text: b.text || 'Sentence' }),
      note ? h(doc, 'span', { class: 'bm-row-note', text: note }) : null,
      chapter ? h(doc, 'span', { class: 'bm-row-chapter', text: chapter }) : null,
    ]),
  ]);
  btn.addEventListener('click', () => onClick(b));
  return h(doc, 'li', { class: 'bm-li' }, [btn]);
}

let fieldSeq = 0;

/**
 * The bookmark sheet: colour and note for a new bookmark (Save adds it) or an existing one
 * (Save changes it, Delete removes it). Opening it never touches playback.
 * @param {HTMLElement} host  #sheet-host
 * @param {{text:string, bookmark?:{color:string, note:string}|null,
 *   onSave:(v:{color:string, note:string}) => void, onDelete?:(() => void)|null,
 *   onClose?:() => void}} o
 * @returns {() => void} close
 */
export function openBookmarkSheet(host, { text, bookmark = null, onSave, onDelete = null, onClose }) {
  const doc = host.ownerDocument;
  const n = ++fieldSeq;
  let color = bookmark ? colorOf(bookmark) : COLORS[0];
  let close = () => {};

  const swatches = COLORS.map((c) =>
    h(doc, 'button', {
      type: 'button',
      class: `bm-swatch bm-${c}`,
      'data-color': c,
      'aria-label': COLOR_LABELS[c],
      'aria-pressed': String(c === color),
    }),
  );
  swatches.forEach((b) => {
    b.addEventListener('click', () => {
      color = b.dataset.color;
      for (const o of swatches) o.setAttribute('aria-pressed', String(o === b));
    });
  });
  const note = h(doc, 'textarea', {
    id: `bm-note-${n}`,
    class: 'bm-note-input',
    rows: '3',
    maxlength: String(MAX_NOTE),
    autocomplete: 'off',
  });
  note.value = bookmark?.note ?? '';
  const save = h(doc, 'button', { type: 'submit', class: 'btn btn-primary bm-save', text: bookmark ? 'Save changes' : 'Save' });
  const del = bookmark && onDelete ? h(doc, 'button', { type: 'button', class: 'btn bm-delete', text: 'Delete' }) : null;
  del?.addEventListener('click', () => {
    close();
    onDelete();
  });

  const form = h(doc, 'form', { class: 'bm-form' }, [
    h(doc, 'p', { class: 'bm-sentence', text: text || '' }),
    h(doc, 'p', { class: 'bm-label', id: `bm-colour-${n}`, text: 'Colour' }),
    h(doc, 'div', { class: 'bm-swatches', role: 'group', 'aria-labelledby': `bm-colour-${n}` }, swatches),
    h(doc, 'label', { class: 'bm-label', for: note.id, text: 'Note (optional)' }),
    note,
    h(doc, 'div', { class: 'bm-actions' }, [del, save]),
  ]);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    close();
    onSave({ color, note: note.value });
  });
  close = openSheet(host, {
    title: bookmark ? 'Bookmark' : 'New bookmark',
    content: form,
    className: 'bm-sheet-wrap',
    initialFocus: swatches[COLORS.indexOf(color)],
    onClose,
  });
  return close;
}

/**
 * What a long press on a sentence offers: bookmark it (or edit its bookmark), and fix how the
 * pressed word is read.
 * @param {HTMLElement} host
 * @param {{text:string, bookmarked:boolean, word?:string, onBookmark:() => void,
 *   onFix?:(() => void)|null}} o
 * @returns {() => void} close
 */
export function openSentenceActions(host, { text, bookmarked, word = '', onBookmark, onFix = null }) {
  const doc = host.ownerDocument;
  let close = () => {};
  const row = (label, fn) => {
    const b = h(doc, 'button', { type: 'button', class: 'shelf-option shelf-action' }, [
      h(doc, 'span', { class: 'shelf-option-name', text: label }),
    ]);
    b.addEventListener('click', () => {
      close();
      fn();
    });
    return h(doc, 'li', { class: 'shelf-li' }, [b]);
  };
  const rows = [row(bookmarked ? 'Edit bookmark' : 'Bookmark this sentence', onBookmark)];
  if (word && onFix) rows.push(row(fixLabel(word), onFix));
  const content = h(doc, 'div', { class: 'shelf-sheet' }, [
    h(doc, 'p', { class: 'bm-sentence', text: text || '' }),
    h(doc, 'ul', { class: 'shelf-options', role: 'list' }, rows),
  ]);
  close = openSheet(host, { title: 'This sentence', content, className: 'shelf-sheet-wrap' });
  return close;
}

/**
 * Every bookmark on this device, grouped by item (reached from Settings). A tap opens the item
 * there.
 * @param {HTMLElement} host
 * @param {{groups:{id:string, title:string, bookmarks:import('../bookmarks.js').Bookmark[]}[],
 *   chapterOf:(b:import('../bookmarks.js').Bookmark) => string,
 *   onOpen:(b:import('../bookmarks.js').Bookmark) => void}} o
 * @returns {() => void} close
 */
export function openAllBookmarks(host, { groups, chapterOf, onOpen }) {
  const doc = host.ownerDocument;
  let close = () => {};
  const open = (b) => {
    close();
    onOpen(b);
  };
  const parts = groups.length
    ? groups.map((g, k) => {
        const id = `bm-group-${k}`;
        return h(doc, 'section', { class: 'bm-group', 'aria-labelledby': id }, [
          h(doc, 'h3', { class: 'bm-group-title', id, text: g.title }),
          h(
            doc,
            'ul',
            { class: 'bm-list', role: 'list' },
            g.bookmarks.map((b) => bookmarkRow(doc, b, { chapter: chapterOf(b), onClick: open })),
          ),
        ]);
      })
    : [h(doc, 'p', { class: 'bm-empty', text: NO_BOOKMARKS })];
  const content = h(doc, 'div', { class: 'bm-all' }, parts);
  close = openSheet(host, { title: 'Bookmarks', content, className: 'bm-sheet-wrap' });
  return close;
}
