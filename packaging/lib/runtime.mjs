// Assembles the Windows runtime that BookOrbit needs next to it: Node.js, PostgreSQL with
// pgvector, FFmpeg, Poppler and DjVuLibre. Runs on Windows only.
import fs from 'node:fs';
import path from 'node:path';

import { isVcRuntimeDll, isWindowsDll, readPeImports } from './pe.mjs';
import { copyDir, directoryStats, download, extractZip, findFile, formatBytes, log, mkdirp, rmrf, sh, walk, warn } from './util.mjs';

const isPeName = (name) => /\.(exe|dll|node|pyd)$/i.test(name);

function listFiles(dir, predicate = () => true) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && predicate(entry.name)).map((entry) => entry.name);
  } catch {
    return [];
  }
}

function copyFiles(sourceDir, targetDir, names) {
  mkdirp(targetDir);
  for (const name of names) fs.copyFileSync(path.join(sourceDir, name), path.join(targetDir, name));
}

/** Copies licence texts found at the top of an extracted archive (or the given files) into licenses/<name>. */
function collectLicenses(licensesDir, name, sourceDirs, extraFiles = []) {
  const target = path.join(licensesDir, name);
  let count = 0;
  const take = (file, as = path.basename(file)) => {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return;
    mkdirp(target);
    fs.copyFileSync(file, path.join(target, as));
    count++;
  };
  for (const dir of sourceDirs) {
    for (const file of listFiles(dir, (entry) => /^(licen[cs]e|copying|copyright|notice|readme|authors|server_license|commandlinetools_license)/i.test(entry))) take(path.join(dir, file));
  }
  for (const file of extraFiles) take(file);
  return count;
}

// --- Visual C++ -------------------------------------------------------------------------------

async function locateMsvc(ctx) {
  const vswhere = path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(vswhere)) throw new Error(`vswhere.exe not found at ${vswhere}; Visual Studio with C++ tools is required to build pgvector.`);
  const queries = [
    ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
    ['-latest', '-products', '*', '-property', 'installationPath'],
    ['-latest', '-prerelease', '-products', '*', '-property', 'installationPath'],
  ];
  for (const query of queries) {
    const result = await sh(vswhere, [...query, '-utf8'], { logName: 'msvc', allowFail: true, quiet: true });
    for (const line of result.output.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)) {
      const vcvars = path.join(line, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
      if (fs.existsSync(vcvars)) {
        log(`Visual Studio: ${line}`);
        return { installation: line, vcvars };
      }
    }
  }
  throw new Error('No Visual Studio installation with vcvars64.bat was found.');
}

/** Runs batch lines inside the "x64 Native Tools" environment. */
async function runInMsvc(ctx, msvc, lines, { logName, cwd } = {}) {
  const scratch = mkdirp(ctx.paths.scratch);
  const script = path.join(scratch, `msvc-${process.pid}-${Date.now()}.cmd`);
  if (/[\s&^%!()]/.test(script)) throw new Error(`The work directory must not contain spaces or special characters: ${script}`);
  fs.writeFileSync(script, ['@echo off', `call "${msvc.vcvars}" >nul`, 'if errorlevel 1 exit /b 1', ...lines, ''].join('\r\n'));
  try {
    return await sh(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', script], { logName, cwd });
  } finally {
    fs.rmSync(script, { force: true });
  }
}

/** Folder with the redistributable Visual C++ runtime DLLs (x64). */
async function locateVcRedist(ctx, msvc) {
  const marker = path.join(mkdirp(ctx.paths.scratch), 'vcredist-dir.txt');
  fs.rmSync(marker, { force: true });
  await runInMsvc(ctx, msvc, [`>"${marker}" echo %VCToolsRedistDir%`], { logName: 'msvc' });
  const candidates = [];
  if (fs.existsSync(marker)) {
    const base = fs.readFileSync(marker, 'utf8').trim().replace(/^"|"$/g, '');
    if (base && !base.includes('%')) candidates.push(path.join(base, 'x64'));
  }
  const redistRoot = path.join(msvc.installation, 'VC', 'Redist', 'MSVC');
  if (fs.existsSync(redistRoot)) {
    for (const version of fs.readdirSync(redistRoot).sort().reverse()) candidates.push(path.join(redistRoot, version, 'x64'));
  }
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    for (const entry of fs.readdirSync(candidate)) {
      if (!/^Microsoft\.VC\d+\.CRT$/i.test(entry)) continue;
      const dir = path.join(candidate, entry);
      if (fs.existsSync(path.join(dir, 'vcruntime140.dll'))) {
        log(`Visual C++ runtime: ${dir}`);
        return dir;
      }
    }
  }
  const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  if (fs.existsSync(path.join(system32, 'vcruntime140.dll'))) {
    warn(`Visual C++ redistributable folder not found in Visual Studio; using the copy installed in ${system32}`);
    return system32;
  }
  throw new Error('The Visual C++ runtime DLLs could not be located.');
}

