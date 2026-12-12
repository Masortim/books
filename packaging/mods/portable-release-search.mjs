// Preserve BookOrbit's ISBN / full title attempts, filters, request lock and timeouts.
import { addImport, editSource, readSource, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'portable-release-search';
const DIR = 'server/src/modules/book-request/indexers';
const SERVICE = `${DIR}/indexer-search.service.ts`;
const SCORING = `${DIR}/release-scoring.ts`;
const HELPER = `${DIR}/portable-book-title.ts`;
const PICKER = 'client/src/features/book-requests/components/ReleasePickerPanel.vue';

const TITLE_TS = String.raw`
import type { ReleaseQuery } from './indexer-adapter';
import { buildSearchText } from './search-text';

// Metadata often combines a short heading, the actual title, and a sentence of
// marketing copy. Never retry with just a generic one-word heading or a number.
export function portableBookTitle(query: ReleaseQuery): string | undefined {
  if (query.mediaKind !== 'ebook') return;
  const full = buildSearchText({ ...query, author: null });
  if (full.split(/\s+/u).length < 4) return;
  const [head, subject] = full.split(/:\s+/u, 2);
  // Metadata frequently prefixes a meaningful subtitle with a broad catalog label (for example,
  // "База данных: конспект лекций"). Search the subtitle on its own when it has two real words.
  const main = subject && subject.trim().split(/\s+/u).length >= 2 ? subject : head;
  const title = main.split(/[.!?]\s+|,\s+|\s+[-–—]\s+/u, 1)[0].trim();
  if (title === full || title.length < 12 || title.split(/\s+/u).length < 2) return;
  if ((title.match(/\p{L}{3,}/gu) ?? []).length < 2) return;
  return title;
}
`;

const RETRY_BUDGET_TS = `    const timeoutMs = Math.min(configuredTimeoutMs, managerRemainingMs);
    const deadline = AbortSignal.timeout(timeoutMs);
    // A catalogue page can take several seconds. Don't turn a valid answer (even a miss)
    // into a timeout by starting another multi-page search in the last few seconds.
    const catalogue = config.managerId == null && ['libgen', 'annas-archive'].includes(config.adapterType);
    const retryUntil = Date.now() + timeoutMs - 7_000;
    const canRetry = () => !deadline.aborted && (!catalogue || Date.now() <= retryUntil);`;

const FALLBACK_TS = `      // One bounded retry on a miss, including a page of entirely unusable releases.
      // A transport error (including a rate limit) goes straight to the existing catch.
      const shorter = portableBookTitle(query);
      if (shorter && canRetry() && releases.every((candidate) => rejectRelease(candidate, query) !== null)) {
        indexerScopedQuery = { ...query, title: shorter, author: null, isbn13: null, isbn13s: [] };
        indexerQuery = { kind: 'titleAuthor', value: shorter };
        const extra = await withDeadline(
          adapter.search(indexerScopedQuery, config, deadline),
          deadline,
          () => new IndexerSearchException('timeout', config.name + ' did not answer in time'),
        );
        releases = releases.concat(extra);
      }
`;

const TEST_TS = `
import { emptyReleaseProfiles } from '@bookorbit/types';
import type { BookRequestRow } from '../../../db/schema';
import { IndexerSearchException, type ReleaseQuery } from './indexer-adapter';
import { IndexerOperationLock } from './indexer-operation-lock';
import { IndexerSearchService } from './indexer-search.service';
import { portableBookTitle } from './portable-book-title';

const title = 'Самоучитель: своя нейросеть с нуля. Для тех, кто вчера купил компьютер';
const request = { id: 42, title, authors: ['Александр Сивичев'], language: 'ru', mediaKind: 'ebook' } as BookRequestRow;
const candidate = { indexerId: 1, title, guid: 'ru', format: 'fb2', language: 'ru', seeders: null, sizeBytes: null };

function makeService(
  search: ReturnType<typeof vi.fn>,
  priorities: (number | null)[] = [15],
  lock: Pick<IndexerOperationLock, 'run'> = new IndexerOperationLock(),
  adapterType = 'torznab',
) {
  const configs = priorities.map((managerPriority, i) => ({
    id: i + 1, adapterType, name: 'Books', disabledMediaKinds: [], categories: { ebook: [7020] },
    managerId: managerPriority == null ? null : 1, managerPriority, perIndexerTimeoutSeconds: 10, overallSearchBudgetSeconds: 30,
  }));
  const indexers = {
    resolveEnabledConfigs: async () => configs, resolveConfig: async (id: number) => configs[id - 1],
    countSources: async () => ({ configured: configs.length, enabled: configs.length }), recordSearchOutcomes: async () => {},
  };
  const registry = { find: () => ({ mediaKinds: ['ebook'], supportsIsbnSearch: true, search }), seedsBack: () => true, delivery: () => 'torrent' };
  const automation = { get: async () => ({ profiles: emptyReleaseProfiles() }) };
  return new IndexerSearchService(indexers as never, registry as never, automation as never, lock as never);
}

it('retries the distinctive Russian title on a miss, without dropping languages, formats, categories or the deadline', async () => {
  const search = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValue([
    candidate, { ...candidate, guid: 'audio', format: 'mp3' }, { ...candidate, guid: 'en', language: 'en' }, { ...candidate, guid: 'dead', seeders: 0 },
  ]);
  const service = makeService(search);
  const result = await service.search(request);
  expect(search.mock.calls.map(([q]) => [q.title, q.author])).toEqual([
    [title, 'Александр Сивичев'], [title, null], ['своя нейросеть с нуля', null],
  ]);
  expect(search.mock.calls[2][0]).toMatchObject({ mediaKind: 'ebook', language: 'ru', isbn13: null, isbn13s: [] });
  expect(search.mock.calls[2][1].categories.ebook).toEqual([7020]);
  expect(search.mock.calls[2][2]).toBe(search.mock.calls[0][2]);
  expect(result.criteria.title).toBe(title);
  expect(result.indexers[0]).toMatchObject({ query: { value: 'своя нейросеть с нуля' }, count: 1, filtered: 3 });
  expect(service.find(request.id, 1, 'ru')).toMatchObject(candidate);
});

it('can recover from entirely filtered hits, but never retries a throttle or a usable result', async () => {
  const filtered = vi.fn().mockResolvedValueOnce([{ ...candidate, language: 'en' }]).mockResolvedValue([candidate]);
  expect((await makeService(filtered).search(request)).releases).toHaveLength(1);
  expect(filtered).toHaveBeenCalledTimes(2);
  const throttled = vi.fn().mockRejectedValue(new IndexerSearchException('throttled', '429'));
  expect((await makeService(throttled).search(request)).indexers[0]?.failure).toBe('throttled');
  expect(throttled).toHaveBeenCalledTimes(1);
  const match = vi.fn().mockResolvedValue([candidate]);
  await makeService(match).search(request);
  expect(match).toHaveBeenCalledTimes(1);
});

it.each(['libgen', 'annas-archive'])('does not spend the last seconds of a slow %s search on another query', async (type) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (const isbn13 of [null, '9780441172719']) {
      const search = vi.fn().mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 8_000);
        return [];
      }).mockRejectedValue(new IndexerSearchException('timeout', 'too late'));
      const service = makeService(search, [null], undefined, type);
      expect((await service.search({ ...request, isbn13 })).indexers[0]).toMatchObject({ ok: true, count: 0 });
      expect(search).toHaveBeenCalledTimes(1);
    }
    const quick = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([candidate]);
    expect((await makeService(quick, [null], undefined, type).search(request)).releases).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it('returns a timeout instead of waiting forever for an indexer operation lock', async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  try {
    const lock = { run: () => new Promise<never>(() => {}) };
    const service = makeService(vi.fn(), [15], lock);
    const pending = service.search(request);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort(new DOMException('test timeout', 'TimeoutError'));
    const result = await pending;
    expect(result.indexers[0]).toMatchObject({ ok: false, failure: 'timeout' });
  } finally {
    timeout.mockRestore();
  }
});

it('starts unmanaged and priority sources first when queued, without reordering the picker', async () => {
  const search = vi.fn().mockResolvedValue([candidate]);
  const result = await makeService(search, [35, 15, null, 15]).search(request);
  expect(search.mock.calls.map(([, config]) => config.id)).toEqual([3, 2, 4, 1]);
  expect(result.indexers.map((status) => status.indexerId)).toEqual([1, 2, 3, 4]);
});

it('does not invent a broad fallback for short, single-clause or audio titles', () => {
  for (const text of ['Dune', 'Один. Два три четыре пять шесть', 'Книга о том как написать программу']) {
    expect(portableBookTitle({ title: text, mediaKind: 'ebook' } as ReleaseQuery)).toBeUndefined();
  }
  expect(portableBookTitle({ title, mediaKind: 'audiobook' } as ReleaseQuery)).toBeUndefined();
  expect(portableBookTitle({ title: 'База данных: конспект лекций', mediaKind: 'ebook' } as ReleaseQuery)).toBe('конспект лекций');
});
`;

export const portableReleaseSearchMod = {
  id: MOD_ID,
  description: 'Bound total search time, prioritize book sources, retry distinctive ebook titles, and make source diagnostics collapsible.',
  apply(srcDir) {
    writeStandaloneFile(srcDir, HELPER, TITLE_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, `${DIR}/portable-release-search.test.ts`, TEST_TS, { modId: MOD_ID });
    // The hard filters read exactly these two fields, shared by ReleaseQuery and ScoringRequest.
    const signature = "function rejectRelease(candidate: ReleaseCandidate, request: Pick<ScoringRequest, 'mediaKind' | 'language'>)";
    editSource(srcDir, SCORING, (source) => replaceOnce(source,
      'function rejectRelease(candidate: ReleaseCandidate, request: ScoringRequest)', signature,
      { modId: MOD_ID, file: SCORING, marker: signature }));
    editSource(srcDir, SERVICE, (source) => {
      let next = addImport(source, "import { portableBookTitle } from './portable-book-title';");
      // Prowlarr returns rows alphabetically. Keep a large catalog from starving
      // direct downloads and priority trackers within the shared manager budget.
      const order = 'if (queue.length > MAX_CONCURRENT_SEARCHES) queue.sort((a, b) => (a.managerPriority ?? 0) - (b.managerPriority ?? 0));';
      next = replaceOnce(next, 'const queue = [...configs];', `const queue = [...configs];\n    ${order}`,
        { modId: MOD_ID, file: SERVICE, marker: order });
      next = replaceOnce(next, 'const MAX_CONCURRENT_SEARCHES = 3;', 'const MAX_CONCURRENT_SEARCHES = 3;\nconst MAX_TOTAL_SEARCH_MS = 45_000;',
        { modId: MOD_ID, file: SERVICE, marker: 'const MAX_TOTAL_SEARCH_MS = 45_000;' });
      const searchLine = '        outcomes.push(await this.searchOne(config, query, config.managerId == null ? undefined : managerDeadlines.get(config.managerId)));';
      const boundedSearch = `        const configuredDeadline = config.managerId == null ? undefined : managerDeadlines.get(config.managerId);\n        const deadlineAt = Math.min(now + MAX_TOTAL_SEARCH_MS, configuredDeadline ?? Number.POSITIVE_INFINITY);\n        if (deadlineAt <= Date.now()) {\n          outcomes.push({ config, releases: [], failure: 'timeout', error: 'The overall indexer search budget expired before this source started' });\n          continue;\n        }\n        try {\n          const operation = this.searchOne(config, query, deadlineAt);\n          const bounded = withDeadline(operation, AbortSignal.timeout(Math.max(1, deadlineAt - Date.now())),\n            () => new IndexerSearchException('timeout', config.name + ' exceeded the overall search budget'));\n          outcomes.push(await bounded);\n        } catch (error) {\n          outcomes.push({ config, releases: [], failure: 'timeout', error: error instanceof Error ? error.message : String(error) });\n        }`;
      next = replaceOnce(next, searchLine, boundedSearch,
        { modId: MOD_ID, file: SERVICE, marker: 'The overall indexer search budget expired' });
      next = replaceOnce(next, '    const deadline = AbortSignal.timeout(Math.min(configuredTimeoutMs, managerRemainingMs));', RETRY_BUDGET_TS,
        { modId: MOD_ID, file: SERVICE, marker: 'const retryUntil = Date.now() + timeoutMs' });
      for (const kind of ['isbn', 'titleAuthor']) {
        const miss = `releases.length === 0 && indexerQuery.kind === '${kind}'`;
        next = replaceOnce(next, miss, `${miss} && canRetry()`, { modId: MOD_ID, file: SERVICE, marker: `${miss} && canRetry()` });
      }
      next = replaceOnce(next, /^      if \(releases\.length === 0 && config\.autoExpandCategories\b/m,
        (anchor) => FALLBACK_TS + anchor, { modId: MOD_ID, file: SERVICE, marker: 'const shorter = portableBookTitle(query);' });
      return next;
    });
    const PICKER_SEARCH = 'client/src/features/book-requests/composables/useReleasePicker.ts';
    editSource(srcDir, PICKER_SEARCH, (source) => {
      let next = replaceOnce(source, 'const SEARCH_CACHE_LIMIT = 8', `const SEARCH_CACHE_LIMIT = 8\nconst SEARCH_REQUEST_TIMEOUT_MS = 60_000\n\n// Stop the picker spinner even if a proxy or server request never settles. The server also has\n// a shorter bounded indexer-search budget; this is the client-side last resort.\nfunction withSearchTimeout<T>(work: Promise<T>): Promise<T | null> {\n  let timer: ReturnType<typeof setTimeout> | undefined\n  const timeout = new Promise<null>((resolve) => {\n    timer = setTimeout(() => resolve(null), SEARCH_REQUEST_TIMEOUT_MS)\n  })\n  return Promise.race([work, timeout]).finally(() => {\n    if (timer !== undefined) clearTimeout(timer)\n  })\n}`,
        { modId: MOD_ID, file: PICKER_SEARCH, marker: 'function withSearchTimeout<T>' });
      next = replaceOnce(next, 'const pending = (async () => {', 'const pending = withSearchTimeout((async () => {',
        { modId: MOD_ID, file: PICKER_SEARCH, marker: 'const pending = withSearchTimeout(' });
      next = replaceOnce(next, '  })()\n  rememberSearch(path, { startedAt, result: null, pending })', '  })())\n  rememberSearch(path, { startedAt, result: null, pending })',
        { modId: MOD_ID, file: PICKER_SEARCH, marker: '  })())\n  rememberSearch(path, { startedAt, result: null, pending })' });
      const customSearch = [
        "        const res = await api(`${path}/search`, {",
        "          method: 'POST',",
        "          headers: { 'Content-Type': 'application/json' },",
        "          body: JSON.stringify(options.overrides),",
        '        })',
        '        result = res.ok ? ((await res.json()) as ReleaseSearchResult) : null',
      ].join('\n');
      const boundedCustomSearch = [
        '        result = await withSearchTimeout((async () => {',
        "          const res = await api(`${path}/search`, {",
        "            method: 'POST',",
        "            headers: { 'Content-Type': 'application/json' },",
        '            body: JSON.stringify(options.overrides),',
        '          })',
        '          return res.ok ? ((await res.json()) as ReleaseSearchResult) : null',
        '        })())',
      ].join('\n');
      next = replaceOnce(next, customSearch, boundedCustomSearch,
        { modId: MOD_ID, file: PICKER_SEARCH, marker: 'result = await withSearchTimeout((async () =>' });
      return next;
    });
    editSource(srcDir, PICKER, (source) => {
      let next = replaceOnce(source,
        `/**\n * Past a handful of sources the transcript is what pushes the releases off the screen, so the ones\n * with nothing to explain collapse into their total. Failures never collapse: they are the reason\n * the list is worth reading at all.\n */`,
        `/**\n * Keep long transcripts out of the way until requested; the full source list is still available.\n */`,
        { modId: MOD_ID, file: PICKER, marker: 'full source list is still available' });
      next = replaceOnce(next,
        'const sourcesCondensed = computed(() => !showEachSource.value && cleanSourceRows.value.length > MAX_LISTED_SOURCES)',

        'const sourcesCondensed = computed(() => !showEachSource.value && sourceRows.value.length > MAX_LISTED_SOURCES)',
        { modId: MOD_ID, file: PICKER, marker: 'sourceRows.value.length > MAX_LISTED_SOURCES' });
      next = replaceOnce(next,
        'const listedSourceRows = computed(() => (sourcesCondensed.value ? failedSourceRows.value : sourceRows.value))',
        'const listedSourceRows = computed(() => (sourcesCondensed.value ? [] : sourceRows.value))',
        { modId: MOD_ID, file: PICKER, marker: 'sourcesCondensed.value ? [] : sourceRows.value' });
      next = replaceOnce(next,
        `<!--\n        Kept visible rather than folded away: this is the only place that separates a source that\n        found nothing from one whose session expired, and those need opposite fixes.\n      -->`,
        `<!--\n        Summarize long source lists by default; expanded diagnostics remain in a bounded scroll area.\n      -->`,
        { modId: MOD_ID, file: PICKER, marker: 'Summarize long source lists by default' });
      next = replaceOnce(next, `<ul v-if="sourceRows.length" class="contents" :aria-label="t('bookRequests.releases.criteria.sources')">`,
        `<ul v-if="sourceRows.length"\n        id="release-source-results"\n        class="order-2 flex max-h-[30vh] min-w-0 basis-full flex-wrap gap-x-3 gap-y-1 overflow-y-auto @min-[35rem]:basis-auto"\n        :aria-label="t('bookRequests.releases.criteria.sources')">`,
        { modId: MOD_ID, file: PICKER, marker: 'id="release-source-results"' });
      next = replaceOnce(next, '@click="showEverySource"', ':aria-expanded="showEachSource" aria-controls="release-source-results" @click="showEverySource"',
        { modId: MOD_ID, file: PICKER, marker: 'aria-controls="release-source-results"' });
      next = replaceOnce(next, 'v-if="sourcesCondensed"', 'v-if="sourceRows.length > MAX_LISTED_SOURCES"',
        { modId: MOD_ID, file: PICKER, marker: 'v-if="sourceRows.length > MAX_LISTED_SOURCES"' });
      next = replaceOnce(next, '<CircleCheck :size="13" class="flex-none text-success" aria-hidden="true" />',
        '<TriangleAlert v-if="failedSourceRows.length" :size="13" class="flex-none text-warning" aria-hidden="true" />\n          <CircleCheck v-else :size="13" class="flex-none text-success" aria-hidden="true" />',
        { modId: MOD_ID, file: PICKER, marker: '<TriangleAlert v-if="failedSourceRows.length"' });
      next = replaceOnce(next, "{{ t('bookRequests.releases.criteria.sourcesSearched', { count: cleanSourceRows.length }) }}",
        "{{ t('bookRequests.releases.criteria.sourcesSearched', { count: sourceRows.length }) }}",
        { modId: MOD_ID, file: PICKER, marker: 'count: sourceRows.length' });
      next = replaceOnce(next,
        `<span class="font-semibold text-foreground tabular-nums">\n            {{ t('bookRequests.releases.criteria.sourceReleases', { count: condensedReleaseCount }) }}\n          </span>`,
        `<span class="font-semibold text-foreground tabular-nums">\n            {{ t('bookRequests.releases.criteria.sourceReleases', { count: condensedReleaseCount }) }}\n          </span>\n          <span v-if="failedSourceRows.length" class="text-warning">{{ failedSourceRows.length }} {{ t('bookRequests.releases.failures.error') }}</span>`,
        { modId: MOD_ID, file: PICKER, marker: 'releases.failures.error' });
      next = replaceOnce(next, "{{ t('bookRequests.releases.criteria.showEachSource') }}",
        "<ChevronUp v-if=\"showEachSource\" :size=\"12\" aria-hidden=\"true\" />{{ t(showEachSource ? 'bookRequests.releases.criteria.closeSearch' : 'bookRequests.releases.criteria.showEachSource') }}",
        { modId: MOD_ID, file: PICKER, marker: "showEachSource ? 'bookRequests.releases.criteria.closeSearch'" });
      return replaceOnce(next, 'showEachSource.value = true', 'showEachSource.value = !showEachSource.value',
        { modId: MOD_ID, file: PICKER, marker: 'showEachSource.value = !showEachSource.value' });
    });
  },
  verify(srcDir) {
    const { text } = readSource(srcDir, SERVICE);
    const picker = readSource(srcDir, PICKER).text;
    if (!text.includes('const shorter = portableBookTitle(query);') || !text.includes('a.managerPriority ?? 0') ||
        !text.includes('const retryUntil = Date.now() + timeoutMs') || !text.includes('shorter && canRetry()') ||
        !text.includes('MAX_TOTAL_SEARCH_MS = 45_000') || !text.includes('overall indexer search budget expired before this source started') ||
        !text.includes('withDeadline(operation, AbortSignal.timeout') ||
        !readSource(srcDir, 'client/src/features/book-requests/composables/useReleasePicker.ts').text.includes('SEARCH_REQUEST_TIMEOUT_MS = 60_000') ||
        !readSource(srcDir, HELPER).text.includes('export function portableBookTitle') ||
        !picker.includes('max-h-[30vh]') || !picker.includes("showEachSource ? 'bookRequests.releases.criteria.closeSearch'") ||
        !picker.includes('sourcesCondensed.value ? [] : sourceRows.value')) {
      throw new Error(`[mod:${MOD_ID}] Portable release search is missing`);
    }
  },
};
