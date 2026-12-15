import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { verifyBundle } from '../lib/bundle.mjs';
import { renderNotices } from '../lib/docs.mjs';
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
  process.env.GIT_CONFIG_COUNT = String(repositories.length + 1);
  repositories.forEach(({ slug, directory }, index) => {
    process.env[`GIT_CONFIG_KEY_${index}`] = `url.${pathToFileURL(directory).href.replace(/\/$/, '')}/.insteadOf`;
    process.env[`GIT_CONFIG_VALUE_${index}`] = `https://github.com/${slug}.git`;
  });
  // Reproduce Windows' common global setting even when this suite runs on Linux.
  process.env[`GIT_CONFIG_KEY_${repositories.length}`] = 'core.autocrlf';
  process.env[`GIT_CONFIG_VALUE_${repositories.length}`] = 'true';
  try {
    return await action();
  } finally {
    for (const name of Object.keys(process.env)) {
      if (name === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)) delete process.env[name];
    }
    for (const [name, value] of saved) process.env[name] = value;
  }
}

function createRepository(root, slug, { privateKey, publicKey, invalidSignature = false, type = 'fixture-indexer', label = 'Fixture Indexer', notices }) {
  const directory = path.join(root, slug.split('/').at(-1));
  fs.mkdirSync(directory, { recursive: true });
  run('git', ['init', '--quiet'], { cwd: directory });
  run('git', ['config', 'user.name', 'BookOrbit plugin test'], { cwd: directory });
  run('git', ['config', 'user.email', 'plugins@example.invalid'], { cwd: directory });

  const version = '1.0.0';
  const manifestUrl = `https://raw.githubusercontent.com/${slug}/main/updates/${type}.json`;
  const source = `export default {\n  apiVersion: 1,\n  version: '${version}',\n  update: { manifestUrl: '${manifestUrl}', ed25519PublicKey: '${publicKey}' },\n  type: '${type}',\n  label: ${JSON.stringify(label)},\n  requiresCredential: false,\n  credentialKind: null,\n  mediaKinds: ['ebook'],\n  usesCategories: false,\n  seedsBack: false,\n};\n`;
  const sourceBytes = Buffer.from(source);
  const sourceHash = sha256(sourceBytes);
  const updatesDir = path.join(directory, 'updates');
  const pluginDir = path.join(directory, 'indexers', type);
  fs.mkdirSync(updatesDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'index.mjs'), sourceBytes);
  fs.writeFileSync(path.join(directory, 'LICENSE'), 'MIT License\nCopyright (c) Open Plugin Test\n');
  if (notices) fs.writeFileSync(path.join(directory, 'THIRD_PARTY_NOTICES.md'), notices);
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
    noticesSha256: notices && sha256(notices),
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
        noticesSha256: fixture.noticesSha256,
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

  const secondKey = crypto.generateKeyPairSync('ed25519');
  const extra = createRepository(root, 'second-publisher/archive-test', {
    privateKey: secondKey.privateKey, publicKey: secondKey.publicKey.export({ format: 'jwk' }).x,
    type: 'archive-test', label: "Anna's Archive", notices: 'Additional copyrights\n',
  });
  await withGitUrlRewrites([
    { slug: extra.slug, directory: extra.directory },
    { slug: valid.slug, directory: valid.directory },
    { slug: invalid.slug, directory: invalid.directory },
  ], async () => {
    const ctx = makeContext(root, upstreamDir, valid, path.join(root, 'valid-checkout'));
    const other = makeContext(root, upstreamDir, extra, path.join(root, 'second-checkout')).sources.openPlugins;
    ctx.sources.openPlugins.additional = [other];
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

    assert.equal(bundled.plugins[1].label, "Anna's Archive");
    assert.deepEqual(bundled.publishers, metadata.publishers);
    assert.equal(metadata.publishers[1].commit, extra.commit);
    assert.equal(metadata.publishers[1].repository, `https://github.com/${extra.slug}`);
    assert.deepEqual(metadata.publishers[1].types, [extra.type]);
    assert.equal(fs.readFileSync(path.join(appDir, 'portable-plugins', 'indexers', extra.type, 'index.mjs'), 'utf8'), extra.source);
    for (const { file, sha256: hash } of metadata.publishers[1].files) {
      assert.equal(sha256(fs.readFileSync(path.join(appDir, 'portable-plugins', 'licenses', file))), hash);
    }
    assert.equal(metadata.publishers[1].files[1].sha256, extra.noticesSha256);
    ctx.sources.openPlugins.additional = [{ ...other, noticesSha256: 'e'.repeat(64) }];
    await assert.rejects(fetchOpenPlugins(ctx), /third-party notices pin/);
    ctx.sources.openPlugins.additional = [{ ...ctx.sources.openPlugins, additional: [] }];
    await assert.rejects(fetchOpenPlugins(ctx), /duplicate open plugin pin/);

    const invalidCtx = makeContext(root, upstreamDir, { ...invalid, licenseSha256: invalid.licenseSha256 }, path.join(root, 'invalid-checkout'));
    await assert.rejects(fetchOpenPlugins(invalidCtx), /Ed25519 signature in the update manifest is invalid/);
  });
});

