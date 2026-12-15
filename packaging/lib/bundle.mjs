// Puts the portable folder together, checks that it is self-contained and zips it.
import fs from 'node:fs';
import path from 'node:path';

import { resolvePackagingRepoUrl } from './app.mjs';
import { renderNotices, renderReadme } from './docs.mjs';
import { isVcRuntimeDll, isWindowsDll, readPeImports } from './pe.mjs';
import { bookCatalog } from './prowlarr.mjs';
import { IS_WIN, copyDir, directoryStats, formatBytes, hashFile, log, mkdirp, readJson, rmrf, sh, walk, warn, writeJson, writeWindowsText } from './util.mjs';

export const BUNDLE_FOLDER = 'BookOrbit-Portable';
/** Windows Explorer refuses to extract paths longer than 260 characters; leave room for the user's folder. */
const MAX_RELATIVE_PATH = 170;
const LAUNCHER_FILES = ['launcher.mjs', 'prowlarr.mjs', 'book-indexers.mjs', 'domain-health.mjs', 'yandexbooks.mjs', 'server-preload.cjs'];

export async function assembleBundle(ctx, state) {
  const { upstream, app, runtime } = state;
  if (!upstream || !app) throw new Error('Stages "upstream" and "app" have to run before "assemble".');
  if (!Array.isArray(app.openPlugins?.plugins) || app.openPlugins.plugins.length === 0) {
    throw new Error('The verified open indexer plugins have not been installed into the application bundle.');
  }
  if (!fs.existsSync(path.join(ctx.paths.app, '.complete'))) throw new Error(`The application folder ${ctx.paths.app} is incomplete.`);
  const hasRuntime = Boolean(runtime) && fs.existsSync(path.join(ctx.paths.runtime, '.complete'));
  if (IS_WIN && !hasRuntime) throw new Error('Stage "runtime" has to run before "assemble".');

  rmrf(ctx.paths.stage);
  const dir = mkdirp(path.join(ctx.paths.stage, BUNDLE_FOLDER));

  log('copying the application');
  copyDir(ctx.paths.app, path.join(dir, 'app'), (from) => !['.complete', '.portable-app.json'].includes(path.basename(from)));
  if (hasRuntime) {
    log('copying the runtime');
    for (const name of ['node', 'pgsql', 'tools', 'prowlarr', 'dotnet', 'yandexbooks']) copyDir(path.join(ctx.paths.runtime, name), path.join(dir, 'runtime', name));
    copyDir(path.join(ctx.paths.runtime, 'licenses'), path.join(dir, 'licenses'));
  }
  // Keep a copy beside the other third-party licence texts; the application also carries its
  // runtime plugin bundle and a local copy of this licence.
  const pluginLicense = path.join(ctx.paths.app, 'portable-plugins', 'LICENSE');
  const bundleLicenses = mkdirp(path.join(dir, 'licenses'));
  fs.copyFileSync(pluginLicense, path.join(bundleLicenses, 'bookorbit-open-plugins-MIT.txt'));
  const additionalLicenses = path.join(ctx.paths.app, 'portable-plugins', 'licenses');
  if (fs.existsSync(additionalLicenses)) copyDir(additionalLicenses, bundleLicenses);

  const launcherSource = path.join(ctx.packaging, 'launcher');
  const launcherTarget = mkdirp(path.join(dir, 'runtime', 'launcher'));
  for (const name of LAUNCHER_FILES) fs.copyFileSync(path.join(launcherSource, name), path.join(launcherTarget, name));
  for (const name of ['Start-BookOrbit.cmd', 'Stop-BookOrbit.cmd', 'Update-BookOrbit.cmd']) {
    // Batch files need CRLF line endings whatever the checkout produced.
    const text = fs.readFileSync(path.join(launcherSource, name), 'utf8').replace(/\r?\n/g, '\r\n');
    fs.writeFileSync(path.join(dir, name), text);
  }

  // Upstream's licence, notice and additional terms travel with every copy.
  for (const name of ['LICENSE', 'NOTICE', 'ADDITIONAL_TERMS.md']) fs.copyFileSync(path.join(ctx.paths.app, name), path.join(dir, name));

  const revision = state.revision ?? 'dev';
  const info = {
    name: 'BookOrbit portable build for Windows (unofficial)',
    notice: 'Unofficial packaging of a modified BookOrbit build (patched: multi-drive libraries, portable self-update, plugin paths, direct sources, release search and Prowlarr sync). Not an official BookOrbit release.',
    appVersion: upstream.version,
    packagingRepository: resolvePackagingRepoUrl(),
    upstream: { repository: upstream.repo.replace(/\.git$/, ''), tag: upstream.tag, commit: upstream.commit },
    mods: upstream.mods ?? [],
    patches: upstream.patches ?? [],
    openPlugins: app.openPlugins,
    packageRevision: revision,
    builtAt: new Date().toISOString(),
    builtBy: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : 'local build',
    packagingCommit: process.env.GITHUB_SHA ?? null,
    postgresMajor: runtime?.postgresMajor ?? null,
    tools: runtime?.tools ?? { path: [] },
    components: runtime?.components ?? [],
    notIncluded: runtime?.optionalFailures ?? [],
  };
  writeJson(path.join(dir, 'build-info.json'), info);

  writeWindowsText(path.join(dir, 'README.txt'), renderReadme(info));
  writeWindowsText(path.join(dir, 'THIRD-PARTY-NOTICES.txt'), renderNotices(info, app.npmPackages ?? []));
  mkdirp(path.join(dir, 'books'));
  writeWindowsText(
    path.join(dir, 'books', 'README.txt'),
    [
      'Сюда можно складывать книги (EPUB, FB2, PDF, DjVu, CBZ/CBR, MOBI, аудиокниги).',
      'В BookOrbit создайте библиотеку и выберите эту папку или любую её подпапку.',
      '',
      'Put your books here and point a BookOrbit library at this folder or any subfolder.',
      '',
    ].join('\n'),
  );

  const stats = directoryStats(dir);
  log(`bundle: ${stats.files} files, ${formatBytes(stats.bytes)} in ${dir}`);
  return { dir, folder: BUNDLE_FOLDER, files: stats.files, bytes: stats.bytes, longestPath: stats.longestPath.split(path.sep).join('/'), hasRuntime, info };
}

