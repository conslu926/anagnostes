// "Add" sheet (SPEC §5 Upload from phone, ARCHITECTURE §2.3): choose a file or paste a link,
// pick language and voice, upload into Drive Inbox for the PC. The helpers at the top are pure
// (node --test); the DOM is only touched inside createUpload.

import { openSheet, h } from './controls.js';
import { parseHttpUrl } from '../source.js';

/** File types the worker converts (ARCHITECTURE §3.2). */
export const ACCEPT = '.epub,.pdf,.html,.htm,.txt,.md';
const EXTENSIONS = new Set(ACCEPT.split(',').map((e) => e.slice(1)));

export const LANGUAGES = [
  { value: 'auto', label: 'Auto' },
  { value: 'en', label: 'English' },
  { value: 'fr', label: 'French' },
];

export const VOICES = [
  { value: 'auto', label: 'Auto' },
  { value: 'simple', label: 'Simple' },
  { value: 'expressive:me', label: 'My voice' },
];

/**
 * Form choices -> upload options for source.upload (and so the Inbox name tags).
 * @param {{language?:string, voice?:string, dialogue?:boolean}} c
 * @returns {{language:'en'|'fr'|null, engine:'simple'|'expressive'|null, voice:string|null, dialogue:boolean}}
 */
export function uploadOptions({ language = 'auto', voice = 'auto', dialogue = true } = {}) {
  const lang = language === 'en' || language === 'fr' ? language : null;
  let engine = null;
  let v = null;
  if (voice === 'simple') engine = 'simple';
  else if (voice === 'expressive') engine = 'expressive';
  else if (typeof voice === 'string' && voice.startsWith('expressive:')) {
    engine = 'expressive';
    v = voice.slice('expressive:'.length) || null;
  }
  return { language: lang, engine, voice: v, dialogue: dialogue !== false };
}

