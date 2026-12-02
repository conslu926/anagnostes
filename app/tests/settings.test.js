import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBytes, storageLine, itemCountLine, readTheme, writeTheme, accountView, signInFailure } from '../js/ui/settings.js';
import { MemoryStorage } from './helpers.js';

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0.0 MB');
  assert.equal(formatBytes(1_234_567), '1.2 MB');
  assert.equal(formatBytes(52_428_800), '52 MB');
  assert.equal(formatBytes(2_147_483_648), '2.1 GB');
  assert.equal(formatBytes(64e9), '64 GB');
  assert.equal(formatBytes(NaN), '0.0 MB');
});

test('storageLine and itemCountLine', () => {
  assert.equal(storageLine({ usage: 12e6, quota: 2.1e9 }), '12 MB of 2.1 GB used');
  assert.equal(storageLine({ usage: 12e6, quota: 0 }), '12 MB used');
  assert.match(storageLine(null), /does not report/);
  assert.equal(itemCountLine(0), 'No items downloaded');
  assert.equal(itemCountLine(1), '1 item downloaded');
  assert.equal(itemCountLine(3), '3 items downloaded');
});

test('theme is stored in anagnostes.theme; Auto removes it', () => {
  const s = new MemoryStorage();
  assert.equal(readTheme(s), 'auto');
  writeTheme(s, 'dark');
  assert.equal(s.getItem('anagnostes.theme'), 'dark');
  assert.equal(readTheme(s), 'dark');
  writeTheme(s, 'auto');
  assert.equal(s.getItem('anagnostes.theme'), null);
  s.setItem('anagnostes.theme', 'purple');
  assert.equal(readTheme(s), 'auto');
});

test('accountView', () => {
  assert.deepEqual(accountView(null).signIn, false);
  assert.deepEqual(accountView({ signedIn: true, email: 'a@b.c' }), { text: 'Signed in as a@b.c', signIn: false, signOut: true });
  assert.deepEqual(accountView({ signedIn: false, email: 'a@b.c' }), { text: 'a@b.c: sign in again to sync', signIn: true, signOut: true });
  assert.deepEqual(accountView({ signedIn: false, email: null }), { text: 'Not signed in', signIn: true, signOut: false });
});

test('signInFailure', () => {
  assert.match(signInFailure('not-ready'), /again/);
  assert.equal(signInFailure('popup-closed'), '');
  assert.match(signInFailure('weird'), /did not complete/);
});
