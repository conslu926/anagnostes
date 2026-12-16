// "Voices…" sheet (ARCHITECTURE §2.1, §2.3, §2.4, §2.6; docs/design.md "Voices sheet"): the
// voice versions of one item in Drive, which are downloaded and which is chosen, choosing one to
// play, removing one from this phone or (extra versions) deleting it everywhere, and "Add a
// voice" from the voices the PC offers. Pure helpers first (node --test); the sheets are built on
// openSheet (ui/controls.js). Labels only reach the DOM through textContent.

import { openSheet, h } from './controls.js';
import { formatBytes } from './settings.js';
import { mainVkey, mediaKey, voiceLabel } from '../voices.js';

/**
 * @typedef {{variant:string|null, key:string, label:string, main:boolean, chosen:boolean,
 *   download:'complete'|'downloading'|'partial'|'none'}} VersionRow
 */

/**
 * The versions of an item as rows: the main version first, then the extra ones by label.
 * @param {import('../store.js').StoredItem} main
 * @param {import('../store.js').StoredVersion[]} versions
 * @param {{chosen:string|null, offered?:import('../voices.js').OfferedVoice[]|null,
 *   downloading?:(key:string) => boolean, playable?:Set<string>}} o
 *   `playable`: media keys with some audio stored (part 1)
 * @returns {VersionRow[]}
 */
export function versionRows(main, versions, { chosen, offered = null, downloading = () => false, playable = new Set() }) {
  const row = (rec, variant) => {
    const key = mediaKey(main.id, variant);
    let download = 'none';
    if (rec.complete) download = 'complete';
    else if (downloading(key)) download = 'downloading';
    else if (playable.has(key)) download = 'partial';
    return { variant, key, label: voiceLabel(rec.manifest, offered), main: !variant, chosen: (chosen ?? null) === variant, download };
  };
  const extra = (versions ?? [])
    .filter((v) => v?.manifest && v.variant && v.variant !== mainVkey(main.manifest))
    .map((v) => row(v, v.variant))
    .sort((a, b) => a.label.localeCompare(b.label) || a.variant.localeCompare(b.variant));
  return [row(main, null), ...extra];
}

/** The muted line under a version: "Main voice · Downloaded" etc. */
export function versionNote(row) {
  const dl = { complete: 'Downloaded', downloading: 'Downloading…', partial: 'Partly downloaded', none: 'Not downloaded' }[row.download];
  return [row.main ? 'Main voice' : null, dl].filter(Boolean).join(' · ');
}

/** "Waiting for the PC" / "The PC is making it · chapter 3 of 12". */
export function pendingNote(p) {
  if (p.state !== 'converting') return 'Waiting for the PC';
  if (p.part && p.partsTotal > 1) return `The PC is making it · chapter ${p.part} of ${p.partsTotal}`;
  return 'The PC is making it';
}

/** Why a version cannot be deleted everywhere now, or null. */
export function versionDeleteBlocked(status, id, variant) {
  const c = status?.state === 'converting' ? status.current : null;
  if (c?.item === id && (c.variant ?? null) === variant) return 'The PC is making this voice now. Delete it once it has finished.';
  const name = `${id}.reconvert.json`;
  if ((status?.queue ?? []).some((q) => String(q?.inbox ?? '').trim().endsWith(name))) {
    return 'A re-read of this item is waiting for the PC. Delete it once that has finished.';
  }
  return null;
}

export const VERSION_CONFIRM_TEXT =
  'This deletes this voice from Google Drive and from every device, and it can’t be undone. The item stays in its other voices; to hear this voice again, add it again (the PC makes it anew).';

// ---- view -----------------------------------------------------------------------------------

const CHECK = '<svg class="voice-check" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 12.5l4.2 4.2L19 7"/></svg>';
const MORE =
  '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false"><circle cx="5.5" cy="12" r="1.6" class="fill"/><circle cx="12" cy="12" r="1.6" class="fill"/><circle cx="18.5" cy="12" r="1.6" class="fill"/></svg>';

/**
 * The Voices sheet of one item.
 * @param {HTMLElement} host  #sheet-host
 * @param {{title:string, rows:VersionRow[],
 *   offered:(import('../voices.js').OfferedVoice & {vkey:string})[],
 *   pending:{vkey:string, label:string, state:string, part:number|null, partsTotal:number|null}[],
 *   addBlocked?:string|null,
 *   onChoose:(row:VersionRow) => void,
 *   onMenu:(row:VersionRow) => void,
 *   onAdd:(voice:{engine:string, voice:string, label:string, vkey:string}) => Promise<{ok:boolean, message?:string}>}} o
 *   `onAdd` is called synchronously in the tap (it may open Google's sign-in).
 * @returns {() => void} close
 */
