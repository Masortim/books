#!/usr/bin/env node
// Builds the portable Windows package of BookOrbit.
//
//   node packaging/build.mjs                 run every stage
//   node packaging/build.mjs --stage app     run selected stages (comma separated)
//
// Stages: unit, upstream, plugins, toolchain, app, runtime, assemble, verify, package, smoke
// Everything is written below --work (default: <repository>/.work).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp, cachedAppMatchesUpstream, fetchUpstream, setupToolchain } from './lib/app.mjs';
import { assembleBundle, packageBundle, verifyBundle } from './lib/bundle.mjs';
import { writeReport } from './lib/report.mjs';
import { buildRuntime } from './lib/runtime.mjs';
import { fetchOpenPlugins, installOpenPlugins, rebuildOpenPlugins } from './lib/plugins.mjs';
import { IS_WIN, directoryStats, hashFile, log, mkdirp, readJson, setLogDirectory, sh, writeJson } from './lib/util.mjs';
import { listModEngineFiles } from './mods/index.mjs';

const PACKAGING = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(PACKAGING, '..');
const ALL_STAGES = ['unit', 'upstream', 'plugins', 'toolchain', 'app', 'runtime', 'assemble', 'verify', 'package', 'smoke'];

function parseArguments(argv) {
  const options = { stages: null, work: null, upstreamRef: null, revision: null, force: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => argv[++index];
    if (arg === '--stage' || arg === '--stages') options.stages = next().split(',').map((name) => name.trim()).filter(Boolean);
    else if (arg === '--work') options.work = next();
    else if (arg === '--upstream-ref') options.upstreamRef = next();
    else if (arg === '--build-number') options.revision = next();
    else if (arg === '--force') options.force = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 9).join('\n').replace(/^\/\/ ?/gm, ''));
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

