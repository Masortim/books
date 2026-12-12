// Register a provider in the real BookOrbit app. A bare SQL INSERT does not
// discover any sources: only IndexerManagerService.sync imports Torznab/Newznab.
import { addImport, editSource, readSource, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'portable-prowlarr';
const MODULE = 'server/src/modules/book-request/book-request.module.ts';
const SERVICE = 'server/src/modules/book-request/indexers/portable-prowlarr.service.ts';
const IMPORT = "import { PortableProwlarrService } from './indexers/portable-prowlarr.service';";

const SERVICE_TS = `
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RequestIndexerManagerRow } from '../../../db/schema';
import { RequestCredentialService } from '../request-credential.service';
import { IndexerManagerRepository } from './indexer-manager.repository';
import { IndexerManagerService } from './indexer-manager.service';

type Connection = Pick<RequestIndexerManagerRow, 'baseUrl' | 'credentialsEnc' | 'allowPrivateAddress'>;
type Seed = Connection & { bundled: boolean };

// Keep only an ownership fingerprint on disk, never a second copy of the credential.
function fingerprint(row: Connection): string {
  return createHash('sha256').update(JSON.stringify([row.baseUrl, row.credentialsEnc, row.allowPrivateAddress])).digest('hex');
}

@Injectable()
export class PortableProwlarrService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PortableProwlarrService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly repo: IndexerManagerRepository,
    private readonly managers: IndexerManagerService,
    private readonly credentials: RequestCredentialService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const raw = process.env.PORTABLE_PROWLARR_SEED;
    delete process.env.PORTABLE_PROWLARR_SEED;
    if (!process.env.APP_DATA_PATH) return;
    try {
      const state = join(process.env.APP_DATA_PATH, 'portable-prowlarr.json');
      const previous = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : null;
      let row = previous ? await this.repo.findRowById(previous.id) : undefined;
      // A user may have deleted the manager, edited it or replaced its connection.
      if (previous && (!row || fingerprint(row) !== previous.fingerprint)) return;
      if (!raw) {
        if (row && previous.bundled) await this.repo.setSourcesAvailable(row.id, false);
        return;
      }
      const { bundled, baseUrl, credentialsEnc, allowPrivateAddress } = JSON.parse(raw) as Seed;
      const connection = { baseUrl, credentialsEnc, allowPrivateAddress };
      if (!row) {
        const existing = await this.repo.findAll();
        if (existing.some(({ manager }) => manager.name.toLowerCase() === 'prowlarr' || manager.baseUrl === baseUrl)) return;
        row = await this.repo.create({ name: 'Prowlarr', type: 'prowlarr', ...connection });
      } else if (row.baseUrl !== baseUrl || row.allowPrivateAddress !== allowPrivateAddress ||
                 this.credentials.decrypt(row.credentialsEnc) !== this.credentials.decrypt(credentialsEnc)) {
        // Do not send a new key to sources at the old address during a port change.
        await this.repo.setSourcesAvailable(row.id, false);
        row = await this.repo.update(row.id, connection);
      }
      if (!row) return;
      const id = row.id;
      const signature = fingerprint(row);
      if (signature !== previous?.fingerprint || bundled !== previous?.bundled) {
        writeFileSync(state, JSON.stringify({ id, fingerprint: signature, bundled }));
      }
      const sync = async () => {
        try {
          const current = await this.repo.findRowById(id);
          if (current?.enabled && fingerprint(current) === signature) await this.managers.sync(id);
        } catch {
          // BookOrbit records the sync failure; retry without delaying the server indefinitely.
          this.logger.warn('Portable Prowlarr sync failed; will retry');
        }
      };
      if (bundled) await sync();
      else void sync(); // an unavailable external installation must not block startup
      this.timer = setInterval(() => void sync(), 5 * 60_000);
      this.timer.unref();
    } catch {
      this.logger.warn('Could not configure the portable Prowlarr manager');
    }
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }
}
`;

export const portableProwlarrMod = {
  id: MOD_ID,
  description: 'Connect and sync the launcher-managed Prowlarr using BookOrbit’s native indexer manager.',
  apply(srcDir) {
    writeStandaloneFile(srcDir, SERVICE, SERVICE_TS, { modId: MOD_ID });
    editSource(srcDir, MODULE, (source) => replaceOnce(addImport(source, IMPORT), /^(\s*)IndexerManagerService,\s*$/m,
      '$&\n$1PortableProwlarrService,', { modId: MOD_ID, file: MODULE, marker: 'PortableProwlarrService,' }));
  },
  verify(srcDir) {
    const { text } = readSource(srcDir, MODULE);
    if (!text.includes(IMPORT) || !/providers:\s*\[[\s\S]*?\bPortableProwlarrService,/.test(text) ||
        !readSource(srcDir, SERVICE).text.includes('await this.managers.sync(id)')) {
      throw new Error(`[mod:${MOD_ID}] BookOrbit Prowlarr sync provider is missing`);
    }
  },
};
