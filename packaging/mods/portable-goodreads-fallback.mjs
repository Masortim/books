// Goodreads' lightweight autocomplete endpoint can fail independently of its
// author-search page. Preserve author matching by falling back instead of aborting
// the enrichment job on that first network failure.
import { editSource, readSource, replaceOnce } from './helpers.mjs';

const MOD_ID = 'portable-goodreads-fallback';
const PROVIDER = 'server/src/modules/authors/metadata/providers/goodreads/goodreads.provider.ts';
const PROVIDER_TEST = 'server/src/modules/authors/metadata/providers/goodreads/goodreads.provider.test.ts';
const MARKER = 'portable Goodreads autocomplete fallback';
const ORIGINAL = `    let refs = authorRefsFromAutocomplete(await this.fetchAutocomplete(name, params.signal));
    if (refs.length === 0) {
      await this.sleep(BETWEEN_REQUESTS_MS);
      refs = parseGoodreadsAuthorSearch(await this.fetchSearchPage(name, params.signal));
    }`;
const REPLACEMENT = `    let refs: GoodreadsAuthorRef[] = [];
    try {
      refs = authorRefsFromAutocomplete(await this.fetchAutocomplete(name, params.signal));
    } catch (error) {
      // portable Goodreads autocomplete fallback: a caller cancellation should stop
      // work; an endpoint-level failure should not prevent trying author search.
      if (params.signal?.aborted) throw error;
      this.logger.warn('[goodreads_author] autocomplete failed; falling back to author search');
    }
    if (refs.length === 0) {
      await this.sleep(BETWEEN_REQUESTS_MS);
      refs = parseGoodreadsAuthorSearch(await this.fetchSearchPage(name, params.signal));
    }`;
const SEARCH_TEST_ANCHOR = `  it('lookupById scrapes the author page into a full candidate', async () => {`;
const SEARCH_TEST = `  it('falls back to the author-search page when autocomplete fetch fails', async () => {
    global.fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(textResponse('<a href="/author/show/991.Jara_Kern">Jara Kern</a>'));

    const results = await provider.search({ name: 'Jara Kern' });

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch).toHaveBeenLastCalledWith(expect.stringContaining('search%5Bfield%5D=author'), expect.any(Object));
    expect(results).toEqual([
      {
        provider: AuthorMetadataProviderKey.GOODREADS,
        providerId: '991',
        name: 'Jara Kern',
        sourceUrl: 'https://www.goodreads.com/author/show/991',
      },
    ]);
  });

`;

export function patchGoodreadsSearch(source) {
  const provider = replaceOnce(source, ORIGINAL, REPLACEMENT, {
    modId: MOD_ID,
    file: PROVIDER,
    step: 'fallback after autocomplete network failure',
    marker: MARKER,
  });
  return provider;
}

function patchGoodreadsTest(source) {
  if (source.includes("it('falls back to the author-search page when autocomplete fetch fails'")) return source;
  return replaceOnce(source, SEARCH_TEST_ANCHOR, `${SEARCH_TEST}${SEARCH_TEST_ANCHOR}`, {
    modId: MOD_ID,
    file: PROVIDER_TEST,
    step: 'add autocomplete fetch failure regression test',
  });
}

export const portableGoodreadsFallbackMod = {
  id: MOD_ID,
  description: 'Fall back to Goodreads author search when autocomplete fails at the network layer.',
  apply(srcDir) {
    editSource(srcDir, PROVIDER, patchGoodreadsSearch);
    editSource(srcDir, PROVIDER_TEST, patchGoodreadsTest);
  },
  verify(srcDir) {
    const provider = readSource(srcDir, PROVIDER).text;
    const test = readSource(srcDir, PROVIDER_TEST).text;
    if (!provider.includes(MARKER) || !provider.includes('autocomplete failed; falling back to author search') ||
        !test.includes("it('falls back to the author-search page when autocomplete fetch fails'")) {
      throw new Error(`[mod:${MOD_ID}] Goodreads network-failure fallback is missing`);
    }
  },
};
