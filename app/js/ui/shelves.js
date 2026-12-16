// Shelf sheets (ARCHITECTURE §2.5, docs/design.md "Shelves"): put an item on custom shelves,
// create and rename a shelf, and the shelf menu (rename, move up/down, delete with a confirm).
// All built on openSheet (ui/controls.js). Shelf names and item titles are data: they only ever
// reach the DOM through textContent.
//
// `shelves` is the API main.js hands out: read() -> ShelvesFile, update(fn(state, now) -> state)
// (it stores, syncs and refreshes the library).

import { openSheet, h } from './controls.js';
import {
  customShelves,
  itemShelves,
  findShelf,
  createShelf,
  renameShelf,
  deleteShelf,
  moveShelf,
  setMember,
  MAX_NAME,
} from '../shelves.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgIcon(doc, d, cls) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', cls);
  const p = doc.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', d);
  svg.append(p);
  return svg;
}

const CHECK = 'M5 12.5l4.2 4.2L19 7';
const PLUS = 'M12 5v14M5 12h14';

/**
 * A name field with a submit button, for a new or renamed shelf.
 * @returns {{form:HTMLFormElement, input:HTMLInputElement}}
 */
function nameForm(doc, { initial = '', submitLabel, onSubmit }) {
  const input = h(doc, 'input', {
    class: 'shelf-input',
    type: 'text',
    maxlength: String(MAX_NAME),
    autocomplete: 'off',
    enterkeyhint: 'done',
    'aria-label': 'Shelf name',
    placeholder: 'Shelf name',
  });
  input.value = initial;
  const submit = h(doc, 'button', { class: 'btn btn-primary shelf-submit', type: 'submit', text: submitLabel });
  const form = h(doc, 'form', { class: 'shelf-form' }, [input, submit]);
  const sync = () => {
    submit.disabled = !input.value.trim();
  };
  input.addEventListener('input', sync);
  sync();
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (input.value.trim()) onSubmit(input.value);
  });
  return { form, input };
}

/**
 * "Add to shelf": every custom shelf with a check when the item is on it (a tap toggles), and
 * "New shelf", which creates one with the item already on it.
 * @param {HTMLElement} host
 * @param {{itemId:string, itemTitle?:string, shelves:{read:Function, update:Function}}} o
 * @returns {() => void} close
 */
export function openShelfPicker(host, { itemId, itemTitle = '', shelves }) {
  const doc = host.ownerDocument;
  const content = h(doc, 'div', { class: 'shelf-sheet' });
  if (itemTitle) content.append(h(doc, 'p', { class: 'shelf-item-title', text: itemTitle }));
  const list = h(doc, 'ul', { class: 'shelf-options', role: 'list' });
  const empty = h(doc, 'p', { class: 'shelf-hint', text: 'No shelves yet. Books and Articles always list everything; make your own below.' });
  const newBtn = h(doc, 'button', { type: 'button', class: 'shelf-option shelf-new' }, [
    svgIcon(doc, PLUS, 'shelf-option-icon'),
    h(doc, 'span', { class: 'shelf-option-name', text: 'New shelf' }),
  ]);
  const formSlot = h(doc, 'div', { class: 'shelf-form-slot' });
  content.append(list, empty, newBtn, formSlot);

  const render = () => {
    const state = shelves.read();
    const on = itemShelves(state, itemId);
    const all = customShelves(state);
    list.replaceChildren(
      ...all.map((s) => {
        const pressed = on.has(s.id);
        const b = h(doc, 'button', {
          type: 'button',
          class: `shelf-option${pressed ? ' is-on' : ''}`,
          'aria-pressed': pressed ? 'true' : 'false',
          'data-shelf': s.id,
        }, [h(doc, 'span', { class: 'shelf-option-name', text: s.name }), svgIcon(doc, CHECK, 'shelf-check')]);
        b.addEventListener('click', () => {
          shelves.update((st, now) => setMember(st, s.id, itemId, !itemShelves(st, itemId).has(s.id), now));
          render();
          list.querySelector?.(`[data-shelf="${s.id}"]`)?.focus?.();
        });
        return h(doc, 'li', { class: 'shelf-li' }, [b]);
      }),
    );
    empty.hidden = all.length > 0;
  };

  newBtn.addEventListener('click', () => {
    newBtn.hidden = true;
    const { form, input } = nameForm(doc, {
      submitLabel: 'Create',
      onSubmit: (name) => {
        shelves.update((st, now) => {
          const made = createShelf(st, name, { now });
          return made ? setMember(made.state, made.id, itemId, true, now) : st;
        });
        formSlot.replaceChildren();
        newBtn.hidden = false;
        render();
      },
    });
    formSlot.replaceChildren(form);
    input.focus?.();
  });

  render();
  return openSheet(host, { title: 'Add to shelf', content, className: 'shelf-sheet-wrap' });
}

/**
 * Name a new shelf, or rename one.
 * @param {HTMLElement} host
 * @param {{shelves:{read:Function, update:Function}, mode?:'new'|'rename', shelfId?:string,
 *   onDone?:(id:string) => void}} o
 * @returns {() => void} close
 */
