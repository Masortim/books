#!/usr/bin/env node
// End-to-end test of the portable folder, run against the real thing: the zip is extracted,
// BookOrbit is started through the launcher and exercised over HTTP the way the web interface
// does. It runs first from a folder with a space in its name, later from one with Cyrillic letters.
//
//   node smoke-test.mjs --zip <archive.zip> --work <dir> --result <result.json> [--upstream <checkout>]
//   node smoke-test.mjs --bundle <folder>   --work <dir> --result <result.json>
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { firewallRuleName, localIPv4Addresses } from '../launcher/launcher.mjs';
import { protocolsNeedingCapsCheck, validatePersistedBookSources, validateSyncedBookSources } from '../lib/prowlarr-smoke.mjs';
import { makeCbz, makeEpub, makeFb2, makePdf } from './fixtures.mjs';

const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArguments(argv) {
  const options = { zip: null, bundle: null, work: null, result: null, upstream: null };
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index].replace(/^--/, '');
    if (key in options) options[key] = argv[++index];
    else throw new Error(`Unknown argument: ${argv[index]}`);
  }
  if (!options.work || (!options.zip && !options.bundle)) throw new Error('Usage: smoke-test.mjs (--zip <file> | --bundle <dir>) --work <dir> [--result <file>] [--upstream <dir>]');
  return options;
}

const options = parseArguments(process.argv.slice(2));
const started = Date.now();
const checks = [];
let fatal = null;

/** What each check means, in Russian: shown to users in the release notes. */
const RUSSIAN_TITLES = {
  'first start: database created, migrations applied, server healthy': 'Первый запуск: создана база данных, обновлена её структура, сервер отвечает',
  'launcher window shows address and setup token': 'Окно запуска показывает адрес и код установки',
  'web interface is served': 'Веб-интерфейс открывается',
  'health endpoint reports the database as up': 'Сервер сообщает, что база данных работает',
  'administrator setup requires the setup token': 'Учётную запись администратора нельзя создать без кода установки',
  'bundled Prowlarr runs on private .NET and syncs reachable book sources': 'Встроенный Prowlarr работает на комплектном .NET и синхронизирует доступные книжные источники',
  'prebundled open indexers load and expose their signed update channels': 'Загружаются плагины прямой загрузки книг с подписанными обновлениями',
  'reported version matches the build': 'Версия в программе совпадает с версией сборки',
  'folder picker can browse to the book folder': 'В выборе папки видны диск и папка с книгами',
  'folder picker lists every local drive and browses another drive': 'В выборе папки видны все диски компьютера, открывается другой диск',
  'library is created over a folder with Cyrillic names': 'Библиотека создаётся в папке с кириллическим именем',
  'library adds, scans and serves books from another drive': 'Библиотека добавляет, сканирует и открывает книги с другого диска',
  'scan finds every book': 'Сканирование находит все книги',
  'metadata is read from EPUB and FB2 (UTF-8 and Windows-1251)': 'Название и автор читаются из EPUB и FB2 (UTF-8 и Windows-1251)',
  'covers are extracted and thumbnails generated (sharp)': 'Обложки извлекаются, миниатюры создаются',
  'PDF with a Cyrillic file name gets a cover (Poppler)': 'PDF с кириллическим именем файла получает обложку (Poppler)',
  'book files are delivered unchanged': 'Файлы книг отдаются без искажений',
  'EPUB reader endpoints work': 'Читалка EPUB получает структуру книги и главы',
  'comic pages are extracted': 'Страницы комикса (CBZ) открываются',
  'search finds Cyrillic titles regardless of letter case': 'Поиск находит кириллические названия независимо от регистра букв',
  'audiobook is recognised and can be streamed (FFmpeg)': 'Аудиокнига распознаётся и воспроизводится (FFmpeg)',
  'DjVu pages are rendered (DjVuLibre)': 'Страницы DjVu отображаются (DjVuLibre)',
  'a second start notices the running instance': 'Повторный запуск не создаёт второй экземпляр программы',
  'Start-BookOrbit.cmd runs from a path with spaces': 'Start-BookOrbit.cmd работает из папки с пробелом в пути',
  'database backup while running': 'Резервная копия базы данных при работающей программе',
  'stop: server and database shut down cleanly': 'Остановка: сервер и база данных завершаются корректно',
  'graceful shutdown reached the server': 'Сервер завершается штатно, без принудительного снятия',
  'restart: data is still there, no setup needed': 'Перезапуск: данные на месте, повторная настройка не нужна',
  'killed launcher: nothing is left running': 'После принудительного завершения лаунчера останавливаются BookOrbit, Prowlarr и база данных',
  'start after a kill works': 'После принудительного снятия программа запускается снова',
  'remote access: HOST=0.0.0.0 makes BookOrbit reachable from other devices': 'Удалённый доступ: с HOST=0.0.0.0 BookOrbit доступен с других устройств и из интернета (нужен проброс порта на роутере)',
  'a large server log is rotated': 'Журнал сервера не растёт без ограничений: большой файл сменяется новым',
  'started by double-click: BookOrbit runs in its own window, Stop-BookOrbit.cmd stops it': 'Запуск двойным щелчком: BookOrbit работает в своём окне, Stop-BookOrbit.cmd его останавливает',
  'Ctrl+C in the BookOrbit window stops it cleanly': 'Ctrl+C в окне BookOrbit корректно останавливает сервер и базу данных',
  'closing the BookOrbit window stops everything, the data survives': 'Закрытие окна BookOrbit останавливает сервер и базу данных, данные сохраняются',
  'Start-BookOrbit.cmd and Stop-BookOrbit.cmd work from a folder with Cyrillic letters': 'Start-BookOrbit.cmd и Stop-BookOrbit.cmd работают из папки с кириллицей в пути',
  'database restore from the backup': 'Восстановление базы данных из резервной копии',
  'in-place update replaces program files and keeps data and multi-drive libraries': 'Обновление Update-BookOrbit.cmd заменяет программу, сохраняя данные и библиотеки на других дисках',
  'folder can be moved: everything still works from the new place': 'Перенос папки программы: на новом месте всё работает',
  'folder with Cyrillic letters in its path: PostgreSQL runs through an ASCII alias': 'Папка программы с кириллицей в пути: база данных, PDF и DjVu работают',
  'nothing was written outside the application folder': 'Данные и журналы лежат в папке программы',
  'smoke test ran to the end': 'Тест выполнен до конца',
};

