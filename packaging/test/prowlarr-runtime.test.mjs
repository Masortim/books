import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { bookIndexerMode, prepareBookIndexers, seedBookIndexers } from '../launcher/book-indexers.mjs';
import { prepareProwlarrData, prowlarrEnv, prowlarrMode, recoverBundledProwlarr } from '../launcher/prowlarr.mjs';
import { readPeImports } from '../lib/pe.mjs';
import { latestProwlarrPins, prowlarrPin, dotnetPin, consoleChannel } from '../lib/prowlarr-sources.mjs';
import { bookCatalog, prepareConsole } from '../lib/prowlarr.mjs';
import { protocolsNeedingCapsCheck, validatePersistedBookSources, validateSyncedBookSources } from '../lib/prowlarr-smoke.mjs';
import { readJson, writeJson } from '../lib/util.mjs';

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portable тест '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const release = {
  tag_name: 'v3.1.0.5799',
  assets: [{
    name: 'Prowlarr.master.3.1.0.5799.windows-core-x64.zip',
    browser_download_url: 'https://github.com/Prowlarr/Prowlarr/releases/download/v3.1.0.5799/Prowlarr.master.3.1.0.5799.windows-core-x64.zip',
    digest: `sha256:${'a'.repeat(64)}`,
  }],
};
function metadata(version) {
  const component = (prefix, folder) => ({ version, files: [{
    name: `${prefix}-runtime-win-x64.zip`, rid: 'win-x64',
    url: `https://builds.dotnet.microsoft.com/dotnet/${folder}/${version}/${prefix}-runtime-${version}-win-x64.zip`,
    hash: 'BF'.repeat(64),
  }] });
  return {
    'channel-version': '10.0', 'latest-runtime': version,
    releases: [{ runtime: component('dotnet', 'Runtime'), 'aspnetcore-runtime': component('aspnetcore', 'aspnetcore/Runtime') }],
  };
}

test('uses the stable x64 ZIP and the latest runtime patch of the tagged console target, not the latest SDK', async () => {
  const pins = await latestProwlarrPins(async (url) => {
    if (url.endsWith('/Prowlarr/Prowlarr/releases/latest')) return JSON.stringify(release);
    if (url.endsWith('/src/NzbDrone.Console/Prowlarr.Console.csproj?ref=v3.1.0.5799')) return '<TargetFrameworks>net10.0</TargetFrameworks>';
    assert.match(url, /dotnet\/core\/contents\/release-notes\/10\.0\/releases\.json/);
    return JSON.stringify(metadata('10.0.16'));
  });
  assert.equal(pins.prowlarr.version, '3.1.0.5799');
  assert.equal(pins.prowlarr.sha256, 'a'.repeat(64));
  assert.equal(pins.dotnet.version, '10.0.16');
  assert.equal(pins.dotnet.aspnetcore.sha512, 'bf'.repeat(64));
  assert.match(pins.dotnet.runtime.url, /dotnet-runtime-10\.0\.16-win-x64\.zip$/);
});

test('does not silently accept previews, unpinned inputs, wrong channels or missing ASP.NET Core', () => {
  for (const override of [{ prerelease: true }, { draft: true }, { assets: [] }, { assets: [{ ...release.assets[0], digest: null }] }]) {
    assert.throws(() => prowlarrPin({ ...release, ...override }));
  }
  assert.throws(() => consoleChannel('<TargetFramework>net10.0-windows</TargetFramework>'));
  assert.throws(() => dotnetPin('10.0', metadata('10.0.17-preview')));
  assert.throws(() => dotnetPin('10.0', metadata('11.0.1')));
  const meta = metadata('10.0.16');
  meta.releases[0]['aspnetcore-runtime'].files[0].hash = '';
  assert.throws(() => dotnetPin('10.0', meta), /aspnetcore/);
});

