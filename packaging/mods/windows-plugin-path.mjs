// Mod: windows-plugin-path
//
// Uses platform-aware containment checks when BookOrbit loads plugins from app data. The upstream
// string-prefix guard hard-codes '/', so every plugin is rejected on Windows paths that use '\\'.
import fs from 'node:fs';
import path from 'node:path';

import { editSource, replaceOnce } from './helpers.mjs';

const MOD_ID = 'windows-plugin-path';
const LOADER = 'server/src/modules/book-request/indexers/plugins/plugin-loader.service.ts';
const PATH_IMPORT = "import { isAbsolute, join, relative, resolve, sep } from 'node:path';";
const SAFE_PATH_CHECK = `    const root = resolve(this.root);
    const base = resolve(root, directory);
    // Use relative() and the host separator: a '/' prefix rejects every plugin on Windows.
    const relativeBase = relative(root, base);
    if (!relativeBase || relativeBase === '..' || relativeBase.startsWith(\`..\${sep}\`) || isAbsolute(relativeBase)) {
      throw new Error('that plugin path escapes the plugin directory');
    }`;

export const windowsPluginPathMod = {
  id: MOD_ID,
  description: 'Loads bundled and user-installed indexer plugins safely on Windows as well as POSIX paths.',

  apply(srcDir) {
    editSource(srcDir, LOADER, (source) => {
      let out = replaceOnce(source, "import { join, resolve } from 'node:path';", PATH_IMPORT, {
        modId: MOD_ID,
        file: LOADER,
        step: 'path-import',
        marker: PATH_IMPORT,
      });
      out = replaceOnce(
        out,
        `    const base = resolve(this.root, directory);\n    // A plugin directory is named, never traversed into from outside its own root.\n    if (!base.startsWith(resolve(this.root) + '/')) throw new Error('that plugin path escapes the plugin directory');`,
        SAFE_PATH_CHECK,
        {
          modId: MOD_ID,
          file: LOADER,
          step: 'plugin-path-containment',
          marker: 'const relativeBase = relative(root, base);',
        },
      );
      return out;
    });
  },

  verify(srcDir) {
    const file = path.join(srcDir, ...LOADER.split('/'));
    const source = fs.readFileSync(file, 'utf8');
    for (const marker of [PATH_IMPORT, 'const relativeBase = relative(root, base);', "throw new Error('that plugin path escapes the plugin directory');"]) {
      if (!source.includes(marker)) throw new Error(`[mod:${MOD_ID}] ${LOADER}: missing ${marker}`);
    }
    if (source.includes("base.startsWith(resolve(this.root) + '/')")) {
      throw new Error(`[mod:${MOD_ID}] ${LOADER}: the POSIX-only plugin path guard is still present`);
    }
  },
};
