// "Fix pronunciation" sheet (ARCHITECTURE §2.7, docs/design.md "Pronunciation sheet"): the written
// form (a word or short phrase), how to say it (a respelling in plain words) and the language.
// Save writes the fix; an existing fix for that written form shows prefilled with Delete. After a
// change made from the player, it offers to re-read the chapters that contain the written form.
// Pure helpers first (node --test); the sheet is built on openSheet (ui/controls.js). Words and
// respellings only reach the DOM through textContent / input values.

import { openSheet, h } from './controls.js';
import {
  LANGS,
  MAX_WRITTEN,
  MAX_SAY,
  cleanWritten,
  cleanSay,
  findPronunciation,
  setPronunciation,
  deletePronunciation,
} from '../pronunciations.js';

export const LANG_LABELS = Object.freeze({ en: 'English', fr: 'French' });
export const SAY_HINT = 'Spell it the way it sounds: kwiditahs';

/** "Re-read 3 chapters with this fix" / "Re-read 1 chapter without the fix". */
export function rereadLabel(n, deleted = false) {
  const what = n === 1 ? '1 chapter' : `${n} chapters`;
  return `Re-read ${what} ${deleted ? 'without the fix' : 'with this fix'}`;
}

/**
 * The note under the re-read button (or instead of it when no chapter has the written form).
 * @param {{parts:number[], scanned:number, total:number}} found  chaptersWith()
 */
export function rereadNote(found) {
  if (!found.parts.length) {
    if (found.scanned < found.total) return 'Not found in the downloaded chapters of this item. The fix applies to future conversions.';
    return 'No chapter of this item has it, so the fix applies to future conversions.';
  }
  return 'An estimate: words in capitals (acronyms) only match exactly when the PC reads.';
}

/** Why Save is not possible yet, or '' when it is. */
export function formProblem(written, say) {
  if (!cleanWritten(written)) {
    return String(written ?? '').trim() ? `Keep the written form under ${MAX_WRITTEN + 1} characters.` : 'Enter the word as it is written.';
  }
  if (!cleanSay(say)) {
    return String(say ?? '').trim() ? `Keep it under ${MAX_SAY + 1} characters.` : 'Enter how it should sound.';
  }
  return '';
}

// ---- view -----------------------------------------------------------------------------------

let fieldSeq = 0;

/**
 * Open the sheet.
 * @param {HTMLElement} host  #sheet-host
 * @param {{written?:string, lang?:'en'|'fr',
 *   pronunciations:{read:() => import('../pronunciations.js').PronunciationsFile,
 *     update:(fn:(s:import('../pronunciations.js').PronunciationsFile, now:Date) => import('../pronunciations.js').PronunciationsFile) => void},
 *   countChapters?: ((written:string) => {parts:number[], scanned:number, total:number}) | null,
 *   rereadBlocked?: string|null,
 *   onReread?: () => Promise<{ok:boolean, message?:string}>,
 *   onDone?: () => void}} o
 *   `countChapters`/`onReread` come from the player (an item is open); Settings leaves them out.
 *   `onReread` is called synchronously in the tap (it may open Google's sign-in).
 *   `onDone` runs after Save, Delete or Done.
 * @returns {() => void} close
 */