export function openVoicesSheet(host, { title, rows, offered, pending, addBlocked = null, onChoose, onMenu, onAdd }) {
  const doc = host.ownerDocument;
  let close = () => {};
  const message = h(doc, 'p', { class: 'voice-message', role: 'alert' });

  const versionItems = rows.map((r) => {
    const choose = h(
      doc,
      'button',
      {
        type: 'button',
        class: `voice-option${r.chosen ? ' is-chosen' : ''}`,
        'aria-pressed': String(r.chosen),
        'aria-label': `${r.label}. ${versionNote(r)}${r.chosen ? '. Chosen' : ''}`,
      },
      [
        h(doc, 'span', { class: 'voice-text', 'aria-hidden': 'true' }, [
          h(doc, 'span', { class: 'voice-label', text: r.label }),
          h(doc, 'span', { class: 'voice-note', text: versionNote(r) }),
        ]),
      ],
    );
    if (r.chosen) choose.append(h(doc, 'span', { class: 'voice-check-wrap', 'aria-hidden': 'true', html: CHECK }));
    choose.addEventListener('click', () => {
      close();
      onChoose(r);
    });
    const more = h(doc, 'button', {
      type: 'button',
      class: 'icon-btn voice-more',
      'aria-label': `More for ${r.label}`,
      'aria-haspopup': 'dialog',
      html: MORE,
    });
    more.addEventListener('click', () => onMenu(r));
    return h(doc, 'li', { class: 'voice-li' }, [choose, more]);
  });

  const pendingItems = pending.map((p) =>
    h(doc, 'li', { class: 'voice-li voice-pending' }, [
      h(doc, 'span', { class: 'voice-text' }, [
        h(doc, 'span', { class: 'voice-label', text: p.label || p.vkey }),
        h(doc, 'span', { class: 'voice-note', text: pendingNote(p) }),
      ]),
    ]),
  );

  const addItems = offered.map((v) => {
    const b = h(doc, 'button', { type: 'button', class: 'voice-option voice-add', 'aria-label': `Add ${v.label}` }, [
      h(doc, 'span', { class: 'voice-text', 'aria-hidden': 'true' }, [
        h(doc, 'span', { class: 'voice-label', text: v.label }),
        h(doc, 'span', { class: 'voice-note', text: v.engine === 'expressive' ? 'Expressive' : 'Simple' }),
      ]),
    ]);
    b.disabled = Boolean(addBlocked);
    b.addEventListener('click', () => {
      let run;
      try {
        run = Promise.resolve(onAdd(v)); // synchronous in the tap
      } catch (e) {
        run = Promise.reject(e);
      }
      for (const o of content.querySelectorAll('.voice-add')) o.disabled = true;
      message.textContent = '';
      run.then(
        (r) => {
          if (r?.ok) {
            close();
            return;
          }
          message.textContent = r?.message || 'Could not ask the PC. Try again.';
          for (const o of content.querySelectorAll('.voice-add')) o.disabled = Boolean(addBlocked);
        },
        () => {
          message.textContent = 'Could not ask the PC. Try again.';
          for (const o of content.querySelectorAll('.voice-add')) o.disabled = Boolean(addBlocked);
        },
      );
    });
    return h(doc, 'li', { class: 'voice-li' }, [b]);
  });

  const addSection = [h(doc, 'h3', { class: 'voice-heading', id: 'voice-h-add', text: 'Add a voice' })];
  if (addBlocked) addSection.push(h(doc, 'p', { class: 'voice-hint', text: addBlocked }));
  if (addItems.length) addSection.push(h(doc, 'ul', { class: 'voice-list', role: 'list', 'aria-labelledby': 'voice-h-add' }, addItems));
  else if (!addBlocked) addSection.push(h(doc, 'p', { class: 'voice-hint', text: 'Every voice the PC offers for this language is here already.' }));
  if (addItems.length) addSection.push(h(doc, 'p', { class: 'voice-hint', text: 'The PC converts the item again in that voice; this one stays as it is.' }));

  const content = h(doc, 'div', { class: 'voice-sheet' }, [
    h(doc, 'p', { class: 'voice-item-title', text: title }),
    h(doc, 'ul', { class: 'voice-list', role: 'list', 'aria-label': 'Voices of this item' }, [...versionItems, ...pendingItems]),
    message,
    h(doc, 'section', { class: 'voice-add-section', 'aria-labelledby': 'voice-h-add' }, addSection),
  ]);
  close = openSheet(host, { title: 'Voices', content, className: 'voice-sheet-wrap' });
  return close;
}

/**
 * What can be done with one version: play it, remove its downloads from this phone, delete it
 * everywhere (extra versions only, after a confirm).
 * @param {HTMLElement} host
 * @param {{row:VersionRow, getBytes:() => Promise<number>, deleteBlocked?:string|null,
 *   unsupported?:string|null, onChoose:() => void, onRemoveLocal:() => Promise<void>,
 *   onDeleteEverywhere:() => Promise<{ok:boolean, message?:string}>, onBack:() => void}} o
 * @returns {() => void} close
 */
