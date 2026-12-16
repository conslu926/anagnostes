import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rereadLabel, rereadNote, formProblem, openPronunciationSheet, SAY_HINT } from '../js/ui/pronounce.js';
import { wordAt } from '../js/ui/reader.js';
import { emptyPronunciations, setPronunciation, findPronunciation } from '../js/pronunciations.js';
import { langMark, NO_PRONUNCIATIONS } from '../js/ui/settings.js';
import { FakeDocument } from './fakedom.js';

function sheetDoc() {
  const doc = new FakeDocument();
  doc.defaultView = { setTimeout, clearTimeout, matchMedia: () => ({ matches: true }) };
  doc.listeners = {};
  doc.addEventListener = (t, f) => (doc.listeners[t] ??= new Set()).add(f);
  doc.removeEventListener = (t, f) => doc.listeners[t]?.delete(f);
  doc.body = doc.createElement('body');
  return doc;
}

function api(initial = emptyPronunciations()) {
  const a = {
    state: initial,
    updates: 0,
    read: () => a.state,
    update(fn) {
      const next = fn(a.state, new Date('2026-12-08T12:00:00Z'));
      if (next !== a.state) a.updates++;
      a.state = next;
    },
  };
  return a;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const inputs = (host) => host.all((n) => n.tagName === 'INPUT');
const submit = (host) => host.all('pron-form')[0].emit('submit', { preventDefault() {} });

test('wordAt: the word around the caret, punctuation trimmed, French elision dropped', () => {
  assert.equal(wordAt('A game of Quidditch.', 12), 'Quidditch');
  assert.equal(wordAt('A game of Quidditch.', 19), 'Quidditch', 'a caret right after the word');
  assert.equal(wordAt('A game of Quidditch.', 1), 'A');
  assert.equal(wordAt('Hello,  world', 7), '');
  assert.equal(wordAt('a well-known name', 5), 'well-known');
  assert.equal(wordAt("don't", 2), "don't");
  assert.equal(wordAt("'quoted'", 3), 'quoted');
  assert.equal(wordAt('Dans l’abbaye de Pléiade', 8, 'fr'), 'abbaye');
  assert.equal(wordAt('Dans l’abbaye', 8, 'en'), 'l’abbaye');
  assert.equal(wordAt('Pléiade', 3), 'Pléiade');
  assert.equal(wordAt('', 0), '');
  assert.equal(wordAt('word', 99), 'word');
  assert.equal(wordAt('word', NaN), 'word');
});

test('rereadLabel, rereadNote, formProblem', () => {
  assert.equal(rereadLabel(3), 'Re-read 3 chapters with this fix');
  assert.equal(rereadLabel(1), 'Re-read 1 chapter with this fix');
  assert.equal(rereadLabel(2, true), 'Re-read 2 chapters without the fix');
  assert.match(rereadNote({ parts: [], scanned: 4, total: 4 }), /applies to future conversions/);
  assert.match(rereadNote({ parts: [], scanned: 2, total: 4 }), /downloaded chapters/);
  assert.match(rereadNote({ parts: [2], scanned: 4, total: 4 }), /estimate/);
  assert.equal(formProblem('Mustang', 'mustang'), '');
  assert.match(formProblem('', 'x'), /written/);
  assert.match(formProblem('x'.repeat(61), 'x'), /under 61/);
  assert.match(formProblem('x', ' '), /sound/);
  assert.match(formProblem('x', 'y'.repeat(201)), /under 201/);
  assert.equal(langMark('fr'), 'FR');
  assert.match(NO_PRONUNCIATIONS, /long-press a word/);
});

test('sheet: prefilled with the word and the language; Save writes the entry and offers the re-read', async () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  const p = api();
  let rereads = 0;
  let counted = null;
  openPronunciationSheet(host, {
    written: 'Quidditch',
    lang: 'fr',
    pronunciations: p,
    countChapters: (w) => {
      counted = w;
      return { parts: [2, 5], scanned: 6, total: 6 };
    },
    onReread: () => {
      rereads++;
      return Promise.resolve({ ok: true });
    },
  });
  assert.equal(host.all('sheet-title')[0].textContent, 'Fix pronunciation');
  const [written, say] = inputs(host);
  assert.equal(written.value, 'Quidditch');
  assert.ok(!say.value, 'nothing to say yet');
  assert.equal(host.all('pron-hint')[0].textContent, SAY_HINT);
  assert.deepEqual(host.all('pron-lang').map((b) => [b.attrs['data-lang'], b.attrs['aria-pressed']]), [['en', 'false'], ['fr', 'true']]);
  assert.equal(host.all('pron-save')[0].disabled, true, 'nothing to say yet');
  say.value = ' kwi ditch ';
  say.emit('input');
  assert.equal(host.all('pron-save')[0].disabled, false);
  submit(host);
  assert.deepEqual(findPronunciation(p.state, 'fr', 'quidditch'), {
    key: 'fr:Quidditch',
    lang: 'fr',
    written: 'Quidditch',
    say: 'kwi ditch',
    updated: '2026-12-08T12:00:00.000Z',
  });
  assert.equal(counted, 'Quidditch');
  assert.equal(host.all('pron-result')[0].textContent, '“Quidditch” will be read as “kwi ditch”.');
  const reread = host.all('pron-reread')[0];
  assert.equal(reread.textContent, 'Re-read 2 chapters with this fix');
  reread.click();
  assert.equal(rereads, 1, 'called in the tap');
  await tick();
  assert.equal(host.all('sheet').length, 0, 'closed after the request went out');
});