test('self-contained publish becomes a private framework-dependent console without stale runtime DLLs', (t) => {
  const root = scratch(t);
  const source = path.join(root, 'publish');
  const bin = path.join(root, 'bin');
  const target = '.NETCoreApp,Version=v10.0/win-x64';
  const pack = 'runtimepack.Microsoft.NETCore.App.Runtime.win-x64';
  const app = 'Prowlarr.Console';
  const frameworks = ['Microsoft.NETCore.App', 'Microsoft.AspNetCore.App'];
  const required = [`${app}.exe`, `${app}.dll`, 'Prowlarr.Windows.dll', 'UI/index.html', 'LICENSE', 'sqlite3.dll', 'ru/Example.resources.dll'];
  const obsolete = ['coreclr.dll', 'hostfxr.dll', 'System.Private.CoreLib.dll', 'Prowlarr.exe', 'Prowlarr.Update/Prowlarr.Update.exe'];
  for (const filename of [...required, ...obsolete]) {
    const full = path.join(source, filename);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'mock');
  }
  writeJson(path.join(source, `${app}.runtimeconfig.json`), { runtimeOptions: {
    tfm: 'net10.0', includedFrameworks: frameworks.map((name) => ({ name, version: '10.0.15' })),
  } });
  const assets = {
    [`${pack}/10.0.15`]: { native: { 'coreclr.dll': {}, 'hostfxr.dll': {} }, runtime: { 'System.Private.CoreLib.dll': {} } },
    [`${app}/1.0`]: { dependencies: { [pack]: '10.0.15' }, runtime: { [`${app}.dll`]: {} },
      native: { 'runtimes/win-x64/native/sqlite3.dll': {} }, resources: { 'ru/Example.resources.dll': {} } },
  };
  writeJson(path.join(source, `${app}.deps.json`), { runtimeTarget: { name: target }, targets: { [target]: assets }, libraries: assets });
  for (const incompatible of ['11.0.1', '10.0.14']) assert.throws(() => prepareConsole(source, bin, incompatible), /not compatible/);
  prepareConsole(source, bin, '10.0.16');
  const opts = readJson(path.join(bin, `${app}.runtimeconfig.json`)).runtimeOptions;
  assert.deepEqual(opts.frameworks, frameworks.map((name) => ({ name, version: '10.0.16' })));
  assert.equal(opts.includedFrameworks, undefined);
  assert.equal(opts.rollForward, 'Disable');
  const deps = readJson(path.join(bin, `${app}.deps.json`));
  assert.deepEqual(Object.keys(deps.targets[target]), [`${app}/1.0`]);
  assert.deepEqual(Object.keys(deps.libraries), [`${app}/1.0`]);
  assert.deepEqual(deps.targets[target][`${app}/1.0`].dependencies, {});
  for (const file of required) assert.ok(fs.existsSync(path.join(bin, file)), `missing ${file}`);
  for (const file of obsolete) assert.ok(!fs.existsSync(path.join(bin, file)), `kept ${file}`);
});

test('PE32 exception only covers pure managed IL, never native x86 or 32-bit-only .NET', (t) => {
  const file = path.join(scratch(t), 'assembly.dll');
  const pe = Buffer.alloc(1024);
  pe.write('MZ');
  pe.writeUInt32LE(64, 0x3c);
  pe.write('PE', 64);
  pe.writeUInt16LE(0x14c, 68); // i386
  pe.writeUInt16LE(1, 70); // one section
  pe.writeUInt16LE(224, 84);
  const optional = 88;
  pe.writeUInt16LE(0x10b, optional);
  pe.writeUInt32LE(16, optional + 92);
  const section = optional + 224;
  pe.writeUInt32LE(512, section + 8);
  pe.writeUInt32LE(0x2000, section + 12);
  pe.writeUInt32LE(512, section + 20);
  fs.writeFileSync(file, pe);
  assert.equal(readPeImports(file).anyCpu, false);
  const clr = optional + 96 + 14 * 8;
  pe.writeUInt32LE(0x2000, clr);
  pe.writeUInt32LE(72, clr + 4);
  pe.writeUInt32LE(72, 512);
  for (const flags of [0, 1, 3]) {
    pe.writeUInt32LE(flags, 512 + 16);
    fs.writeFileSync(file, pe);
    assert.equal(readPeImports(file).anyCpu, flags === 1);
  }
});

test('bundled by default even with an old config; an explicit external instance is never started or stopped', () => {
  const values = new Map();
  assert.equal(prowlarrMode(values, true), 'bundled');
  assert.equal(prowlarrMode(values, false), 'off');
  values.set('PROWLARR_BUNDLED', '0');
  assert.equal(prowlarrMode(values, true), 'off');
  values.set('PROWLARR_URL', 'http://localhost:9696');
  assert.equal(prowlarrMode(values, true), 'incomplete');
  values.set('PROWLARR_API_KEY', 'example');
  assert.equal(prowlarrMode(values, true), 'external');
});