export function openVersionMenu(host, { row, getBytes, deleteBlocked = null, unsupported = null, onChoose, onRemoveLocal, onDeleteEverywhere, onBack }) {
  const doc = host.ownerDocument;
  let close = () => {};
  const option = (label, note, cls = '') => {
    const noteEl = h(doc, 'span', { class: 'remove-note', text: note });
    const button = h(doc, 'button', { type: 'button', class: `remove-option ${cls}`.trim() }, [
      h(doc, 'span', { class: 'remove-label', text: label }),
      noteEl,
    ]);
    return { li: h(doc, 'li', { class: 'remove-li' }, [button]), button, note: noteEl };
  };
  const message = h(doc, 'p', { class: 'remove-message', role: 'alert' });
  const items = [];
  if (!row.chosen) {
    const play = option('Play in this voice', row.download === 'complete' ? 'Picks up where you are.' : 'Downloads it, then picks up where you are.');
    play.button.addEventListener('click', () => {
      close();
      onChoose();
    });
    items.push(play.li);
  }
  const local = option('Remove from this phone', 'Checking…');
  local.button.disabled = true;
  Promise.resolve()
    .then(() => getBytes())
    .then(
      (n) => {
        local.note.textContent = n > 0 ? `Frees ${formatBytes(n)}. It stays in Drive and downloads again when you play it.` : 'Nothing of it is downloaded on this phone.';
        local.button.disabled = !(n > 0);
      },
      () => {
        local.note.textContent = 'It stays in Drive and downloads again when you play it.';
        local.button.disabled = false;
      },
    );
  local.button.addEventListener('click', () => {
    local.button.disabled = true;
    Promise.resolve()
      .then(() => onRemoveLocal())
      .then(
        () => {
          close();
          onBack();
        },
        () => {
          message.textContent = 'Could not remove the downloads. Try again.';
          local.button.disabled = false;
        },
      );
  });
  items.push(local.li);
  if (!row.main) {
    const reason = unsupported || deleteBlocked;
    const everywhere = option('Delete everywhere…', reason || 'This voice, from Google Drive and every device.', 'remove-everywhere is-danger');
    everywhere.button.disabled = Boolean(reason);
    everywhere.button.addEventListener('click', () => {
      if (reason) return;
      close();
      openVersionDeleteConfirm(host, { label: row.label, onDeleteEverywhere, onCancel: onBack });
    });
    items.push(everywhere.li);
  } else {
    items.push(
      h(doc, 'li', { class: 'remove-li' }, [
        h(doc, 'p', { class: 'remove-note voice-main-note', text: 'The main voice goes only with the whole item (Remove… in the item menu).' }),
      ]),
    );
  }
  const content = h(doc, 'div', { class: 'remove-sheet' }, [h(doc, 'ul', { class: 'remove-options', role: 'list' }, items), message]);
  close = openSheet(host, { title: row.label, content, className: 'remove-sheet-wrap' });
  return close;
}

/** The confirm step of deleting one voice everywhere. */
export function openVersionDeleteConfirm(host, { label, onDeleteEverywhere, onCancel }) {
  const doc = host.ownerDocument;
  let close = () => {};
  const yes = h(doc, 'button', { type: 'button', class: 'btn remove-confirm-yes', text: 'Delete everywhere' });
  const no = h(doc, 'button', { type: 'button', class: 'btn', text: 'Cancel' });
  const message = h(doc, 'p', { class: 'remove-message', role: 'alert' });
  yes.addEventListener('click', () => {
    let run;
    try {
      run = Promise.resolve(onDeleteEverywhere()); // synchronous in the tap (sign-in)
    } catch (e) {
      run = Promise.reject(e);
    }
    yes.disabled = true;
    no.disabled = true;
    yes.textContent = 'Deleting…';
    message.textContent = '';
    const failed = (text) => {
      message.textContent = text;
      yes.disabled = false;
      no.disabled = false;
      yes.textContent = 'Delete everywhere';
    };
    run.then(
      (r) => (r?.ok ? close() : failed(r?.message || 'Could not delete it. Nothing was removed.')),
      () => failed('Could not delete it. Nothing was removed.'),
    );
  });
  no.addEventListener('click', () => {
    close();
    onCancel?.();
  });
  const content = h(doc, 'div', { class: 'remove-sheet remove-confirm' }, [
    h(doc, 'p', { class: 'remove-item-title', text: label }),
    h(doc, 'p', { class: 'remove-confirm-text', text: VERSION_CONFIRM_TEXT }),
    message,
    h(doc, 'div', { class: 'remove-confirm-actions' }, [no, yes]),
  ]);
  close = openSheet(host, { title: 'Delete this voice?', content, className: 'remove-sheet-wrap', initialFocus: no });
  return close;
}
