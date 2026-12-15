// Z-Library is the one bundled source that cannot work without an account, so a fresh portable
// install left the operator reading "not configured" and guessing what to type where.
//
// This mod only makes the form usable: it preselects a known front door for the API, lists the
// published mirrors so switching one is a single edit, and names the credential field for what it
// actually takes. It never creates a source, never stores a credential and never ships anyone's
// session: search and download spend that account's daily allowance, so the session is the
// operator's own — see README (Z-Library) for where to copy it from.
import { editSource, readSource, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'portable-zlibrary';
const LOCALES = 'client/src/locales';
const REGISTRY = 'server/src/modules/book-request/indexers/indexer-registry.ts';
const CONFIG_SERVICE = 'server/src/modules/book-request/indexers/indexer-config.service.ts';
const SERVICE = 'server/src/modules/book-request/indexers/portable-indexer-preference.service.ts';
const SETTINGS = 'client/src/features/settings';
const PANEL = `${SETTINGS}/RequestIndexersPanel.vue`;

/**
 * Where the form starts looking, in order. Every one of these was published by the site; none is
 * promised to answer, and the first is only a starting point.
 */
export const ZLIBRARY_MIRRORS = ['https://z-lib.cx', 'https://z-lib.mx', 'https://z-lib.fm', 'https://z-library.im', 'https://z-library.sk', 'https://z-lib.sk', 'https://libb.la'];

const MIRRORS = ZLIBRARY_MIRRORS;

/**
 * A copy of the shared plugin descriptor with this one source's base URL and hint corrected, so the
 * portable build can offer a usable starting address without touching — and so invalidating the
 * Ed25519 signature and pinned hash of — the plugin file itself.
 */
const PREFERENCE_SERVICE = `
import type { IndexerAdapterDescriptor } from '@bookorbit/types';

/** The mirrors this build offers for Z-Library, in order. Any may be blocked or retire unannounced. */
export const PORTABLE_ZLIBRARY_MIRRORS: readonly string[] = ${JSON.stringify(MIRRORS, null, 2)};

const ZLIBRARY = 'zlibrary';
const DOMAINS = PORTABLE_ZLIBRARY_MIRRORS;
const DEFAULT_DOMAIN = DOMAINS[0];
// The domain list lives in a file the site asks users to keep, and a mirror that answers today can
// be blocked tomorrow; nothing here is a promise. The hint names the starting address, how to switch
// and where the rest are, because a blocked domain is the one failure this build can foresee.
const BASE_URL_HINT = 'Z-Library publishes several domains. This build starts with ' + DEFAULT_DOMAIN +
  '; if it is blocked, choose another: ' + DOMAINS.slice(1).join(', ') + '.';

/** What the settings form starts with for a source: a published address, and where the rest are. */
export interface PortableIndexerPreference {
  defaultBaseUrl: string;
  baseUrlHint: string;
}

/**
 * The settings form reads the descriptor the registry reports. For the bundled Z-Library plugin it
 * reports whatever that plugin's file declared, and the file is pinned byte for byte (its signed
 * update channel depends on it), so the address and the hint are adjusted here instead.
 */
export function portablePreference(type: string): PortableIndexerPreference | null {
  if (type !== ZLIBRARY) return null;
  return { defaultBaseUrl: DEFAULT_DOMAIN, baseUrlHint: BASE_URL_HINT };
}

/** The same, applied to a whole descriptor list; every other adapter is passed through untouched. */
export function withPortablePreferences(descriptors: IndexerAdapterDescriptor[]): IndexerAdapterDescriptor[] {
  return descriptors.map((descriptor) => {
    const preference = portablePreference(descriptor.type);
    return preference ? { ...descriptor, ...preference } : descriptor;
  });
}
`;

/**
 * The address check resolves a host before a source may be saved, so a mirror the operator's own
 * network cannot reach — a filter's landing page, a blocked domain — answers with the generic
 * private-address refusal. For the address this build suggests, the refusal says what to try next;
 * every other source keeps the generic message.
 */
const CALL_SNIPPET = 'await this.assertReachableUrl(dto.baseUrl, dto.allowPrivateAddress ?? false);';
const UPDATE_CALL_SNIPPET = 'await this.assertReachableUrl(baseUrl, allowPrivate);';
const SIGNATURE_SNIPPET = '  private async assertReachableUrl(baseUrl: string, allowPrivate: boolean): Promise<void> {';

const ADDRESS_REFUSAL_SNIPPET = `      const isPrivateAddress = error instanceof PrivateAddressException;
      throw indexerError(
        isPrivateAddress ? 'INDEXER_URL_PRIVATE' : 'INDEXER_URL_UNSAFE',
        isPrivateAddress && !allowPrivate ? \`\${message}. Enable "Allow private addresses" if this is a torznab proxy on your own network.\` : message,
      );`;

const ADDRESS_REFUSAL_REPLACEMENT = `      const isPrivateAddress = error instanceof PrivateAddressException;
      // A domain the operator's own network cannot reach — a blocked mirror, a filter's landing page
      // — answers here as a private address, which is true of the network and misleading about the
      // cause. For Z-Library the refusal names the next step; every other source keeps its wording.
      const hint = isPrivateAddress && adapterType === 'zlibrary' ? ZLIBRARY_BLOCKED_HINT : '';
      throw indexerError(
        isPrivateAddress ? 'INDEXER_URL_PRIVATE' : 'INDEXER_URL_UNSAFE',
        (isPrivateAddress && !allowPrivate ? \`\${message}. Enable "Allow private addresses" if this is a torznab proxy on your own network.\` : message) + hint,
      );`;

/** Appended once, so the refusal above stays a one-line change to an existing throw. */
const ADDRESS_HINT_CONSTANT = `
/** Said when the suggested Z-Library domain is unreachable from this network. */
const ZLIBRARY_BLOCKED_HINT =
  ' The Z-Library domain this build suggests may be blocked in your network: try another published domain (see the address hint) or a VPN.';
`;

/** The credential field, named for what the bundled Z-Library plugin actually accepts. */
const MESSAGES = {
  en: {
    zlibrarySession: 'Session ID or password',
    zlibraryHelp: 'Stored encrypted. Enter the Z-Library password with the e-mail field, or the session line from the account page.',
  },
  ru: {
    zlibrarySession: 'ID сессии или пароль',
    zlibraryHelp: 'Хранится в зашифрованном виде. Укажите пароль Z-Library вместе с полем e-mail или строку сессии со страницы аккаунта.',
  },
  de: {
    zlibrarySession: 'Session-ID oder Passwort',
    zlibraryHelp: 'Verschlüsselt gespeichert. Geben Sie das Z-Library-Passwort zusammen mit dem E-Mail-Feld ein oder die Sitzungszeile der Kontoseite.',
  },
  es: {
    zlibrarySession: 'ID de sesión o contraseña',
    zlibraryHelp: 'Se guarda cifrado. Introduce la contraseña de Z-Library junto con el campo de correo, o la línea de sesión de la página de tu cuenta.',
  },
  fr: {
    zlibrarySession: 'ID de session ou mot de passe',
    zlibraryHelp: 'Stocké chiffré. Saisissez le mot de passe Z-Library avec le champ e-mail, ou la ligne de session de la page de votre compte.',
  },
  it: {
    zlibrarySession: 'ID sessione o password',
    zlibraryHelp: 'Salvata cifrata. Inserisci la password di Z-Library insieme al campo e-mail, oppure la riga di sessione della pagina del tuo account.',
  },
  pt: {
    zlibrarySession: 'ID de sessão ou palavra-passe',
    zlibraryHelp: 'Guardada encriptada. Introduza a palavra-passe da Z-Library com o campo de e-mail, ou a linha de sessão da página da sua conta.',
  },
};

/**
 * Proves the wiring inside the built application, and is the one test this mod owns. A standalone
 * file rather than an addition to an existing spec, so nothing here depends on how upstream lays
 * its own tests out. Upstream's Vitest include (`src/**\/*.test.ts`) already collects it.
 */
const SPEC = `
import { describe, expect, it } from 'vitest';
import type { IndexerAdapterDescriptor } from '@bookorbit/types';
import { PORTABLE_ZLIBRARY_MIRRORS, portablePreference, withPortablePreferences } from './portable-indexer-preference.service';

const zlibrary: IndexerAdapterDescriptor = {
  type: 'zlibrary',
  label: 'Z-Library',
  builtIn: false,
  requiresCredential: true,
  credentialKind: 'sessionId',
  mediaKinds: ['ebook'],
  usesCategories: false,
  seedsBack: false,
  delivery: 'file',
  supportsIsbnSearch: true,
  defaultCategories: { ebook: [], audiobook: [] },
  settingsFields: [],
};
const catalogue: IndexerAdapterDescriptor = {
  ...zlibrary,
  type: 'libgen',
  label: 'Library Genesis',
  requiresCredential: false,
  credentialKind: null,
};

describe('portable Z-Library preferences', () => {
  it('preselects a published mirror and lists the others in the address hint', () => {
    const [described] = withPortablePreferences([zlibrary]);
    expect(described.defaultBaseUrl).toBe('https://z-lib.cx');
    expect(PORTABLE_ZLIBRARY_MIRRORS[0]).toBe('https://z-lib.cx');
    for (const mirror of PORTABLE_ZLIBRARY_MIRRORS) expect(described.baseUrlHint).toContain(mirror);
    // The form gets an address and never a session: that belongs to the operator's own account.
    expect(JSON.stringify(described)).not.toMatch(/remix_userid\\s*[:=]\\s*[0-9a-f]{6,}/i);
    expect(described.requiresCredential).toBe(true);
  });

  it('leaves every other adapter exactly as its plugin or BookOrbit declared it', () => {
    const [described] = withPortablePreferences([catalogue]);
    expect(described).toBe(catalogue);
    expect(portablePreference('libgen')).toBeNull();
    expect(portablePreference('zlibrary')?.defaultBaseUrl).toBe(PORTABLE_ZLIBRARY_MIRRORS[0]);
  });

  it('keeps a hint that fits the one-line hint slot of the form', () => {
    const [described] = withPortablePreferences([zlibrary]);
    expect((described.baseUrlHint ?? '').length).toBeLessThanOrEqual(240);
  });
});
`;

export const portableZlibraryMod = {
  id: MOD_ID,
  description: 'Preselect a published Z-Library domain and list the mirrors in the settings form without touching the signed plugin.',
  apply(srcDir) {
    writeStandaloneFile(srcDir, SERVICE, PREFERENCE_SERVICE, { modId: MOD_ID });
    writeStandaloneFile(srcDir, SERVICE.replace('.service.ts', '.service.test.ts'), SPEC, { modId: MOD_ID });

    // The adapters list is what the settings form renders, so the preference is read there.
    editSource(srcDir, REGISTRY, (source) => {
      let next = replaceOnce(source,
        "import { PluginLoaderService } from './plugins/plugin-loader.service';",
        "import { PluginLoaderService } from './plugins/plugin-loader.service';\nimport { withPortablePreferences } from './portable-indexer-preference.service';",
        { modId: MOD_ID, file: REGISTRY, marker: 'withPortablePreferences' });
      return replaceOnce(next, '    return this.all().map((adapter) => (adapter instanceof PluginIndexerAdapter ? describePlugin(adapter) : describeBuiltIn(adapter)));',
        '    return withPortablePreferences(this.all().map((adapter) => (adapter instanceof PluginIndexerAdapter ? describePlugin(adapter) : describeBuiltIn(adapter))));',
        { modId: MOD_ID, file: REGISTRY, marker: 'withPortablePreferences(' });
    });

    // The refusal for a suggested domain the operator's own network cannot reach. The check has to
    // know which adapter is being saved, so the type travels down with the address.
    editSource(srcDir, CONFIG_SERVICE, (source) => {
      let next = replaceOnce(source, CALL_SNIPPET,
        'await this.assertReachableUrl(dto.baseUrl, dto.allowPrivateAddress ?? false, dto.adapterType);',
        { modId: MOD_ID, file: CONFIG_SERVICE, marker: 'dto.allowPrivateAddress ?? false, dto.adapterType' });
      // The type is only declared further down that method, so it is passed where it is known.
      next = replaceOnce(next, UPDATE_CALL_SNIPPET,
        'await this.assertReachableUrl(baseUrl, allowPrivate, dto.adapterType ?? existing.adapterType);',
        // The marker has to be the replaced text: the value itself already occurs in that method.
        { modId: MOD_ID, file: CONFIG_SERVICE, marker: 'assertReachableUrl(baseUrl, allowPrivate, dto.adapterType' });
      next = replaceOnce(next, SIGNATURE_SNIPPET,
        '  private async assertReachableUrl(baseUrl: string, allowPrivate: boolean, adapterType: string): Promise<void> {',
        { modId: MOD_ID, file: CONFIG_SERVICE, marker: 'adapterType: string): Promise<void>' });
      next = replaceOnce(next, ADDRESS_REFUSAL_SNIPPET, ADDRESS_REFUSAL_REPLACEMENT,
        { modId: MOD_ID, file: CONFIG_SERVICE, marker: "adapterType === 'zlibrary' ? ZLIBRARY_BLOCKED_HINT" });
      // Before the decorator, never between it and the class it decorates.
      return replaceOnce(next, '@Injectable()\nexport class IndexerConfigService {',
        `@Injectable()\nexport class IndexerConfigService {`.replace('@Injectable()', `${ADDRESS_HINT_CONSTANT.trim()}\n\n@Injectable()`),
        { modId: MOD_ID, file: CONFIG_SERVICE, marker: 'const ZLIBRARY_BLOCKED_HINT' });
    });

    for (const [locale, strings] of Object.entries(MESSAGES)) {
      editSource(srcDir, `${LOCALES}/${locale}.json`, (source) => {
        const catalog = JSON.parse(source);
        const fields = catalog.settings.system.requests.indexers.fields;
        fields.credential = { ...(fields.credential ?? {}), zlibrarySession: strings.zlibrarySession, zlibraryHelp: strings.zlibraryHelp };
        return JSON.stringify(catalog, null, 2) + '\n';
      });
    }

    editSource(srcDir, PANEL, (source) => {
      let next = replaceOnce(source,
        ':label="t(`settings.system.requests.indexers.fields.credential.${currentAdapter.credentialKind}`)"',
        ':label="credentialLabel"',
        { modId: MOD_ID, file: PANEL, marker: ':label="credentialLabel"' });
      next = replaceOnce(next,
        ':brief="t(\'settings.system.requests.indexers.fields.credentialBrief\')"',
        ':brief="credentialBrief"',
        { modId: MOD_ID, file: PANEL, marker: ':brief="credentialBrief"' });
      return addComputed(next);
    });
  },
  verify(srcDir) {
    const registry = readSource(srcDir, REGISTRY).text;
    const config = readSource(srcDir, CONFIG_SERVICE).text;
    const panel = readSource(srcDir, PANEL).text;
    const service = readSource(srcDir, SERVICE).text;
    if (!registry.includes('withPortablePreferences(this.all()') || !config.includes("adapterType === 'zlibrary' ? ZLIBRARY_BLOCKED_HINT") ||
        !config.includes('assertReachableUrl(baseUrl, allowPrivate, dto.adapterType ?? existing.adapterType)') || !config.includes('const ZLIBRARY_BLOCKED_HINT') ||
        !panel.includes('credentialLabel') || !panel.includes('credentialBrief') ||
        !service.includes("const DEFAULT_DOMAIN = DOMAINS[0]") || !service.includes('PORTABLE_ZLIBRARY_MIRRORS') ||
        !readSource(srcDir, `${LOCALES}/ru.json`).text.includes('zlibrarySession') ||
        !readSource(srcDir, SERVICE.replace('.service.ts', '.service.test.ts')).text.includes("toBe('https://z-lib.cx')")) {
      throw new Error(`[mod:${MOD_ID}] Z-Library setup form is missing`);
    }
  },
};

/**
 * Declares the two values the panel's template now reads. `credentialBrief` already exists in that
 * script (the download clients panel keeps one too), so it is only added when absent.
 */
function addComputed(source) {
  const anchor = /^function baseUrlHint\(type: string\): string \{/m;
  const match = anchor.exec(source);
  if (!match) throw new Error(`[mod:${MOD_ID}] baseUrlHint() not found in ${PANEL}`);
  const lines = [];
  if (!/^const credentialBrief\b/m.test(source)) {
    lines.push(
      '// A plugin credential is one value for every adapter; this one takes a password or a session',
      '// line, so the hint says so rather than leaving the operator to guess.',
      'const credentialBrief = computed(() =>',
      "  currentAdapter.value?.type === 'zlibrary'",
      "    ? t('settings.system.requests.indexers.fields.credential.zlibraryHelp')",
      "    : t('settings.system.requests.indexers.fields.credentialBrief'),",
      ')',
      '',
    );
  }
  if (!/^const credentialLabel\b/m.test(source)) {
    lines.push(
      'const credentialLabel = computed(() => {',
      '  const kind = currentAdapter.value?.credentialKind',
      "  if (!kind) return ''",
      "  if (currentAdapter.value?.type === 'zlibrary') return t('settings.system.requests.indexers.fields.credential.zlibrarySession')",
      '  return t(`settings.system.requests.indexers.fields.credential.${kind}`)',
      '})',
      '',
    );
  }
  const withComputed = `${source.slice(0, match.index)}${lines.join('\n')}${source.slice(match.index)}`;
  // `computed` has to be imported; upstream imports it already, so this only guards a future change.
  return /import\s*\{[^}]*\bcomputed\b[^}]*\}\s*from\s*['"]vue['"]/.test(withComputed)
    ? withComputed
    : withComputed.replace(/(<script setup[^>]*>\n)/, "$1import { computed } from 'vue'\n");
}