test('sheet: no chapter has it -> the fix applies to future conversions, no re-read button', () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  openPronunciationSheet(host, {
    written: 'Zebra',
    pronunciations: api(),
    countChapters: () => ({ parts: [], scanned: 3, total: 3 }),
    onReread: () => Promise.resolve({ ok: true }),
  });
  inputs(host)[1].value = 'zeb ra';
  submit(host);
  assert.equal(host.all('pron-reread').length, 0);
  assert.match(host.all('pron-note').map((n) => n.textContent).join(' '), /future conversions/);
});

test('sheet: a converting item says why it cannot be re-read yet', () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  openPronunciationSheet(host, {
    written: 'Zebra',
    pronunciations: api(),
    countChapters: () => ({ parts: [1], scanned: 1, total: 1 }),
    rereadBlocked: 'The PC is still converting this item.',
    onReread: () => Promise.resolve({ ok: true }),
  });
  inputs(host)[1].value = 'zeb ra';
  submit(host);
  assert.equal(host.all('pron-reread').length, 0);
  assert.match(host.all('pron-note')[0].textContent, /still converting/);
});

test('sheet: an existing fix shows prefilled (any capitals) with Delete; Delete tombstones it', () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  const p = api(setPronunciation(emptyPronunciations(), 'en', 'Mustang', 'mus tang', new Date('2026-12-08T10:00:00Z')).state);
  let done = 0;
  openPronunciationSheet(host, { written: 'MUSTANG', lang: 'en', pronunciations: p, onDone: () => done++ });
  assert.equal(inputs(host)[1].value, 'mus tang');
  const del = host.all('pron-delete')[0];
  assert.equal(del.hidden, false);
  assert.equal(host.all('pron-save')[0].textContent, 'Save changes');
  del.click();
  assert.equal(findPronunciation(p.state, 'en', 'Mustang'), null);
  assert.equal(p.state.entries['en:Mustang'].deleted, true);
  assert.equal(host.all('pron-result')[0].textContent, 'The fix for “MUSTANG” is deleted.');
  host.all('pron-done')[0].click();
  assert.equal(done, 1);
});

test('sheet: switching the language looks the fix up again; a new word shows no Delete', () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  const p = api(setPronunciation(emptyPronunciations(), 'fr', 'Pléiade', 'play ad', new Date('2026-12-08T10:00:00Z')).state);
  openPronunciationSheet(host, { written: 'Pléiade', lang: 'en', pronunciations: p });
  assert.equal(host.all('pron-delete')[0].hidden, true);
  host.all('pron-lang').find((b) => b.attrs['data-lang'] === 'fr').click();
  assert.equal(host.all('pron-delete')[0].hidden, false);
  assert.equal(inputs(host)[1].value, 'play ad');
  // Settings has no item: saving just shows the result and Done.
  inputs(host)[1].value = 'plé yad';
  inputs(host)[1].emit('input');
  submit(host);
  assert.equal(host.all('pron-reread').length, 0);
  assert.equal(findPronunciation(p.state, 'fr', 'pléiade').say, 'plé yad');
});
