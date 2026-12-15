import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { renderReadme } from '../lib/docs.mjs';
import { parseCargoMetadata } from '../lib/cargo-metadata.mjs';
import { patchYandexBooksListener } from '../lib/yandexbooks.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('Cargo metadata parser accepts stderr before its JSON document', () => {
  const expected = { packages: [{ name: 'crate', version: '1.0.0' }] };
  assert.deepEqual(parseCargoMetadata(`warning: unused config key\n${JSON.stringify(expected)}\n`), expected);
  assert.throws(() => parseCargoMetadata('cargo metadata failed'), /did not emit JSON/);
  assert.throws(() => parseCargoMetadata('warning: broken\n{invalid json}'), /Could not parse cargo metadata JSON/);
});

test('Yandex Books Compose fallback stays loopback-only and uses the published provider image', () => {
  const compose = fs.readFileSync(path.join(root, 'packaging/yandex-books.compose.yml'), 'utf8');
  assert.match(compose, /ghcr\.io\/bookorbit\/yandexbooks-provider:0\.1\.0/);
  assert.match(compose, /127\.0\.0\.1:18080:8080/);
  assert.doesNotMatch(compose, /0\.0\.0\.0|AUTH_TOKEN|Session_id/);
});

test('Yandex Books source is pinned to a reviewed upstream commit and release', () => {
  const sources = JSON.parse(fs.readFileSync(path.join(root, 'packaging/sources.json'), 'utf8'));
  assert.deepEqual(sources.yandexBooksProvider, {
    repo: 'https://github.com/bookorbit/bookorbit-metadata-providers.git',
    commit: 'cbd0036fb50a16845956f456d27b87d615cbfe5b',
    version: '0.1.0',
  });
});

test('portable provider listener is restricted to IPv4 loopback', () => {
  const source = 'let listener = tokio::net::TcpListener::bind(("0.0.0.0", port_number)).await;';
  assert.equal(patchYandexBooksListener(source), 'let listener = tokio::net::TcpListener::bind(("127.0.0.1", port_number)).await;');
  assert.throws(() => patchYandexBooksListener('no listener here'), /listener changed/);
  assert.throws(() => patchYandexBooksListener(`${source}\n${source}`), /listener changed/);
});

test('portable bundle starts, registers and stops the bundled Yandex Books provider', () => {
  const bundle = fs.readFileSync(path.join(root, 'packaging/lib/bundle.mjs'), 'utf8');
  const launcher = fs.readFileSync(path.join(root, 'packaging/launcher/launcher.mjs'), 'utf8');
  const owner = fs.readFileSync(path.join(root, 'packaging/launcher/yandexbooks.mjs'), 'utf8');
  assert.match(bundle, /runtime\/yandexbooks\/yandexbooks-provider\.exe/);
  assert.match(bundle, /'yandexbooks\.mjs'/);
  assert.match(launcher, /startYandexBooks\(/);
  assert.match(launcher, /seedYandexBooksProvider\(/);
  assert.match(launcher, /stopYandexBooks\(/);
  assert.match(owner, /127\.0\.0\.1/);
  assert.match(owner, /\/provider\/info/);
});

test('packaged instructions explain Yandex Books is preinstalled and Docker-free', () => {
  const readme = renderReadme({
    appVersion: 'v3.12.0',
    upstream: { repository: 'https://github.com/bookorbit/bookorbit', commit: '48148657b81194c82f5368d5b78a68339d5014cb' },
    builtAt: '2026-12-13T00:00:00.000Z',
    packageRevision: 'test',
    components: [],
    tools: { path: [] },
    openPlugins: { plugins: [] },
  });
  assert.match(readme, /Yandex Books/);
  assert.match(readme, /предустановлен/);
  assert.match(readme, /http:\/\/127\.0\.0\.1:18080/);
  assert.doesNotMatch(readme, /для этого внешнего провайдера требуется Docker/);
});