/**
 * Programs built with Visual C++ need its runtime DLLs. A clean Windows does not have them, so the
 * ones a folder's programs import are placed next to them ("app-local deployment").
 */
function ensureVcRuntime(binDir, extraDirs, vcRedistDir) {
  const present = new Set(listFiles(binDir).map((name) => name.toLowerCase()));
  const added = [];
  const queue = [];
  for (const dir of [binDir, ...extraDirs]) for (const name of listFiles(dir, isPeName)) queue.push(path.join(dir, name));
  const seen = new Set();
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const pe = readPeImports(file);
    if (!pe) continue;
    for (const name of [...pe.imports, ...pe.delayImports]) {
      const lower = name.toLowerCase();
      if (!isVcRuntimeDll(lower) || present.has(lower)) continue;
      const source = path.join(vcRedistDir, name);
      if (!fs.existsSync(source)) throw new Error(`${path.basename(file)} needs ${name}, which is not in ${vcRedistDir}`);
      fs.copyFileSync(source, path.join(binDir, lower));
      present.add(lower);
      added.push(lower);
      queue.push(path.join(binDir, lower));
    }
  }
  return added.sort();
}

// --- Node.js ------------------------------------------------------------------------------------

async function addNode(ctx, toolchain, out, licensesDir) {
  const { node } = ctx.sources;
  copyFiles(path.dirname(toolchain.nodeExe), path.join(out, 'node'), ['node.exe']);
  let license = false;
  if (node.licenseUrl) {
    try {
      const file = path.join(ctx.paths.downloads, `node-v${node.version}-LICENSE.txt`);
      await download(node.licenseUrl, file, { retries: 2 });
      license = collectLicenses(licensesDir, 'nodejs', [], [file]) > 0;
      if (license) fs.renameSync(path.join(licensesDir, 'nodejs', path.basename(file)), path.join(licensesDir, 'nodejs', 'LICENSE.txt'));
    } catch (error) {
      warn(`Node.js licence text could not be downloaded: ${error?.message ?? error}`);
    }
  }
  return {
    name: 'Node.js',
    version: node.version,
    license: 'MIT (and the licences of its bundled dependencies)',
    source: node.url,
    sourceCode: `https://github.com/nodejs/node/tree/v${node.version}`,
    sha256: toolchain.nodeSha256,
    licenseFile: license ? 'licenses/nodejs/LICENSE.txt' : null,
  };
}

// --- PostgreSQL + pgvector ----------------------------------------------------------------------

/** Client and server programs worth shipping; the archive also has developer and GUI tools. */
const POSTGRES_PROGRAMS = new Set(
  ['postgres', 'initdb', 'pg_ctl', 'psql', 'pg_dump', 'pg_dumpall', 'pg_restore', 'pg_isready', 'pg_controldata', 'pg_resetwal', 'pg_checksums',
   'pg_basebackup', 'pg_upgrade', 'pg_amcheck', 'createdb', 'dropdb', 'createuser', 'dropuser', 'vacuumdb', 'reindexdb', 'clusterdb'].map((name) => `${name}.exe`),
);
/** DLLs in bin that only serve the bundled GUI tools. */
const POSTGRES_UNNEEDED_DLL = /^(wx.*|testplug)\.dll$/i;