/** A fingerprint of everything that decides what the app and runtime folders contain. */
async function inputFingerprint(sources) {
  const parts = [JSON.stringify(sources), process.platform];
  for (const file of ['build.mjs', 'lib/app.mjs', 'lib/bundle.mjs', 'lib/docs.mjs', 'lib/plugins.mjs', 'lib/runtime.mjs', 'lib/prowlarr.mjs', 'lib/yandexbooks.mjs', 'lib/util.mjs', 'lib/pe.mjs', 'launcher/launcher.mjs', 'launcher/yandexbooks.mjs', 'yandex-books.compose.yml']) {
    parts.push(await hashFile(path.join(PACKAGING, file)));
  }
  // The mods and any patches change the built application, so they are part of the fingerprint too.
  for (const modFile of listModEngineFiles()) parts.push(await hashFile(modFile));
  for (const entry of sources.patches ?? []) parts.push(await hashFile(path.join(PACKAGING, entry.file)));
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 20);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const work = path.resolve(options.work ?? process.env.BO_WORK ?? path.join(REPO, '.work'));
  const sources = readJson(path.join(PACKAGING, 'sources.json'));
  delete sources['//'];
  options.upstreamRef ??= process.env.BO_UPSTREAM_REF?.trim() || null;
  if (options.upstreamRef && options.upstreamRef !== sources.upstream.tag) {
    // Building another upstream release: the commit pin of the default release does not apply.
    sources.upstream = { ...sources.upstream, tag: options.upstreamRef, commit: null };
  }

  const ctx = {
    repo: REPO,
    packaging: PACKAGING,
    sources,
    options,
    paths: {
      work,
      logs: path.join(work, 'logs'),
      downloads: path.join(work, 'downloads'),
      toolchain: path.join(work, 'toolchain'),
      upstream: path.join(work, 'upstream'),
      openPlugins: path.join(work, 'open-plugins'),
      pnpmStore: path.join(work, 'pnpm-store'),
      deploy: path.join(work, 'deploy'),
      app: path.join(work, 'app'),
      runtime: path.join(work, 'runtime'),
      scratch: path.join(work, 'scratch'),
      stage: path.join(work, 'stage'),
      out: path.join(work, 'out'),
      smoke: path.join(work, 'smoke'),
      state: path.join(work, 'state.json'),
      report: path.join(work, 'report.json'),
    },
  };
  mkdirp(work);
  setLogDirectory(ctx.paths.logs);

  const stages = options.stages ?? ALL_STAGES;
  for (const name of stages) if (!ALL_STAGES.includes(name)) throw new Error(`Unknown stage "${name}". Stages: ${ALL_STAGES.join(', ')}`);

  const state = fs.existsSync(ctx.paths.state) ? readJson(ctx.paths.state) : {};
  const save = () => writeJson(ctx.paths.state, state);
  const fingerprint = await inputFingerprint(sources);
  state.fingerprint = fingerprint;
  if (!options.stages) {
    // A full run starts from a clean slate; only the cacheable results of earlier runs are kept.
    for (const key of ['bundle', 'verification', 'package', 'smoke', 'stages', 'revision']) delete state[key];
  }
  state.stages ??= {};
  // The revision names the package and, when published, the release tag: <upstream version>-portable.<build number>.
  const buildNumber = options.revision ?? process.env.BO_BUILD_NUMBER ?? 'dev';
  const setRevision = () => {
    if (state.upstream) state.revision = `${state.upstream.version}-portable.${buildNumber}`;
  };
  setRevision();
  const report = { startedAt: new Date().toISOString(), fingerprint, platform: process.platform, stages: [], ok: false };

  const need = (key, hint) => {
    if (!state[key]) throw new Error(`Stage "${hint}" has not been run yet (missing "${key}" in ${ctx.paths.state}).`);
    return state[key];
  };

  const implementations = {
    unit: async () => {
      // Run every repository test, including release-workflow helpers added after the initial suite.
      const testDir = path.join(PACKAGING, 'test');
      const testFiles = fs.readdirSync(testDir)
        .filter((file) => file.endsWith('.test.mjs'))
        .sort()
        .map((file) => path.join(testDir, file));
      await sh(process.execPath, ['--test', ...testFiles], { logName: 'unit' });
    },
    upstream: async () => {
      state.upstream = await fetchUpstream(ctx);
      setRevision();
    },
    plugins: async () => {
      state.openPlugins = await fetchOpenPlugins(ctx);
    },
    toolchain: async () => {
      state.toolchain = await setupToolchain(ctx);
    },
    app: async () => {
      const marker = path.join(ctx.paths.app, '.complete');
      const upstream = need('upstream', 'upstream');
      const pluginSource = need('openPlugins', 'plugins');
      if (!options.force && fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === fingerprint) {
        if (await cachedAppMatchesUpstream(ctx.paths.app, state.app, upstream)) {
          log('app: restored from cache, not rebuilding');
        } else {
          log('app: cached source or patch checksum differs; rebuilding');
          state.app = await buildApp(ctx, upstream, need('toolchain', 'toolchain'));
        }
      } else {
        state.app = await buildApp(ctx, upstream, need('toolchain', 'toolchain'));
      }

      // The package contains verified plugin entrypoints. The portable launcher seeds these into
      // writable app data without overwriting plugins a user already installed or updated. The
      // Z-Library one is rebuilt from the verified bytes first, so a plugin fix ships as a reviewed
      // change rather than at install time (see packaging/mods/zlibrary-plugin.mjs).
      //
      // The result has to land in `state.app.openPlugins`: assemble refuses to build a bundle without
      // it, and it is also what the release manifest and the notices are generated from.
      state.app.openPlugins = installOpenPlugins(ctx.paths.app, rebuildOpenPlugins(pluginSource));
      const stats = directoryStats(ctx.paths.app);
      state.app.files = stats.files;
      state.app.bytes = stats.bytes;
      state.app.longestPath = stats.longestPath.split(path.sep).join('/');
      writeJson(path.join(ctx.paths.app, '.portable-app.json'), {
        ...state.app,
        npmPackages: undefined,
        packageCount: state.app.npmPackages.length,
      });
      fs.writeFileSync(marker, fingerprint);
    },
    runtime: async () => {
      if (!IS_WIN) {
        log('runtime: skipped (the Windows runtime can only be assembled on Windows)');
        return;
      }
      const marker = path.join(ctx.paths.runtime, '.complete');
      if (!options.force && fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === fingerprint && state.runtime) {
        log('runtime: restored from cache, not rebuilding');
        return;
      }
      state.runtime = await buildRuntime(ctx, need('toolchain', 'toolchain'));
      fs.writeFileSync(marker, fingerprint);
    },
    assemble: async () => {
      state.bundle = await assembleBundle(ctx, state);
    },
    verify: async () => {
      state.verification = await verifyBundle(ctx, need('bundle', 'assemble'));
    },
    package: async () => {
      state.package = await packageBundle(ctx, need('bundle', 'assemble'));
    },
    smoke: async () => {
      const bundle = need('bundle', 'assemble');
      const resultFile = path.join(ctx.paths.work, 'smoke-result.json');
      fs.rmSync(resultFile, { force: true });
      const args = [path.join(PACKAGING, 'smoke', 'smoke-test.mjs'), '--work', ctx.paths.smoke, '--result', resultFile, '--upstream', ctx.paths.upstream];
      if (state.package?.zip && fs.existsSync(state.package.zip)) args.push('--zip', state.package.zip);
      else args.push('--bundle', bundle.dir);
      const run = await sh(process.execPath, args, { logName: 'smoke', allowFail: true, timeoutMs: 40 * 60 * 1000 });
      state.smoke = fs.existsSync(resultFile) ? readJson(resultFile) : { ok: false, checks: [], error: 'the smoke test produced no result file' };
      if (run.code !== 0 || !state.smoke.ok) throw new Error(`Smoke test failed (${state.smoke.error ?? `exit code ${run.code}`})`);
    },
  };

  let failure = null;
  for (const name of stages) {
    const started = Date.now();
    log(`===== stage: ${name} =====`);
    if (process.env.GITHUB_ACTIONS) console.log(`::group::stage ${name}`);
    try {
      await implementations[name]();
      state.stages[name] = { ok: true, seconds: Math.round((Date.now() - started) / 1000) };
      report.stages.push({ name, ok: true, seconds: state.stages[name].seconds });
      log(`===== stage ${name}: ok (${state.stages[name].seconds} s) =====`);
    } catch (error) {
      state.stages[name] = { ok: false, seconds: Math.round((Date.now() - started) / 1000), error: String(error?.message ?? error) };
      report.stages.push({ name, ok: false, seconds: state.stages[name].seconds, error: String(error?.stack ?? error) });
      log(`===== stage ${name}: FAILED =====\n${error?.stack ?? error}`);
      failure = { stage: name, error };
    } finally {
      if (process.env.GITHUB_ACTIONS) console.log('::endgroup::');
      save();
    }
    if (failure) break;
  }

  report.ok = !failure;
  report.finishedAt = new Date().toISOString();
  report.state = state;
  writeJson(ctx.paths.report, report);
  await writeReport(ctx, report);
  if (failure) {
    if (process.env.GITHUB_ACTIONS) console.log(`::error::Stage ${failure.stage} failed: ${String(failure.error?.message ?? failure.error).split('\n')[0]}`);
    process.exit(1);
  }
  log('All requested stages finished.');
  process.exit(0);
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exit(1);
});