/** Where Windows looks for the DLLs a module in `dir` imports, limited to the bundle. */
function searchDirectories(bundleDir, fileDir) {
  const dirs = [fileDir];
  const rel = path.relative(bundleDir, fileDir).split(path.sep).join('/');
  // PostgreSQL extension modules are loaded into postgres.exe, which lives in bin.
  if (rel.startsWith('runtime/pgsql/')) dirs.push(path.join(bundleDir, 'runtime', 'pgsql', 'bin'));
  // Node.js add-ons import from the program that loads them.
  dirs.push(path.join(bundleDir, 'runtime', 'node'));
  return dirs;
}

export async function verifyBundle(ctx, bundle) {
  const dir = bundle.dir;
  const problems = [];
  const notes = [];

  // 1. Nothing may point outside the folder, and every path has to be short enough to extract.
  let longest = '';
  const peFiles = [];
  for (const entry of walk(dir)) {
    if (entry.stat.isSymbolicLink()) problems.push(`link inside the bundle: ${entry.rel}`);
    // eslint-disable-next-line no-control-regex
    if (/[^\x20-\x7e]/.test(entry.name)) problems.push(`file name is not plain ASCII (some unzip tools cannot extract it): ${entry.rel}`);
    const rel = `${bundle.folder}/${entry.rel.split(path.sep).join('/')}`;
    if (rel.length > longest.length) longest = rel;
    if (entry.stat.isFile() && /\.(exe|dll|node|pyd)$/i.test(entry.name)) peFiles.push(entry);
  }
  if (longest.length > MAX_RELATIVE_PATH) problems.push(`path too long for Windows Explorer (${longest.length} > ${MAX_RELATIVE_PATH}): ${longest}`);

  // 2. Required files.
  const required = ['app/dist/main.js', 'app/dist/scripts/migrate.js', 'app/public/index.html', 'app/migrations', 'app/locales',
    ...LAUNCHER_FILES.map((name) => `runtime/launcher/${name}`), 'Start-BookOrbit.cmd', 'Stop-BookOrbit.cmd', 'Update-BookOrbit.cmd', 'README.txt', 'LICENSE', 'NOTICE', 'ADDITIONAL_TERMS.md', 'THIRD-PARTY-NOTICES.txt', 'build-info.json'];
  if (bundle.info.components?.some((component) => component.name === 'Yandex Books metadata provider')) {
    required.push('runtime/yandexbooks/yandexbooks-provider.exe', 'licenses/yandexbooks-provider/LICENSE');
  }
  for (const entry of bundle.info.patches ?? []) {
    const rel = `app/patches/${path.basename(entry.file)}`;
    required.push(rel);
    const full = path.join(dir, ...rel.split('/'));
    if (entry.sha256 && fs.existsSync(full)) {
      const actual = await hashFile(full);
      if (actual !== entry.sha256) problems.push(`checksum mismatch for ${rel}: expected ${entry.sha256}, got ${actual}`);
    }
  }
  const openPlugins = bundle.info.openPlugins;
  if (!Array.isArray(openPlugins?.plugins) || openPlugins.plugins.length === 0) {
    problems.push('build-info.json has no bundled open indexer plugins');
  } else {
    required.push('app/portable-plugins/manifest.json', 'app/portable-plugins/LICENSE', 'licenses/bookorbit-open-plugins-MIT.txt');
    const manifestFile = path.join(dir, 'app', 'portable-plugins', 'manifest.json');
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      const expectedPlugins = openPlugins.plugins.map(({ type, label, version, file, sha256 }) => ({ type, label, version, file, sha256 }));
      if (manifest.schemaVersion !== 1 || manifest.commit !== openPlugins.commit || manifest.apiVersion !== openPlugins.apiVersion ||
          JSON.stringify(manifest.publishers) !== JSON.stringify(openPlugins.publishers) ||
          JSON.stringify(manifest.plugins) !== JSON.stringify(expectedPlugins)) {
        problems.push('app/portable-plugins/manifest.json does not match build-info.json');
      }
    } catch (error) {
      problems.push(`cannot read app/portable-plugins/manifest.json: ${error?.message ?? error}`);
    }
    if (openPlugins.license !== 'MIT' || !/^[a-f0-9]{64}$/.test(openPlugins.licenseSha256 ?? '')) {
      problems.push('build-info.json has invalid open-plugin licence metadata');
    } else {
      for (const rel of ['app/portable-plugins/LICENSE', 'licenses/bookorbit-open-plugins-MIT.txt']) {
        const license = path.join(dir, ...rel.split('/'));
        if (fs.existsSync(license)) {
          const actual = await hashFile(license);
          if (actual !== openPlugins.licenseSha256) problems.push(`checksum mismatch for ${rel}: expected ${openPlugins.licenseSha256}, got ${actual}`);
        }
      }
    }
    for (const { files } of openPlugins.publishers ?? []) {
      for (const { file, sha256 } of files) {
        if (!/^[\w.-]+-(MIT\.txt|NOTICES\.md)$/.test(file) || !/^[a-f0-9]{64}$/.test(sha256)) {
          problems.push('invalid plugin licence metadata');
          continue;
        }
        for (const rel of [`app/portable-plugins/licenses/${file}`, `licenses/${file}`]) {
          required.push(rel);
          const full = path.join(dir, rel);
          if (fs.existsSync(full) && await hashFile(full) !== sha256) problems.push(`checksum mismatch for ${rel}`);
        }
      }
    }
    for (const plugin of openPlugins.plugins) {
      if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(plugin.type ?? '') || plugin.file !== `indexers/${plugin.type}/index.mjs` ||
          !/^[a-f0-9]{64}$/.test(plugin.sha256 ?? '')) {
        problems.push(`invalid bundled plugin entry in build-info.json: ${plugin.file}`);
        continue;
      }
      const rel = `app/portable-plugins/${plugin.file}`;
      required.push(rel);
      const full = path.join(dir, ...rel.split('/'));
      if (fs.existsSync(full)) {
        const actual = await hashFile(full);
        if (actual !== plugin.sha256) problems.push(`checksum mismatch for ${rel}: expected ${plugin.sha256}, got ${actual}`);
      }
    }
  }
  if (bundle.hasRuntime) {
    const { prowlarr, dotnet, jackett } = ctx.sources;
    const component = (name) => bundle.info.components?.find((item) => item.name === name);
    if (component('Prowlarr')?.version !== prowlarr.version || component('Prowlarr')?.sha256 !== prowlarr.sha256 ||
        component('.NET Runtime')?.version !== dotnet.version || component('.NET Runtime')?.sha512 !== dotnet.runtime.sha512 ||
        component('ASP.NET Core Runtime')?.version !== dotnet.version || component('ASP.NET Core Runtime')?.sha512 !== dotnet.aspnetcore.sha512) {
      problems.push('Prowlarr or .NET runtime metadata differs from sources.json');
    }
    required.push('runtime/prowlarr/package_info', 'runtime/prowlarr/book-indexers.json',
      'runtime/prowlarr/bin/Prowlarr.Console.exe', 'runtime/prowlarr/bin/Prowlarr.Console.dll', 'runtime/prowlarr/bin/Prowlarr.Console.deps.json',
      'runtime/prowlarr/bin/Prowlarr.Console.runtimeconfig.json', 'runtime/prowlarr/bin/Prowlarr.Windows.dll', 'runtime/prowlarr/bin/UI/index.html',
      'runtime/dotnet/dotnet.exe', `runtime/dotnet/host/fxr/${dotnet.version}/hostfxr.dll`,
      `runtime/dotnet/shared/Microsoft.NETCore.App/${dotnet.version}/coreclr.dll`,
      `runtime/dotnet/shared/Microsoft.AspNetCore.App/${dotnet.version}/Microsoft.AspNetCore.dll`,
      'licenses/prowlarr/LICENSE', 'licenses/dotnet/runtime/LICENSE.txt', 'licenses/dotnet/runtime/ThirdPartyNotices.txt', 'licenses/jackett/LICENSE');
    const catalog = path.join(dir, 'runtime/prowlarr/book-indexers.json');
    try {
      const expected = bookCatalog(path.dirname(catalog), jackett.definitions);
      if (JSON.stringify(readJson(catalog)) !== JSON.stringify(expected)) problems.push('bundled book indexers differ from sources.json');
    } catch (error) {
      problems.push(`cannot verify book indexers: ${error.message}`);
    }
    const license = path.join(dir, 'licenses/jackett/LICENSE');
    if (fs.existsSync(license) && await hashFile(license) !== jackett.licenseSha256) problems.push('checksum mismatch for licenses/jackett/LICENSE');
    required.push('runtime/node/node.exe', 'runtime/tools/ffmpeg/bin/ffmpeg.exe', 'runtime/tools/ffmpeg/bin/ffprobe.exe', 'runtime/tools/poppler/bin/pdftoppm.exe',
      'runtime/tools/poppler/bin/pdfinfo.exe', 'runtime/pgsql/lib/vector.dll', 'runtime/pgsql/share/extension/vector.control',
      'runtime/pgsql/share/timezone', 'runtime/pgsql/share/tsearch_data/unaccent.rules');
    for (const name of ['postgres', 'initdb', 'pg_ctl', 'psql', 'pg_dump', 'pg_restore']) required.push(`runtime/pgsql/bin/${name}.exe`);
    for (const name of ['pg_trgm', 'unaccent', 'uuid-ossp', 'plpgsql', 'dict_snowball']) required.push(`runtime/pgsql/lib/${name}.dll`);
  }
  for (const rel of required) if (!fs.existsSync(path.join(dir, ...rel.split('/')))) problems.push(`missing: ${rel}`);

  // 3. Every DLL a bundled program imports is either in the bundle or part of Windows itself.
  //    The build machine has Visual Studio and many runtimes installed; a user's PC does not.
  const system32 = IS_WIN ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') : null;
  const assumedWindows = new Map();
  let importCount = 0;
  for (const entry of peFiles) {
    let pe;
    try {
      pe = readPeImports(entry.full);
    } catch (error) {
      problems.push(`unreadable program file ${entry.rel}: ${error?.message ?? error}`);
      continue;
    }
    if (!pe) continue;
    const managedDll = pe.anyCpu && /^runtime\/(dotnet|prowlarr\/bin)\/.*\.dll$/i.test(entry.rel.split(path.sep).join('/'));
    if (!pe.is64 && !managedDll) problems.push(`not a 64-bit program: ${entry.rel}`);
    const dirs = searchDirectories(dir, path.dirname(entry.full));
    const check = (name, delayed) => {
      importCount++;
      const lower = name.toLowerCase();
      if (dirs.some((candidate) => fs.existsSync(path.join(candidate, name)))) return;
      if (isWindowsDll(lower)) return;
      const where = entry.rel.split(path.sep).join('/');
      if (isVcRuntimeDll(lower)) {
        problems.push(`${where} needs ${name} (Visual C++ runtime), which is not bundled next to it`);
      } else if (system32 && fs.existsSync(path.join(system32, name))) {
        // Present on the build machine but not on the list of DLLs known to ship with Windows.
        assumedWindows.set(lower, [...(assumedWindows.get(lower) ?? []), where]);
      } else if (delayed) {
        notes.push(`${where} delay-loads ${name}, which is not bundled (only needed for optional features)`);
      } else {
        problems.push(`${where} needs ${name}, which is neither bundled nor part of Windows`);
      }
    };
    for (const name of pe.imports) check(name, false);
    for (const name of pe.delayImports) check(name, true);
  }
  for (const [name, users] of assumedWindows) notes.push(`assumed to be part of Windows: ${name} (used by ${users.slice(0, 3).join(', ')}${users.length > 3 ? ', ...' : ''})`);

  // 4. The programs start at all.
  const versions = {};
  if (IS_WIN && bundle.hasRuntime) {
    const probes = [
      ['node', 'runtime/node/node.exe', ['--version']],
      ['dotnet', 'runtime/dotnet/dotnet.exe', ['--list-runtimes']],
      ['postgres', 'runtime/pgsql/bin/postgres.exe', ['--version']],
      ['pg_ctl', 'runtime/pgsql/bin/pg_ctl.exe', ['--version']],
      ['psql', 'runtime/pgsql/bin/psql.exe', ['--version']],
      ['ffmpeg', 'runtime/tools/ffmpeg/bin/ffmpeg.exe', ['-hide_banner', '-version']],
      ['ffprobe', 'runtime/tools/ffmpeg/bin/ffprobe.exe', ['-hide_banner', '-version']],
      ['pdftoppm', 'runtime/tools/poppler/bin/pdftoppm.exe', ['-v']],
      ['pdfinfo', 'runtime/tools/poppler/bin/pdfinfo.exe', ['-v']],
    ];
    if (fs.existsSync(path.join(dir, 'runtime', 'tools', 'djvulibre', 'bin', 'ddjvu.exe'))) {
      probes.push(['ddjvu', 'runtime/tools/djvulibre/bin/ddjvu.exe', ['--help']], ['djvused', 'runtime/tools/djvulibre/bin/djvused.exe', ['--help']]);
    }
    // A minimal environment: nothing from the build machine's PATH may be needed.
    const env = { SystemRoot: process.env.SystemRoot, windir: process.env.windir, PATH: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'), TEMP: process.env.TEMP, TMP: process.env.TMP };
    for (const [name, rel, args] of probes) {
      const exe = path.join(dir, ...rel.split('/'));
      if (!fs.existsSync(exe)) continue;
      const run = await sh(exe, args, { env, logName: 'verify', allowFail: true, quiet: true, timeoutMs: 60000 });
      const firstLine = run.output.split(/\r?\n/).find((line) => line.trim()) ?? '';
      versions[name] = firstLine.trim().slice(0, 160);
      if (name === 'dotnet') {
        for (const framework of ['Microsoft.NETCore.App', 'Microsoft.AspNetCore.App']) {
          const expected = `${framework} ${ctx.sources.dotnet.version} [`;
          if (run.code !== 0 || !run.output.split(/\r?\n/).some((line) => line.startsWith(expected))) {
            problems.push(`The private host cannot load ${framework} ${ctx.sources.dotnet.version}: ${run.output.trim()}`);
          }
        }
      }
      // 0xC0000135 and friends: the loader could not start the program.
      if (run.code < 0 || run.code >= 0xc0000000) problems.push(`${rel} does not start (exit code ${run.code >>> 0 === run.code ? `0x${run.code.toString(16)}` : run.code}): ${firstLine}`);
    }
  }

  const result = { ok: problems.length === 0, problems, notes, peFiles: peFiles.length, importCount, longestPath: longest, longestPathLength: longest.length, versions };
  log(`verify: ${peFiles.length} program files, ${importCount} imports checked, longest path ${longest.length} characters`);
  for (const note of notes) log(`  note: ${note}`);
  if (problems.length > 0) {
    for (const problem of problems) log(`  PROBLEM: ${problem}`);
    const error = new Error(`The bundle is not self-contained:\n- ${problems.join('\n- ')}`);
    error.result = result;
    writeJson(path.join(ctx.paths.work, 'verify-result.json'), result);
    throw error;
  }
  return result;
}