async function buildPgvector(ctx, msvc, pgRoot, licensesDir) {
  const { repo, tag, commit } = ctx.sources.pgvector;
  const src = path.join(ctx.paths.scratch, 'pgvector');
  rmrf(src);
  await sh('git', ['-c', 'core.autocrlf=false', '-c', 'advice.detachedHead=false', 'clone', '--depth', '1', '--branch', tag, repo, src], { logName: 'pgvector' });
  const head = (await sh('git', ['-C', src, 'rev-parse', 'HEAD'], { logName: 'pgvector', quiet: true })).output.trim();
  if (commit && head !== commit) throw new Error(`pgvector ${tag} resolves to ${head}, but ${commit} is pinned in sources.json`);
  await runInMsvc(ctx, msvc, [`set "PGROOT=${pgRoot}"`, `cd /d "${src}"`, 'nmake /NOLOGO /F Makefile.win', 'if errorlevel 1 exit /b 1'], { logName: 'pgvector' });
  const dll = path.join(src, 'vector.dll');
  if (!fs.existsSync(dll)) throw new Error('pgvector build produced no vector.dll');
  const sqlFiles = listFiles(path.join(src, 'sql'), (name) => /^vector--.*\.sql$/.test(name));
  if (sqlFiles.length === 0) throw new Error('pgvector build produced no SQL scripts');
  collectLicenses(licensesDir, 'pgvector', [src]);
  return { src, dll, control: path.join(src, 'vector.control'), sqlDir: path.join(src, 'sql'), sqlFiles, commit: head };
}

