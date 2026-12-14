import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_VERSION, rebuildZlibraryPlugin } from '../mods/zlibrary-plugin.mjs';
import { log, mkdirp, rmrf, sh, writeJson } from './util.mjs';

const TYPE_SLUG = /^[a-z0-9][a-z0-9-]{0,29}$/;
/** What the notices file says about the one plugin this build rewrites (see ../mods/zlibrary-plugin.mjs). */
const REBUILT_NOTICE = 'mobile source header and same-origin redirect handling (this package only)';
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const COMMIT = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;

const git = (args, options = {}) => sh('git', args, { logName: 'plugins', ...options });

function repoSlugFromUrl(url) {
  const match = /^(?:https?:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(String(url ?? ''));
  if (!match) throw new Error(`Cannot derive a GitHub repository from openPlugins.repo: ${url}`);
  return match[1];
}

function property(source, name, kind = 'string') {
  const start = source.indexOf('export default');
  if (start < 0) throw new Error('plugin has no default export');
  const declaration = source.slice(start);
  const match = kind === 'number'
    ? new RegExp(`\\b${name}\\s*:\\s*(\\d+)`).exec(declaration)
    : new RegExp(`\\b${name}\\s*:\\s*(['"])([^\\r\\n]*?)\\1`).exec(declaration);
  return match ? (kind === 'number' ? Number(match[1]) : match[2]) : null;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function verifyPluginSignature(source, signature, publicKey) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return verify(null, source, key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

function validateSourceUrl(value, repoSlug, type) {
  try {
    const url = new URL(value);
    const parts = url.pathname.split('/').filter(Boolean);
    const slug = repoSlug.split('/');
    return url.protocol === 'https:' && url.hostname === 'raw.githubusercontent.com' && !url.search && !url.hash &&
      parts.length === 6 && parts[0].toLowerCase() === slug[0].toLowerCase() &&
      parts[1].toLowerCase() === slug[1].toLowerCase() && COMMIT.test(parts[2]) &&
      parts[3] === 'indexers' && parts[4] === type && parts[5] === 'index.mjs';
  } catch {
    return false;
  }
}

function validateManifest({ manifest, plugin, source, repoSlug }) {
  if (manifest?.schemaVersion !== 1 || manifest.type !== plugin.type || manifest.version !== plugin.version) {
    throw new Error(`${plugin.type}: signed update manifest does not match its pinned type/version`);
  }
  if (manifest.sha256 !== plugin.sha256 || sha256(source) !== plugin.sha256) {
    throw new Error(`${plugin.type}: plugin bytes do not match the pinned and signed SHA-256`);
  }
  if (!validateSourceUrl(manifest.sourceUrl, repoSlug, plugin.type)) {
    throw new Error(`${plugin.type}: signed source URL is not a pinned plugin-repository file`);
  }
  if (!verifyPluginSignature(source, manifest.signature, plugin.publicKey)) {
    throw new Error(`${plugin.type}: Ed25519 signature in the update manifest is invalid`);
  }
}

function pluginApiVersion(upstreamDir) {
  const contractFile = path.join(upstreamDir, 'server', 'src', 'modules', 'book-request', 'indexers', 'plugins', 'plugin-shape.ts');
  const contract = fs.readFileSync(contractFile, 'utf8');
  const value = Number(/export const PLUGIN_API_VERSION\s*=\s*(\d+)/.exec(contract)?.[1]);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`could not determine the upstream indexer plugin API version from ${contractFile}`);
  }
  return value;
}

/** Each publisher has its own commit, licence and signing key. Plugin slugs are global. */
export async function fetchOpenPlugins(ctx) {
  const spec = ctx.sources.openPlugins;
  const apiVersion = pluginApiVersion(ctx.paths.upstream);
  const seen = new Set();
  const primary = await fetchPublisher(spec, ctx.paths.openPlugins, apiVersion, seen);
  const additional = [];
  for (const publisher of spec.additional ?? []) {
    const directory = `${ctx.paths.openPlugins}-${additional.length + 1}`;
    additional.push(await fetchPublisher(publisher, directory, apiVersion, seen));
  }
  return { ...primary, additional };
}

async function fetchPublisher(spec, directory, apiVersion, seen) {
  if (!spec || typeof spec.repo !== 'string' || !COMMIT.test(spec.commit ?? '')) {
    throw new Error('sources.json must pin openPlugins.repo and a full openPlugins.commit');
  }
  if (!Array.isArray(spec.plugins) || spec.plugins.length === 0) {
    throw new Error('sources.json has no open indexer plugins to bundle');
  }
  if (spec.license !== 'MIT' || !SHA256.test(spec.licenseSha256 ?? '')) {
    throw new Error('sources.json must pin the open plugin repository MIT licence and its SHA-256');
  }

  const repoSlug = repoSlugFromUrl(spec.repo);
  const repository = `https://github.com/${repoSlug}`;
  rmrf(directory);
  await git([
    '-c', 'core.autocrlf=false',
    '-c', 'core.longpaths=true',
    '-c', 'advice.detachedHead=false',
    'clone', '--no-checkout', spec.repo, directory,
  ]);
  // `git -c` on clone does not persist in the cloned repository, so apply
  // autocrlf=false to the checkout too. The pinned hashes cover the upstream
  // file bytes, including LICENSE line endings.
  await git(['-c', 'core.autocrlf=false', '-C', directory, 'checkout', '--quiet', '--detach', spec.commit]);
  const commit = (await git(['-C', directory, 'rev-parse', 'HEAD'], { quiet: true })).output.trim();
  if (commit !== spec.commit) throw new Error(`open plugin commit resolved to ${commit}, expected ${spec.commit}`);

  const licenseFile = path.join(directory, 'LICENSE');
  const licenseStat = fs.existsSync(licenseFile) ? fs.lstatSync(licenseFile) : null;
  if (!licenseStat?.isFile() || licenseStat.isSymbolicLink()) throw new Error('open plugin repository has no regular LICENSE file');
  const licenseSha256 = sha256(fs.readFileSync(licenseFile));
  if (spec.licenseSha256 && licenseSha256 !== spec.licenseSha256) {
    throw new Error(`open plugin LICENSE checksum mismatch: expected ${spec.licenseSha256}, got ${licenseSha256}`);
  }

  const noticesFile = path.join(directory, 'THIRD_PARTY_NOTICES.md');
  if (spec.noticesSha256 || fs.existsSync(noticesFile)) {
    if (!SHA256.test(spec.noticesSha256 ?? '') || !fs.lstatSync(noticesFile).isFile() ||
        sha256(fs.readFileSync(noticesFile)) !== spec.noticesSha256) {
      throw new Error(`${repoSlug}: missing or mismatched third-party notices pin`);
    }
  }
  const plugins = [];
  for (const pin of spec.plugins) {
    const type = String(pin?.type ?? '');
    const file = String(pin?.file ?? '');
    if (!TYPE_SLUG.test(type) || file !== `indexers/${type}/index.mjs` || seen.has(type)) {
      throw new Error(`invalid or duplicate open plugin pin: ${JSON.stringify(pin)}`);
    }
    if (!SEMVER.test(pin.version ?? '') || !SHA256.test(pin.sha256 ?? '')) {
      throw new Error(`${type}: sources.json must pin a valid semantic version and SHA-256`);
    }
    seen.add(type);

    const sourcePath = path.join(directory, ...file.split('/'));
    const manifestPath = path.join(directory, 'updates', `${type}.json`);
    const sourceStat = fs.existsSync(sourcePath) ? fs.lstatSync(sourcePath) : null;
    const manifestStat = fs.existsSync(manifestPath) ? fs.lstatSync(manifestPath) : null;
    if (!sourceStat?.isFile() || sourceStat.isSymbolicLink() || !manifestStat?.isFile() || manifestStat.isSymbolicLink()) {
      throw new Error(`${type}: source or signed update manifest is missing or is not a regular file`);
    }

    const source = fs.readFileSync(sourcePath);
    const sourceText = source.toString('utf8');
    const declared = {
      apiVersion: property(sourceText, 'apiVersion', 'number'),
      type: property(sourceText, 'type'),
      label: property(sourceText, 'label'),
      version: property(sourceText, 'version'),
      manifestUrl: property(sourceText, 'manifestUrl'),
      publicKey: property(sourceText, 'ed25519PublicKey'),
    };
    if (declared.apiVersion !== apiVersion) {
      throw new Error(`${type}: plugin API ${declared.apiVersion} is incompatible with BookOrbit plugin API ${apiVersion}`);
    }
    if (declared.type !== type || declared.version !== pin.version || sha256(source) !== pin.sha256) {
      throw new Error(`${type}: source does not match the pinned type, version, and SHA-256`);
    }
    if (typeof declared.label !== 'string' || declared.label.trim() === '') {
      throw new Error(`${type}: plugin has no label`);
    }
    if (declared.manifestUrl !== `https://raw.githubusercontent.com/${repoSlug}/main/updates/${type}.json`) {
      throw new Error(`${type}: update manifest URL does not point to the pinned plugin publisher`);
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(declared.publicKey ?? '')) {
      throw new Error(`${type}: embedded Ed25519 update public key is invalid`);
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const plugin = { type, version: pin.version, file, sha256: pin.sha256, publicKey: declared.publicKey };
    validateManifest({ manifest, plugin, source, repoSlug });

    plugins.push({ type, label: declared.label, version: pin.version, file, sha256: pin.sha256 });
    log(`verified signed open indexer plugin ${type} ${pin.version} (${pin.sha256.slice(0, 12)}...)`);
  }

  return { repository, commit, apiVersion, directory, licenseFile, licenseSha256, noticesSha256: spec.noticesSha256, plugins };
}

/**
 * Applies the one plugin fix this build owns, to the verified bytes on disk.
 *
 * The Z-Library plugin's own connection test cannot pass against a live domain: the site refuses
 * `/eapi/book/search` without the header its mobile apps send, and answers a same-origin redirect
 * the plugin declines to follow by design. Both are fixed in `packaging/mods/zlibrary-plugin.mjs`,
 * which checks the pinned SHA-256 before rewriting anything, so a silent upstream change stops the
 * build instead of shipping a plugin that fails on the operator's first search.
 */
export function rebuildOpenPlugins(source) {
  const groups = [source, ...(source.additional ?? [])];
  groups.forEach((group, index) => {
    const pinned = group.plugins.find((plugin) => plugin.type === 'zlibrary');
    if (!pinned) return;
    const directory = index === 0 ? source.directory : `${source.directory}-${index}`;
    const file = path.join(directory, ...pinned.file.split('/'));
    const rebuilt = rebuildZlibraryPlugin(fs.readFileSync(file, 'utf8'), pinned.sha256);
    fs.writeFileSync(file, rebuilt, 'utf8');
    // `installOpenPlugins` writes the manifest the launcher seeds from, so the new bytes and the
    // version travel on the same entry rather than in a second list.
    pinned.sha256 = sha256(Buffer.from(rebuilt, 'utf8'));
    pinned.version = PLUGIN_VERSION;
    // Carried into the notices file: MIT requires a modified copy to say that it is one.
    pinned.rebuilt = REBUILT_NOTICE;
    log(`rebuilt open indexer plugin zlibrary ${PLUGIN_VERSION} (${pinned.sha256.slice(0, 12)}...)`);
  });
  return source;
}

/** Copy verified plugins into the application bundle; the launcher seeds them into writable app data. */
export function installOpenPlugins(appDir, source) {
  const destination = path.join(appDir, 'portable-plugins');
  rmrf(destination);
  mkdirp(destination);
  fs.copyFileSync(source.licenseFile, path.join(destination, 'LICENSE'));

  // Keep the flat v1 manifest so older launchers seed and preserve plugins by slug as before.
  // Record the exact source for each group, not just the first repository's commit.
  const publishers = [];
  // `manifest.json` has its own schema — the launcher validates the five fields below and rejects
  // anything else — while the metadata build-info.json records carries one extra fact, `rebuilt`,
  // for the notices file. They are written from the same loop so they cannot drift, and
  // verifyBundle() compares the manifest against this projection, not the whole entry.
  const manifestPlugins = [];
  const metadataPlugins = [];
  for (const group of [source, ...(source.additional ?? [])]) {
    const { repository, commit } = group;
    const name = repoSlugFromUrl(repository).split('/')[1];
    const files = [];
    const copyNotice = (original, file, expected) => {
      const target = path.join(destination, 'licenses', file);
      mkdirp(path.dirname(target));
      fs.copyFileSync(path.join(group.directory, original), target, fs.constants.COPYFILE_EXCL);
      files.push({ file, sha256: expected });
    };
    if (group !== source) copyNotice('LICENSE', `${name}-MIT.txt`, group.licenseSha256);
    if (group.noticesSha256) copyNotice('THIRD_PARTY_NOTICES.md', `${name}-NOTICES.md`, group.noticesSha256);
    publishers.push({ repository, commit, types: group.plugins.map(({ type }) => type), files });
    for (const plugin of group.plugins) {
      const sourceFile = path.join(group.directory, ...plugin.file.split('/'));
      const targetFile = path.join(destination, ...plugin.file.split('/'));
      mkdirp(path.dirname(targetFile));
      fs.copyFileSync(sourceFile, targetFile, fs.constants.COPYFILE_EXCL);
      const { rebuilt, ...entry } = plugin;
      manifestPlugins.push(entry);
      metadataPlugins.push(rebuilt ? { ...entry, rebuilt } : entry);
    }
  }

  const manifest = {
    schemaVersion: 1,
    repository: source.repository,
    commit: source.commit,
    apiVersion: source.apiVersion,
    publishers,
    plugins: manifestPlugins,
  };
  writeJson(path.join(destination, 'manifest.json'), manifest);
  return {
    repository: source.repository,
    commit: source.commit,
    apiVersion: source.apiVersion,
    license: 'MIT',
    licenseFile: 'licenses/bookorbit-open-plugins-MIT.txt',
    licenseSha256: source.licenseSha256,
    publishers,
    plugins: metadataPlugins,
  };
}
