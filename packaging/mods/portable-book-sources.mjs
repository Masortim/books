// An installed adapter is not a search source. Register only untouched, bundled
// public plugins, through the same URL/settings validation as the admin form.
import { addImport, editSource, readSource, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'portable-book-sources';
const MODULE = 'server/src/modules/book-request/book-request.module.ts';
const SERVICE = 'server/src/modules/book-request/indexers/portable-book-sources.service.ts';
const HOST = 'server/src/modules/book-request/indexers/plugins/plugin-host.ts';
const IMPORT = "import { PortableBookSourcesService } from './indexers/portable-book-sources.service';";

const SERVICE_TS = `
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { IndexerAdapterDescriptor, IndexerItem, IndexerSettings, IndexerTestResult } from '@bookorbit/types';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withDeadline } from '../../../common/utils/with-deadline.utils';
import type { UpdateIndexerDto } from './dto/indexer.dto';
import type { ResolvedIndexerConfig } from './indexer-adapter';
import { IndexerConfigService } from './indexer-config.service';
import { IndexerRegistry } from './indexer-registry';
import { IndexerRepository } from './indexer.repository';
import { PluginIndexerAdapter } from './plugins/plugin-host';
import { PluginLoaderService } from './plugins/plugin-loader.service';

// One results page is what a probe reads, and the bundled plugins measure that at three to eight
// seconds per mirror. Ten seconds leaves room for a slow page and still tells a stalled mirror
// apart from a working one: a shorter window reports a slow network as a dead source.
const TEST_MS = 10_000;
// Anna's Archive also runs its Library Genesis fallback inside its own seventeen-second budget, so
// a ten-second probe would fail every launch whose fallback works. A source that fails its check is
// off until a later launch answers, which is why the window errs long rather than short.
const ANNA_TEST_MS = 20_000;
const TIMEOUT_STREAK = 3;
const LIBGEN_MIRRORS = ['https://libgen.li', 'https://libgen.bz', 'https://libgen.gl', 'https://libgen.la', 'https://libgen.vg'];
// What a mirror that answered nothing looks like. A hang costs a whole request ceiling; a refused
// connection costs a millisecond and may answer on the next launch.
const HANGING = /did not answer in time|timed out|timeout|operation was aborted/i;
const ebookFormats = 'epub,fb2,pdf,djvu,mobi,azw,azw3';
// Z-Library requires an API origin and a credential chosen by the user. Never add it here.
const defaults: Record<string, IndexerSettings> = {
  'annas-archive': {
    ebookFormats, extraMirrors: '', libgenFallback: true, libgenMirrors: LIBGEN_MIRRORS.join(','),
    flareSolverrUrl: (process.env.PORTABLE_ANNAS_FLARESOLVERR_URL ?? '').trim(),
  },
  libgen: { ebookFormats },
  'project-gutenberg': {},
  librivox: {},
};

// Only the alternate catalogue's order changes. Never add Anna's mirrors or copy credentials.
// Mirrors that hung on this launch's probe go last: the fallback spends one budget, and a mirror
// that never answers spends all of it before the next one is even asked.
function orderedMirrors(first: string | undefined, hanging: string[]): string[] {
  const rest = LIBGEN_MIRRORS.filter((url) => url !== first);
  return [...(first ? [first] : []), ...rest.filter((url) => !hanging.includes(url)), ...rest.filter((url) => hanging.includes(url))];
}

function settingsFor(type: string, first?: string, hanging: string[] = []): IndexerSettings {
  if (type !== 'annas-archive') return defaults[type];
  // Only a mirror that answered a probe this launch leads: the configured base URL is not proof,
  // and a dead one in front of the fallback burns the whole search budget on its own.
  const working = first && LIBGEN_MIRRORS.includes(first) ? first : undefined;
  return { ...defaults[type], libgenMirrors: orderedMirrors(working, hanging).join(',') };
}

/** The launcher reorders this list between launches, so the same set of mirrors is still ours. */
function managedMirrors(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const urls = value.split(',').map((url) => url.trim()).filter(Boolean);
  return urls.length === LIBGEN_MIRRORS.length && LIBGEN_MIRRORS.every((url) => urls.includes(url));
}

function isManagedSettings(type: string, settings: IndexerSettings): boolean {
  if (type !== 'annas-archive') return isDeepStrictEqual(settings, defaults[type]);
  return managedMirrors(settings.libgenMirrors) &&
    isDeepStrictEqual({ ...settings, libgenMirrors: defaults[type].libgenMirrors }, defaults[type]);
}

interface ManagedSource {
  id: number;
  name: string;
  baseUrl: string;
  quarantined?: boolean;
  handledTimeoutAt?: string;
}

interface SourceState {
  version: 2 | 3 | 4;
  done: string[];
  managed: Record<string, ManagedSource>;
}

function readState(file: string): SourceState {
  if (!existsSync(file)) return { version: 4, done: [], managed: {} };
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  if (Array.isArray(saved)) return { version: 2, done: saved, managed: {} };
  if (![2, 3, 4].includes(saved?.version) || !Array.isArray(saved.done) || !saved.managed || typeof saved.managed !== 'object' || Array.isArray(saved.managed)) {
    throw new Error('Invalid portable-book-sources.json');
  }
  return saved as SourceState;
}

function saveState(file: string, state: SourceState): void {
  writeFileSync(file + '.tmp', JSON.stringify(state));
  renameSync(file + '.tmp', file);
}

// The old build explicitly turned off the plugin's fallback. Only migrate its exact templates,
// once: a later opt-out, different mirrors, account or other custom settings belong to the user.
function isOldAnna(settings: IndexerSettings): boolean {
  const old = { ebookFormats, extraMirrors: '', libgenFallback: false };
  return isDeepStrictEqual(settings, old) || isDeepStrictEqual(settings, { ...old, libgenMirrors: LIBGEN_MIRRORS.join(','), flareSolverrUrl: '' });
}

function matchesDefault(row: IndexerItem, source: IndexerAdapterDescriptor, managed: ManagedSource | undefined, legacy: boolean): boolean {
  const { type, label, defaultBaseUrl } = source;
  if (row.adapterType !== type || row.name !== label || row.hasCredential || row.allowPrivateAddress ||
      row.networkProfile || row.isbnSearchDisabled || row.disabledMediaKinds.length) return false;
  const mirror = type === 'libgen' && LIBGEN_MIRRORS.includes(row.baseUrl);
  if (row.baseUrl !== defaultBaseUrl && !mirror) return false;
  if (managed) {
    // Version two saved the plugin default even when the newly created row used a different mirror.
    const wrongDefault = legacy && mirror && managed.baseUrl === defaultBaseUrl;
    if (row.name !== managed.name || (row.baseUrl !== managed.baseUrl && !wrongDefault)) return false;
  }
  if (legacy && type === 'annas-archive' && isOldAnna(row.settings)) return true;
  return isManagedSettings(type, row.settings);
}

function needsAlternative(row: IndexerItem, managed: ManagedSource): boolean {
  return row.enabled && row.lastSearchOk === false && row.searchFailureStreak >= TIMEOUT_STREAK &&
    row.lastSearchAt !== managed.handledTimeoutAt && /did not answer in time|timed out|timeout/i.test(row.lastSearchError ?? '');
}

// Use the signed adapter's real search-page test, including the host's DNS, redirect and address
// policy. A home page, HTTP 403, or even HTTP 200 with no catalogue is not proof of a working search.
// Probe before writing: BookOrbit does not allow removing an individual plugin-backed row, and a
// timed-out test for a discarded mirror must never overwrite the winning mirror's health stamp.
async function probe(
  adapter: PluginIndexerAdapter,
  config: ResolvedIndexerConfig,
  // The plugin's own type, not config.adapterType: that field is the built-in adapter union.
  signal = AbortSignal.timeout(adapter.plugin.type === 'annas-archive' ? ANNA_TEST_MS : TEST_MS),
): Promise<IndexerTestResult> {
  try {
    return await withDeadline(adapter.test(config, signal), signal);
  } catch (error) {
    return { success: false, error: signal.aborted ? config.name + ' did not answer in time' : String(error) };
  }
}

interface ProbeOutcome {
  baseUrl: string;
  result: IndexerTestResult;
  /** Mirrors that hung on their probe this launch, in the order they were tried. */
  hanging: string[];
}

async function selectEndpoint(adapter: PluginIndexerAdapter, config: ResolvedIndexerConfig, preferAlternative: boolean): Promise<ProbeOutcome> {
  const { baseUrl } = config;
  if (adapter.plugin.type !== 'libgen') return { baseUrl, result: await probe(adapter, config), hanging: [] };
  const results = new Map<string, IndexerTestResult>();
  const current = preferAlternative ? null : await probe(adapter, config);
  if (current) results.set(baseUrl, current);
  if (current && (current.success || /429|rate limit|throttl/i.test(current.error ?? ''))) {
    return { baseUrl, result: current, hanging: [] };
  }

  // Only on a failed test or repeated real search timeouts. Every remaining pinned mirror is asked
  // at the same time, each on its own deadline: a mirror that hangs must not spend the window the
  // others need, which is one request ceiling of twenty-five seconds on this host. Cancel losers as
  // soon as a usable catalogue answers. No user query is replayed.
  const stop = new AbortController();
  const attempts = LIBGEN_MIRRORS.filter((url) => url !== baseUrl).map(async (url) => {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(TEST_MS)]);
    const result = await probe(adapter, { ...config, baseUrl: url }, signal);
    results.set(url, result);
    if (!result.success) throw new Error('Mirror test failed');
    return { baseUrl: url, result };
  });
  // Every mirror whose probe hung, the configured one included: the fallback list must not lead
  // with an address that spent a whole request ceiling and answered nothing.
  const hanging = (): string[] => LIBGEN_MIRRORS.filter((url) => {
    const result = results.get(url);
    return result !== undefined && !result.success && HANGING.test(result.error ?? '');
  });
  try {
    const winner = await Promise.any(attempts);
    return { ...winner, hanging: hanging() };
  } catch {
    // A stale streak is not a reason to disable a working source if there is no better mirror.
    const result = current ?? await probe(adapter, config);
    results.set(baseUrl, result);
    return { baseUrl, result, hanging: hanging() };
  } finally {
    stop.abort();
  }
}

@Injectable()
export class PortableBookSourcesService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PortableBookSourcesService.name);

  constructor(
    private readonly indexers: IndexerConfigService,
    private readonly registry: IndexerRegistry,
    private readonly plugins: PluginLoaderService,
    private readonly repo: IndexerRepository,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const dir = process.env.APP_DATA_PATH;
    if (!dir || !['all', 'core'].includes(process.env.PORTABLE_BOOK_INDEXERS ?? '')) return;
    try {
      await this.seed(dir);
    } catch {
      this.logger.warn('Could not initialize portable book sources');
    }
  }

  async seed(dir: string): Promise<void> {
    const installed = JSON.parse(readFileSync(join(dir, 'portable-plugin-seed.json'), 'utf8'));
    if (installed?.schemaVersion !== 1) return;
    const file = join(dir, 'portable-book-sources.json');
    const state = readState(file);
    // Version four records a settled mirror only when one was actually chosen. Older files may hold
    // a stamp from a launch that found nothing, which kept a dead address in place for good.
    if (state.version < 4) {
      for (const entry of Object.values(state.managed)) delete entry.handledTimeoutAt;
    }
    const { indexers } = await this.indexers.findAll();
    const adapters = this.registry.describe().filter(({ type, version, builtIn, delivery, requiresCredential }) => {
      const entry = installed.plugins?.[type];
      return !builtIn && delivery === 'file' && !requiresCredential && Object.hasOwn(defaults, type) &&
        entry?.status === 'bundled' && entry.version === version && this.plugins.directoryForType(type) === type;
    });

    // Prefer the actual working mirror for Anna's fallback, never a URL from a custom source.
    adapters.sort((a, b) => Number(b.type === 'libgen') - Number(a.type === 'libgen'));
    const legacy = state.version === 2;
    let libgenFirst: string | undefined;
    let libgenHanging: string[] = [];
    for (const source of adapters) {
      const { type, label, defaultBaseUrl, defaultCategories } = source;
      if (!defaultBaseUrl?.startsWith('https://')) continue;
      const adapter = this.registry.require(type);
      if (!(adapter instanceof PluginIndexerAdapter)) continue;
      let managed = state.managed[type];
      let row: IndexerItem | undefined;
      if (managed) {
        row = indexers.find((item) => item.id === managed.id);
        if (!row || !matchesDefault(row, source, managed, legacy)) {
          delete state.managed[type];
          saveState(file, state);
          continue;
        }
        if (!row.enabled && !managed.quarantined) continue;
        managed.baseUrl = row.baseUrl;
      } else if (legacy && state.done.includes(type)) {
        // Old releases stored only a list, or forgot a non-default mirror on the next boot.
        // Never re-adopt a detached source after migrating to version three.
        row = indexers.find((item) => item.enabled && matchesDefault(item, source, undefined, true));
        if (!row) continue;
        managed = state.managed[type] = { id: row.id, name: row.name, baseUrl: row.baseUrl };
      } else {
        if (state.done.includes(type)) continue;
        if (indexers.some((item) => item.adapterType === type || item.name.toLowerCase() === label.toLowerCase())) {
          state.done.push(type);
          saveState(file, state);
          continue;
        }
      }

      try {
        const first = type === 'annas-archive' ? libgenFirst : undefined;
        const settings = settingsFor(type, first, libgenHanging);
        const slow = type === 'libgen' && !!row && needsAlternative(row, managed);
        // A transient, credential-free test config. Only these public file plugins can get here.
        const { baseUrl, result, hanging } = await selectEndpoint(adapter, {
          id: row?.id ?? 0, name: label, adapterType: adapter.type, baseUrl: row?.baseUrl ?? defaultBaseUrl, settings,
          managerId: null, managerPriority: null, color: null, credential: null, credentialError: null,
          allowPrivateAddress: false, networkProfile: null, categories: defaultCategories, disabledMediaKinds: [],
          isbnSearchDisabled: false, applyTrackerSeedGoals: true, seedRatioGoal: null, seedTimeMinutes: null,
          perIndexerTimeoutSeconds: 20, overallSearchBudgetSeconds: null, autoExpandCategories: false,
        }, slow);

        if (!row) {
          if (!result.success) {
            this.logger.warn(type + ' failed its live availability check; it was not added and will be retried next launch');
            continue;
          }
          const created = await this.indexers.create({ name: label, adapterType: type, baseUrl, enabled: true, allowPrivateAddress: false, settings });
          managed = state.managed[type] = { id: created.id, name: label, baseUrl };
          state.done.push(type);
        } else {
          const patch: UpdateIndexerDto = {};
          if (baseUrl !== row.baseUrl) patch.baseUrl = baseUrl;
          if (!isDeepStrictEqual(settings, row.settings)) patch.settings = settings;
          // A source this launcher disabled is turned back on as soon as it answers again. Only a
          // row in quarantine is reached here, so a source the operator switched off stays off, and
          // leaving a recovered source disabled would just hand back a dead source to find.
          if (result.success && !row.enabled) patch.enabled = true;
          if (!result.success && row.enabled) patch.enabled = false;
          if (Object.keys(patch).length) await this.indexers.update(row.id, patch);
          if (patch.baseUrl) this.logger.log('Library Genesis selected a different mirror after ' + (slow ? 'repeated search timeouts' : 'a failed test'));
          // Only a mirror that was actually replaced counts as handled: a launch that found nothing
          // usable has to look again next time, or the source keeps a dead address for good.
          if (slow && row.lastSearchAt && baseUrl !== row.baseUrl) managed.handledTimeoutAt = row.lastSearchAt;
          managed.baseUrl = baseUrl;
          if (result.success) {
            if (patch.enabled === true) this.logger.warn(type + ' answered its live check again and was re-enabled');
            delete managed.quarantined;
          } else {
            managed.quarantined = true;
            if (row.enabled) this.logger.warn(type + ' failed its live availability check and was disabled');
          }
        }
        if (type === 'libgen') {
          libgenHanging = hanging;
          // Only a mirror that answered becomes the head of Anna's fallback list.
          if (result.success && row?.enabled !== false) libgenFirst = baseUrl;
        }
        saveState(file, state);
        await this.repo.recordTestResult(managed.id, result.success, result.success ? null : (result.error ?? 'Unknown error'));
      } catch {
        this.logger.warn('Could not configure portable book source ' + type);
      }
    }
    if (state.version !== 4) {
      state.version = 4;
      saveState(file, state);
    }
  }
}
`;

const TEST_TS = `
import type { PluginIndexerConfig, PluginTestResult } from '@bookorbit/plugin-api';
import type { IndexerItem } from '@bookorbit/types';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IndexerRegistry } from './indexer-registry';
import { PluginIndexerAdapter } from './plugins/plugin-host';
import { PortableBookSourcesService } from './portable-book-sources.service';

const mirrors = ['https://libgen.li', 'https://libgen.bz', 'https://libgen.gl', 'https://libgen.la', 'https://libgen.vg'];
const anna = 'annas-archive';
const formats = 'epub,fb2,pdf,djvu,mobi,azw,azw3';
const legacyAnna = { ebookFormats: formats, extraMirrors: '', libgenFallback: false, libgenMirrors: mirrors.join(','), flareSolverrUrl: '' };
const ok = { success: true };
const failed = { success: false, error: 'The mirror answered without a results table' };
const timeout = {
  lastTestOk: true, lastSearchOk: false, searchFailureStreak: 8, lastSearchAt: '2026-12-12T10:00:00Z',
  lastSearchError: 'Library Genesis did not answer in time',
};
const origin = (type: string) => type === 'libgen' ? mirrors[0] : 'https://' + type + '.example';
let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bookorbit-book-sources-')); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function fixture(...types: string[]) {
  const file = join(dir, 'portable-book-sources.json');
  const state = () => JSON.parse(readFileSync(file, 'utf8'));
  const plugins = Object.fromEntries(types.map((type) => [type, { status: type === 'librivox' ? 'preserved' : 'bundled', version: '1.0.0' }]));
  writeFileSync(join(dir, 'portable-plugin-seed.json'), JSON.stringify({ schemaVersion: 1, plugins }));
  const test = vi.fn(async (_config: PluginIndexerConfig): Promise<PluginTestResult> => ok);
  const loader = { directoryForType: (type: string) => type };
  const registry = new IndexerRegistry([], loader as never);
  for (const type of types) {
    registry.register(new PluginIndexerAdapter({
      apiVersion: 1, type, label: type, version: '1.0.0', mediaKinds: ['ebook'], defaultBaseUrl: origin(type),
      requiresCredential: type === 'zlibrary', credentialKind: null, usesCategories: false, seedsBack: false,
      test, search: async () => [],
    }, {} as never));
  }
  const rows: IndexerItem[] = [];
  const add = (type: string, overrides: Partial<IndexerItem> = {}) => {
    const row = { id: rows.length + 1, adapterType: type, name: type, baseUrl: origin(type), enabled: true,
      disabledMediaKinds: [], hasCredential: false, allowPrivateAddress: false,
      settings: type === anna ? legacyAnna : { ebookFormats: formats }, ...overrides } as IndexerItem;
    rows.push(row);
    return row;
  };
  const legacy = (type: string, overrides: Partial<IndexerItem> = {}) => {
    const row = add(type, overrides);
    writeFileSync(file, JSON.stringify({ version: 2, done: [type], managed: {
      [type]: { id: row.id, name: type, baseUrl: origin(type) },
    } }));
    return row;
  };
  const indexers = {
    findAll: async () => ({ indexers: rows.map((row) => ({ ...row })) }),
    create: vi.fn(async (dto) => add(dto.adapterType, dto)),
    update: vi.fn(async (id, patch) => Object.assign(rows.find((row) => row.id === id)!, patch)),
  };
  const repo = { recordTestResult: vi.fn() };
  const service = new PortableBookSourcesService(indexers as never, registry, loader as never, repo as never);
  return { seed: () => service.seed(dir), rows, file, state, add, legacy, test, registry, ...indexers, ...repo };
}

it('does not leave an unremovable plugin row after a failed probe; retries on the next launch', async () => {
  const f = fixture(anna);
  f.test.mockResolvedValueOnce(failed);
  await f.seed();
  expect(f.create).not.toHaveBeenCalled();
  expect(existsSync(f.file)).toBe(false);
  await f.seed();
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.rows[0]).toMatchObject({ enabled: true, allowPrivateAddress: false, settings: {
    extraMirrors: '', libgenFallback: true, libgenMirrors: mirrors.join(','), ebookFormats: expect.stringContaining('pdf'),
  } });
});

it('only configures bundled public defaults and never takes over or recreates a user source', async () => {
  const f = fixture('zlibrary', 'libgen', 'project-gutenberg', 'librivox', 'unknown');
  f.add('project-gutenberg', { name: 'edited', enabled: false });
  f.create.mockRejectedValueOnce(new Error('DNS unavailable'));
  await f.seed();
  await f.seed();
  f.rows.length = 0;
  await f.seed();
  await f.seed();
  expect(f.create.mock.calls.map(([dto]) => dto.adapterType)).toEqual(['libgen', 'libgen']);
  expect(f.test.mock.calls.map(([config]) => config.name)).toEqual(['libgen', 'libgen']);
  expect(f.update).not.toHaveBeenCalled();
});

it('bounds an unresponsive probe even if the plugin ignores its deadline', async () => {
  const f = fixture(anna);
  const timeout = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
  f.test.mockImplementation(async () => new Promise<never>(() => {}));
  const pending = f.seed();
  await new Promise((resolve) => setImmediate(resolve));
  timeout.abort();
  await pending;
  expect(f.test).toHaveBeenCalledTimes(1);
  expect(f.create).not.toHaveBeenCalled();
});

it('does not fan out a rate-limited catalogue test', async () => {
  const f = fixture('libgen');
  f.test.mockResolvedValue({ success: false, error: 'The mirror is rate limiting us' });
  await f.seed();
  expect(f.test).toHaveBeenCalledTimes(1);
  expect(f.create).not.toHaveBeenCalled();
});

it('uses an adapter-verified mirror, remembers the selected URL on restart and tries it first for Anna', async () => {
  const f = fixture(anna, 'libgen');
  const probe = vi.spyOn(f.registry.require('libgen') as PluginIndexerAdapter, 'test');
  f.test.mockImplementation(async ({ baseUrl, name }) => name === anna || baseUrl === mirrors[1] ? ok : failed);
  await f.seed();
  expect(f.rows[0].baseUrl).toBe(mirrors[1]);
  expect(f.state().managed.libgen.baseUrl).toBe(mirrors[1]);
  expect(f.rows[1].settings).toMatchObject({ extraMirrors: '', libgenFallback: true, libgenMirrors: [mirrors[1], mirrors[0], ...mirrors.slice(2)].join(',') });
  expect(f.test.mock.calls.every(([config]) => config.credential === null && !config.allowPrivateAddress)).toBe(true);
  const alternatives = probe.mock.calls.slice(1);
  expect(alternatives.map(([config]) => config.baseUrl)).toEqual(mirrors.slice(1));
  // Each alternative gets its own deadline, so one hanging mirror cannot spend the others' window.
  expect(alternatives.every(([, signal]) => signal instanceof AbortSignal && signal.aborted)).toBe(true);
  expect(new Set(alternatives.map(([, signal]) => signal)).size).toBe(alternatives.length);
  probe.mockClear();
  await f.seed();
  expect(probe.mock.calls.map(([config]) => config.baseUrl)).toEqual([mirrors[1]]);
  expect(f.update).not.toHaveBeenCalled();
});

it('repairs the v2 default/actual mismatch and changes a passing but repeatedly timing-out mirror only once per search', async () => {
  const f = fixture('libgen');
  const row = f.legacy('libgen', { ...timeout, baseUrl: mirrors[1] });
  f.test.mockImplementation(async ({ baseUrl }) => baseUrl === mirrors[2] || baseUrl === mirrors[1] ? ok : failed);
  await f.seed();
  expect(f.test.mock.calls.map(([config]) => config.baseUrl)).not.toContain(mirrors[1]);
  expect(f.update).toHaveBeenCalledWith(row.id, { baseUrl: mirrors[2] });
  expect(f.state().managed.libgen).toMatchObject({ baseUrl: mirrors[2], handledTimeoutAt: timeout.lastSearchAt });
  expect(f.state().managed.libgen.quarantined).toBeUndefined();
  expect(row.enabled).toBe(true);
  expect(f.recordTestResult).toHaveBeenCalledWith(row.id, true, null);
  f.test.mockClear();
  await f.seed();
  expect(f.test.mock.calls.map(([config]) => config.baseUrl)).toEqual([mirrors[2]]);
  expect(row.searchFailureStreak).toBe(8);
});

it('updates the alternate catalogue after changing mirrors but never replaces a later manual choice', async () => {
  const f = fixture('libgen', anna);
  await f.seed();
  const [libgen, archive] = f.rows;
  f.test.mockImplementation(async ({ baseUrl }) => baseUrl === mirrors[0] ? failed : ok);
  await f.seed();
  expect(libgen.baseUrl).not.toBe(mirrors[0]);
  expect(archive.settings.libgenMirrors).toBe([libgen.baseUrl, ...mirrors.filter((url) => url !== libgen.baseUrl)].join(','));
  libgen.baseUrl = mirrors[4];
  archive.settings = { ...archive.settings, libgenMirrors: 'https://books.example' };
  f.test.mockClear();
  f.update.mockClear();
  await f.seed();
  await f.seed();
  expect(f.test).not.toHaveBeenCalled();
  expect(f.update).not.toHaveBeenCalled();
});

it('does not rotate for a single failure, rate limit, or when no alternative passes and the current test still succeeds', async () => {
  const f = fixture('libgen');
  const row = f.legacy('libgen', { ...timeout, searchFailureStreak: 1 });
  await f.seed();
  Object.assign(row, timeout, { lastSearchError: '429' });
  await f.seed();
  expect(f.test).toHaveBeenCalledTimes(2);
  Object.assign(row, timeout);
  f.test.mockImplementation(async ({ baseUrl }) => baseUrl === mirrors[0] ? ok : failed);
  await f.seed();
  expect(f.update).not.toHaveBeenCalled();
  expect(row.enabled).toBe(true);
});

it('does not persist a failed mirror and turns a source it disabled back on once one answers', async () => {
  const f = fixture('libgen');
  const row = f.legacy('libgen');
  f.test.mockResolvedValue(failed);
  await f.seed();
  expect(f.update).toHaveBeenCalledWith(row.id, { enabled: false });
  expect(f.state().managed.libgen).toMatchObject({ baseUrl: mirrors[0], quarantined: true });
  f.test.mockImplementation(async ({ baseUrl }) => baseUrl === mirrors[3] ? ok : failed);
  await f.seed();
  expect(row).toMatchObject({ baseUrl: mirrors[3], enabled: true });
  expect(f.state().managed.libgen.quarantined).toBeUndefined();
  expect(f.recordTestResult).toHaveBeenLastCalledWith(row.id, true, null);
  // Back in service, so the next launch simply tests it like any other source.
  f.test.mockClear();
  await f.seed();
  expect(f.test).toHaveBeenCalledTimes(1);
});

it('looks again on the next launch when no mirror answered, instead of settling a dead address', async () => {
  const f = fixture('libgen');
  const row = f.legacy('libgen', { ...timeout, baseUrl: mirrors[4] });
  f.test.mockResolvedValue({ success: false, error: 'The operation was aborted due to timeout' });
  await f.seed();
  expect(f.state().managed.libgen.handledTimeoutAt).toBeUndefined();
  expect(row.enabled).toBe(false);
  expect(f.test.mock.calls.length).toBeGreaterThan(1);
  f.test.mockClear();
  f.update.mockClear();
  f.test.mockImplementation(async ({ baseUrl }) => baseUrl === mirrors[2] ? ok : failed);
  await f.seed();
  expect(row).toMatchObject({ baseUrl: mirrors[2], enabled: true });
  expect(f.state().managed.libgen.baseUrl).toBe(mirrors[2]);
  expect(f.test.mock.calls.map(([config]) => config.baseUrl)).toContain(mirrors[2]);
});

it('leads the alternate catalogue with a mirror that answered and keeps a hanging one last', async () => {
  const f = fixture(anna, 'libgen');
  f.test.mockImplementation(async ({ baseUrl, name }) => {
    if (name === anna) return ok;
    if (baseUrl === mirrors[0]) return { success: false, error: 'The operation was aborted due to timeout' };
    if (baseUrl === mirrors[1]) return { success: false, error: 'fetch failed' };
    return baseUrl === mirrors[2] ? ok : { success: false, error: 'The operation was aborted due to timeout' };
  });
  await f.seed();
  const [libgen, archive] = f.rows;
  expect(libgen.baseUrl).toBe(mirrors[2]);
  expect(archive.settings.libgenMirrors).toBe([mirrors[2], mirrors[1], mirrors[0], mirrors[3], mirrors[4]].join(','));
});

it('never leads the alternate catalogue with a mirror that answered nothing', async () => {
  const f = fixture(anna, 'libgen');
  const archive = f.add(anna, {
    baseUrl: 'https://annas-archive.example',
    settings: { ebookFormats: formats, extraMirrors: '', libgenFallback: true, libgenMirrors: mirrors.join(','), flareSolverrUrl: '' },
  });
  const libgen = f.add('libgen', { ...timeout, baseUrl: mirrors[4] });
  writeFileSync(f.file, JSON.stringify({ version: 3, done: [anna, 'libgen'], managed: {
    [anna]: { id: archive.id, name: anna, baseUrl: archive.baseUrl },
    libgen: { id: libgen.id, name: 'libgen', baseUrl: mirrors[4] },
  } }));
  f.test.mockImplementation(async ({ name }) => name === anna
    ? { success: false, error: "Anna's Archive answered with a DDoS-Guard check" }
    : { success: false, error: 'The operation was aborted due to timeout' });
  await f.seed();
  // The configured mirror is dead, so nothing is promoted ahead of the plugin's own order.
  expect(libgen.enabled).toBe(false);
  expect(archive.settings.libgenMirrors).toBe(mirrors.join(','));
});

it('migrates the exact old Anna settings once, before the live check, and respects a later opt-out', async () => {
  const f = fixture(anna);
  const row = f.legacy(anna);
  f.test.mockImplementation(async ({ settings }) => settings?.libgenFallback ? ok : { success: false, error: 'DDoS-Guard' });
  await f.seed();
  expect(row.settings).toMatchObject({ libgenFallback: true, extraMirrors: '' });
  expect(row.enabled).toBe(true);
  expect(f.state().version).toBe(4);
  row.settings = legacyAnna;
  await f.seed();
  await f.seed();
  expect(row.settings.libgenFallback).toBe(false);
  expect(f.update).toHaveBeenCalledTimes(1);
});

it.each([
  { enabled: false }, { hasCredential: true }, { allowPrivateAddress: true }, { name: 'my source' },
  { baseUrl: 'https://books.example' }, { settings: { ...legacyAnna, languages: 'ru' } },
])('does not probe or change a customized or disabled source: %j', async (overrides) => {
  const f = fixture(anna);
  f.legacy(anna, overrides);
  await f.seed();
  await f.seed();
  expect(f.test).not.toHaveBeenCalled();
  expect(f.update).not.toHaveBeenCalled();
});
`;

export const portableBookSourcesMod = {
  id: MOD_ID,
  description: 'Test bundled direct catalogues, recover slow Library Genesis mirrors and enable Anna’s alternate catalogue.',
  apply(srcDir) {
    writeStandaloneFile(srcDir, SERVICE, SERVICE_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, SERVICE.replace('.service.ts', '.test.ts'), TEST_TS, { modId: MOD_ID });
    // Give bootstrap probes the same request cancellation as searches, without changing the
    // plugin API, the signed plugin files, or the normal Test button's deadline.
    editSource(srcDir, HOST, (source) => replaceOnce(source,
      'async test(config: ResolvedIndexerConfig) {\n    return this.guard(config, () => this.plugin.test(toPluginConfig(config), this.host(config)));',
      'async test(config: ResolvedIndexerConfig, signal?: AbortSignal) {\n    return this.guard(config, () => this.plugin.test(toPluginConfig(config), this.host(config, signal)));',
      { modId: MOD_ID, file: HOST, marker: 'this.plugin.test(toPluginConfig(config), this.host(config, signal))' }));
    editSource(srcDir, MODULE, (source) => replaceOnce(addImport(source, IMPORT), /^(\s*)IndexerConfigService,\s*$/m,
      '$&\n$1PortableBookSourcesService,', { modId: MOD_ID, file: MODULE, marker: 'PortableBookSourcesService,' }));
  },
  verify(srcDir) {
    const { text } = readSource(srcDir, MODULE);
    const service = readSource(srcDir, SERVICE).text;
    if (!text.includes(IMPORT) || !/providers:\s*\[[\s\S]*?\bPortableBookSourcesService,/.test(text) ||
        !readSource(srcDir, HOST).text.includes('this.plugin.test(toPluginConfig(config), this.host(config, signal))') ||
        !service.includes('await this.indexers.create(') || !service.includes('withDeadline(adapter.test(config, signal), signal)') ||
        !service.includes('libgenFallback: true') || !service.includes('failed its live availability check and was disabled') ||
        !service.includes('answered its live check again and was re-enabled') || !service.includes('baseUrl !== row.baseUrl) managed.handledTimeoutAt')) {
      throw new Error(`[mod:${MOD_ID}] Direct book source setup is missing`);
    }
  },
};
