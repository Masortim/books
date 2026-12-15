// Unit tests for launcher and documentation logic that can run without Windows.
// Run with: node --test packaging/test/launcher.test.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

import {
  applyPortableUpdate,
  createDriveLinks,
  defaultBrowseRoot,
  failureTail,
  firewallRuleCommand,
  firewallRuleName,
  isPortableReleaseNewer,
  humanizeLogLine,
  isRemoteBindHost,
  localIPv4Addresses,
  parseEnvText,
  parseGithubRepoSlug,
  parsePortableReleaseTag,
  removeDriveLinks,
  seedBundledPlugins,
} from '../launcher/launcher.mjs';
import { cachedAppMatchesUpstream } from '../lib/app.mjs';
import { hashFile } from '../lib/util.mjs';
import { renderNotices, renderReadme } from '../lib/docs.mjs';
import { addImport, replaceBraceBlock, writeStandaloneFile } from '../mods/helpers.mjs';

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

test('remote access: which HOST values expose BookOrbit beyond this computer', () => {
  assert.equal(isRemoteBindHost('127.0.0.1'), false);
  assert.equal(isRemoteBindHost('127.5.5.5'), false);
  assert.equal(isRemoteBindHost('::1'), false);
  assert.equal(isRemoteBindHost('localhost'), false);
  assert.equal(isRemoteBindHost(''), false);
  assert.equal(isRemoteBindHost(undefined), false);
  assert.equal(isRemoteBindHost('0.0.0.0'), true);
  assert.equal(isRemoteBindHost(' :: '), true);
  assert.equal(isRemoteBindHost('192.168.1.10'), true);
});

test('remote access: usable IPv4 addresses of this computer, private ranges first', () => {
  const interfaces = {
    'Ethernet 0': [
      { family: 'IPv4', address: '127.0.0.1', internal: true },
      { family: 'IPv4', address: '169.254.10.10', internal: false },
      { family: 'IPv4', address: '10.1.2.3', internal: false },
      { family: 'IPv6', address: 'fe80::1', internal: false },
    ],
    'Wi-Fi': [
      { family: 4, address: '192.168.1.10', internal: false },
      { family: 'IPv4', address: '192.168.1.10', internal: false },
    ],
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.20.0.1', internal: false }],
  };
  assert.deepEqual(localIPv4Addresses(interfaces), ['10.1.2.3', '192.168.1.10', '172.20.0.1']);
  assert.deepEqual(localIPv4Addresses({}), []);
  assert.deepEqual(localIPv4Addresses(null), []);
});

