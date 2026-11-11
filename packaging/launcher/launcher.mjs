// Portable launcher for the Windows BookOrbit build (unofficial packaging).
// Starts the bundled PostgreSQL, applies database migrations, runs the server and
// shuts everything down again. Node built-ins only - no dependencies.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';
const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..', '..');

const DIR = {
  app: path.join(ROOT, 'app'),
  runtime: path.join(ROOT, 'runtime'),
  pgBin: path.join(ROOT, 'runtime', 'pgsql', 'bin'),
  tools: path.join(ROOT, 'runtime', 'tools'),
  data: path.join(ROOT, 'data'),
  pgData: path.join(ROOT, 'data', 'pgdata'),
  appData: path.join(ROOT, 'data', 'app'),
  logs: path.join(ROOT, 'data', 'logs'),
  tmp: path.join(ROOT, 'data', 'tmp'),
  drives: path.join(ROOT, 'data', 'drives'),
  backups: path.join(ROOT, 'data', 'backups'),
  books: path.join(ROOT, 'books'),
};
const FILE = {
  config: path.join(DIR.data, 'config.env'),
  // Exists only while initdb runs: a leftover means the first start was interrupted.
  initMarker: path.join(DIR.data, 'pgdata.initializing'),
  lock: path.join(DIR.data, 'launcher.lock'),
  stopRequest: path.join(DIR.data, 'stop.request'),
  launcherLog: path.join(DIR.logs, 'launcher.log'),
  serverLog: path.join(DIR.logs, 'server.log'),
  pgStartLog: path.join(DIR.logs, 'postgres-startup.log'),
  buildInfo: path.join(ROOT, 'build-info.json'),
  preload: path.join(path.dirname(SELF), 'server-preload.cjs'),
};

const DB_USER = 'bookorbit';
const DB_NAME = 'bookorbit';
const DEFAULT_APP_PORT = 3000;
const DEFAULT_PG_PORT = 54329;
/** Keys in config.env that configure the launcher and are not handed to the server. */
const LAUNCHER_ONLY_KEYS = new Set(['POSTGRES_PASSWORD', 'POSTGRES_PORT', 'OPEN_BROWSER', 'LAUNCHER_LANG']);
/** Server variables the launcher owns; values in config.env are ignored. */
const MANAGED_KEYS = new Set(['NODE_ENV', 'DATABASE_URL', 'APP_DATA_PATH', 'APP_VERSION']);

// ---------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------

const MESSAGES = {
  ru: {
    title: (v) => `BookOrbit ${v} — портативная сборка для Windows (неофициальная)`,
    folder: (p) => `Папка программы: ${p}`,
    libraryFolderFailed: (p) => `Не удалось подготовить папку со ссылками на диски:\n  ${p}`,
    help: [
      'Использование: Start-BookOrbit.cmd [параметры]',
      '',
      '  (без параметров)   запустить BookOrbit',
      '  --stop             остановить запущенный BookOrbit',
      '  --status           показать, запущен ли BookOrbit',
      '  --backup [файл]    сохранить резервную копию базы данных',
      '  --restore <файл>   восстановить базу данных из резервной копии',
      '  --no-browser       не открывать браузер',
      '  --verbose          показывать журнал сервера в этом окне',
      '  --version          показать версию',
    ].join('\n'),
    stepDb: 'Запуск базы данных PostgreSQL…',
    stepInitDb: 'Первый запуск: создаю базу данных (это может занять минуту)…',
    stepMigrate: 'Проверка структуры базы данных…',
    stepServer: 'Запуск сервера BookOrbit…',
    ok: 'готово',
    okPort: (p) => `готово (порт ${p})`,
    ready: 'BookOrbit запущен.',
    address: (u) => `  Адрес:  ${u}`,
    lanHint: (p) => `  Доступ с других устройств: http://<IP-адрес этого компьютера>:${p}`,
    setupTitle: '  Первый запуск: в браузере откроется создание учётной записи администратора.',
    setupToken: (tok) => `  Код установки (поле «Setup token»):  ${tok}`,
    setupClipboard: '  Код уже скопирован в буфер обмена — вставьте его через Ctrl+V.',
    howToStop: '  Чтобы остановить BookOrbit, нажмите Ctrl+C или закройте это окно.',
    stopping: 'Останавливаю BookOrbit…',
    stopped: 'BookOrbit остановлен.',
    alreadyRunning: (u) => `BookOrbit уже запущен: ${u}`,
    alreadyStarting: 'BookOrbit уже запускается в другом окне. Подождите немного.',
    notRunning: 'BookOrbit не запущен.',
    stopRequested: 'Отправлен запрос на остановку, жду завершения…',
    stopTimeout: 'Не удалось дождаться остановки. Закройте окно BookOrbit вручную.',
    statusRunning: (u) => `BookOrbit запущен: ${u}`,
    portBusy: (p, f) =>
      `Порт ${p} уже занят другой программой.\nУкажите другой порт в строке PORT= файла\n  ${f}\nи запустите BookOrbit снова.`,
    pathAliasFailed: (p) =>
      `Путь к папке программы содержит нелатинские символы:\n  ${p}\n` +
      'Для такой папки BookOrbit создаёт служебную ссылку с латинским именем, но сейчас это не удалось.\n' +
      'Переместите папку программы на локальный диск в путь из латинских букв и цифр, например C:\\BookOrbit.',
    notWritable: (p) => `Нет прав на запись в папку:\n  ${p}\nПереместите программу в папку, доступную для записи (не в Program Files).`,
    missingFile: (p) => `Не найден файл:\n  ${p}\nПохоже, архив распакован не полностью. Распакуйте его заново целиком.`,
    pgMajorMismatch: (have, need) =>
      `База данных в папке data создана PostgreSQL ${have}, а в этой сборке PostgreSQL ${need}.\n` +
      'Прямое обновление между основными версиями невозможно. В старой сборке выполните\n' +
      '  Start-BookOrbit.cmd --backup\nзатем в новой сборке (с пустой папкой data\\pgdata):\n  Start-BookOrbit.cmd --restore <файл>',
    initDbFailed: 'Не удалось создать базу данных.',
    pgStartFailed: 'Не удалось запустить PostgreSQL.',
    migrateFailed: 'Не удалось обновить структуру базы данных.',
    serverStartFailed: 'Сервер BookOrbit не запустился.',
    serverCrashed: (code) => `Сервер BookOrbit неожиданно завершился (код ${code}).`,
    seeLog: (p) => `Подробности в журнале: ${p}`,
    lastLines: 'Последние строки журнала:',
    pressAnyKey: 'Нажмите любую клавишу, чтобы закрыть окно…',
    backupDone: (p) => `Резервная копия базы данных сохранена:\n  ${p}`,
    backupNote: 'Обложки и прочие файлы приложения лежат в папке data\\app — скопируйте её отдельно.',
    backupFailed: 'Не удалось создать резервную копию.',
    restoreNeedsFile: 'Укажите файл резервной копии: --restore <файл>',
    restoreNoFile: (p) => `Файл не найден: ${p}`,
    restoreStopFirst: 'Сначала остановите BookOrbit (закройте его окно или выполните Stop-BookOrbit.cmd).',
    restoreRunning: 'Восстанавливаю базу данных…',
    restoreDone: 'База данных восстановлена. Теперь можно запускать BookOrbit.',
    restoreFailed: 'Не удалось восстановить базу данных.',
    staleCleanup: 'Обнаружены остатки прошлого запуска — привожу в порядок…',
    unexpected: 'Непредвиденная ошибка:',
  },
  en: {
    title: (v) => `BookOrbit ${v} - portable build for Windows (unofficial)`,
    folder: (p) => `Application folder: ${p}`,
    libraryFolderFailed: (p) => `Could not prepare the drive links folder:\n  ${p}`,
    help: [
      'Usage: Start-BookOrbit.cmd [options]',
      '',
      '  (no options)       start BookOrbit',
      '  --stop             stop a running BookOrbit',
      '  --status           tell whether BookOrbit is running',
      '  --backup [file]    save a backup of the database',
      '  --restore <file>   restore the database from a backup',
      '  --no-browser       do not open the browser',
      '  --verbose          show the server log in this window',
      '  --version          print the version',
    ].join('\n'),
    stepDb: 'Starting the PostgreSQL database...',
    stepInitDb: 'First run: creating the database (this can take a minute)...',
    stepMigrate: 'Checking the database schema...',
    stepServer: 'Starting the BookOrbit server...',
    ok: 'done',
    okPort: (p) => `done (port ${p})`,
    ready: 'BookOrbit is running.',
    address: (u) => `  Address:  ${u}`,
    lanHint: (p) => `  From other devices: http://<this computer's IP address>:${p}`,
    setupTitle: '  First run: the browser opens the administrator account setup.',
    setupToken: (tok) => `  Setup token:  ${tok}`,
    setupClipboard: '  The token is already in the clipboard - paste it with Ctrl+V.',
    howToStop: '  To stop BookOrbit press Ctrl+C or close this window.',
    stopping: 'Stopping BookOrbit...',
    stopped: 'BookOrbit stopped.',
    alreadyRunning: (u) => `BookOrbit is already running: ${u}`,
    alreadyStarting: 'BookOrbit is already starting in another window. Please wait.',
    notRunning: 'BookOrbit is not running.',
    stopRequested: 'Stop requested, waiting...',
    stopTimeout: 'Timed out waiting for BookOrbit to stop. Close its window manually.',
    statusRunning: (u) => `BookOrbit is running: ${u}`,
    portBusy: (p, f) => `Port ${p} is already used by another program.\nSet another port in the PORT= line of\n  ${f}\nand start BookOrbit again.`,
    pathAliasFailed: (p) =>
      `The application folder path contains non-Latin characters:\n  ${p}\n` +
      'For such a folder BookOrbit creates a helper link with a plain name, but that failed.\n' +
      'Move the application folder to a local disk, to a path made of Latin letters and digits, for example C:\\BookOrbit.',
    notWritable: (p) => `Cannot write to the folder:\n  ${p}\nMove the application to a writable folder (not Program Files).`,
    missingFile: (p) => `File not found:\n  ${p}\nThe archive seems to be extracted only partially. Extract all of it again.`,
    pgMajorMismatch: (have, need) =>
      `The database in the data folder was created by PostgreSQL ${have}; this build ships PostgreSQL ${need}.\n` +
      'Major versions cannot be upgraded in place. In the old build run\n' +
      '  Start-BookOrbit.cmd --backup\nthen in the new build (with an empty data\\pgdata folder):\n  Start-BookOrbit.cmd --restore <file>',
    initDbFailed: 'Could not create the database.',
    pgStartFailed: 'Could not start PostgreSQL.',
    migrateFailed: 'Could not update the database schema.',
    serverStartFailed: 'The BookOrbit server did not start.',
    serverCrashed: (code) => `The BookOrbit server exited unexpectedly (code ${code}).`,
    seeLog: (p) => `See the log for details: ${p}`,
    lastLines: 'Last log lines:',
    pressAnyKey: 'Press any key to close this window...',
    backupDone: (p) => `Database backup saved:\n  ${p}`,
    backupNote: 'Covers and other application files live in data\\app - copy that folder separately.',
    backupFailed: 'Could not create the backup.',
    restoreNeedsFile: 'Pass the backup file: --restore <file>',
    restoreNoFile: (p) => `File not found: ${p}`,
    restoreStopFirst: 'Stop BookOrbit first (close its window or run Stop-BookOrbit.cmd).',
    restoreRunning: 'Restoring the database...',
    restoreDone: 'Database restored. BookOrbit can be started now.',
    restoreFailed: 'Could not restore the database.',
    staleCleanup: 'Found leftovers of a previous run - cleaning up...',
    unexpected: 'Unexpected error:',
  },
};

