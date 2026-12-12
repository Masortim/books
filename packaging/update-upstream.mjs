#!/usr/bin/env node
// Pins stable Prowlarr, its latest compatible .NET runtimes and the requested BookOrbit release;
// verifies immediately that every portable modification in packaging/mods/ applies without
// collisions.
//
//   node packaging/update-upstream.mjs                 update to latest upstream release
//   node packaging/update-upstream.mjs --tag v3.8.0    update to a specific tag
//   node packaging/update-upstream.mjs --check         only report whether a newer release exists
//   node packaging/update-upstream.mjs --prowlarr-only  refresh Prowlarr and .NET before a release
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { latestProwlarrPins } from './lib/prowlarr-sources.mjs';
import { log, mkdirp, readJson, rmrf, sh, warn, writeJson } from './lib/util.mjs';
import { applyPortableMods, verifyPortableMods } from './mods/index.mjs';

const PACKAGING = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(PACKAGING, '..');
const SOURCES_FILE = path.join(PACKAGING, 'sources.json');

function parseArgs(argv) {
  const opts = { tag: null, check: false, prowlarrOnly: false, force: false, work: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tag') opts.tag = argv[++i];
    else if (arg === '--prowlarr-only') opts.prowlarrOnly = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--work') opts.work = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node packaging/update-upstream.mjs [--tag vX.Y.Z | --prowlarr-only] [--check] [--force]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function fetchText(url, headers = {}) {
  const reqHeaders = {
    'User-Agent': 'bookorbit-portable-updater',
    ...headers,
  };
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token && /^https:\/\/api\.github\.com\//i.test(url)) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(url, {
    redirect: 'follow',
    headers: reqHeaders,
    signal: AbortSignal.timeout(30000),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}: ${body.slice(0, 240)}`);
  }
  return body;
}

async function fetchJson(url, headers = {}) {
  return JSON.parse(await fetchText(url, { Accept: 'application/json', ...headers }));
}

function repoSlugFromGitUrl(repoUrl) {
  const match = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i.exec(repoUrl);
  if (!match) throw new Error(`Cannot derive GitHub owner/repo from ${repoUrl}`);
  return match[1];
}

async function resolveLatestReleaseTag(repoSlug, repoUrl) {
  try {
    const data = await fetchJson(`https://api.github.com/repos/${repoSlug}/releases/latest`, {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    });
    const tag = String(data?.tag_name ?? '').trim();
    if (tag) return tag;
  } catch (error) {
    warn(`GitHub releases API lookup failed (${error?.message ?? error}); falling back to git ls-remote --tags`);
  }
  const out = (await sh('git', ['ls-remote', '--tags', '--refs', repoUrl], { quiet: true })).output;
  const semverTags = [];
  for (const line of out.split(/\r?\n/)) {
    const ref = line.trim().split(/\s+/)[1] ?? '';
    const match = /^refs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/.exec(ref);
    if (match) semverTags.push({ tag: match[1], parts: [Number(match[2]), Number(match[3]), Number(match[4])] });
  }
  semverTags.sort((a, b) => b.parts[0] - a.parts[0] || b.parts[1] - a.parts[1] || b.parts[2] - a.parts[2]);
  if (semverTags.length === 0) throw new Error(`No semver release tags found in ${repoUrl}`);
  return semverTags[0].tag;
}

async function resolveTagCommit(repoUrl, tag) {
  const out = (await sh('git', ['ls-remote', '--tags', repoUrl, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { quiet: true })).output;
  let direct = null;
  let peeled = null;
  for (const line of out.split(/\r?\n/)) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!sha || !ref) continue;
    if (ref === `refs/tags/${tag}^{}`) peeled = sha;
    else if (ref === `refs/tags/${tag}`) direct = sha;
  }
  const commit = peeled || direct;
  if (!commit) throw new Error(`Tag ${tag} was not found in ${repoUrl}`);
  return commit;
}

function writeGithubOutputs(pairs) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const lines = Object.entries(pairs).map(([k, v]) => `${k}=${String(v ?? '')}`);
  fs.appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
}

async function syncPnpmIfChanged(sources, checkoutDir) {
  const pkg = readJson(path.join(checkoutDir, 'package.json'));
  const wanted = String(pkg.packageManager ?? '').replace(/^pnpm@/, '').split('+')[0].trim();
  if (!wanted || wanted === sources.pnpm?.version) return false;

  log(`upstream updated pnpm: ${sources.pnpm?.version} -> ${wanted}; fetching metadata from registry.npmjs.org`);
  const meta = await fetchJson(`https://registry.npmjs.org/pnpm/${encodeURIComponent(wanted)}`);
  const tarball = meta?.dist?.tarball;
  const integrity = meta?.dist?.integrity;
  if (!tarball || !integrity) {
    throw new Error(`npm registry entry for pnpm@${wanted} is missing dist.tarball or dist.integrity`);
  }
  sources.pnpm = { version: wanted, url: tarball, integrity };
  return true;
}

