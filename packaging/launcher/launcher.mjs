// Portable launcher for the Windows BookOrbit build (unofficial packaging).
// Starts the bundled PostgreSQL, Yandex Books and Prowlarr, applies migrations, runs the server and
// shuts everything down again. Node built-ins only - no dependencies.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { bookIndexerMode } from './book-indexers.mjs';
import { prowlarrMode, startProwlarr, stopProwlarr } from './prowlarr.mjs';
import { startYandexBooks, stopYandexBooks } from './yandexbooks.mjs';

const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';
const SELF = fileURLToPath(import.meta.url);

function resolveRootFromArgv(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) return path.resolve(argv[i + 1]);
  }
  return path.resolve(path.dirname(SELF), '..', '..');
}

const ROOT = resolveRootFromArgv(process.argv.slice(2));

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
  prowlarrLog: path.join(DIR.logs, 'prowlarr.log'),
  yandexBooksLog: path.join(DIR.logs, 'yandexbooks-provider.log'),
  pgStartLog: path.join(DIR.logs, 'postgres-startup.log'),
  buildInfo: path.join(ROOT, 'build-info.json'),
  preload: path.join(DIR.runtime, 'launcher', 'server-preload.cjs'),
};

const DB_USER = 'bookorbit';
const DB_NAME = 'bookorbit';
const DEFAULT_APP_PORT = 3000;
const DEFAULT_PG_PORT = 54329;
const DEFAULT_PORTABLE_REPO = 'https://github.com/Masortim/books';
/** Keys in config.env that configure the launcher and are not handed to the server. */
const LAUNCHER_ONLY_KEYS = new Set(['POSTGRES_PASSWORD', 'POSTGRES_PORT', 'OPEN_BROWSER', 'LAUNCHER_LANG', 'PORTABLE_UPDATE_REPO']);
/** Server variables the launcher owns; values in config.env are ignored. */
const MANAGED_KEYS = new Set(['NODE_ENV', 'DATABASE_URL', 'APP_DATA_PATH', 'APP_VERSION', 'PORTABLE_PACKAGE_REVISION']);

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
      '  --update [архив]   обновить программу с сохранением данных и доработок',
      '  --check-update     проверить наличие новой сборки',
      '  --no-browser       не открывать браузер',
      '  --verbose          показывать журнал сервера в этом окне',
      '  --version          показать версию',
    ].join('\n'),
    stepDb: 'Запуск базы данных PostgreSQL…',
    stepInitDb: 'Первый запуск: создаю базу данных (это может занять минуту)…',
    stepMigrate: 'Проверка структуры базы данных…',
    stepProwlarr: 'Запуск встроенного Prowlarr…',
    yandexBooksReady: '  Yandex Books (только на этом компьютере): http://127.0.0.1:18080',
    yandexBooksFailed: (reason) => `Yandex Books не запущен: ${reason}. Подробности в data\\logs\\yandexbooks-provider.log. BookOrbit продолжит работу.`,

    prowlarrUrl: (p) => `  Prowlarr (только на этом компьютере): http://127.0.0.1:${p}`,
    prowlarrFailed: (reason) => `Prowlarr не подключён: ${reason}. Подробности в data\\logs. BookOrbit продолжит работу.`,
    stepServer: 'Запуск сервера BookOrbit…',
    ok: 'готово',
    okPort: (p) => `готово (порт ${p})`,
    ready: 'BookOrbit запущен.',
    address: (u) => `  Адрес:  ${u}`,
    remoteTitle: '  Доступ с других устройств в этой сети:',
    remoteUrl: (u) => `    ${u}`,
    remoteNoAddress: (p) => `    http://<IP-адрес этого компьютера>:${p}`,
    remotePublic: (u) => `  Внешний (интернет) адрес: ${u}`,
    remoteForward: (p) => `    Чтобы BookOrbit открывался из интернета, пробросьте TCP-порт ${p} на роутере на этот компьютер.`,
    remoteForwardUnknown: (p) =>
      `    Внешний адрес определён не был. Для доступа из интернета пробросьте TCP-порт ${p}\n` +
      '    на роутере на этот компьютер и уточните внешний IP у провайдера.',
    remoteWarning:
      '  BookOrbit теперь доступен в сеть: убедитесь, что у администратора надёжный пароль.\n' +
      '  Для доступа из интернета вместо открытого порта лучше использовать VPN.',
    firewallCreated: (n, p) => `  Брандмауэр Windows: добавлено правило «${n}» - входной TCP-порт ${p} разрешён.`,
    firewallPrompted: (n) =>
      `  Показан запрос на подтверждение (UAC) для правила брандмауэра «${n}» -\n` +
      '  подтвердите его, иначе с других устройств не подключиться.',
    firewallFailed: (cmd) =>
      '  Брандмауэр не удалось настроить автоматически (не хватает прав).\n' +
      '  Выполните в командной строке от имени администратора:\n' +
      `    ${cmd}`,
    setupTitle: '  Первый запуск: в браузере откроется создание учётной записи администратора.',
    setupToken: (tok) => `  Код установки (поле «Setup token»):  ${tok}`,
    setupClipboard: '  Код уже скопирован в буфер обмена — вставьте его через Ctrl+V.',
    howToStop: '  Чтобы остановить BookOrbit, нажмите Ctrl+C или закройте это окно.',
    stopping: 'Останавливаю BookOrbit…',
    stopped: 'BookOrbit остановлен.',
    alreadyRunning: (u) => `BookOrbit уже запущен: ${u}`,
    alreadyStarting: 'BookOrbit уже запускается в другом окне. Подождите немного.',
    notRunning: 'BookOrbit не запущен.',
    statusStarting: 'BookOrbit запускается — сервер ещё не отвечает. Подождите немного.',
    statusUnresponsive:
      'Лаунчер BookOrbit работает, но сервер не отвечает. Загляните в журнал сервера или перезапустите\n' +
      'BookOrbit: остановите его (Stop-BookOrbit.cmd или закройте окно запуска) и запустите снова.',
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
    serverExitTimeout:
      `Сервер не ответил за ${Math.max(1, Math.round(startTimeoutMs() / 60000))} мин. При первом запуске антивирус может проверять файлы очень долго:\n` +
      'дождитесь окончания проверки и запустите BookOrbit снова. Если в конце журнала есть строка\n' +
      '«BookOrbit startup failed», причина указана сразу после неё.',
    serverExitCode: (code, started = false) => {
      const reason = {
        '0': 'Сервер завершился сам, не сообщив об ошибке.',
        '1': started
          ? 'Сервер завершился из-за ошибки (причина в журнале выше).'
          : 'Сервер сообщил об ошибке при запуске (причина в журнале выше).',
        '5': 'Не удалось запустить программу: Node.js (runtime\\node) не может работать в этой папке.',
        '7': 'Внутренняя ошибка Node.js: не хватает памяти. Закройте лишние программы и запустите снова.',
        '9': 'Серверу не хватило памяти. Закройте лишние программы и запустите снова.',
        '12': 'Сервер завершился из-за нехватки памяти кучи Node.js.',
        '13': 'Сервер завершился: не удалось дождаться завершения внутренних задач.',
        '134': 'Сервер аварийно завершился (сбой в программе).',
        '3221225477': 'Сервер аварийно завершился из-за ошибки доступа к памяти (0xC0000005).\n' +
          'Обычно это делает антивирус или повреждённый файл: распакуйте архив заново целиком\n' +
          'в папку с латинским именем, добавьте её в исключения антивируса и запустите снова.',
        '3221225725': 'Серверу не хватило памяти (переполнение стека). Закройте лишние программы.',
        '3221225781': 'Не удалось загрузить библиотеку Windows (0xC0000135). Возможно, антивирус\n' +
          'удалил файл: распакуйте архив заново и добавьте папку программы в исключения.',
        '3221226505': 'Сервер аварийно завершился (0xC0000409). Обычно это делает антивирус:\n' +
          'распакуйте архив заново и добавьте папку программы в исключения.',
        '3221225794': 'Серверу не удалось выделить память (0xC0000142). Закройте лишние программы\n' +
          'и запустите BookOrbit снова.',
      }[String(code)];
      return reason ?? `Сервер завершился с кодом ${code}.`;
    },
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
    updateChecking: 'Проверка обновлений портативной сборки…',
    updateCurrent: (v, r) => `Текущая сборка: ${v}${r ? ` (${r})` : ''}`,
    updateAlreadyCurrent: (r) => `Установлена актуальная сборка (${r}). Обновление не требуется.`,
    updateAvailable: (tag, url) => `Доступна новая сборка: ${tag}\n  ${url}`,
    updateDownloading: (name) => `Скачиваю ${name}…`,
    updateExtracting: 'Распаковываю и проверяю новую сборку…',
    updateBackingUp: 'Сохраняю страховочную копию базы данных перед обновлением…',
    updateApplying: 'Обновляю файлы программы (данные, настройки и библиотеки сохраняются)…',
    updateDone: (from, to) =>
      `Обновление завершено: ${from} -> ${to}.\nВсе данные, настройки и библиотеки на всех дисках сохранены.`,
    updateInvalidArchive: (reason) => `Архив не подходит для обновления портативной сборки:\n  ${reason}`,
    updateChecksumMismatch: (exp, got) =>
      `Контрольная сумма скачанного архива не совпала:\n  ожидалось: ${exp}\n  получено:  ${got}`,
    updateMissingMods:
      'В архиве отсутствуют модификации портативной сборки (поддержка дисков Windows). Обновление отменено, чтобы не потерять функционал.',
    updateFailed: 'Не удалось выполнить обновление.',
    updateAuthRequired: (url) =>
      [
        'Не удалось проверить обновления: репозиторий портативных сборок закрыт, а программа запущена без токена доступа GitHub.',
        `  Репозиторий: ${url}`,
        'Один из вариантов:',
        '  1. Задайте переменную окружения GH_TOKEN (токен с доступом к репозиторию) и запустите снова.',
        '  2. Скачайте архив сборки вручную и перетащите его на Update-BookOrbit.cmd.',
        'BookOrbit работает с установленной версией, ничего не изменено.',
      ].join('\n'),
    updateSkippedUnreachable:
      'Обновления недоступны: репозиторий портативных сборок закрыт (нужен GH_TOKEN). Запускаю установленную версию.',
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
      '  --update [zip]     update in place keeping data, settings and custom mods',
      '  --check-update     check whether a newer portable build is available',
      '  --no-browser       do not open the browser',
      '  --verbose          show the server log in this window',
      '  --version          print the version',
    ].join('\n'),
    stepDb: 'Starting the PostgreSQL database...',
    stepInitDb: 'First run: creating the database (this can take a minute)...',
    stepMigrate: 'Checking the database schema...',
    stepProwlarr: 'Starting bundled Prowlarr...',
    yandexBooksReady: '  Yandex Books (this computer only): http://127.0.0.1:18080',
    yandexBooksFailed: (reason) => `Yandex Books did not start: ${reason}. See data\\logs\\yandexbooks-provider.log. BookOrbit will continue.`,

    prowlarrUrl: (p) => `  Prowlarr (this computer only): http://127.0.0.1:${p}`,
    prowlarrFailed: (reason) => `Prowlarr not connected: ${reason}. See data\\logs. BookOrbit will continue.`,
    stepServer: 'Starting the BookOrbit server...',
    ok: 'done',
    okPort: (p) => `done (port ${p})`,
    ready: 'BookOrbit is running.',
    address: (u) => `  Address:  ${u}`,
    remoteTitle: '  Reachable from other devices on this network:',
    remoteUrl: (u) => `    ${u}`,
    remoteNoAddress: (p) => `    http://<this computer's IP address>:${p}`,
    remotePublic: (u) => `  Public (internet) address: ${u}`,
    remoteForward: (p) => `    To open BookOrbit from the internet, forward TCP port ${p} on your router to this computer.`,
    remoteForwardUnknown: (p) =>
      `    The public address could not be determined. To reach BookOrbit from the internet, forward TCP port ${p}\n` +
      '    on your router to this computer and ask your provider for the public IP.',
    remoteWarning:
      '  BookOrbit is now reachable from the network: make sure the administrator account has a strong password.\n' +
      '  For internet access, a VPN is safer than an open port.',
    firewallCreated: (n, p) => `  Windows firewall: rule "${n}" added - inbound TCP port ${p} is allowed.`,
    firewallPrompted: (n) =>
      `  A confirmation request (UAC) was shown for the firewall rule "${n}" -\n` +
      '  accept it, or other devices will not be able to connect.',
    firewallFailed: (cmd) =>
      '  The firewall could not be configured automatically (administrator rights are missing).\n' +
      '  Run this in an administrator command prompt:\n' +
      `    ${cmd}`,
    setupTitle: '  First run: the browser opens the administrator account setup.',
    setupToken: (tok) => `  Setup token:  ${tok}`,
    setupClipboard: '  The token is already in the clipboard - paste it with Ctrl+V.',
    howToStop: '  To stop BookOrbit press Ctrl+C or close this window.',
    stopping: 'Stopping BookOrbit...',
    stopped: 'BookOrbit stopped.',
    alreadyRunning: (u) => `BookOrbit is already running: ${u}`,
    alreadyStarting: 'BookOrbit is already starting in another window. Please wait.',
    notRunning: 'BookOrbit is not running.',
    statusStarting: 'BookOrbit is starting - the server does not answer yet. Please wait a moment.',
    statusUnresponsive:
      'The BookOrbit launcher is running, but the server does not answer. Check the server log or\n' +
      'restart BookOrbit: stop it (Stop-BookOrbit.cmd or close the launcher window) and start again.',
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
    serverExitTimeout:
      `The server did not answer within ${Math.max(1, Math.round(startTimeoutMs() / 60000))} minutes. On the first start an antivirus scan can take a\n` +
      'very long time: wait for it to finish and start BookOrbit again. If the log ends with a line\n' +
      'that says "BookOrbit startup failed", the reason follows it immediately.',
    serverExitCode: (code, started = false) => {
      const reason = {
        '0': 'The server exited on its own without reporting an error.',
        '1': started
          ? 'The server exited because of an error (see the log lines above).'
          : 'The server reported a startup error (see the log lines above).',
        '5': 'The program could not start: Node.js (runtime\\node) cannot run from this folder.',
        '7': 'Internal Node.js error: out of memory. Close other programs and try again.',
        '9': 'The server ran out of memory. Close other programs and try again.',
        '12': 'The server ran out of Node.js heap memory.',
        '13': 'The server exited because pending work did not finish in time.',
        '134': 'The server crashed (abort).',
        '3221225477': 'The server crashed with an access violation (0xC0000005).\n' +
          'An antivirus or a damaged file usually causes this: extract the archive again into a\n' +
          'folder with a Latin name, exclude it from the antivirus and start again.',
        '3221225725': 'The server ran out of memory (stack overflow). Close other programs.',
        '3221225781': 'A Windows library could not be loaded (0xC0000135). An antivirus may have\n' +
          'removed a file: extract the archive again and exclude the program folder.',
        '3221226505': 'The server crashed (0xC0000409). An antivirus usually causes this:\n' +
          'extract the archive again and exclude the program folder.',
        '3221225794': 'The server could not allocate memory (0xC0000142). Close other programs\n' +
          'and start BookOrbit again.',
      }[String(code)];
      return reason ?? `The server exited with code ${code}.`;
    },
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
    updateChecking: 'Checking for portable build updates...',
    updateCurrent: (v, r) => `Current build: ${v}${r ? ` (${r})` : ''}`,
    updateAlreadyCurrent: (r) => `Already running the latest portable build (${r}).`,
    updateAvailable: (tag, url) => `A newer portable build is available: ${tag}\n  ${url}`,
    updateDownloading: (name) => `Downloading ${name}...`,
    updateExtracting: 'Extracting and verifying the new build...',
    updateBackingUp: 'Saving a safety backup of the database before updating...',
    updateApplying: 'Updating program files (data, settings and libraries stay untouched)...',
    updateDone: (from, to) =>
      `Update finished: ${from} -> ${to}.\nAll data, settings and libraries across all drives have been preserved.`,
    updateInvalidArchive: (reason) => `Archive is not a valid portable build:\n  ${reason}`,
    updateChecksumMismatch: (exp, got) =>
      `Downloaded archive checksum mismatch:\n  expected: ${exp}\n  actual:   ${got}`,
    updateMissingMods:
      'The archive does not contain the portable modifications (multi-drive support). Refusing to overwrite custom functionality.',
    updateFailed: 'Could not complete the update.',
    updateAuthRequired: (url) =>
      [
        'Could not check for updates: the portable build repository is private and no GitHub token is available.',
        `  Repository: ${url}`,
        'Options:',
        '  1. Set GH_TOKEN (with access to the repository) and try again.',
        '  2. Download the build archive manually and drop it onto Update-BookOrbit.cmd.',
        'BookOrbit keeps running the installed version; nothing was changed.',
      ].join('\n'),
    updateSkippedUnreachable:
      'Updates unavailable: the portable build repository is private (GH_TOKEN required). Starting the installed version.',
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