let lang = 'en';
function detectLanguage(configured) {
  const wanted = (configured || process.env.BOOKORBIT_LAUNCHER_LANG || '').trim().toLowerCase();
  if (wanted === 'ru' || wanted === 'en') return wanted;
  let locale = '';
  try {
    locale = Intl.DateTimeFormat().resolvedOptions().locale || '';
  } catch {
    // keep the default
  }
  return /^(ru|uk|be|kk)\b/i.test(locale) ? 'ru' : 'en';
}
function t(key, ...args) {
  const value = MESSAGES[lang][key] ?? MESSAGES.en[key];
  return typeof value === 'function' ? value(...args) : value;
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class LauncherError extends Error {
  constructor(message, { logFile, detail } = {}) {
    super(message);
    this.logFile = logFile;
    this.detail = detail;
  }
}

function logLine(text) {
  try {
    fs.mkdirSync(DIR.logs, { recursive: true });
    fs.appendFileSync(FILE.launcherLog, `${new Date().toISOString()} ${text}\n`);
  } catch {
    // logging must never break the launcher
  }
}
function say(text = '') {
  process.stdout.write(`${text}\n`);
  if (text) logLine(text);
}
function sayPart(text) {
  process.stdout.write(text);
  logLine(text);
}
function sayErr(text) {
  process.stderr.write(`${text}\n`);
  logLine(`ERROR ${text}`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Reads a text file that Notepad may have saved as UTF-8 (with or without BOM) or in the ANSI code page. */
function readTextFile(file) {
  const buffer = fs.readFileSync(file);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/^\uFEFF/, '');
  } catch {
    const label = codePageLabel(systemCodePage()) ?? 'latin1';
    try {
      return new TextDecoder(label).decode(buffer);
    } catch {
      return buffer.toString('latin1');
    }
  }
}

export function parseEnvText(text) {
  const values = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) values.set(key, value);
  }
  return values;
}

function randomSecret(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}
/** A token that is easy to read and type: XXXX-XXXX-XXXX-XXXX without look-alike characters. */
function randomReadableToken() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(16);
  let token = '';
  for (let i = 0; i < 16; i++) {
    if (i > 0 && i % 4 === 0) token += '-';
    token += alphabet[bytes[i] % alphabet.length];
  }
  return token;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Executable name of a running process, lower-cased and without ".exe"; null when unknown. */
function processImageName(pid) {
  try {
    if (IS_WIN) {
      const result = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      const match = /^"([^"]+)"/m.exec(result.stdout || '');
      return match ? match[1].toLowerCase().replace(/\.exe$/, '') : null;
    }
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim().toLowerCase();
  } catch {
    return null;
  }
}

/**
 * True when the process is alive and is the named program. When the program name cannot be
 * determined the answer is "yes", so that a live launcher or database is never taken for debris.
 */
function isProcessNamed(pid, name) {
  if (!isPidAlive(pid)) return false;
  const image = processImageName(pid);
  return image === null || image.startsWith(name);
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}
async function findFreePort(preferred, host = '127.0.0.1', attempts = 20) {
  for (let port = preferred; port < preferred + attempts; port++) {
    if (await isPortFree(port, host)) return port;
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port: 0, host }, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function httpGetJson(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const request = http.get(url, { timeout: timeoutMs }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          // not JSON
        }
        resolve({ status: response.statusCode, body });
      });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => resolve({ status: 0, body: null }));
  });
}

/**
 * Runs a program to completion with its output captured; never opens a console window.
 *
 * `discardOutput` is for programs that leave a long-running process behind (pg_ctl start):
 * on Windows that process inherits the output pipes, and anyone waiting for them to close waits forever.
 * `stdoutFile` / `stdinFile` connect the program's standard output / input to a file. Node.js opens
 * these files itself, so their names may contain any characters.
 */
