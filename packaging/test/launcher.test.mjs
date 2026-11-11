// Unit tests for launcher and documentation logic that can run without Windows.
// Run with: node --test packaging/test/launcher.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createDriveLinks, defaultBrowseRoot, parseEnvText, removeDriveLinks } from '../launcher/launcher.mjs';
import { renderNotices, renderReadme } from '../lib/docs.mjs';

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

test('defaultBrowseRoot: uses data/drives on Windows and filesystem root elsewhere', () => {
  const appRoot = path.resolve('portable-root');
  assert.equal(defaultBrowseRoot(appRoot, 'win32'), path.join(appRoot, 'data', 'drives'));
  assert.equal(defaultBrowseRoot(appRoot, 'linux'), path.parse(appRoot).root);
});

test('drive links: links drives and Books, refreshes stale links, and removes links safely on stop', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-drives-test-'));
  try {
    const driveC = path.join(scratch, 'fake-C');
    const driveE = path.join(scratch, 'fake-E');
    const booksDir = path.join(scratch, 'app', 'books');
    const linksRoot = path.join(scratch, 'app', 'data', 'drives');
    fs.mkdirSync(path.join(driveC, 'Users'), { recursive: true });
    fs.mkdirSync(path.join(driveE, 'Книги'), { recursive: true });
    fs.writeFileSync(path.join(driveE, 'Книги', 'book.epub'), 'epub-bytes');

    // A stale link left by an interrupted run is replaced cleanly.
    fs.mkdirSync(linksRoot, { recursive: true });
    fs.symlinkSync(path.join(scratch, 'vanished-drive'), path.join(linksRoot, 'G'), process.platform === 'win32' ? 'junction' : 'dir');

    const logs = [];
    const first = createDriveLinks({
      root: linksRoot,
      booksDir,
      drives: [
        { name: 'C', target: driveC },
        { name: 'E', target: driveE },
      ],
      log: (line) => logs.push(line),
    });

    assert.deepEqual(first.created, ['Books', 'C', 'E']);
    assert.deepEqual(first.skipped, []);
    assert.equal(fs.existsSync(path.join(linksRoot, 'G')), false);
    assert.equal(fs.readFileSync(path.join(linksRoot, 'E', 'Книги', 'book.epub'), 'utf8'), 'epub-bytes');
    assert.equal(fs.realpathSync(path.join(linksRoot, 'E', 'Книги')), fs.realpathSync(path.join(driveE, 'Книги')));
    assert.equal(logs.length, 1);

    // Removing the links never touches the files on the linked drives and removes the empty folder.
    removeDriveLinks(linksRoot);
    assert.equal(fs.existsSync(linksRoot), false);
    assert.equal(fs.readFileSync(path.join(driveE, 'Книги', 'book.epub'), 'utf8'), 'epub-bytes');
    assert.equal(fs.existsSync(path.join(driveC, 'Users')), true);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('drive links: never overwrites or deletes a real folder inside the browse root', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-drives-real-'));
  try {
    const driveE = path.join(scratch, 'fake-E');
    const linksRoot = path.join(scratch, 'drives');
    fs.mkdirSync(driveE, { recursive: true });
    fs.mkdirSync(path.join(linksRoot, 'C'), { recursive: true });
    fs.writeFileSync(path.join(linksRoot, 'C', 'keep.txt'), 'keep');

    const result = createDriveLinks({
      root: linksRoot,
      drives: [
        { name: 'C', target: driveE },
        { name: 'E', target: driveE },
      ],
    });

    assert.deepEqual(result.created, ['E']);
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0], /^C:/);

    removeDriveLinks(linksRoot);
    assert.equal(fs.readFileSync(path.join(linksRoot, 'C', 'keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.existsSync(path.join(linksRoot, 'E')), false);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('docs: README and notices state the modified-version notice and multi-drive support', () => {
  const info = {
    appVersion: 'v3.7.0',
    upstream: { repository: 'https://github.com/bookorbit/bookorbit', tag: 'v3.7.0', commit: '6f8f5f4818eb737dc4d78fc5b5294fc3adb26860' },
    patches: [{ file: 'patches/bookorbit-windows-drives.patch', sha256: 'abc123' }],
    packageRevision: 'v3.7.0-portable.10',
    builtAt: '2026-11-10T12:00:00.000Z',
    builtBy: 'local build',
    tools: { path: ['runtime/tools/djvulibre/bin'] },
    components: [{ name: 'Node.js', version: '26.12.1', license: 'MIT', source: 'https://nodejs.org' }],
  };
  const readme = renderReadme(info);
  const notices = renderNotices(info, [{ name: 'pg', version: '8.0.0', license: 'MIT' }]);

  assert.doesNotMatch(readme, /немодифицирован/i);
  assert.doesNotMatch(readme, /\bunmodified\b/i);
  assert.match(readme, /МОДИФИЦИРОВАННАЯ/);
  assert.match(readme, /2026-11-10/);
  assert.match(readme, /любого локального диска/);
  assert.match(readme, /app\\patches/);

  assert.doesNotMatch(notices, /\bunmodified\b/i);
  assert.match(notices, /modified on 2026-11-10/);
  assert.match(notices, /bookorbit-windows-drives\.patch/);
});
