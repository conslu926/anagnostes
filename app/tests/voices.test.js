// Voice versions (ARCHITECTURE §2.1, §2.3, §2.4, §2.6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  vkeyOf,
  mainVkey,
  mediaKey,
  splitMediaKey,
  isVersionKey,
  versionDiff,
  chooseVersion,
  voicesOnOffer,
  voiceLabel,
  pendingVoices,
  pruneRequests,
  voiceRequestDisplay,
} from '../js/voices.js';
import { versionRows, versionNote, pendingNote, versionDeleteBlocked } from '../js/ui/voices.js';

test('vkeyOf: <engine>-<voice>, lowercased, other characters to "_"', () => {
  assert.equal(vkeyOf('simple', 'af_heart'), 'simple-af_heart');
  assert.equal(vkeyOf('expressive', 'Me Reading.wav'), 'expressive-me_reading_wav');
  assert.equal(vkeyOf('Simple', 'Élodie'), 'simple-_lodie');
  assert.equal(mainVkey({ engine: 'simple', voice: 'ff_siwis' }), 'simple-ff_siwis');
  assert.equal(mainVkey(null), '');
});

test('media keys: the id for the main version, <id>~<vkey> for others', () => {
  assert.equal(mediaKey('book-1', null), 'book-1');
  assert.equal(mediaKey('book-1', ''), 'book-1');
  assert.equal(mediaKey('book-1', 'simple-am_adam'), 'book-1~simple-am_adam');
  assert.deepEqual(splitMediaKey('book-1~simple-am_adam'), { id: 'book-1', variant: 'simple-am_adam' });
  assert.deepEqual(splitMediaKey('book-1'), { id: 'book-1', variant: null });
  assert.equal(isVersionKey('book-1~x'), true);
  assert.equal(isVersionKey('book-1'), false);
});

test('versionDiff: new and changed fetched, same unchanged, unlisted dropped; no listing drops nothing', () => {
  const stored = [
    { variant: 'simple-a', manifestUpdated: 't1' },
    { variant: 'simple-b', manifestUpdated: 't1' },
    { variant: 'simple-c', manifestUpdated: 't1' },
  ];
  const listed = [
    { variant: 'simple-a', manifestUpdated: 't1' },
    { variant: 'simple-b', manifestUpdated: 't2' },
    { variant: 'simple-d', manifestUpdated: 't1' },
    { variant: 'simple-d', manifestUpdated: 't1' }, // listed twice: once
    { variant: 'Bad Key', manifestUpdated: 't1' },
  ];
  assert.deepEqual(versionDiff(stored, listed), { fetch: ['simple-b', 'simple-d'], unchanged: ['simple-a'], drop: ['simple-c'] });
  assert.deepEqual(versionDiff(stored, null), { fetch: [], unchanged: [], drop: [] });
  assert.deepEqual(versionDiff(stored, []).drop, ['simple-a', 'simple-b', 'simple-c']);
  assert.deepEqual(versionDiff([{ variant: 'simple-a', manifestUpdated: 't1' }], [{ variant: 'simple-a' }]).fetch, ['simple-a']);
});

test('chooseVersion: the entry variant when present here, else the main version', () => {
  assert.equal(chooseVersion({ variant: 'simple-b' }, ['simple-b'], 'simple-a'), 'simple-b');
  assert.equal(chooseVersion({ variant: 'simple-b' }, [], 'simple-a'), null, 'not on this device: main');
  assert.equal(chooseVersion({ variant: 'simple-a' }, ['simple-a'], 'simple-a'), null, 'the main key is main');
  assert.equal(chooseVersion({}, ['simple-b'], 'simple-a'), null);
  assert.equal(chooseVersion(undefined, ['simple-b']), null);
});

test('voicesOnOffer: fits the language, not present, not pending, known engines only', () => {
  const voices = [
    { engine: 'simple', voice: 'af_heart', label: 'Heart', languages: ['en-US'] },
    { engine: 'simple', voice: 'ff_siwis', label: 'Siwis', languages: ['fr'] },
    { engine: 'expressive', voice: 'me', label: 'My voice', languages: null },
    { engine: 'expressive', voice: 'other', label: 'Other', languages: [] },
    { engine: 'loud', voice: 'x', label: 'X', languages: null },
    { engine: 'simple', voice: 'am_adam', label: 'Adam', languages: ['en'] },
  ];
  const got = voicesOnOffer(voices, { language: 'en', present: ['simple-af_heart'], pending: ['expressive-other'] });
  assert.deepEqual(got.map((v) => v.vkey), ['expressive-me', 'simple-am_adam']);
  assert.deepEqual(voicesOnOffer(voices, { language: 'fr', present: [] }).map((v) => v.vkey), ['simple-ff_siwis', 'expressive-me', 'expressive-other']);
  assert.deepEqual(voicesOnOffer(null, { language: 'en', present: [] }), []);
});

