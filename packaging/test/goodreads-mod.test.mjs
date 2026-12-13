import assert from 'node:assert/strict';
import test from 'node:test';

import { patchGoodreadsSearch } from '../mods/portable-goodreads-fallback.mjs';

const original = `    let refs = authorRefsFromAutocomplete(await this.fetchAutocomplete(name, params.signal));
    if (refs.length === 0) {
      await this.sleep(BETWEEN_REQUESTS_MS);
      refs = parseGoodreadsAuthorSearch(await this.fetchSearchPage(name, params.signal));
    }`;
const fetchCall = `      const res = await authorProviderFetch(url, { headers, signal: authorRequestSignal(REQUEST_TIMEOUT_MS, signal) });`;

test('Goodreads author lookup falls back after autocomplete and search failures and patch is idempotent', () => {
  const source = `async search(params: AuthorMetadataSearchParams) {\n${original}\n  }`;
  const patched = patchGoodreadsSearch(source);
  assert.match(patched, /portable Goodreads autocomplete fallback/);
  assert.match(patched, /if \(params\.signal\?\.aborted\) throw error/);
  assert.match(patched, /author search failed; returning no candidates/);
  assert.match(patched, /parseGoodreadsAuthorSearch\(await this\.fetchSearchPage/);
  assert.equal(patchGoodreadsSearch(patched), patched);
});

test('Goodreads provider retries network failures against the apex domain', () => {
  const source = `async search(params: AuthorMetadataSearchParams) {\n${original}\n  }\nasync fetchText() {\n${fetchCall}\n}`;
  const patched = patchGoodreadsSearch(source);
  assert.match(patched, /retrying goodreads\.com/);
  assert.match(patched, /const alternateUrl = url\.replace/);
  assert.match(patched, /res = await authorProviderFetch\(alternateUrl/);
  assert.match(patched, /res\.status === 202 \|\| res\.status >= 400/);
  assert.match(patched, /returned .*res\.status.*retrying goodreads/);
});

test('Goodreads fallback patch fails closed if the upstream search hook changes', () => {
  assert.throws(() => patchGoodreadsSearch('async search() { return []; }'), /target snippet not found/);
});