/**
 * Replicates BookOrbit's AES-256-GCM credential encryption
 * (server/src/common/secrets/aes-gcm-secret.ts) so the launcher can seed an encrypted Prowlarr
 * API key without round-tripping it through the running server:
 *   blob = base64( iv(12) | authTag(16) | ciphertext )
 * where the key is the 64-hex-character BOOK_REQUEST_ENCRYPTION_KEY (32 bytes).
 */
export function parseAesGcmKey(keyHex) {
  const value = String(keyHex ?? '');
  return value.length === 64 && /^[0-9a-f]+$/i.test(value) ? value : null;
}

export function encryptAesGcm(keyHex, plaintext) {
  const key = Buffer.from(String(keyHex), 'hex');
  if (key.length !== 32) throw new Error('BOOK_REQUEST_ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

/**
 * Decides the Prowlarr indexer-manager row to seed, or null when Prowlarr is not configured.
 * Returns { error } when the inputs are present but unusable, so the caller can log and skip.
 */
export function resolveProwlarrSeed({ prowlarrUrl, prowlarrApiKey, prowlarrAllowPrivate, encryptionKey }) {
  if (!prowlarrUrl || !prowlarrApiKey) return null;
  let baseUrl;
  try {
    baseUrl = new URL(String(prowlarrUrl));
  } catch {
    return { error: 'invalid-url' };
  }
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash || !/^https?:$/i.test(baseUrl.protocol)) return { error: 'invalid-url' };
  const key = parseAesGcmKey(encryptionKey);
  if (!key) return { error: 'missing-encryption-key' };
  // A Prowlarr instance is almost always on the LAN; default to allowing private addresses so the
  // source works out of the box, and let PROWLARR_ALLOW_PRIVATE=0 opt out.
  const allowPrivate = !/^(0|false|no|off)$/i.test(String(prowlarrAllowPrivate ?? '').trim());
  return {
    name: 'Prowlarr',
    type: 'prowlarr',
    baseUrl: baseUrl.href.replace(/\/+$/, ''),
    credentialsEnc: encryptAesGcm(key, String(prowlarrApiKey)),
    allowPrivateAddress: allowPrivate,
  };
}

/** Hand the encrypted connection to BookOrbit only after migrations. Its portable
 * provider creates the manager and calls BookOrbit's own sync, not just an INSERT. */
async function configureProwlarr(config, env, state) {
  const mode = prowlarrMode(config.values);
  if (mode === 'off') return;
  if (mode === 'incomplete') throw new Error('PROWLARR_URL + PROWLARR_API_KEY');
  let connection;
  if (mode === 'bundled') {
    say(t('stepProwlarr'));
    // PostgreSQL is already listening, but the BookOrbit server has yet to bind its port.
    const port = await findFreePort(9696, '127.0.0.1', 20, config.port);
    rotateLog(FILE.prowlarrLog, 5 * 1024 * 1024);
    connection = await startProwlarr({
      root: ROOT, port, logFile: FILE.prowlarrLog, log: logLine,
      bookIndexers: env.PORTABLE_BOOK_INDEXERS,
      cancelled: () => state.stopRequested,
      recorded: readLock()?.prowlarr,
      onSpawn(instance, child) {
        state.prowlarr = instance;
        state.prowlarrChild = child;
        writeLock({ ...readLock(), prowlarr: instance });
      },
    });
  } else {
    connection = {
      prowlarrUrl: config.values.get('PROWLARR_URL'),
      prowlarrApiKey: config.values.get('PROWLARR_API_KEY'),
      prowlarrAllowPrivate: config.values.get('PROWLARR_ALLOW_PRIVATE'),
    };
  }
  const seed = resolveProwlarrSeed({ ...connection, encryptionKey: config.values.get('BOOK_REQUEST_ENCRYPTION_KEY') });
  if (!seed || seed.error) throw new Error(seed?.error ?? 'missing Prowlarr configuration');
  env.PORTABLE_PROWLARR_SEED = JSON.stringify({ ...seed, bundled: mode === 'bundled' });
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
async function findFreePort(preferred, host = '127.0.0.1', attempts = 20, reserved = null) {
  for (let port = preferred; port < preferred + attempts; port++) {
    if (port !== reserved && await isPortFree(port, host)) return port;
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port: 0, host }, () => {
      const { port } = server.address();
      server.close(() => resolve(port === reserved ? findFreePort(0, host, 0, reserved) : port));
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

function httpGetText(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const transport = url.startsWith('https:') ? https : http;
    const request = transport.get(url, { timeout: timeoutMs }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      response.on('error', () => resolve(''));
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => resolve(''));
  });
}

// ---------------------------------------------------------------------------------------------
// Remote access (HOST=0.0.0.0 and friends): firewall rule, usable addresses, public IP
// ---------------------------------------------------------------------------------------------

/** True when the configured HOST makes BookOrbit listen beyond this computer's loopback. */
export function isRemoteBindHost(host) {
  const value = String(host ?? '').trim();
  if (!value) return false;
  if (value === '0.0.0.0' || value === '::') return true;
  if (/^127\./.test(value) || value === '::1' || /^localhost$/i.test(value)) return false;
  return true;
}

/**
 * IPv4 addresses of this computer that other devices can actually use: no loopback, no
 * link-local (169.254.x), no internal interfaces. Private ranges come first - they are the
 * addresses home and office networks hand out.
 */
export function localIPv4Addresses(interfaces = os.networkInterfaces()) {
  const found = [];
  for (const entries of Object.values(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      const family = String(entry.family ?? '').toLowerCase();
      if (!(family === 'ipv4' || family === '4')) continue;
      if (entry.internal) continue;
      const address = String(entry.address ?? '');
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) continue;
      if (/^127\./.test(address) || address.startsWith('169.254.')) continue;
      if (!found.includes(address)) found.push(address);
    }
  }
  const rank = (address) => {
    if (/^(192\.168\.|10\.)/.test(address)) return 0;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 1;
    return 2;
  };
  return found.sort((a, b) => rank(a) - rank(b));
}

/** The Windows firewall rule the launcher maintains for remote access; name has no spaces. */
export function firewallRuleName(port) {
  return `BookOrbit-Portable-TCP-${port}`;
}

/** The same rule as a one-line command a person can run in an administrator prompt. */
export function firewallRuleCommand(port) {
  return `netsh advfirewall firewall add rule name=${firewallRuleName(port)} dir=in action=allow protocol=TCP localport=${port} profile=any`;
}

const PUBLIC_IP_SERVICES = ['https://api.ipify.org?format=text', 'https://ifconfig.me/ip'];

/** The computer's public IPv4 as seen from the internet, or null. Best effort: never throws. */
async function detectPublicIPv4() {
  for (const url of PUBLIC_IP_SERVICES) {
    const match = /^(\d{1,3}(?:\.\d{1,3}){3})$/.exec((await httpGetText(url, 3500)).trim());
    if (match) return match[1];
  }
  return null;
}

/**
 * Makes sure the Windows firewall lets other devices reach the port - best effort and never
 * fatal: BookOrbit must start even when the rule cannot be created. Returns a status for the
 * window and the log: exists | created | prompted | failed.
 */
async function ensureRemoteFirewallRule(port) {
  if (!IS_WIN) return 'skipped';
  const name = firewallRuleName(port);
  logLine(`firewall: looking for rule ${name}`);
  try {
    const show = await runCaptured('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${name}`], { timeoutMs: 20000 });
    logLine(`firewall: show exit=${show.code} output=${(show.output || '').trim().slice(-160)}`);
    if (show.code === 0 && show.output.includes(name)) {
      logLine(`firewall: rule ${name} is already present`);
      return 'exists';
    }
    const add = await runCaptured('netsh', ['advfirewall', 'firewall', 'add', 'rule', `name=${name}`, 'dir=in', 'action=allow', 'protocol=TCP', `localport=${port}`, 'profile=any'], { timeoutMs: 20000 });
    if (add.code === 0) {
      logLine(`firewall: rule ${name} created`);
      return 'created';
    }
    logLine(`firewall: could not add rule ${name}: ${(add.output || '').trim().slice(-300)}`);
    // Without administrator rights netsh refuses. Offer an elevated run of the same command:
    // Windows shows its UAC prompt, and the rule appears when the person accepts it. At most
    // once per six hours, so a launcher that restarts often does not nag.
    const marker = path.join(DIR.tmp, `firewall-${name}.marker`);
    let lastPrompt = 0;
    try {
      lastPrompt = fs.statSync(marker).mtimeMs;
    } catch {
      // no marker yet
    }
    if (Date.now() - lastPrompt < 6 * 60 * 60 * 1000) {
      logLine('firewall: an elevation was requested less than 6 h ago; showing the manual command instead');
      return 'failed';
    }
    const script = path.join(DIR.tmp, `firewall-${name}.cmd`);
    fs.mkdirSync(DIR.tmp, { recursive: true });
    fs.writeFileSync(script, `@netsh advfirewall firewall add rule name=${name} dir=in action=allow protocol=TCP localport=${port} profile=any\r\n`, 'ascii');
    fs.writeFileSync(marker, new Date().toISOString(), 'ascii');
    const elevated = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath "${script}" -Verb RunAs`], { windowsHide: true, stdio: 'ignore', detached: true });
    elevated.on('error', () => logLine('firewall: the elevation helper could not start'));
    elevated.unref();
    return 'prompted';
  } catch (error) {
    logLine(`firewall: check failed: ${error?.message ?? error}`);
    return 'failed';
  }
}

/**
 * Shows how other devices - and the internet - can reach BookOrbit, and maintains the firewall
 * rule for the port. Runs only when the configured HOST binds beyond loopback.
 */
async function reportRemoteAccess(config) {
  logLine('remote access: reporting');
  const firewall = await ensureRemoteFirewallRule(config.port);
  logLine(`remote access: firewall status ${firewall}`);
  say(t('remoteTitle'));
  const addresses = localIPv4Addresses();
  if (addresses.length > 0) {
    for (const address of addresses.slice(0, 3)) say(t('remoteUrl', `http://${address}:${config.port}`));
  } else {
    say(t('remoteNoAddress', config.port));
  }
  if (firewall === 'created') say(t('firewallCreated', firewallRuleName(config.port), config.port));
  if (firewall === 'prompted') say(t('firewallPrompted', firewallRuleName(config.port)));
  if (firewall === 'failed') say(t('firewallFailed', firewallRuleCommand(config.port)));
  const publicIp = await detectPublicIPv4();
  if (publicIp) {
    say(t('remotePublic', `http://${publicIp}:${config.port}`));
    say(t('remoteForward', config.port));
  } else {
    say(t('remoteForwardUnknown', config.port));
  }
  say(t('remoteWarning'));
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
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g;
/**
 * Turns the server's log lines into something a person can read. BookOrbit logs JSON in production
 * and colourised text through pino-pretty in development; the console escapes only add noise here.
 */
export function humanizeLogLine(line) {
  const plain = String(line).replace(ANSI_ESCAPE, '');
  try {
    const entry = JSON.parse(plain);
    if (entry && typeof entry === 'object' && entry.msg !== undefined) {
      const context = entry.context ? `[${entry.context}] ` : '';
      return `${context}${entry.msg}`.slice(0, 600);
    }
  } catch {
    // plain text line
  }
  return plain.slice(0, 600);
}

/** Lines that mean the process died or gave up: they matter more than "job finished" chatter. */
const FAILURE_LINE = /\b(error|errors|failed|failure|fatal|panic|exception|unhandled|cannot|can not|refused|denied)\b|\bE[A-Z]{3,}\b|"level":(50|60)|Не удалось|не запустил/i;
/**
 * The tail of the server log as a person should see it after the server failed: the newest failure
 * lines with a little of their context, so a crash is not hidden behind a wall of idle job output.
 * Plain tail when nothing looks like a failure, so an unexpected reason is still visible.
 */
export function failureTail(lines, limit = 25) {
  const readable = lines.map((line) => humanizeLogLine(line));
  const failures = readable.map((text, index) => (FAILURE_LINE.test(text) ? index : -1)).filter((index) => index >= 0);
  if (failures.length === 0) return readable.slice(-limit);
  // The first failure with its context: the process usually says what it was doing right before it.
  const head = [];
  for (let index = Math.max(0, failures[0] - 2); index <= Math.min(readable.length - 1, failures[0] + 2); index++) head.push(index);
  // The last lines of the log as well: they are where a reader looks after the window closes, and
  // they show whether anything happened at all after the failure.
  const newest = readable.map((_, index) => index).slice(-5);
  const budget = Math.max(0, limit - head.length - newest.length);
  const chosen = new Set([...head, ...newest, ...failures.filter((index) => !head.includes(index) && !newest.includes(index)).slice(-budget)]);
  return [...chosen].sort((a, b) => a - b).slice(0, limit).map((index) => readable[index]);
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

function configTemplate({ port, jwtSecret, setupToken, dbPassword, encryptionKey }) {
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
    '# 0.0.0.0   - доступен с других устройств в локальной сети (телефон, читалка)',
    '#             и из интернета (нужен проброс порта на роутере). Лаунчер сам',
    '#             разрешит порт в брандмауэре Windows (может понадобиться подтверждение',
    '#             UAC) и покажет доступные адреса, в том числе внешний, в окне запуска.',
    '# 127.0.0.1 = this computer only, 0.0.0.0 = reachable from the local network',
    '#             and from the internet (with a port forwarding rule on the router).',
    '#             The launcher allows the port in the Windows firewall (a UAC',
    '#             confirmation may be needed) and shows the addresses, public one',
    '#             included, when it starts.',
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
    '# Prowlarr и .NET уже в архиве. Локальный сервер запускается автоматически.',
    '# Чтобы использовать свой Prowlarr, задайте обе переменные URL и API_KEY.',
    '# Bundled Prowlarr runs automatically. Both URL and API key select an external instance.',
    '# Добавлять источники книг: core — основные и проверенные из вашей сети (по умолчанию),',
    '# all — весь набор (включая общие трекеры), 0 — не добавлять автоматически.',
    '# In core mode, extra launcher-managed sources are disabled; custom sources are untouched.',
    '#PORTABLE_BOOK_INDEXERS=core',
    '#PROWLARR_BUNDLED=0',
    '#PROWLARR_URL=http://prowlarr:9696',
    '#PROWLARR_API_KEY=your-prowlarr-api-key',
    '#PROWLARR_ALLOW_PRIVATE=1',
    '',
    '# --- Секреты, созданы автоматически. Не публикуйте и не меняйте без необходимости. ---',
    '# --- Secrets, generated automatically. Keep them private. ---',
    `JWT_SECRET=${jwtSecret}`,
    `SETUP_BOOTSTRAP_TOKEN=${setupToken}`,
    `POSTGRES_PASSWORD=${dbPassword}`,
    `BOOK_REQUEST_ENCRYPTION_KEY=${encryptionKey}`,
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
    const text = configTemplate({ port, jwtSecret: randomSecret(48), setupToken: randomReadableToken(), dbPassword: randomSecret(24), encryptionKey: randomSecret(32) });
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
    ['BOOK_REQUEST_ENCRYPTION_KEY', () => randomSecret(32)],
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

export function parseGithubRepoSlug(raw) {
  const cleaned = String(raw || '').trim().replace(/\/+$/, '');
  if (!cleaned) return null;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) return cleaned.replace(/\.git$/i, '');
  const match = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(cleaned);
  return match ? match[1] : null;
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

  // Keep the raw Prowlarr credential out of the migration and server environments.
  // Connection defaults of some other PostgreSQL installation must not reach the server.
  for (const key of Object.keys(env)) {
    // PORTABLE_START_TIMEOUT_MS only paces the launcher's own health check.
    if (/^(PG[A-Z]+|PROWLARR_.*|PORTABLE_PROWLARR_SEED|PORTABLE_START_TIMEOUT_MS)$/i.test(key)) delete env[key];
  }

  const info = readJson(FILE.buildInfo) ?? {};
  const repoSlug = parseGithubRepoSlug(config.values.get('PORTABLE_UPDATE_REPO') || info.packagingRepository || DEFAULT_PORTABLE_REPO);

  env.NODE_ENV = 'production';
  env.NODE_USE_SYSTEM_CA ??= '1';
  env.PORT = String(config.port);
  env.HOST = config.host;
  env.APP_URL = config.appUrl;
  env.DATABASE_URL = `postgres://${DB_USER}:${encodeURIComponent(config.dbPassword)}@127.0.0.1:${pgPort}/${DB_NAME}`;
  env.APP_DATA_PATH = DIR.appData;
  env.LIBRARY_BROWSE_ROOT = config.browseRoot;
  env.APP_VERSION = appVersion();
  if (info.packageRevision) env.PORTABLE_PACKAGE_REVISION = String(info.packageRevision);
  if (repoSlug && !config.values.has('PORTABLE_RELEASES_API')) {
    env.PORTABLE_RELEASES_API = `https://api.github.com/repos/${repoSlug}/releases/latest`;
  }
  env.JWT_SECRET = config.values.get('JWT_SECRET');
  env.SETUP_BOOTSTRAP_TOKEN = config.setupToken;
  // Required by BookOrbit to store encrypted indexer/download-client credentials (AES-256-GCM).
  if (config.values.get('BOOK_REQUEST_ENCRYPTION_KEY')) {
    env.BOOK_REQUEST_ENCRYPTION_KEY = config.values.get('BOOK_REQUEST_ENCRYPTION_KEY');
  }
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

const YANDEX_BOOKS_INFO = {
  key: 'yandexbooks', name: 'Yandex Books', version: '0.1.0', specVersion: '1',
  avatarUrl: null, authenticationRequired: false, mediaTypes: ['book', 'audiobook', 'comic'],
  lookup: true,
  supportedFields: ['title', 'description', 'cover', 'audioCover', 'authors', 'narrators', 'publisher', 'publishedYear', 'language', 'pageCount', 'duration', 'seriesName', 'seriesIndex', 'genres'],
  searchParams: ['limit'], idMaxLength: 32, bookUrlTemplate: null,
  rateLimit: { maxConcurrency: 1, minIntervalMs: 500 }, coverShape: null, color: '#ff5d5d',
};

async function seedYandexBooksProvider(config, pgPort, providerPort) {
  const baseUrl = `http://127.0.0.1:${providerPort}`;
  const info = JSON.stringify(YANDEX_BOOKS_INFO);
  const sql = `INSERT INTO metadata_http_providers (key, base_url, enabled, allow_private_address, timeout_ms, info, info_fetched_at, status, consecutive_failures) VALUES ('yandexbooks', '${baseUrl}', true, true, 15000, $portable$${info}$portable$::jsonb, now(), 'ok', 0) ON CONFLICT (key) DO UPDATE SET info = EXCLUDED.info, info_fetched_at = now(), status = 'ok', consecutive_failures = 0, last_error = NULL, enabled = CASE WHEN metadata_http_providers.last_error = 'portable Yandex Books provider failed to start' THEN true ELSE metadata_http_providers.enabled END WHERE metadata_http_providers.base_url = '${baseUrl}'`;
  const result = await runPg(config, 'psql', [...psqlArgs(pgPort, DB_NAME), '-c', sql]);
  if (result.code !== 0) throw new Error(`could not register the bundled provider: ${result.output.trim()}`);
  logLine(`bundled Yandex Books provider registered at ${baseUrl}`);
}

async function disableFailedYandexBooksProvider(config, pgPort) {
  const sql = `UPDATE metadata_http_providers SET enabled = false, status = 'unreachable', last_error = 'portable Yandex Books provider failed to start', consecutive_failures = GREATEST(consecutive_failures, 3) WHERE key = 'yandexbooks' AND base_url = 'http://127.0.0.1:18080'`;
  const result = await runPg(config, 'psql', [...psqlArgs(pgPort, DB_NAME), '-c', sql], { allowFail: true });
  if (result.code !== 0) logLine(`could not disable unavailable bundled Yandex Books row: ${result.output.trim()}`);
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
  await stopYandexBooks(ROOT, lock?.yandexBooks, null, logLine);
  await stopProwlarr(ROOT, lock?.prowlarr, null, logLine);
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
    // "Already running" is only true when the server actually answers: a stuck launcher holding
    // the folder must not be reported as a working BookOrbit, and opening its address would fail.
    const lock = readLock();
    const health = await httpGetJson(`${lock?.localUrl ?? localBaseUrl(config)}/api/v1/health`, 3000);
    if (health.status !== 200) {
      sayErr(t('statusUnresponsive'));
      sayErr(t('seeLog', FILE.serverLog));
      await pauseBeforeClosing(options);
      return 1;
    }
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

  const state = {
    stopping: false, stopRequested: false, server: null, serverExited: false, serverLog: null,
    pgStarted: false, prowlarr: null, prowlarrChild: null, yandexBooks: null, yandexBooksChild: null, exitCode: 0,
    serverExitCode: null, serverClosed: null, serverStarted: false,
  };
  let resolveStop;
  const stopSignal = new Promise((resolve) => {
    resolveStop = resolve;
  });
  const requestStop = (reason) => {
    if (state.stopRequested) return;
    state.stopRequested = true;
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
    await stopYandexBooks(ROOT, state.yandexBooks, state.yandexBooksChild, logLine);
    await stopProwlarr(ROOT, state.prowlarr, state.prowlarrChild, logLine);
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

    try {
      await seedBundledPlugins({ appDataDir: DIR.appData, bundledPluginsDir: path.join(DIR.app, 'portable-plugins') });
    } catch (error) {
      // Plugins are an optional addition: a bad or incomplete bundle must not prevent BookOrbit
      // or the portable build's existing features from starting.
      logLine(`portable plugin seeding skipped: ${error?.message ?? error}`);
      sayErr(`Bundled plugins could not be initialized: ${error?.message ?? error}`);
    }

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
    env.PORTABLE_BOOK_INDEXERS = bookIndexerMode(config.values.get('PORTABLE_BOOK_INDEXERS'));

    try {
      state.yandexBooks = await startYandexBooks({
        root: ROOT, logFile: FILE.yandexBooksLog, log: logLine,
        onSpawn: (instance, child) => {
          state.yandexBooks = instance;
          state.yandexBooksChild = child;
          writeLock({ ...readLock(), yandexBooks: instance });
        },
        cancelled: () => state.stopRequested,
      });
      await seedYandexBooksProvider(config, pgPort, state.yandexBooks.port);
      say(t('yandexBooksReady'));
    } catch (error) {
      await stopYandexBooks(ROOT, state.yandexBooks, state.yandexBooksChild, logLine);
      state.yandexBooks = state.yandexBooksChild = null;
      await disableFailedYandexBooksProvider(config, pgPort);
      if (!state.stopRequested) sayErr(t('yandexBooksFailed', error.message));
    }

    try {
      await configureProwlarr(config, env, state);
    } catch (error) {
      await stopProwlarr(ROOT, state.prowlarr, state.prowlarrChild, logLine);
      state.prowlarr = state.prowlarrChild = null;
      if (!state.stopRequested) sayErr(t('prowlarrFailed', error.message));
    }
    if (state.stopRequested) {
      await shutdown();
      return 0;
    }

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
    // 'exit' can fire before the last output has been read from the pipes; 'close' comes after.
    state.serverClosed = new Promise((resolve) => server.once('close', resolve));
    writeLock({ pid: process.pid, state: 'starting', startedAt: new Date().toISOString(), root: ROOT, pgPort, serverPid: server.pid, prowlarr: state.prowlarr, yandexBooks: state.yandexBooks });

    const baseUrl = localBaseUrl(config);
    const deadline = Date.now() + startTimeoutMs();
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
      // Unread output can still be in flight when the exit event fires: read it before reporting.
      if (state.serverExited) await Promise.race([state.serverClosed, sleep(3000)]);
      throw serverFailure(state, FILE.serverLog);
    }
    say(t('ok'));
    state.serverStarted = true;

    const setupStatus = await httpGetJson(`${baseUrl}/api/v1/auth/setup-status`, 5000);
    const needsSetup = setupStatus.body?.needsSetup === true;
    writeLock({
      pid: process.pid,
      state: 'running',
      startedAt: new Date().toISOString(),
      root: ROOT,
      pgPort,
      serverPid: server.pid,
      prowlarr: state.prowlarr,
      yandexBooks: state.yandexBooks,
      port: config.port,
      url: config.appUrl,
      localUrl: baseUrl,
    });

    say('');
    say(t('ready'));
    say(t('address', config.appUrl));
    if (state.prowlarr) say(t('prowlarrUrl', state.prowlarr.port));
    logLine(`config: HOST=${config.host} PORT=${config.port} file=${FILE.config}`);
    if (isRemoteBindHost(config.host)) await reportRemoteAccess(config);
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
      // Read what the process wrote last before the shutdown below closes the log.
      await Promise.race([state.serverClosed, sleep(3000)]);
      sayErr('');
      sayErr(t('serverCrashed', state.serverExitCode));
      sayErr('');
      for (const line of serverFailureDetail(state)) sayErr(line);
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
      await stopYandexBooks(ROOT, state.yandexBooks, state.yandexBooksChild, logLine);
      await stopProwlarr(ROOT, state.prowlarr, state.prowlarrChild, logLine);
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

/**
 * The lines shown under "the server did not start" / "the server exited": the log tail, what the
 * exit code means when there is one, and the path of the complete log. Both failure paths use it,
 * so a crash never explains less than a failed start.
 */
function serverFailureDetail(state, files = rotatedLogs(), { withLog = true } = {}) {
  const lines = failureTail(serverLogTail(files), 25);
  if (state.serverExited) {
    // started: the server had already answered its health check, so this is a crash, not a bad start.
    const reason = t('serverExitCode', state.serverExitCode, Boolean(state.serverStarted));
    if (reason) lines.push('', reason);
  } else {
    // The process is still alive: it is not a crash, the health check simply ran out of time.
    lines.push('', t('serverExitTimeout'));
  }
  // LauncherError already prints the log path; the crash path prints it here.
  if (withLog) for (const file of files) lines.push('', t('seeLog', file));
  return lines;
}

/**
 * How long the server gets to answer its health check. Three minutes covers an antivirus scanning the
 * folder on the first run; PORTABLE_START_TIMEOUT_MS shortens it for tests.
 */
function startTimeoutMs() {
  return Number(process.env.PORTABLE_START_TIMEOUT_MS) || 180000;
}

/** The server log and its rotated predecessors, newest first: openServerLog keeps three of them. */
function rotatedLogs(file = FILE.serverLog, keep = 3) {
  const files = [file];
  for (let index = 1; index <= keep; index++) files.push(`${file}.${index}`);
  return files.filter((candidate) => { try { return fs.existsSync(candidate); } catch { return false; } });
}

/**
 * The newest lines of the server log. A crash right after a rotation leaves the current file almost
 * empty, so the rotated predecessor is read as well; nothing is duplicated.
 */
function serverLogTail(files, wanted = 120) {
  const lines = [];
  for (const file of files) {
    const part = tailOfFile(file, wanted);
    if (part.length === 0) continue;
    // Each older file ends where the newer one begins only if the rotation happened mid-line.
    while (lines.length > 0 && part.length > 0 && part[part.length - 1] === lines[0]) part.pop();
    lines.unshift(...part);
    if (lines.length >= wanted) break;
  }
  // Only this launch: the marker openServerLog writes first makes an older crash in the same file
  // look like the cause of the current one.
  const marker = lines.map((line, index) => (line.includes('launcher start =====') ? index : -1)).filter((index) => index >= 0).pop();
  return (marker === undefined ? lines : lines.slice(marker + 1)).slice(-wanted);
}

/** The launcher error for a server that never answered its health check. */
function serverFailure(state, logFile = FILE.serverLog) {
  const detail = serverFailureDetail(state, rotatedLogs(logFile), { withLog: false }).join('\n');
  return new LauncherError(t('serverStartFailed'), { detail, logFile });
}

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
      if (lock.prowlarr && isPidAlive(lock.prowlarr.pid)) say(t('prowlarrUrl', lock.prowlarr.port));
      return 0;
    }
  }
  // A launcher that still holds the folder while the health check fails is not "not running":
  // saying so sends the user hunting for a fault that is really a server still starting (or stuck).
  if (lock && isPidAlive(lock.pid)) {
    say(t(lock.state === 'running' ? 'statusUnresponsive' : 'statusStarting'));
    say(t('seeLog', FILE.serverLog));
    return 3;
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
// Self-update (preserves data, settings, books and custom portable modifications)
// ---------------------------------------------------------------------------------------------

const REPLACEABLE_BUNDLE_ITEMS = [
  'app',
  'runtime',
  'licenses',
  'Start-BookOrbit.cmd',
  'Stop-BookOrbit.cmd',
  'Update-BookOrbit.cmd',
  'README.txt',
  'build-info.json',
  'LICENSE',
  'NOTICE',
  'ADDITIONAL_TERMS.md',
  'THIRD-PARTY-NOTICES.txt',
];

export function parsePortableReleaseTag(raw) {
  const cleaned = String(raw || '').trim();
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-portable\.(\d+)(?:\.(\d+))?)?$/.exec(cleaned);
  if (!match) return null;
  return {
    raw: cleaned,
    semver: [Number(match[1]), Number(match[2]), Number(match[3])],
    portableRev: match[4] !== undefined ? Number(match[4]) : null,
    attempt: match[5] !== undefined ? Number(match[5]) : 0,
  };
}

export function isPortableReleaseNewer(candidateTag, currentInfo = {}) {
  const next = parsePortableReleaseTag(candidateTag);
  if (!next) return false;
  const current =
    parsePortableReleaseTag(currentInfo?.packageRevision) ??
    parsePortableReleaseTag(currentInfo?.appVersion);
  if (!current) return true;
  for (let i = 0; i < 3; i++) {
    if (next.semver[i] !== current.semver[i]) return next.semver[i] > current.semver[i];
  }
  if (next.portableRev !== null && current.portableRev !== null) {
    if (next.portableRev !== current.portableRev) return next.portableRev > current.portableRev;
    return next.attempt > current.attempt;
  }
  return next.portableRev !== null && current.portableRev === null;
}

function sha256OfFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

const PORTABLE_PLUGIN_SEED_SCHEMA = 1;
const PORTABLE_PLUGIN_TYPE = /^[a-z0-9][a-z0-9-]{0,29}$/;
const PORTABLE_PLUGIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PORTABLE_PLUGIN_SHA256 = /^[a-f0-9]{64}$/;

function maybeLstat(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

function atomicWriteJson(file, value) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(temporary, file);
    return;
  } catch (renameError) {
    if (!maybeLstat(file)) {
      fs.rmSync(temporary, { force: true });
      throw renameError;
    }
    const backup = `${file}.${process.pid}.${Date.now()}.bak`;
    try {
      fs.renameSync(file, backup);
      fs.renameSync(temporary, file);
      fs.rmSync(backup, { force: true });
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      if (!maybeLstat(file) && maybeLstat(backup)) {
        try {
          fs.renameSync(backup, file);
        } catch {
          // Keep the previous state file as a backup if it cannot be restored.
        }
      }
      throw error;
    }
  }
}

function atomicReplacePluginEntry(source, destination) {
  const temporary = `${destination}.${process.pid}.${Date.now()}.tmp`;
  fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
  try {
    fs.renameSync(temporary, destination);
    return;
  } catch (renameError) {
    const backup = `${destination}.${process.pid}.${Date.now()}.bak`;
    try {
      fs.renameSync(destination, backup);
      try {
        fs.renameSync(temporary, destination);
      } catch (error) {
        if (!maybeLstat(destination) && maybeLstat(backup)) fs.renameSync(backup, destination);
        throw error;
      }
      fs.rmSync(backup, { force: true });
    } catch (fallbackError) {
      fs.rmSync(temporary, { force: true });
      if (!maybeLstat(destination) && maybeLstat(backup)) {
        try {
          fs.renameSync(backup, destination);
        } catch {
          // Keep the backup on disk rather than destroy the last known-good entrypoint.
        }
      }
      if (fallbackError !== renameError) throw fallbackError;
      throw renameError;
    }
  }
}

function readPortableSeedState(file) {
  const saved = readJson(file);
  if (saved?.schemaVersion !== PORTABLE_PLUGIN_SEED_SCHEMA || typeof saved.plugins !== 'object' || saved.plugins === null) {
    return { schemaVersion: PORTABLE_PLUGIN_SEED_SCHEMA, plugins: {} };
  }
  const plugins = {};
  for (const [type, entry] of Object.entries(saved.plugins)) {
    if (!PORTABLE_PLUGIN_TYPE.test(type) || !['bundled', 'preserved', 'removed'].includes(entry?.status)) continue;
    plugins[type] = entry;
  }
  return { schemaVersion: PORTABLE_PLUGIN_SEED_SCHEMA, plugins };
}

/** Seeds the release's signed-plugin entrypoints into writable app data without replacing user code. */
export async function seedBundledPlugins({ appDataDir = DIR.appData, bundledPluginsDir = path.join(DIR.app, 'portable-plugins'), log = logLine } = {}) {
  const manifestFile = path.join(bundledPluginsDir, 'manifest.json');
  if (!maybeLstat(manifestFile)) return { seeded: [], updated: [], preserved: [], removed: [], errors: [] };
  const manifest = readJson(manifestFile);
  if (manifest?.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(manifest.commit ?? '') ||
      !Array.isArray(manifest.plugins) || manifest.plugins.length === 0) {
    throw new Error(`invalid bundled plugin manifest: ${manifestFile}`);
  }

  const pluginRoot = path.join(appDataDir, 'plugins', 'indexers');
  const stateFile = path.join(appDataDir, 'portable-plugin-seed.json');
  const seedState = readPortableSeedState(stateFile);
  const summary = { seeded: [], updated: [], preserved: [], removed: [], errors: [] };
  const seen = new Set();
  fs.mkdirSync(pluginRoot, { recursive: true });

  for (const plugin of manifest.plugins) {
    const { type, version, file, sha256 } = plugin ?? {};
    if (!PORTABLE_PLUGIN_TYPE.test(type ?? '') || file !== `indexers/${type}/index.mjs` ||
        !PORTABLE_PLUGIN_VERSION.test(version ?? '') || !PORTABLE_PLUGIN_SHA256.test(sha256 ?? '') || seen.has(type)) {
      throw new Error(`invalid or duplicate plugin entry in ${manifestFile}: ${JSON.stringify(plugin)}`);
    }
    seen.add(type);

    const source = path.join(bundledPluginsDir, ...file.split('/'));
    const sourceStat = maybeLstat(source);
    if (!sourceStat?.isFile() || sourceStat.isSymbolicLink()) {
      summary.errors.push(`${type}: bundled entrypoint is missing or not a regular file`);
      log(`portable plugin ${type}: bundled entrypoint is missing or not a regular file`);
      continue;
    }
    const bundledHash = await sha256OfFile(source);
    if (bundledHash !== sha256) {
      summary.errors.push(`${type}: bundled entrypoint SHA-256 does not match manifest`);
      log(`portable plugin ${type}: bundled entrypoint SHA-256 does not match manifest`);
      continue;
    }

    const destinationDir = path.join(pluginRoot, type);
    const destination = path.join(destinationDir, 'index.mjs');
    const prior = seedState.plugins[type];

    try {
      if (prior?.status === 'preserved' || prior?.status === 'removed') continue;

      if (prior?.status === 'bundled') {
        const directoryStat = maybeLstat(destinationDir);
        if (!directoryStat) {
          seedState.plugins[type] = { ...prior, status: 'removed' };
          summary.removed.push(type);
          log(`portable plugin ${type}: previously bundled plugin was removed; it will stay removed`);
          continue;
        }
        const entryStat = maybeLstat(destination);
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || !entryStat?.isFile() || entryStat.isSymbolicLink()) {
          seedState.plugins[type] = { ...prior, status: 'preserved' };
          summary.preserved.push(type);
          log(`portable plugin ${type}: existing plugin files are not a plain bundled entrypoint; preserving them`);
          continue;
        }
        const installedHash = await sha256OfFile(destination);
        if (installedHash !== prior.sha256) {
          seedState.plugins[type] = { ...prior, status: 'preserved' };
          summary.preserved.push(type);
          log(`portable plugin ${type}: existing entrypoint differs from the previous bundled version; preserving the installed or updated plugin`);
          continue;
        }
        if (installedHash !== bundledHash) {
          atomicReplacePluginEntry(source, destination);
          summary.updated.push(type);
          log(`portable plugin ${type}: updated untouched bundled entrypoint ${prior.version} -> ${version}`);
        }
        seedState.plugins[type] = { status: 'bundled', version, sha256: bundledHash };
        continue;
      }

      // A plugin installed before this build, even with the same type, belongs to the user.
      if (maybeLstat(destinationDir)) {
        seedState.plugins[type] = { status: 'preserved', version: null, sha256: null };
        summary.preserved.push(type);
        log(`portable plugin ${type}: an existing plugin is installed; preserving it`);
        continue;
      }

      // Stage outside the indexer scan root, then rename the complete directory into place.
      const temporaryDir = path.join(appDataDir, `.portable-plugin-seed-${type}-${process.pid}-${Date.now()}`);
      fs.mkdirSync(temporaryDir);
      try {
        fs.copyFileSync(source, path.join(temporaryDir, 'index.mjs'));
        try {
          fs.renameSync(temporaryDir, destinationDir);
          seedState.plugins[type] = { status: 'bundled', version, sha256: bundledHash };
          summary.seeded.push(type);
          log(`portable plugin ${type} ${version}: seeded into ${destinationDir}`);
        } catch (error) {
          if (!maybeLstat(destinationDir)) throw error;
          seedState.plugins[type] = { status: 'preserved', version: null, sha256: null };
          summary.preserved.push(type);
          log(`portable plugin ${type}: another installation appeared; preserving it`);
        }
      } finally {
        fs.rmSync(temporaryDir, { recursive: true, force: true });
      }
    } catch (error) {
      summary.errors.push(`${type}: ${error?.message ?? error}`);
      log(`portable plugin ${type}: seeding failed: ${error?.message ?? error}`);
    }
  }

  atomicWriteJson(stateFile, {
    schemaVersion: PORTABLE_PLUGIN_SEED_SCHEMA,
    repository: manifest.repository,
    commit: manifest.commit,
    plugins: seedState.plugins,
  });
  return summary;
}

function moveItemSameDrive(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      fs.cpSync(from, to, { recursive: true });
      fs.rmSync(from, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

/**
 * Atomically replaces program files (`app`, `runtime`, `.cmd`, docs) in `targetRoot` from a staged
 * extracted archive while keeping `data` and `books` untouched, with automatic rollback on failure.
 */
export function applyPortableUpdate({ targetRoot, stagedDir, allowUnmodified = false, log = () => {} }) {
  const root = path.resolve(targetRoot);
  const candidateSubfolder = path.join(stagedDir, 'BookOrbit-Portable');
  const bundleRoot = fs.existsSync(path.join(candidateSubfolder, 'build-info.json')) ? candidateSubfolder : stagedDir;

  const nextInfo = readJson(path.join(bundleRoot, 'build-info.json'));
  if (!nextInfo || typeof nextInfo !== 'object') {
    throw new LauncherError(t('updateInvalidArchive', 'build-info.json is missing or unreadable'));
  }

  const requiredFiles = ['app/dist/main.js', 'app/dist/scripts/migrate.js', 'app/public/index.html'];
  if (fs.existsSync(path.join(root, 'runtime', 'node', 'node.exe'))) {
    requiredFiles.push('runtime/node/node.exe', 'runtime/pgsql/bin/postgres.exe', 'runtime/launcher/prowlarr.mjs', 'runtime/launcher/book-indexers.mjs',
      'runtime/prowlarr/book-indexers.json', 'runtime/prowlarr/bin/Prowlarr.Console.exe', 'runtime/dotnet/dotnet.exe');
  }
  for (const rel of requiredFiles) {
    if (!fs.existsSync(path.join(bundleRoot, ...rel.split('/')))) {
      throw new LauncherError(t('updateInvalidArchive', `${rel} is missing`));
    }
  }

  const hasPortableMods =
    (Array.isArray(nextInfo.mods) && nextInfo.mods.length > 0) ||
    (Array.isArray(nextInfo.patches) && nextInfo.patches.length > 0);
  if (!allowUnmodified && !hasPortableMods) {
    throw new LauncherError(t('updateMissingMods'));
  }

  const pgVersionFile = path.join(root, 'data', 'pgdata', 'PG_VERSION');
  if (fs.existsSync(pgVersionFile) && nextInfo.postgresMajor) {
    const haveMajor = fs.readFileSync(pgVersionFile, 'utf8').trim();
    const needMajor = String(nextInfo.postgresMajor).trim();
    if (haveMajor && needMajor && haveMajor !== needMajor) {
      throw new LauncherError(t('pgMajorMismatch', haveMajor, needMajor));
    }
  }

  const previousInfo = readJson(path.join(root, 'build-info.json')) ?? {};
  const nextModIds = new Set((Array.isArray(nextInfo.mods) ? nextInfo.mods : []).map((mod) => mod?.id));
  if (Array.isArray(previousInfo.mods) && previousInfo.mods.some((mod) => mod?.id && !nextModIds.has(mod.id))) {
    throw new LauncherError(t('updateMissingMods'));
  }
  const tmpDir = path.join(root, 'data', 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  // If someone ran runtime\node\node.exe directly on Windows without Update-BookOrbit.cmd, rename
  // the running executable out of runtime\ first (NTFS allows renaming an open .exe file, which
  // frees the runtime\ directory itself to be moved).
  const runtimePrefix = `${path.join(root, 'runtime').toLowerCase()}${path.sep}`;
  if (IS_WIN && process.execPath.toLowerCase().startsWith(runtimePrefix) && fs.existsSync(process.execPath)) {
    moveItemSameDrive(process.execPath, path.join(tmpDir, `retired-node-${process.pid}-${Date.now()}.exe`));
  }

  const rollbackDir = path.join(tmpDir, `update-rollback-${process.pid}-${Date.now()}`);
  fs.mkdirSync(rollbackDir, { recursive: true });
  const movedOut = [];
  const movedIn = [];

  try {
    for (const item of REPLACEABLE_BUNDLE_ITEMS) {
      const hasReplacement = fs.existsSync(path.join(bundleRoot, item));
      const currentPath = path.join(root, item);
      if (hasReplacement && fs.existsSync(currentPath)) {
        moveItemSameDrive(currentPath, path.join(rollbackDir, item));
        movedOut.push(item);
      }
    }
    for (const item of REPLACEABLE_BUNDLE_ITEMS) {
      const stagedPath = path.join(bundleRoot, item);
      if (!fs.existsSync(stagedPath)) continue;
      moveItemSameDrive(stagedPath, path.join(root, item));
      movedIn.push(item);
    }
  } catch (error) {
    log(`update swap failed (${error?.message ?? error}); rolling back`);
    for (const item of movedIn.reverse()) {
      try {
        fs.rmSync(path.join(root, item), { recursive: true, force: true });
      } catch {
        // best effort before restoring previous files
      }
    }
    for (const item of movedOut.reverse()) {
      try {
        moveItemSameDrive(path.join(rollbackDir, item), path.join(root, item));
      } catch {
        // keep remaining rollback files in rollbackDir for inspection
      }
    }
    throw error;
  }

  try {
    fs.rmSync(rollbackDir, { recursive: true, force: true });
  } catch {
    // cleaned up on next start by emptyTempFolder()
  }
  log(`updated portable installation: ${previousInfo.packageRevision ?? previousInfo.appVersion ?? 'unknown'} -> ${nextInfo.packageRevision ?? nextInfo.appVersion}`);
  return { previousInfo, nextInfo };
}

async function fetchGithubJson(url) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'bookorbit-portable-launcher',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token && /^https:\/\/api\.github\.com\//i.test(url)) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { redirect: 'follow', headers, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  if (!res.ok) {
    // GitHub answers 404 instead of 403 for private repositories requested without a token.
    if (res.status === 404 || res.status === 401) {
      const error = new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 240)}`);
      error.status = res.status;
      throw error;
    }
    throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 240)}`);
  }
  return JSON.parse(text);
}

async function downloadToFile(url, destFile) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  const headers = { 'User-Agent': 'bookorbit-portable-launcher' };
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token && /^https:\/\/(api\.)?github\.com\//i.test(url)) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { redirect: 'follow', headers, signal: AbortSignal.timeout(30 * 60 * 1000) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} downloading ${url}`);
  const part = `${destFile}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part));
    fs.renameSync(part, destFile);
  } catch (error) {
    fs.rmSync(part, { force: true });
    throw error;
  }
}

async function extractZipToDir(zipFile, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (IS_WIN) {
    const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(tar)) {
      const res = await runCaptured(tar, ['-xf', zipFile, '-C', destDir], { timeoutMs: 15 * 60 * 1000 });
      if (res.code === 0) return;
      logLine(`tar.exe -xf failed (exit=${res.code}), falling back to Expand-Archive: ${res.output}`);
    }
    const escapedZip = zipFile.replace(/'/g, "''");
    const escapedDest = destDir.replace(/'/g, "''");
    const ps = await runCaptured(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`],
      { timeoutMs: 20 * 60 * 1000 },
    );
    if (ps.code !== 0) throw new LauncherError(t('updateFailed'), { detail: ps.output, logFile: FILE.launcherLog });
    return;
  }
  const unzip = await runCaptured('unzip', ['-q', zipFile, '-d', destDir], { timeoutMs: 10 * 60 * 1000 });
  if (unzip.code !== 0) throw new LauncherError(t('updateFailed'), { detail: unzip.output, logFile: FILE.launcherLog });
}