async function find7zip() {
  const candidates = ['7z.exe', path.join(process.env.ProgramFiles ?? 'C:\\Program Files', '7-Zip', '7z.exe')];
  for (const candidate of candidates) {
    const probe = await sh(candidate, ['i'], { allowFail: true, quiet: true, logOutput: false });
    if (probe.code === 0) return candidate;
  }
  return null;
}

export async function packageBundle(ctx, bundle) {
  const version = bundle.info.appVersion;
  const zipName = `bookorbit-${version}-portable-win-x64.zip`;
  const out = mkdirp(ctx.paths.out);
  const zip = path.join(out, zipName);
  fs.rmSync(zip, { force: true });
  const cwd = path.dirname(bundle.dir);
  if (IS_WIN) {
    const sevenZip = await find7zip();
    if (sevenZip) {
      await sh(sevenZip, ['a', '-tzip', '-mx=5', '-mm=Deflate', '-mcu=on', '-mmt=on', '-bso0', '-bsp0', zip, bundle.folder], { cwd, logName: 'package' });
    } else {
      warn('7-Zip not found; falling back to the slower built-in tar');
      const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
      await sh(tar, ['-a', '-c', '-f', zip, bundle.folder], { cwd, logName: 'package' });
    }
  } else {
    await sh('zip', ['-r', '-q', zip, bundle.folder], { cwd, logName: 'package' });
  }
  const size = fs.statSync(zip).size;
  if (size >= 2 * 1024 ** 3) throw new Error(`The archive is ${formatBytes(size)}; GitHub release assets must be smaller than 2 GB.`);
  const sha256 = await hashFile(zip);
  const checksumFile = `${zip}.sha256`;
  fs.writeFileSync(checksumFile, `${sha256} *${zipName}\n`);
  log(`package: ${zipName}, ${formatBytes(size)}, sha256 ${sha256}`);
  return { zip, zipName, size, sha256, checksumFile };
}
