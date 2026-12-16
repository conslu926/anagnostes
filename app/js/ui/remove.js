// "Remove…" sheet (docs/design.md "Remove sheet", ARCHITECTURE §2.4 "Removed items"): remove an
// item's downloads from this device, or delete it everywhere (Drive and every device) after a
// confirm step. The pure helpers at the top have no DOM access (node --test); the sheets are built
// on openSheet (ui/controls.js). Titles and messages only reach the DOM through textContent.

import { openSheet, h } from './controls.js';
import { formatBytes } from './settings.js';

export const CONVERTING_REASON =
  'The PC is still converting this item. You can delete it everywhere once it has finished.';

export const REREAD_WAITING_REASON =
  'A re-read of this item is waiting for the PC. You can delete it everywhere once it has finished.';

/** The PC's queue holds `<id>.reconvert.json` (tag prefixes, if any, allowed). */
export function rereadQueued(status, id) {
  if (!id) return false;
  const name = `${id}.reconvert.json`;
  return (status?.queue ?? []).some((q) => {
    const n = String(q?.inbox ?? '').trim();
    return n === name || (n.endsWith(name) && /[\s\]]$/.test(n.slice(0, -name.length)));
  });
}

/**
 * Why "Delete everywhere" cannot be offered now, or null. Never while the PC is still writing
 * the item (its manifest says converting, or the PC's status says it is working on it), nor
 * while a re-read request for it waits in the PC's queue (deleting would race the PC).
 * @param {import('../formats.js').Manifest|null|undefined} manifest
 * @param {import('../formats.js').WorkerStatus|null} status
 * @param {string} id
 * @returns {string|null}
 */
export function deleteBlockedReason(manifest, status, id) {
  if (manifest?.status === 'converting') return CONVERTING_REASON;
  if (id && status?.current?.item === id) return CONVERTING_REASON;
  if (rereadQueued(status, id)) return REREAD_WAITING_REASON;
  return null;
}

/** Why a re-read cannot be asked for now, or null: only while the PC is writing the item. */
export function rereadBlocked(manifest, status, id) {
  return deleteBlockedReason(manifest, status, id) === CONVERTING_REASON
    ? 'The PC is still converting this item. Re-read it once it has finished.'
    : null;
}

/** What removing the downloads frees: "Frees 48 MB." (nothing stored: a note instead). */
export function freesLine(bytes) {
  if (!(bytes > 0)) return 'Nothing of it is downloaded on this phone.';
  return `Frees ${formatBytes(bytes)}. It stays in your library and downloads again when you open it.`;
}

/** "This phone: 1.2 GB used, 3.4 GB free", or null when the browser does not say. */
export function storageSummary(estimate) {
  if (!estimate || !Number.isFinite(estimate.usage)) return null;
  if (!(estimate.quota > 0)) return `This phone: ${formatBytes(estimate.usage)} used`;
  const free = Math.max(0, estimate.quota - estimate.usage);
  return `This phone: ${formatBytes(estimate.usage)} used, ${formatBytes(free)} free`;
}

/**
 * The message for a failed delete in Drive (a 404 never gets here: it counts as deleted).
 * @param {any} e  DriveError / SourceError
 */
export function deleteErrorMessage(e) {
  if (e?.auth) return 'Sign in to Google to delete it, then try again.';
  if (e?.code === 'unsupported') return e.message;
  if (e?.code === 'no-layout') return 'The Drive folders were not found. Start the PC worker once, then try again.';
  if (e?.status === 403) return 'Google Drive did not allow the delete. Nothing was removed.';
  if (e?.code === 'network' || e?.status === 0 || e?.status === undefined) {
    return 'Google Drive is not reachable. Nothing was removed; try again when you are online.';
  }
  return 'Google Drive could not delete it. Nothing was removed; try again later.';
}

export const CONFIRM_TEXT =
  'This deletes it from Google Drive and from every device, and it can’t be undone. The original file is deleted too, so to listen again you’ll need to add the file again.';

// ---- view -----------------------------------------------------------------------------------

/**
 * One option row: a label and a muted explanation under it.
 * @returns {{li:HTMLLIElement, button:HTMLButtonElement, note:HTMLElement}}
 */
function optionRow(doc, { label, note = '', cls = '' }) {
  const noteEl = h(doc, 'span', { class: 'remove-note', text: note });
  const button = h(doc, 'button', { type: 'button', class: `remove-option ${cls}`.trim() }, [
    h(doc, 'span', { class: 'remove-label', text: label }),
    noteEl,
  ]);
  return { li: h(doc, 'li', { class: 'remove-li' }, [button]), button, note: noteEl };
}