test('Prowlarr environment is isolated from inherited credentials, bind addresses and system .NET', (t) => {
  const root = scratch(t);
  const env = prowlarrEnv(root, 9700, {
    SystemRoot: 'C:\\Windows', DOTNET_ROOT_X64: 'other', DOTNET_ROLL_FORWARD: 'Major',
    PROWLARR__SERVER__BINDADDRESS: '*', HOST: '0.0.0.0', JWT_SECRET: 'private', GH_TOKEN: 'secret',
  });
  assert.equal(env.PROWLARR__SERVER__BINDADDRESS, '127.0.0.1');
  assert.equal(env.PROWLARR__SERVER__PORT, '9700');
  assert.equal(env.PROWLARR__UPDATE__AUTOMATICALLY, 'false');
  assert.equal(env.DOTNET_ROOT_X64, path.join(root, 'runtime', 'dotnet'));
  assert.equal(env.DOTNET_ROOT, env.DOTNET_ROOT_X64);
  for (const key of ['DOTNET_ROLL_FORWARD', 'GH_TOKEN', 'HOST', 'JWT_SECRET']) assert.ok(!(key in env));
});

const digest = (value) => createHash('sha256').update(value).digest('hex');
const definition = (id, name) => [
  '---', `id: ${id}`, `name: ${name}`, 'type: public', 'links:', '  # first mirror', `  - https://${id}.example.org/`,
  'caps:', '  modes:', '    search: [q]', '    book-search: [q]', 'settings: []', '',
].join('\n');

test('book catalog is derived from checksum-pinned, public, anonymous HTTPS book definitions', (t) => {
  const folder = scratch(t);
  const file = path.join(folder, 'internetarchive.yml');
  const yaml = definition('internetarchive', 'Internet Archive');
  fs.writeFileSync(file, yaml);
  assert.throws(() => bookCatalog(folder, { internetarchive: 'a'.repeat(64) }), /checksum/);
  for (const bad of ['public', 'https:', '    search:', 'book-search:', 'id: internetarchive', 'settings:']) {
    const changed = yaml.replace(bad, 'other');
    fs.writeFileSync(file, changed);
    assert.throws(() => bookCatalog(folder, { internetarchive: digest(changed) }), /public book definition/);
  }
  for (const changed of [yaml + 'login:\n', yaml.replace('settings: []', 'settings:\n  - name: password')]) {
    fs.writeFileSync(file, changed);
    assert.throws(() => bookCatalog(folder, { internetarchive: digest(changed) }), /public book definition/);
  }
  assert.throws(() => bookCatalog(folder, { '../escape': 'b'.repeat(64), internetarchive: digest(yaml) }), /Invalid Jackett/);
});

test('smoke tests live caps once per reachable protocol, not on every lifecycle restart', () => {
  const sources = new Map([
    ['BigFANGroup', { adapterType: 'torznab', available: true, enabled: true }],
    ['NZBIndex', { adapterType: 'newznab', available: true, enabled: true }],
  ]);
  const verified = new Set();

  assert.deepEqual(protocolsNeedingCapsCheck(sources, verified), ['torznab', 'newznab']);
  verified.add('torznab');
  assert.deepEqual(protocolsNeedingCapsCheck(sources, verified), ['newznab']);
  verified.add('newznab');
  assert.deepEqual(protocolsNeedingCapsCheck(sources, verified), []);

  const torznabOnly = new Map([['BigFANGroup', { adapterType: 'torznab', available: true, enabled: true }]]);
  assert.deepEqual(protocolsNeedingCapsCheck(torznabOnly), ['torznab']);
  assert.deepEqual(protocolsNeedingCapsCheck(new Map([
    ['BigFANGroup', { adapterType: 'torznab', available: false, enabled: true }],
    ['Disabled', { adapterType: 'newznab', available: true, enabled: false }],
  ])), []);
});

test('smoke lifecycle validation tolerates temporary unavailability but requires persisted IDs', () => {
  const initial = new Map([
    ['BigFANGroup', { id: 10, available: true, enabled: true }],
    ['NZBIndex', { id: 20, available: true, enabled: true }],
  ]);
  const restarted = new Map([
    ['BigFANGroup', { id: 10, available: false, enabled: false }],
    ['NZBIndex', { id: 20, available: true, enabled: true }],
    ['New source', { id: 30, available: true, enabled: true }],
  ]);
  assert.doesNotThrow(() => validatePersistedBookSources(initial, restarted));
  assert.throws(() => validatePersistedBookSources(initial, new Map([['NZBIndex', restarted.get('NZBIndex')]])), /sources disappeared: BigFANGroup/);
  assert.throws(() => validatePersistedBookSources(initial, new Map([
    ['BigFANGroup', { ...restarted.get('BigFANGroup'), id: 11 }],
    ['NZBIndex', restarted.get('NZBIndex')],
  ])), /BigFANGroup was replaced on restart/);
});