test('voiceLabel: the PC label, else the voice name', () => {
  const voices = [{ engine: 'simple', voice: 'af_heart', label: 'Heart (US)', languages: null }];
  assert.equal(voiceLabel({ engine: 'simple', voice: 'af_heart' }, voices), 'Heart (US)');
  assert.equal(voiceLabel({ engine: 'simple', voice: 'am_adam' }, voices), 'Am_adam');
  assert.equal(voiceLabel({ engine: 'expressive', voice: '' }, null), 'Expressive voice');
});

test('pendingVoices: converting now, waiting while listed or fresh, gone once present', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const old = '2026-12-01T10:00:00Z';
  const fresh = '2026-12-01T11:58:00Z';
  const status = { state: 'converting', current: { item: 'b-1', variant: 'simple-x', part: 2, partsTotal: 5 }, queue: [] };
  const reqs = [
    { vkey: 'simple-x', label: 'X', at: old },
    { vkey: 'simple-y', label: 'Y', at: fresh },
    { vkey: 'simple-z', label: 'Z', at: old },
  ];
  assert.deepEqual(pendingVoices(status, 'b-1', reqs, { present: [], now }), [
    { vkey: 'simple-x', label: 'X', state: 'converting', part: 2, partsTotal: 5 },
    { vkey: 'simple-y', label: 'Y', state: 'waiting', part: null, partsTotal: null },
  ]);
  const queued = { state: 'idle', current: null, queue: [{ inbox: 'b-1.voice.json' }] };
  assert.deepEqual(pendingVoices(queued, 'b-1', reqs, { present: ['simple-y'], now }).map((p) => p.vkey), ['simple-x', 'simple-z']);
  assert.deepEqual(pendingVoices(null, 'b-1', reqs, { present: [], inbox: [voiceRequestDisplay('b-1')], now }).length, 3);
  assert.deepEqual(pruneRequests({ 'b-1': reqs, 'b-2': [] }, () => ['simple-y']), { 'b-1': [reqs[1]] });
});

test('versionRows and notes: main first, the chosen one marked, download states', () => {
  const main = { id: 'b-1', complete: true, manifest: { engine: 'simple', voice: 'af_heart' } };
  const versions = [
    { id: 'b-1~simple-zed', variant: 'simple-zed', complete: false, manifest: { engine: 'simple', voice: 'zed' } },
    { id: 'b-1~expressive-me', variant: 'expressive-me', complete: false, manifest: { engine: 'expressive', voice: 'me' } },
    { id: 'b-1~simple-af_heart', variant: 'simple-af_heart', complete: true, manifest: { engine: 'simple', voice: 'af_heart' } },
  ];
  const rows = versionRows(main, versions, {
    chosen: 'expressive-me',
    offered: [{ engine: 'expressive', voice: 'me', label: 'My voice', languages: null }],
    downloading: (k) => k === 'b-1~simple-zed',
    playable: new Set(['b-1~expressive-me']),
  });
  assert.deepEqual(
    rows.map((r) => [r.key, r.label, r.chosen, r.download]),
    [
      ['b-1', 'Af_heart', false, 'complete'],
      ['b-1~expressive-me', 'My voice', true, 'partial'],
      ['b-1~simple-zed', 'Zed', false, 'downloading'],
    ],
  );
  assert.equal(versionNote(rows[0]), 'Main voice · Downloaded');
  assert.equal(versionNote(rows[2]), 'Downloading…');
  assert.equal(pendingNote({ state: 'waiting' }), 'Waiting for the PC');
  assert.equal(pendingNote({ state: 'converting', part: 3, partsTotal: 12 }), 'The PC is making it · chapter 3 of 12');
});

test('versionDeleteBlocked: while the PC makes that voice or a re-read waits', () => {
  const making = { state: 'converting', current: { item: 'b-1', variant: 'simple-x' }, queue: [] };
  assert.match(versionDeleteBlocked(making, 'b-1', 'simple-x'), /making this voice/);
  assert.equal(versionDeleteBlocked(making, 'b-1', 'simple-y'), null);
  assert.match(versionDeleteBlocked({ state: 'idle', queue: [{ inbox: 'b-1.reconvert.json' }] }, 'b-1', 'simple-y'), /re-read/);
  assert.equal(versionDeleteBlocked(null, 'b-1', 'simple-y'), null);
});
