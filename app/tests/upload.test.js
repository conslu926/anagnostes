import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inboxName, urlFileName, urlShortcut, parseHttpUrl, mimeFor, inboxDisplayName, stripInboxTags, parseInboxTags, MAX_BASE_NAME } from '../js/source.js';
import {
  ACCEPT,
  uploadOptions,
  checkFile,
  uploadInput,
  submitUpload,
  uploadErrorMessage,
  percent,
  successMessage,
  withTimeout,
  SIGN_IN_TIMEOUT,
} from '../js/ui/upload.js';

test('inboxName builds the §2.3 prefixes', () => {
  assert.equal(inboxName('Le Phare.epub', { language: 'fr' }), '[fr] Le Phare.epub');
  assert.equal(inboxName('A.pdf', { language: 'en', engine: 'simple' }), '[en][simple] A.pdf');
  assert.equal(inboxName('A.pdf', { engine: 'expressive' }), '[expressive] A.pdf');
  assert.equal(inboxName('A.pdf', { engine: 'expressive', voice: 'me' }), '[expressive:me] A.pdf');
  assert.equal(inboxName('A.pdf', { engine: 'expressive:me' }), '[expressive:me] A.pdf');
  assert.equal(inboxName('A.pdf', { dialogue: false }), '[nodialogue] A.pdf');
  assert.equal(inboxName('A.pdf', { dialogue: true }), 'A.pdf', 'dialogue on is the default: no tag');
  assert.equal(
    inboxName('A.epub', { language: 'fr', engine: 'expressive', voice: 'me', dialogue: false }),
    '[fr][expressive:me][nodialogue] A.epub',
  );
  assert.equal(inboxName('A.pdf', {}), 'A.pdf');
  assert.equal(inboxName('A.pdf', { language: 'auto', engine: null }), 'A.pdf');
  assert.equal(inboxName('A.pdf', { engine: 'expressive', voice: 'm]e[' }), '[expressive:me] A.pdf', 'voice cannot break the tag');
  assert.equal(inboxName('a/b:c?.txt'), 'a_b_c_.txt', 'Windows-unsafe characters');
});

test('stripInboxTags / inboxDisplayName undo the prefixes for display', () => {
  assert.equal(stripInboxTags('[fr][expressive:me][nodialogue] A.epub'), 'A.epub');
  assert.equal(stripInboxTags('[FR] [Simple] A.epub'), 'A.epub', 'case-insensitive, spaces allowed');
  assert.equal(stripInboxTags('Notes [draft].txt'), 'Notes [draft].txt');
  assert.equal(stripInboxTags('[draft] Notes.txt'), '[draft] Notes.txt', 'unknown tag: kept');
  assert.equal(stripInboxTags('[fr][draft][simple] x.txt'), '[draft][simple] x.txt', 'stops at the first unknown tag');
  assert.equal(inboxDisplayName('abc-12345678.reconvert.json'), 'abc-12345678 (new voice)');
});

test('urlFileName: host + path, sanitised, at most 60 characters', () => {
  assert.equal(urlFileName('https://www.example.com/blog/a-post.html?x=1#y'), 'example.com-blog-a-post.url');
  assert.equal(urlFileName('https://example.com/'), 'example.com.url');
  assert.equal(urlFileName('https://fr.wikipedia.org/wiki/Saint-%C3%89tienne'), 'fr.wikipedia.org-wiki-Saint-Etienne.url');
  const long = urlFileName(`https://example.com/${'segment/'.repeat(20)}`);
  assert.ok(long.length <= 64, long);
  assert.match(long, /^example\.com-segment-.*[^-.]\.url$/);
  assert.equal(urlFileName('not a url'), 'link.url');
});

test('urlShortcut is a Windows Internet Shortcut', () => {
  assert.equal(urlShortcut('https://a.b/c'), '[InternetShortcut]\r\nURL=https://a.b/c\r\n');
});

test('parseHttpUrl accepts http(s) links only', () => {
  assert.equal(parseHttpUrl(' https://example.com/a '), 'https://example.com/a');
  assert.equal(parseHttpUrl('example.com/a'), 'https://example.com/a');
  assert.equal(parseHttpUrl('http://example.com'), 'http://example.com/');
  assert.equal(parseHttpUrl('javascript:alert(1)'), null);
  assert.equal(parseHttpUrl('ftp://example.com/x'), null);
  assert.equal(parseHttpUrl('hello world'), null);
  assert.equal(parseHttpUrl('localhost'), null);
  assert.equal(parseHttpUrl(''), null);
});

test('mimeFor', () => {
  assert.equal(mimeFor('a.EPUB'), 'application/epub+zip');
  assert.equal(mimeFor('a.md'), 'text/markdown');
  assert.equal(mimeFor('a'), 'application/octet-stream');
});

test('uploadOptions maps the form choices', () => {
  assert.deepEqual(uploadOptions({}), { language: null, engine: null, voice: null, dialogue: true });
  assert.deepEqual(uploadOptions({ language: 'fr', voice: 'simple' }), { language: 'fr', engine: 'simple', voice: null, dialogue: true });
  assert.deepEqual(uploadOptions({ language: 'en', voice: 'expressive:me', dialogue: false }), {
    language: 'en',
    engine: 'expressive',
    voice: 'me',
    dialogue: false,
  });
  // And through to the Inbox name.
  assert.equal(inboxName('B.epub', uploadOptions({ voice: 'expressive:me', dialogue: false })), '[expressive:me][nodialogue] B.epub');
});