/** @returns {string|null} why this file cannot be converted, or null */
export function checkFile(file) {
  if (!file) return 'Choose a file or paste a link.';
  const ext = String(file.name ?? '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (!ext || !EXTENSIONS.has(ext)) return 'The PC can convert EPUB, PDF, HTML, TXT and Markdown files.';
  if (file.size === 0) return 'That file is empty.';
  return null;
}

/**
 * What to upload: the chosen file wins over the link field.
 * @param {{file?: File|null, url?: string}} o
 * @returns {{input: File|string}|{error: string}}
 */
export function uploadInput({ file = null, url = '' } = {}) {
  if (file) {
    const error = checkFile(file);
    return error ? { error } : { input: file };
  }
  if (!String(url).trim()) return { error: 'Choose a file or paste a link.' };
  const href = parseHttpUrl(url);
  return href ? { input: href } : { error: 'That does not look like a web link (http or https).' };
}

/** Toast text after an upload. */
export function successMessage(displayName) {
  return `Sent “${displayName}” to your PC. It shows under Waiting for PC until it is converted.`;
}

/** A short, human message for an upload failure. */
export function uploadErrorMessage(e) {
  if (e?.auth) return 'Sign in to Google to upload, then tap Upload again.';
  if (e?.code === 'no-layout') return 'Start the PC worker once to create the Drive folders.';
  if (e?.code === 'network' || e?.name === 'TypeError') return 'No connection to Google Drive. Try again when online.';
  if (e?.code === 'upload-expired') return 'The upload took too long and expired. Try again.';
  return e?.message || 'The upload failed. Try again.';
}

/** "0%".."100%" for the progress label. */
export function percent(loaded, total) {
  if (!(total > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
}

/**
 * Validate and upload. Pure apart from the source call, so tests use a fake source.
 * @param {{upload: Function}} source
 * @param {{file?: File|null, url?: string, choices?: object, onProgress?: Function}} o
 * @returns {Promise<{ok: true, message: string, result: object}|{ok: false, error: string, auth?: boolean}>}
 */
export async function submitUpload(source, { file = null, url = '', choices = {}, onProgress } = {}) {
  const what = uploadInput({ file, url });
  if ('error' in what) return { ok: false, error: what.error };
  try {
    const result = await source.upload(what.input, { ...uploadOptions(choices), onProgress });
    return { ok: true, message: successMessage(result.displayName ?? result.name ?? ''), result };
  } catch (e) {
    console.warn('upload failed', e?.message ?? e);
    return { ok: false, error: uploadErrorMessage(e), auth: Boolean(e?.auth) };
  }
}

/** How long the Upload button waits for Google sign-in before giving the form back. */
export const AUTHORIZE_TIMEOUT_MS = 60_000;
export const SIGN_IN_TIMEOUT = 'Sign-in did not finish; tap Upload again.';

/**
 * `promise`, or `fallback` if it has not settled after `ms`. A rejection also gives `fallback`.
 * In a home-screen app Google may never call back when its popup is closed, so a wait on
 * sign-in must end on its own.
 * @template T, F
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {F} fallback
 * @returns {Promise<T|F>}
 */
export function withTimeout(promise, ms, fallback) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

// ---- view -----------------------------------------------------------------------------------

let formSeq = 0;

/**
 * The Add button opens the upload sheet.
 * @param {HTMLButtonElement} button  #btn-add
 * @param {HTMLElement} host  #sheet-host
 * @param {{source: {upload: Function}, onUploaded?: (r:{message:string, name:string}) => void,
 *   authorize?: () => Promise<unknown>}} deps
 *   `authorize` (optional) is called synchronously inside the Upload tap, before anything else,
 *   so a Google sign-in popup may open there (iOS rule); it resolves falsy when not signed in.
 *   Without an answer after `authorizeTimeoutMs` the form is usable again.
 * @returns {{open(): void, close(): void, destroy(): void}}
 */
export function createUpload(button, host, { source, onUploaded, authorize, authorizeTimeoutMs = AUTHORIZE_TIMEOUT_MS }) {
  const doc = button.ownerDocument;
  const ac = new AbortController();
  let closeSheet = null;
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');

  const radioGroup = (legend, name, options, checked) => {
    const fs = h(doc, 'fieldset', { class: 'upload-group' }, [h(doc, 'legend', { class: 'upload-legend', text: legend })]);
    const row = h(doc, 'div', { class: 'upload-seg' });
    for (const o of options) {
      const input = h(doc, 'input', { type: 'radio', name, value: o.value, class: 'upload-seg-input' });
      input.checked = o.value === checked;
      row.append(h(doc, 'label', { class: 'upload-seg-option' }, [input, h(doc, 'span', { class: 'upload-seg-label', text: o.label })]));
    }
    fs.append(row);
    return fs;
  };

  const open = () => {
    if (closeSheet) return;
    const n = ++formSeq;
    const fileInput = h(doc, 'input', { type: 'file', accept: ACCEPT, class: 'upload-file-input visually-hidden' });
    const fileName = h(doc, 'p', { class: 'upload-file-name', text: 'No file chosen' });
    const urlId = `upload-url-${n}`;
    const urlInput = h(doc, 'input', {
      type: 'url',
      id: urlId,
      class: 'upload-url',
      inputmode: 'url',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      placeholder: 'https://…',
    });
    const dialogue = h(doc, 'input', { type: 'checkbox', class: 'upload-toggle-input' });
    dialogue.checked = true;
    const error = h(doc, 'p', { class: 'upload-error', role: 'alert' });
    error.hidden = true;
    const progress = h(doc, 'progress', { class: 'upload-progress', max: '100', value: '0' });
    progress.hidden = true;
    const submit = h(doc, 'button', { type: 'submit', class: 'btn btn-primary upload-submit', text: 'Upload' });

    const form = h(doc, 'form', { class: 'upload-form', novalidate: true }, [
      h(doc, 'div', { class: 'upload-source' }, [
        h(doc, 'label', { class: 'btn upload-choose' }, [fileInput, h(doc, 'span', { text: 'Choose a file' })]),
        fileName,
        h(doc, 'p', { class: 'upload-hint', text: 'EPUB, PDF, HTML, TXT or Markdown' }),
        h(doc, 'label', { class: 'upload-label', for: urlId, text: 'Or paste a link' }),
        urlInput,
      ]),
      radioGroup('Language', `upload-lang-${n}`, LANGUAGES, 'auto'),
      radioGroup('Voice', `upload-voice-${n}`, VOICES, 'auto'),
      h(doc, 'label', { class: 'upload-toggle' }, [dialogue, h(doc, 'span', { text: 'Separate voice for dialogue' })]),
      error,
      progress,
      submit,
    ]);

    let busy = false;
    const showError = (msg) => {
      error.textContent = msg ?? '';
      error.hidden = !msg;
    };
    const setBusy = (on) => {
      busy = on;
      submit.disabled = on;
      submit.textContent = on ? 'Uploading…' : 'Upload';
      progress.hidden = !on;
      if (on) progress.value = 0;
    };

    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0] ?? null;
      fileName.textContent = f ? f.name : 'No file chosen';
      if (f) urlInput.value = '';
      showError(f ? (checkFile(f) ?? '') : '');
    });
    urlInput.addEventListener('input', () => {
      // Typing a link replaces a chosen file, so it is always clear which one goes.
      if (urlInput.value && fileInput.files?.length) {
        fileInput.value = '';
        fileName.textContent = 'No file chosen';
      }
      showError('');
    });

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (busy) return;
      const file = fileInput.files?.[0] ?? null;
      const url = urlInput.value;
      const check = uploadInput({ file, url });
      if ('error' in check) {
        showError(check.error);
        return;
      }
      const choices = {
        language: form.querySelector(`input[name="upload-lang-${n}"]:checked`)?.value,
        voice: form.querySelector(`input[name="upload-voice-${n}"]:checked`)?.value,
        dialogue: dialogue.checked,
      };
      showError('');
      // Called before anything is awaited: a sign-in popup may only open inside this tap.
      const TIMED_OUT = Symbol('timeout');
      let authorized;
      try {
        authorized = authorize ? withTimeout(authorize(), authorizeTimeoutMs, TIMED_OUT) : Promise.resolve(true);
      } catch {
        authorized = Promise.resolve(false);
      }
      setBusy(true);
      authorized
        .then((ok) => {
          if (ok === TIMED_OUT) return { ok: false, error: SIGN_IN_TIMEOUT };
          if (!ok) return { ok: false, error: 'Sign in to Google to upload, then tap Upload again.' };
          return submitUpload(source, {
            file,
            url,
            choices,
            onProgress: ({ loaded, total }) => {
              progress.value = percent(loaded, total);
            },
          });
        })
        .then((r) => {
          setBusy(false);
          if (!r.ok) {
            showError(r.error);
            return;
          }
          close();
          onUploaded?.({ message: r.message, name: r.result?.displayName ?? '' });
        });
    });

    button.setAttribute('aria-expanded', 'true');
    closeSheet = openSheet(host, {
      title: 'Add to library',
      content: form,
      className: 'sheet-upload',
      onClose: () => {
        closeSheet = null;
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
