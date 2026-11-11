// Mod: windows-drives
//
// Lets the portable Windows build browse, add, scan and serve library folders on ANY local drive,
// not only the drive where the portable application sits.
//
// All non-trivial logic and tests live in standalone files (`portable-windows-drives.ts` on the
// server, `portable-windows-paths.ts` on the web client) that do not exist upstream, so upstream
// edits to neighbouring imports, methods or test files never cause merge conflicts. Existing
// upstream files receive only surgical, declaration-anchored delegation hooks.
import fs from 'node:fs';
import path from 'node:path';

import { addImport, editSource, replaceBraceBlock, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'windows-drives';

const SERVER_DRIVES_TS = `
import type { Dirent } from 'fs';
import { statSync } from 'fs';
import { lstat, readdir, realpath, stat } from 'fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';

import { isBlockedPath } from './folder-walk';

const MAX_DEFAULT_BROWSE_PATH_LENGTH = 4096;
const allowedRootsCache = new Map<string, Promise<string[]>>();

/** Clears cached browse-root targets (used by unit tests when switching platform mocks). */
export function resetPortableBrowseRootCache(): void {
  allowedRootsCache.clear();
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isPathWithin(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(\`..\${sep}\`) && rel !== '..' && !isAbsolute(rel));
}

/**
 * Resolves \`resolvedPath\` through its deepest existing ancestor, failing closed (\`null\`) if no
 * ancestor can be canonicalized (for instance, a symlink loop or an unreadable component).
 */
export async function canonicalizeForBrowseCheck(resolvedPath: string): Promise<string | null> {
  const suffixSegments: string[] = [];
  let current = resolvedPath;

  while (true) {
    try {
      const canonical = await realpath(current);
      return suffixSegments.reduceRight((built, segment) => join(built, segment), canonical);
    } catch (error) {
      const code = getErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }

    const parent = dirname(current);
    if (parent === current) return null;

    suffixSegments.push(basename(current));
    current = parent;
  }
}

async function canonicalizeLenient(resolvedPath: string): Promise<string> {
  return (await canonicalizeForBrowseCheck(resolvedPath)) ?? resolvedPath;
}

function getAllowedBrowseRoots(browseRoot: string): Promise<string[]> {
  const resolvedRoot = resolve(browseRoot);
  const key = \`\${process.platform}:\${resolvedRoot}\`;
  let cached = allowedRootsCache.get(key);
  if (!cached) {
    cached = (async () => {
      const roots = [await canonicalizeLenient(resolvedRoot)];
      if (process.platform !== 'win32') return roots;
      let entries: Dirent[];
      try {
        entries = await readdir(resolvedRoot, { withFileTypes: true });
      } catch {
        return roots;
      }
      for (const entry of entries) {
        if (!entry.isSymbolicLink()) continue;
        try {
          const target = await realpath(join(resolvedRoot, entry.name));
          if ((await lstat(target)).isDirectory() && !roots.includes(target)) roots.push(target);
        } catch {
          // A link whose target is temporarily unavailable adds nothing.
        }
      }
      return roots;
    })();
    allowedRootsCache.set(key, cached);
  }
  return cached;
}

/**
 * Windows browse-root check: accepts paths inside \`browseRoot\` itself as well as paths inside the
 * canonical targets of the per-drive junctions placed directly under \`browseRoot\` by the portable
 * launcher (\`data\\drives\\C\`, \`data\\drives\\D\`, ...). Nested links deeper down cannot widen access.
 */
export async function isWithinWindowsBrowseRoot(
  browseRoot: string,
  rawPath: string,
  maxLength = MAX_DEFAULT_BROWSE_PATH_LENGTH,
): Promise<boolean> {
  if (typeof rawPath !== 'string' || rawPath.length > maxLength) return false;
  const resolvedPath = resolve(rawPath);
  const canonicalPath = await canonicalizeForBrowseCheck(resolvedPath);
  if (canonicalPath === null) return false;

  const roots = await getAllowedBrowseRoots(browseRoot);
  if (roots.slice(1).some((root) => isPathWithin(canonicalPath, root))) return true;

  const lexicalRel = relative(resolve(browseRoot), resolvedPath);
  if (lexicalRel === '..' || lexicalRel.startsWith(\`..\${sep}\`) || isAbsolute(lexicalRel)) return false;
  return isPathWithin(canonicalPath, roots[0]);
}

function isDirectChildOfBrowseRoot(fullPath: string, browseRoot?: string): boolean {
  if (!browseRoot) return true;
  const parent = dirname(resolve(fullPath));
  const root = resolve(browseRoot);
  return process.platform === 'win32' ? parent.toLowerCase() === root.toLowerCase() : parent === root;
}

/** True on Windows when \`fullPath\` is a top-level drive link in \`browseRoot\` pointing at a folder. */
export async function isDirectoryThroughDriveLink(fullPath: string, browseRoot?: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  if (!isDirectChildOfBrowseRoot(fullPath, browseRoot)) return false;
  try {
    return (await stat(fullPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Real non-hidden, non-blocked directory, or (on Windows) a top-level drive link inside
 * \`browseRoot\` whose target is a directory. System junctions deeper inside Windows drives (such
 * as \`C:\\Documents and Settings\`) are not direct children of \`browseRoot\` and remain skipped.
 */
export function isListableDirectoryOrDriveLink(entry: Dirent, fullPath: string, browseRoot?: string): boolean {
  if (entry.name.startsWith('.') || isBlockedPath(fullPath)) return false;
  if (entry.isDirectory() && !entry.isSymbolicLink()) return true;
  if (process.platform !== 'win32' || !entry.isSymbolicLink()) return false;
  if (!isDirectChildOfBrowseRoot(fullPath, browseRoot)) return false;
  try {
    return statSync(fullPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves a picked library folder to its real path on disk so moving the portable folder (and its
 * \`data\\drives\` links) to another directory or drive never invalidates stored library paths.
 */
export async function canonicalizeLibraryFolder(folderPath: string): Promise<string> {
  try {
    const resolved = await realpath(folderPath);
    return typeof resolved === 'string' && resolved.length > 0 ? resolved : folderPath;
  } catch {
    return folderPath;
  }
}

export async function canonicalizeLibraryFolders(paths: string[]): Promise<string[]> {
  const canonical = await Promise.all(paths.map((item) => canonicalizeLibraryFolder(item)));
  return [...new Set(canonical)];
}

export function portablePathsOverlap(a: string, b: string): boolean {
  const normalize = (value: string) => {
    const slashed = (process.platform === 'win32' ? value.toLowerCase() : value).replace(/\\\\/g, '/');
    return slashed.endsWith('/') ? slashed : \`\${slashed}/\`;
  };
  const left = normalize(a);
  const right = normalize(b);
  return left.startsWith(right) || right.startsWith(left);
}
`;

const SERVER_DRIVES_TEST_TS = `
import { chmod, mkdir, mkdtemp, rm, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PathPolicyService } from './path-policy.service';
import { PathService } from './path.service';
import {
  canonicalizeLibraryFolders,
  portablePathsOverlap,
  resetPortableBrowseRootCache,
} from './portable-windows-drives';

describe('portable Windows cross-drive support', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    resetPortableBrowseRootCache();
    await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeTemp(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  it('allows folders reached through top-level drive links on Windows while rejecting nested escape links', async () => {
    const root = await makeTemp('bo-browse-');
    const otherDrive = await makeTemp('bo-drive-e-');
    const unrelated = await makeTemp('bo-outside-');
    await mkdir(join(otherDrive, 'Books'), { recursive: true });
    await mkdir(join(root, 'sub'), { recursive: true });
    await symlink(otherDrive, join(root, 'E'), 'dir');
    await symlink(unrelated, join(root, 'sub', 'escape'), 'dir');

    if (process.platform !== 'win32') {
      const posixPolicy = new PathPolicyService({ libraryBrowseRoot: root, appDataPath: null });
      await expect(posixPolicy.isWithinBrowseRoot(join(root, 'E', 'Books'))).resolves.toBe(false);
      await expect(posixPolicy.isWithinBrowseRoot(join(otherDrive, 'Books'))).resolves.toBe(false);
    }

    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    resetPortableBrowseRootCache();
    const winPolicy = new PathPolicyService({ libraryBrowseRoot: root, appDataPath: null });
    await expect(winPolicy.isWithinBrowseRoot(join(root, 'E', 'Books'))).resolves.toBe(true);
    await expect(winPolicy.isWithinBrowseRoot(join(otherDrive, 'Books'))).resolves.toBe(true);
    await expect(winPolicy.isWithinBrowseRoot(join(otherDrive, 'Books', 'NewSubfolder'))).resolves.toBe(true);
    await expect(winPolicy.isWithinBrowseRoot(unrelated)).resolves.toBe(false);
    await expect(winPolicy.isWithinBrowseRoot(join(root, 'sub', 'escape'))).resolves.toBe(false);
  });

  it('lists, opens, searches and creates folders through a top-level drive link while skipping nested links', async () => {
    const root = await makeTemp('bo-picker-');
    const otherDrive = await makeTemp('bo-other-');
    await mkdir(join(otherDrive, 'SciFi'), { recursive: true });
    await mkdir(join(otherDrive, 'RealTarget'), { recursive: true });
    await symlink(join(otherDrive, 'RealTarget'), join(otherDrive, 'LegacyJunction'), 'dir');
    await symlink(otherDrive, join(root, 'E'), 'dir');

    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    resetPortableBrowseRootCache();
    const policy = new PathPolicyService({ libraryBrowseRoot: root, appDataPath: null });
    const service = new PathService(policy);

    const rootListing = await service.listFolder(root);
    expect(rootListing.entries.map((entry) => entry.name)).toContain('E');
    expect(rootListing.entries.find((entry) => entry.name === 'E')?.hasChildren).toBe(true);

    const driveListing = await service.listFolder(join(root, 'E'));
    expect(driveListing.state).toBe('ok');
    expect(driveListing.entries.map((entry) => entry.name)).toEqual(['RealTarget', 'SciFi']);

    const found = await service.searchFolders('scifi', root);
    expect(found.results).toContain(join(root, 'E', 'SciFi'));

    const created = await service.createDirectory(join(root, 'E'), 'Fantasy');
    expect(created).toEqual({ name: 'Fantasy', path: join(root, 'E', 'Fantasy') });

    const canonical = await canonicalizeLibraryFolders([join(root, 'E', 'SciFi')]);
    expect(canonical[0]).toContain('SciFi');
    expect(canonical[0]).not.toContain(join(root, 'E'));
    await chmod(root, 0o755).catch(() => undefined);
  });

  it('compares Windows paths case-insensitively and across slash styles', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    expect(portablePathsOverlap('E:\\\\Книги\\\\Фантастика', 'e:/книги')).toBe(true);
    expect(portablePathsOverlap('E:\\\\Books2', 'E:\\\\Books')).toBe(false);
  });
});
`;

const CLIENT_PATHS_TS = `
/**
 * Windows + POSIX folder path rules shared by the library folder picker and manual folder form.
 * Kept in its own module so upstream refactors to components and composables do not collide.
 */
export function portableNormalizeFolderPath(path: string): string {
  const trimmed = (path.trim() || '/').replace(/\\\\/g, '/')
  if (trimmed === '/') return '/'
  const stripped = trimmed.replace(/\\/+$/, '')
  // A Windows drive root (C:/) keeps its trailing slash just like '/' does on POSIX.
  return stripped === '' || /^[a-zA-Z]:$/.test(stripped) ? trimmed : stripped
}

export function portableIsAbsoluteFolderPath(path: string): boolean {
  const trimmed = path.trim().replace(/\\\\/g, '/')
  return trimmed.startsWith('/') || /^[a-zA-Z]:(\\/|$)/.test(trimmed)
}

export function portableIsPathInside(path: string, parent: string): boolean {
  return parent.endsWith('/') ? path.startsWith(parent) : path.startsWith(\`\${parent}/\`)
}

export function portableParentPath(path: string): string {
  const normalized = portableNormalizeFolderPath(path)
  const parts = normalized.split('/').filter(Boolean)
  parts.pop()
  if (parts.length === 0) {
    return normalized.endsWith('/') ? normalized : '/'
  }
  if (parts[0]!.endsWith(':')) return parts.length === 1 ? \`\${parts[0]}/\` : parts.join('/')
  return \`/\${parts.join('/')}\`
}

export function portableLeafName(path: string): string {
  const normalized = portableNormalizeFolderPath(path)
  if (normalized === '/') return '/'
  const stripped = normalized.replace(/\\/+$/, '')
  if (stripped === '' || /^[a-zA-Z]:$/.test(stripped)) return stripped === '' ? '/' : stripped
  return stripped.slice(stripped.lastIndexOf('/') + 1)
}

export function portableSplitFolderPath(path: string): { parent: string; leaf: string } {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\\\'))
  if (index < 0 || index === path.length - 1) return { parent: '', leaf: path }
  return { parent: path.slice(0, index + 1), leaf: path.slice(index + 1) }
}
`;

const CLIENT_PATHS_SPEC_TS = `
import { describe, expect, it } from 'vitest'
import { consolidateFolderPaths, coveringFolderPath, isAbsoluteFolderPath, normalizeFolderPath } from '../composables/folder-paths'
import { ancestorsWithin, isInside, leafName, overlapStatus, parentPath } from '../composables/folder-picker/folder-picker-rules'
import { portableSplitFolderPath } from '../portable-windows-paths'

describe('portable Windows folder path rules', () => {
  it('normalizes Windows drive roots and nested folders consistently', () => {
    expect(normalizeFolderPath('C:\\\\Books')).toBe('C:/Books')
    expect(normalizeFolderPath('C:\\\\Books\\\\')).toBe('C:/Books')
    expect(normalizeFolderPath('C:\\\\')).toBe('C:/')
    expect(consolidateFolderPaths(['E:\\\\Books\\\\Fiction', 'E:\\\\Books'])).toEqual(['E:/Books'])
    expect(coveringFolderPath('E:\\\\Books\\\\Fiction\\\\SciFi', ['E:\\\\Books', 'E:\\\\Books\\\\Fiction'])).toBe('E:/Books/Fiction')
  })

  it('recognizes both POSIX and Windows drive paths as absolute', () => {
    expect(isAbsoluteFolderPath('/books/fiction')).toBe(true)
    expect(isAbsoluteFolderPath('E:\\\\Книги\\\\Фантастика')).toBe(true)
    expect(isAbsoluteFolderPath('C:/')).toBe(true)
    expect(isAbsoluteFolderPath('books/fiction')).toBe(false)
    expect(isAbsoluteFolderPath('C:relative')).toBe(false)
    expect(isAbsoluteFolderPath('')).toBe(false)
  })

  it('walks parents, leaves, ancestors and overlaps on Windows drives', () => {
    expect(parentPath('E:/Library/Books')).toBe('E:/Library')
    expect(parentPath('E:/Library')).toBe('E:/')
    expect(parentPath('E:/')).toBe('E:/')
    expect(leafName('E:/Library/Books')).toBe('Books')
    expect(leafName('E:/')).toBe('E:')
    expect(isInside('E:/Library/Books', 'E:/Library')).toBe(true)
    expect(isInside('E:/Library2', 'E:/Library')).toBe(false)
    expect(ancestorsWithin('E:/A/B/C', 'E:/A')).toEqual(['E:/A/B'])
    expect(overlapStatus('E:/Books/Sub', [{ id: 1, name: 'Main', icon: 'Book', folders: ['E:/Books'] }])).toMatchObject({
      kind: 'overlap',
      exact: false,
    })
    expect(portableSplitFolderPath('E:\\\\Книги\\\\Фантастика')).toEqual({ parent: 'E:\\\\Книги\\\\', leaf: 'Фантастика' })
  })
})
`;

export const windowsDrivesMod = {
  id: MOD_ID,
  description: 'Allows browsing, adding, scanning and serving library folders on any local Windows drive via runtime junctions in data\\drives, storing canonical drive paths.',

  apply(srcDir) {
    // 1. Standalone server & client modules + dedicated unit test suites.
    writeStandaloneFile(srcDir, 'server/src/modules/path/portable-windows-drives.ts', SERVER_DRIVES_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, 'server/src/modules/path/portable-windows-drives.test.ts', SERVER_DRIVES_TEST_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, 'client/src/features/library/portable-windows-paths.ts', CLIENT_PATHS_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, 'client/src/features/library/__tests__/portable-windows-paths.spec.ts', CLIENT_PATHS_SPEC_TS, { modId: MOD_ID });

    // 2. server/src/modules/path/path-policy.service.ts
    editSource(srcDir, 'server/src/modules/path/path-policy.service.ts', (src) => {
      let out = addImport(src, "import { isWithinWindowsBrowseRoot } from './portable-windows-drives';", {
        modId: MOD_ID,
        file: 'path-policy.service.ts',
      });
      out = replaceBraceBlock(
        out,
        /async isWithinBrowseRoot\s*\(\s*rawPath:\s*string\s*\)\s*:\s*Promise<boolean>\s*\{/,
        [
          'async isWithinBrowseRoot(rawPath: string): Promise<boolean> {',
          '    if (typeof rawPath !== \'string\' || rawPath.length > MAX_BROWSE_PATH_LENGTH) return false;',
          '    if (process.platform === \'win32\') return isWithinWindowsBrowseRoot(this.browseRoot, rawPath, MAX_BROWSE_PATH_LENGTH);',
          '',
          '    return this.isWithinRoot(rawPath, this.browseRoot, await this.getCanonicalBrowseRoot());',
          '  }',
        ].join('\n'),
        { modId: MOD_ID, file: 'path-policy.service.ts', step: 'isWithinBrowseRoot', marker: 'isWithinWindowsBrowseRoot(' },
      );
      return out;
    });

    // 3. server/src/modules/path/folder-walk.ts
    editSource(srcDir, 'server/src/modules/path/folder-walk.ts', (src) => {
      let out = addImport(src, "import { isListableDirectoryOrDriveLink } from './portable-windows-drives';", {
        modId: MOD_ID,
        file: 'folder-walk.ts',
      });
      out = replaceBraceBlock(
        out,
        /export async function hasListableChild\s*\(\s*dir:\s*string\s*\)\s*:\s*Promise<boolean>\s*\{/,
        [
          'export async function hasListableChild(dir: string): Promise<boolean> {',
          '  try {',
          '    return (await readdir(dir, { withFileTypes: true })).some((entry) => isListableDirectoryOrDriveLink(entry, join(dir, entry.name), dir));',
          '  } catch {',
          '    return false;',
          '  }',
          '}',
        ].join('\n'),
        { modId: MOD_ID, file: 'folder-walk.ts', step: 'hasListableChild', marker: 'isListableDirectoryOrDriveLink(entry, join(dir, entry.name), dir)' },
      );
      return out;
    });

    // 4. server/src/modules/path/path.service.ts
    editSource(srcDir, 'server/src/modules/path/path.service.ts', (src) => {
      let out = addImport(
        src,
        "import { isDirectoryThroughDriveLink, isListableDirectoryOrDriveLink } from './portable-windows-drives';",
        { modId: MOD_ID, file: 'path.service.ts' },
      );

      out = replaceBraceBlock(
        out,
        /async listDirectories\s*\(\s*rawPath\?:\s*string\s*\)\s*:\s*Promise<DirectoryEntry\[\]>\s*\{/,
        [
          'async listDirectories(rawPath?: string): Promise<DirectoryEntry[]> {',
          '    const browseRoot = resolve(this.pathPolicy.getBrowseRoot());',
          '    const resolved = resolve(await this.pathPolicy.resolveBrowsePath(rawPath));',
          '    const relativePath = relative(browseRoot, resolved);',
          '    if (process.platform !== \'win32\' && (relativePath === \'..\' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath))) return [];',
          '',
          '    if (await this.isBlocked(resolved)) {',
          '      return [];',
          '    }',
          '    try {',
          '      const rootStat = await lstat(resolved);',
          '      if (rootStat.isSymbolicLink() && !(await isDirectoryThroughDriveLink(resolved, browseRoot))) return [];',
          '',
          '      const entries = await readdir(resolved, { withFileTypes: true });',
          '      const dirs: DirectoryEntry[] = [];',
          '      for (const entry of entries) {',
          '        if (entry.name.startsWith(\'.\')) continue;',
          '        const full = join(resolved, entry.name);',
          '        if (isListableDirectoryOrDriveLink(entry, full, browseRoot)) dirs.push({ name: entry.name, path: full });',
          '      }',
          '      return dirs.sort((a, b) => a.name.localeCompare(b.name));',
          '    } catch {',
          '      return [];',
          '    }',
          '  }',
        ].join('\n'),
        { modId: MOD_ID, file: 'path.service.ts', step: 'listDirectories', marker: 'isDirectoryThroughDriveLink(resolved, browseRoot)' },
      );

      out = replaceOnce(
        out,
        "if (relativeParent === '..' || relativeParent.startsWith(`..${sep}`) || isAbsolute(relativeParent)) {",
        "if (process.platform !== 'win32' && (relativeParent === '..' || relativeParent.startsWith(`..${sep}`) || isAbsolute(relativeParent))) {",
        {
          modId: MOD_ID,
          file: 'path.service.ts',
          step: 'createDirectory-lexical',
          marker: "process.platform !== 'win32' && (relativeParent === '..'",
        },
      );

      out = replaceOnce(
        out,
        /if\s*\(parentStat\.isSymbolicLink\(\)\)\s*throw new ForbiddenException\('Cannot create a folder under a symbolic link'\);\s*\n\s*if\s*\(!parentStat\.isDirectory\(\)\)\s*throw new BadRequestException\('Parent path is not a directory'\);/,
        [
          'if (parentStat.isSymbolicLink()) {',
          '        if (!(await isDirectoryThroughDriveLink(parent, browseRoot))) {',
          "          throw new ForbiddenException('Cannot create a folder under a symbolic link');",
          '        }',
          '      } else if (!parentStat.isDirectory()) {',
          "        throw new BadRequestException('Parent path is not a directory');",
          '      }',
        ].join('\n'),
        {
          modId: MOD_ID,
          file: 'path.service.ts',
          step: 'createDirectory-symlink',
          marker: 'isDirectoryThroughDriveLink(parent, browseRoot)',
        },
      );

      out = replaceOnce(
        out,
        /if\s*\(rootStat\.isSymbolicLink\(\)\)\s*return blocked;\s*\n\s*if\s*\(!rootStat\.isDirectory\(\)\)\s*return\s*\{\s*\.\.\.blocked,\s*state:\s*'missing'\s*\};\s*\n\s*parentDev\s*=\s*rootStat\.dev;/,
        [
          'if (rootStat.isSymbolicLink()) {',
          '        if (!(await isDirectoryThroughDriveLink(resolved, this.pathPolicy.getBrowseRoot()))) return blocked;',
          '      } else if (!rootStat.isDirectory()) {',
          "        return { ...blocked, state: 'missing' };",
          '      }',
          '      parentDev = (rootStat.isSymbolicLink() ? await stat(resolved) : rootStat).dev;',
        ].join('\n'),
        {
          modId: MOD_ID,
          file: 'path.service.ts',
          step: 'listFolder-symlink',
          marker: 'isDirectoryThroughDriveLink(resolved, this.pathPolicy.getBrowseRoot())',
        },
      );

      out = replaceOnce(
        out,
        'isListableDirectory(entry, join(resolved, entry.name))',
        'isListableDirectoryOrDriveLink(entry, join(resolved, entry.name), this.pathPolicy.getBrowseRoot())',
        {
          modId: MOD_ID,
          file: 'path.service.ts',
          step: 'listFolder-entries',
          marker: 'isListableDirectoryOrDriveLink(entry, join(resolved, entry.name), this.pathPolicy.getBrowseRoot())',
        },
      );

      out = replaceOnce(
        out,
        '!isListableDirectory(entry, full)',
        '!isListableDirectoryOrDriveLink(entry, full, this.pathPolicy.getBrowseRoot())',
        {
          modId: MOD_ID,
          file: 'path.service.ts',
          step: 'searchFolders-entries',
          marker: '!isListableDirectoryOrDriveLink(entry, full, this.pathPolicy.getBrowseRoot())',
        },
      );

      out = replaceOnce(
        out,
        'isListableDirectory(entry, join(dir, entry.name))',
        'isListableDirectoryOrDriveLink(entry, join(dir, entry.name), this.pathPolicy.getBrowseRoot())',
        {
          modId: MOD_ID,
          file: 'path.service.ts',
          step: 'mountScan-entries',
          marker: 'isListableDirectoryOrDriveLink(entry, join(dir, entry.name), this.pathPolicy.getBrowseRoot())',
        },
      );

      return out;
    });

    // 5. server/src/modules/library/library.service.ts
    //    Notice we NEVER touch the top-of-file existing import lines, so upstream import churn
    //    (like v3.8.0 adding RegexMetadataService / ReadingAttemptEventsService) never collides.
    editSource(srcDir, 'server/src/modules/library/library.service.ts', (src) => {
      let out = addImport(
        src,
        "import { canonicalizeLibraryFolder, canonicalizeLibraryFolders, portablePathsOverlap } from '../path/portable-windows-drives';",
        { modId: MOD_ID, file: 'library.service.ts' },
      );

      out = replaceOnce(
        out,
        /for\s*\(const existing of allFolderPaths\)\s*\{\s*\n(\s*)if\s*\(dto\.libraryId !== undefined && existing\.libraryId === dto\.libraryId\)\s*continue;\s*\n\s*if\s*\(pathsOverlap\(resolvedInputPath,\s*existing\.path\)\)/,
        (_, indent) =>
          [
            'const canonicalInputPath = await canonicalizeLibraryFolder(resolvedInputPath);',
            '        for (const existing of allFolderPaths) {',
            `${indent}if (dto.libraryId !== undefined && existing.libraryId === dto.libraryId) continue;`,
            `${indent}if (pathsOverlap(canonicalInputPath, existing.path))`,
          ].join('\n'),
        {
          modId: MOD_ID,
          file: 'library.service.ts',
          step: 'prescan-canonical-overlap',
          marker: 'canonicalizeLibraryFolder(resolvedInputPath)',
        },
      );

      out = replaceBraceBlock(
        out,
        /private async assertFolderPathsWithinBrowseRoot\s*\(\s*paths:\s*string\[\]\s*\)\s*:\s*Promise<string\[\]>\s*\{/,
        [
          'private async assertFolderPathsWithinBrowseRoot(paths: string[]): Promise<string[]> {',
          '    const resolved = await Promise.all(paths.map((path) => this.pathPolicy.assertWithinBrowseRoot(path)));',
          '    return canonicalizeLibraryFolders(resolved);',
          '  }',
        ].join('\n'),
        {
          modId: MOD_ID,
          file: 'library.service.ts',
          step: 'assertFolderPathsWithinBrowseRoot',
          marker: 'canonicalizeLibraryFolders(resolved)',
        },
      );

      out = replaceBraceBlock(
        out,
        /function pathsOverlap\s*\(\s*a:\s*string,\s*b:\s*string\s*\)\s*:\s*boolean\s*\{/,
        ['function pathsOverlap(a: string, b: string): boolean {', '  return portablePathsOverlap(a, b);', '}'].join('\n'),
        {
          modId: MOD_ID,
          file: 'library.service.ts',
          step: 'pathsOverlap',
          marker: 'return portablePathsOverlap(a, b);',
        },
      );

      return out;
    });

    // 6. client/src/features/library/composables/folder-paths.ts
    editSource(srcDir, 'client/src/features/library/composables/folder-paths.ts', (src) => {
      let out = addImport(
        src,
        "import { portableIsAbsoluteFolderPath, portableIsPathInside, portableNormalizeFolderPath } from '../portable-windows-paths'",
        { modId: MOD_ID, file: 'folder-paths.ts' },
      );
      out = replaceBraceBlock(
        out,
        /export function normalizeFolderPath\s*\(\s*path:\s*string\s*\)\s*:\s*string\s*\{/,
        [
          'export function normalizeFolderPath(path: string): string {',
          '  return portableNormalizeFolderPath(path)',
          '}',
          '',
          'export function isAbsoluteFolderPath(path: string): boolean {',
          '  return portableIsAbsoluteFolderPath(path)',
          '}',
        ].join('\n'),
        { modId: MOD_ID, file: 'folder-paths.ts', step: 'normalizeFolderPath', marker: 'portableNormalizeFolderPath(path)' },
      );
      out = replaceBraceBlock(
        out,
        /function isPathInside\s*\(\s*path:\s*string,\s*parent:\s*string\s*\)\s*:\s*boolean\s*\{/,
        ['function isPathInside(path: string, parent: string): boolean {', '  return portableIsPathInside(path, parent)', '}'].join('\n'),
        { modId: MOD_ID, file: 'folder-paths.ts', step: 'isPathInside', marker: 'portableIsPathInside(path, parent)' },
      );
      return out;
    });

    // 7. client/src/features/library/composables/folder-picker/folder-picker-rules.ts
    editSource(srcDir, 'client/src/features/library/composables/folder-picker/folder-picker-rules.ts', (src) => {
      let out = addImport(
        src,
        "import { portableIsPathInside, portableLeafName, portableParentPath } from '../../portable-windows-paths'",
        { modId: MOD_ID, file: 'folder-picker-rules.ts' },
      );
      out = replaceBraceBlock(
        out,
        /export function isInside\s*\(\s*path:\s*string,\s*parent:\s*string\s*\)\s*:\s*boolean\s*\{/,
        [
          'export function isInside(path: string, parent: string): boolean {',
          '  const a = normalizeFolderPath(path)',
          '  const b = normalizeFolderPath(parent)',
          '  return a !== b && portableIsPathInside(a, b)',
          '}',
        ].join('\n'),
        { modId: MOD_ID, file: 'folder-picker-rules.ts', step: 'isInside', marker: 'portableIsPathInside(a, b)' },
      );
      out = replaceBraceBlock(
        out,
        /export function parentPath\s*\(\s*path:\s*string\s*\)\s*:\s*string\s*\{/,
        ['export function parentPath(path: string): string {', '  return portableParentPath(path)', '}'].join('\n'),
        { modId: MOD_ID, file: 'folder-picker-rules.ts', step: 'parentPath', marker: 'portableParentPath(path)' },
      );
      out = replaceBraceBlock(
        out,
        /export function leafName\s*\(\s*path:\s*string\s*\)\s*:\s*string\s*\{/,
        ['export function leafName(path: string): string {', '  return portableLeafName(path)', '}'].join('\n'),
        { modId: MOD_ID, file: 'folder-picker-rules.ts', step: 'leafName', marker: 'portableLeafName(path)' },
      );
      return out;
    });

    // 8. client/src/features/library/composables/useLibraryFolderSelection.ts
    editSource(srcDir, 'client/src/features/library/composables/useLibraryFolderSelection.ts', (src) => {
      let out = addImport(src, "import { portableIsAbsoluteFolderPath } from '../portable-windows-paths'", {
        modId: MOD_ID,
        file: 'useLibraryFolderSelection.ts',
      });
      out = replaceOnce(out, "if (!path.startsWith('/')) {", 'if (!portableIsAbsoluteFolderPath(manualPath.value)) {', {
        modId: MOD_ID,
        file: 'useLibraryFolderSelection.ts',
        step: 'manualAbsoluteCheck',
        marker: 'portableIsAbsoluteFolderPath(manualPath.value)',
      });
      return out;
    });

    // 9. client/src/features/library/components/LibraryCreatorFolders.vue
    editSource(srcDir, 'client/src/features/library/components/LibraryCreatorFolders.vue', (src) => {
      let out = addImport(src, "import { portableSplitFolderPath } from '../portable-windows-paths'", {
        modId: MOD_ID,
        file: 'LibraryCreatorFolders.vue',
      });
      out = replaceBraceBlock(
        out,
        /function splitPath\s*\(\s*path:\s*string\s*\)\s*(?::\s*\{[^}]*\}\s*)?\{/,
        ['function splitPath(path: string): { parent: string; leaf: string } {', '  return portableSplitFolderPath(path)', '}'].join('\n'),
        { modId: MOD_ID, file: 'LibraryCreatorFolders.vue', step: 'splitPath', marker: 'portableSplitFolderPath(path)' },
      );
      return out;
    });
  },

  verify(srcDir) {
    const checks = [
      ['server/src/modules/path/portable-windows-drives.ts', 'isWithinWindowsBrowseRoot'],
      ['server/src/modules/path/path-policy.service.ts', 'isWithinWindowsBrowseRoot(this.browseRoot'],
      ['server/src/modules/path/folder-walk.ts', 'isListableDirectoryOrDriveLink'],
      ['server/src/modules/path/path.service.ts', 'isDirectoryThroughDriveLink'],
      ['server/src/modules/library/library.service.ts', 'canonicalizeLibraryFolders(resolved)'],
      ['server/src/modules/library/library.service.ts', 'portablePathsOverlap(a, b)'],
      ['client/src/features/library/portable-windows-paths.ts', 'portableNormalizeFolderPath'],
      ['client/src/features/library/composables/folder-paths.ts', 'portableNormalizeFolderPath'],
      ['client/src/features/library/composables/folder-picker/folder-picker-rules.ts', 'portableParentPath'],
      ['client/src/features/library/composables/useLibraryFolderSelection.ts', 'portableIsAbsoluteFolderPath'],
      ['client/src/features/library/components/LibraryCreatorFolders.vue', 'portableSplitFolderPath'],
    ];
    for (const [rel, marker] of checks) {
      const full = path.join(srcDir, ...rel.split('/'));
      if (!fs.existsSync(full) || !fs.readFileSync(full, 'utf8').includes(marker)) {
        throw new Error(`[mod:${MOD_ID}] Verification failed: "${marker}" missing from ${rel}`);
      }
    }
  },
};