/**
 * The "Remove…" sheet of one item.
 * @param {HTMLElement} host  #sheet-host
 * @param {{title:string,
 *   getBytes: () => Promise<number>, getEstimate: () => Promise<{usage:number, quota:number}|null>,
 *   blocked?: string|null, unsupported?: string|null,
 *   onRemoveDownloads: () => Promise<void>,
 *   onDeleteEverywhere: () => Promise<{ok:boolean, message?:string}>}} o
 *   `blocked`: why "Delete everywhere" is not possible now (converting); `unsupported`: why it is
 *   never possible with this library. `onDeleteEverywhere` is called synchronously in the confirm
 *   tap (it may open Google's sign-in) and resolves with a message when it failed.
 * @returns {() => void} close
 */
export function openRemoveSheet(host, { title, getBytes, getEstimate, blocked = null, unsupported = null, onRemoveDownloads, onDeleteEverywhere }) {
  const doc = host.ownerDocument;
  let close = () => {};
  const local = optionRow(doc, { label: 'Remove downloads from this phone', note: 'Checking…', cls: 'remove-local' });
  local.button.disabled = true;
  const reason = unsupported || blocked;
  const everywhere = optionRow(doc, {
    label: 'Delete everywhere…',
    note: reason || 'From Google Drive and every device.',
    cls: 'remove-everywhere is-danger',
  });
  everywhere.button.disabled = Boolean(reason);
  const storage = h(doc, 'p', { class: 'remove-storage', hidden: true });
  const message = h(doc, 'p', { class: 'remove-message', role: 'alert' });

  let bytes = 0;
  Promise.resolve()
    .then(() => getBytes())
    .then(
      (n) => {
        bytes = n;
        local.note.textContent = freesLine(n);
        local.button.disabled = false;
      },
      () => {
        local.note.textContent = 'It stays in your library and downloads again when you open it.';
        local.button.disabled = false;
      },
    );
  Promise.resolve()
    .then(() => getEstimate())
    .then(
      (est) => {
        const line = storageSummary(est);
        if (line) {
          storage.textContent = line;
          storage.hidden = false;
        }
      },
      () => {},
    );

  local.button.addEventListener('click', () => {
    local.button.disabled = true;
    message.textContent = '';
    Promise.resolve()
      .then(() => onRemoveDownloads(bytes))
      .then(
        () => close(),
        () => {
          message.textContent = 'Could not remove the downloads. Try again.';
          local.button.disabled = false;
        },
      );
  });
  everywhere.button.addEventListener('click', () => {
    if (reason) return;
    close();
    openDeleteConfirm(host, { title, onDeleteEverywhere });
  });

  const content = h(doc, 'div', { class: 'remove-sheet' }, [
    h(doc, 'p', { class: 'remove-item-title', text: title }),
    h(doc, 'ul', { class: 'remove-options', role: 'list' }, [local.li, everywhere.li]),
    message,
    storage,
  ]);
  close = openSheet(host, { title: 'Remove', content, className: 'remove-sheet-wrap' });
  return close;
}

/**
 * The confirm step of "Delete everywhere".
 * @param {HTMLElement} host
 * @param {{title:string, onDeleteEverywhere: () => Promise<{ok:boolean, message?:string}>}} o
 * @returns {() => void} close
 */
export function openDeleteConfirm(host, { title, onDeleteEverywhere }) {
  const doc = host.ownerDocument;
  let close = () => {};
  const yes = h(doc, 'button', { type: 'button', class: 'btn remove-confirm-yes', text: 'Delete everywhere' });
  const no = h(doc, 'button', { type: 'button', class: 'btn', text: 'Cancel' });
  const message = h(doc, 'p', { class: 'remove-message', role: 'alert' });
  yes.addEventListener('click', () => {
    // Synchronous in the tap: the handler may open Google's sign-in popup (iOS needs the gesture).
    let run;
    try {
      run = Promise.resolve(onDeleteEverywhere());
    } catch (e) {
      run = Promise.reject(e);
    }
    yes.disabled = true;
    no.disabled = true;
    yes.textContent = 'Deleting…';
    message.textContent = '';
    run.then(
      (r) => {
        if (r?.ok) {
          close();
          return;
        }
        message.textContent = r?.message || 'Could not delete it. Nothing was removed.';
        yes.disabled = false;
        no.disabled = false;
        yes.textContent = 'Delete everywhere';
      },
      () => {
        message.textContent = 'Could not delete it. Nothing was removed.';
        yes.disabled = false;
        no.disabled = false;
        yes.textContent = 'Delete everywhere';
      },
    );
  });
  no.addEventListener('click', () => close());
  const content = h(doc, 'div', { class: 'remove-sheet remove-confirm' }, [
    h(doc, 'p', { class: 'remove-item-title', text: title }),
    h(doc, 'p', { class: 'remove-confirm-text', text: CONFIRM_TEXT }),
    message,
    h(doc, 'div', { class: 'remove-confirm-actions' }, [no, yes]),
  ]);
  close = openSheet(host, { title: 'Delete everywhere?', content, className: 'remove-sheet-wrap', initialFocus: no });
  return close;
}
