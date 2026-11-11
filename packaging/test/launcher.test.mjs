// Unit tests for launcher logic that the end-to-end test does not reach.
// Run with: node --test packaging/test/launcher.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseEnvText } from '../launcher/launcher.mjs';

test('config.env: settings, comments and blank lines', () => {
  const values = parseEnvText(['# comment', '; another comment', '', 'PORT=3001', ' HOST = 0.0.0.0 ', 'EMPTY=', 'A=b=c'].join('\r\n'));
  assert.equal(values.get('PORT'), '3001');
  assert.equal(values.get('HOST'), '0.0.0.0');
  assert.equal(values.get('EMPTY'), '');
  assert.equal(values.get('A'), 'b=c');
  assert.equal(values.size, 4);
});

test('config.env: Windows paths are taken literally', () => {
  const values = parseEnvText('LIBRARY_BROWSE_ROOT=D:\\Мои книги\\\nBOOK_DOCK_PATH=C:\\new\\table');
  assert.equal(values.get('LIBRARY_BROWSE_ROOT'), 'D:\\Мои книги\\');
  assert.equal(values.get('BOOK_DOCK_PATH'), 'C:\\new\\table');
});

test('config.env: surrounding quotes are optional', () => {
  const values = parseEnvText('APP_URL="http://192.168.1.10:3001"\nTZ=\'Europe/Moscow\'\nODD="unbalanced');
  assert.equal(values.get('APP_URL'), 'http://192.168.1.10:3001');
  assert.equal(values.get('TZ'), 'Europe/Moscow');
  assert.equal(values.get('ODD'), '"unbalanced');
});

test('config.env: lines that are not settings are ignored', () => {
  const values = parseEnvText('not a setting\n1BAD=x\n=novalue\nGOOD_1=ok');
  assert.deepEqual([...values.keys()], ['GOOD_1']);
});