test('remote access: the firewall rule keeps a stable, quote-free name and command', () => {
  assert.equal(firewallRuleName(3000), 'BookOrbit-Portable-TCP-3000');
  assert.equal(
    firewallRuleCommand(3000),
    'netsh advfirewall firewall add rule name=BookOrbit-Portable-TCP-3000 dir=in action=allow protocol=TCP localport=3000 profile=any',
  );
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

test('server failure report: JSON lines become readable text and terminal colour codes are removed', () => {
  assert.equal(
    humanizeLogLine('{"level":50,"context":"Bootstrap","msg":"BookOrbit startup failed:"}'),
    '[Bootstrap] BookOrbit startup failed:',
  );
  // pino-pretty in a development run colours the level, the time and the message.
  assert.equal(
    humanizeLogLine('\u001b[32m[12:00:00.001]\u001b[39m \u001b[31mERROR\u001b[39m: cannot bind port'),
    '[12:00:00.001] ERROR: cannot bind port',
  );
  assert.equal(humanizeLogLine('plain text'), 'plain text');
});

test('server failure report: a crash is not hidden behind idle job output', () => {
  const idle = Array.from({ length: 60 }, (_, index) => `{"level":30,"msg":"job ${index} finished"}`);
  const crash = [
    '{"level":50,"msg":"BookOrbit startup failed:","context":"Bootstrap"}',
    'Error: connect ECONNREFUSED 127.0.0.1:54329',
    '    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)',
    ...idle,
  ];
  const tail = failureTail(crash, 25);
  assert.ok(tail.some((line) => line.includes('BookOrbit startup failed')), tail.join('\n'));
  assert.ok(tail.some((line) => line.includes('ECONNREFUSED')), tail.join('\n'));
  assert.ok(tail.length <= 25, `unexpected length ${tail.length}`);
  // The newest lines stay too: they are what a user reads at the end of the log.
  assert.ok(tail.includes('job 59 finished'), tail.join('\n'));
  // Oldest first, the way the log reads; the report is not re-sorted by relevance.
  assert.equal(tail[0], '[Bootstrap] BookOrbit startup failed:');
  assert.equal(tail[tail.length - 1], 'job 59 finished');
});

test('server failure report: idle-only logs fall back to the newest lines instead of an empty report', () => {
  const log = Array.from({ length: 40 }, (_, index) => `line ${index}`);
  assert.deepEqual(failureTail(log, 3), ['line 37', 'line 38', 'line 39']);
  assert.deepEqual(failureTail([], 25), []);
});

test('start: a server that dies is reported with its own log lines and an explained exit code', { skip: process.platform === 'win32' && 'uses POSIX PostgreSQL stubs' }, (t) => {
  // The exact failure the report is for: the window used to end with "did not start" and a tail of
  // idle job output, while the real reason (the last line the server wrote) was never shown.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-start-fail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'runtime', 'pgsql', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(root, 'runtime', 'launcher'), { recursive: true });
  fs.mkdirSync(path.join(root, 'app', 'dist', 'scripts'), { recursive: true });
  for (const name of ['launcher.mjs', 'prowlarr.mjs', 'book-indexers.mjs', 'domain-health.mjs', 'yandexbooks.mjs', 'server-preload.cjs']) {
    fs.copyFileSync(new URL(`../launcher/${name}`, import.meta.url), path.join(root, 'runtime', 'launcher', name));
  }
  const script = (file, body) => {
    fs.writeFileSync(path.join(bin, file), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  script('postgres', 'echo "postgres (PostgreSQL) 18.6"');
  script('initdb', 'exit 0');
  // A cluster that exists from the start: the launcher then skips initdb and only asks pg_ctl.
  fs.mkdirSync(path.join(root, 'data', 'pgdata'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'pgdata', 'PG_VERSION'), '18\n');
  script('pg_ctl', 'case "$1" in status) exit 3;; *) exit 0;; esac');
  script('psql', 'echo 1');
  fs.writeFileSync(path.join(root, 'app', 'dist', 'scripts', 'migrate.js'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(root, 'app', 'dist', 'main.js'), [
    "process.stdout.write(JSON.stringify({ level: 30, context: 'InstanceLoader', msg: 'BookRequestModule dependencies initialized' }) + '\\n');",
    "process.stdout.write(JSON.stringify({ level: 50, context: 'Bootstrap', msg: 'BookOrbit startup failed:' }) + '\\n');",
    "process.stderr.write('Error: listen EADDRINUSE: address already in use 127.0.0.1:3999\\n');",
    'setTimeout(() => process.exit(9), 50);',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({ appVersion: '3.12.0', postgresMajor: '18' }));

  const result = spawnSync(process.execPath, [new URL('../launcher/launcher.mjs', import.meta.url).pathname, '--root', root, '--no-pause', '--no-browser'], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, BOOKORBIT_LAUNCHER_LANG: 'ru', PORTABLE_START_TIMEOUT_MS: '5000' },
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  assert.equal(result.status, 1, output);
  assert.match(output, /Сервер BookOrbit не запустился\./, output);
  // The reason the server itself wrote, not a stray job line from the shared log file.
  assert.match(output, /BookOrbit startup failed:/, output);
  assert.match(output, /EADDRINUSE: address already in use 127\.0\.0\.1:3999/, output);
  // The exit code is explained, and the full log is still pointed at.
  assert.match(output, /Серверу не хватило памяти/, output);
  assert.match(output, /data\/logs\/server\.log|data\\logs\\server\.log/, output);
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
    openPlugins: {
      repository: 'https://github.com/orbit-plugins/bookorbit-open-plugins',
      commit: 'f7e1992404251e7c34f86755940932edc6c744bf',
      apiVersion: 1,
      license: 'MIT',
      licenseFile: 'licenses/bookorbit-open-plugins-MIT.txt',
      licenseSha256: 'c'.repeat(64),
      plugins: [
        { type: 'librivox', label: 'LibriVox', version: '1.1.0', file: 'indexers/librivox/index.mjs', sha256: 'a'.repeat(64) },
        { type: 'project-gutenberg', label: 'Project Gutenberg', version: '1.1.0', file: 'indexers/project-gutenberg/index.mjs', sha256: 'b'.repeat(64) },
      ],
    },
  };
  const readme = renderReadme(info);
  const notices = renderNotices(info, [{ name: 'pg', version: '8.0.0', license: 'MIT' }]);

  assert.doesNotMatch(readme, /немодифицирован/i);
  assert.doesNotMatch(readme, /\bunmodified\b/i);
  assert.match(readme, /МОДИФИЦИРОВАННАЯ/);
  assert.match(readme, /2026-11-10/);
  assert.match(readme, /любого локального диска/);
  assert.match(readme, /LibriVox/);
  assert.match(readme, /Project Gutenberg/);
  assert.match(readme, /не перезаписываются/);
  assert.match(readme, /app\\patches/);

  assert.doesNotMatch(notices, /\bunmodified\b/i);
  assert.match(notices, /modified on 2026-11-10/);
  assert.match(notices, /BookOrbit Open Plugins/);
  assert.match(notices, /bookorbit-open-plugins-MIT/);
  assert.match(notices, /f7e1992404251e7c34f86755940932edc6c744bf/);
  assert.match(notices, /Project Gutenberg/);
  assert.match(notices, /bookorbit-windows-drives\.patch/);
  assert.match(readme, /Update-BookOrbit\.cmd/);
  // Remote access over the network and the internet is documented in both languages.
  assert.match(readme, /HOST=0\.0\.0\.0/);
  assert.match(readme, /брандмауэр/i);
  assert.match(readme, /проброс/i);
  assert.match(readme, /port forwarding/i);
});

function writeBundledPlugins(root, entries, { commit = 'a'.repeat(40) } = {}) {
  const plugins = entries.map(({ type, version, source }) => {
    const file = `indexers/${type}/index.mjs`;
    const target = path.join(root, 'portable-plugins', ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
    return {
      type,
      label: type,
      version,
      file,
      sha256: crypto.createHash('sha256').update(source).digest('hex'),
    };
  });
  const directory = path.join(root, 'portable-plugins');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'manifest.json'), `${JSON.stringify({
    schemaVersion: 1,
    repository: 'https://github.com/orbit-plugins/bookorbit-open-plugins',
    commit,
    apiVersion: 1,
    plugins,
  }, null, 2)}\n`);
  return { directory, plugins };
}

test('portable plugins: seed first-run copies but preserve plugins already installed by the user', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-portable-plugin-seed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDataDir = path.join(root, 'data', 'app');
  fs.mkdirSync(appDataDir, { recursive: true });
  const installed = path.join(appDataDir, 'plugins', 'indexers', 'librivox', 'index.mjs');
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, 'export default { type: "librivox", version: "0.9.0" };\n');

  const first = writeBundledPlugins(root, [
    { type: 'librivox', version: '1.1.0', source: 'export default { type: "librivox", version: "1.1.0" };\n' },
    { type: 'project-gutenberg', version: '1.1.0', source: 'export default { type: "project-gutenberg", version: "1.1.0" };\n' },
  ]);
  const logs = [];
  const summary = await seedBundledPlugins({ appDataDir, bundledPluginsDir: first.directory, log: (line) => logs.push(line) });
  assert.deepEqual(summary.seeded, ['project-gutenberg']);
  assert.deepEqual(summary.preserved, ['librivox']);
  assert.equal(fs.readFileSync(installed, 'utf8'), 'export default { type: "librivox", version: "0.9.0" };\n');
  assert.equal(
    fs.readFileSync(path.join(appDataDir, 'plugins', 'indexers', 'project-gutenberg', 'index.mjs'), 'utf8'),
    'export default { type: "project-gutenberg", version: "1.1.0" };\n',
  );
  const state = JSON.parse(fs.readFileSync(path.join(appDataDir, 'portable-plugin-seed.json'), 'utf8'));
  assert.equal(state.plugins.librivox.status, 'preserved');
  assert.equal(state.plugins['project-gutenberg'].status, 'bundled');
  assert.ok(logs.some((line) => line.includes('preserving it')));
});

test('portable plugins: upgrade untouched bundled copies, preserve user updates, and remember removals', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-portable-plugin-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDataDir = path.join(root, 'data', 'app');
  fs.mkdirSync(appDataDir, { recursive: true });

  const first = writeBundledPlugins(root, [
    { type: 'librivox', version: '1.1.0', source: 'export default { type: "librivox", version: "1.1.0" };\n' },
    { type: 'project-gutenberg', version: '1.1.0', source: 'export default { type: "project-gutenberg", version: "1.1.0" };\n' },
  ]);
  const initial = await seedBundledPlugins({ appDataDir, bundledPluginsDir: first.directory, log: () => {} });
  assert.deepEqual(initial.seeded, ['librivox', 'project-gutenberg']);

  const userUpdated = path.join(appDataDir, 'plugins', 'indexers', 'project-gutenberg', 'index.mjs');
  fs.appendFileSync(userUpdated, '\n// signed plugin update installed by the user\n');
  const bundledEntry = path.join(appDataDir, 'plugins', 'indexers', 'librivox', 'index.mjs');

  const second = writeBundledPlugins(root, [
    { type: 'librivox', version: '1.2.0', source: 'export default { type: "librivox", version: "1.2.0" };\n' },
    { type: 'project-gutenberg', version: '1.2.0', source: 'export default { type: "project-gutenberg", version: "1.2.0" };\n' },
  ], { commit: 'b'.repeat(40) });
  const upgraded = await seedBundledPlugins({ appDataDir, bundledPluginsDir: second.directory, log: () => {} });
  assert.deepEqual(upgraded.updated, ['librivox']);
  assert.deepEqual(upgraded.preserved, ['project-gutenberg']);
  assert.match(fs.readFileSync(bundledEntry, 'utf8'), /1\.2\.0/);
  assert.match(fs.readFileSync(userUpdated, 'utf8'), /signed plugin update installed by the user/);
  assert.doesNotMatch(fs.readFileSync(userUpdated, 'utf8'), /1\.2\.0/);

  fs.rmSync(path.dirname(bundledEntry), { recursive: true, force: true });
  const third = writeBundledPlugins(root, [
    { type: 'librivox', version: '1.3.0', source: 'export default { type: "librivox", version: "1.3.0" };\n' },
    { type: 'project-gutenberg', version: '1.3.0', source: 'export default { type: "project-gutenberg", version: "1.3.0" };\n' },
  ], { commit: 'c'.repeat(40) });
  const afterRemoval = await seedBundledPlugins({ appDataDir, bundledPluginsDir: third.directory, log: () => {} });
  assert.deepEqual(afterRemoval.removed, ['librivox']);
  assert.equal(fs.existsSync(path.dirname(bundledEntry)), false);
  const repeated = await seedBundledPlugins({ appDataDir, bundledPluginsDir: third.directory, log: () => {} });
  assert.deepEqual(repeated.seeded, []);
  assert.equal(fs.existsSync(path.dirname(bundledEntry)), false);
});

test('portable plugins: reject a bundled entrypoint whose bytes do not match its manifest', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-portable-plugin-corrupt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDataDir = path.join(root, 'data', 'app');
  fs.mkdirSync(appDataDir, { recursive: true });
  const bundle = writeBundledPlugins(root, [
    { type: 'librivox', version: '1.1.0', source: 'export default { type: "librivox" };\n' },
  ]);
  fs.appendFileSync(path.join(bundle.directory, 'indexers', 'librivox', 'index.mjs'), '// corrupt\n');
  const logs = [];
  const summary = await seedBundledPlugins({ appDataDir, bundledPluginsDir: bundle.directory, log: (line) => logs.push(line) });
  assert.deepEqual(summary.errors, ['librivox: bundled entrypoint SHA-256 does not match manifest']);
  assert.equal(fs.existsSync(path.join(appDataDir, 'plugins', 'indexers', 'librivox')), false);
  assert.ok(logs.some((line) => line.includes('SHA-256')));
});