async function addPostgres(ctx, msvc, vcRedistDir, out, licensesDir) {
  const { postgresql, pgvector } = ctx.sources;
  if (process.env.BO_PROBE_PG) {
    // Diagnostic: which PostgreSQL builds does the download server offer?
    for (const candidate of process.env.BO_PROBE_PG.split(',').map((value) => value.trim()).filter(Boolean)) {
      const url = `https://get.enterprisedb.com/postgresql/postgresql-${candidate}-windows-x64-binaries.zip`;
      try {
        const response = await fetch(url, { method: 'HEAD', redirect: 'follow' });
        log(`probe PostgreSQL ${candidate}: HTTP ${response.status}, ${response.headers.get('content-length') ?? '?'} bytes`);
      } catch (error) {
        log(`probe PostgreSQL ${candidate}: ${error?.message ?? error}`);
      }
    }
  }
  const archive = path.join(ctx.paths.downloads, path.basename(new URL(postgresql.url).pathname));
  const fetched = await download(postgresql.url, archive, { sha256: postgresql.sha256 });
  if (!fetched.pinned) warn(`PostgreSQL archive is not pinned. Add "sha256": "${fetched.sha256}" to the postgresql entry of packaging/sources.json.`);

  const full = path.join(ctx.paths.scratch, 'pg-full');
  rmrf(full);
  // The archive also carries pgAdmin, StackBuilder, documentation and debug symbols (tens of thousands of files):
  // only the server tree and the files at the top (licence texts) are extracted.
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const listing = (await sh(tar, ['-tf', archive], { logName: 'postgres', quiet: true, logOutput: false, maxOutput: 64_000_000 })).output.split(/\r?\n/).filter(Boolean);
  const topLevel = new Map();
  for (const entry of listing) {
    const key = entry.split('/').slice(0, 2).join('/');
    topLevel.set(key, (topLevel.get(key) ?? 0) + 1);
  }
  log(`PostgreSQL archive: ${listing.length} entries; ${[...topLevel].map(([key, count]) => `${key} (${count})`).join(', ')}`);
  const rootFiles = listing.filter((entry) => /^pgsql\/[^/]+$/.test(entry));
  await extractZip(archive, full, { members: ['pgsql/bin', 'pgsql/lib', 'pgsql/share', 'pgsql/include', ...rootFiles], logName: 'postgres' });
  const pgRoot = path.join(full, 'pgsql');
  for (const required of ['bin/postgres.exe', 'bin/initdb.exe', 'bin/pg_ctl.exe', 'lib/postgres.lib', 'include/server/postgres.h', 'lib/pg_trgm.dll', 'lib/unaccent.dll', 'lib/uuid-ossp.dll']) {
    if (!fs.existsSync(path.join(pgRoot, required))) throw new Error(`Unexpected PostgreSQL archive layout: pgsql/${required} is missing`);
  }
  const versionText = (await sh(path.join(pgRoot, 'bin', 'postgres.exe'), ['--version'], { logName: 'postgres', quiet: true })).output.trim();
  const version = /(\d+(?:\.\d+)+)/.exec(versionText)?.[1] ?? postgresql.version;
  log(`PostgreSQL archive: ${versionText}`);

  const vector = await buildPgvector(ctx, msvc, pgRoot, licensesDir);

  const target = path.join(out, 'pgsql');
  const binSource = path.join(pgRoot, 'bin');
  const droppedPrograms = [];
  const binFiles = listFiles(binSource).filter((name) => {
    if (/\.exe$/i.test(name)) {
      if (POSTGRES_PROGRAMS.has(name.toLowerCase())) return true;
      droppedPrograms.push(name);
      return false;
    }
    if (/\.dll$/i.test(name)) return !POSTGRES_UNNEEDED_DLL.test(name);
    return false;
  });
  copyFiles(binSource, path.join(target, 'bin'), binFiles);

  // Extension modules. Procedural languages that need a separately installed Perl, Python or Tcl are left out.
  const libSource = path.join(pgRoot, 'lib');
  const binNames = new Set(binFiles.map((name) => name.toLowerCase()));
  const skippedModules = [];
  const modules = listFiles(libSource, (name) => /\.dll$/i.test(name)).filter((name) => {
    const pe = readPeImports(path.join(libSource, name));
    const missing = (pe?.imports ?? []).filter((dll) => {
      const lower = dll.toLowerCase();
      return !binNames.has(lower) && !isWindowsDll(lower) && !isVcRuntimeDll(lower);
    });
    if (missing.length > 0) {
      skippedModules.push(`${name} (needs ${missing.join(', ')})`);
      return false;
    }
    return true;
  });
  copyFiles(libSource, path.join(target, 'lib'), modules);
  copyFiles(path.dirname(vector.dll), path.join(target, 'lib'), ['vector.dll']);

  copyDir(path.join(pgRoot, 'share'), path.join(target, 'share'), (from) => {
    const rel = path.relative(path.join(pgRoot, 'share'), from).split(path.sep).join('/');
    // Translated server messages, manual pages and documentation are not needed.
    return !/^(locale|man|doc)(\/|$)/i.test(rel);
  });
  const extensionDir = path.join(target, 'share', 'extension');
  if (!fs.existsSync(extensionDir)) throw new Error('Unexpected PostgreSQL archive layout: share/extension is missing');
  fs.copyFileSync(vector.control, path.join(extensionDir, 'vector.control'));
  copyFiles(vector.sqlDir, extensionDir, vector.sqlFiles);
  for (const required of ['pg_trgm.control', 'unaccent.control', 'uuid-ossp.control', 'vector.control', 'plpgsql.control']) {
    if (!fs.existsSync(path.join(extensionDir, required))) throw new Error(`PostgreSQL extension file is missing: ${required}`);
  }

  const vcRuntime = ensureVcRuntime(path.join(target, 'bin'), [path.join(target, 'lib')], vcRedistDir);
  collectLicenses(licensesDir, 'postgresql', [pgRoot, full]);

  const stats = directoryStats(target);
  log(`PostgreSQL ${version}: ${stats.files} files, ${formatBytes(stats.bytes)}; Visual C++ runtime added: ${vcRuntime.join(', ') || 'none'}`);
  if (droppedPrograms.length > 0) log(`  programs left out: ${droppedPrograms.join(', ')}`);
  if (skippedModules.length > 0) log(`  modules left out: ${skippedModules.join('; ')}`);
  rmrf(full);

  return {
    major: version.split('.')[0],
    components: [
      {
        name: 'PostgreSQL',
        version,
        license: 'PostgreSQL License',
        source: postgresql.url,
        sourceCode: 'https://www.postgresql.org/ftp/source/',
        sha256: fetched.sha256,
        pinned: fetched.pinned,
        note: 'Windows x64 binaries built by EDB; includes ICU, OpenSSL, libxml2, libxslt, zlib, lz4, zstd, libiconv, gettext, libcurl under their own licences.',
      },
      {
        name: 'pgvector',
        version: pgvector.tag.replace(/^v/, ''),
        license: 'PostgreSQL License',
        source: `${pgvector.repo} @ ${vector.commit}`,
        sourceCode: `https://github.com/pgvector/pgvector/tree/${pgvector.tag}`,
        note: 'Built from source with Visual C++ during packaging.',
        licenseFile: 'licenses/pgvector/LICENSE',
      },
      {
        name: 'Microsoft Visual C++ runtime',
        version: path.basename(path.dirname(path.dirname(vcRedistDir))),
        license: 'Microsoft Visual Studio redistributable (Distributable Code)',
        source: 'Visual Studio redistributable files (Microsoft.VC*.CRT)',
        files: vcRuntime,
      },
    ],
  };
}

