import assert from 'node:assert/strict';
import test from 'node:test';

import { patchGoodreadsSearch } from '../mods/portable-goodreads-fallback.mjs';

const original = `    let refs = authorRefsFromAutocomplete(await this.fetchAutocomplete(name, params.signal));
    if (refs.length === 0) {
      await this.sleep(BETWEEN_REQUESTS_MS);
      refs = parseGoodreadsAuthorSearch(await this.fetchSearchPage(name, params.signal));
    }`;

test('Goodreads author lookup falls back after an autocomplete network failure and patch is idempotent', () => {
  const source = `async search(params: AuthorMetadataSearchParams) {\n${original}\n  }`;
  const patched = patchGoodreadsSearch(source);
  assert.match(patched, /portable Goodreads autocomplete fallback/);
  assert.match(patched, /if \(params\.signal\?\.aborted\) throw error/);
  assert.match(patched, /parseGoodreadsAuthorSearch\(await this\.fetchSearchPage/);
  assert.equal(patchGoodreadsSearch(patched), patched);
});

test('Goodreads fallback patch fails closed if the upstream search hook changes', () => {
  assert.throws(() => patchGoodreadsSearch('async search() { return []; }'), /target snippet not found/);
});