async function syncNodeIfChanged(sources, checkoutDir) {
  const dockerfile = path.join(checkoutDir, 'Dockerfile');
  if (!fs.existsSync(dockerfile)) return false;
  const text = fs.readFileSync(dockerfile, 'utf8');
  const match = /ARG\s+NODE_IMAGE=node:(\d+\.\d+\.\d+)/.exec(text);
  const wanted = match?.[1];
  if (!wanted || wanted === sources.node?.version) return false;

  log(`upstream updated Node.js: ${sources.node?.version} -> ${wanted}; fetching checksum from nodejs.org`);
  try {
    const shasums = await fetchText(`https://nodejs.org/dist/v${wanted}/SHASUMS256.txt`);
    const line = shasums
      .split(/\r?\n/)
      .find((entry) => entry.trim().endsWith('  win-x64/node.exe') || entry.trim().endsWith(' *win-x64/node.exe'));
    if (!line) throw new Error(`win-x64/node.exe not listed in SHASUMS256.txt for Node v${wanted}`);
    const sha256 = line.trim().split(/\s+/)[0];
    sources.node = {
      version: wanted,
      url: `https://nodejs.org/dist/v${wanted}/win-x64/node.exe`,
      sha256,
      licenseUrl: `https://raw.githubusercontent.com/nodejs/node/v${wanted}/LICENSE`,
    };
    return true;
  } catch (error) {
    warn(`could not fetch Node v${wanted} checksum automatically (${error?.message ?? error}); keeping Node v${sources.node.version}`);
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sources = readJson(SOURCES_FILE);
  const { tag: currentTag, commit: currentCommit, repo } = sources.upstream;
  const targetTag = opts.prowlarrOnly ? currentTag : opts.tag || await resolveLatestReleaseTag(repoSlugFromGitUrl(repo), repo);
  const targetCommit = opts.prowlarrOnly ? currentCommit : await resolveTagCommit(repo, targetTag);
  const bookOrbitChanged = targetTag !== currentTag || targetCommit !== currentCommit;
  const pins = await latestProwlarrPins(fetchText);
  const runtimeChanged = !isDeepStrictEqual(pins, { prowlarr: sources.prowlarr, dotnet: sources.dotnet });
  for (const [name, pin] of Object.entries(pins)) {
    if (sources[name]?.version === pin.version && !isDeepStrictEqual(sources[name], pin)) {
      throw new Error(`The published ${name} ${pin.version} inputs changed without a version bump. Review the pins before rebuilding.`);
    }
  }
  const updateAvailable = bookOrbitChanged || runtimeChanged;
  const versions = { prowlarr: pins.prowlarr.version, dotnet: pins.dotnet.version };

  writeGithubOutputs({
    update_available: updateAvailable ? 'true' : 'false',
    previous_tag: currentTag,
    latest_tag: targetTag,
    latest_commit: targetCommit,
    ...versions,
  });

  if (opts.check) {
    console.log(JSON.stringify({ updateAvailable, currentTag, currentCommit, latestTag: targetTag, latestCommit: targetCommit, ...versions }, null, 2));
    return;
  }

  log(`Prowlarr ${versions.prowlarr}, .NET + ASP.NET Core ${versions.dotnet} (${runtimeChanged ? 'new pins' : 'already pinned'})`);
  Object.assign(sources, pins);
  if (opts.prowlarrOnly || (!bookOrbitChanged && !opts.force)) {
    if (runtimeChanged) writeJson(SOURCES_FILE, sources);
    writeGithubOutputs({ updated: runtimeChanged });
    return;
  }

  const scratchBase = opts.work ? mkdirp(path.resolve(opts.work)) : fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-upstream-sync-'));
  const checkoutDir = opts.work ? path.join(scratchBase, 'upstream-sync') : path.join(scratchBase, 'upstream');
  try {
    rmrf(checkoutDir);
    log(`cloning ${sources.upstream.repo} ${targetTag} to verify portable modifications`);
    await sh('git', [
      '-c', 'core.autocrlf=false',
      '-c', 'core.longpaths=true',
      '-c', 'advice.detachedHead=false',
      'clone', '--depth', '1', '--branch', targetTag, sources.upstream.repo, checkoutDir,
    ]);
    const clonedHead = (await sh('git', ['-C', checkoutDir, 'rev-parse', 'HEAD'], { quiet: true })).output.trim();
    if (clonedHead !== targetCommit) {
      throw new Error(`Cloned ${targetTag} at ${clonedHead}, expected ${targetCommit}`);
    }

    await syncPnpmIfChanged(sources, checkoutDir);
    await syncNodeIfChanged(sources, checkoutDir);

    const appliedMods = applyPortableMods(checkoutDir);
    verifyPortableMods(checkoutDir);
    log(`verified ${appliedMods.length} portable mod(s) cleanly on ${targetTag} (${appliedMods.map((m) => m.id).join(', ')})`);

    sources.upstream = {
      repo: sources.upstream.repo,
      tag: targetTag,
      commit: targetCommit,
    };
    writeJson(SOURCES_FILE, sources);
    log(`updated packaging/sources.json: ${currentTag} (${currentCommit.slice(0, 12)}) -> ${targetTag} (${targetCommit.slice(0, 12)})`);
    writeGithubOutputs({ updated: 'true' });
  } finally {
    if (!opts.work) rmrf(scratchBase);
  }
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exit(1);
});
