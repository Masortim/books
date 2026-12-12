import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { prepareProwlarrData, prowlarrEnv, prowlarrMode, seedInternetArchive, recoverBundledProwlarr } from '../launcher/prowlarr.mjs';
import { readPeImports } from '../lib/pe.mjs';
import { latestProwlarrPins, prowlarrPin, dotnetPin, consoleChannel } from '../lib/prowlarr-sources.mjs';
import { prepareConsole } from '../lib/prowlarr.mjs';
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

function freshInstall(t) {
  const root = scratch(t);
  const dir = path.join(root, 'runtime', 'prowlarr');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'internetarchive.yml'), 'id: internetarchive');
  const key = prepareProwlarrData(root, 9696);
  const data = path.join(root, 'data', 'prowlarr');
  fs.writeFileSync(path.join(data, 'prowlarr.db'), '');
  return { root, key, data };
}

test('first start seeds a local key and one public source; later starts respect edits and deletions', async (t) => {
  const { root, key, data } = freshInstall(t);
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.notEqual(key, freshInstall(t).key);
  const xml = path.join(data, 'config.xml');
  const config = fs.readFileSync(xml, 'utf8');
  assert.match(config, /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
  assert.equal(fs.readFileSync(path.join(data, 'Definitions', 'internetarchive.yml'), 'utf8'), 'id: internetarchive');
  const calls = [];
  await seedInternetArchive(root, (route, method, body) => {
    calls.push([route, method]);
    if (!method) return [];
    assert.equal(body.appProfileId, 9);
    if (method === 'POST') {
      assert.equal(body.enable, false);
      assert.ok(
        Array.isArray(body.fields) &&
          body.fields.some((field) => field.name === 'requestInterval' && field.value === 5),
        'Internet Archive must be seeded with a request interval to avoid archive.org rate limits',
      );
      return { ...body, id: 17 };
    }
    assert.equal(body.enable, true);
  }, 9);
  assert.deepEqual(calls, [['indexer', undefined], ['indexer', 'POST'], ['indexer/17?forceSave=true', 'PUT']]);
  fs.writeFileSync(xml, config.replace('info', 'debug'));
  assert.equal(prepareProwlarrData(root, 9697), key);
  assert.match(fs.readFileSync(xml, 'utf8'), /debug/);
  await seedInternetArchive(root, () => assert.fail('must not re-create an indexer the user deleted'), 9);
});

test('an interrupted first configuration resumes without duplicate sources', async (t) => {
  const { root } = freshInstall(t);
  await assert.rejects(seedInternetArchive(root, () => { throw new Error('interrupted'); }, 1));
  const calls = [];
  await seedInternetArchive(root, (route, method) => {
    calls.push(route);
    if (!method) return [{ id: 11, definitionName: 'internetarchive', enable: false }];
  }, 1);
  assert.deepEqual(calls, ['indexer', 'indexer/11?forceSave=true']);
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