// --- FFmpeg -------------------------------------------------------------------------------------

async function addFfmpeg(ctx, out, licensesDir) {
  const { ffmpeg } = ctx.sources;
  const archive = path.join(ctx.paths.downloads, path.basename(new URL(ffmpeg.url).pathname));
  const fetched = await download(ffmpeg.url, archive, { sha256: ffmpeg.sha256 });
  const extracted = path.join(ctx.paths.scratch, 'ffmpeg');
  rmrf(extracted);
  await extractZip(archive, extracted, { logName: 'ffmpeg' });
  const exe = findFile(extracted, 'ffmpeg.exe');
  if (!exe) throw new Error('ffmpeg.exe not found in the FFmpeg archive');
  const binSource = path.dirname(exe);
  if (!fs.existsSync(path.join(binSource, 'ffprobe.exe'))) throw new Error('ffprobe.exe not found next to ffmpeg.exe');
  const names = listFiles(binSource, (name) => /\.dll$/i.test(name) || /^(ffmpeg|ffprobe)\.exe$/i.test(name));
  const target = path.join(out, 'tools', 'ffmpeg', 'bin');
  copyFiles(binSource, target, names);
  collectLicenses(licensesDir, 'ffmpeg', [path.dirname(binSource), binSource]);
  const versionLine = (await sh(path.join(target, 'ffmpeg.exe'), ['-hide_banner', '-version'], { logName: 'ffmpeg', quiet: true })).output.split(/\r?\n/)[0];
  const stats = directoryStats(target);
  log(`FFmpeg: ${versionLine} (${stats.files} files, ${formatBytes(stats.bytes)})`);
  rmrf(extracted);
  return {
    name: 'FFmpeg',
    version: ffmpeg.version,
    license: 'LGPL-2.1-or-later / LGPL-3.0 (see licenses/ffmpeg)',
    source: ffmpeg.url,
    sourceCode: 'https://github.com/FFmpeg/FFmpeg and https://github.com/FFmpeg-Builds/FFmpeg-Builds (build scripts and library sources)',
    sha256: fetched.sha256,
    note: `${ffmpeg.variant} build by BtbN/FFmpeg-Builds. ${versionLine}`,
  };
}

// --- Poppler ------------------------------------------------------------------------------------