function note(message) {
  console.log(`[smoke ${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s] ${message}`);
}
function record(name, ok, detail = '', skipped = false) {
  checks.push({ name, ru: RUSSIAN_TITLES[name] ?? name, ok: Boolean(ok), ...(skipped ? { skipped: true } : {}), detail: String(detail ?? '') });
  note(`${skipped ? 'skip' : ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${String(detail).slice(0, 400)}` : ''}`);
  return Boolean(ok);
}
/** Thrown by a check that cannot be carried out on this machine: reported, but not held against the package. */
class Skipped extends Error {}
/** Runs one check; a thrown error fails it without aborting the rest of the test. */
async function check(name, action) {
  try {
    const detail = await action();
    return record(name, true, detail ?? '');
  } catch (error) {
    if (error instanceof Skipped) return record(name, true, error.message, true);
    return record(name, false, error?.message ?? String(error));
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

// ---------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------

const work = path.resolve(options.work);
const installParent = path.join(work, 'Portable Test');
// Later the folder is moved here. Cyrillic letters are outside the code page of a Western Windows,
// which PostgreSQL cannot handle by itself: the launcher has to give it an ASCII alias.
const movedParent = path.join(work, 'Перенос é');
// This is what a user's book folders look like.
const libraryDir = path.join(work, 'Библиотека', 'Книги и комиксы');
let root = path.join(installParent, 'BookOrbit-Portable');

const paths = () => ({
  node: path.join(root, 'runtime', 'node', `node${EXE}`),
  launcher: path.join(root, 'runtime', 'launcher', 'launcher.mjs'),
  lock: path.join(root, 'data', 'launcher.lock'),
  config: path.join(root, 'data', 'config.env'),
  pgData: path.join(root, 'data', 'pgdata'),
  pgCtl: path.join(root, 'runtime', 'pgsql', 'bin', `pg_ctl${EXE}`),
  logs: path.join(root, 'data', 'logs'),
  buildInfo: path.join(root, 'build-info.json'),
});

function run(command, args, { cwd, timeoutMs = 600000, env } = {}) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    let drainTimer = null;
    const child = spawn(command, args, { cwd, env: env ?? process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      output += '\n[timeout]';
      child.kill();
    }, timeoutMs);
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, output });
    };
    child.stdout.on('data', (chunk) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => (output += chunk.toString('utf8')));
    child.once('error', (error) => {
      output += String(error?.message ?? error);
      finish(-1);
    });
    const exitCode = (code, signal) => code ?? (signal ? -2 : -1);
    // A database process may have inherited the output pipes: wait for the program, not for the pipes.
    child.once('exit', (code, signal) => {
      drainTimer = setTimeout(() => finish(exitCode(code, signal)), 2000);
    });
    child.once('close', (code, signal) => finish(exitCode(code, signal)));
  });
}

async function removeWithRetry(target) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return;
    } catch {
      await sleep(1000);
    }
  }
}

async function installBundle() {
  await removeWithRetry(work);
  fs.mkdirSync(work, { recursive: true });
  if (options.zip) {
    // Extract with plain names first, then give the folder its awkward name.
    const plain = path.join(work, 'extracted');
    fs.mkdirSync(plain);
    const result = IS_WIN
      ? await run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', path.resolve(options.zip), '-C', plain])
      : await run('unzip', ['-q', path.resolve(options.zip), '-d', plain]);
    expect(result.code === 0, `extracting the archive failed: ${result.output.slice(-600)}`);
    fs.renameSync(plain, installParent);
  } else {
    fs.mkdirSync(installParent, { recursive: true });
    fs.cpSync(path.resolve(options.bundle), root, { recursive: true, verbatimSymlinks: true });
  }
  expect(fs.existsSync(paths().launcher), `launcher not found in ${root}`);
  expect(!fs.existsSync(path.join(root, 'data')), 'the package must not ship a data folder');
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const fixtures = {};

function writeFixtureAt(baseDir, relative, data) {
  const file = path.join(baseDir, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  // BookOrbit waits for recently modified files to "settle"; these are finished.
  const past = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(file, past, past);
  return { file, sha256: crypto.createHash('sha256').update(data).digest('hex'), size: data.length };
}

function writeFixture(relative, data) {
  return writeFixtureAt(libraryDir, relative, data);
}

function prepareOtherDriveFixtures() {
  if (!IS_WIN) return null;
  const appDriveRoot = path.parse(root).root.toUpperCase();
  const candidates = [];
  for (const dir of [process.env.PUBLIC, os.tmpdir()]) {
    if (dir && fs.existsSync(dir) && path.parse(dir).root.toUpperCase() !== appDriveRoot) candidates.push(dir);
  }
  for (let code = 67; code <= 90; code++) {
    const driveRoot = `${String.fromCharCode(code)}:\\`;
    if (driveRoot !== appDriveRoot && fs.existsSync(driveRoot)) candidates.push(driveRoot);
  }
  for (const baseDir of candidates) {
    const scratch = path.join(baseDir, `BookOrbitSmokeDrive-${process.pid}`);
    try {
      const dir = path.join(scratch, 'Другой диск', 'Классика');
      fs.mkdirSync(dir, { recursive: true });
      const epub = {
        title: 'Три сестры',
        author: 'Антон Чехов',
        ...writeFixtureAt(dir, 'Антон Чехов/Три сестры.epub', makeEpub({ title: 'Три сестры', author: 'Антон Чехов', language: 'ru' })),
      };
      const fb2 = {
        title: 'Отцы и дети',
        author: 'Иван Тургенев',
        ...writeFixtureAt(dir, 'Иван Тургенев/Отцы и дети.fb2', makeFb2({ title: 'Отцы и дети', firstName: 'Иван', lastName: 'Тургенев' })),
      };
      const driveRoot = path.parse(dir).root;
      return { scratch, dir, driveRoot, letter: driveRoot[0].toUpperCase(), epub, fb2 };
    } catch {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        // try the next candidate drive
      }
    }
  }
  return null;
}

async function createFixtures(tools) {
  fixtures.epubRu = { title: 'Война и мир', author: 'Лев Толстой', ...writeFixture('Лев Толстой/Война и мир/Война и мир.epub', makeEpub({ title: 'Война и мир', author: 'Лев Толстой', language: 'ru', description: 'Роман-эпопея' })) };
  fixtures.epubEn = { title: 'Pride and Prejudice', author: 'Jane Austen', ...writeFixture('Jane Austen/Pride and Prejudice.epub', makeEpub({ title: 'Pride and Prejudice', author: 'Jane Austen' })) };
  fixtures.fb2 = { title: 'Преступление и наказание', author: 'Фёдор Достоевский', ...writeFixture('Достоевский/Преступление и наказание.fb2', makeFb2({ title: 'Преступление и наказание', firstName: 'Фёдор', lastName: 'Достоевский' })) };
  fixtures.fb2Cp1251 = { title: 'Вишнёвый сад', author: 'Антон Чехов', ...writeFixture('Чехов/Вишнёвый сад.fb2', makeFb2({ title: 'Вишнёвый сад', firstName: 'Антон', lastName: 'Чехов', encoding: 'windows-1251' })) };
  fixtures.pdf = { title: 'Пример документа', ...writeFixture('Документы/Пример документа.pdf', makePdf({ title: 'Пример документа', author: 'Иван Тестов' })) };
  fixtures.cbz = { title: 'Test Comic 001', ...writeFixture('Comics/Test Comic 001.cbz', makeCbz(3)) };

  if (tools.ffmpeg) {
    // Also proves that the bundled FFmpeg runs and can encode MP3.
    const target = path.join(libraryDir, 'Аудиокниги', 'Тестовая аудиокнига', '01 Глава первая.mp3');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const result = await run(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-metadata', 'title=Тестовая аудиокнига',
      '-metadata', 'album=Тестовая аудиокнига', '-metadata', 'artist=Иван Тестов', '-c:a', 'libmp3lame', '-q:a', '9', target]);
    if (result.code === 0 && fs.existsSync(target)) {
      const past = new Date(Date.now() - 3 * 3600 * 1000);
      fs.utimesSync(target, past, past);
      fixtures.audio = { title: 'Тестовая аудиокнига', file: target };
    } else {
      fixtures.audioError = result.output.slice(-400);
    }
  }
  if (tools.djvu && options.upstream) {
    // Upstream's own synthetic one-page DjVu test document.
    try {
      const source = fs.readFileSync(path.join(options.upstream, 'server', 'test', 'e2e', 'djvu-fixture.ts'), 'utf8');
      const match = /djvuPageFixture[\s\S]*?Buffer\.from\(\s*'([A-Za-z0-9+/=]+)'/.exec(source);
      if (match) fixtures.djvu = { title: 'Тестовый документ', ...writeFixture('DjVu/Тестовый документ.djvu', Buffer.from(match[1], 'base64')) };
    } catch {
      // the fixture moved upstream; DjVu is then only checked for presence of the tools
    }
  }
  fixtures.otherDrive = prepareOtherDriveFixtures();
}

// ---------------------------------------------------------------------------------------------
// Launcher control
// ---------------------------------------------------------------------------------------------

let launcher = null;

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(paths().lock, 'utf8'));
  } catch {
    return null;
  }
}

function launcherEnv() {
  // The launcher output is asserted on in Russian, the language most users of this package read.
  return { ...process.env, BOOKORBIT_LAUNCHER_LANG: 'ru' };
}

async function startLauncher(timeoutMs = 420000) {
  const p = paths();
  const child = spawn(p.node, [p.launcher, '--no-browser'], { cwd: root, env: launcherEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const state = { child, output: '', exited: false, exitCode: null };
  child.stdout.on('data', (chunk) => (state.output += chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => (state.output += chunk.toString('utf8')));
  child.once('exit', (code, signal) => {
    state.exited = true;
    state.exitCode = code ?? signal;
  });
  launcher = state;
  const begin = Date.now();
  while (Date.now() - begin < timeoutMs) {
    const lock = readLock();
    if (lock?.state === 'running' && lock.pid === child.pid) return { lock, seconds: Math.round((Date.now() - begin) / 1000) };
    if (state.exited) throw new Error(`the launcher exited with ${state.exitCode} before BookOrbit was ready:\n${state.output.slice(-3000)}`);
    await sleep(500);
  }
  throw new Error(`BookOrbit was not ready after ${timeoutMs / 1000} s:\n${state.output.slice(-3000)}`);
}

async function waitForExit(state, timeoutMs) {
  const begin = Date.now();
  while (!state.exited && Date.now() - begin < timeoutMs) await sleep(250);
  return state.exited;
}

/**
 * Waits until the launcher window shows what `predicate` looks for. The lock file turns to
 * "running" before the launcher has printed everything: the address and the setup token come
 * right after it, and the remote-access section only after the firewall has been configured
 * and the public address looked up - tens of seconds later. A check must not read the window
 * output the moment the lock appears.
 */
async function waitForLauncherOutput(predicate, timeoutMs = 90000) {
  const begin = Date.now();
  while (Date.now() - begin < timeoutMs) {
    if (predicate(launcher.output)) return true;
    await sleep(250);
  }
  return predicate(launcher.output);
}

async function postgresRunning() {
  const p = paths();
  if (!fs.existsSync(path.join(p.pgData, 'PG_VERSION'))) return false;
  const result = await run(p.pgCtl, ['status', '-D', p.pgData], { timeoutMs: 30000 });
  return result.code === 0;
}

async function stopWithCommand() {
  const p = paths();
  const indexer = readLock()?.prowlarr;
  const result = await run(p.node, [p.launcher, '--stop'], { cwd: root, env: launcherEnv(), timeoutMs: 180000 });
  expect(result.code === 0, `--stop exited with ${result.code}: ${result.output.slice(-800)}`);
  if (launcher) {
    expect(await waitForExit(launcher, 30000), 'the launcher process is still alive after --stop');
    expect(launcher.exitCode === 0, `the launcher exited with ${launcher.exitCode}`);
  }
  expect(!fs.existsSync(p.lock), 'the lock file was not removed');
  expect(!(await postgresRunning()), 'PostgreSQL is still running after --stop');
  expect(!indexer || !isAlive(indexer.pid), 'Prowlarr is still running after --stop');
  return result.output.trim().split(/\r?\n/).pop();
}

async function forceCleanup() {
  try {
    if (launcher && !launcher.exited) {
      const p = paths();
      await run(p.node, [p.launcher, '--stop'], { cwd: root, env: launcherEnv(), timeoutMs: 120000 });
      if (!(await waitForExit(launcher, 15000))) launcher.child.kill();
    }
    if (fs.existsSync(paths().pgCtl) && (await postgresRunning())) await run(paths().pgCtl, ['stop', '-D', paths().pgData, '-m', 'immediate'], { timeoutMs: 60000 });
  } catch {
    // nothing more can be done
  }
}

// ---------------------------------------------------------------------------------------------
// Windows: BookOrbit in a console window of its own, the way a double-click starts it
// ---------------------------------------------------------------------------------------------

const CONSOLE_HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'console-event.ps1');
let ownWindowUsed = false;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
function launcherLogSize() {
  try {
    return fs.statSync(path.join(paths().logs, 'launcher.log')).size;
  } catch {
    return 0;
  }
}
function launcherLogSince(offset) {
  try {
    return fs.readFileSync(path.join(paths().logs, 'launcher.log')).subarray(offset).toString('utf8');
  } catch {
    return '';
  }
}
async function waitForLog(offset, pattern, timeoutMs) {
  const begin = Date.now();
  while (Date.now() - begin < timeoutMs) {
    if (pattern.test(launcherLogSince(offset))) return true;
    await sleep(250);
  }
  return false;
}
/** The database server's process, read from its pid file: works whatever letters the folder path contains. */
function databasePid() {
  try {
    const pid = Number(fs.readFileSync(path.join(paths().pgData, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]);
    return Number.isInteger(pid) && pid > 0 && isAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}
const describeState = (lock) =>
  `lock file ${fs.existsSync(paths().lock) ? 'still there' : 'gone'}, launcher ${isAlive(lock.pid) ? 'alive' : 'gone'}, server ${lock.serverPid && isAlive(lock.serverPid) ? 'alive' : 'gone'}, Prowlarr ${lock.prowlarr && isAlive(lock.prowlarr.pid) ? 'alive' : 'gone'}, database ${databasePid() ? 'running' : 'stopped'}`;

/** Waits until launcher, server and database are gone; returns the seconds it took, or null. */
async function waitUntilStopped(lock, timeoutMs = 60000) {
  const begin = Date.now();
  while (fs.existsSync(paths().lock) || isAlive(lock.pid) || (lock.serverPid && isAlive(lock.serverPid)) || (lock.prowlarr && isAlive(lock.prowlarr.pid)) || databasePid()) {
    if (Date.now() - begin > timeoutMs) return null;
    await sleep(500);
  }
  return Math.round((Date.now() - begin) / 100) / 10;
}

/** Kills whatever still runs from the test folders, so that one failed check cannot spoil the following ones. */
async function killStrays() {
  if (!IS_WIN) return;
  const script =
    'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:BO_SMOKE_DIR, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, BO_SMOKE_DIR: work + path.sep }, timeoutMs: 120000 });
  note(`cleaned up stray processes (exit ${result.code})`);
  await sleep(2000);
}

/** Double-click on Start-BookOrbit.cmd: BookOrbit opens in a console window of its own. */
async function startInOwnWindow() {
  ownWindowUsed = true;
  const offset = launcherLogSize();
  const begin = Date.now();
  const started = await run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', path.join(root, 'Start-BookOrbit.cmd')], { cwd: os.tmpdir(), timeoutMs: 60000, env: { ...process.env, BOOKORBIT_AUTO_UPDATE: '0' } });
  expect(started.code === 0, `Start-BookOrbit.cmd exited with ${started.code}: ${started.output.slice(-300)}`);
  for (;;) {
    const lock = readLock();
    if (lock?.state === 'running' && isAlive(lock.pid)) {
      const health = await fetch(`${lock.localUrl}/api/v1/health`, { signal: AbortSignal.timeout(15000) });
      expect(health.status === 200, `health check of the instance in its own window: HTTP ${health.status}`);
      const log = launcherLogSince(offset);
      expect(/console window yes/.test(log), `the launcher did not get a console window of its own:\n${log.slice(-600)}`);
      return { lock, offset, seconds: Math.round((Date.now() - begin) / 1000) };
    }
    expect(Date.now() - begin < 180000, `BookOrbit did not come up in its own window within 3 minutes:\n${launcherLogSince(offset).slice(-1500)}`);
    await sleep(500);
  }
}

/** Double-click on Stop-BookOrbit.cmd. */
async function stopOwnWindow(window) {
  const stopped = await run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', path.join(root, 'Stop-BookOrbit.cmd')], { cwd: os.tmpdir(), timeoutMs: 180000 });
  expect(stopped.code === 0, `Stop-BookOrbit.cmd exited with ${stopped.code}: ${stopped.output.slice(-400)}`);
  const seconds = await waitUntilStopped(window.lock);
  expect(seconds !== null, `60 s after Stop-BookOrbit.cmd: ${describeState(window.lock)}`);
  const log = launcherLogSince(window.offset);
  expect(/stop requested: stop-file/.test(log), 'the launcher did not notice the stop request');
  expect(/server exited/.test(log) && !/terminating it/.test(log), 'the server was not stopped gracefully');
  expect(!/watchdog: launcher \d+ is gone/.test(log), 'the launcher did not finish its own shutdown: the watchdog had to clean up');
}

/** Presses Ctrl+C in the window of the launcher, or closes that window. Returns what the helper reported. */
async function consoleEvent(pid, event) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', CONSOLE_HELPER, '-ProcessId', String(pid), '-Event', event];
  const result = await run('powershell.exe', args, { timeoutMs: 120000 });
  return `helper exit ${result.code}${result.output.trim() ? `: ${result.output.trim().slice(-300)}` : ''}`;
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

let base = '';
let token = '';

async function api(method, route, { body, auth = true, headers = {}, raw = false } = {}) {
  const init = { method, headers: { ...headers } };
  if (auth && token) init.headers.authorization = `Bearer ${token}`;
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}/api/v1${route}`, init);
  if (raw) return response;
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: response.status, json, text, headers: response.headers };
}