export function openPronunciationSheet(
  host,
  { written = '', lang = 'en', pronunciations, countChapters = null, rereadBlocked = null, onReread = null, onDone = null },
) {
  const doc = host.ownerDocument;
  let close = () => {};
  let chosenLang = LANGS.includes(lang) ? lang : 'en';
  const n = ++fieldSeq;

  const writtenInput = h(doc, 'input', {
    id: `pron-written-${n}`,
    class: 'pron-input',
    type: 'text',
    maxlength: String(MAX_WRITTEN),
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    enterkeyhint: 'next',
  });
  writtenInput.value = written;
  const sayInput = h(doc, 'input', {
    id: `pron-say-${n}`,
    class: 'pron-input',
    type: 'text',
    maxlength: String(MAX_SAY),
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    enterkeyhint: 'done',
    'aria-describedby': `pron-hint-${n}`,
  });
  const langBtns = LANGS.map((l) =>
    h(doc, 'button', { type: 'button', class: 'chip pron-lang', 'data-lang': l, 'aria-pressed': String(l === chosenLang), text: LANG_LABELS[l] }),
  );
  const problem = h(doc, 'p', { class: 'pron-problem', role: 'status' });
  const save = h(doc, 'button', { type: 'submit', class: 'btn btn-primary pron-save', text: 'Save' });
  const del = h(doc, 'button', { type: 'button', class: 'btn pron-delete', text: 'Delete', hidden: true });

  let sayTouched = false;
  let existing = null;
  const lookup = () => {
    existing = findPronunciation(pronunciations.read(), chosenLang, writtenInput.value);
    del.hidden = !existing;
    if (existing && !sayTouched) sayInput.value = existing.say;
    save.textContent = existing ? 'Save changes' : 'Save';
  };
  const check = () => {
    const p = formProblem(writtenInput.value, sayInput.value);
    save.disabled = Boolean(p);
    return p;
  };
  writtenInput.addEventListener('input', () => {
    lookup();
    check();
  });
  sayInput.addEventListener('input', () => {
    sayTouched = true;
    check();
  });
  langBtns.forEach((b, k) => {
    b.addEventListener('click', () => {
      chosenLang = LANGS[k];
      for (const o of langBtns) o.setAttribute('aria-pressed', String(o === b));
      lookup();
      check();
    });
  });

  const form = h(doc, 'form', { class: 'pron-form' }, [
    h(doc, 'label', { class: 'pron-label', for: writtenInput.id, text: 'Written' }),
    writtenInput,
    h(doc, 'label', { class: 'pron-label', for: sayInput.id, text: 'Say it as' }),
    sayInput,
    h(doc, 'p', { class: 'pron-hint', id: `pron-hint-${n}`, text: SAY_HINT }),
    h(doc, 'div', { class: 'pron-langs', role: 'group', 'aria-label': 'Language' }, langBtns),
    problem,
    h(doc, 'div', { class: 'pron-actions' }, [del, save]),
  ]);
  const content = h(doc, 'div', { class: 'pron-sheet' }, [form]);

  /** After Save or Delete: what changed, and (from the player) the re-read offer. */
  const showResult = (text, writtenForm, deleted) => {
    const done = h(doc, 'button', { type: 'button', class: 'btn pron-done', text: 'Done' });
    done.addEventListener('click', () => {
      close();
      onDone?.();
    });
    const parts = [h(doc, 'p', { class: 'pron-result', text })];
    const actions = [done];
    if (countChapters) {
      const found = countChapters(writtenForm);
      const message = h(doc, 'p', { class: 'pron-problem', role: 'alert' });
      if (found.parts.length && onReread && !rereadBlocked) {
        const reread = h(doc, 'button', { type: 'button', class: 'btn btn-primary pron-reread', text: rereadLabel(found.parts.length, deleted) });
        reread.addEventListener('click', () => {
          let run;
          try {
            run = Promise.resolve(onReread());
          } catch (e) {
            run = Promise.reject(e);
          }
          reread.disabled = true;
          message.textContent = '';
          run.then(
            (r) => {
              if (r?.ok) {
                close();
                onDone?.();
                return;
              }
              message.textContent = r?.message || 'Could not ask the PC. Try again.';
              reread.disabled = false;
            },
            () => {
              message.textContent = 'Could not ask the PC. Try again.';
              reread.disabled = false;
            },
          );
        });
        actions.push(reread);
      } else if (found.parts.length && rereadBlocked) {
        parts.push(h(doc, 'p', { class: 'pron-note', text: rereadBlocked }));
      }
      parts.push(h(doc, 'p', { class: 'pron-note', text: rereadNote(found) }), message);
    }
    parts.push(h(doc, 'div', { class: 'pron-actions' }, actions));
    content.replaceChildren(...parts);
    (actions[1] ?? done).focus?.();
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const p = check();
    if (p) {
      problem.textContent = p;
      return;
    }
    let saved = null;
    pronunciations.update((st, now) => {
      const made = setPronunciation(st, chosenLang, writtenInput.value, sayInput.value, now);
      saved = made;
      return made ? made.state : st;
    });
    if (!saved) {
      problem.textContent = 'This fix could not be saved.';
      return;
    }
    const w = cleanWritten(writtenInput.value);
    showResult(`“${w}” will be read as “${cleanSay(sayInput.value)}”.`, w, false);
  });
  del.addEventListener('click', () => {
    const w = cleanWritten(writtenInput.value);
    if (!w) return;
    pronunciations.update((st, now) => deletePronunciation(st, chosenLang, w, now));
    showResult(`The fix for “${w}” is deleted.`, w, true);
  });

  lookup();
  check();
  close = openSheet(host, {
    title: 'Fix pronunciation',
    content,
    className: 'pron-sheet-wrap',
    initialFocus: written ? sayInput : writtenInput,
  });
  return close;
}