async function addPoppler(ctx, vcRedistDir, out, licensesDir) {
  const { poppler } = ctx.sources;
  const archive = path.join(ctx.paths.downloads, path.basename(new URL(poppler.url).pathname));
  const fetched = await download(poppler.url, archive, { sha256: poppler.sha256 });
  const extracted = path.join(ctx.paths.scratch, 'poppler');
  rmrf(extracted);
  await extractZip(archive, extracted, { logName: 'poppler' });
  const exe = findFile(extracted, 'pdftoppm.exe');
  if (!exe) throw new Error('pdftoppm.exe not found in the Poppler archive');
  const binSource = path.dirname(exe);
  if (!fs.existsSync(path.join(binSource, 'pdfinfo.exe'))) throw new Error('pdfinfo.exe not found next to pdftoppm.exe');
  // Poppler finds its data files relative to its programs (..\share\poppler), so that layout is reproduced.
  const prefix = path.dirname(binSource);
  const target = path.join(out, 'tools', 'poppler');
  const names = listFiles(binSource, (name) => /\.dll$/i.test(name) || /^(pdftoppm|pdfinfo)\.exe$/i.test(name));
  copyFiles(binSource, path.join(target, 'bin'), names);
  const copied = [];
  for (const sub of ['share/poppler', 'share/fontconfig', 'etc/fonts']) {
    // Depending on the release the data sits next to bin or one level higher.
    const source = [path.join(prefix, ...sub.split('/')), path.join(path.dirname(prefix), ...sub.split('/'))].find((candidate) => fs.existsSync(candidate));
    if (source) {
      copyDir(source, path.join(target, ...sub.split('/')));
      copied.push(sub);
    }
  }
  if (!copied.includes('share/poppler')) warn('Poppler encoding data (share/poppler) was not found in the archive; some CJK PDFs may lose text metadata.');
  const vcRuntime = ensureVcRuntime(path.join(target, 'bin'), [], vcRedistDir);
  collectLicenses(licensesDir, 'poppler', [extracted, path.dirname(prefix), prefix, path.join(prefix, 'share', 'poppler')]);
  const versionRun = await sh(path.join(target, 'bin', 'pdftoppm.exe'), ['-v'], { logName: 'poppler', quiet: true, allowFail: true });
  const versionLine = versionRun.output.split(/\r?\n/)[0];
  const stats = directoryStats(target);
  log(`Poppler: ${versionLine} (${stats.files} files, ${formatBytes(stats.bytes)}); Visual C++ runtime added: ${vcRuntime.join(', ') || 'none'}`);
  rmrf(extracted);
  return {
    name: 'Poppler',
    version: poppler.version,
    license: 'GPL-2.0-or-later (dependencies under their own licences)',
    source: poppler.url,
    sourceCode: 'https://poppler.freedesktop.org/ and https://github.com/oschwartz10612/poppler-windows (packaging of the conda-forge build)',
    sha256: fetched.sha256,
    note: versionLine,
  };
}

// --- DjVuLibre (MSYS2) --------------------------------------------------------------------------

function locateMsys2() {
  const candidates = [process.env.MSYS2_ROOT, 'C:\\msys64', 'D:\\msys64', path.join(process.env.RUNNER_TEMP ?? '', 'msys64')].filter(Boolean);
  return candidates.find((root) => fs.existsSync(path.join(root, 'usr', 'bin', 'bash.exe'))) ?? null;
}

