// An installed adapter is not a search source. Register only untouched, bundled
// public plugins, through the same URL/settings validation as the admin form.
import { addImport, editSource, readSource, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'portable-book-sources';
const MODULE = 'server/src/modules/book-request/book-request.module.ts';
const SERVICE = 'server/src/modules/book-request/indexers/portable-book-sources.service.ts';
const IMPORT = "import { PortableBookSourcesService } from './indexers/portable-book-sources.service';";

const SERVICE_TS = `
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IndexerConfigService } from './indexer-config.service';
import { IndexerRegistry } from './indexer-registry';
import { PluginLoaderService } from './plugins/plugin-loader.service';

// Z-Library needs a user-chosen API origin and a credential, entered in BookOrbit.
// Do not automatically send an optional Anna's membership key to additional mirrors.
const ebookFormats = 'epub,fb2,pdf,djvu,mobi,azw,azw3';
const defaults: Record<string, Record<string, unknown>> = {
  'annas-archive': { ebookFormats, extraMirrors: '', libgenFallback: false },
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
  ) {}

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
          name: label, adapterType: type, baseUrl: defaultBaseUrl, enabled: false, allowPrivateAddress: false, settings: defaults[type],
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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    const service = new PortableBookSourcesService(indexers as never, registry as never, { directoryForType: () => 'annas-archive' } as never);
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
    const service = new PortableBookSourcesService(indexers as never, registry as never, loader as never);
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