function parseChecksumText(text) {
  const match = /\b([0-9a-f]{64})\b/i.exec(String(text || ''));
  return match ? match[1].toLowerCase() : null;
}

async function updateMain({ source, force, checkOnly, automatic = false }) {
  ensureFolders();
  const config = await loadConfig();
  lang = detectLanguage(config.values.get('LAUNCHER_LANG'));

  if (automatic && lockOwnerAlive(readLock())) return 0;
  const currentInfo = readJson(FILE.buildInfo) ?? {};
  say(t('updateCurrent', currentInfo.appVersion ?? 'Local build', currentInfo.packageRevision));

  const repoSlug = parseGithubRepoSlug(config.values.get('PORTABLE_UPDATE_REPO') || currentInfo.packagingRepository || DEFAULT_PORTABLE_REPO);
  let zipPath = null;
  let expectedSha256 = null;
  let downloadedDir = null;

  try {
    if (checkOnly || !source || /^https?:\/\//i.test(source)) {
      if (!source) {
        say(t('updateChecking'));
        let release;
        try {
          release = await fetchGithubJson(`https://api.github.com/repos/${repoSlug}/releases/latest`);
        } catch (error) {
          if (error.status !== 404 && error.status !== 401) throw error;
          // A private packaging repository cannot be queried without a token. Startup must not be
          // blocked by that, and an explicit update request should say what to do instead.
          if (automatic) {
            say(t('updateSkippedUnreachable'));
            return 0;
          }
          throw new LauncherError(t('updateAuthRequired', `https://github.com/${repoSlug}`));
        }
        const latestTag = String(release.tag_name ?? '').trim();
        const newer = isPortableReleaseNewer(latestTag, currentInfo);
        if (!newer && !force) {
          say(t('updateAlreadyCurrent', currentInfo.packageRevision ?? currentInfo.appVersion ?? latestTag));
          return 0;
        }
        say(t('updateAvailable', latestTag, release.html_url ?? `https://github.com/${repoSlug}/releases/tag/${latestTag}`));
        if (checkOnly) return 0;

        const assets = Array.isArray(release.assets) ? release.assets : [];
        const zipAsset = assets.find((item) => /-portable-win-x64\.zip$/i.test(item.name));
        if (!zipAsset?.browser_download_url) {
          throw new LauncherError(t('updateInvalidArchive', `no portable .zip asset found in release ${latestTag}`));
        }
        const shaAsset = assets.find((item) => item.name === `${zipAsset.name}.sha256`);
        if (!shaAsset?.browser_download_url) {
          throw new LauncherError(t('updateInvalidArchive', 'release checksum is missing'));
        }
        downloadedDir = path.join(DIR.tmp, `update-dl-${process.pid}-${Date.now()}`);
        zipPath = path.join(downloadedDir, zipAsset.name);
        say(t('updateDownloading', zipAsset.name));
        await downloadToFile(zipAsset.browser_download_url, zipPath);
        if (shaAsset?.browser_download_url) {
          const shaFile = `${zipPath}.sha256`;
          await downloadToFile(shaAsset.browser_download_url, shaFile);
          expectedSha256 = parseChecksumText(fs.readFileSync(shaFile, 'utf8'));
          if (!expectedSha256) throw new LauncherError(t('updateInvalidArchive', 'invalid release checksum'));
        }
      } else {
        if (checkOnly) return 0;
        downloadedDir = path.join(DIR.tmp, `update-dl-${process.pid}-${Date.now()}`);
        zipPath = path.join(downloadedDir, path.basename(new URL(source).pathname) || 'update.zip');
        say(t('updateDownloading', path.basename(zipPath)));
        await downloadToFile(source, zipPath);
      }
    } else {
      zipPath = path.resolve(source);
      if (!fs.existsSync(zipPath)) throw new LauncherError(t('restoreNoFile', zipPath));
      if (fs.existsSync(`${zipPath}.sha256`)) {
        expectedSha256 = parseChecksumText(fs.readFileSync(`${zipPath}.sha256`, 'utf8'));
      }
    }

    if (expectedSha256) {
      const actualSha256 = await sha256OfFile(zipPath);
      if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
        throw new LauncherError(t('updateChecksumMismatch', expectedSha256, actualSha256));
      }
    }

    const stageDir = path.join(DIR.tmp, `update-stage-${process.pid}-${Date.now()}`);
    try {
      say(t('updateExtracting'));
      await extractZipToDir(zipPath, stageDir);

      const running = lockOwnerAlive(readLock());
      if (automatic && running) return 0;
      if (clusterExists()) {
        say(t('updateBackingUp'));
        fs.mkdirSync(DIR.backups, { recursive: true });
        const preBackup = path.join(DIR.backups, `before-update-${timestamp()}.dump`);
        await backupMain(preBackup);
      }
      if (running) {
        const stopCode = await stopMain();
        if (stopCode !== 0) throw new LauncherError(t('stopTimeout'));
      } else {
        await cleanUpAfterDeadLauncher(config, readLock());
      }
      if (config.managedBrowseRoot) removeDriveLinks(config.browseRoot);

      say(t('updateApplying'));
      const { previousInfo, nextInfo } = applyPortableUpdate({
        targetRoot: ROOT,
        stagedDir: stageDir,
        log: logLine,
      });

      const fromLabel = previousInfo.packageRevision || previousInfo.appVersion || 'previous';
      const toLabel = nextInfo.packageRevision || nextInfo.appVersion || 'new';
      say('');
      say(t('updateDone', fromLabel, toLabel));
      return 0;
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  } finally {
    if (downloadedDir) fs.rmSync(downloadedDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

function parseArguments(argv) {
  const options = {
    command: 'start',
    noBrowser: false,
    verbose: false,
    pause: false,
    pauseOnFinish: false,
    noPause: false,
    force: false,
    value: null,
  };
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
    if (arg === '--root') {
      index++; // handled at startup when resolving ROOT
    } else if (arg === '--stop') options.command = 'stop';
    else if (arg === '--status') options.command = 'status';
    else if (arg === '--version') options.command = 'version';
    else if (arg === '--help' || arg === '-h' || arg === '/?') options.command = 'help';
    else if (arg === '--backup') {
      options.command = 'backup';
      options.value = takeValue();
    } else if (arg === '--restore') {
      options.command = 'restore';
      options.value = takeValue();
    } else if (arg === '--update') {
      options.command = 'update';
      options.value = takeValue();
    } else if (arg === '--auto-update') {
      options.command = 'auto-update';
    } else if (arg === '--check-update') {
      options.command = 'check-update';
    } else if (arg === '--watchdog') {
      options.command = 'watchdog';
      options.value = takeValue();
    } else if (arg === '--force') options.force = true;
    else if (arg === '--no-browser') options.noBrowser = true;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--pause-on-error') options.pause = true;
    else if (arg === '--pause-on-finish') {
      options.pause = true;
      options.pauseOnFinish = true;
    } else if (arg === '--no-pause') {
      options.noPause = true;
    } else if (options.command === 'update' && !options.value && !arg.startsWith('--')) {
      // Drag-and-drop onto Update-BookOrbit.cmd passes the zip path after --update.
      options.value = arg;
    }
  }
  if (options.noPause) {
    options.pause = false;
    options.pauseOnFinish = false;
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
    let code;
    if (options.command === 'stop') code = await stopMain();
    else if (options.command === 'status') code = await statusMain();
    else if (options.command === 'backup') code = await backupMain(options.value);
    else if (options.command === 'restore') code = await restoreMain(options.value);
    else if (options.command === 'update') code = await updateMain({ source: options.value, force: options.force, checkOnly: false });
    else if (options.command === 'auto-update') code = await updateMain({ automatic: true });
    else if (options.command === 'check-update') code = await updateMain({ source: null, force: options.force, checkOnly: true });
    else code = await startMain(options);
    if (options.pauseOnFinish) await pauseBeforeClosing(options);
    return code;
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
