// Builds BookOrbit from the pinned, unmodified upstream source and lays out the application
// folder the same way the official container image does (/app).
import fs from 'node:fs';
import path from 'node:path';

import { IS_WIN, copyDir, directoryStats, download, extractTarGz, formatBytes, log, mkdirp, moveDir, readJson, rmrf, sh, walk, warn, writeJson } from './util.mjs';

const git = (args, options = {}) => sh('git', args, { logName: 'upstream', ...options });

/** Clones the upstream repository at the pinned tag and verifies the commit it resolves to. */
export async function fetchUpstream(ctx) {
  const { repo, tag, commit } = ctx.sources.upstream;
  const dir = ctx.paths.upstream;
  let head = null;
  if (fs.existsSync(path.join(dir, '.git'))) {
    head = (await git(['-C', dir, 'rev-parse', 'HEAD'], { allowFail: true, quiet: true })).output.trim();
    const dirty = (await git(['-C', dir, 'status', '--porcelain', '--untracked-files=no'], { allowFail: true, quiet: true })).output.trim();
    if ((commit && head !== commit) || dirty) {
      log(`upstream checkout is ${dirty ? 'modified' : `at ${head}`}; cloning again`);
      head = null;
    }
  }
  if (!head) {
    rmrf(dir);
    // autocrlf must stay off: pnpm verifies the patch files byte for byte.
    await git(['-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', '-c', 'advice.detachedHead=false', 'clone', '--depth', '1', '--branch', tag, repo, dir]);
    head = (await git(['-C', dir, 'rev-parse', 'HEAD'], { quiet: true })).output.trim();
  }
  if (commit && head !== commit) {
    throw new Error(`Upstream tag ${tag} resolves to ${head}, but ${commit} is pinned in sources.json. The tag was moved or the pin is stale.`);
  }
  if (!commit) warn(`upstream commit is not pinned; building ${tag} at ${head}`);
  const version = tag;
  log(`upstream ${repo} ${tag} @ ${head}`);
  return { repo, tag, commit: head, version };
}