test('version comparison: detects newer upstream releases and newer portable revisions', () => {
  assert.deepEqual(parsePortableReleaseTag('v3.8.0-portable.14'), {
    raw: 'v3.8.0-portable.14',
    semver: [3, 8, 0],
    portableRev: 14,
    attempt: 0,
  });
  assert.equal(
    isPortableReleaseNewer('v3.8.0-portable.1', { appVersion: 'v3.7.0', packageRevision: 'v3.7.0-portable.12' }),
    true,
  );
  assert.equal(
    isPortableReleaseNewer('v3.8.0-portable.13', { appVersion: 'v3.8.0', packageRevision: 'v3.8.0-portable.12' }),
    true,
  );
  assert.equal(
    isPortableReleaseNewer('v3.8.0-portable.12', { appVersion: 'v3.8.0', packageRevision: 'v3.8.0-portable.12' }),
    false,
  );
  assert.equal(
    isPortableReleaseNewer('v3.7.0-portable.99', { appVersion: 'v3.8.0', packageRevision: 'v3.8.0-portable.1' }),
    false,
  );
  assert.equal(parseGithubRepoSlug('https://github.com/Masortim/books.git'), 'Masortim/books');
  assert.equal(parseGithubRepoSlug('Masortim/books'), 'Masortim/books');
});