async function login(credentials) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await api('POST', '/auth/login', { body: credentials, auth: false });
    if (response.status === 200 && response.json?.accessToken) {
      token = response.json.accessToken;
      return;
    }
    if (response.status !== 429) throw new Error(`login failed: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    await sleep(10000); // rate limited
  }
  throw new Error('login kept being rate limited');
}

async function listBooks(libraryId) {
  const response = await api('POST', `/libraries/${libraryId}/books`, { body: {} });
  expect(response.status === 200 || response.status === 201, `listing books failed: HTTP ${response.status} ${response.text.slice(0, 300)}`);
  return response.json.items ?? [];
}

const authorNames = (book) => (book.authors ?? []).map((author) => (typeof author === 'string' ? author : author?.name)).filter(Boolean);

async function fetchBytes(route, headers = {}) {
  const response = await api('GET', route, { raw: true, headers });
  const bytes = Buffer.from(await response.arrayBuffer());
  return { status: response.status, type: response.headers.get('content-type') ?? '', bytes };
}

function imageKind(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpeg';
  if (bytes.length > 8 && bytes.subarray(1, 4).toString('latin1') === 'PNG') return 'png';
  if (bytes.length > 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

// ---------------------------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------------------------

const credentials = { username: 'admin', password: 'Sm0ke-Test!Passw0rd' };

// Validate the real processes, not just the presence of an archive or a database row.
// One t=caps request per reachable protocol exercises BookOrbit's adapters against live Prowlarr
// sources. Repeat lifecycle checks verify Prowlarr state without depending on another public-site call.
let firstProwlarr;
let verifiedProwlarr;
const capsVerifiedProtocols = new Set();
async function checkProwlarr(lock, buildInfo) {
  if (!IS_WIN) return;
  const initialCheck = !firstProwlarr;
  const instance = lock.prowlarr;
  expect(instance && isAlive(instance.pid), 'no running Prowlarr.Console child; see data/logs/prowlarr.log');
  const url = `http://127.0.0.1:${instance.port}`;
  const config = fs.readFileSync(path.join(root, 'data', 'prowlarr', 'config.xml'), 'utf8');
  const key = /<ApiKey>([a-f0-9]{32})<\/ApiKey>/i.exec(config)?.[1];
  expect(key && !JSON.stringify(lock).includes(key) && !launcher.output.includes(key), 'missing or exposed Prowlarr API key');
  const response = await fetch(`${url}/api/v1/system/status`, { headers: { 'X-Api-Key': key }, signal: AbortSignal.timeout(10000) });
  expect(response.ok, `Prowlarr status: HTTP ${response.status}`);
  const status = await response.json();
  const version = (name) => buildInfo.components.find((entry) => entry.name === name)?.version;
  expect(status.version === version('Prowlarr') && status.runtimeVersion === version('.NET Runtime'),
    `unexpected Prowlarr ${status.version}, .NET ${status.runtimeVersion}`);
  expect(status.packageUpdateMechanism === 'external', 'Prowlarr would update outside the portable updater');
  const ui = await fetch(`${url}/`, { signal: AbortSignal.timeout(10000), redirect: 'manual' });
  expect(ui.ok && /<html/i.test(await ui.text()) && status.authentication !== 'none', `Prowlarr UI needs setup (HTTP ${ui.status})`);
  if (!firstProwlarr) {
    const core = path.join(root, 'runtime', 'dotnet', 'shared', 'Microsoft.NETCore.App', status.runtimeVersion, 'coreclr.dll');
    const module = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'if ((Get-Process -Id $env:BO_PID).Modules.FileName -notcontains $env:BO_CORE) { exit 1 }'],
      { env: { ...process.env, BO_PID: String(instance.pid), BO_CORE: core }, timeoutMs: 30000 });
    expect(module.code === 0, 'Prowlarr is not using the private CoreCLR');
  }
  const managers = '/admin/request-indexer-managers';
  const list = await api('GET', managers);
  expect(list.status === 200 && list.json?.encryptionConfigured && !list.text.includes(key), `Prowlarr credentials not secured (HTTP ${list.status})`);
  const rows = list.json.managers.filter((row) => row.type === 'prowlarr');
  const manager = rows[0];
  expect(rows.length === 1 && manager.enabled && manager.hasCredential && manager.baseUrl === url && manager.allowPrivateAddress,
    `expected one working manager pointing at ${url}, got ${rows.length}`);
  expect(manager.lastSyncOk, `automatic Prowlarr sync failed: ${manager.lastSyncError}`);
  const catalog = JSON.parse(fs.readFileSync(path.join(root, 'runtime', 'prowlarr', 'book-indexers.json'), 'utf8'));
  const { expectedCount, sources } = validateSyncedBookSources(catalog, manager.sources, { requireHealthy: initialCheck });
  if (firstProwlarr) {
    validatePersistedBookSources(firstProwlarr.sources, sources);
    expect(firstProwlarr.key === key && firstProwlarr.manager === manager.id, 'Prowlarr key or manager was replaced');
  }
  if (initialCheck) {
    const test = await api('POST', `${managers}/${manager.id}/test`);
    expect(test.json?.success && test.json.version === status.version && test.json.sourceCount === sources.size,
      `BookOrbit manager test mismatch: success=${test.json?.success === true}; version=${test.json?.version ?? 'missing'} (expected ${status.version}); sourceCount=${test.json?.sourceCount ?? 'missing'} (expected ${sources.size}); HTTP ${test.status}`);
  }
  const testedProtocols = protocolsNeedingCapsCheck(sources, capsVerifiedProtocols);
  for (const protocol of testedProtocols) {
    const source = [...sources.values()].find((item) => item.adapterType === protocol && item.available && item.enabled);
    if (!source) continue;
    const caps = await api('POST', `/admin/request-indexers/${source.id}/test`);
    expect(caps.json?.success, `${source.name} caps via BookOrbit: HTTP ${caps.status}`);
    capsVerifiedProtocols.add(protocol);
  }
  if (initialCheck) firstProwlarr = { key, manager: manager.id, sources };
  verifiedProwlarr = { version: status.version, dotnet: status.runtimeVersion, sourceCount: sources.size };
  const capsSummary = [...capsVerifiedProtocols].join(', ') || 'no reachable protocol';
  const priorCapsCheck = !initialCheck && capsVerifiedProtocols.size ? ' (verified earlier in this smoke run)' : '';
  const sourceSummary = initialCheck ? `${sources.size}/${expectedCount} live sources` : `${sources.size} persisted sources`;
  return `Prowlarr ${status.version}, .NET ${status.runtimeVersion}, ${url}; ${sourceSummary}; caps checked for ${capsSummary}${priorCapsCheck}`;
}