/** Provides the Node.js that builds (and on Windows also ships) and pnpm at the pinned versions. */
export async function setupToolchain(ctx) {
  const { node, pnpm } = ctx.sources;
  const toolchain = mkdirp(ctx.paths.toolchain);
  let nodeExe;
  let nodeSha256 = null;
  if (IS_WIN) {
    nodeExe = path.join(toolchain, 'node', 'node.exe');
    const result = await download(node.url, nodeExe, { sha256: node.sha256 });
    nodeSha256 = result.sha256;
  } else {
    // Rehearsal on other platforms: any Node.js of the right major version will do.
    nodeExe = process.env.BO_NODE || process.execPath;
  }
  const nodeVersion = (await sh(nodeExe, ['--version'], { quiet: true })).output.trim();
  if (IS_WIN && nodeVersion !== `v${node.version}`) throw new Error(`Downloaded node.exe reports ${nodeVersion}, expected v${node.version}`);

  const pnpmTarball = path.join(ctx.paths.downloads, `pnpm-${pnpm.version}.tgz`);
  await download(pnpm.url, pnpmTarball, { integrity: pnpm.integrity });
  const pnpmDir = path.join(toolchain, 'pnpm');
  rmrf(pnpmDir);
  await extractTarGz(pnpmTarball, pnpmDir);
  const pnpmEntry = path.join(pnpmDir, 'package', 'bin', 'pnpm.mjs');
  if (!fs.existsSync(pnpmEntry)) throw new Error(`pnpm entry point not found: ${pnpmEntry}`);

  // Build scripts call `pnpm` and `node` by name.
  const shims = mkdirp(path.join(toolchain, 'shims'));
  if (IS_WIN) {
    fs.writeFileSync(path.join(shims, 'pnpm.cmd'), `@echo off\r\n"${nodeExe}" "${pnpmEntry}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(shims, 'pnpm'), `#!/bin/sh\nexec "${nodeExe}" "${pnpmEntry}" "$@"\n`, { mode: 0o755 });
  }
  const pnpmVersion = (await sh(nodeExe, [pnpmEntry, '--version'], { quiet: true })).output.trim();
  log(`toolchain: node ${nodeVersion}, pnpm ${pnpmVersion}`);
  return { nodeExe, nodeVersion, nodeSha256, pnpmEntry, pnpmVersion, shims };
}

function buildEnvironment(ctx, toolchain) {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = [toolchain.shims, path.dirname(toolchain.nodeExe), env[pathKey]].join(path.delimiter);
  env.CI = 'true';
  env.HUSKY = '0';
  // Same switch upstream CI uses: no optional GPU runtime downloads.
  env.ONNXRUNTIME_NODE_INSTALL = 'skip';
  env.npm_config_store_dir = ctx.paths.pnpmStore;
  delete env.NODE_ENV;
  delete env.NODE_OPTIONS;
  return env;
}

// eslint-disable-next-line no-control-regex
const NON_ASCII = /[^\x20-\x7e]/;

/** Removes files that only matter to developers. Nothing here is loaded when the server runs. */
function prune(root, { patterns }) {
  let removedFiles = 0;
  let removedBytes = 0;
  const directories = [];
  for (const entry of walk(root)) {
    // Some packages ship test fixtures with names like "snow \u2603". Not every unzip tool can
    // extract such names, and nothing needs them: the archive stays plain ASCII.
    if (NON_ASCII.test(entry.name) && /(^|[\\/])(test|tests|__tests__|fixtures)([\\/]|$)/i.test(entry.rel)) {
      directories.push(entry.full);
      removedFiles++;
      continue;
    }
    if (entry.stat.isSymbolicLink()) {
      // pnpm links workspace projects next to real packages; a portable folder must not point outside itself.
      try {
        fs.unlinkSync(entry.full);
      } catch {
        fs.rmdirSync(entry.full);
      }
      removedFiles++;
      continue;
    }
    if (entry.stat.isDirectory()) {
      if (entry.name === '.bin') directories.push(entry.full);
      continue;
    }
    if (patterns.some((pattern) => pattern.test(entry.name))) {
      removedBytes += entry.stat.size;
      fs.rmSync(entry.full, { force: true });
      removedFiles++;
    }
  }
  for (const dir of directories) rmrf(dir);
  return { removedFiles, removedBytes };
}

const DEVELOPER_ONLY = [/\.map$/i, /\.d\.[cm]?ts$/i, /\.tsbuildinfo$/i];

/** Installs dependencies, builds server and web client, and assembles `<work>/app`. */
export async function buildApp(ctx, upstream, toolchain) {
  const src = ctx.paths.upstream;
  const env = buildEnvironment(ctx, toolchain);
  const pnpm = (args, options = {}) => sh(toolchain.nodeExe, [toolchain.pnpmEntry, ...args], { cwd: src, env, logName: 'app-build', ...options });

  const rootPackage = readJson(path.join(src, 'package.json'));
  const wanted = String(rootPackage.packageManager ?? '').replace(/^pnpm@/, '').split('+')[0];
  if (wanted && wanted !== ctx.sources.pnpm.version) {
    throw new Error(`Upstream asks for pnpm ${wanted}, but sources.json pins ${ctx.sources.pnpm.version}. Update the pnpm entry in packaging/sources.json.`);
  }

  // The commands mirror upstream's Dockerfile.
  await pnpm(['install', '--frozen-lockfile', '--filter', 'server...', '--filter', 'client...', '--store-dir', ctx.paths.pnpmStore]);
  await pnpm(['--config.verify-deps-before-run=false', '--filter', 'server', 'run', 'build']);
  await pnpm(['--config.verify-deps-before-run=false', '--filter', 'client', 'run', 'build-only'], {
    env: { ...env, NODE_OPTIONS: '--max-old-space-size=4096' },
  });

  // A hoisted (flat) node_modules has no symlinks or junctions, so the folder survives being zipped and moved.
  const deploy = ctx.paths.deploy;
  rmrf(deploy);
  await pnpm([
    '--config.allow-unused-patches=true',
    '--config.node-linker=hoisted',
    '--filter', 'server',
    'deploy', '--prod', '--legacy',
    '--store-dir', ctx.paths.pnpmStore,
    deploy,
  ]);

  const app = ctx.paths.app;
  rmrf(app);
  mkdirp(app);
  moveDir(path.join(deploy, 'node_modules'), path.join(app, 'node_modules'));
  fs.copyFileSync(path.join(deploy, 'package.json'), path.join(app, 'package.json'));
  copyDir(path.join(src, 'server', 'dist'), path.join(app, 'dist'));
  copyDir(path.join(src, 'server', 'src', 'db', 'migrations'), path.join(app, 'migrations'));
  copyDir(path.join(src, 'client', 'dist'), path.join(app, 'public'));
  // The server reads its own translated text from the web client's catalogs.
  copyDir(path.join(src, 'client', 'src', 'locales'), path.join(app, 'locales'));
  copyDir(path.join(src, 'koreader-plugin', 'bookorbit.koplugin'), path.join(app, 'koreader-plugin', 'bookorbit.koplugin'));
  for (const name of ['LICENSE', 'NOTICE', 'ADDITIONAL_TERMS.md']) fs.copyFileSync(path.join(src, name), path.join(app, name));
  rmrf(deploy);

  const before = directoryStats(app);
  const pruned = prune(app, { patterns: DEVELOPER_ONLY });
  const after = directoryStats(app);
  log(`app: ${before.files} files / ${formatBytes(before.bytes)} -> ${after.files} files / ${formatBytes(after.bytes)} after removing ${pruned.removedFiles} developer-only files`);

  for (const required of ['dist/main.js', 'dist/scripts/migrate.js', 'public/index.html', 'node_modules/sharp/package.json', 'node_modules/pg/package.json', 'locales', 'migrations']) {
    if (!fs.existsSync(path.join(app, required))) throw new Error(`Application folder is incomplete: ${required} is missing`);
  }
  // Make sure the image library's native module for this platform was installed and loads.
  const sharpCheck = await sh(
    toolchain.nodeExe,
    ['-e', "const s=require('sharp');s({create:{width:8,height:8,channels:3,background:'#336699'}}).png().toBuffer().then(b=>console.log('sharp ok',s.versions.vips,b.length))"],
    { cwd: app, logName: 'app-build', allowFail: true },
  );
  if (sharpCheck.code !== 0 || !/sharp ok/.test(sharpCheck.output)) throw new Error(`sharp does not load in the assembled application:\n${sharpCheck.output}`);

  const nativeModules = [];
  for (const entry of walk(path.join(app, 'node_modules'))) {
    if (entry.stat.isFile() && /\.node$/i.test(entry.name)) nativeModules.push(entry.rel.split(path.sep).join('/'));
  }
  const info = {
    version: upstream.version,
    commit: upstream.commit,
    files: after.files,
    bytes: after.bytes,
    longestPath: after.longestPath.split(path.sep).join('/'),
    nativeModules,
    npmPackages: listPackages(path.join(app, 'node_modules')),
  };
  writeJson(path.join(app, '.portable-app.json'), { ...info, npmPackages: undefined, packageCount: info.npmPackages.length });
  return info;
}

/** name, version and license of every bundled npm package, for the third-party notices. */
function listPackages(nodeModules) {
  const packages = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.name.startsWith('@')) {
        visit(full);
        continue;
      }
      const manifest = path.join(full, 'package.json');
      if (fs.existsSync(manifest)) {
        try {
          const pkg = readJson(manifest);
          if (pkg.name && pkg.version) {
            const license = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((item) => item.type).join(' OR ') : 'see package'));
            packages.push({ name: pkg.name, version: pkg.version, license: license || 'see package' });
          }
        } catch {
          // not a package manifest
        }
      }
      visit(path.join(full, 'node_modules'));
    }
  };
  visit(nodeModules);
  packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return packages.filter((pkg, index) => index === 0 || pkg.name !== packages[index - 1].name || pkg.version !== packages[index - 1].version);
}
