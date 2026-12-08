import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { assembleBundle, verifyBundle } from '../lib/bundle.mjs';
import { fetchOpenPlugins, installOpenPlugins } from '../lib/plugins.mjs';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, ...options });
  assert.equal(result.status, 0, `${command} ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
  return String(result.stdout ?? '').trim();
}

async function withGitUrlRewrites(repositories, action) {
  const saved = new Map(Object.entries(process.env).filter(([name]) => name === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)));
  for (const name of saved.keys()) delete process.env[name];
  process.env.GIT_CONFIG_COUNT = String(repositories.length);
  repositories.forEach(({ slug, directory }, index) => {
    process.env[`GIT_CONFIG_KEY_${index}`] = `url.${pathToFileURL(directory).href.replace(/\/$/, '')}/.insteadOf`;
    process.env[`GIT_CONFIG_VALUE_${index}`] = `https://github.com/${slug}.git`;
  });
  try {
    return await action();
  } finally {
    for (const name of Object.keys(process.env)) {
      if (name === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)) delete process.env[name];
    }
    for (const [name, value] of saved) process.env[name] = value;
  }
}

function createRepository(root, slug, { privateKey, publicKey, invalidSignature = false }) {
  const directory = path.join(root, slug.split('/').at(-1));
  fs.mkdirSync(directory, { recursive: true });
  run('git', ['init', '--quiet'], { cwd: directory });
  run('git', ['config', 'user.name', 'BookOrbit plugin test'], { cwd: directory });
  run('git', ['config', 'user.email', 'plugins@example.invalid'], { cwd: directory });

  const type = 'fixture-indexer';
  const version = '1.0.0';
  const manifestUrl = `https://raw.githubusercontent.com/${slug}/main/updates/${type}.json`;
  const source = `export default {\n  apiVersion: 1,\n  version: '${version}',\n  update: { manifestUrl: '${manifestUrl}', ed25519PublicKey: '${publicKey}' },\n  type: '${type}',\n  label: 'Fixture Indexer',\n  requiresCredential: false,\n  credentialKind: null,\n  mediaKinds: ['ebook'],\n  usesCategories: false,\n  seedsBack: false,\n};\n`;
  const sourceBytes = Buffer.from(source);
  const sourceHash = sha256(sourceBytes);
  const updatesDir = path.join(directory, 'updates');
  const pluginDir = path.join(directory, 'indexers', type);
  fs.mkdirSync(updatesDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'index.mjs'), sourceBytes);
  fs.writeFileSync(path.join(directory, 'LICENSE'), 'MIT License\nCopyright (c) Open Plugin Test\n');
  const signature = invalidSignature
    ? Buffer.alloc(64, 0).toString('base64')
    : crypto.sign(null, sourceBytes, privateKey).toString('base64');
  const manifest = {
    schemaVersion: 1,
    type,
    version,
    sourceUrl: `https://raw.githubusercontent.com/${slug}/1111111111111111111111111111111111111111/indexers/${type}/index.mjs`,
    sha256: sourceHash,
    signature,
  };
  fs.writeFileSync(path.join(updatesDir, `${type}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  run('git', ['add', '.'], { cwd: directory });
  run('git', ['commit', '--quiet', '-m', 'add signed indexer plugin'], { cwd: directory });
  const commit = run('git', ['rev-parse', 'HEAD'], { cwd: directory });
  return {
    directory,
    slug,
    commit,
    type,
    version,
    source,
    sourceHash,
    licenseSha256: sha256(fs.readFileSync(path.join(directory, 'LICENSE'))),
  };
}

function makeContext(root, upstreamDir, fixture, checkoutDir) {
  return {
    sources: {
      openPlugins: {
        repo: `https://github.com/${fixture.slug}.git`,
        commit: fixture.commit,
        license: 'MIT',
        licenseSha256: fixture.licenseSha256,
        plugins: [{ type: fixture.type, version: fixture.version, file: `indexers/${fixture.type}/index.mjs`, sha256: fixture.sourceHash }],
      },
    },
    paths: { upstream: upstreamDir, openPlugins: checkoutDir },
  };
}

