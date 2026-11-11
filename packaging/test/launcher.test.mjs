// Unit tests for the parts of the launcher that the Windows build machine cannot exercise
// (it has a Western code page). Run with: node --test packaging/test
import assert from 'node:assert/strict';
import test from 'node:test';

import { isRepresentableInCodePage, parseEnvText } from '../launcher/launcher.mjs';

test('ASCII paths are fine in every code page', () => {
  for (const codePage of [437, 866, 1251, 1252, 932, 65001, null]) {
    assert.equal(isRepresentableInCodePage('C:\\BookOrbit\\My Books (2)', codePage), true);
  }
});

test('Cyrillic folder names work on a Russian Windows only', () => {
  const folder = 'D:\\Программы\\Книги Ёё';
  assert.equal(isRepresentableInCodePage(folder, 1251), true);
  assert.equal(isRepresentableInCodePage(folder, 1252), false);
  assert.equal(isRepresentableInCodePage(folder, 1250), false);
  assert.equal(isRepresentableInCodePage(folder, 65001), true);
});

test('Western accented letters work on a Western Windows only', () => {
  const folder = 'C:\\Users\\Åsa Öberg\\Böcker é';
  assert.equal(isRepresentableInCodePage(folder, 1252), true);
  assert.equal(isRepresentableInCodePage(folder, 1251), false);
});

test('East Asian code pages are multi-byte', () => {
  assert.equal(isRepresentableInCodePage('C:\\図書館', 932), true);
  assert.equal(isRepresentableInCodePage('C:\\图书馆', 936), true);
  assert.equal(isRepresentableInCodePage('C:\\Книги', 936), true); // GBK has Cyrillic
  assert.equal(isRepresentableInCodePage('C:\\Bücher', 932), false);
});

test('an unknown code page cannot be judged', () => {
  assert.equal(isRepresentableInCodePage('C:\\Книги', 12345), null);
});

test('config.env parsing', () => {
  const values = parseEnvText(
    ['# comment', '; another', '', 'PORT=3001', ' HOST = 0.0.0.0 ', 'LIBRARY_BROWSE_ROOT=D:\\Мои книги\\', 'APP_URL="http://192.168.1.10:3001"', "TZ='Europe/Moscow'", 'EMPTY=', 'not a setting', '1BAD=x', 'A=b=c'].join('\r\n'),
  );
  assert.equal(values.get('PORT'), '3001');
  assert.equal(values.get('HOST'), '0.0.0.0');
  assert.equal(values.get('LIBRARY_BROWSE_ROOT'), 'D:\\Мои книги\\');
  assert.equal(values.get('APP_URL'), 'http://192.168.1.10:3001');
  assert.equal(values.get('TZ'), 'Europe/Moscow');
  assert.equal(values.get('EMPTY'), '');
  assert.equal(values.get('A'), 'b=c');
  assert.equal(values.has('1BAD'), false);
  assert.equal(values.size, 7);
});