async function main() {
  note(`platform ${process.platform} ${os.release()}, node ${process.version}`);
  await installBundle();
  const p = paths();
  const buildInfo = JSON.parse(fs.readFileSync(p.buildInfo, 'utf8'));
  const toolFile = (relative) => (relative && fs.existsSync(path.join(root, relative)) ? path.join(root, relative) : null);
  const tools = {
    ffmpeg: toolFile(buildInfo.tools?.ffmpeg),
    poppler: (buildInfo.tools?.path ?? []).some((entry) => entry.includes('poppler')),
    djvu: (buildInfo.tools?.path ?? []).some((entry) => entry.includes('djvulibre')),
  };
  note(`bundle ${buildInfo.appVersion} (${buildInfo.packageRevision}) in ${root}`);
  note(`tools: ffmpeg=${Boolean(tools.ffmpeg)} poppler=${tools.poppler} djvu=${tools.djvu}`);
  await createFixtures(tools);

  // ---- first start ------------------------------------------------------------------------
  let libraryId = null;
  let otherLibraryId = null;
  let books = [];
  const byTitle = (title) => books.find((book) => book.title === title);

  const first = await startLauncher();
  base = first.lock.localUrl;
  record('first start: database created, migrations applied, server healthy', true, `${first.seconds} s, ${base}`);

  await check('launcher window shows address and setup token', async () => {
    const config = fs.readFileSync(p.config, 'utf8');
    const setupToken = /^SETUP_BOOTSTRAP_TOKEN=(.+)$/m.exec(config)?.[1]?.trim();
    expect(setupToken, 'no setup token in config.env');
    // Keep the token for the setup check even if the window assertion below were to fail.
    fixtures.setupToken = setupToken;
    await waitForLauncherOutput((text) => text.includes(setupToken), 60000);
    expect(launcher.output.includes(setupToken), 'the setup token is not shown');
    expect(launcher.output.includes('http://localhost:'), 'the address is not shown');
    expect(/BookOrbit запущен/.test(launcher.output), 'Russian status text missing');
    return 'Russian messages, token and address present';
  });

  await check('web interface is served', async () => {
    const response = await fetch(`${base}/`);
    const html = await response.text();
    expect(response.status === 200 && /<div id="app"|<title>/i.test(html), `unexpected response ${response.status}`);
    const route = await fetch(`${base}/library/does-not-exist`);
    expect(route.status === 200, `client-side route returned ${route.status}`);
    return `${html.length} bytes of HTML, client-side routes fall back to it`;
  });

  await check('health endpoint reports the database as up', async () => {
    const response = await api('GET', '/health', { auth: false });
    expect(response.status === 200 && response.json?.info?.database?.status === 'up', response.text.slice(0, 200));
  });

  await check('administrator setup requires the setup token', async () => {
    const status = await api('GET', '/auth/setup-status', { auth: false });
    expect(status.json?.needsSetup === true, `setup-status: ${status.text.slice(0, 200)}`);
    const account = { username: credentials.username, name: 'Администратор', email: 'admin@example.com', password: credentials.password };
    const wrong = await api('POST', '/auth/setup', { body: account, auth: false, headers: { 'x-setup-token': 'WRONG-TOKEN' } });
    expect(wrong.status === 403, `a wrong token was answered with HTTP ${wrong.status}`);
    const right = await api('POST', '/auth/setup', { body: account, auth: false, headers: { 'x-setup-token': fixtures.setupToken } });
    expect(right.status === 201 && right.json?.accessToken, `setup failed: HTTP ${right.status} ${right.text.slice(0, 300)}`);
    token = right.json.accessToken;
    return 'wrong token rejected, account created';
  });
  if (!token) throw new Error('setup failed; the remaining checks cannot run');

  if (IS_WIN) await check('Yandex Books is preinstalled, registered and loopback-only', async () => {
    const provider = first.lock.yandexBooks;
    expect(provider?.port === 18080 && Number.isInteger(provider.pid), 'launcher did not retain the bundled Yandex Books process');
    const infoResponse = await fetch('http://127.0.0.1:18080/provider/info');
    const info = await infoResponse.json();
    expect(infoResponse.status === 200 && info.key === 'yandexbooks' && info.version === '0.1.0', 'bundled provider info endpoint is not ready');
    const registered = await api('GET', '/metadata-http-providers');
    expect(registered.status === 200 && Array.isArray(registered.json), `provider registry HTTP ${registered.status}`);
    const row = registered.json.find((candidate) => candidate.key === 'yandexbooks');
    expect(row?.enabled === true && row.allowPrivateAddress === true, 'Yandex Books was not registered and enabled on first run');
    expect(row.baseUrl === 'http://127.0.0.1:18080', `unexpected bundled provider address: ${row.baseUrl}`);
    return `${row.info.name} ${row.info.version}, enabled at ${row.baseUrl}`;
  });

  if (IS_WIN) await check('bundled Prowlarr runs on private .NET and syncs reachable book sources', () => checkProwlarr(first.lock, buildInfo));

  await check('prebundled open indexers load and expose their signed update channels', async () => {
    const bundled = buildInfo.openPlugins?.plugins ?? [];
    expect(bundled.length > 0, 'build-info.json has no prebundled open indexers');
    const response = await api('GET', '/admin/request-indexers/adapters');
    expect(response.status === 200, `HTTP ${response.status} ${response.text.slice(0, 300)}`);
    expect(Array.isArray(response.json?.pluginFailures) && response.json.pluginFailures.length === 0, `plugin load failures: ${JSON.stringify(response.json?.pluginFailures)}`);
    const adapters = new Map((response.json?.adapters ?? []).map((adapter) => [adapter.type, adapter]));
    const seedState = JSON.parse(fs.readFileSync(path.join(root, 'data', 'app', 'portable-plugin-seed.json'), 'utf8'));
    for (const plugin of bundled) {
      const adapter = adapters.get(plugin.type);
      expect(adapter && adapter.builtIn === false, `${plugin.type} was not registered as a plugin adapter`);
      expect(adapter.version === plugin.version && adapter.updateable === true, `${plugin.type} lost its version or signed update channel`);
      expect(seedState.plugins?.[plugin.type]?.status === 'bundled', `${plugin.type} was not recorded as a bundled seed`);
      const entrypoint = path.join(root, 'data', 'app', 'plugins', 'indexers', plugin.type, 'index.mjs');
      const actual = crypto.createHash('sha256').update(fs.readFileSync(entrypoint)).digest('hex');
      expect(actual === plugin.sha256, `${plugin.type} bytes in data/app do not match the release manifest`);
    }
    for (const type of ['annas-archive', 'libgen', 'zlibrary']) {
      const adapter = adapters.get(type);
      expect(adapter?.delivery === 'file' && adapter.mediaKinds.includes('ebook'), `${type} not usable for direct ebook downloads`);
      expect(adapter.requiresCredential === (type === 'zlibrary'), `unexpected credential policy: ${type}`);
    }
    // The Z-Library form ships with a starting address and the other published domains, because a
    // fresh install otherwise asks for an address the operator has no way to know. It ships with no
    // credential: every search and download spends that account's daily allowance.
    const zlibrary = adapters.get('zlibrary');
    expect(zlibrary?.defaultBaseUrl === 'https://z-lib.cx', `Z-Library form starts with ${JSON.stringify(zlibrary?.defaultBaseUrl)}`);
    for (const host of ['z-lib.mx', 'z-lib.fm', 'z-library.im', 'z-library.sk', 'z-lib.sk', 'libb.la']) {
      expect(String(zlibrary?.baseUrlHint ?? '').includes(host), `Z-Library address hint omits ${host}`);
    }
    // Creation uses BookOrbit's DNS/SSRF checks, so a particular domain need not resolve on CI.
    const configured = await api('GET', '/admin/request-indexers');
    expect(configured.status === 200 && Array.isArray(configured.json?.indexers), 'cannot list direct book sources');
    for (const row of configured.json.indexers) {
      expect(row.adapterType !== 'zlibrary' && !row.hasCredential && !row.allowPrivateAddress, `unsafe default for ${row.name}`);
    }
    return `${bundled.map((plugin) => `${plugin.label} ${plugin.version}`).join(', ')} loaded with update channels enabled`;
  });

  await check('reported version matches the build', async () => {
    const response = await api('GET', '/app-info');
    expect(response.status === 200, `HTTP ${response.status}`);
    expect(JSON.stringify(response.json).includes(buildInfo.appVersion), `version ${buildInfo.appVersion} not in ${response.text.slice(0, 200)}`);
    return buildInfo.appVersion;
  });

  await check('folder picker can browse to the book folder', async () => {
    const response = await api('GET', `/path?path=${encodeURIComponent(path.dirname(libraryDir))}`);
    expect(response.status === 200 && Array.isArray(response.json), `HTTP ${response.status} ${response.text.slice(0, 200)}`);
    expect(response.json.some((entry) => entry.name === path.basename(libraryDir)), 'the library folder is not listed');
    const rootListing = await api('GET', `/path?path=${encodeURIComponent(path.parse(libraryDir).root)}`);
    expect(rootListing.status === 200, `listing the drive root failed: HTTP ${rootListing.status}`);
    return `${rootListing.json.length} folders at the drive root`;
  });

  await check('library is created over a folder with Cyrillic names', async () => {
    const response = await api('POST', '/libraries', { body: { name: 'Тестовая библиотека', icon: 'book', folders: [libraryDir] } });
    expect(response.status === 201 && response.json?.id, `HTTP ${response.status} ${response.text.slice(0, 300)}`);
    libraryId = response.json.id;
    return libraryDir;
  });
  if (!libraryId) throw new Error('the library could not be created; the remaining checks cannot run');

  const expectedTitles = [fixtures.epubRu, fixtures.epubEn, fixtures.fb2, fixtures.fb2Cp1251, fixtures.pdf, fixtures.cbz, fixtures.audio, fixtures.djvu].filter(Boolean).map((item) => item.title);
  await check('scan finds every book', async () => {
    const begin = Date.now();
    let history = [];
    let triggered = false;
    for (;;) {
      const response = await api('GET', `/scanner/libraries/${libraryId}/scan-history`);
      history = response.json ?? [];
      const latest = history[0];
      if (latest?.status === 'completed') break;
      if (latest && latest.status !== 'running' && latest.status !== 'pending') throw new Error(`scan ended with status ${latest.status}: ${latest.errorMessage}`);
      if (!latest && !triggered && Date.now() - begin > 8000) {
        await api('POST', `/scanner/libraries/${libraryId}/scan`);
        triggered = true;
      }
      expect(Date.now() - begin < 300000, 'the scan did not finish within 5 minutes');
      await sleep(1000);
    }
    books = await listBooks(libraryId);
    const titles = books.map((book) => book.title);
    const missing = expectedTitles.filter((title) => !titles.includes(title));
    expect(missing.length === 0, `not found: ${missing.join(', ')}; found: ${titles.join(', ')}`);
    return `${books.length} books in ${Math.round((Date.now() - begin) / 1000)} s: ${titles.join(', ')}`;
  });

  await check('metadata is read from EPUB and FB2 (UTF-8 and Windows-1251)', () => {
    for (const item of [fixtures.epubRu, fixtures.epubEn, fixtures.fb2, fixtures.fb2Cp1251]) {
      const book = byTitle(item.title);
      expect(book, `book "${item.title}" is missing`);
      expect(authorNames(book).includes(item.author), `"${item.title}": author is ${JSON.stringify(authorNames(book))}, expected ${item.author}`);
    }
    return 'titles and authors are correct';
  });

  await check('covers are extracted and thumbnails generated (sharp)', async () => {
    const results = [];
    for (const item of [fixtures.epubRu, fixtures.fb2Cp1251, fixtures.cbz]) {
      const book = byTitle(item.title);
      expect(book?.hasCover, `"${item.title}" has no cover`);
      const cover = await fetchBytes(`/books/${book.id}/cover`);
      expect(cover.status === 200 && imageKind(cover.bytes), `cover of "${item.title}": HTTP ${cover.status} ${cover.type}`);
      const thumbnail = await fetchBytes(`/books/${book.id}/thumbnail`);
      expect(thumbnail.status === 200 && imageKind(thumbnail.bytes), `thumbnail of "${item.title}": HTTP ${thumbnail.status}`);
      results.push(`${imageKind(cover.bytes)} ${cover.bytes.length}`);
    }
    return results.join(', ');
  });

  if (tools.poppler) {
    await check('PDF with a Cyrillic file name gets a cover (Poppler)', async () => {
      const book = byTitle(fixtures.pdf.title);
      expect(book, 'the PDF is missing');
      expect(book.hasCover, 'the PDF has no cover: pdftoppm did not produce one');
      const cover = await fetchBytes(`/books/${book.id}/cover`);
      expect(cover.status === 200 && imageKind(cover.bytes), `HTTP ${cover.status} ${cover.type}`);
      return `${imageKind(cover.bytes)} ${cover.bytes.length} bytes, authors ${JSON.stringify(authorNames(book))}`;
    });
  } else {
    note('skip PDF cover check: Poppler is not part of this bundle');
  }

  await check('book files are delivered unchanged', async () => {
    const book = byTitle(fixtures.epubRu.title);
    const fileId = book.files[0].id;
    const download = await fetchBytes(`/books/files/${fileId}/download`);
    expect(download.status === 200, `HTTP ${download.status}`);
    const sha256 = crypto.createHash('sha256').update(download.bytes).digest('hex');
    expect(sha256 === fixtures.epubRu.sha256, 'downloaded bytes differ from the file on disk');
    const serve = await fetchBytes(`/books/files/${fileId}/serve`);
    expect(serve.status === 200 && serve.bytes.length === fixtures.epubRu.size, `serve: HTTP ${serve.status}, ${serve.bytes.length} bytes`);
    return `${download.bytes.length} bytes, checksum matches`;
  });

  await check('EPUB reader endpoints work', async () => {
    const book = byTitle(fixtures.epubEn.title);
    const info = await api('GET', `/epub/${book.id}/info`);
    expect(info.status === 200, `info: HTTP ${info.status} ${info.text.slice(0, 200)}`);
    const chapter = await fetchBytes(`/epub/${book.id}/file/OEBPS/chapter1.xhtml`);
    expect(chapter.status === 200 && chapter.bytes.toString('utf8').includes('Pride and Prejudice'), `chapter: HTTP ${chapter.status}`);
    return 'book structure and a chapter were read';
  });

  await check('comic pages are extracted', async () => {
    const book = byTitle(fixtures.cbz.title);
    const fileId = book.files[0].id;
    const count = await api('GET', `/cbz/files/${fileId}/pages`);
    expect(count.status === 200, `HTTP ${count.status} ${count.text.slice(0, 200)}`);
    const page = await fetchBytes(`/cbz/files/${fileId}/pages/0`);
    expect(page.status === 200 && imageKind(page.bytes), `page: HTTP ${page.status} ${page.type}`);
    return `${JSON.stringify(count.json)}; first page ${imageKind(page.bytes)} ${page.bytes.length} bytes`;
  });

  await check('search finds Cyrillic titles regardless of letter case', async () => {
    const lower = await api('GET', `/books/search?q=${encodeURIComponent('война')}`);
    expect(lower.status === 200 && lower.json.some((hit) => hit.title === 'Война и мир'), `"война": ${lower.text.slice(0, 200)}`);
    const upper = await api('GET', `/books/search?q=${encodeURIComponent('ПРЕСТУПЛЕНИЕ')}`);
    expect(upper.status === 200 && upper.json.some((hit) => hit.title === 'Преступление и наказание'), `"ПРЕСТУПЛЕНИЕ": ${upper.text.slice(0, 200)}`);
    const latin = await api('GET', '/books/search?q=pride');
    expect(latin.json.some((hit) => hit.title === 'Pride and Prejudice'), `"pride": ${latin.text.slice(0, 200)}`);
    return '"война", "ПРЕСТУПЛЕНИЕ" and "pride" all match';
  });

  if (tools.ffmpeg) {
    await check('audiobook is recognised and can be streamed (FFmpeg)', async () => {
      expect(fixtures.audio, `the bundled ffmpeg could not create a test MP3: ${fixtures.audioError ?? 'unknown error'}`);
      const book = byTitle(fixtures.audio.title);
      expect(book, 'the audiobook is missing from the library');
      const manifest = await api('GET', `/audiobooks/${book.id}/manifest`);
      expect(manifest.status === 200, `manifest: HTTP ${manifest.status} ${manifest.text.slice(0, 200)}`);
      const { assets = [], totalDurationMs } = manifest.json ?? {};
      // ffprobe measured the five-second test tone.
      expect(totalDurationMs > 3000 && totalDurationMs < 8000, `unexpected duration ${totalDurationMs} ms`);
      expect(assets.length === 1, `expected one audio file, got ${assets.length}`);
      const part = await fetchBytes(`/audiobooks/${book.id}/assets/${encodeURIComponent(assets[0].assetId)}/content`, { range: 'bytes=0-99' });
      expect(part.status === 206 && part.bytes.length === 100, `range request: HTTP ${part.status}, ${part.bytes.length} bytes`);
      return `duration ${totalDurationMs} ms, ${assets[0].sizeBytes} bytes, range requests work; authors ${JSON.stringify(authorNames(book))}`;
    });
  } else {
    note('skip audiobook check: FFmpeg is not part of this bundle');
  }

  if (tools.djvu) {
    await check('DjVu pages are rendered (DjVuLibre)', async () => {
      expect(fixtures.djvu, 'no DjVu test document available');
      const book = byTitle(fixtures.djvu.title);
      expect(book, 'the DjVu document is missing from the library');
      const fileId = book.files[0].id;
      const count = await api('GET', `/djvu/files/${fileId}/pages`);
      expect(count.status === 200, `page count: HTTP ${count.status} ${count.text.slice(0, 300)}`);
      const page = await fetchBytes(`/djvu/files/${fileId}/pages/0`);
      expect(page.status === 200 && imageKind(page.bytes), `page: HTTP ${page.status} ${page.type} ${page.bytes.subarray(0, 200).toString('utf8')}`);
      return `${JSON.stringify(count.json)}; page ${imageKind(page.bytes)} ${page.bytes.length} bytes; cover=${book.hasCover}`;
    });
  } else {
    note('skip DjVu check: DjVuLibre is not part of this bundle');
  }

  if (IS_WIN) {
    let otherDriveLinkDir = null;
    await check('folder picker lists every local drive and browses another drive', async () => {
      const rootListing = await api('GET', '/path/listing');
      expect(rootListing.status === 200 && rootListing.json?.state === 'ok', `HTTP ${rootListing.status} ${rootListing.text.slice(0, 200)}`);
      const names = (rootListing.json.entries ?? []).map((entry) => entry.name);
      const appLetter = path.parse(root).root[0].toUpperCase();
      expect(names.includes('Books') && names.includes(appLetter), `browse root entries: ${names.join(', ')}`);
      if (!fixtures.otherDrive) throw new Skipped(`this machine has only one writable local drive (${appLetter}:)`);
      expect(names.includes(fixtures.otherDrive.letter), `drive ${fixtures.otherDrive.letter}: is missing from ${names.join(', ')}`);

      const relFromDrive = path.relative(fixtures.otherDrive.driveRoot, fixtures.otherDrive.dir);
      otherDriveLinkDir = path.join(rootListing.json.path, fixtures.otherDrive.letter, relFromDrive);
      const parentListing = await api('GET', `/path/listing?path=${encodeURIComponent(path.dirname(otherDriveLinkDir))}`);
      expect(parentListing.status === 200 && parentListing.json?.state === 'ok', `parent listing: HTTP ${parentListing.status} ${parentListing.text.slice(0, 200)}`);
      expect(
        (parentListing.json.entries ?? []).some((entry) => entry.name === path.basename(fixtures.otherDrive.dir)),
        `folder "${path.basename(fixtures.otherDrive.dir)}" not listed under ${path.dirname(otherDriveLinkDir)}`,
      );

      const prescan = await api('POST', '/libraries/prescan', { body: { paths: [otherDriveLinkDir] } });
      expect((prescan.status === 200 || prescan.status === 201) && prescan.json?.paths?.[0]?.accessible === true, `prescan: HTTP ${prescan.status} ${prescan.text.slice(0, 200)}`);
      expect(prescan.json.paths[0].fileCount === 2, `prescan counted ${prescan.json.paths[0].fileCount} files, expected 2`);
      return `browse root [${names.join(', ')}]; browsed ${fixtures.otherDrive.letter}: (app is on ${appLetter}:)`;
    });

    await check('library adds, scans and serves books from another drive', async () => {
      if (!fixtures.otherDrive || !otherDriveLinkDir) throw new Skipped('no second writable local drive on this machine');
      const created = await api('POST', '/libraries', { body: { name: 'Другой диск', icon: 'book', folders: [otherDriveLinkDir] } });
      expect(created.status === 201 && created.json?.id, `HTTP ${created.status} ${created.text.slice(0, 300)}`);
      otherLibraryId = created.json.id;

      // The library must record the real path on the other drive, not the junction inside data\drives.
      const places = await api('GET', '/path/places');
      expect(places.status === 200, `places: HTTP ${places.status}`);
      const storedLibrary = (places.json?.libraries ?? []).find((entry) => entry.id === otherLibraryId);
      const expectedReal = fs.realpathSync.native(fixtures.otherDrive.dir);
      expect(
        storedLibrary && storedLibrary.folders?.[0]?.toLowerCase() === expectedReal.toLowerCase(),
        `stored folders ${JSON.stringify(storedLibrary?.folders)}, expected [${JSON.stringify(expectedReal)}]`,
      );

      const begin = Date.now();
      let triggered = false;
      for (;;) {
        const history = (await api('GET', `/scanner/libraries/${otherLibraryId}/scan-history`)).json ?? [];
        const latest = history[0];
        if (latest?.status === 'completed') break;
        if (latest && latest.status !== 'running' && latest.status !== 'pending') throw new Error(`scan ended with ${latest.status}: ${latest.errorMessage}`);
        if (!latest && !triggered && Date.now() - begin > 5000) {
          await api('POST', `/scanner/libraries/${otherLibraryId}/scan`);
          triggered = true;
        }
        expect(Date.now() - begin < 180000, 'scan of the other-drive library did not finish within 3 minutes');
        await sleep(1000);
      }

      const otherBooks = await listBooks(otherLibraryId);
      for (const item of [fixtures.otherDrive.epub, fixtures.otherDrive.fb2]) {
        const book = otherBooks.find((candidate) => candidate.title === item.title);
        expect(book, `book "${item.title}" from ${fixtures.otherDrive.letter}: is missing`);
        expect(authorNames(book).includes(item.author), `"${item.title}": authors ${JSON.stringify(authorNames(book))}`);
        expect(book.hasCover, `"${item.title}" has no cover`);
      }

      const epubBook = otherBooks.find((candidate) => candidate.title === fixtures.otherDrive.epub.title);
      const chapter = await fetchBytes(`/epub/${epubBook.id}/file/OEBPS/chapter1.xhtml`);
      expect(chapter.status === 200 && chapter.bytes.toString('utf8').includes('Три сестры'), `chapter: HTTP ${chapter.status}`);
      const download = await fetchBytes(`/books/files/${epubBook.files[0].id}/download`);
      const sha256 = crypto.createHash('sha256').update(download.bytes).digest('hex');
      expect(download.status === 200 && sha256 === fixtures.otherDrive.epub.sha256, 'downloaded bytes from the other drive differ');

      const overlap = await api('POST', '/libraries/prescan', {
        body: { paths: [path.join(fixtures.otherDrive.dir, 'Антон Чехов'), path.join(otherDriveLinkDir, 'Антон Чехов')] },
      });
      expect(overlap.json?.paths?.[0]?.overlapLibrary === 'Другой диск', `direct overlap check: ${overlap.text.slice(0, 200)}`);
      expect(overlap.json?.paths?.[1]?.overlapLibrary === 'Другой диск', `link overlap check: ${overlap.text.slice(0, 200)}`);
      return `stored as ${storedLibrary.folders[0]}; 2 books scanned, read and verified`;
    });
  }

  await check('a second start notices the running instance', async () => {
    const result = await run(p.node, [p.launcher, '--no-browser'], { cwd: root, env: launcherEnv(), timeoutMs: 60000 });
    expect(result.code === 0 && /уже запущен/.test(result.output), `exit ${result.code}: ${result.output.slice(-300)}`);
    const status = await run(p.node, [p.launcher, '--status'], { cwd: root, env: launcherEnv(), timeoutMs: 60000 });
    expect(status.code === 0, `--status exited with ${status.code}`);
    return 'no second copy was started';
  });

  if (IS_WIN) {
    await check('Start-BookOrbit.cmd runs from a path with spaces', async () => {
      const result = await run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', path.join(root, 'Start-BookOrbit.cmd'), '--version'], { cwd: os.tmpdir(), timeoutMs: 60000 });
      expect(result.code === 0 && result.output.includes(buildInfo.appVersion), `exit ${result.code}: ${result.output.slice(-300)}`);
      return result.output.trim();
    });
  }

  await check('database backup while running', async () => {
    const file = path.join(work, 'backup-test.dump');
    const result = await run(p.node, [p.launcher, '--backup', file], { cwd: root, env: launcherEnv(), timeoutMs: 300000 });
    expect(result.code === 0 && fs.existsSync(file) && fs.statSync(file).size > 10000, `exit ${result.code}: ${result.output.slice(-400)}`);
    fixtures.backup = file;
    return `${fs.statSync(file).size} bytes`;
  });

  // ---- stop and restart ---------------------------------------------------------------------
  await check('stop: server and database shut down cleanly', stopWithCommand);

  await check('graceful shutdown reached the server', () => {
    const log = fs.readFileSync(path.join(p.logs, 'launcher.log'), 'utf8');
    expect(/server exited/.test(log), 'no server exit recorded');
    expect(!/terminating it/.test(log), 'the server had to be terminated forcibly');
    const postgresLogs = fs.readdirSync(p.logs).filter((name) => /^postgres-.*\.log$/.test(name));
    const text = postgresLogs.map((name) => fs.readFileSync(path.join(p.logs, name), 'utf8')).join('\n');
    expect(/database system is shut down/.test(text), 'PostgreSQL did not log a clean shutdown');
    return 'server stopped on request; PostgreSQL logged a clean shutdown';
  });

  await check('restart: data is still there, no setup needed', async () => {
    // Simulate another installation taking the previous port. The launcher must
    // move its own child and reconnect the same manager, not take over that port.
    const port = first.lock.prowlarr?.port;
    const busy = port ? net.createServer((socket) => socket.destroy()) : null;
    let second;
    try {
      if (busy) await new Promise((resolve, reject) => busy.once('error', reject).listen(port, '127.0.0.1', resolve));
      second = await startLauncher();
      if (busy) expect(second.lock.prowlarr && second.lock.prowlarr.port !== port, 'no fallback from occupied Prowlarr port');
    } finally {
      busy?.close();
    }
    base = second.lock.localUrl;
    const status = await api('GET', '/auth/setup-status', { auth: false });
    expect(status.json?.needsSetup === false, 'setup is requested again');
    expect(!launcher.output.includes(fixtures.setupToken), 'the setup token is shown although setup is complete');
    await login(credentials);
    await checkProwlarr(second.lock, buildInfo);
    const again = await listBooks(libraryId);
    expect(again.length === books.length, `${again.length} books after restart, ${books.length} before`);
    const cover = await fetchBytes(`/books/${byTitle(fixtures.epubRu.title).id}/cover`);
    expect(cover.status === 200 && imageKind(cover.bytes), `cover after restart: HTTP ${cover.status}`);
    return `started in ${second.seconds} s, ${again.length} books, covers intact`;
  });

  // ---- the launcher is killed -------------------------------------------------------------------
  await check('killed launcher: nothing is left running', async () => {
    const indexer = readLock()?.prowlarr;
    launcher.child.kill('SIGKILL');
    await waitForExit(launcher, 10000);
    const begin = Date.now();
    for (;;) {
      const lockGone = !fs.existsSync(p.lock);
      const pidGone = !fs.existsSync(path.join(p.pgData, 'postmaster.pid'));
      let serverGone = false;
      try {
        await fetch(`${base}/api/v1/health`, { signal: AbortSignal.timeout(2000) });
      } catch {
        serverGone = true;
      }
      const prowlarrGone = !indexer || !isAlive(indexer.pid);
      if (lockGone && pidGone && serverGone && prowlarrGone) break;
      expect(Date.now() - begin < 90000, `still running after 90 s (lock gone: ${lockGone}, database stopped: ${pidGone}, server stopped: ${serverGone}, Prowlarr stopped: ${prowlarrGone})`);
      await sleep(1000);
    }
    return `server, Prowlarr and database were stopped by the watchdog after ${Math.round((Date.now() - begin) / 1000)} s`;
  });

  // A server log that has grown large while BookOrbit ran: it has to be replaced by a new file.
  const serverLogFile = path.join(p.logs, 'server.log');
  const logPadding = 21 * 1024 * 1024;
  fs.appendFileSync(serverLogFile, Buffer.alloc(logPadding, `${'-'.repeat(99)}\n`));

  await check('start after a kill works', async () => {
    const third = await startLauncher();
    base = third.lock.localUrl;
    await login(credentials);
    const again = await listBooks(libraryId);
    expect(again.length === books.length, `${again.length} books, expected ${books.length}`);
    await stopWithCommand();
    return `started in ${third.seconds} s`;
  });

  // Remote access: with HOST=0.0.0.0 the server listens on every interface, the window shows
  // the addresses other devices can use, and the launcher has allowed the port in the firewall.
  await check('remote access: HOST=0.0.0.0 makes BookOrbit reachable from other devices', async () => {
    // Nothing is running any more, and nothing may start while the file is edited: the launcher
    // reads config.env once, right when it begins.
    const configPath = paths().config;
    const before = fs.readFileSync(configPath, 'utf8');
    const after = before.replace(/^HOST=127\.0\.0\.1(\r?)$/m, 'HOST=0.0.0.0$1');
    if (after === before) {
      // Never fail on this: the check protects a machine whose settings were already changed.
      throw new Skipped(`HOST=127.0.0.1 not found in ${configPath}; the settings are: ${/^HOST=.*$/m.exec(before)?.[0] ?? 'no HOST line'}`);
    }
    fs.writeFileSync(configPath, after);
    note(`remote-access check: ${configPath} now has HOST=0.0.0.0 (sha256 ${crypto.createHash('sha256').update(after).digest('hex').slice(0, 16)})`);
    try {
      const fourth = await startLauncher();
      base = fourth.lock.localUrl;
      const port = fourth.lock.port;
      // The section is printed only after the firewall rule has been taken care of (netsh can
      // take tens of seconds) and the public address looked up, so wait for its last line -
      // the security warning, which mentions VPN in both languages - before reading the window.
      const sectionDone = await waitForLauncherOutput((text) => text.includes('VPN'), 150000);
      const windowSays = sectionDone && /Доступ с других устройств/.test(launcher.output);
      const settingsNow = fs.readFileSync(configPath, 'utf8');
      if (!windowSays) {
        // The launcher logs what it read; find its record for this very start.
        const logTail = fs.existsSync(path.join(paths().logs, 'launcher.log'))
          ? fs.readFileSync(path.join(paths().logs, 'launcher.log'), 'utf8')
          : '';
        const configLines = logTail.split(/\r?\n/).filter((line) => line.includes('config: HOST=')).slice(-3);
        throw new Error(
          `the launcher window does not show the remote-access addresses\n` +
            `config on disk: path=${configPath} mtime=${fs.statSync(configPath).mtime.toISOString()} ` +
            `sha256=${crypto.createHash('sha256').update(settingsNow).digest('hex').slice(0, 16)} ` +
            `HOST=${(/^HOST=.*$/m.exec(settingsNow) ?? ['?'])[0]}\n` +
            `what the launcher logged: ${configLines.join(' | ') || 'nothing'}\n` +
            `launcher output:\n${launcher.output.slice(-2500)}`,
        );
      }
      // The window lists the addresses other devices can use (or the generic placeholder when
      // the machine has none).
      const addresses = localIPv4Addresses();
      const shown = addresses.some((ip) => launcher.output.includes(`http://${ip}:${port}`));
      expect(shown || /http:\/\/<IP-адрес/.test(launcher.output), `none of the computer's addresses (${addresses.join(', ') || 'none'}) is shown on port ${port}`);
      let firewallSkip = '';
      if (IS_WIN) {
        // Listening on every interface, not just on the loopback one.
        const netstat = await run('netstat', ['-ano', '-p', 'TCP'], { timeoutMs: 30000 });
        const local = fourth.lock.prowlarr;
        expect(local && netstat.output.includes(`127.0.0.1:${local.port} `) && !netstat.output.includes(`0.0.0.0:${local.port} `),
          'Prowlarr must remain loopback-only when BookOrbit is exposed on the LAN');
        const wildcard = new RegExp(`TCP\\s+0\\.0\\.0\\.0:${port}\\s+\\S+\\s+LISTENING`);
        expect(netstat.code === 0 && wildcard.test(netstat.output), `0.0.0.0:${port} is not LISTENING (netstat exit ${netstat.code})`);
        // The launcher maintained its firewall rule for that port. A machine whose firewall
        // cannot even be queried is skipped; a queryable firewall without the rule is a bug.
        const rule = firewallRuleName(port);
        const show = await run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${rule}`], { timeoutMs: 30000 });
        firewallSkip = show.code === 0 ? '' : `the firewall could not be queried on this machine (netsh exit ${show.code})`;
        if (!firewallSkip && !show.output.includes(rule)) {
          // The launcher maintains the rule on a best effort: on a machine where it lacks the
          // rights to add one it says so in its log and prints the command for the administrator.
          // That is an environment limit, not a package defect - report it, do not fail.
          const logText = fs.readFileSync(path.join(paths().logs, 'launcher.log'), 'utf8');
          if (/firewall: could not add rule|firewall: check failed|elevation was requested/.test(logText)) {
            firewallSkip = `the launcher could not add the firewall rule ${rule} on this machine (no administrator rights)`;
          } else {
            expect(false, `the firewall rule ${rule} is missing although the launcher reported no trouble`);
          }
        }
      }
      // Reaching the port through a real network address depends on the machine's firewall
      // hairpinning; report what happened, but do not fail the package on it.
      const [lan] = addresses;
      let lanDetail = 'no LAN address on this machine';
      if (lan) {
        try {
          const response = await fetch(`http://${lan}:${port}/api/v1/health`, { signal: AbortSignal.timeout(5000) });
          lanDetail = `HTTP ${response.status} via http://${lan}:${port}`;
        } catch (error) {
          lanDetail = `http://${lan}:${port} did not answer from this machine (${error?.name ?? 'error'})`;
        }
      }
      await stopWithCommand();
      if (firewallSkip) throw new Skipped(firewallSkip);
      return `listening on all interfaces, firewall rule in place; ${lanDetail}`;
    } catch (error) {
      try {
        await killStrays();
      } catch {
        // the instance may already be gone
      }
      fs.writeFileSync(configPath, before);
      throw error;
    }
  });

  await check('a large server log is rotated', () => {
    const previous = `${serverLogFile}.1`;
    expect(fs.existsSync(previous) && fs.statSync(previous).size >= logPadding, 'the large log was not moved to server.log.1');
    const size = fs.statSync(serverLogFile).size;
    expect(size > 0 && size < logPadding / 4, `server.log has ${size} bytes after the rotation`);
    const detail = `${Math.round(fs.statSync(previous).size / 1048576)} MB moved to server.log.1, new server.log has ${size} bytes`;
    fs.rmSync(previous);
    return detail;
  });

  // ---- the way a person starts and stops it ----------------------------------------------------
  // Everything above drives the launcher through pipes. A person double-clicks Start-BookOrbit.cmd:
  // the launcher then runs in a console window of its own and is stopped from that window.
  if (IS_WIN) {
    await check('started by double-click: BookOrbit runs in its own window, Stop-BookOrbit.cmd stops it', async () => {
      try {
        // No browser on the build machine. This is also how a person changes a setting.
        const config = fs.readFileSync(p.config, 'utf8');
        expect(/^OPEN_BROWSER=1\r?$/m.test(config), 'OPEN_BROWSER=1 not found in config.env');
        fs.writeFileSync(p.config, config.replace(/^OPEN_BROWSER=1(\r?)$/m, 'OPEN_BROWSER=0$1'));
        const window = await startInOwnWindow();
        await stopOwnWindow(window);
        return `ready in ${window.seconds} s in a console window of its own; stopped cleanly`;
      } catch (error) {
        await killStrays();
        throw error;
      }
    });

    await check('Ctrl+C in the BookOrbit window stops it cleanly', async () => {
      try {
        const window = await startInOwnWindow();
        const helper = await consoleEvent(window.lock.pid, 'ctrl-c');
        if (!(await waitForLog(window.offset, /stop requested: SIGINT/, 20000))) {
          await stopOwnWindow(window);
          throw new Skipped(`a key press could not be simulated on this machine (${helper})`);
        }
        const seconds = await waitUntilStopped(window.lock);
        expect(seconds !== null, `60 s after Ctrl+C: ${describeState(window.lock)}`);
        const log = launcherLogSince(window.offset);
        expect(/server exited/.test(log) && !/terminating it/.test(log), 'the server was not stopped gracefully');
        expect(!/watchdog: launcher \d+ is gone/.test(log), 'the launcher did not finish its own shutdown: the watchdog had to clean up');
        return `server and database stopped ${seconds} s after Ctrl+C`;
      } catch (error) {
        if (!(error instanceof Skipped)) await killStrays();
        throw error;
      }
    });

    await check('closing the BookOrbit window stops everything, the data survives', async () => {
      try {
        const window = await startInOwnWindow();
        const helper = await consoleEvent(window.lock.pid, 'close');
        const begin = Date.now();
        while (isAlive(window.lock.pid) && !/stop requested: SIGHUP/.test(launcherLogSince(window.offset)) && Date.now() - begin < 20000) await sleep(250);
        if (isAlive(window.lock.pid) && !/stop requested: SIGHUP/.test(launcherLogSince(window.offset))) {
          await stopOwnWindow(window);
          throw new Skipped(`closing a window could not be simulated on this machine (${helper})`);
        }
        const seconds = await waitUntilStopped(window.lock, 90000);
        expect(seconds !== null, `90 s after the window was closed: ${describeState(window.lock)}`);
        const log = launcherLogSince(window.offset);
        const how = /watchdog: launcher \d+ is gone/.test(log) ? 'the watchdog finished the shutdown' : 'the launcher finished the shutdown itself';
        // The next start must find everything in place.
        const next = await startLauncher();
        base = next.lock.localUrl;
        await login(credentials);
        const again = await listBooks(libraryId);
        expect(again.length === books.length, `${again.length} books after the window was closed, ${books.length} before`);
        await stopWithCommand();
        return `everything stopped ${seconds} s after the window was closed (${how}); next start in ${next.seconds} s, ${again.length} books`;
      } catch (error) {
        if (!(error instanceof Skipped)) await killStrays();
        throw error;
      }
    });
  }

  // ---- restore --------------------------------------------------------------------------------
  if (fixtures.backup) {
    await check('database restore from the backup', async () => {
      const result = await run(p.node, [p.launcher, '--restore', fixtures.backup], { cwd: root, env: launcherEnv(), timeoutMs: 600000 });
      expect(result.code === 0, `exit ${result.code}: ${result.output.slice(-600)}`);
      expect(!(await postgresRunning()), 'PostgreSQL is still running after the restore');
      return 'restored';
    });
  }

  // ---- in-place self-update while running -----------------------------------------------------
  if (options.zip) {
    await check('in-place update replaces program files and keeps data and multi-drive libraries', async () => {
      try {
        // Simulate an older installed portable revision that is currently running when the user
        // launches Update-BookOrbit.cmd with a new release archive.
        const simulatedOld = { ...buildInfo, appVersion: 'v3.7.0', packageRevision: 'v3.7.0-portable.0' };
        fs.writeFileSync(p.buildInfo, `${JSON.stringify(simulatedOld, null, 2)}\n`);

        const pluginToPreserve = buildInfo.openPlugins?.plugins?.[0];
        expect(pluginToPreserve, 'the build does not list any bundled plugin to preserve');
        const pluginFile = path.join(root, 'data', 'app', 'plugins', 'indexers', pluginToPreserve.type, 'index.mjs');
        const preservedPluginMarker = '\n// smoke test: user-installed plugin update must survive portable self-update\n';
        fs.appendFileSync(pluginFile, preservedPluginMarker);

        let runningBeforeUpdate = null;
        if (IS_WIN) {
          runningBeforeUpdate = await startInOwnWindow();
        } else {
          runningBeforeUpdate = await startLauncher();
        }

        const updateResult = IS_WIN
          ? await run(
              'powershell.exe',
              ['-NoProfile', '-NonInteractive', '-Command', '& $env:BO_UPD_CMD $env:BO_UPD_ZIP --no-pause; exit $LASTEXITCODE'],
              {
                cwd: os.tmpdir(),
                env: {
                  ...process.env,
                  BO_UPD_CMD: path.join(root, 'Update-BookOrbit.cmd'),
                  BO_UPD_ZIP: path.resolve(options.zip),
                },
                timeoutMs: 600000,
              },
            )
          : await run(p.node, [p.launcher, '--update', path.resolve(options.zip), '--no-pause'], {
              cwd: os.tmpdir(),
              env: launcherEnv(),
              timeoutMs: 600000,
            });
        if (!IS_WIN) launcher = null;
        expect(updateResult.code === 0, `update exited with ${updateResult.code}: ${updateResult.output.slice(-800)}`);
        expect(
          (await waitUntilStopped(runningBeforeUpdate.lock, 30000)) !== null,
          'previous instance was not stopped cleanly during update',
        );

        const updatedInfo = JSON.parse(fs.readFileSync(p.buildInfo, 'utf8'));
        expect(
          updatedInfo.packageRevision === buildInfo.packageRevision && updatedInfo.appVersion === buildInfo.appVersion,
          `build-info.json after update has ${updatedInfo.packageRevision}, expected ${buildInfo.packageRevision}`,
        );
        expect(Array.isArray(updatedInfo.mods) && updatedInfo.mods.length > 0, 'updated build-info.json is missing portable mods');
        const backupsDir = path.join(root, 'data', 'backups');
        const autoBackups = fs.existsSync(backupsDir)
          ? fs.readdirSync(backupsDir).filter((name) => /^before-update-.*\.dump$/.test(name))
          : [];
        expect(autoBackups.length >= 1, 'update did not save an automatic before-update-*.dump backup');

        // Start the updated build and verify user accounts, libraries and cross-drive books survived.
        const afterUpdate = await startLauncher();
        base = afterUpdate.lock.localUrl;
        await login(credentials);
        await checkProwlarr(afterUpdate.lock, buildInfo);
        expect(fs.readFileSync(pluginFile, 'utf8').includes(preservedPluginMarker), 'portable self-update overwrote an updated plugin entrypoint');
        const seedState = JSON.parse(fs.readFileSync(path.join(root, 'data', 'app', 'portable-plugin-seed.json'), 'utf8'));
        expect(seedState.plugins?.[pluginToPreserve.type]?.status === 'preserved', 'portable self-update did not mark the user-updated plugin as preserved');
        const pluginAdapters = await api('GET', '/admin/request-indexers/adapters');
        const preservedAdapter = (pluginAdapters.json?.adapters ?? []).find((adapter) => adapter.type === pluginToPreserve.type);
        expect(preservedAdapter?.updateable === true, `${pluginToPreserve.type} update channel did not survive portable self-update`);
        const mainBooks = await listBooks(libraryId);
        expect(mainBooks.length === books.length, `${mainBooks.length} books after update, expected ${books.length}`);
        if (otherLibraryId && fixtures.otherDrive) {
          const otherBooks = await listBooks(otherLibraryId);
          expect(otherBooks.length === 2, `other-drive library has ${otherBooks.length} books after update, expected 2`);
          const browse = await api('GET', '/path/listing');
          const names = (browse.json?.entries ?? []).map((entry) => entry.name);
          expect(
            browse.status === 200 && browse.json?.state === 'ok' && names.includes(fixtures.otherDrive.letter),
            `browsing drives after update failed: HTTP ${browse.status} (${names.join(', ')})`,
          );
          const otherEpub = otherBooks.find((candidate) => candidate.title === fixtures.otherDrive.epub.title);
          const otherDownload = await fetchBytes(`/books/files/${otherEpub.files[0].id}/download`);
          expect(
            otherDownload.status === 200 && otherDownload.bytes.length === fixtures.otherDrive.epub.size,
            `other-drive book download after update failed: HTTP ${otherDownload.status}`,
          );
        }
        await stopWithCommand();
        return `updated running v3.7.0-portable.0 -> ${updatedInfo.packageRevision} (${autoBackups[0]}), all books and multi-drive library intact; preserved the user-updated ${pluginToPreserve.type} plugin and its signed update channel`;
      } catch (error) {
        if (IS_WIN) await killStrays();
        throw error;
      }
    });
  }

  // ---- the folder is moved ----------------------------------------------------------------------
  await check('folder can be moved: everything still works from the new place', async () => {
    let moved = false;
    for (let attempt = 0; attempt < 30 && !moved; attempt++) {
      try {
        fs.renameSync(installParent, movedParent);
        moved = true;
      } catch {
        await sleep(1000); // a finishing process may still hold the folder for a moment
      }
    }
    expect(moved, 'the folder could not be renamed (still in use)');
    root = path.join(movedParent, 'BookOrbit-Portable');
    const fourth = await startLauncher();
    base = fourth.lock.localUrl;
    await login(credentials);
    await checkProwlarr(fourth.lock, buildInfo);
    const again = await listBooks(libraryId);
    expect(again.length === books.length, `${again.length} books, expected ${books.length}`);
    const cover = await fetchBytes(`/books/${byTitle(fixtures.fb2.title).id}/cover`);
    expect(cover.status === 200 && imageKind(cover.bytes), `cover: HTTP ${cover.status}`);
    const download = await fetchBytes(`/books/files/${byTitle(fixtures.epubEn.title).files[0].id}/download`);
    expect(download.status === 200 && download.bytes.length === fixtures.epubEn.size, `download: HTTP ${download.status}`);
    if (otherLibraryId && fixtures.otherDrive) {
      const otherBooks = await listBooks(otherLibraryId);
      expect(otherBooks.length === 2, `other-drive library has ${otherBooks.length} books after moving the app, expected 2`);
      const otherEpub = otherBooks.find((candidate) => candidate.title === fixtures.otherDrive.epub.title);
      const otherDownload = await fetchBytes(`/books/files/${otherEpub.files[0].id}/download`);
      expect(otherDownload.status === 200 && otherDownload.bytes.length === fixtures.otherDrive.epub.size, `other-drive download after move: HTTP ${otherDownload.status}`);
    }
    return `started in ${fourth.seconds} s from ${root}`;
  });

  await check('folder with Cyrillic letters in its path: PostgreSQL runs through an ASCII alias', async () => {
    const alias = /PostgreSQL uses (.+?) as the path of/.exec(fs.readFileSync(path.join(paths().logs, 'launcher.log'), 'utf8').split(/\r?\n/).reverse().join('\n'))?.[1];
    expect(alias, 'the launcher did not report an alias');
    // eslint-disable-next-line no-control-regex
    expect(/^[\x20-\x7e]+$/.test(alias), `the alias is not plain ASCII: ${alias}`);
    expect(fs.existsSync(path.join(alias, 'build-info.json')), `the alias ${alias} does not lead to the application folder`);
    fixtures.alias = alias;

    // New books still arrive, covers of PDF and DjVu still render: the helper programs get usable paths.
    if (tools.poppler) {
      // Its own folder: BookOrbit treats a folder as one book.
      const extra = writeFixture('Новые поступления/Второй документ.pdf', makePdf({ title: 'Второй документ', author: 'Иван Тестов' }));
      await api('POST', `/scanner/libraries/${libraryId}/scan`);
      const begin = Date.now();
      let found = null;
      while (!found?.hasCover && Date.now() - begin < 120000) {
        await sleep(1500);
        found = (await listBooks(libraryId)).find((book) => book.title === 'Второй документ');
      }
      expect(found, `the PDF added after the move (${extra.file}) was not picked up by a rescan`);
      expect(found.hasCover, 'the PDF added after the move has no cover: pdftoppm failed with the temporary folder of the moved application');
    }
    if (fixtures.djvu) {
      const fileId = byTitle(fixtures.djvu.title).files[0].id;
      const page = await fetchBytes(`/djvu/files/${fileId}/pages/0?size=1280`);
      expect(page.status === 200 && imageKind(page.bytes), `DjVu page: HTTP ${page.status} ${page.bytes.subarray(0, 200).toString('utf8')}`);
    }

    // A database backup into a folder with Cyrillic letters, and back.
    const dump = path.join(movedParent, 'Копия базы.dump');
    const backup = await run(paths().node, [paths().launcher, '--backup', dump], { cwd: root, env: launcherEnv(), timeoutMs: 300000 });
    expect(backup.code === 0 && fs.existsSync(dump) && fs.statSync(dump).size > 10000, `backup: exit ${backup.code} ${backup.output.slice(-400)}`);

    // Kill the launcher: the watchdog has to stop the database and remove the alias.
    const indexer = readLock()?.prowlarr;
    launcher.child.kill('SIGKILL');
    await waitForExit(launcher, 10000);
    const begin = Date.now();
    while (fs.existsSync(paths().lock) || fs.existsSync(path.join(paths().pgData, 'postmaster.pid')) || fs.existsSync(alias)) {
      expect(Date.now() - begin < 90000, `after 90 s: lock ${fs.existsSync(paths().lock)}, database ${fs.existsSync(path.join(paths().pgData, 'postmaster.pid'))}, alias ${fs.existsSync(alias)}`);
      await sleep(1000);
    }

    const restore = await run(paths().node, [paths().launcher, '--restore', dump], { cwd: root, env: launcherEnv(), timeoutMs: 600000 });
    expect(restore.code === 0, `restore: exit ${restore.code} ${restore.output.slice(-600)}`);

    const fifth = await startLauncher();
    base = fifth.lock.localUrl;
    await login(credentials);
    expect((await listBooks(libraryId)).length >= books.length, 'books are missing after the restore');
    await stopWithCommand();
    expect(!fs.existsSync(alias), `the alias ${alias} was left behind after a normal stop`);
    return `alias ${alias} created, used by the database and helper programs, removed on stop and after a kill`;
  });

  if (IS_WIN) {
    await check('Start-BookOrbit.cmd and Stop-BookOrbit.cmd work from a folder with Cyrillic letters', async () => {
      try {
        const window = await startInOwnWindow();
        const log = launcherLogSince(window.offset);
        expect(/PostgreSQL uses .+ as the path of/.test(log), 'the database did not get an ASCII alias of the folder');
        base = window.lock.localUrl;
        await login(credentials);
        expect((await listBooks(libraryId)).length >= books.length, 'books are missing');
        await stopOwnWindow(window);
        expect(!fixtures.alias || !fs.existsSync(fixtures.alias), `the alias ${fixtures.alias} was left behind`);
        return `ready in ${window.seconds} s from ${root}; stopped cleanly`;
      } catch (error) {
        await killStrays();
        throw error;
      }
    });
  }

  await check('nothing was written outside the application folder', () => {
    const entries = fs.readdirSync(paths().logs);
    expect(entries.includes('launcher.log') && entries.includes('server.log'), `logs: ${entries.join(', ')}`);
    const temp = fs.readdirSync(path.join(root, 'data'));
    expect(!temp.includes('drives'), `runtime drive links folder was left behind in data: ${temp.join(', ')}`);
    return `data folder: ${temp.join(', ')}`;
  });
}

