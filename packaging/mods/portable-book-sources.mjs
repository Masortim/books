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

@Injectable()
export class PortableBookSourcesService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PortableBookSourcesService.name);

  constructor(
    private readonly indexers: IndexerConfigService,
    private readonly registry: IndexerRegistry,
    private readonly plugins: PluginLoaderService,
  ) {}

  onApplicationBootstrap(): void {
    const dir = process.env.APP_DATA_PATH;
    if (!dir || !['all', 'core'].includes(process.env.PORTABLE_BOOK_INDEXERS ?? '')) return;
    // DNS validation can take a while offline. Neither startup nor Prowlarr depends on it.
    void this.seed(dir).catch(() => this.logger.warn('Could not initialize portable book sources'));
  }

  async seed(dir: string): Promise<void> {
    const installed = JSON.parse(readFileSync(join(dir, 'portable-plugin-seed.json'), 'utf8'));
    if (installed?.schemaVersion !== 1) return;
    const file = join(dir, 'portable-book-sources.json');
    const done = new Set<string>(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []);
    const adapters = this.registry.describe().filter(({ type, version, builtIn, delivery, requiresCredential }) => {
      const entry = installed.plugins?.[type];
      return !builtIn && delivery === 'file' && !requiresCredential && !done.has(type) && Object.hasOwn(defaults, type) &&
        entry?.status === 'bundled' && entry.version === version && this.plugins.directoryForType(type) === type;
    });
    if (!adapters.length) return;
    const { indexers } = await this.indexers.findAll();
    for (const { type, label, defaultBaseUrl } of adapters) {
      if (!defaultBaseUrl?.startsWith('https://')) continue;
      if (!indexers.some((row) => row.adapterType === type || row.name.toLowerCase() === label.toLowerCase())) {
        try {
          await this.indexers.create({
            name: label, adapterType: type, baseUrl: defaultBaseUrl, enabled: true, allowPrivateAddress: false, settings: defaults[type],
          });
        } catch {
          this.logger.warn('Could not initialize ' + type + '; will retry on next launch');
          continue;
        }
      }
      // Existing rows (including renamed or disabled ones) belong to the user. A later
      // deletion must not create a new row or send searches to that domain again.
      done.add(type);
      writeFileSync(file + '.tmp', JSON.stringify([...done]));
      renameSync(file + '.tmp', file);
    }
  }
}
`;

const TEST_TS = `
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PortableBookSourcesService } from './portable-book-sources.service';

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
      findAll: vi.fn().mockResolvedValueOnce({ indexers: [{ name: 'edited', adapterType: 'project-gutenberg', enabled: false }] })
        .mockResolvedValue({ indexers: [] }),
      create: vi.fn().mockRejectedValueOnce(new Error('DNS unavailable')).mockResolvedValue({}),
    };
    const service = new PortableBookSourcesService(indexers as never, registry as never, loader as never);
    await service.seed(dir);
    expect(indexers.create.mock.calls.map(([dto]) => dto.adapterType)).toEqual(['annas-archive', 'libgen']);
    expect(indexers.create.mock.calls[0][0]).toMatchObject({
      enabled: true, allowPrivateAddress: false, settings: { extraMirrors: '', libgenFallback: false, ebookFormats: expect.stringContaining('pdf') },
    });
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
  description: 'Set up credential-free bundled direct book sources once, keeping operator changes.',
  apply(srcDir) {
    writeStandaloneFile(srcDir, SERVICE, SERVICE_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, SERVICE.replace('.service.ts', '.test.ts'), TEST_TS, { modId: MOD_ID });
    editSource(srcDir, MODULE, (source) => replaceOnce(addImport(source, IMPORT), /^(\s*)IndexerConfigService,\s*$/m,
      '$&\n$1PortableBookSourcesService,', { modId: MOD_ID, file: MODULE, marker: 'PortableBookSourcesService,' }));
  },
  verify(srcDir) {
    const { text } = readSource(srcDir, MODULE);
    if (!text.includes(IMPORT) || !/providers:\s*\[[\s\S]*?\bPortableBookSourcesService,/.test(text) ||
        !readSource(srcDir, SERVICE).text.includes('await this.indexers.create(')) {
      throw new Error(`[mod:${MOD_ID}] Direct book source setup is missing`);
    }
  },
};
