import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  deleteBlockedReason,
  rereadBlocked,
  rereadQueued,
  REREAD_WAITING_REASON,
  freesLine,
  storageSummary,
  deleteErrorMessage,
  openRemoveSheet,
  CONVERTING_REASON,
  CONFIRM_TEXT,
} from '../js/ui/remove.js';
import { openItemMenu } from '../js/ui/shelves.js';
import { emptyShelves } from '../js/shelves.js';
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

const tick = () => new Promise((r) => setTimeout(r, 0));

test('deleteBlockedReason: never while the PC is writing the item', () => {
  const status = (item) => ({ state: 'converting', current: { item } });
  assert.equal(deleteBlockedReason({ status: 'complete' }, null, 'a'), null);
  assert.equal(deleteBlockedReason({ status: 'converting' }, null, 'a'), CONVERTING_REASON);
  assert.equal(deleteBlockedReason({ status: 'complete' }, status('a'), 'a'), CONVERTING_REASON, 'a reconversion in progress');
  assert.equal(deleteBlockedReason({ status: 'complete' }, status('b'), 'a'), null);
  assert.equal(deleteBlockedReason(null, { state: 'idle', current: null }, 'a'), null);
});

test('deleteBlockedReason: not while a re-read request for the item waits in the PC queue', () => {
  const queued = (...inbox) => ({ state: 'converting', current: { item: 'other-00000000' }, queue: inbox.map((n) => ({ inbox: n, kind: 'book' })) });
  const id = 'book-12345678';
  assert.equal(deleteBlockedReason({ status: 'complete' }, queued('Short.txt', `${id}.reconvert.json`), id), REREAD_WAITING_REASON);
  assert.equal(rereadQueued(queued(`[expressive] ${id}.reconvert.json`), id), true, 'tag prefixes allowed');
  assert.equal(rereadQueued(queued(`xbook-12345678.reconvert.json`), id), false, 'another id that ends the same');
  assert.equal(rereadQueued(queued(`${id}.epub`), id), false, 'the original, not a re-read');
  assert.equal(rereadQueued(queued(), id), false);
  assert.equal(rereadQueued({ state: 'idle' }, id), false, 'no queue field');
  assert.equal(deleteBlockedReason({ status: 'complete' }, queued('other-00000000.reconvert.json'), id), null);
  // A queued re-read does not block asking again (the request file is updated in place); converting does.
  assert.equal(rereadBlocked({ status: 'complete' }, queued(`${id}.reconvert.json`), id), null);
  assert.match(rereadBlocked({ status: 'converting' }, null, id), /still converting/);
});

test('freesLine and storageSummary', () => {
  assert.equal(freesLine(0), 'Nothing of it is downloaded on this phone.');
  assert.match(freesLine(48_000_000), /^Frees 48 MB\. /);
  assert.equal(storageSummary(null), null);
  assert.equal(storageSummary({ usage: 12e6, quota: 0 }), 'This phone: 12 MB used');
  assert.equal(storageSummary({ usage: 1.2e9, quota: 4.6e9 }), 'This phone: 1.2 GB used, 3.4 GB free');
});

test('deleteErrorMessage: sign-in, 403, network and the rest', () => {
  assert.match(deleteErrorMessage({ auth: true, status: 401 }), /Sign in/);
  assert.match(deleteErrorMessage({ status: 403 }), /did not allow/);
  assert.match(deleteErrorMessage({ code: 'network', status: 0 }), /not reachable/);
  assert.match(deleteErrorMessage({ status: 500 }), /could not delete/);
  assert.match(deleteErrorMessage({ code: 'no-layout' }), /Start the PC worker/);
  assert.equal(deleteErrorMessage({ code: 'unsupported', message: 'Needs Drive.' }), 'Needs Drive.');
});

test('openRemoveSheet: shows what it frees and storage; removing downloads closes the sheet', async () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  const calls = [];
  openRemoveSheet(host, {
    title: 'Dark Age',
    getBytes: async () => 5e6,
    getEstimate: async () => ({ usage: 1.2e9, quota: 4.6e9 }),
    onRemoveDownloads: async () => calls.push('local'),
    onDeleteEverywhere: async () => ({ ok: true }),
  });
  await tick();
  assert.equal(host.all('sheet-title')[0].textContent, 'Remove');
  assert.equal(host.all('remove-item-title')[0].textContent, 'Dark Age');
  const local = host.all('remove-local')[0];
  assert.match(local.textContent, /Remove downloads from this phone/);
  assert.match(local.textContent, /Frees 5\.0 MB/);
  assert.equal(host.all('remove-storage')[0].textContent, 'This phone: 1.2 GB used, 3.4 GB free');
  local.click();
  await tick();
  assert.deepEqual(calls, ['local']);
  assert.equal(host.all('sheet').length, 0, 'closed');
});