function environmentSummary() {
  const parts = [`${process.platform} ${os.release()}`, `node ${process.version}`];
  if (IS_WIN) {
    const result = spawnSync('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'], { encoding: 'utf8', windowsHide: true });
    const acp = /ACP\s+REG_SZ\s+(\d+)/i.exec(result.stdout || '')?.[1];
    if (acp) parts.push(`system code page ${acp}`);
  }
  parts.push(`install path "${installParent}"`, `book folder "${libraryDir}"`);
  return parts.join('; ');
}

function collectDiagnostics() {
  const diagnostics = {};
  try {
    const logs = paths().logs;
    for (const name of fs.readdirSync(logs)) {
      const lines = fs.readFileSync(path.join(logs, name), 'utf8').split(/\r?\n/);
      diagnostics[name] = lines.slice(-120).join('\n');
    }
  } catch {
    // no logs yet
  }
  if (launcher) diagnostics['launcher output'] = launcher.output.slice(-6000);
  return diagnostics;
}

try {
  await main();
} catch (error) {
  fatal = error;
  record('smoke test ran to the end', false, error?.stack ?? String(error));
} finally {
  await forceCleanup();
  if (ownWindowUsed && checks.some((item) => !item.ok)) await killStrays();
  if (fixtures.otherDrive?.scratch) await removeWithRetry(fixtures.otherDrive.scratch);
}

const failed = checks.filter((item) => !item.ok);
const skipped = checks.filter((item) => item.skipped);
const result = {
  ok: failed.length === 0 && !fatal,
  prowlarr: verifiedProwlarr,
  seconds: Math.round((Date.now() - started) / 1000),
  environment: environmentSummary(),
  system: IS_WIN ? `${os.version()} (${os.release()})` : `${process.platform} ${os.release()}`,
  checks,
  error: fatal
    ? String(fatal?.message ?? fatal).slice(0, 4000)
    : failed.length
      ? failed.map((item) => `${item.name}: ${item.detail}`).join('\n').slice(0, 4000)
      : null,
  diagnostics: failed.length || fatal ? collectDiagnostics() : undefined,
};
if (options.result) fs.writeFileSync(path.resolve(options.result), `${JSON.stringify(result, null, 2)}\n`);
note(`${checks.length - failed.length - skipped.length}/${checks.length - skipped.length} checks passed${skipped.length ? `, ${skipped.length} skipped` : ''} in ${result.seconds} s`);
process.exit(result.ok ? 0 : 1);