function runCaptured(command, args, { env, cwd = ROOT, timeoutMs = 120000, discardOutput = false, stdoutFile = null, stdinFile = null } = {}) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: env ?? process.env,
        windowsHide: true,
        stdio: discardOutput ? 'ignore' : [stdinFile ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: -1, output: String(error?.message ?? error) });
      return;
    }
    let drainTimer = null;
    const timer = setTimeout(() => {
      output += `\n[launcher] timed out after ${timeoutMs} ms`;
      child.kill();
    }, timeoutMs);
    const collect = (chunk) => {
      output += chunk.toString('utf8');
      if (output.length > 200000) output = output.slice(-100000);
    };
    let fileWritten = Promise.resolve();
    if (stdoutFile) {
      const target = fs.createWriteStream(stdoutFile);
      fileWritten = new Promise((done) => {
        target.once('close', done);
        target.once('error', (error) => {
          output += `\n${error?.message ?? error}`;
          child.kill();
          done();
        });
      });
      child.stdout.pipe(target);
    } else {
      child.stdout?.on('data', collect);
    }
    child.stderr?.on('data', collect);
    if (stdinFile) {
      const source = fs.createReadStream(stdinFile);
      source.once('error', (error) => {
        output += `\n${error?.message ?? error}`;
        child.kill();
      });
      child.stdin.once('error', () => {}); // the program may exit before reading everything
      source.pipe(child.stdin);
    }
    const finish = async (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      if (!stdoutFile) child.stdout?.destroy();
      child.stderr?.destroy();
      await fileWritten;
      resolve({ code, output });
    };
    child.once('error', (error) => {
      output += String(error?.message ?? error);
      finish(-1);
    });
    const exitCode = (code, signal) => code ?? (signal ? -2 : -1);
    // The program has ended; give its last output a moment to arrive, but do not depend on the pipes closing.
    child.once('exit', (code, signal) => {
      drainTimer = setTimeout(() => finish(exitCode(code, signal)), stdoutFile ? 30000 : 2000);
    });
    child.once('close', (code, signal) => finish(exitCode(code, signal)));
  });
}

function tailOfFile(file, maxLines = 25, maxBytes = 64 * 1024) {
  try {
    const stat = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, stat.size - length);
    fs.closeSync(fd);
    return buffer.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-maxLines);
  } catch {
    return [];
  }
}
/** Turns the server's JSON log lines into something a person can read. */
function humanizeLogLine(line) {
  try {
    const entry = JSON.parse(line);
    if (entry && typeof entry === 'object' && entry.msg !== undefined) {
      const context = entry.context ? `[${entry.context}] ` : '';
      return `${context}${entry.msg}`.slice(0, 600);
    }
  } catch {
    // plain text line
  }
  return line.slice(0, 600);
}

function rotateLog(file, maxBytes, keep = 3) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < maxBytes) return;
    for (let index = keep; index >= 1; index--) {
      const source = index === 1 ? file : `${file}.${index - 1}`;
      const target = `${file}.${index}`;
      if (fs.existsSync(source)) {
        fs.rmSync(target, { force: true });
        fs.renameSync(source, target);
      }
    }
  } catch {
    // rotation is best effort
  }
}

/**
 * The server's log file. It is rotated while BookOrbit runs, so that a server that stays up for
 * months cannot fill the disk. Losing log lines must never stop BookOrbit: errors are only noted.
 */
function openServerLog(limitBytes = 20 * 1024 * 1024) {
  let fd = null;
  let written = 0;
  let threshold = limitBytes;
  let rotationTried = false;
  let closed = false;
  let lastErrorAt = 0;
  return {
    write(chunk) {
      if (closed) return;
      try {
        if (fd === null) {
          fd = fs.openSync(FILE.serverLog, 'a');
          written = fs.fstatSync(fd).size;
          // Still large after a rotation attempt: the file could not be renamed. Try again later.
          threshold = rotationTried && written > limitBytes ? written + limitBytes : limitBytes;
          rotationTried = false;
        }
        fs.writeSync(fd, chunk);
        written += chunk.length;
        if (written > threshold) {
          fs.closeSync(fd);
          fd = null; // the next write opens the new file
          rotationTried = true;
          rotateLog(FILE.serverLog, 0);
        }
      } catch (error) {
        if (Date.now() - lastErrorAt > 60000) logLine(`server log error: ${error?.message ?? error}`);
        lastErrorAt = Date.now();
      }
    },
    close() {
      closed = true;
      if (fd === null) return;
      try {
        fs.closeSync(fd);
      } catch {
        // nothing to do
      }
      fd = null;
    },
  };
}

// --- Windows code page -------------------------------------------------------------------------

let cachedCodePage;
function systemCodePage() {
  if (!IS_WIN) return 65001;
  if (cachedCodePage !== undefined) return cachedCodePage;
  cachedCodePage = null;
  try {
    const result = spawnSync('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const match = /ACP\s+REG_SZ\s+(\d+)/i.exec(result.stdout || '');
    if (match) cachedCodePage = Number(match[1]);
  } catch {
    // unknown
  }
  return cachedCodePage;
}
function codePageLabel(codePage) {
  const labels = {
    874: 'windows-874',
    932: 'shift_jis',
    936: 'gbk',
    949: 'euc-kr',
    950: 'big5',
    1250: 'windows-1250',
    1251: 'windows-1251',
    1252: 'windows-1252',
    1253: 'windows-1253',
    1254: 'windows-1254',
    1255: 'windows-1255',
    1256: 'windows-1256',
    1257: 'windows-1257',
    1258: 'windows-1258',
  };
  return labels[codePage] ?? null;
}
// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

function configTemplate({ port, jwtSecret, setupToken, dbPassword }) {
  return [
    '# BookOrbit portable - настройки / settings',
    '# Строки, начинающиеся с #, игнорируются. После изменения перезапустите BookOrbit.',
    '# Lines starting with # are ignored. Restart BookOrbit after editing.',
    '',
    '# Порт веб-интерфейса: http://localhost:PORT',
    '# Web interface port.',
    `PORT=${port}`,
    '',
    '# 127.0.0.1 - BookOrbit доступен только с этого компьютера.',
    '# 0.0.0.0   - доступен с других устройств в локальной сети (телефон, читалка).',
    '# 127.0.0.1 = this computer only, 0.0.0.0 = reachable from the local network.',
    'HOST=127.0.0.1',
    '',
    '# Адрес, по которому открывают BookOrbit. Нужен для ссылок, OPDS, Kobo и KOReader.',
    '# По умолчанию http://localhost:PORT. Для доступа по сети укажите адрес компьютера,',
    '# например http://192.168.1.10:3000',
    '# Public address of BookOrbit; defaults to http://localhost:PORT.',
    '#APP_URL=http://192.168.1.10:3000',
    '',
    '# Папка, внутри которой разрешено выбирать папки библиотек. По умолчанию не задана:',
    '# при запуске программа создаёт служебные ссылки на все локальные диски (data\\drives),',
    '# поэтому книги можно добавлять с любого диска. Укажите путь здесь, если нужно',
    '# ограничить выбор одной папкой.',
    '# Limits where library folders can be picked. When unset, all local drives are linked',
    '# automatically so books can be added from any drive.',
    '#LIBRARY_BROWSE_ROOT=E:\\Books',
    '',
    '# Открывать браузер при запуске: 1 - да, 0 - нет. / Open the browser on start.',
    'OPEN_BROWSER=1',
    '',
    '# Язык сообщений окна запуска: ru или en (по умолчанию - язык Windows).',
    '# Language of the launcher window.',
    '#LAUNCHER_LANG=ru',
    '',
    '# Сюда можно добавить и другие переменные окружения BookOrbit (см. документацию BookOrbit),',
    '# например LOG_LEVEL=debug или TZ=Europe/Moscow.',
    '# Any other BookOrbit environment variable can be added here.',
    '',
    '# --- Секреты, созданы автоматически. Не публикуйте и не меняйте без необходимости. ---',
    '# --- Secrets, generated automatically. Keep them private. ---',
    `JWT_SECRET=${jwtSecret}`,
    `SETUP_BOOTSTRAP_TOKEN=${setupToken}`,
    `POSTGRES_PASSWORD=${dbPassword}`,
    '',
  ].join('\r\n');
}


// --------------------------------------------------------------------------------------------
// Library folder and drive links
// --------------------------------------------------------------------------------------------

/**
 * Default folder the folder picker starts in. On Windows it sits inside `data\\drives`, where
 * junctions to `Books` and every local drive are placed while BookOrbit runs; elsewhere `/`
 * already reaches every mounted filesystem.
 */
export function defaultBrowseRoot(root, platform = process.platform) {
  const resolved = path.resolve(root);
  if (platform === 'win32') return path.join(resolved, 'data', 'drives');
  return path.parse(resolved).root;
}

/** Letters of the ready local drives (C, D, ...), upper-cased and sorted. Windows only. */
export function localDriveLetters() {
  if (!IS_WIN) return [];
  const letters = [];
  try {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[System.IO.DriveInfo]::GetDrives() | Where-Object { ($_.DriveType -in 'Fixed','Removable','Ram') -and $_.IsReady } | ForEach-Object { $_.Name.Substring(0, 2) }",
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 },
    );
    for (const match of (result.stdout || '').matchAll(/^([A-Za-z]):$/gm)) letters.push(match[1].toUpperCase());
  } catch {
    // powershell unavailable: fall through to probing the letters
  }
  if (letters.length > 0) return [...new Set(letters)].sort();
  for (let code = 65; code <= 90; code++) {
    const letter = String.fromCharCode(code);
    try {
      if (fs.statSync(`${letter}:\\`).isDirectory()) letters.push(letter);
    } catch {
      // no such drive
    }
  }
  return [...new Set(letters)].sort();
}

