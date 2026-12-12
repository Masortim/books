// Package the released x64 console server, not the GUI, service installer or
// self-updater. The portable updater owns both the app and its .NET patch level.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { copyDir, download, extractTarGz, extractZip, findFile, log, mkdirp, readJson, verifyFile, writeJson } from './util.mjs';

const FRAMEWORKS = ['Microsoft.NETCore.App', 'Microsoft.AspNetCore.App'];
const CONSOLE = 'Prowlarr.Console';

/**
 * The upstream zip is a union of several self-contained publishes. Merely putting
 * a newer dotnet.exe on PATH would still run the old, app-local hostfxr/coreclr.
 * Keep the original apphost, IL and non-framework assets from the console deps
 * manifest, switching only the deployment manifests to private shared frameworks.
 */
export function prepareConsole(source, bin, version) {
  const config = readJson(path.join(source, `${CONSOLE}.runtimeconfig.json`));
  const deps = readJson(path.join(source, `${CONSOLE}.deps.json`));
  const options = config.runtimeOptions;
  const frameworks = options.includedFrameworks ?? options.frameworks;
  const channel = version.split('.').slice(0, 2).join('.');
  if (!/^\d+\.\d+\.\d+$/.test(version) || options.tfm !== `net${channel}` ||
      frameworks?.length !== FRAMEWORKS.length || !FRAMEWORKS.every((name) => frameworks.some((f) =>
        f.name === name && f.version.startsWith(`${channel}.`) && Number(f.version.split('.')[2]) <= Number(version.split('.')[2])))) {
    throw new Error(`Prowlarr.Console ${options.tfm} (${JSON.stringify(frameworks)}) is not compatible with the pinned .NET ${version}`);
  }
  const target = deps.runtimeTarget.name;
  if (!target.endsWith('/win-x64') || !deps.targets[target]) throw new Error(`Unexpected Prowlarr.Console runtime target: ${target}`);
  delete options.includedFrameworks;
  options.frameworks = FRAMEWORKS.map((name) => ({ name, version }));
  options.rollForward = 'Disable';

  // Prowlarr loads its Windows implementation dynamically (AssemblyLoader.cs).
  const files = new Set([`${CONSOLE}.exe`, 'Prowlarr.Windows.dll', 'release_info', 'LICENSE']);
  for (const [library, assets] of Object.entries(deps.targets[target])) {
    if (library.startsWith('runtimepack.')) {
      delete deps.targets[target][library];
      delete deps.libraries[library];
      continue;
    }
    for (const key of Object.keys(assets.dependencies ?? {})) {
      if (key.startsWith('runtimepack.')) delete assets.dependencies[key];
    }
    for (const group of ['runtime', 'native', 'resources']) {
      for (const file of Object.keys(assets[group] ?? {})) files.add(path.basename(file));
    }
  }
  copyDir(source, bin, (file) => {
    const rel = path.relative(source, file).split(path.sep);
    if (/^(UI|Localization)$/i.test(rel[0])) return !file.endsWith('.map');
    if (rel[0] === 'Prowlarr.Update') return false;
    return fs.statSync(file).isDirectory() || files.has(path.basename(file));
  });
  writeJson(path.join(bin, `${CONSOLE}.runtimeconfig.json`), config);
  writeJson(path.join(bin, `${CONSOLE}.deps.json`), deps);
  if (fs.existsSync(path.join(bin, 'hostfxr.dll')) || fs.existsSync(path.join(bin, 'coreclr.dll'))) {
    throw new Error('A self-contained .NET host was left in the Prowlarr application directory');
  }
}

async function addFrameworks(ctx, dotnetRoot, licensesDir) {
  const { dotnet } = ctx.sources;
  const components = [];
  for (const [pin, name, repo] of [[dotnet.runtime, '.NET Runtime', 'runtime'], [dotnet.aspnetcore, 'ASP.NET Core Runtime', 'aspnetcore']]) {
    if (!/^[a-f0-9]{128}$/.test(pin.sha512)) throw new Error(`Missing ${name} SHA-512 pin`);
    const archive = path.join(ctx.paths.downloads, path.basename(new URL(pin.url).pathname));
    const integrity = `sha512-${Buffer.from(pin.sha512, 'hex').toString('base64')}`;
    const { sha256 } = await download(pin.url, archive, { integrity });
    const extracted = path.join(ctx.paths.scratch, `dotnet-${repo}`);
    await extractZip(archive, extracted, { logName: 'prowlarr' });
    copyDir(extracted, dotnetRoot);
    const licenses = mkdirp(path.join(licensesDir, 'dotnet', repo));
    for (const file of fs.readdirSync(extracted).filter((file) => /^(license|thirdpartynotices)/i.test(file))) {
      fs.copyFileSync(path.join(extracted, file), path.join(licenses, file));
    }
    components.push({
      name, version: dotnet.version, source: pin.url, sha256, sha512: pin.sha512,
      sourceCode: `https://github.com/dotnet/${repo}/tree/v${dotnet.version}`,
      license: 'MIT and bundled third-party licences (see licenses/dotnet)',
    });
  }
  return components;
}

/** Read only the simple scalar forms in the reviewed, byte-pinned definitions. Do not
 * automatically opt the user into new domains or private trackers on a catalog update. */