export function openShelfNameSheet(host, { shelves, mode = 'new', shelfId, onDone }) {
  const doc = host.ownerDocument;
  const current = mode === 'rename' ? findShelf(shelves.read(), shelfId) : null;
  let close = () => {};
  const { form, input } = nameForm(doc, {
    initial: current?.name ?? '',
    submitLabel: mode === 'rename' ? 'Rename' : 'Create',
    onSubmit: (name) => {
      let id = shelfId;
      shelves.update((st, now) => {
        if (mode === 'rename') return renameShelf(st, shelfId, name, now);
        const made = createShelf(st, name, { now });
        if (!made) return st;
        id = made.id;
        return made.state;
      });
      close();
      onDone?.(id);
    },
  });
  const content = h(doc, 'div', { class: 'shelf-sheet' }, [form]);
  close = openSheet(host, {
    title: mode === 'rename' ? 'Rename shelf' : 'New shelf',
    content,
    className: 'shelf-sheet-wrap',
    initialFocus: input,
  });
  return close;
}

/**
 * The menu of a custom shelf: Rename, Move up, Move down, Delete (asks first).
 * @param {HTMLElement} host
 * @param {{shelves:{read:Function, update:Function}, shelfId:string, onDeleted?:() => void}} o
 * @returns {() => void} close
 */
export function openShelfMenu(host, { shelves, shelfId, onDeleted }) {
  const doc = host.ownerDocument;
  const shelf = findShelf(shelves.read(), shelfId);
  if (!shelf || shelf.builtin) return () => {};
  const order = customShelves(shelves.read()).map((s) => s.id);
  const k = order.indexOf(shelfId);
  let close = () => {};
  const action = (label, fn, { disabled = false, danger = false } = {}) => {
    const b = h(doc, 'button', {
      type: 'button',
      class: `shelf-option shelf-action${danger ? ' is-danger' : ''}`,
      disabled,
    }, [h(doc, 'span', { class: 'shelf-option-name', text: label })]);
    b.addEventListener('click', fn);
    return h(doc, 'li', { class: 'shelf-li' }, [b]);
  };
  const move = (dir) => () => {
    shelves.update((st, now) => moveShelf(st, shelfId, dir, now));
    close();
  };
  const list = h(doc, 'ul', { class: 'shelf-options', role: 'list' }, [
    action('Rename', () => {
      close();
      openShelfNameSheet(host, { shelves, mode: 'rename', shelfId });
    }),
    action('Move up', move(-1), { disabled: k <= 0 }),
    action('Move down', move(1), { disabled: k < 0 || k >= order.length - 1 }),
    action('Delete shelf', () => {
      close();
      confirmDelete(host, { shelves, shelf, onDeleted });
    }, { danger: true }),
  ]);
  const content = h(doc, 'div', { class: 'shelf-sheet' }, [h(doc, 'p', { class: 'shelf-item-title', text: shelf.name }), list]);
  close = openSheet(host, { title: 'Shelf', content, className: 'shelf-sheet-wrap' });
  return close;
}

function confirmDelete(host, { shelves, shelf, onDeleted }) {
  const doc = host.ownerDocument;
  let close = () => {};
  const yes = h(doc, 'button', { type: 'button', class: 'btn shelf-delete', text: 'Delete shelf' });
  const no = h(doc, 'button', { type: 'button', class: 'btn', text: 'Cancel' });
  yes.addEventListener('click', () => {
    shelves.update((st, now) => deleteShelf(st, shelf.id, now));
    close();
    onDeleted?.();
  });
  no.addEventListener('click', () => close());
  const content = h(doc, 'div', { class: 'shelf-sheet shelf-confirm' }, [
    h(doc, 'p', { class: 'shelf-confirm-text', text: `Delete “${shelf.name}”? The items stay in your library and on Books or Articles.` }),
    h(doc, 'div', { class: 'shelf-confirm-actions' }, [no, yes]),
  ]);
  close = openSheet(host, { title: 'Delete shelf?', content, className: 'shelf-sheet-wrap', initialFocus: no });
  return close;
}

/**
 * An item's "⋯" menu (player header, and library tiles when removing is wired): "Add to shelf…",
 * with `onVoices` "Voices…" (ui/voices.js), and with `onRemove` "Remove…" (ui/remove.js).
 * @param {HTMLElement} host
 * @param {{itemId:string, itemTitle:string, shelves:{read:Function, update:Function},
 *   onRemove?: () => void, onVoices?: (() => void)|null}} o
 * @returns {() => void} close
 */
export function openItemMenu(host, { itemId, itemTitle, shelves, onRemove = null, onVoices = null }) {
  const doc = host.ownerDocument;
  const row = (label, fn) => {
    const b = h(doc, 'button', { type: 'button', class: 'shelf-option shelf-action' }, [
      h(doc, 'span', { class: 'shelf-option-name', text: label }),
    ]);
    b.addEventListener('click', fn);
    return h(doc, 'li', { class: 'shelf-li' }, [b]);
  };
  const rows = [row('Add to shelf…', () => openShelfPicker(host, { itemId, itemTitle, shelves }))];
  if (onVoices) rows.push(row('Voices…', () => onVoices()));
  if (onRemove) rows.push(row('Remove…', () => onRemove()));
  const content = h(doc, 'div', { class: 'shelf-sheet' }, [h(doc, 'ul', { class: 'shelf-options', role: 'list' }, rows)]);
  return openSheet(host, { title: itemTitle || 'Item', content, className: 'shelf-sheet-wrap' });
}