/**
 * Links every local drive (C, D, ...) and the optional portable `books` folder into `root` as
 * directory junctions, so the folder picker can reach folders on any disk while starting in one
 * place. Existing links in `root` are refreshed; real folders are left untouched.
 */
export function createDriveLinks({ root, booksDir = null, drives = null, log = () => {} }) {
  fs.mkdirSync(root, { recursive: true });
  // Refresh links left behind by an interrupted run, without ever touching real folders.
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) removeLink(path.join(root, entry.name));
  }

  const targets = [];
  if (booksDir) {
    try {
      fs.mkdirSync(booksDir, { recursive: true });
    } catch {
      // optional convenience folder
    }
    if (fs.existsSync(booksDir)) targets.push({ name: 'Books', target: path.resolve(booksDir) });
  }
  const driveEntries = drives ?? localDriveLetters().map((letter) => ({ name: letter, target: `${letter}:\\` }));
  targets.push(...driveEntries);

  const created = [];
  const skipped = [];
  for (const { name, target } of targets) {
    const link = path.join(root, name);
    let existing = null;
    try {
      existing = fs.lstatSync(link);
    } catch {
      // nothing there
    }
    if (existing) {
      skipped.push(`${name}: a real folder or file with that name exists`);
      continue;
    }
    try {
      fs.symlinkSync(target, link, IS_WIN ? 'junction' : 'dir');
      created.push(name);
    } catch (error) {
      skipped.push(`${name}: ${error?.message ?? error}`);
    }
  }
  const summary = [];
  if (created.length > 0) summary.push(`created ${created.join(', ')}`);
  summary.push(...skipped);
  if (summary.length > 0) log(`drive links in ${root}: ${summary.join('; ')}`);
  return { created, skipped };
}

/**
 * Removes the runtime drive links from `root` and removes `root` itself when empty, so the stopped
 * portable folder never holds junctions to whole disks (copying `data` in Explorer is safe).
 */
export function removeDriveLinks(root) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) removeLink(path.join(root, entry.name));
  }
  try {
    fs.rmdirSync(root);
  } catch {
    // non-link files placed there by the user stay untouched
  }
}