test('openRemoveSheet: Delete everywhere is not offered while converting, and says why', async () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  let asked = 0;
  openRemoveSheet(host, {
    title: 'Dark Age',
    getBytes: async () => 0,
    getEstimate: async () => null,
    blocked: CONVERTING_REASON,
    onRemoveDownloads: async () => {},
    onDeleteEverywhere: async () => {
      asked++;
      return { ok: true };
    },
  });
  await tick();
  const everywhere = host.all('remove-everywhere')[0];
  assert.equal(everywhere.disabled, true);
  assert.match(everywhere.textContent, /still converting/);
  everywhere.click();
  assert.equal(asked, 0);
  assert.equal(host.all('remove-storage')[0].attrs.hidden, '', 'no estimate: no storage line');
});

test('Delete everywhere: a confirm step that calls the handler in the tap; a failure stays with its message', async () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  const results = [{ ok: false, message: 'Google Drive did not allow the delete. Nothing was removed.' }, { ok: true }];
  let calls = 0;
  let sync = false;
  openRemoveSheet(host, {
    title: 'Dark Age',
    getBytes: async () => 0,
    getEstimate: async () => null,
    onRemoveDownloads: async () => {},
    onDeleteEverywhere: () => {
      calls++;
      sync = true; // reached before any await in the sheet (sign-in needs the tap)
      return Promise.resolve(results.shift());
    },
  });
  host.all('remove-everywhere')[0].click();
  assert.equal(host.all('sheet-title')[0].textContent, 'Delete everywhere?');
  assert.equal(host.all('remove-confirm-text')[0].textContent, CONFIRM_TEXT);
  assert.match(CONFIRM_TEXT, /every device/);
  assert.match(CONFIRM_TEXT, /can’t be undone/);
  assert.match(CONFIRM_TEXT, /original file is deleted too/);
  const yes = host.all('remove-confirm-yes')[0];
  yes.click();
  assert.equal(sync, true);
  assert.equal(yes.disabled, true);
  await tick();
  assert.equal(host.all('remove-message')[0].textContent, 'Google Drive did not allow the delete. Nothing was removed.');
  assert.equal(yes.disabled, false);
  yes.click();
  await tick();
  assert.equal(calls, 2);
  assert.equal(host.all('sheet').length, 0, 'closed after it worked');
});

test('Delete everywhere is unavailable with a read-only library', async () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  openRemoveSheet(host, {
    title: 'X',
    getBytes: async () => 0,
    getEstimate: async () => null,
    unsupported: 'Needs Google Drive: the local test library is read-only.',
    onRemoveDownloads: async () => {},
    onDeleteEverywhere: async () => ({ ok: true }),
  });
  const everywhere = host.all('remove-everywhere')[0];
  assert.equal(everywhere.disabled, true);
  assert.match(everywhere.textContent, /read-only/);
});

test('openItemMenu: "Remove…" only when wired', () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  const shelves = { read: () => emptyShelves(), update() {} };
  openItemMenu(host, { itemId: 'a', itemTitle: 'A', shelves });
  assert.deepEqual(host.all('shelf-option-name').map((n) => n.textContent), ['Add to shelf…']);
  let removed = 0;
  openItemMenu(host, { itemId: 'a', itemTitle: 'A', shelves, onRemove: () => removed++ });
  const names = host.all('shelf-option-name');
  assert.deepEqual(names.map((n) => n.textContent), ['Add to shelf…', 'Remove…']);
  names[1].click();
  assert.equal(removed, 1);
});

test('openItemMenu: "Voices…" only when wired, before "Remove…"', () => {
  const doc = sheetDoc();
  const host = doc.createElement('div');
  const shelves = { read: () => emptyShelves(), update() {} };
  let opened = 0;
  openItemMenu(host, { itemId: 'a', itemTitle: 'A', shelves, onRemove: () => {}, onVoices: () => opened++ });
  const names = host.all('shelf-option-name');
  assert.deepEqual(names.map((n) => n.textContent), ['Add to shelf…', 'Voices…', 'Remove…']);
  names[1].click();
  assert.equal(opened, 1);
});
