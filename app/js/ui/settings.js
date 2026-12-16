// Settings sheet (SPEC §5, ARCHITECTURE §1 ui/settings.js): Google account, storage used on this
// device, bookmarks (§2.8: a summary and the list of all of them), pronunciation fixes (§2.7),
// theme, app version. Pure helpers first (node --test); DOM
// only inside createSettings.

import { openSheet, h } from './controls.js';
import { APP_VERSION } from '../config.js';
import { listPronunciations } from '../pronunciations.js';
import { openPronunciationSheet } from './pronounce.js';
import { bookmarksSummary } from './bookmarks.js';

const THEME_KEY = 'anagnostes.theme';

export const THEMES = [
  { value: 'auto', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** 1234567 -> "1.2 MB"; 52428800 -> "50 MB"; 2147483648 -> "2.1 GB" (decimal units, as iOS shows). */
export function formatBytes(n) {
  const b = Number.isFinite(n) && n > 0 ? n : 0;
  const mb = b / 1e6;
  if (mb < 10) return `${mb.toFixed(1)} MB`;
  if (mb < 1000) return `${Math.round(mb)} MB`;
  const gb = mb / 1000;
  return `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB`;
}

/** "12 MB of 2.1 GB used", or a note when the browser does not say. */
export function storageLine(estimate) {
  if (!estimate || !Number.isFinite(estimate.usage)) return 'This browser does not report storage use.';
  if (!(estimate.quota > 0)) return `${formatBytes(estimate.usage)} used`;
  return `${formatBytes(estimate.usage)} of ${formatBytes(estimate.quota)} used`;
}

/** "No items downloaded" / "1 item downloaded" / "3 items downloaded". */
export function itemCountLine(n) {
  if (!(n > 0)) return 'No items downloaded';
  return `${n} item${n === 1 ? '' : 's'} downloaded`;
}

/** @returns {'auto'|'light'|'dark'} */
export function readTheme(storage) {
  try {
    const v = storage?.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

/** Auto removes the override, so the system setting applies. */
export function writeTheme(storage, theme) {
  try {
    if (theme === 'light' || theme === 'dark') storage?.setItem(THEME_KEY, theme);
    else storage?.removeItem(THEME_KEY);
  } catch {
    /* storage blocked: the theme still applies until reload */
  }
}

/**
 * Account text and which buttons show.
 * @param {{signedIn:boolean, email:string|null}|null} status  null: Drive not configured
 * @returns {{text:string, signIn:boolean, signOut:boolean}}
 */
export function accountView(status) {
  if (!status) return { text: 'Using the local test library; Google Drive is not set up.', signIn: false, signOut: false };
  if (status.signedIn) return { text: status.email ? `Signed in as ${status.email}` : 'Signed in', signIn: false, signOut: true };
  if (status.email) return { text: `${status.email}: sign in again to sync`, signIn: true, signOut: true };
  return { text: 'Not signed in', signIn: true, signOut: false };
}

/** Message after an interactive sign-in gave no token. */
export function signInFailure(reason) {
  switch (reason) {
    case 'not-ready':
      return 'Google sign-in is loading. Tap Sign in again.';
    case 'load-failed':
      return 'Could not reach Google. Check the connection.';
    case 'popup-blocked':
      return 'The sign-in window could not open. Allow pop-ups for this site.';
    case 'scope-denied':
      return 'Anagnostes needs access to its own Drive files to sync. Sign in again and allow it.';
    case 'popup-closed':
    case 'signed-out':
      return '';
    default:
      return 'Sign-in did not complete.';
  }
}

export const NO_PRONUNCIATIONS = 'No fixes yet. Pause, then long-press a word in the text to fix how it is read.';

/** "EN" / "FR": the small language mark on a pronunciation row. */
export function langMark(lang) {
  return String(lang ?? '').toUpperCase();
}

/** Shown only with Google Drive: the local test library has no Drive copy to fall back on. */
export const CLEANUP_NOTE = 'Items finished more than 7 days ago are removed from this device; they stay in Drive.';

// ---- view -----------------------------------------------------------------------------------

/**
 * @param {HTMLButtonElement} button  #btn-settings
 * @param {HTMLElement} host  #sheet-host
 * @param {{store: import('../store.js').Store,
 *   auth: null|{status: () => {signedIn:boolean, email:string|null, reason?:string|null},
 *     getAccessToken: (o:{interactive:boolean}) => Promise<string|null>, signOut: () => void,
 *     onAuthChange: (fn: Function) => () => void},
 *   applyTheme: () => void, storage?: Storage, version?: string,
 *   pronunciations?: {read: () => import('../pronunciations.js').PronunciationsFile,
 *     update: (fn: Function) => void},
 *   bookmarks?: {summary: () => Promise<{count:number, items:number}>, open: () => void}|null}} deps
 *   `auth` is null when the app uses the local test library. `pronunciations` (main.js keeps,
 *   stores and syncs them) adds the Pronunciations list: tap a row to edit or delete it.
 *   `bookmarks` adds the Bookmarks section: a count and "Show bookmarks" (the list by item).
 * @returns {{open(): void, close(): void, destroy(): void}}
 */
export function createSettings(
  button,
  host,
  { store, auth, applyTheme, storage = safeLocalStorage(), version = APP_VERSION, pronunciations = null, bookmarks = null },
) {
  const doc = button.ownerDocument;
  const ac = new AbortController();
  let closeSheet = null;
  let offAuth = null;
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');

  const section = (title, children) => {
    const id = `settings-h-${title.toLowerCase().replace(/\W+/g, '-')}`;
    return h(doc, 'section', { class: 'settings-section', 'aria-labelledby': id }, [
      h(doc, 'h3', { class: 'settings-heading', id, text: title }),
      ...children,
    ]);
  };

  const open = () => {
    if (closeSheet) return;

    // -- account
    const accountText = h(doc, 'p', { class: 'settings-text settings-account' });
    const accountMsg = h(doc, 'p', { class: 'settings-note', role: 'status' });
    const signInBtn = h(doc, 'button', { type: 'button', class: 'btn btn-primary', text: 'Sign in' });
    const signOutBtn = h(doc, 'button', { type: 'button', class: 'btn', text: 'Sign out' });
    const renderAccount = () => {
      const v = accountView(auth ? auth.status() : null);
      accountText.textContent = v.text;
      signInBtn.hidden = !v.signIn;
      signOutBtn.hidden = !v.signOut;
    };
    signInBtn.addEventListener('click', () => {
      accountMsg.textContent = '';
      // Synchronous inside the tap: the Google popup only opens here on iOS.
      auth.getAccessToken({ interactive: true }).then((token) => {
        if (!token) accountMsg.textContent = signInFailure(auth.status().reason);
        renderAccount();
      });
    });
    signOutBtn.addEventListener('click', () => {
      auth.signOut();
      accountMsg.textContent = 'Signed out. Downloaded items stay on this device.';
      renderAccount();
    });
    renderAccount();
    if (auth) offAuth = auth.onAuthChange(renderAccount);

    // -- storage
    const usage = h(doc, 'p', { class: 'settings-text', text: 'Checking…' });
    const count = h(doc, 'p', { class: 'settings-note' });
    Promise.all([store.estimate(), store.listItems()])
      .then(([est, items]) => {
        usage.textContent = storageLine(est);
        count.textContent = itemCountLine(items.filter((it) => it.complete).length);
      })
      .catch(() => {
        usage.textContent = 'Storage use is not available.';
      });

    // -- theme
    const current = readTheme(storage);
    const themeRow = h(doc, 'div', { class: 'settings-seg', role: 'group', 'aria-labelledby': 'settings-h-theme' });
    const themeBtns = THEMES.map((t) => {
      const b = h(doc, 'button', {
        type: 'button',
        class: 'chip settings-theme',
        'aria-pressed': String(t.value === current),
        'data-value': t.value,
        text: t.label,
      });
      b.addEventListener('click', () => {
        writeTheme(storage, t.value);
        for (const other of themeBtns) other.setAttribute('aria-pressed', String(other === b));
        applyTheme?.();
      });
      return b;
    });
    themeRow.append(...themeBtns);

    // -- pronunciations
    let pronSection = null;
    if (pronunciations) {
      // Editing opens its own sheet (one at a time); Settings comes back after Save, Delete or Done.
      const edit = (p) => {
        openPronunciationSheet(host, {
          written: p?.written ?? '',
          lang: p?.lang ?? 'en',
          pronunciations,
          onDone: () => open(),
        });
      };
      const fixes = listPronunciations(pronunciations.read());
      const list = h(
        doc,
        'ul',
        { class: 'settings-pron-list', role: 'list' },
        fixes.map((p) => {
          const b = h(doc, 'button', { type: 'button', class: 'settings-pron', 'aria-label': `Edit the fix for ${p.written}` }, [
            h(doc, 'span', { class: 'settings-pron-written', text: p.written }),
            h(doc, 'span', { class: 'settings-pron-say', text: p.say }),
            h(doc, 'span', { class: 'settings-pron-lang', text: langMark(p.lang) }),
          ]);
          b.addEventListener('click', () => edit(p));
          return h(doc, 'li', { class: 'settings-pron-li' }, [b]);
        }),
      );
      const add = h(doc, 'button', { type: 'button', class: 'btn', text: 'Add a fix' });
      add.addEventListener('click', () => edit(null));
      pronSection = section('Pronunciations', [
        fixes.length ? list : h(doc, 'p', { class: 'settings-note', text: NO_PRONUNCIATIONS }),
        h(doc, 'div', { class: 'settings-actions' }, [add]),
      ]);
    }

    // -- bookmarks
    let bmSection = null;
    if (bookmarks) {
      const line = h(doc, 'p', { class: 'settings-note', text: 'Checking…' });
      const show = h(doc, 'button', { type: 'button', class: 'btn', text: 'Show bookmarks' });
      show.addEventListener('click', () => bookmarks.open());
      Promise.resolve()
        .then(() => bookmarks.summary())
        .then(
          ({ count, items }) => {
            line.textContent = bookmarksSummary(count, items);
            show.hidden = !(count > 0);
          },
          () => {
            line.textContent = '';
          },
        );
      bmSection = section('Bookmarks', [line, h(doc, 'div', { class: 'settings-actions' }, [show])]);
    }

    const content = h(doc, 'div', { class: 'settings' }, [
      section('Google account', [accountText, h(doc, 'div', { class: 'settings-actions' }, [signInBtn, signOutBtn]), accountMsg]),
      section('Storage', [usage, count, auth ? h(doc, 'p', { class: 'settings-note', text: CLEANUP_NOTE }) : null]),
      bmSection,
      pronSection,
      section('Theme', [themeRow]),
      section('About', [h(doc, 'p', { class: 'settings-text', text: `Anagnostes ${version}` })]),
    ]);

    button.setAttribute('aria-expanded', 'true');
    closeSheet = openSheet(host, {
      title: 'Settings',
      content,
      className: 'sheet-settings',
      onClose: () => {
        closeSheet = null;
        offAuth?.();
        offAuth = null;
        button.setAttribute('aria-expanded', 'false');
      },
    });
  };

  const close = () => closeSheet?.();
  button.addEventListener('click', open, { signal: ac.signal });

  return {
    open,
    close,
    destroy() {
      ac.abort();
      closeSheet?.({ instant: true });
    },
  };
}

function safeLocalStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
