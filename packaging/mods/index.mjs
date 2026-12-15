// Registry and runner for conflict-free portable modifications applied to upstream BookOrbit.
//
// Why mods instead of static unified-diff .patch files:
//   Upstream BookOrbit releases frequently. A static .patch breaks as soon as an unrelated import
//   or neighbouring line moves (for instance, v3.8.0 broke a v3.7.0 unified diff in library.service.ts).
//   Portable mods keep custom logic in standalone files and attach to upstream via symbol-anchored
//   hooks, then export a complete `git diff` patch artifact at build time for license compliance.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { portableBookSourcesMod } from './portable-book-sources.mjs';
import { portableGoodreadsFallbackMod } from './portable-goodreads-fallback.mjs';
import { portableGoodreadsProxyMod } from './portable-goodreads-proxy.mjs';
import { portableProwlarrMod } from './portable-prowlarr.mjs';
import { portableReleaseSearchMod } from './portable-release-search.mjs';
import { portableSourceStatusMod } from './portable-source-status.mjs';
import { portableSeriesBooksMod } from './portable-series-books.mjs';
import { portableUpNextSeriesMod } from './portable-up-next-series.mjs';
import { portableUpdateSourceMod } from './portable-update-source.mjs';
import { portableZlibraryMod } from './portable-zlibrary.mjs';
import { windowsDrivesMod } from './windows-drives.mjs';
import { windowsPluginPathMod } from './windows-plugin-path.mjs';

const MODS_DIR = path.dirname(fileURLToPath(import.meta.url));

export const PORTABLE_MODS = [
  windowsDrivesMod, portableUpdateSourceMod, windowsPluginPathMod, portableProwlarrMod, portableBookSourcesMod, portableGoodreadsFallbackMod, portableGoodreadsProxyMod, portableReleaseSearchMod, portableSourceStatusMod, portableSeriesBooksMod, portableUpNextSeriesMod,
  // Last: it wraps the descriptor list the other sources read from `IndexerRegistry.describe()`.
  portableZlibraryMod,
];

export function listModEngineFiles() {
  return fs
    .readdirSync(MODS_DIR)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => path.join(MODS_DIR, name));
}

export function applyPortableMods(srcDir, options = {}) {
  const applied = [];
  for (const mod of PORTABLE_MODS) {
    mod.apply(srcDir, options);
    mod.verify(srcDir, options);
    applied.push({ id: mod.id, description: mod.description });
  }
  return applied;
}

export function verifyPortableMods(srcDir, options = {}) {
  for (const mod of PORTABLE_MODS) {
    mod.verify(srcDir, options);
  }
}

/**
 * Generates a complete, `git apply`-compatible unified diff of every change (both edited upstream
 * files and newly added standalone files) against `HEAD` of `srcDir`.
 */
export async function exportPortableDiff(srcDir, outFile, runGit) {
  await runGit(['-C', srcDir, 'add', '-N', '.'], { quiet: true });
  let diffResult;
  try {
    diffResult = await runGit(['-C', srcDir, '-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', 'HEAD'], {
      quiet: true,
      logOutput: false,
    });
  } finally {
    await runGit(['-C', srcDir, 'reset', '-q'], { allowFail: true, quiet: true });
  }
  const normalized = `${diffResult.output.replace(/\r\n/g, '\n').trimEnd()}\n`;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, normalized, 'utf8');
  const sha256 = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  return { file: path.basename(outFile), path: outFile, sha256 };
}