export function bookCatalog(directory, definitions) {
  if (!definitions?.internetarchive) throw new Error('Missing public book definitions');
  return Object.entries(definitions).map(([id, sha256]) => {
    if (!/^[a-z0-9-]+$/.test(id) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`Invalid Jackett pin: ${id}`);
    const bytes = fs.readFileSync(path.join(directory, `${id}.yml`));
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`Jackett checksum mismatch: ${id}`);
    const yaml = bytes.toString('utf8').replace(/\r\n/g, '\n');
    const name = /^name: ([A-Za-z0-9 .-]+)$/m.exec(yaml)?.[1];
    const baseUrl = /^links:\n(?:  #.*\n)*  - (https:\/\/[\w.-]+\.[a-z]+\/)(?: #.*)?$/m.exec(yaml)?.[1];
    if (!name || !baseUrl || !yaml.includes(`\nid: ${id}\n`) || !/^type: public$/m.test(yaml) ||
        !/^    search: \[q\]$/m.test(yaml) || !/^    book-search: \[q\]$/m.test(yaml) ||
        !/^settings:/m.test(yaml) || /^login:/m.test(yaml) ||
        /^  - name: (username|password|cookie|apikey|passkey|captcha)\b/im.test(yaml)) {
      throw new Error(`Not the pinned public book definition: ${id}`);
    }
    return { id, name, baseUrl, sha256 };
  });
}

/** One verified source archive, rather than a network request for each tracker. */
export async function addBookDefinitions(ctx, dir, licensesDir) {
  const pin = ctx.sources.jackett;
  if (!/^[a-f0-9]{40}$/.test(pin.commit) || !/^[a-f0-9]{64}$/.test(pin.sha256) || !/^[a-f0-9]{64}$/.test(pin.licenseSha256)) {
    throw new Error('Missing Jackett source or licence pins');
  }
  const source = `https://codeload.github.com/Jackett/Jackett/tar.gz/${pin.commit}`;
  const archive = path.join(ctx.paths.downloads, `jackett-${pin.commit}.tar.gz`);
  await download(source, archive, { sha256: pin.sha256 });
  const tree = path.join(ctx.paths.scratch, 'jackett');
  const definitions = 'src/Jackett.Common/Definitions';
  await extractTarGz(archive, tree, {
    strip: 1, logName: 'prowlarr', members: [`Jackett-${pin.commit}/LICENSE`, `Jackett-${pin.commit}/${definitions}`],
  });
  const license = path.join(tree, 'LICENSE');
  await verifyFile(license, { sha256: pin.licenseSha256 });
  fs.copyFileSync(license, path.join(mkdirp(path.join(licensesDir, 'jackett')), 'LICENSE'));
  const catalog = bookCatalog(path.join(tree, definitions), pin.definitions);
  for (const { id } of catalog) fs.copyFileSync(path.join(tree, definitions, `${id}.yml`), path.join(dir, `${id}.yml`));
  writeJson(path.join(dir, 'book-indexers.json'), catalog);
  log(`Bundled ${catalog.length} verified public book definitions`);
  return {
    name: 'Jackett (Cardigann book definitions)', version: pin.commit.slice(0, 12), source, sha256: pin.sha256,
    license: 'GPL-2.0', licenseFile: 'licenses/jackett/LICENSE', sourceCode: `https://github.com/Jackett/Jackett/tree/${pin.commit}`,
    files: catalog.map(({ id }) => `${id}.yml`),
  };
}

export async function addProwlarr(ctx, out, licensesDir) {
  const { prowlarr, dotnet } = ctx.sources;
  if (!/^[a-f0-9]{64}$/.test(prowlarr.sha256)) throw new Error('Missing Prowlarr SHA-256 pin');
  const archive = path.join(ctx.paths.downloads, path.basename(new URL(prowlarr.url).pathname));
  await download(prowlarr.url, archive, { sha256: prowlarr.sha256 });
  const extracted = path.join(ctx.paths.scratch, 'prowlarr');
  await extractZip(archive, extracted, { logName: 'prowlarr' });
  const exe = findFile(extracted, `${CONSOLE}.exe`);
  if (!exe) throw new Error(`Missing ${CONSOLE}.exe in the Prowlarr Windows archive`);
  const dir = path.join(out, 'prowlarr');
  const bin = path.join(dir, 'bin');
  prepareConsole(path.dirname(exe), bin, dotnet.version);
  fs.copyFileSync(path.join(bin, 'LICENSE'), path.join(mkdirp(path.join(licensesDir, 'prowlarr')), 'LICENSE'));
  // Prowlarr's supported external package-manager convention: <package>/bin + package_info.
  fs.writeFileSync(path.join(dir, 'package_info'), [
    'PackageAuthor=BookOrbit Portable', `PackageVersion=${prowlarr.version}`, 'UpdateMethod=External',
    'UpdateMethodMessage=Use Update-BookOrbit.cmd to update this portable package.', '',
  ].join('\n'));
  const frameworks = await addFrameworks(ctx, path.join(out, 'dotnet'), licensesDir);
  const definitions = await addBookDefinitions(ctx, dir, licensesDir);
  log(`Prowlarr ${prowlarr.version}: Windows console + UI on private .NET and ASP.NET Core ${dotnet.version}`);
  return [{
    name: 'Prowlarr', version: prowlarr.version, source: prowlarr.url, sha256: prowlarr.sha256,
    sourceCode: `https://github.com/Prowlarr/Prowlarr/tree/v${prowlarr.version}`,
    license: 'GPL-3.0', licenseFile: 'licenses/prowlarr/LICENSE',
    note: 'Official Windows x64 console and web UI. Deployment manifests adapted to the bundled .NET; no tray app, service or separate updater.',
  }, ...frameworks, definitions];
}
