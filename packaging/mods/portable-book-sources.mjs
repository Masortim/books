// An installed adapter is not a search source. Register only untouched, bundled
// public plugins, through the same URL/settings validation as the admin form.
import { addImport, editSource, readSource, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'portable-book-sources';
const MODULE = 'server/src/modules/book-request/book-request.module.ts';
const SERVICE = 'server/src/modules/book-request/indexers/portable-book-sources.service.ts';
const IMPORT = "import { PortableBookSourcesService } from './indexers/portable-book-sources.service';";

const SERVICE_TS = `
import { Injectable, Logger, Optional, type OnApplicationBootstrap } from '@nestjs/common';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IndexerConfigService } from './indexer-config.service';
import { IndexerRegistry } from './indexer-registry';
import { PluginLoaderService } from './plugins/plugin-loader.service';

// Z-Library needs a user-chosen API origin and a credential, entered in BookOrbit.
// Do not automatically send an optional Anna's membership key to additional mirrors.
const ebookFormats = 'epub,fb2,pdf,djvu,mobi,azw,azw3';
// Library Genesis mirrors share one catalogue, so a dead default mirror (libgen.li, ...) must not
// disable the whole source. These are probed at seed time and the first reachable one is used.
// The same list backs Anna's Archive Library Genesis fallback when that is enabled.
const LIBGEN_MIRRORS = ['https://libgen.li', 'https://libgen.bz', 'https://libgen.gl', 'https://libgen.la', 'https://libgen.vg'];
// A FlareSolverr instance lets Anna's Archive pass its DDoS-Guard wall directly. Leave empty to rely
// on the Library Genesis fallback; set PORTABLE_ANNAS_FLARESOLVERR_URL to enable it in one place.
const annasFlareSolverrUrl = (process.env.PORTABLE_ANNAS_FLARESOLVERR_URL ?? '').trim();
const MIRRORS: Record<string, string[]> = { libgen: LIBGEN_MIRRORS };
type MirrorResolver = (candidates: string[]) => Promise<string | null>;

/**
 * Probe each candidate origin and return the first that answers, or null if none do. A dead mirror
 * throws (DNS failure, refused connection, timeout); a live one returns a status, so one 4s budget
 * covers every candidate in parallel. Kept standalone so it can be injected in tests.
 */
const defaultMirrorResolver: MirrorResolver = async (candidates) => {
  const probe = async (url: string): Promise<boolean> => {
    const signal = AbortSignal.timeout(4000);
    try {
      const response = await fetch(url, { method: 'GET', signal, headers: { 'user-agent': 'Mozilla/5.0' } });
      response.body?.cancel().catch(() => {});
      return response.status < 500;
    } catch {
      return false;
    }
  };
  const results = await Promise.all(candidates.map(async (url) => ({ url, ok: await probe(url) })));
  return results.find((result) => result.ok)?.url ?? null;
};

const defaults: Record<string, Record<string, unknown>> = {
  'annas-archive': { ebookFormats, extraMirrors: '', libgenFallback: false, libgenMirrors: LIBGEN_MIRRORS.join(','), flareSolverrUrl: annasFlareSolverrUrl },
  libgen: { ebookFormats },
  'project-gutenberg': {},
  librivox: {},
};

interface ManagedSource {
  id: number;
  name: string;
  baseUrl: string;
  quarantined?: boolean;
}

interface SourceState {
  version: 2;
  done: string[];
  managed: Record<string, ManagedSource>;
}

function readState(file: string): SourceState {
  if (!existsSync(file)) return { version: 2, done: [], managed: {} };
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  // Version one was just the list of types already offered. Keep it intact and infer ownership
  // only for an exact, enabled default row; renamed, disabled and otherwise edited rows are skipped.
  if (Array.isArray(saved)) return { version: 2, done: saved, managed: {} };
  if (saved?.version !== 2 || !Array.isArray(saved.done) || !saved.managed || typeof saved.managed !== 'object' || Array.isArray(saved.managed)) {
    throw new Error('Invalid portable-book-sources.json');
  }
  return saved as SourceState;
}

function saveState(file: string, state: SourceState): void {
  writeFileSync(file + '.tmp', JSON.stringify(state));
  renameSync(file + '.tmp', file);
}

function withSourceTestTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('source test exceeded 10 seconds')), 10_000);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

@Injectable()
export class PortableBookSourcesService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PortableBookSourcesService.name);

  constructor(
    private readonly indexers: IndexerConfigService,
    private readonly registry: IndexerRegistry,
    private readonly plugins: PluginLoaderService,
    @Optional() private readonly resolver: MirrorResolver = defaultMirrorResolver,
  ) {}

  /** Resolve a reachable base URL for adapter types that share a mirror set, else keep the default. */
  private async resolveMirror(adapterType: string, defaultBaseUrl: string): Promise<string> {
    const candidates = MIRRORS[adapterType];
    if (!candidates?.length || !this.resolver) return defaultBaseUrl;
    const ordered = [defaultBaseUrl, ...candidates.filter((url) => url !== defaultBaseUrl)];
    const next = await this.resolver(ordered);
    return next ?? defaultBaseUrl;
  }

  /**
   * If the current mirror is dead but another answers, switch to it instead of disabling the source.
   * Returns true when a working mirror was applied (the source is left disabled, like any recovered one).
   */
  private async healMirror(
    adapterType: string,
    row: { id: number; baseUrl: string },
    managed: ManagedSource,
    state: SourceState,
    file: string,
  ): Promise<boolean> {
    if (!MIRRORS[adapterType]?.length || !this.resolver) return false;
    const next = await this.resolver([row.baseUrl, ...MIRRORS[adapterType].filter((url) => url !== row.baseUrl)]);
    if (!next || next === row.baseUrl) return false;
    const original = managed.baseUrl;
    try {
      await this.indexers.update(row.id, { baseUrl: next });
    } catch {
      return false;
    }
    row.baseUrl = next;
    try {
      await withSourceTestTimeout(this.indexers.test(row.id));
      managed.baseUrl = next;
      managed.quarantined = true;
      saveState(file, state);
      this.logger.warn(adapterType + ' is reachable again on a different mirror; it remains disabled until you enable it');
      return true;
    } catch {
      // The new mirror also fails: roll the base URL back so the user keeps the last known state.
      try { await this.indexers.update(row.id, { baseUrl: original }); } catch { /* keep */ }
      row.baseUrl = original;
      return false;
    }
  }

  async onApplicationBootstrap(): Promise<void> {
    const dir = process.env.APP_DATA_PATH;
    if (!dir || !['all', 'core'].includes(process.env.PORTABLE_BOOK_INDEXERS ?? '')) return;
    // Test from the same machine/network that will search. Keep startup ordered so a dead default
    // endpoint is never briefly exposed to the first user search before it can be quarantined.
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
    const installedTypes = new Set<string>(state.done);
    const described = this.registry.describe();
    const { indexers } = await this.indexers.findAll();

    // Upgrade legacy state only for a still-enabled row with the original name and adapter type.
    // A renamed or disabled source remains the user's decision and is not managed here.
    let migrated = false;
    for (const { type, label } of described) {
      if (!installedTypes.has(type) || state.managed[type]) continue;
      const row = indexers.find((candidate) => candidate.adapterType === type && candidate.name === label && candidate.enabled);
      if (row) {
        state.managed[type] = { id: row.id, name: row.name, baseUrl: row.baseUrl };
        migrated = true;
      }
    }
    if (migrated) saveState(file, state);

    // Re-test prior auto-added rows from the user's network on every launch. On recovery we report
    // availability but leave the switch off; a deliberate manual disable is never undone.
    for (const [type, managed] of Object.entries(state.managed)) {
      const row = indexers.find((candidate) => candidate.id === managed.id);
      if (!row || row.adapterType !== type || row.name !== managed.name || row.baseUrl !== managed.baseUrl) {
        delete state.managed[type];
        saveState(file, state);
        continue;
      }
      if (!row.enabled && !managed.quarantined) continue;
      try {
        await withSourceTestTimeout(this.indexers.test(row.id));
        if (managed.quarantined) {
          delete managed.quarantined;
          saveState(file, state);
          this.logger.warn(type + ' is reachable again; it remains disabled until you enable it');
        }
      } catch {
        if (row.enabled) {
          const healed = await this.healMirror(type, row, managed, state, file);
          if (!healed) {
            try {
              await this.indexers.update(row.id, { enabled: false });
              managed.quarantined = true;
              saveState(file, state);
              this.logger.warn(type + ' failed its live availability check and was disabled');
            } catch {
              this.logger.warn(type + ' failed its live availability check; could not disable it');
            }
          }
        }
      }
    }

    const adapters = described.filter(({ type, version, builtIn, delivery, requiresCredential }) => {
      const entry = installed.plugins?.[type];
      return !builtIn && delivery === 'file' && !requiresCredential && !installedTypes.has(type) && Object.hasOwn(defaults, type) &&
        entry?.status === 'bundled' && entry.version === version && this.plugins.directoryForType(type) === type;
    });
    for (const { type, label, defaultBaseUrl } of adapters) {
      if (!defaultBaseUrl?.startsWith('https://')) continue;
      if (indexers.some((row) => row.adapterType === type || row.name.toLowerCase() === label.toLowerCase())) {
        // Existing rows, including renamed or disabled ones, belong to the user.
        state.done.push(type);
        saveState(file, state);
        continue;
      }
      let created: { id: number } | null = null;
      try {
        created = await this.indexers.create({
          name: label, adapterType: type, baseUrl: await this.resolveMirror(type, defaultBaseUrl), enabled: false, allowPrivateAddress: false, settings: defaults[type],
        });
        await withSourceTestTimeout(this.indexers.test(created.id));
        await this.indexers.update(created.id, { enabled: true });
      } catch {
        if (created) {
          try {
            await this.indexers.remove(created.id);
          } catch {
            // If deletion failed, the disabled row is still safe and can be tested next launch.
          }
        }
        this.logger.warn(type + ' failed its live availability check; it was not added and will be retried next launch');
        continue;
      }
      state.done.push(type);
      state.managed[type] = { id: created.id, name: label, baseUrl: defaultBaseUrl };
      installedTypes.add(type);
      saveState(file, state);
    }
  }
}
`;

const TEST_TS = `
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PortableBookSourcesService } from './portable-book-sources.service';

it('does not persist or enable a direct source when its live endpoint test fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bookorbit-book-sources-'));
  try {
    writeFileSync(join(dir, 'portable-plugin-seed.json'), JSON.stringify({ schemaVersion: 1, plugins: {
      'annas-archive': { status: 'bundled', version: '1.0.0' },
    } }));
    const registry = { describe: () => [{
      type: 'annas-archive', version: '1.0.0', label: 'Anna', delivery: 'file', requiresCredential: false, defaultBaseUrl: 'https://example.com',
    }] };
    const indexers = {
      findAll: vi.fn().mockResolvedValue({ indexers: [] }),
      create: vi.fn().mockResolvedValue({ id: 42 }),
      test: vi.fn().mockRejectedValue(new Error('network unavailable')),
      update: vi.fn(),
      remove: vi.fn().mockResolvedValue({}),
    };
    const service = new PortableBookSourcesService(indexers as never, registry as never, { directoryForType: () => 'annas-archive' } as never, (async () => null) as never);
    await service.seed(dir);
    expect(indexers.create).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(indexers.test).toHaveBeenCalledWith(42);
    expect(indexers.update).not.toHaveBeenCalled();
    expect(indexers.remove).toHaveBeenCalledWith(42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('configures only untouched public plugins, retries a failed origin and remembers user decisions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bookorbit-book-sources-'));
  try {
    const types = ['annas-archive', 'zlibrary', 'libgen', 'project-gutenberg', 'librivox', 'unknown'];
    const plugins = Object.fromEntries(types.map((type) => [type, { status: type === 'librivox' ? 'preserved' : 'bundled', version: '1.0.0' }]));
    writeFileSync(join(dir, 'portable-plugin-seed.json'), JSON.stringify({ schemaVersion: 1, plugins }));
    const registry = { describe: () => types.map((type) => ({
      type, version: '1.0.0', label: type, delivery: 'file', requiresCredential: type === 'zlibrary', defaultBaseUrl: 'https://example.com',
    })) };
    const loader = { directoryForType: (type: string) => type };
    const indexers = {
      findAll: vi.fn().mockResolvedValueOnce({ indexers: [{ id: 12, name: 'edited', adapterType: 'project-gutenberg', enabled: false }] })
        .mockResolvedValue({ indexers: [] }),
      create: vi.fn().mockRejectedValueOnce(new Error('DNS unavailable')).mockResolvedValue({ id: 99 }),
      test: vi.fn().mockResolvedValue({ success: true }),
      update: vi.fn().mockResolvedValue({}),
      remove: vi.fn().mockResolvedValue({}),
    };
    const service = new PortableBookSourcesService(indexers as never, registry as never, loader as never, (async () => null) as never);
    await service.seed(dir);
    expect(indexers.create.mock.calls.map(([dto]) => dto.adapterType)).toEqual(['annas-archive', 'libgen']);
    expect(indexers.create.mock.calls[0][0]).toMatchObject({
      enabled: false, allowPrivateAddress: false, settings: { extraMirrors: '', libgenFallback: false, ebookFormats: expect.stringContaining('pdf') },
    });
    expect(indexers.test).toHaveBeenCalledWith(99);
    expect(indexers.update).toHaveBeenCalledWith(99, { enabled: true });
    // A deleted, renamed or disabled source is not offered again, even after restart.
    await service.seed(dir);
    await service.seed(dir);
    expect(indexers.create.mock.calls.map(([dto]) => dto.adapterType)).toEqual(['annas-archive', 'libgen', 'annas-archive']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('uses the first reachable Library Genesis mirror when the default one is unreachable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bookorbit-book-sources-'));
  try {
    writeFileSync(join(dir, 'portable-plugin-seed.json'), JSON.stringify({ schemaVersion: 1, plugins: {
      libgen: { status: 'bundled', version: '1.0.0' },
    } }));
    const registry = { describe: () => [{ type: 'libgen', version: '1.0.0', label: 'LibGen', delivery: 'file', requiresCredential: false, defaultBaseUrl: 'https://libgen.li' }] };
    const indexers = {
      findAll: vi.fn().mockResolvedValue({ indexers: [] }),
      create: vi.fn().mockResolvedValue({ id: 7 }),
      test: vi.fn().mockResolvedValue({ success: true }),
      update: vi.fn().mockResolvedValue({}),
      remove: vi.fn().mockResolvedValue({}),
    };
    const resolver = vi.fn().mockImplementation(async (urls) => urls.find((u) => u === 'https://libgen.bz') ?? null);
    const service = new PortableBookSourcesService(indexers as never, registry as never, { directoryForType: () => 'libgen' } as never, resolver as never);
    await service.seed(dir);
    expect(indexers.create).toHaveBeenCalledTimes(1);
    expect(indexers.create.mock.calls[0][0].baseUrl).toBe('https://libgen.bz');
    expect(indexers.update).toHaveBeenCalledWith(7, { enabled: true });
    expect(resolver).toHaveBeenCalled();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('heals an already-managed Library Genesis source by switching to a working mirror instead of disabling it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bookorbit-book-sources-'));
  try {
    const state = { version: 2, done: ['libgen'], managed: { libgen: { id: 5, name: 'LibGen', baseUrl: 'https://libgen.li' } } };
    writeFileSync(join(dir, 'portable-plugin-seed.json'), JSON.stringify({ schemaVersion: 1, plugins: { libgen: { status: 'bundled', version: '1.0.0' } } }));
    writeFileSync(join(dir, 'portable-book-sources.json'), JSON.stringify(state));
    const registry = { describe: () => [{ type: 'libgen', version: '1.0.0', label: 'LibGen', delivery: 'file', requiresCredential: false, defaultBaseUrl: 'https://libgen.li' }] };
    const indexers = {
      findAll: vi.fn().mockResolvedValue({ indexers: [{ id: 5, name: 'LibGen', adapterType: 'libgen', baseUrl: 'https://libgen.li', enabled: true }] }),
      create: vi.fn(),
      test: vi.fn().mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue({ success: true }),
      update: vi.fn().mockResolvedValue({}),
      remove: vi.fn().mockResolvedValue({}),
    };
    const resolver = vi.fn().mockImplementation(async (urls) => urls.find((u) => u === 'https://libgen.bz') ?? null);
    const service = new PortableBookSourcesService(indexers as never, registry as never, { directoryForType: () => 'libgen' } as never, resolver as never);
    await service.seed(dir);
    expect(indexers.update).toHaveBeenCalledWith(5, { baseUrl: 'https://libgen.bz' });
    const saved = JSON.parse(readFileSync(join(dir, 'portable-book-sources.json'), 'utf8'));
    expect(saved.managed.libgen.baseUrl).toBe('https://libgen.bz');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
`;

export const portableBookSourcesMod = {
  id: MOD_ID,
  description: 'Probe bundled direct-source endpoints before enabling and quarantine failed auto-managed defaults.',
  apply(srcDir) {
    writeStandaloneFile(srcDir, SERVICE, SERVICE_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, SERVICE.replace('.service.ts', '.test.ts'), TEST_TS, { modId: MOD_ID });
    editSource(srcDir, MODULE, (source) => replaceOnce(addImport(source, IMPORT), /^(\s*)IndexerConfigService,\s*$/m,
      '$&\n$1PortableBookSourcesService,', { modId: MOD_ID, file: MODULE, marker: 'PortableBookSourcesService,' }));
  },
  verify(srcDir) {
    const { text } = readSource(srcDir, MODULE);
    if (!text.includes(IMPORT) || !/providers:\s*\[[\s\S]*?\bPortableBookSourcesService,/.test(text) ||
        !readSource(srcDir, SERVICE).text.includes('await this.indexers.create(') ||
        !readSource(srcDir, SERVICE).text.includes('withSourceTestTimeout(this.indexers.test(created.id))') ||
        !readSource(srcDir, SERVICE).text.includes('failed its live availability check and was disabled')) {
      throw new Error(`[mod:${MOD_ID}] Direct book source setup is missing`);
    }
  },
};