test('smoke validation accepts a healthy subset and checks protocol and availability', () => {
  const catalog = [{ name: 'Internet Archive' }, { name: 'NoNaMe Club' }];
  const rows = [
    { id: 1, name: 'Internet Archive', available: true, enabled: true, adapterType: 'torznab' },
    { id: 2, name: 'NZBIndex', available: true, enabled: true, adapterType: 'newznab' },
  ];
  const result = validateSyncedBookSources(catalog, rows);
  assert.equal(result.expectedCount, 5);
  assert.deepEqual([...result.sources.keys()], ['Internet Archive', 'NZBIndex']);
  assert.throws(() => validateSyncedBookSources(catalog, []), /no reachable book sources/);
  assert.throws(() => validateSyncedBookSources(catalog, [{ ...rows[0], available: false }]), /not imported and enabled/);
  assert.throws(() => validateSyncedBookSources(catalog, [{ ...rows[0], adapterType: 'newznab' }]), /not imported and enabled/);
  const unhealthy = validateSyncedBookSources(catalog, [{ ...rows[0], available: false, enabled: false }], { requireHealthy: false });
  assert.equal(unhealthy.sources.get('Internet Archive').available, false);
  assert.equal(unhealthy.sources.get('Internet Archive').enabled, false);
  assert.throws(() => validateSyncedBookSources(catalog, [{ ...rows[0], adapterType: 'newznab' }], { requireHealthy: false }), /adapter type/);
  assert.throws(() => validateSyncedBookSources(catalog, [{ ...rows[0], name: 'Unknown' }]), /unexpected book source/);
});

function install(t, legacy = false) {
  const root = scratch(t);
  const dir = path.join(root, 'runtime', 'prowlarr');
  fs.mkdirSync(dir, { recursive: true });
  const pins = {};
  for (const [id, name] of [['internetarchive', 'Internet Archive'], ['noname-club', 'NoNaMe Club'], ['extra', 'Extra']]) {
    const yaml = definition(id, name);
    pins[id] = digest(yaml);
    fs.writeFileSync(path.join(dir, `${id}.yml`), yaml);
  }
  writeJson(path.join(dir, 'book-indexers.json'), bookCatalog(dir, pins));
  const key = prepareProwlarrData(root, 9696);
  const data = path.join(root, 'data', 'prowlarr');
  const db = path.join(data, 'prowlarr.db');
  if (legacy) fs.writeFileSync(db, '');
  return { root, dir, key, data, db };
}

function fakeProwlarr(rows = []) {
  const calls = [];
  const request = (route, method = 'GET', body) => {
    calls.push([route, method, body]);
    if (route === 'indexer/test') return {};
    if (method === 'GET') return [...rows];
    if (method === 'POST') {
      const definitionName = body.fields.find((field) => field.name === 'definitionFile')?.value ?? body.name;
      const row = { ...body, id: 100 + rows.length, definitionName };
      rows.push(row);
      return row;
    }
    rows[rows.findIndex((row) => row.id === body.id)] = body;
    return body;
  };
  return { calls, request, rows };
}