function createFakeBundle(dir, { version, revision, mods = [{ id: 'windows-drives' }], postgresMajor = 18 } = {}) {
  fs.mkdirSync(path.join(dir, 'app', 'dist', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'app', 'public'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'runtime', 'launcher'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'dist', 'main.js'), `// main ${version}\n`);
  fs.writeFileSync(path.join(dir, 'app', 'dist', 'scripts', 'migrate.js'), `// migrate ${version}\n`);
  fs.writeFileSync(path.join(dir, 'app', 'public', 'index.html'), `<html>${version}</html>\n`);
  fs.writeFileSync(path.join(dir, 'runtime', 'launcher', 'launcher.mjs'), `// launcher ${revision}\n`);
  fs.writeFileSync(path.join(dir, 'Start-BookOrbit.cmd'), `@echo ${revision}\r\n`);
  fs.writeFileSync(path.join(dir, 'Stop-BookOrbit.cmd'), `@echo stop\r\n`);
  fs.writeFileSync(path.join(dir, 'Update-BookOrbit.cmd'), `@echo update\r\n`);
  fs.writeFileSync(
    path.join(dir, 'build-info.json'),
    JSON.stringify({ appVersion: version, packageRevision: revision, mods, postgresMajor }, null, 2),
  );
}

test('self-update: each temporary updater can load the launcher with only the modules copied by its CMD script', (t) => {
  const launcher = new URL('../launcher/', import.meta.url);
  for (const [script, expected] of [['Start-BookOrbit.cmd', 2], ['Update-BookOrbit.cmd', 1]]) {
    const text = fs.readFileSync(new URL(script, launcher), 'utf8');
    const blocks = text.split(/^set "UPD_DIR=/mi).slice(1);
    assert.equal(blocks.length, expected, script);
    for (const block of blocks) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-updater-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const beforeRun = block.split('"%UPD_DIR%\\node.exe" "%UPD_DIR%\\launcher.mjs"')[0];
      for (const [, source, target] of beforeRun.matchAll(/^copy \/y "%~dp0runtime\\launcher\\([\w.-]+)" "%UPD_DIR%\\([\w.-]+)"/gim)) {
        fs.copyFileSync(new URL(source, launcher), path.join(dir, target));
      }
      const result = spawnSync(process.execPath, ['launcher.mjs', '--root', dir, '--version'], { cwd: dir, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.status, 0, `${script}: ${result.stderr}`);
      assert.match(result.stdout, /BookOrbit/);
    }
  }
});

test('self-update: swaps program files atomically while preserving data, books, and custom mods', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-update-test-'));
  try {
    const installDir = path.join(scratch, 'installed');
    const stageRoot = path.join(scratch, 'staged');
    const stageNested = path.join(stageRoot, 'BookOrbit-Portable');

    createFakeBundle(installDir, { version: 'v3.7.0', revision: 'v3.7.0-portable.12' });
    fs.mkdirSync(path.join(installDir, 'data', 'pgdata'), { recursive: true });
    fs.mkdirSync(path.join(installDir, 'books'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'data', 'pgdata', 'PG_VERSION'), '18\n');
    fs.writeFileSync(path.join(installDir, 'data', 'config.env'), 'PORT=3123\n');
    fs.writeFileSync(path.join(installDir, 'books', 'my-book.epub'), 'precious-user-book');

    createFakeBundle(stageNested, { version: 'v3.8.0', revision: 'v3.8.0-portable.13' });

    const { previousInfo, nextInfo } = applyPortableUpdate({
      targetRoot: installDir,
      stagedDir: stageRoot,
    });

    assert.equal(previousInfo.appVersion, 'v3.7.0');
    assert.equal(nextInfo.appVersion, 'v3.8.0');
    assert.match(fs.readFileSync(path.join(installDir, 'app', 'dist', 'main.js'), 'utf8'), /v3\.8\.0/);
    assert.equal(fs.existsSync(path.join(installDir, 'Update-BookOrbit.cmd')), true);
    // User data, settings and books remain untouched.
    assert.equal(fs.readFileSync(path.join(installDir, 'data', 'config.env'), 'utf8'), 'PORT=3123\n');
    assert.equal(fs.readFileSync(path.join(installDir, 'books', 'my-book.epub'), 'utf8'), 'precious-user-book');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('self-update: refuses archives missing portable mods or incompatible PostgreSQL major', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-update-guard-'));
  try {
    const installDir = path.join(scratch, 'installed');
    createFakeBundle(installDir, { version: 'v3.7.0', revision: 'v3.7.0-portable.12' });
    fs.mkdirSync(path.join(installDir, 'data', 'pgdata'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'data', 'pgdata', 'PG_VERSION'), '18\n');

    // 1. Archive without portable modifications is rejected so custom features cannot disappear.
    const unmodifiedStage = path.join(scratch, 'unmodified');
    createFakeBundle(unmodifiedStage, { version: 'v3.8.0', revision: 'v3.8.0', mods: [] });
    assert.throws(
      () => applyPortableUpdate({ targetRoot: installDir, stagedDir: unmodifiedStage }),
      /модификац|modifications/i,
    );

    const unrelatedModsStage = path.join(scratch, 'unrelated-mods');
    createFakeBundle(unrelatedModsStage, {
      version: 'v3.8.0', revision: 'v3.8.0-portable.13', mods: [{ id: 'other-mod' }],
    });
    assert.throws(
      () => applyPortableUpdate({ targetRoot: installDir, stagedDir: unrelatedModsStage }),
      /модификац|modifications/i,
    );

    // 2. Archive with incompatible PostgreSQL major version is rejected before touching files.
    const pgMismatchStage = path.join(scratch, 'pg19');
    createFakeBundle(pgMismatchStage, { version: 'v3.8.0', revision: 'v3.8.0-portable.13', postgresMajor: 19 });
    assert.throws(
      () => applyPortableUpdate({ targetRoot: installDir, stagedDir: pgMismatchStage }),
      /PostgreSQL/i,
    );

    // Installed files remain untouched at v3.7.0.
    assert.match(fs.readFileSync(path.join(installDir, 'app', 'dist', 'main.js'), 'utf8'), /v3\.7\.0/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('mods engine: survives upstream import additions and line shifts without diff collisions', () => {
  // Simulates the exact kind of upstream change between v3.7.0 and v3.8.0 where new multi-line
  // imports and helper methods shift line numbers and break static unified-diff patches.
  const upstreamShifted = [
    "import fs from 'node:fs/promises';",
    'import {',
    '  BadRequestException,',
    '  ConflictException,',
    '} from "@nestjs/common";',
    "import { NewlyAddedUpstreamService } from '../new-feature/new.service';",
    '',
    'export class LibraryService {',
    '  async unrelatedNewUpstreamMethod() {',
    '    return 42;',
    '  }',
    '',
    '  private async resolvePaths(paths: string[]): Promise<string[]> {',
    '    return Promise.all(paths.map((item) => fs.realpath(item)));',
    '  }',
    '}',
    '',
  ].join('\n');

  let transformed = addImport(
    upstreamShifted,
    "import { canonicalizeWindowsLibraryFolderPath } from '../path/portable-windows-drives';",
  );
  transformed = replaceBraceBlock(
    transformed,
    'private async resolvePaths(paths: string[]): Promise<string[]> {',
    [
      'private async resolvePaths(paths: string[]): Promise<string[]> {',
      '    return Promise.all(paths.map((item) => canonicalizeWindowsLibraryFolderPath(item)));',
      '  }',
    ].join('\n'),
  );

  // Applying a second time is strictly idempotent.
  const secondPass = addImport(
    transformed,
    "import { canonicalizeWindowsLibraryFolderPath } from '../path/portable-windows-drives';",
  );
  assert.equal(secondPass, transformed);
  assert.match(transformed, /NewlyAddedUpstreamService/);
  assert.match(transformed, /canonicalizeWindowsLibraryFolderPath/);

  // Standalone file writer detects collisions if upstream ever creates the same filename.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-mod-collision-'));
  try {
    writeStandaloneFile(scratch, 'src/portable-helper.ts', 'export const x = 1;\n');
    writeStandaloneFile(scratch, 'src/portable-helper.ts', 'export const x = 1;\n'); // idempotent
    fs.writeFileSync(path.join(scratch, 'src', 'upstream-owned.ts'), 'export const upstream = true;\n');
    assert.throws(
      () => writeStandaloneFile(scratch, 'src/upstream-owned.ts', 'export const ours = true;\n'),
      /collision/i,
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});


test('app cache: requires matching upstream commit, patch metadata and patch bytes', async (t) => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-app-cache-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const patch = path.join(app, 'patches', 'bookorbit-portable.patch');
  fs.mkdirSync(path.dirname(patch));
  fs.writeFileSync(patch, 'current portable diff\n');
  const upstream = { commit: 'current', patches: [{ file: path.basename(patch), sha256: await hashFile(patch) }] };
  assert.equal(await cachedAppMatchesUpstream(app, upstream, upstream), true);
  assert.equal(await cachedAppMatchesUpstream(app, { ...upstream, commit: 'old' }, upstream), false);
  assert.equal(await cachedAppMatchesUpstream(app, { ...upstream, patches: [] }, upstream), false);
  fs.writeFileSync(patch, 'stale portable diff\n');
  assert.equal(await cachedAppMatchesUpstream(app, upstream, upstream), false);
  fs.rmSync(patch);
  assert.equal(await cachedAppMatchesUpstream(app, upstream, upstream), false);
});

// A private packaging repository answers 404 (not 403) to an unauthenticated request for
// releases/latest. Startup must then continue into the installed build instead of failing.
function makeFetchStub(status) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-fetch-stub-'));
  const file = path.join(dir, 'stub.mjs');
  fs.writeFileSync(
    file,
    `globalThis.fetch = async () => new Response(${JSON.stringify('{"message":"Not Found"}')}, { status: ${status}, headers: { 'content-type': 'application/json' } });\n`,
  );
  return { dir, file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function runLauncher(args, stub) {
  const launcher = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'launcher', 'launcher.mjs');
  const nodeArgs = stub ? ['--import', `file://${stub.file.replace(/\\/g, '/')}`, launcher, ...args] : [launcher, ...args];
  const result = spawnSync(process.execPath, [...nodeArgs, '--no-pause'], { encoding: 'utf8', timeout: 60000 });
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

function privateRepoRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-private-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({ appVersion: '3.9.0', packageRevision: 'v3.9.0-portable.1' }));
  return root;
}

for (const status of [404, 401]) {
  test(`update: unauthenticated ${status} from a private repository stops startup cleanly`, (t) => {
    const stub = makeFetchStub(status);
    t.after(stub.cleanup);
    const { code, output } = runLauncher(['--root', privateRepoRoot(t), '--auto-update'], stub);
    assert.equal(code, 0, output);
    assert.match(output, /Updates unavailable|Обновления недоступны/);
    assert.doesNotMatch(output, /Unexpected error|Непредвиденная ошибка/);
  });
}

test('update: an explicit update request from a private repository explains what to do', (t) => {
  const stub = makeFetchStub(404);
  t.after(stub.cleanup);
  const { code, output } = runLauncher(['--root', privateRepoRoot(t), '--update'], stub);
  assert.equal(code, 1, output);
  assert.match(output, /GH_TOKEN/);
  assert.doesNotMatch(output, /Unexpected error|Непредвиденная ошибка/);
});