test('checkFile / uploadInput', () => {
  assert.equal(ACCEPT, '.epub,.pdf,.html,.htm,.txt,.md');
  assert.equal(checkFile({ name: 'a.epub', size: 3 }), null);
  assert.equal(checkFile({ name: 'a.HTM', size: 3 }), null);
  assert.match(checkFile({ name: 'a.docx', size: 3 }), /EPUB, PDF/);
  assert.match(checkFile({ name: 'a.txt', size: 0 }), /empty/);
  const file = { name: 'a.pdf', size: 1 };
  assert.deepEqual(uploadInput({ file, url: 'https://x.y' }), { input: file }, 'a file wins');
  assert.deepEqual(uploadInput({ url: 'x.org/p' }), { input: 'https://x.org/p' });
  assert.match(uploadInput({}).error, /Choose a file/);
  assert.match(uploadInput({ url: 'nope' }).error, /web link/);
});

test('submitUpload validates, uploads and words the result', async () => {
  const calls = [];
  const okSource = {
    upload: async (input, opts) => {
      calls.push({ input, opts });
      return { id: 'f1', name: '[fr] A.epub', displayName: 'A.epub' };
    },
  };
  const file = { name: 'A.epub', size: 10 };
  const r = await submitUpload(okSource, { file, choices: { language: 'fr' } });
  assert.equal(r.ok, true);
  assert.equal(r.message, successMessage('A.epub'));
  assert.equal(calls[0].input, file);
  assert.equal(calls[0].opts.language, 'fr');

  const bad = await submitUpload(okSource, { url: 'nope' });
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 1, 'nothing uploaded');

  const warn = console.warn;
  console.warn = () => {};
  try {
    const authFail = await submitUpload({ upload: async () => Promise.reject(Object.assign(new Error('x'), { auth: true })) }, { file });
    assert.deepEqual([authFail.ok, authFail.auth], [false, true]);
    assert.match(authFail.error, /Sign in/);
    const noLayout = await submitUpload({ upload: async () => Promise.reject(Object.assign(new Error('x'), { code: 'no-layout' })) }, { file });
    assert.match(noLayout.error, /PC worker/);
  } finally {
    console.warn = warn;
  }
});

test('uploadErrorMessage and percent', () => {
  assert.match(uploadErrorMessage({ code: 'network' }), /No connection/);
  assert.equal(uploadErrorMessage(new Error('Drive: quota')), 'Drive: quota');
  assert.equal(percent(5, 10), 50);
  assert.equal(percent(5, 0), 0);
  assert.equal(percent(20, 10), 100);
});

test('parseInboxTags reads tags like the worker', () => {
  assert.deepEqual(parseInboxTags('[fr][Expressive:Me][nodialogue] A.epub'), {
    language: 'fr',
    engine: 'expressive',
    voice: 'Me',
    dialogue: false,
    rest: 'A.epub',
  });
  assert.deepEqual(parseInboxTags('A.epub'), { language: null, engine: null, voice: null, dialogue: true, rest: 'A.epub' });
});

test('inboxName replaces tags already on the name and keeps unchosen ones', () => {
  assert.equal(inboxName('[en] Notes.pdf', { language: 'fr' }), '[fr] Notes.pdf');
  assert.equal(inboxName('[fr] Notes.pdf', {}), '[fr] Notes.pdf', 'Auto keeps the tag already on the name');
  assert.equal(inboxName('[expressive:bob] A.pdf', { engine: 'simple' }), '[simple] A.pdf');
  assert.equal(inboxName('[simple] A.pdf', { engine: 'expressive', voice: 'me' }), '[expressive:me] A.pdf');
  assert.equal(inboxName('[nodialogue] A.pdf', { dialogue: true }), 'A.pdf', 'the toggle is explicit');
  assert.equal(inboxName('[nodialogue] A.pdf', {}), '[nodialogue] A.pdf');
  assert.equal(inboxName('[draft] A.txt', { engine: 'simple' }), '[simple] [draft] A.txt', 'unknown tags stay in the name');
});

test('inboxName caps the base name and keeps the extension', () => {
  const name = inboxName(`${'x'.repeat(300)}.epub`, { language: 'fr' });
  const base = name.slice('[fr] '.length);
  assert.equal(base.length, MAX_BASE_NAME);
  assert.ok(base.endsWith('.epub'));
});

test('withTimeout: the answer, or the fallback when it is late or fails', async () => {
  assert.equal(await withTimeout(Promise.resolve('tok'), 50, 'late'), 'tok');
  assert.equal(await withTimeout(new Promise(() => {}), 10, 'late'), 'late');
  assert.equal(await withTimeout(Promise.reject(new Error('x')), 50, 'late'), 'late');
  assert.match(SIGN_IN_TIMEOUT, /tap Upload again/);
});
