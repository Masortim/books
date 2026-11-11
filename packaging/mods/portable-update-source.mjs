// Mod: portable-update-source
//
// Points BookOrbit's built-in update indicator at the portable Windows releases (which carry all
// portable modifications) when `PORTABLE_RELEASES_API` is set by the launcher, while preserving
// default upstream behaviour whenever those environment variables are absent.
import fs from 'node:fs';
import path from 'node:path';

import { addImport, editSource, replaceBraceBlock, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'portable-update-source';
const DEFAULT_PORTABLE_REPO = 'https://github.com/Masortim/books';

const SERVER_RELEASE_VERSION_TS = `
const PORTABLE_TAG_RE = /^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-portable\\.(\\d+))?(?:\\.(\\d+))?$/;

export function parseReleaseVersion(raw: string): { semver: [number, number, number]; portableRev: number | null } | null {
  const cleaned = raw.trim();
  const exact = PORTABLE_TAG_RE.exec(cleaned);
  if (exact) {
    return {
      semver: [Number(exact[1]), Number(exact[2]), Number(exact[3])],
      portableRev: exact[4] !== undefined ? Number(exact[4]) : null,
    };
  }
  const basePart = cleaned.replace(/^v/, '').split('-')[0] ?? '';
  const parts = basePart.split('.').map(Number);
  if (parts.length < 3 || parts.slice(0, 3).some((n) => Number.isNaN(n))) return null;
  return { semver: [parts[0], parts[1], parts[2]], portableRev: null };
}

export function isPortableOrUpstreamNewer(
  latestTag: string,
  currentVersion: string,
  currentPortableRevision?: string,
): boolean {
  const latest = parseReleaseVersion(latestTag);
  const current = parseReleaseVersion(currentVersion);
  if (!latest || !current) return false;
  for (let i = 0; i < 3; i++) {
    if (latest.semver[i] !== current.semver[i]) return latest.semver[i] > current.semver[i];
  }
  if (latest.portableRev !== null && currentPortableRevision) {
    const currentPortable = parseReleaseVersion(currentPortableRevision);
    if (
      currentPortable &&
      currentPortable.portableRev !== null &&
      currentPortable.semver[0] === latest.semver[0] &&
      currentPortable.semver[1] === latest.semver[1] &&
      currentPortable.semver[2] === latest.semver[2]
    ) {
      return latest.portableRev > currentPortable.portableRev;
    }
  }
  return false;
}
`;

const SERVER_RELEASE_VERSION_TEST_TS = `
import { describe, expect, it } from 'vitest';
import { isPortableOrUpstreamNewer, parseReleaseVersion } from './portable-release-version';

describe('portable release version comparison', () => {
  it('compares upstream semver and portable revision tags', () => {
    expect(parseReleaseVersion('v3.8.0-portable.12')).toEqual({ semver: [3, 8, 0], portableRev: 12 });
    expect(isPortableOrUpstreamNewer('v3.9.0-portable.1', 'v3.8.0', 'v3.8.0-portable.12')).toBe(true);
    expect(isPortableOrUpstreamNewer('v3.8.0-portable.15', 'v3.8.0', 'v3.8.0-portable.12')).toBe(true);
    expect(isPortableOrUpstreamNewer('v3.8.0-portable.12', 'v3.8.0', 'v3.8.0-portable.12')).toBe(false);
    expect(isPortableOrUpstreamNewer('v3.7.0-portable.99', 'v3.8.0', 'v3.8.0-portable.1')).toBe(false);
  });
});
`;

function renderClientPortableUiTs(portableRepoUrl) {
  const cleanRepo = portableRepoUrl.replace(/\/+$/, '');
  return `
const PORTABLE_RELEASES_BASE = '${cleanRepo}/releases'
const PORTABLE_TAG_RE = /^v\\d+\\.\\d+\\.\\d+-portable\\.\\d+(?:\\.\\d+)?$/

export function isPortableReleaseTag(value: string): boolean {
  return PORTABLE_TAG_RE.test(value.trim())
}

export function resolvePortableUpdateHref(latestRaw: string): string | null {
  const trimmed = latestRaw.trim()
  if (!isPortableReleaseTag(trimmed)) return null
  return \`\${PORTABLE_RELEASES_BASE}/tag/\${encodeURIComponent(trimmed)}\`
}
`;
}

const CLIENT_PORTABLE_UI_SPEC_TS = `
import { describe, expect, it } from 'vitest'
import { buildSidebarVersionUi } from '../versionUi'

describe('portable sidebar update link', () => {
  it('links portable release tags to the portable repository releases page', () => {
    const ui = buildSidebarVersionUi('v3.8.0', true, 'v3.9.0-portable.14')
    expect(ui.showUpdate).toBe(true)
    expect(ui.updateVersionLabel).toBe('v3.9.0-portable.14')
    expect(ui.updateHref).toContain('/releases/tag/v3.9.0-portable.14')
    expect(ui.updateHref).not.toContain('bookorbit/bookorbit')
  })
})
`;

export const portableUpdateSourceMod = {
  id: MOD_ID,
  description: 'Checks portable Windows releases (preserving custom modifications) for in-app update notifications and sidebar links.',

  apply(srcDir, ctx = {}) {
    const repoUrl = ctx.packagingRepoUrl || DEFAULT_PORTABLE_REPO;

    writeStandaloneFile(srcDir, 'server/src/modules/app-info/portable-release-version.ts', SERVER_RELEASE_VERSION_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, 'server/src/modules/app-info/portable-release-version.test.ts', SERVER_RELEASE_VERSION_TEST_TS, { modId: MOD_ID });
    writeStandaloneFile(srcDir, 'client/src/components/sidebar/portable-version-ui.ts', renderClientPortableUiTs(repoUrl), { modId: MOD_ID });
    writeStandaloneFile(srcDir, 'client/src/components/sidebar/__tests__/portable-version-ui.spec.ts', CLIENT_PORTABLE_UI_SPEC_TS, { modId: MOD_ID });

    editSource(srcDir, 'server/src/modules/app-info/app-info.service.ts', (src) => {
      let out = addImport(src, "import { isPortableOrUpstreamNewer } from './portable-release-version';", {
        modId: MOD_ID,
        file: 'app-info.service.ts',
      });
      out = replaceOnce(
        out,
        'fetch(GITHUB_RELEASES_API,',
        'fetch(process.env.PORTABLE_RELEASES_API || GITHUB_RELEASES_API,',
        {
          modId: MOD_ID,
          file: 'app-info.service.ts',
          step: 'releases-api-url',
          marker: 'process.env.PORTABLE_RELEASES_API || GITHUB_RELEASES_API',
        },
      );
      out = replaceBraceBlock(
        out,
        /private isNewer\s*\(\s*latestTag:\s*string,\s*currentVersion:\s*string\s*\)\s*:\s*boolean\s*\{/,
        [
          'private isNewer(latestTag: string, currentVersion: string): boolean {',
          '    return isPortableOrUpstreamNewer(latestTag, currentVersion, process.env.PORTABLE_PACKAGE_REVISION);',
          '  }',
        ].join('\n'),
        {
          modId: MOD_ID,
          file: 'app-info.service.ts',
          step: 'isNewer',
          marker: 'isPortableOrUpstreamNewer(latestTag, currentVersion',
        },
      );
      return out;
    });

    editSource(srcDir, 'client/src/components/sidebar/versionUi.ts', (src) => {
      let out = addImport(src, "import { resolvePortableUpdateHref } from './portable-version-ui'", {
        modId: MOD_ID,
        file: 'versionUi.ts',
      });
      out = replaceOnce(
        out,
        "updateHref: isVersionTag(latestRaw) ? `${GITHUB_RELEASES_BASE}/tag/${latestRaw}` : `${GITHUB_RELEASES_BASE}/latest`,",
        "updateHref: resolvePortableUpdateHref(latestRaw) ?? (isVersionTag(latestRaw) ? `${GITHUB_RELEASES_BASE}/tag/${latestRaw}` : `${GITHUB_RELEASES_BASE}/latest`),",
        {
          modId: MOD_ID,
          file: 'versionUi.ts',
          step: 'updateHref',
          marker: 'resolvePortableUpdateHref(latestRaw)',
        },
      );
      return out;
    });
  },

  verify(srcDir) {
    const checks = [
      ['server/src/modules/app-info/portable-release-version.ts', 'isPortableOrUpstreamNewer'],
      ['server/src/modules/app-info/app-info.service.ts', 'process.env.PORTABLE_RELEASES_API || GITHUB_RELEASES_API'],
      ['client/src/components/sidebar/portable-version-ui.ts', 'resolvePortableUpdateHref'],
      ['client/src/components/sidebar/versionUi.ts', 'resolvePortableUpdateHref(latestRaw)'],
    ];
    for (const [rel, marker] of checks) {
      const full = path.join(srcDir, ...rel.split('/'));
      if (!fs.existsSync(full) || !fs.readFileSync(full, 'utf8').includes(marker)) {
        throw new Error(`[mod:${MOD_ID}] Verification failed: "${marker}" missing from ${rel}`);
      }
    }
  },
};
