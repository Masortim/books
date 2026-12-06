import assert from 'node:assert/strict';
import test from 'node:test';

import { findStalePortableReleaseTags } from '../lib/releases.mjs';

test('release retention: keeps the current build and prunes older portable releases', () => {
  const releases = [
    { tagName: 'v3.12.0-portable.48' },
    { tagName: 'v3.12.0-portable.47' },
    { tagName: 'v3.11.0-portable.33' },
    { tag_name: 'v3.10.0-portable.14' },
    { tagName: 'v3.9.0-portable.21' },
    { tagName: 'v3.12.0' },
    { tagName: 'manual-docs-release' },
    { tagName: 'v3.11.0-portable.33' },
  ];

  assert.deepEqual(findStalePortableReleaseTags('v3.12.0-portable.48', releases), [
    'v3.12.0-portable.47',
    'v3.11.0-portable.33',
    'v3.10.0-portable.14',
    'v3.9.0-portable.21',
  ]);
});

test('release retention: does not prune anything for an unrecognized current tag', () => {
  assert.deepEqual(
    findStalePortableReleaseTags('v3.12.0', ['v3.11.0-portable.33']),
    [],
  );
});