test('open plugins: pin the source, verify its API version and Ed25519 update signature, and package the licence', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-open-plugin-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const upstreamDir = path.join(root, 'upstream');
  const contract = path.join(upstreamDir, 'server', 'src', 'modules', 'book-request', 'indexers', 'plugins', 'plugin-shape.ts');
  fs.mkdirSync(path.dirname(contract), { recursive: true });
  fs.writeFileSync(contract, 'export const PLUGIN_API_VERSION = 1;\n');

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const publicJwk = publicKey.export({ format: 'jwk' });
  const valid = createRepository(root, 'orbit-plugins/bookorbit-open-plugins-valid-test', { privateKey, publicKey: publicJwk.x });
  const invalid = createRepository(root, 'orbit-plugins/bookorbit-open-plugins-invalid-test', { privateKey, publicKey: publicJwk.x, invalidSignature: true });

  await withGitUrlRewrites([
    { slug: valid.slug, directory: valid.directory },
    { slug: invalid.slug, directory: invalid.directory },
  ], async () => {
    const ctx = makeContext(root, upstreamDir, valid, path.join(root, 'valid-checkout'));
    const source = await fetchOpenPlugins(ctx);
    assert.equal(source.commit, valid.commit);
    assert.equal(source.apiVersion, 1);
    assert.equal(source.plugins.length, 1);
    assert.deepEqual(source.plugins[0], {
      type: 'fixture-indexer',
      label: 'Fixture Indexer',
      version: '1.0.0',
      file: 'indexers/fixture-indexer/index.mjs',
      sha256: valid.sourceHash,
    });

    const appDir = path.join(root, 'app');
    const metadata = installOpenPlugins(appDir, source);
    assert.equal(metadata.license, 'MIT');
    assert.equal(metadata.licenseSha256, valid.licenseSha256);
    assert.equal(fs.readFileSync(path.join(appDir, 'portable-plugins', 'indexers', 'fixture-indexer', 'index.mjs'), 'utf8'), valid.source);
    assert.equal(fs.readFileSync(path.join(appDir, 'portable-plugins', 'LICENSE'), 'utf8'), 'MIT License\nCopyright (c) Open Plugin Test\n');
    const bundled = JSON.parse(fs.readFileSync(path.join(appDir, 'portable-plugins', 'manifest.json'), 'utf8'));
    assert.equal(bundled.plugins[0].sha256, valid.sourceHash);

    const invalidCtx = makeContext(root, upstreamDir, { ...invalid, licenseSha256: invalid.licenseSha256 }, path.join(root, 'invalid-checkout'));
    await assert.rejects(fetchOpenPlugins(invalidCtx), /Ed25519 signature in the update manifest is invalid/);
  });
});

test('bundle: includes pinned plugins, their licence and notices, and verifies their bytes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-plugin-bundle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDir = path.join(root, 'app');
  const pluginType = 'fixture-indexer';
  const pluginFile = `indexers/${pluginType}/index.mjs`;
  const pluginSource = 'export default { apiVersion: 1, type: "fixture-indexer" };\n';
  const pluginHash = sha256(pluginSource);
  const license = 'MIT License\nCopyright (c) BookOrbit plugin fixture\n';
  const licenseHash = sha256(license);
  const plugin = { type: pluginType, label: 'Fixture Indexer', version: '1.0.0', file: pluginFile, sha256: pluginHash };
  const openPlugins = {
    repository: 'https://github.com/orbit-plugins/bookorbit-open-plugins',
    commit: 'a'.repeat(40),
    apiVersion: 1,
    license: 'MIT',
    licenseFile: 'licenses/bookorbit-open-plugins-MIT.txt',
    licenseSha256: licenseHash,
    plugins: [plugin],
  };
  fs.mkdirSync(path.join(appDir, 'dist', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'locales'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'portable-plugins'), { recursive: true });
  const sourcePath = path.join(appDir, 'portable-plugins', ...pluginFile.split('/'));
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, pluginSource);
  fs.writeFileSync(path.join(appDir, 'portable-plugins', 'LICENSE'), license);
  fs.writeFileSync(path.join(appDir, 'portable-plugins', 'manifest.json'), `${JSON.stringify({
    schemaVersion: 1,
    repository: openPlugins.repository,
    commit: openPlugins.commit,
    apiVersion: openPlugins.apiVersion,
    plugins: [plugin],
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(appDir, 'dist', 'main.js'), '// server\n');
  fs.writeFileSync(path.join(appDir, 'dist', 'scripts', 'migrate.js'), '// migrations\n');
  fs.writeFileSync(path.join(appDir, 'public', 'index.html'), '<html></html>');
  for (const name of ['LICENSE', 'NOTICE', 'ADDITIONAL_TERMS.md']) fs.writeFileSync(path.join(appDir, name), `${name}\n`);
  fs.writeFileSync(path.join(appDir, '.complete'), 'test-fingerprint\n');

  const ctx = {
    packaging: path.resolve('packaging'),
    paths: {
      app: appDir,
      runtime: path.join(root, 'runtime'),
      stage: path.join(root, 'stage'),
      work: root,
    },
  };
  const state = {
    upstream: {
      repo: 'https://github.com/bookorbit/bookorbit.git',
      tag: 'v3.12.0',
      commit: 'b'.repeat(40),
      mods: [],
      patches: [],
    },
    app: { npmPackages: [], openPlugins },
    revision: 'v3.12.0-portable.test',
  };
  const bundle = await assembleBundle(ctx, state);
  const verification = await verifyBundle(ctx, bundle);
  assert.equal(verification.ok, true, verification.problems.join('\n'));
  assert.equal(fs.readFileSync(path.join(bundle.dir, 'app', 'portable-plugins', ...pluginFile.split('/')), 'utf8'), pluginSource);
  assert.equal(fs.readFileSync(path.join(bundle.dir, 'licenses', 'bookorbit-open-plugins-MIT.txt'), 'utf8'), license);
  const buildInfo = JSON.parse(fs.readFileSync(path.join(bundle.dir, 'build-info.json'), 'utf8'));
  assert.equal(buildInfo.openPlugins.plugins[0].sha256, pluginHash);
  const notices = fs.readFileSync(path.join(bundle.dir, 'THIRD-PARTY-NOTICES.txt'), 'utf8');
  assert.match(notices, /Fixture Indexer/);
  assert.match(notices, /bookorbit-open-plugins-MIT\.txt/);
});