async function addDjvu(ctx, out, licensesDir) {
  const packageName = ctx.sources.djvulibre.msys2Package;
  const msys = locateMsys2();
  if (!msys) throw new Error('MSYS2 was not found (looked for C:\\msys64); it provides the DjVuLibre programs.');
  const bash = path.join(msys, 'usr', 'bin', 'bash.exe');
  const env = { ...process.env, MSYSTEM: 'UCRT64', CHERE_INVOKING: '1', MSYS2_PATH_TYPE: 'minimal', LC_ALL: 'C' };
  const msysRun = (script, options = {}) => sh(bash, ['-lc', script], { env, logName: 'djvulibre', timeoutMs: 15 * 60 * 1000, ...options });

  await msysRun(`pacman -Sy --noconfirm --needed ${packageName}`);
  // Bring the libraries it links against to the versions it was built for.
  await msysRun(`pacman -S --noconfirm --needed $(pactree -u -l ${packageName} | grep '^mingw-w64-')`, { allowFail: true });

  const binSource = path.join(msys, 'ucrt64', 'bin');
  const roots = ['ddjvu.exe', 'djvused.exe'];
  for (const name of roots) if (!fs.existsSync(path.join(binSource, name))) throw new Error(`${name} was not installed by ${packageName}`);

  // Follow the import tables to collect exactly the DLLs these two programs need.
  const available = new Map(listFiles(binSource, (name) => /\.dll$/i.test(name)).map((name) => [name.toLowerCase(), name]));
  const needed = new Set(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const pe = readPeImports(path.join(binSource, queue.pop()));
    for (const dll of pe?.imports ?? []) {
      const actual = available.get(dll.toLowerCase());
      if (actual && !needed.has(actual)) {
        needed.add(actual);
        queue.push(actual);
      }
    }
  }
  const target = path.join(out, 'tools', 'djvulibre', 'bin');
  copyFiles(binSource, target, [...needed]);

  // Which packages do the copied files come from? Their licence texts go along.
  const owners = new Map();
  const ownerRun = await msysRun(`for f in ${[...needed].map((name) => `/ucrt64/bin/${name}`).join(' ')}; do pacman -Qo "$f"; done`, { allowFail: true, quiet: true });
  for (const match of ownerRun.output.matchAll(/is owned by (\S+) (\S+)/g)) owners.set(match[1], match[2]);
  let licenseCount = 0;
  for (const owner of owners.keys()) {
    const short = owner.replace(/^mingw-w64-ucrt-x86_64-/, '');
    const dir = path.join(msys, 'ucrt64', 'share', 'licenses', short);
    if (fs.existsSync(dir)) {
      copyDir(dir, path.join(licensesDir, 'djvulibre', short));
      licenseCount++;
    }
  }
  const stats = directoryStats(target);
  const version = owners.get(packageName) ?? 'unknown';
  log(`DjVuLibre ${version}: ${[...needed].sort().join(', ')} (${formatBytes(stats.bytes)}); licences of ${licenseCount}/${owners.size} packages copied`);
  return {
    name: 'DjVuLibre',
    version,
    license: 'GPL-2.0-or-later (linked libraries under their own licences, see licenses/djvulibre)',
    source: `MSYS2 package ${packageName}`,
    sourceCode: 'https://sourceforge.net/projects/djvu/ and https://github.com/msys2/MINGW-packages (build recipes and library sources)',
    packages: Object.fromEntries([...owners.entries()].sort()),
    files: [...needed].sort(),
  };
}

// --- All together -------------------------------------------------------------------------------

export async function buildRuntime(ctx, toolchain) {
  const out = ctx.paths.runtime;
  rmrf(out);
  mkdirp(out);
  rmrf(ctx.paths.scratch);
  const licensesDir = mkdirp(path.join(out, 'licenses'));
  const components = [];
  const optionalFailures = [];

  const msvc = await locateMsvc(ctx);
  const vcRedistDir = await locateVcRedist(ctx, msvc);

  components.push(await addNode(ctx, toolchain, out, licensesDir));
  const postgres = await addPostgres(ctx, msvc, vcRedistDir, out, licensesDir);
  components.push(...postgres.components);
  components.push(await addFfmpeg(ctx, out, licensesDir));
  components.push(await addPoppler(ctx, vcRedistDir, out, licensesDir));
  try {
    components.push(await addDjvu(ctx, out, licensesDir));
  } catch (error) {
    if (process.env.BO_ALLOW_MISSING_DJVU !== '1') throw error;
    warn(`DjVuLibre is not included: ${error?.message ?? error}`);
    optionalFailures.push(`DjVuLibre: ${String(error?.message ?? error).split('\n')[0]}`);
    rmrf(path.join(out, 'tools', 'djvulibre'));
  }
  rmrf(ctx.paths.scratch);

  const toolPath = ['runtime/tools/poppler/bin'];
  if (fs.existsSync(path.join(out, 'tools', 'djvulibre', 'bin'))) toolPath.push('runtime/tools/djvulibre/bin');
  const stats = directoryStats(out);
  log(`runtime: ${stats.files} files, ${formatBytes(stats.bytes)}`);
  let peFiles = 0;
  for (const entry of walk(out)) if (entry.stat.isFile() && isPeName(entry.name)) peFiles++;
  return {
    components,
    optionalFailures,
    postgresMajor: postgres.major,
    tools: { path: toolPath, ffmpeg: 'runtime/tools/ffmpeg/bin/ffmpeg.exe', ffprobe: 'runtime/tools/ffmpeg/bin/ffprobe.exe' },
    files: stats.files,
    bytes: stats.bytes,
    peFiles,
  };
}