test('first launch probes sources before enabling and restarts quarantine sources that stop responding', async (t) => {
  const { root, key, data, db } = install(t);
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.notEqual(key, install(t).key);
  const xml = path.join(data, 'config.xml');
  const config = fs.readFileSync(xml, 'utf8');
  assert.match(config, /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
  const plan = prepareBookIndexers(root, 'all');
  fs.writeFileSync(db, '');
  assert.match(fs.readFileSync(path.join(data, 'Definitions', 'noname-club.yml'), 'utf8'), /id: noname-club/);
  const { calls, request, rows } = fakeProwlarr();
  await seedBookIndexers(plan, request, 9);
  assert.deepEqual(rows.map((row) => row.name).sort(), ['Anidex', 'Extra', 'Internet Archive', 'Knaben', 'NZBIndex', 'NoNaMe Club'].sort());
  assert.equal(calls.filter(([route]) => route === 'indexer/test').length, rows.length);
  assert.equal(calls.filter(([route, method]) => route === 'indexer' && method === 'POST').length, rows.length);
  assert.equal(calls.filter(([, method]) => method === 'PUT').length, rows.length);
  for (const [route, method, body] of calls.slice(1)) {
    if (route === 'indexer/test') {
      assert.equal(body.enable, false);
      assert.equal(body.appProfileId, 9);
    }
    if (route === 'indexer' && method === 'POST') {
      assert.equal(body.appProfileId, 9);
      assert.equal(body.privacy, 'public');
      assert.equal(body.enable, false);
      assert.ok(body.fields.every((field) => ['definitionFile', 'baseUrl'].includes(field.name)));
    }
    if (method === 'PUT') assert.equal(body.enable, true);
  }
  assert.ok(rows.every((row) => row.enable));
  const usenet = rows.find((row) => row.protocol === 'usenet');
  assert.equal(usenet.implementation, 'NzbIndex');
  assert.equal(usenet.redirect, true);
  assert.ok(rows[1].priority < rows.find((row) => row.name === 'Extra').priority);
  fs.writeFileSync(xml, config.replace('info', 'debug'));
  assert.equal(prepareProwlarrData(root, 9697), key);
  assert.match(fs.readFileSync(xml, 'utf8'), /debug/);
  rows.shift();
  rows[0].enable = false;
  const restarted = fakeProwlarr(rows);
  await seedBookIndexers(prepareBookIndexers(root, 'all'), restarted.request, 9);
  assert.equal(restarted.calls.filter(([route]) => route === 'indexer/test').length, 4);
  assert.equal(restarted.calls.filter(([, method]) => method === 'PUT').length, 0);
});

test('retries transient first-run indexer failures before marking a source unavailable', async (t) => {
  const { root } = install(t);
  const initial = fakeProwlarr();
  let archiveAttempts = 0;
  await seedBookIndexers(prepareBookIndexers(root, 'all'), (route, method, body) => {
    if (route === 'indexer/test' && body.name === 'Internet Archive') {
      const failures = [new Error('fetch failed'), new Error('Prowlarr POST indexer/test: HTTP 503')];
      if (archiveAttempts < failures.length) throw failures[archiveAttempts++];
      archiveAttempts++;
    }
    return initial.request(route, method, body);
  }, 1);
  assert.equal(archiveAttempts, 3);
  assert.equal(initial.rows.some((row) => row.name === 'Internet Archive' && row.enable), true);
});

test('a failed initial Prowlarr probe leaves that endpoint out and retries on the next launch', async (t) => {
  const { root } = install(t);
  const initial = fakeProwlarr();
  const warnings = [];
  await seedBookIndexers(prepareBookIndexers(root, 'all'), (route, method, body) => {
    if (route === 'indexer/test' && body.name === 'Internet Archive') throw new Error('HTTP 404');
    return initial.request(route, method, body);
  }, 1, { log: (message) => warnings.push(message) });
  assert.equal(initial.rows.some((row) => row.name === 'Internet Archive'), false);
  assert.match(warnings.join(' '), /internetarchive setup .*live availability check failed/);

  await seedBookIndexers(prepareBookIndexers(root, 'all'), initial.request, 1);
  assert.equal(initial.rows.some((row) => row.name === 'Internet Archive'), true);
});

test('offline seeded sources are quarantined, then require an explicit re-enable after recovery', async (t) => {
  const { root, data } = install(t);
  const initial = fakeProwlarr();
  await seedBookIndexers(prepareBookIndexers(root, 'all'), initial.request, 1);
  const archive = initial.rows.find((row) => row.name === 'Internet Archive');
  const warnings = [];
  await seedBookIndexers(prepareBookIndexers(root, 'all'), (route, method, body) => {
    if (route === 'indexer/test' && body.name === 'Internet Archive') throw new Error('HTTP 400');
    return initial.request(route, method, body);
  }, 1, { log: (message) => warnings.push(message) });
  assert.equal(archive.enable, false);
  assert.match(warnings.join(' '), /internetarchive failed its live availability check and was disabled/);
  const state = readJson(path.join(data, 'portable-book-indexers.json'));
  assert.equal(state.unavailable.internetarchive, archive.id);

  const recovered = fakeProwlarr(initial.rows);
  const recoveryLog = [];
  await seedBookIndexers(prepareBookIndexers(root, 'all'), recovered.request, 1, { log: (message) => recoveryLog.push(message) });
  assert.equal(archive.enable, false);
  assert.equal(recovered.calls.filter(([, method]) => method === 'PUT').length, 0);
  assert.match(recoveryLog.join(' '), /is reachable again; it remains disabled until you enable it/);
});

test('a rate-limited health check never disables an otherwise working source', async (t) => {
  const { root } = install(t);
  const initial = fakeProwlarr();
  await seedBookIndexers(prepareBookIndexers(root, 'all'), initial.request, 1);
  const archive = initial.rows.find((row) => row.name === 'Internet Archive');
  const warnings = [];
  const { request: healthyRequest } = fakeProwlarr(initial.rows);
  await seedBookIndexers(prepareBookIndexers(root, 'all'), (route, method, body) => {
    if (route === 'indexer/test' && body.name === 'Internet Archive') throw new Error('Prowlarr POST indexer/test: HTTP 429');
    return healthyRequest(route, method, body);
  }, 1, { log: (message) => warnings.push(message) });
  assert.equal(archive.enable, true);
  assert.equal(warnings.some((message) => message.includes('health check was inconclusive')), true);
});

test('upgrade respects a removed Internet Archive, renamed/disabled indexers, conflicting names and refreshed definitions', async (t) => {
  const { root, data } = install(t, true);
  fs.mkdirSync(path.join(data, 'Definitions'));
  const updated = path.join(data, 'Definitions', 'noname-club.yml');
  fs.writeFileSync(updated, 'refreshed by Prowlarr');
  const { request, rows } = fakeProwlarr([
    { id: 11, name: 'User name', definitionName: 'noname-club', enable: false },
    { id: 12, name: 'extra', enable: false },
    { id: 13, name: 'User NZB', implementation: 'NzbIndex', enable: false },
  ]);
  await seedBookIndexers(prepareBookIndexers(root, 'all'), request, 1);
  assert.equal(fs.readFileSync(updated, 'utf8'), 'refreshed by Prowlarr');
  assert.deepEqual(rows.map((row) => row.name), ['User name', 'extra', 'User NZB', 'Knaben', 'Anidex']);
  assert.ok(rows.slice(0, 3).every(({ enable }) => !enable));
});

test('a failed enable is retried only for the created id, and does not block other indexers', async (t) => {
  const { root } = install(t);
  const { request, rows } = fakeProwlarr();
  let interrupted = false;
  await seedBookIndexers(prepareBookIndexers(root, 'all'), (route, method, body) => {
    if (method === 'PUT' && body.name === 'Internet Archive') {
      interrupted = true;
      throw new Error('interrupted');
    }
    return request(route, method, body);
  }, 1, { cancelled: () => interrupted && rows.length === 6 && rows.at(-1).enable });
  assert.equal(rows.length, 6);
  assert.equal(rows[0].enable, false);
  assert.ok(rows.slice(1).every((row) => row.enable));
  const restarted = fakeProwlarr(rows);
  await seedBookIndexers(prepareBookIndexers(root, 'all'), restarted.request, 1);
  assert.equal(restarted.calls[0][0], 'indexer');
  assert.equal(restarted.calls.filter(([route]) => route === 'indexer/test').length, 6);
  assert.equal(restarted.calls.at(-1)[0], 'indexer/100?forceSave=true');
  assert.equal(rows[0].enable, true);
});

test('will not enable a changed or newly private indexer after an interrupted setup', async (t) => {
  const { root } = install(t);
  const { request, rows } = fakeProwlarr();
  const warnings = [];
  await seedBookIndexers(prepareBookIndexers(root, 'all'), (route, method, body) => {
    const item = request(route, method, body);
    if (method === 'POST' && item.name === 'Internet Archive') item.privacy = 'private';
    return item;
  }, 1, { log: (message) => warnings.push(message), cancelled: () => rows.length === 1 });
  assert.equal(rows[0].enable, false);
  assert.match(warnings.join(' '), /not enabling/);
  rows[0].privacy = 'public';
  rows[0].priority = 50;
  await seedBookIndexers(prepareBookIndexers(root, 'all'), request, 1);
  assert.equal(rows.length, 6);
  assert.equal(rows[0].enable, false);
});

test('core default disables only launcher-managed extras after an existing all-sources install', async (t) => {
  const { root } = install(t);
  const { request, rows } = fakeProwlarr();
  await seedBookIndexers(prepareBookIndexers(root, 'all'), request, 1);
  rows.find(({ name }) => name === 'Extra').fields.find(({ name }) => name === 'baseUrl').value = 'https://my-edited-mirror.example/';
  rows.push({ id: 999, name: 'My custom source', enable: true, protocol: 'torrent', privacy: 'public', implementation: 'Cardigann', fields: [{ name: 'baseUrl', value: 'https://custom.example/' }] });

  const warnings = [];
  await seedBookIndexers(prepareBookIndexers(root), request, 1, { log: (message) => warnings.push(message) });
  const enabled = rows.filter(({ enable }) => enable).map(({ name }) => name).sort();
  assert.deepEqual(enabled, ['Extra', 'Internet Archive', 'Knaben', 'My custom source', 'NZBIndex', 'NoNaMe Club'].sort());
  assert.equal(rows.find(({ name }) => name === 'Extra').enable, true);
  assert.equal(rows.find(({ name }) => name === 'Anidex').enable, false);
  assert.match(warnings.join(' '), /anidex is outside the selected core set and was disabled/);
  assert.equal(bookIndexerMode(), 'core');
});

test('the smaller core set, opt-out and a bad optional definition do not affect remaining sources', async (t) => {
  const { root, dir, data, db } = install(t);
  assert.equal(bookIndexerMode(), 'core');
  assert.equal(bookIndexerMode('CORE'), 'core');
  assert.equal(prepareBookIndexers(root, bookIndexerMode('0')), null);
  assert.equal(fs.existsSync(path.join(data, 'Definitions')), false);
  fs.writeFileSync(db, ''); // opt in after the initial launch
  const source = path.join(dir, 'noname-club.yml');
  fs.writeFileSync(source, 'changed');
  const errors = [];
  const { request, rows } = fakeProwlarr();
  await seedBookIndexers(prepareBookIndexers(root, 'core', (message) => errors.push(message)), request, 2);
  assert.match(errors.join(' '), /noname-club: checksum mismatch/);
  assert.deepEqual(rows.map((row) => row.name), ['Internet Archive', 'NZBIndex', 'Knaben']);
  fs.writeFileSync(source, definition('noname-club', 'NoNaMe Club'));
  await seedBookIndexers(prepareBookIndexers(root, 'all'), request, 2);
  assert.deepEqual(rows.slice(3).map((row) => row.name), ['NoNaMe Club', 'Extra', 'Anidex']);
});

test('recovery drops stale WAL/SHM left by a crashed Prowlarr before a fresh start', async (t) => {
  const root = scratch(t);
  const dir = path.join(root, 'data', 'prowlarr');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prowlarr.db'), 'x');
  fs.writeFileSync(path.join(dir, 'prowlarr.db-wal'), 'x');
  fs.writeFileSync(path.join(dir, 'prowlarr.db-shm'), 'x');
  const killed = [];
  await recoverBundledProwlarr({
    root, procs: () => [], killPid: (pid) => { killed.push(pid); return true; }, isAlive: () => false, log: () => {},
  });
  assert.deepEqual(killed, []);
  assert.ok(fs.existsSync(path.join(dir, 'prowlarr.db')));
  assert.ok(!fs.existsSync(path.join(dir, 'prowlarr.db-wal')));
  assert.ok(!fs.existsSync(path.join(dir, 'prowlarr.db-shm')));
});

test('recovery stops a bundled Prowlarr that outlived its launcher and holds the database', async (t) => {
  const root = scratch(t);
  const dir = path.join(root, 'data', 'prowlarr');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prowlarr.db'), 'x');
  fs.writeFileSync(path.join(dir, 'prowlarr.db-wal'), 'x');
  const killed = [];
  const result = await recoverBundledProwlarr({
    root, procs: () => [4242], killPid: (pid) => { killed.push(pid); return true; }, isAlive: () => true, log: () => {},
  });
  assert.equal(result.mode, 'fresh');
  assert.deepEqual(killed, [4242]);
  assert.ok(!fs.existsSync(path.join(dir, 'prowlarr.db-wal')));
});

test('a domain reachability gate skips definitively-dead indexers before the Prowlarr test', async (t) => {
  const { root, data } = install(t);
  const warnings = [];
  const probe = (source) => source.id === 'extra'
    ? Promise.resolve({ ok: false, definitive: true, reason: 'dns' })
    : Promise.resolve({ ok: true });
  const initial = fakeProwlarr();
  await seedBookIndexers(prepareBookIndexers(root, 'all'), initial.request, 1, { log: (m) => warnings.push(m), probe });
  // The dead domain is never created, the rest behave exactly as before.
  assert.equal(initial.rows.some((row) => row.name === 'Extra'), false);
  assert.equal(initial.rows.length, 5);
  assert.ok(initial.rows.every((row) => row.enable));
  const state = readJson(path.join(data, 'portable-book-indexers.json'));
  assert.equal(state.unavailable.extra, true);
  assert.match(warnings.join(' '), /extra domain is unreachable/);
  // Recovery: a later launch that can reach the domain seeds it normally.
  const recovered = fakeProwlarr();
  await seedBookIndexers(prepareBookIndexers(root, 'all'), recovered.request, 1, { log: () => {}, probe: () => Promise.resolve({ ok: true }) });
  assert.equal(recovered.rows.some((row) => row.name === 'Extra'), true);
});

test('a dead but already-enabled indexer is quarantined by the domain probe without a Prowlarr test', async (t) => {
  const { root } = install(t);
  const initial = fakeProwlarr();
  await seedBookIndexers(prepareBookIndexers(root, 'all'), initial.request, 1);
  const archive = initial.rows.find((row) => row.name === 'Internet Archive');
  assert.equal(archive.enable, true);
  const probe = (source) => source.id === 'internetarchive'
    ? Promise.resolve({ ok: false, definitive: true, reason: 'dns' })
    : Promise.resolve({ ok: true });
  const second = fakeProwlarr(initial.rows);
  const warnings = [];
  await seedBookIndexers(prepareBookIndexers(root, 'all'), second.request, 1, { log: (m) => warnings.push(m), probe });
  assert.equal(archive.enable, false);
  assert.match(warnings.join(' '), /internetarchive domain is unreachable/);
  // The probe fast-path disabled it without ever calling Prowlarr's indexer/test for that source.
  assert.equal(second.calls.filter(([route, method]) => route === 'indexer/test' && method === 'POST').length, initial.rows.length - 1);
});

test('an ambiguous domain probe never quarantines a merely slow source', async (t) => {
  const { root } = install(t);
  const initial = fakeProwlarr();
  await seedBookIndexers(prepareBookIndexers(root, 'all'), initial.request, 1);
  const archive = initial.rows.find((row) => row.name === 'Internet Archive');
  // A timeout is ambiguous: the authoritative indexer/test still runs and keeps it enabled.
  const probe = (source) => source.id === 'internetarchive'
    ? Promise.resolve({ ok: false, definitive: false, reason: 'unreachable' })
    : Promise.resolve({ ok: true });
  const second = fakeProwlarr(initial.rows);
  await seedBookIndexers(prepareBookIndexers(root, 'all'), second.request, 1, { log: () => {}, probe });
  assert.equal(archive.enable, true);
  assert.equal(second.calls.filter(([route, method]) => route === 'indexer/test' && method === 'POST').length, initial.rows.length);
});

test('recovery reuses a recorded running instance instead of starting a second one', async (t) => {
  const root = scratch(t);
  const dir = path.join(root, 'data', 'prowlarr');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.xml'), '<Config><ApiKey>abcdef0123456789abcdef0123456789</ApiKey></Config>');
  const result = await recoverBundledProwlarr({
    root,
    recorded: { pid: 99, port: 9696 },
    procs: () => [99],
    killPid: () => assert.fail('must not kill a healthy recorded instance'),
    isAlive: () => true,
    reachable: async () => ({ version: '3.1.0.5799', runtimeVersion: '10.0.16', appName: 'Prowlarr', appData: dir }),
    log: () => {},
  });
  assert.equal(result.mode, 'attach');
  assert.equal(result.instance.pid, 99);
  assert.equal(result.instance.port, 9696);
});

test('recovery kills a recorded instance that no longer answers and starts fresh', async (t) => {
  const root = scratch(t);
  const dir = path.join(root, 'data', 'prowlarr');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.xml'), '<Config><ApiKey>abcdef0123456789abcdef0123456789</ApiKey></Config>');
  fs.writeFileSync(path.join(dir, 'prowlarr.db-wal'), 'x');
  const killed = [];
  const result = await recoverBundledProwlarr({
    root,
    recorded: { pid: 99, port: 9696 },
    procs: () => [99],
    killPid: (pid) => { killed.push(pid); return true; },
    isAlive: () => true,
    reachable: async () => { throw new Error('connection refused'); },
    log: () => {},
  });
  assert.equal(result.mode, 'fresh');
  assert.deepEqual(killed, [99]);
  assert.ok(!fs.existsSync(path.join(dir, 'prowlarr.db-wal')));
});