async function loadConfig() {
  let created = false;
  if (!fs.existsSync(FILE.config)) {
    const port = await findFreePort(DEFAULT_APP_PORT);
    const text = configTemplate({ port, jwtSecret: randomSecret(48), setupToken: randomReadableToken(), dbPassword: randomSecret(24) });
    // The BOM keeps Notepad from re-saving the Cyrillic comments in a legacy code page.
    fs.writeFileSync(FILE.config, `\uFEFF${text}`, 'utf8');
    created = true;
  }
  const values = parseEnvText(readTextFile(FILE.config));

  // Repair a config whose secrets were deleted by hand rather than failing obscurely later.
  const missing = [];
  for (const [key, make] of [
    ['JWT_SECRET', () => randomSecret(48)],
    ['SETUP_BOOTSTRAP_TOKEN', () => randomReadableToken()],
    ['POSTGRES_PASSWORD', () => randomSecret(24)],
  ]) {
    if (!values.get(key)) {
      // The database password cannot be re-invented once the cluster exists.
      if (key === 'POSTGRES_PASSWORD' && fs.existsSync(path.join(DIR.pgData, 'PG_VERSION'))) {
        throw new LauncherError(`POSTGRES_PASSWORD is missing in ${FILE.config}`);
      }
      values.set(key, make());
      missing.push(`${key}=${values.get(key)}`);
    }
  }
  if (missing.length > 0) fs.appendFileSync(FILE.config, `\r\n${missing.join('\r\n')}\r\n`);

  const port = Number(values.get('PORT') || DEFAULT_APP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new LauncherError(`PORT in ${FILE.config} is not a valid port: ${values.get('PORT')}`);
  const host = (values.get('HOST') || '127.0.0.1').trim();
  const pgPortRaw = values.get('POSTGRES_PORT');
  const pgPort = pgPortRaw ? Number(pgPortRaw) : null;
  if (pgPort !== null && (!Number.isInteger(pgPort) || pgPort < 1 || pgPort > 65535)) {
    throw new LauncherError(`POSTGRES_PORT in ${FILE.config} is not a valid port: ${pgPortRaw}`);
  }
  const configuredBrowseRoot = (values.get('LIBRARY_BROWSE_ROOT') || '').trim();
  return {
    created,
    values,
    port,
    host,
    pgPort,
    appUrl: (values.get('APP_URL') || `http://localhost:${port}`).replace(/\/+$/, ''),
    browseRoot: configuredBrowseRoot || defaultBrowseRoot(ROOT),
    managedBrowseRoot: IS_WIN && !configuredBrowseRoot,
    openBrowser: !/^(0|false|no|off)$/i.test(values.get('OPEN_BROWSER') || '1'),
    dbPassword: values.get('POSTGRES_PASSWORD'),
    setupToken: values.get('SETUP_BOOTSTRAP_TOKEN'),
  };
}

function localBaseUrl(config) {
  let host = config.host;
  if (host === '0.0.0.0' || host === '') host = '127.0.0.1';
  else if (host === '::') host = '[::1]';
  else if (host.includes(':')) host = `[${host}]`;
  return `http://${host}:${config.port}`;
}

/** Folders with command-line tools that BookOrbit looks up on PATH (poppler, DjVuLibre). */
function toolLayout() {
  const info = readJson(FILE.buildInfo) ?? {};
  const layout = info.tools ?? {};
  const pathDirs = (layout.path ?? []).map((relative) => path.join(ROOT, relative)).filter((dir) => fs.existsSync(dir));
  const optionalFile = (relative) => {
    if (!relative) return null;
    const absolute = path.join(ROOT, relative);
    return fs.existsSync(absolute) ? absolute : null;
  };
  return { pathDirs, ffmpeg: optionalFile(layout.ffmpeg), ffprobe: optionalFile(layout.ffprobe) };
}

function appVersion() {
  return readJson(FILE.buildInfo)?.appVersion ?? 'Local build';
}

function buildServerEnv(config, pgPort) {
  const env = { ...process.env };
  for (const [key, value] of config.values) {
    if (LAUNCHER_ONLY_KEYS.has(key) || MANAGED_KEYS.has(key)) continue;
    env[key] = value;
  }
  const tools = toolLayout();
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = [...tools.pathDirs, env[pathKey] ?? ''].filter(Boolean).join(path.delimiter);

  // Connection defaults of some other PostgreSQL installation must not reach the server.
  for (const key of Object.keys(env)) {
    if (/^PG[A-Z]+$/.test(key)) delete env[key];
  }

  env.NODE_ENV = 'production';
  env.PORT = String(config.port);
  env.HOST = config.host;
  env.APP_URL = config.appUrl;
  env.DATABASE_URL = `postgres://${DB_USER}:${encodeURIComponent(config.dbPassword)}@127.0.0.1:${pgPort}/${DB_NAME}`;
  env.APP_DATA_PATH = DIR.appData;
  env.LIBRARY_BROWSE_ROOT = config.browseRoot;
  env.APP_VERSION = appVersion();
  env.JWT_SECRET = config.values.get('JWT_SECRET');
  env.SETUP_BOOTSTRAP_TOKEN = config.setupToken;
  if (tools.ffmpeg && !config.values.has('FFMPEG_PATH')) env.FFMPEG_PATH = tools.ffmpeg;
  if (tools.ffprobe && !config.values.has('FFPROBE_PATH')) env.FFPROBE_PATH = tools.ffprobe;
  const koreaderPlugin = path.join(DIR.app, 'koreader-plugin', 'bookorbit.koplugin');
  if (fs.existsSync(koreaderPlugin) && !config.values.has('KOREADER_PLUGIN_PATH')) env.KOREADER_PLUGIN_PATH = koreaderPlugin;
  // Temporary files stay inside the portable folder. The path goes through the ASCII alias (when
  // there is one) because the DjVu and PDF helper programs are handed file names from this folder.
  const temp = path.join(pgRoot(), 'data', 'tmp');
  env.TEMP = temp;
  env.TMP = temp;
  env.TMPDIR = temp;
  return env;
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------

// PostgreSQL's Windows programs use the legacy "ANSI" file functions and paste their own paths into
// SQL while a database is created; a path with non-ASCII characters breaks both. For a folder with
// such a path PostgreSQL is run through a directory junction that has a plain name. The junction
// exists only while BookOrbit runs.

// eslint-disable-next-line no-control-regex
const isPlainAscii = (text) => /^[\x20-\x7e]*$/.test(text);
let pgRootCache = null;

/** Places where a link with a plain name can live: writable by everyone and ASCII on every Windows. */
function aliasCandidates() {
  const bases = IS_WIN ? [process.env.PUBLIC, process.env.ProgramData] : ['/tmp'];
  const id = crypto.createHash('sha1').update(IS_WIN ? ROOT.toLowerCase() : ROOT).digest('hex').slice(0, 12);
  return bases.filter((base) => base && isPlainAscii(base) && fs.existsSync(base)).map((base) => path.join(base, 'BookOrbitPortable', id));
}

function sameDirectory(a, b) {
  try {
    const left = fs.realpathSync.native(a);
    const right = fs.realpathSync.native(b);
    return IS_WIN ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    return false;
  }
}

function removeLink(link) {
  try {
    fs.unlinkSync(link);
  } catch {
    try {
      fs.rmdirSync(link); // a junction: removes the link, never the folder it leads to
    } catch {
      // already gone
    }
  }
}

/** The application folder as PostgreSQL sees it: the folder itself, or an ASCII alias of it. */
function pgRoot() {
  if (pgRootCache) return pgRootCache;
  if (isPlainAscii(ROOT)) {
    pgRootCache = ROOT;
    return ROOT;
  }
  const failures = [];
  for (const link of aliasCandidates()) {
    try {
      if (!sameDirectory(link, ROOT)) {
        fs.mkdirSync(path.dirname(link), { recursive: true });
        let existing = null;
        try {
          existing = fs.lstatSync(link);
        } catch {
          // nothing there
        }
        if (existing?.isSymbolicLink()) removeLink(link);
        else if (existing) throw new Error('exists and is not a link');
        fs.symlinkSync(ROOT, link, IS_WIN ? 'junction' : 'dir');
      }
      if (!sameDirectory(link, ROOT)) throw new Error('the link does not lead to the application folder');
      logLine(`PostgreSQL uses ${link} as the path of ${ROOT}`);
      pgRootCache = link;
      return link;
    } catch (error) {
      failures.push(`${link}: ${error?.message ?? error}`);
    }
  }
  throw new LauncherError(t('pathAliasFailed', ROOT), { detail: failures.join('\n') || 'no suitable place for the link' });
}

/** Removes the alias once neither a launcher nor the database uses the folder any more. */
function releasePgRoot() {
  if (!pgRootCache || pgRootCache === ROOT) return;
  if (lockOwnerAlive(readLock()) || fs.existsSync(path.join(DIR.pgData, 'postmaster.pid'))) return;
  removeLink(pgRootCache);
  try {
    fs.rmdirSync(path.dirname(pgRootCache)); // succeeds only when no other copy of BookOrbit has a link there
  } catch {
    // still in use
  }
  logLine(`removed ${pgRootCache}`);
  pgRootCache = null;
}

const pgTool = (name) => path.join(pgRoot(), 'runtime', 'pgsql', 'bin', `${name}${EXE}`);
const pgDataArg = () => path.join(pgRoot(), 'data', 'pgdata');
/** Runs one of the bundled PostgreSQL programs with paths PostgreSQL can handle. */
const runPg = (config, name, args, options = {}) => runCaptured(pgTool(name), args, { env: pgEnv(config), cwd: pgRoot(), ...options });

function pgEnv(config) {
  const env = { ...process.env, PGPASSWORD: config.dbPassword, PGCLIENTENCODING: 'UTF8', PGCONNECT_TIMEOUT: '10' };
  // A PostgreSQL configuration inherited from the user's environment must not leak in.
  for (const key of ['PGDATA', 'PGPORT', 'PGHOST', 'PGUSER', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE', 'PGOPTIONS', 'PGLOCALEDIR', 'PGSYSCONFDIR']) {
    delete env[key];
  }
  if (!IS_WIN) env.LC_ALL = 'C';
  return env;
}

function bundledPgMajor() {
  const fromInfo = readJson(FILE.buildInfo)?.postgresMajor;
  if (fromInfo) return String(fromInfo);
  const result = spawnSync(path.join(DIR.pgBin, `postgres${EXE}`), ['--version'], { encoding: 'utf8', windowsHide: true });
  const match = /(\d+)(?:\.\d+)?/.exec(result.stdout || '');
  return match ? match[1] : null;
}

function clusterExists() {
  return fs.existsSync(path.join(DIR.pgData, 'PG_VERSION')) && !fs.existsSync(FILE.initMarker);
}

async function initCluster(config) {
  // Only reached when there is no usable cluster: whatever is there is the debris of an interrupted first run.
  if (fs.existsSync(DIR.pgData)) fs.rmSync(DIR.pgData, { recursive: true, force: true });
  fs.writeFileSync(FILE.initMarker, String(process.pid));
  const passwordFile = path.join(DIR.tmp, `pw-${process.pid}.txt`);
  fs.writeFileSync(passwordFile, `${config.dbPassword}\n`, { mode: 0o600 });
  try {
    const args = [
      '-D', pgDataArg(),
      '-U', DB_USER,
      '-A', 'scram-sha-256',
      `--pwfile=${path.join(pgRoot(), 'data', 'tmp', path.basename(passwordFile))}`,
      '-E', 'UTF8',
      // ICU gives correct case folding and ordering for every script (Cyrillic included) on any Windows.
      '--locale-provider=icu',
      '--icu-locale=en-US',
      `--locale=${IS_WIN ? 'en-US' : 'C.UTF-8'}`,
      '--no-instructions',
    ];
    const result = await runPg(config, 'initdb', args, { timeoutMs: 300000 });
    logLine(`initdb exit=${result.code}\n${result.output}`);
    if (result.code !== 0 || !fs.existsSync(path.join(DIR.pgData, 'PG_VERSION'))) {
      fs.rmSync(DIR.pgData, { recursive: true, force: true });
      fs.rmSync(FILE.initMarker, { force: true });
      throw new LauncherError(t('initDbFailed'), { detail: result.output, logFile: FILE.launcherLog });
    }
  } finally {
    fs.rmSync(passwordFile, { force: true });
  }
  fs.appendFileSync(
    path.join(DIR.pgData, 'postgresql.conf'),
    "\n# Settings managed by the portable launcher; the included file is rewritten on every start.\ninclude_if_exists = 'portable.conf'\n",
  );
  fs.rmSync(FILE.initMarker, { force: true });
}

function writePortableConf(port) {
  const lines = [
    '# Written by the portable launcher on every start. Manual changes are lost.',
    "listen_addresses = '127.0.0.1'",
    `port = ${port}`,
    'max_connections = 60',
    'logging_collector = on',
    // Relative to the data directory, so the folder can be moved freely.
    "log_directory = '../logs'",
    "log_filename = 'postgres-%a.log'",
    'log_truncate_on_rotation = on',
    'log_rotation_age = 1d',
    'log_rotation_size = 0',
    '',
  ];
  fs.writeFileSync(path.join(DIR.pgData, 'portable.conf'), lines.join('\n'));
}

async function pgStatus(config) {
  if (!clusterExists()) return { running: false, pid: null };
  // pg_ctl trusts postmaster.pid blindly; never let it act on a process id that is no longer PostgreSQL.
  removeStalePidFile();
  const result = await runPg(config, 'pg_ctl', ['status', '-D', pgDataArg()], { timeoutMs: 30000 });
  const match = /PID:\s*(\d+)/.exec(result.output);
  return { running: result.code === 0, pid: match ? Number(match[1]) : null };
}

/** Removes a postmaster.pid left behind by a crash or power loss, so the next start is not refused. */
function removeStalePidFile() {
  const pidFile = path.join(DIR.pgData, 'postmaster.pid');
  if (!fs.existsSync(pidFile)) return;
  let pid = NaN;
  try {
    pid = Number(fs.readFileSync(pidFile, 'utf8').split(/\r?\n/)[0]);
  } catch {
    return;
  }
  // Windows recycles process ids: the recorded one may now belong to an unrelated program.
  if (isProcessNamed(pid, 'postgres')) return;
  logLine(`removing stale postmaster.pid (pid ${pid})`);
  fs.rmSync(pidFile, { force: true });
}

async function stopPostgres(config, mode = 'fast') {
  if (!clusterExists()) return true;
  const status = await pgStatus(config);
  if (!status.running) return true;
  let result = await runPg(config, 'pg_ctl', ['stop', '-D', pgDataArg(), '-m', mode, '-w', '-t', '60'], { timeoutMs: 90000 });
  logLine(`pg_ctl stop -m ${mode} exit=${result.code} ${result.output.trim()}`);
  if (result.code !== 0 && mode !== 'immediate') {
    result = await runPg(config, 'pg_ctl', ['stop', '-D', pgDataArg(), '-m', 'immediate', '-w', '-t', '30'], { timeoutMs: 60000 });
    logLine(`pg_ctl stop -m immediate exit=${result.code} ${result.output.trim()}`);
  }
  return result.code === 0;
}

async function startPostgres(config) {
  const status = await pgStatus(config);
  if (status.running) {
    // Left over from a launcher that was killed: restart it so that the settings are known.
    logLine(`postgres already running (pid ${status.pid}); stopping it first`);
    await stopPostgres(config);
  }
  let lastOutput = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const port = config.pgPort ?? (await findFreePort(DEFAULT_PG_PORT + attempt * 37));
    writePortableConf(port);
    rotateLog(FILE.pgStartLog, 2 * 1024 * 1024, 1);
    const args = ['start', '-D', pgDataArg(), '-l', path.join(pgRoot(), 'data', 'logs', path.basename(FILE.pgStartLog)), '-w', '-t', '120', '-s'];
    const result = await runPg(config, 'pg_ctl', args, { timeoutMs: 180000, discardOutput: true });
    logLine(`pg_ctl start (port ${port}) exit=${result.code}`);
    if (result.code === 0) return port;
    lastOutput = result.output;
    await stopPostgres(config, 'immediate');
  }
  const detail = [lastOutput.trim(), ...tailOfFile(FILE.pgStartLog, 15)].filter(Boolean).join('\n');
  throw new LauncherError(t('pgStartFailed'), { detail, logFile: FILE.pgStartLog });
}

function psqlArgs(port, database) {
  return ['-h', '127.0.0.1', '-p', String(port), '-U', DB_USER, '-d', database, '-v', 'ON_ERROR_STOP=1', '-X', '-q', '-t', '-A'];
}

async function ensureDatabase(config, port) {
  const query = await runPg(config, 'psql', [...psqlArgs(port, 'postgres'), '-c', `SELECT 1 FROM pg_database WHERE datname = '${DB_NAME}'`]);
  if (query.code !== 0) throw new LauncherError(t('pgStartFailed'), { detail: query.output, logFile: FILE.launcherLog });
  if (query.output.trim() === '1') return;
  const create = await runPg(config, 'psql', [...psqlArgs(port, 'postgres'), '-c', `CREATE DATABASE "${DB_NAME}"`]);
  logLine(`create database exit=${create.code} ${create.output.trim()}`);
  if (create.code !== 0) throw new LauncherError(t('initDbFailed'), { detail: create.output, logFile: FILE.launcherLog });
}

// ---------------------------------------------------------------------------------------------
// Lock file, watchdog and clean-up
// ---------------------------------------------------------------------------------------------

function readLock() {
  return readJson(FILE.lock);
}
/** Creates the lock file; false when another launcher got there first. */
function tryAcquireLock(lock) {
  try {
    const fd = fs.openSync(FILE.lock, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify(lock, null, 2));
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}
/** True when the lock file exists and its launcher is alive. */
function lockOwnerAlive(lock) {
  return Boolean(lock) && lock.pid !== process.pid && isProcessNamed(lock.pid, 'node');
}
function writeLock(lock) {
  const text = JSON.stringify(lock, null, 2);
  const temp = `${FILE.lock}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, FILE.lock);
  } catch {
    // A virus scanner can hold the file for a moment; a plain overwrite is good enough then.
    fs.rmSync(temp, { force: true });
    fs.writeFileSync(FILE.lock, text);
  }
}
function removeLock() {
  for (const file of [FILE.lock, FILE.stopRequest]) {
    try {
      fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // reported by the next start as a stale lock
    }
  }
}

function killQuietly(pid) {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
}

/**
 * Stops whatever a dead launcher left running. `lock` is that launcher's lock file content, or
 * null when there is none. Does nothing if a live launcher has taken over in the meantime.
 */
async function cleanUpAfterDeadLauncher(config, lock) {
  const unchanged = () => {
    const current = readLock();
    return lock ? current?.pid === lock.pid : current === null;
  };
  if (!unchanged() || lockOwnerAlive(readLock())) return;
  if (lock?.serverPid && isPidAlive(lock.serverPid) && processImageName(lock.serverPid)?.startsWith('node')) killQuietly(lock.serverPid);
  await stopPostgres(config);
  if (config.managedBrowseRoot) removeDriveLinks(config.browseRoot);
  if (unchanged()) removeLock();
}

function startWatchdog() {
  const child = spawn(process.execPath, [SELF, '--watchdog', String(process.pid)], {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child.pid;
}

/**
 * Runs detached from the launcher. If the launcher is killed (window closed too abruptly, task
 * manager, log-off) the database would keep running; this stops it.
 */
async function watchdogMain(launcherPid) {
  for (;;) {
    await sleep(1000);
    const lock = readLock();
    if (!lock || lock.pid !== launcherPid) return; // clean shutdown, or another launcher took over
    if (isPidAlive(launcherPid)) continue;
    logLine(`watchdog: launcher ${launcherPid} is gone, cleaning up`);
    try {
      const config = await loadConfig();
      await cleanUpAfterDeadLauncher(config, lock);
      logLine('watchdog: clean-up finished');
    } catch (error) {
      logLine(`watchdog: clean-up failed: ${error?.stack ?? error}`);
    }
    return;
  }
}

// ---------------------------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------------------------

function ensureFolders() {
  try {
    for (const dir of [DIR.data, DIR.logs, DIR.tmp, DIR.appData, path.join(DIR.appData, 'covers'), path.join(DIR.appData, 'book-bucket')]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const probe = path.join(DIR.data, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
  } catch {
    throw new LauncherError(t('notWritable', DIR.data));
  }
  try {
    fs.mkdirSync(DIR.books, { recursive: true });
  } catch {
    // the suggested books folder is optional
  }
}

function checkInstallation() {
  const programs = ['postgres', 'pg_ctl', 'initdb', 'psql'].map((name) => path.join(DIR.pgBin, `${name}${EXE}`));
  for (const file of [...programs, path.join(DIR.app, 'dist', 'main.js'), FILE.preload]) {
    if (!fs.existsSync(file)) throw new LauncherError(t('missingFile', file));
  }
  pgRoot(); // fails with an explanation when PostgreSQL cannot be given a usable path
  if (clusterExists()) {
    const have = fs.readFileSync(path.join(DIR.pgData, 'PG_VERSION'), 'utf8').trim();
    const need = bundledPgMajor();
    if (need && have !== need) throw new LauncherError(t('pgMajorMismatch', have, need));
  }
}

function emptyTempFolder() {
  try {
    for (const entry of fs.readdirSync(DIR.tmp)) fs.rmSync(path.join(DIR.tmp, entry), { recursive: true, force: true });
  } catch {
    // best effort
  }
}

function openBrowser(url) {
  try {
    const [command, args] = IS_WIN ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // the address is printed anyway
  }
}

function copyToClipboard(text) {
  if (!IS_WIN) return false;
  try {
    const result = spawnSync('clip', { input: text, windowsHide: true, timeout: 5000 });
    return result.status === 0;
  } catch {
    return false;
  }
}

async function pauseBeforeClosing(options) {
  if (!options.pause || !process.stdin.isTTY) return;
  say('');
  say(t('pressAnyKey'));
  await new Promise((resolve) => {
    try {
      process.stdin.setRawMode(true);
    } catch {
      // not a console
    }
    process.stdin.resume();
    process.stdin.once('data', resolve);
  });
}

/**
 * Makes this process the one launcher of this folder. Returns 'acquired', or 'running' / 'starting'
 * when another launcher already is. Cleans up after a launcher that died.
 */
async function becomeTheLauncher(config) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const lock = readLock();
    if (lockOwnerAlive(lock)) return lock.state === 'running' ? 'running' : 'starting';
    if (lock) {
      say(t('staleCleanup'));
      await cleanUpAfterDeadLauncher(config, lock);
      fs.rmSync(FILE.lock, { force: true });
    } else if (fs.existsSync(FILE.lock)) {
      // Unreadable: either being written right now by another launcher, or damaged.
      await sleep(400);
      if (!readLock()) fs.rmSync(FILE.lock, { force: true });
      continue;
    }
    if (tryAcquireLock({ pid: process.pid, state: 'starting', startedAt: new Date().toISOString(), root: ROOT })) return 'acquired';
  }
  return 'starting';
}

async function runMigrations(env) {
  const result = await runCaptured(process.execPath, [path.join('dist', 'scripts', 'migrate.js')], { cwd: DIR.app, env, timeoutMs: 15 * 60 * 1000 });
  logLine(`migrate exit=${result.code}\n${result.output.trim()}`);
  if (result.code !== 0) throw new LauncherError(t('migrateFailed'), { detail: result.output.trim().split(/\r?\n/).slice(-15).join('\n'), logFile: FILE.launcherLog });
}

async function startMain(options) {
  ensureFolders();
  const config = await loadConfig();
  lang = detectLanguage(config.values.get('LAUNCHER_LANG'));

  say(t('title', appVersion()));
  say(t('folder', ROOT));
  say('');
  checkInstallation();

  const existing = await becomeTheLauncher(config);
  if (existing === 'running') {
    say(t('alreadyRunning', config.appUrl));
    if (config.openBrowser && !options.noBrowser) openBrowser(config.appUrl);
    if (options.pause) await sleep(4000);
    return 0;
  }
  if (existing === 'starting') {
    say(t('alreadyStarting'));
    await pauseBeforeClosing(options);
    return 0;
  }
  logLine(`launcher ${process.pid} started: console window ${process.stdout.isTTY ? 'yes' : 'no'}, arguments: ${process.argv.slice(2).join(' ') || 'none'}`);

  // From here on this process owns the folder: every exit path has to release the lock.
  try {
    if ((await pgStatus(config)).running) {
      // The database of a launcher that was killed without a trace.
      say(t('staleCleanup'));
      await stopPostgres(config);
    }
    if (!(await isPortFree(config.port, config.host))) throw new LauncherError(t('portBusy', config.port, FILE.config));
  } catch (error) {
    removeLock();
    throw error;
  }
  fs.rmSync(FILE.stopRequest, { force: true });
  emptyTempFolder();
  rotateLog(FILE.launcherLog, 5 * 1024 * 1024);
  if (config.managedBrowseRoot) {
    try {
      createDriveLinks({ root: config.browseRoot, booksDir: DIR.books, log: logLine });
    } catch (error) {
      removeLock();
      throw new LauncherError(t('libraryFolderFailed', config.browseRoot), { detail: String(error?.message ?? error) });
    }
  }

  const state = { stopping: false, server: null, serverExited: false, serverLog: null, pgStarted: false, exitCode: 0 };
  let resolveStop;
  const stopSignal = new Promise((resolve) => {
    resolveStop = resolve;
  });
  const requestStop = (reason) => {
    logLine(`stop requested: ${reason}`);
    resolveStop(reason);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
    try {
      process.on(signal, () => requestStop(signal));
    } catch {
      // signal not available on this platform
    }
  }

  const shutdown = async () => {
    if (state.stopping) return;
    state.stopping = true;
    say('');
    say(t('stopping'));
    if (state.server && !state.serverExited) {
      const exited = new Promise((resolve) => state.server.once('exit', resolve));
      try {
        state.server.send({ type: 'shutdown' });
      } catch {
        state.server.kill();
      }
      const timedOut = await Promise.race([exited.then(() => false), sleep(25000).then(() => true)]);
      if (timedOut) {
        logLine('server did not stop in time; terminating it');
        state.server.kill();
        await Promise.race([exited, sleep(5000)]);
      }
    }
    state.serverLog?.close();
    if (state.pgStarted) await stopPostgres(config);
    if (config.managedBrowseRoot) removeDriveLinks(config.browseRoot);
    removeLock();
    say(t('stopped'));
  };

  let stopFilePoll = null;
  try {
    startWatchdog();
    stopFilePoll = setInterval(() => {
      if (fs.existsSync(FILE.stopRequest)) requestStop('stop-file');
    }, 500);

    // --- database ---
    if (!clusterExists()) {
      say(t('stepInitDb'));
      await initCluster(config);
    }
    sayPart(`${t('stepDb')} `);
    const pgPort = await startPostgres(config);
    state.pgStarted = true;
    await ensureDatabase(config, pgPort);
    say(t('okPort', pgPort));

    // --- migrations ---
    const env = buildServerEnv(config, pgPort);
    sayPart(`${t('stepMigrate')} `);
    await runMigrations(env);
    say(t('ok'));

    // --- server ---
    sayPart(`${t('stepServer')} `);
    const serverLog = openServerLog();
    state.serverLog = serverLog;
    serverLog.write(`\n===== ${new Date().toISOString()} launcher start =====\n`);
    const server = spawn(process.execPath, ['--max-old-space-size=2048', '--require', FILE.preload, path.join('dist', 'main.js')], {
      cwd: DIR.app,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    state.server = server;
    const forward = (chunk) => {
      serverLog.write(chunk);
      if (options.verbose) process.stdout.write(chunk);
    };
    server.stdout.on('data', forward);
    server.stderr.on('data', forward);
    server.on('error', (error) => logLine(`server process error: ${error?.message ?? error}`));
    server.once('exit', (code, signal) => {
      state.serverExited = true;
      state.serverExitCode = code ?? signal;
      logLine(`server exited code=${code} signal=${signal}`);
      if (!state.stopping) requestStop('server-exit');
    });
    writeLock({ pid: process.pid, state: 'starting', startedAt: new Date().toISOString(), root: ROOT, pgPort, serverPid: server.pid });

    const baseUrl = localBaseUrl(config);
    const deadline = Date.now() + 180000;
    let healthy = false;
    while (Date.now() < deadline && !state.serverExited) {
      const health = await httpGetJson(`${baseUrl}/api/v1/health`, 3000);
      if (health.status === 200) {
        healthy = true;
        break;
      }
      if (await Promise.race([stopSignal.then(() => true), sleep(500).then(() => false)])) break;
    }
    if (!healthy) {
      if (!state.serverExited && Date.now() < deadline) {
        // interrupted by the user while starting
        say('');
        await shutdown();
        return 0;
      }
      throw new LauncherError(t('serverStartFailed'), { detail: tailOfFile(FILE.serverLog, 25).map(humanizeLogLine).join('\n'), logFile: FILE.serverLog });
    }
    say(t('ok'));

    const setupStatus = await httpGetJson(`${baseUrl}/api/v1/auth/setup-status`, 5000);
    const needsSetup = setupStatus.body?.needsSetup === true;
    writeLock({
      pid: process.pid,
      state: 'running',
      startedAt: new Date().toISOString(),
      root: ROOT,
      pgPort,
      serverPid: server.pid,
      port: config.port,
      url: config.appUrl,
      localUrl: baseUrl,
    });

    say('');
    say(t('ready'));
    say(t('address', config.appUrl));
    if (config.host === '0.0.0.0' || config.host === '::') say(t('lanHint', config.port));
    if (needsSetup) {
      say('');
      say(t('setupTitle'));
      // The token is shown on screen only; it is not written to the launcher log.
      process.stdout.write(`${t('setupToken', config.setupToken)}\n`);
      if (!options.noBrowser && copyToClipboard(config.setupToken)) say(t('setupClipboard'));
    }
    say('');
    say(t('howToStop'));
    if (config.openBrowser && !options.noBrowser) openBrowser(config.appUrl);

    // --- wait until asked to stop ---
    const reason = await stopSignal;
    clearInterval(stopFilePoll);

    if (reason === 'server-exit') {
      sayErr('');
      sayErr(t('serverCrashed', state.serverExitCode));
      sayErr(t('lastLines'));
      for (const line of tailOfFile(FILE.serverLog, 20)) sayErr(`  ${humanizeLogLine(line)}`);
      sayErr(t('seeLog', FILE.serverLog));
      state.exitCode = 1;
    }
    await shutdown();
    if (state.exitCode !== 0) await pauseBeforeClosing(options);
    return state.exitCode;
  } catch (error) {
    if (stopFilePoll) clearInterval(stopFilePoll);
    try {
      state.stopping = true;
      if (state.server && !state.serverExited) state.server.kill();
      if (state.pgStarted || clusterExists()) await stopPostgres(config);
    } finally {
      if (config.managedBrowseRoot) removeDriveLinks(config.browseRoot);
      removeLock();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Other commands
// ---------------------------------------------------------------------------------------------

async function stopMain() {
  ensureFolders();
  const config = await loadConfig();
  lang = detectLanguage(config.values.get('LAUNCHER_LANG'));
  const lock = readLock();
  const launcherAlive = lockOwnerAlive(lock);
  if (!launcherAlive) {
    await cleanUpAfterDeadLauncher(config, lock);
    say(t('notRunning'));
    return 0;
  }
  fs.writeFileSync(FILE.stopRequest, String(Date.now()));
  say(t('stopRequested'));
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await sleep(500);
    if (!isPidAlive(lock.pid)) {
      // The launcher normally removes its lock; make sure nothing is left if it was killed instead.
      if (readLock()?.pid === lock.pid) await cleanUpAfterDeadLauncher(config, lock);
      fs.rmSync(FILE.stopRequest, { force: true });
      say(t('stopped'));
      return 0;
    }
  }
  sayErr(t('stopTimeout'));
  return 1;
}

async function statusMain() {
  ensureFolders();
  const config = await loadConfig();
  lang = detectLanguage(config.values.get('LAUNCHER_LANG'));
  const lock = readLock();
  if (lock && lock.state === 'running' && isPidAlive(lock.pid)) {
    const health = await httpGetJson(`${lock.localUrl ?? localBaseUrl(config)}/api/v1/health`, 3000);
    if (health.status === 200) {
      say(t('statusRunning', lock.url ?? config.appUrl));
      return 0;
    }
  }
  say(t('notRunning'));
  return 3;
}

/** Runs `action(port)` against the database, starting PostgreSQL temporarily when BookOrbit is not running. */
async function withDatabase(config, { requireStopped }, action) {
  const lock = readLock();
  const launcherAlive = lockOwnerAlive(lock);
  if (launcherAlive) {
    if (requireStopped) throw new LauncherError(t('restoreStopFirst'));
    if (!lock.pgPort) throw new LauncherError(t('alreadyStarting'));
    return action(lock.pgPort);
  }
  if (lock) await cleanUpAfterDeadLauncher(config, lock);
  if (!clusterExists()) {
    if (!requireStopped) throw new LauncherError(t('notRunning'));
    await initCluster(config);
  }
  const port = await startPostgres(config);
  try {
    return await action(port);
  } finally {
    await stopPostgres(config);
  }
}

function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

async function backupMain(target) {
  ensureFolders();
  const config = await loadConfig();
  lang = detectLanguage(config.values.get('LAUNCHER_LANG'));
  checkInstallation();
  fs.mkdirSync(DIR.backups, { recursive: true });
  const file = path.resolve(target || path.join(DIR.backups, `bookorbit-db-${timestamp()}.dump`));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The dump is written by Node.js, so the file name may contain any characters.
  const result = await withDatabase(config, { requireStopped: false }, (port) =>
    runPg(config, 'pg_dump', ['-h', '127.0.0.1', '-p', String(port), '-U', DB_USER, '-d', DB_NAME, '-Fc', '--no-owner'], { stdoutFile: file, timeoutMs: 60 * 60 * 1000 }),
  );
  logLine(`pg_dump exit=${result.code} ${result.output.trim()}`);
  if (result.code !== 0 || !fs.existsSync(file) || fs.statSync(file).size === 0) {
    fs.rmSync(file, { force: true });
    throw new LauncherError(t('backupFailed'), { detail: result.output.trim(), logFile: FILE.launcherLog });
  }
  say(t('backupDone', file));
  say(t('backupNote'));
  return 0;
}

async function restoreMain(source) {
  ensureFolders();
  const config = await loadConfig();
  lang = detectLanguage(config.values.get('LAUNCHER_LANG'));
  checkInstallation();
  if (!source) throw new LauncherError(t('restoreNeedsFile'));
  const file = path.resolve(source);
  if (!fs.existsSync(file)) throw new LauncherError(t('restoreNoFile', file));
  say(t('restoreRunning'));
  const result = await withDatabase(config, { requireStopped: true }, async (port) => {
    const admin = psqlArgs(port, 'postgres');
    const drop = await runPg(config, 'psql', [...admin, '-c', `DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`]);
    if (drop.code !== 0) return drop;
    const create = await runPg(config, 'psql', [...admin, '-c', `CREATE DATABASE "${DB_NAME}"`]);
    if (create.code !== 0) return create;
    // The backup is read by Node.js and piped in, so its file name may contain any characters.
    return runPg(config, 'pg_restore', ['-h', '127.0.0.1', '-p', String(port), '-U', DB_USER, '-d', DB_NAME, '--no-owner', '--exit-on-error'], {
      stdinFile: file,
      timeoutMs: 2 * 60 * 60 * 1000,
    });
  });
  logLine(`restore exit=${result.code} ${result.output.trim()}`);
  if (result.code !== 0) throw new LauncherError(t('restoreFailed'), { detail: result.output.trim().split(/\r?\n/).slice(-15).join('\n'), logFile: FILE.launcherLog });
  say(t('restoreDone'));
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

function parseArguments(argv) {
  const options = { command: 'start', noBrowser: false, verbose: false, pause: false, value: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const takeValue = () => {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        index++;
        return next;
      }
      return null;
    };
    if (arg === '--stop') options.command = 'stop';
    else if (arg === '--status') options.command = 'status';
    else if (arg === '--version') options.command = 'version';
    else if (arg === '--help' || arg === '-h' || arg === '/?') options.command = 'help';
    else if (arg === '--backup') {
      options.command = 'backup';
      options.value = takeValue();
    } else if (arg === '--restore') {
      options.command = 'restore';
      options.value = takeValue();
    } else if (arg === '--watchdog') {
      options.command = 'watchdog';
      options.value = takeValue();
    } else if (arg === '--no-browser') options.noBrowser = true;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--pause-on-error') options.pause = true;
  }
  return options;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  lang = detectLanguage();

  if (options.command === 'watchdog') {
    try {
      await watchdogMain(Number(options.value));
    } finally {
      releasePgRoot();
    }
    return 0;
  }
  if (options.command === 'version') {
    const info = readJson(FILE.buildInfo) ?? {};
    say(`BookOrbit ${appVersion()} portable${info.packageRevision ? ` (${info.packageRevision})` : ''}`);
    return 0;
  }
  if (options.command === 'help') {
    say(t('help'));
    return 0;
  }

  try {
    if (options.command === 'stop') return await stopMain();
    if (options.command === 'status') return await statusMain();
    if (options.command === 'backup') return await backupMain(options.value);
    if (options.command === 'restore') return await restoreMain(options.value);
    return await startMain(options);
  } catch (error) {
    sayErr('');
    if (error instanceof LauncherError) {
      sayErr(error.message);
      if (error.detail) {
        sayErr('');
        for (const line of String(error.detail).split(/\r?\n/).slice(-25)) sayErr(`  ${line}`);
      }
      if (error.logFile) {
        sayErr('');
        sayErr(t('seeLog', error.logFile));
      }
    } else {
      sayErr(t('unexpected'));
      sayErr(String(error?.stack ?? error));
    }
    await pauseBeforeClosing(options);
    return 1;
  } finally {
    releasePgRoot();
  }
}

// Importing this file (the tests do) must not start anything.
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === SELF;
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`${error?.stack ?? error}\n`);
      process.exit(1);
    },
  );
}
