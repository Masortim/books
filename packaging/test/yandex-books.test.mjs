import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { renderReadme } from '../lib/docs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('Yandex Books Compose adapter stays loopback-only and uses the published provider image', () => {
  const compose = fs.readFileSync(path.join(root, 'packaging/yandex-books.compose.yml'), 'utf8');
  assert.match(compose, /ghcr\.io\/bookorbit\/yandexbooks-provider:0\.1\.0/);
  assert.match(compose, /127\.0\.0\.1:18080:8080/);
  assert.doesNotMatch(compose, /0\.0\.0\.0|AUTH_TOKEN|Session_id/);
});

test('packaged instructions include steps to register Yandex Books as an external provider', () => {
  const readme = renderReadme({
    appVersion: 'v3.12.0',
    upstream: { repository: 'https://github.com/bookorbit/bookorbit', commit: '48148657b81194c82f5368d5b78a68339d5014cb' },
    builtAt: '2026-12-13T00:00:00.000Z',
    packageRevision: 'test',
    components: [],
    tools: { path: [] },
    openPlugins: { plugins: [] },
  });
  assert.match(readme, /ВНЕШНИЕ МЕТАДАННЫЕ: YANDEX BOOKS/);
  assert.match(readme, /http:\/\/127\.0\.0\.1:18080/);
  assert.match(readme, /разрешите частный адрес/);
  assert.match(readme, /docker compose -f yandex-books\.compose\.yml up -d/);
});
