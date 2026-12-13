// Goodreads' lightweight autocomplete endpoint can fail independently of its
// author-search page. Preserve author matching by retrying the canonical host
// and falling back instead of aborting the enrichment job on network failures.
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
      try {
        refs = parseGoodreadsAuthorSearch(await this.fetchSearchPage(name, params.signal));
      } catch (error) {
        // Do not fail an entire metadata-enrichment run because Goodreads is unreachable.
        if (params.signal?.aborted) throw error;
        markProviderDegraded('goodreads_author_search_unavailable');
        this.logger.warn('[goodreads_author] author search failed; returning no candidates');
        return [];
      }
    }`;
const FETCH_ORIGINAL = `      const res = await authorProviderFetch(url, { headers, signal: authorRequestSignal(REQUEST_TIMEOUT_MS, signal) });`;
const FETCH_REPLACEMENT = `      const requestSignal = authorRequestSignal(REQUEST_TIMEOUT_MS, signal);
      let res: Response;
      try {
        res = await authorProviderFetch(url, { headers, signal: requestSignal });
      } catch (error) {
        // portable Goodreads alternate-host retry: some DNS/network paths fail for www.goodreads.com
        // while the apex host remains reachable. Never retry a caller cancellation.
        if (signal?.aborted || requestSignal.aborted) throw error;
        const alternateUrl = url.replace(/^https:\\/\\/www\\.goodreads\\.com(?=\\/)/, 'https://goodreads.com');
        if (alternateUrl === url) throw error;
        this.logger.warn('[goodreads_author] request to www.goodreads.com failed; retrying goodreads.com');
        res = await authorProviderFetch(alternateUrl, { headers, signal: requestSignal });
      }
      // Goodreads may reject server-side requests with an HTTP response rather than
      // a network error. A browser can still open the same page; retry the apex host
      // for rate limits, access denials, and transient upstream errors as well.
      const alternateUrl = url.replace(/^https:\\/\\/www\\.goodreads\\.com(?=\\/)/, 'https://goodreads.com');
      if ((res.status === 202 || res.status >= 400 || (res.ok && isWafChallenge(res.status, await res.clone().text()))) && alternateUrl !== url && !signal?.aborted && !requestSignal.aborted) {
        this.logger.warn('[goodreads_author] request to www.goodreads.com returned ' + res.status + '; retrying goodreads.com');
        res = await authorProviderFetch(alternateUrl, { headers, signal: requestSignal });
      }`;
const SEARCH_TEST_ANCHOR = `  it('lookupById scrapes the author page into a full candidate', async () => {`;
const SEARCH_TEST = `  it('falls back to the author-search page when autocomplete fetch fails', async () => {
    global.fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(textResponse('<a href="/author/show/991.Jara_Kern">Jara Kern</a>'));

    const results = await provider.search({ name: 'Jara Kern' });

    expect(global.fetch).toHaveBeenCalledTimes(3);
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

  it('returns no candidates instead of failing enrichment when Goodreads search is unreachable', async () => {
    global.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));

    await expect(provider.search({ name: 'К. Галле' })).resolves.toEqual([]);
  });

`;

export function patchGoodreadsSearch(source) {
  let provider = replaceOnce(source, ORIGINAL, REPLACEMENT, {
    modId: MOD_ID,
    file: PROVIDER,
    step: 'fallback after autocomplete and search network failures',
    marker: MARKER,
  });
  if (provider.includes(FETCH_ORIGINAL)) {
    provider = replaceOnce(provider, FETCH_ORIGINAL, FETCH_REPLACEMENT, {
      modId: MOD_ID,
      file: PROVIDER,
      step: 'retry Goodreads on apex host after www network failure',
      marker: "retrying goodreads.com",
    });
  }
  return provider;
}

function patchGoodreadsTest(source) {
  if (source.includes("it('falls back to the author-search page when autocomplete fetch fails'")) return source;
  return replaceOnce(source, SEARCH_TEST_ANCHOR, `${SEARCH_TEST}${SEARCH_TEST_ANCHOR}`, {
    modId: MOD_ID,
    file: PROVIDER_TEST,
    step: 'add Goodreads network-failure regression tests',
  });
}

export const portableGoodreadsFallbackMod = {
  id: MOD_ID,
  description: 'Retry Goodreads on its alternate host and keep its network failures from aborting author metadata enrichment.',
  apply(srcDir) {
    editSource(srcDir, PROVIDER, patchGoodreadsSearch);
    editSource(srcDir, PROVIDER_TEST, patchGoodreadsTest);
  },
  verify(srcDir) {
    const provider = readSource(srcDir, PROVIDER).text;
    const test = readSource(srcDir, PROVIDER_TEST).text;
    if (!provider.includes(MARKER) || !provider.includes('autocomplete failed; falling back to author search') ||
        !provider.includes('author search failed; returning no candidates') || !provider.includes('retrying goodreads.com') ||
        !test.includes("it('falls back to the author-search page when autocomplete fetch fails'") ||
        !test.includes("it('returns no candidates instead of failing enrichment when Goodreads search is unreachable'")) {
      throw new Error(`[mod:${MOD_ID}] Goodreads network-failure fallback is missing`);
    }
  },
};