test('bundle verification: requires pinned plugins and their licence, and checks their bytes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-plugin-bundle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundleDir = path.join(root, 'BookOrbit-Portable');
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
    publishers: [{ repository: 'https://github.com/example/extra', commit: 'd'.repeat(40), types: [pluginType],
      files: [{ file: 'extra-MIT.txt', sha256: licenseHash }, { file: 'extra-NOTICES.md', sha256: sha256('notices') }] }],
    plugins: [plugin],
  };
  const info = {
    appVersion: 'v3.12.0',
    packageRevision: 'v3.12.0-portable.test',
    builtAt: '2026-12-08T00:00:00.000Z',
    builtBy: 'unit test',
    upstream: { repository: 'https://github.com/bookorbit/bookorbit', tag: 'v3.12.0', commit: 'b'.repeat(40) },
    patches: [],
    openPlugins,
    tools: { path: [] },
    components: [],
  };
  const put = (relative, content = '') => {
    const target = path.join(bundleDir, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  };

  for (const relative of [
    'app/dist/main.js',
    'app/dist/scripts/migrate.js',
    'app/public/index.html',
    'app/migrations/.keep',
    'app/locales/.keep',
    'runtime/launcher/launcher.mjs',
    'runtime/launcher/prowlarr.mjs',
    'runtime/launcher/book-indexers.mjs',
    'runtime/launcher/domain-health.mjs',
    'runtime/launcher/yandexbooks.mjs',
    'runtime/launcher/server-preload.cjs',
    'Start-BookOrbit.cmd',
    'Stop-BookOrbit.cmd',
    'Update-BookOrbit.cmd',
    'yandex-books.compose.yml',
    'README.txt',
    'LICENSE',
    'NOTICE',
    'ADDITIONAL_TERMS.md',
  ]) put(relative, relative);
  for (const directory of ['app/portable-plugins/licenses', 'licenses']) {
    put(`${directory}/extra-MIT.txt`, license);
    put(`${directory}/extra-NOTICES.md`, 'notices');
  }
  put('app/portable-plugins/LICENSE', license);
  put(`app/portable-plugins/${pluginFile}`, pluginSource);
  put('app/portable-plugins/manifest.json', `${JSON.stringify({
    schemaVersion: 1,
    repository: openPlugins.repository,
    commit: openPlugins.commit,
    apiVersion: openPlugins.apiVersion,
    publishers: openPlugins.publishers,
    plugins: [plugin],
  }, null, 2)}\n`);
  put('licenses/bookorbit-open-plugins-MIT.txt', license);
  put('THIRD-PARTY-NOTICES.txt', renderNotices(info, []));
  put('build-info.json', `${JSON.stringify(info, null, 2)}\n`);

  const bundle = { dir: bundleDir, folder: 'BookOrbit-Portable', hasRuntime: false, info };
  const verification = await verifyBundle({ paths: { work: root } }, bundle);
  assert.equal(verification.ok, true, verification.problems.join('\n'));
  assert.equal(fs.readFileSync(path.join(bundleDir, 'app', 'portable-plugins', ...pluginFile.split('/')), 'utf8'), pluginSource);
  assert.equal(fs.readFileSync(path.join(bundleDir, 'licenses', 'bookorbit-open-plugins-MIT.txt'), 'utf8'), license);
  assert.match(fs.readFileSync(path.join(bundleDir, 'THIRD-PARTY-NOTICES.txt'), 'utf8'), /Fixture Indexer/);
  assert.match(fs.readFileSync(path.join(bundleDir, 'THIRD-PARTY-NOTICES.txt'), 'utf8'), /bookorbit-open-plugins-MIT\.txt/);
  assert.match(renderNotices(info, []), /licenses\/extra-NOTICES\.md/);
  put('licenses/extra-NOTICES.md', 'tampered');
  await assert.rejects(verifyBundle({ paths: { work: root } }, bundle), /checksum mismatch for licenses\/extra-NOTICES/);
});
