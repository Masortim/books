// Optional per-provider HTTP(S) proxy for Goodreads. Browser proxy settings are
// not inherited by the BookOrbit server, so this configuration is applied to its
// Node fetch dispatcher only for Goodreads author metadata requests.
import { editSource, readSource, replaceOnce } from './helpers.mjs';

const MOD_ID = 'portable-goodreads-proxy';
const TYPE = 'packages/types/src/metadata-preferences.ts';
const DTO = 'server/src/modules/metadata-preferences/dto/update-provider-config.dto.ts';
const CONFIG = 'server/src/modules/metadata-preferences/provider-config.service.ts';
const PROVIDER = 'server/src/modules/authors/metadata/providers/goodreads/goodreads.provider.ts';
const BOOK_PROVIDER = 'server/src/modules/metadata-fetch/providers/goodreads/goodreads.provider.ts';
const ROWS = 'client/src/features/settings/metadata-preferences/composables/useProviderRows.ts';

export function patchGoodreadsProxyType(source) {
  if (source.includes('interface GoodreadsProviderConfig')) return source;
  return replaceOnce(source, 'export interface SimpleProviderConfig {\n  enabled: boolean;\n}', `export interface SimpleProviderConfig {\n  enabled: boolean;\n}\n\nexport interface GoodreadsProviderConfig {\n  enabled: boolean;\n  proxyUrl: string;\n}`, { modId: MOD_ID, file: TYPE, step: 'define Goodreads proxy settings' })
    .replace('  goodreads: SimpleProviderConfig;', '  goodreads: GoodreadsProviderConfig;');
}

export function patchGoodreadsProxyDto(source) {
  if (source.includes('class GoodreadsProviderConfigDto')) return source;
  return replaceOnce(source, 'export class SimpleProviderConfigDto {\n  @IsOptional() @IsBoolean() enabled?: boolean;\n}', `export class SimpleProviderConfigDto {\n  @IsOptional() @IsBoolean() enabled?: boolean;\n}\n\nexport class GoodreadsProviderConfigDto {\n  @IsOptional() @IsBoolean() enabled?: boolean;\n  @IsOptional() @IsString() proxyUrl?: string;\n}`, { modId: MOD_ID, file: DTO, step: 'accept Goodreads proxy URL' })
    .replace('@Type(() => SimpleProviderConfigDto) goodreads?: SimpleProviderConfigDto;', '@Type(() => GoodreadsProviderConfigDto) goodreads?: GoodreadsProviderConfigDto;');
}

export function patchGoodreadsProxyConfig(source) {
  let out = source;
  out = out.replace('goodreads: { enabled: true },', "goodreads: { enabled: true, proxyUrl: '' },");
  out = out.replace('goodreads: { ...DEFAULT_CONFIG.goodreads },', 'goodreads: { ...DEFAULT_CONFIG.goodreads },');
  out = out.replace('goodreads: mergeSimpleConfig(base.goodreads, next.goodreads),', `goodreads: {\n        enabled: asBoolean(asObject(next.goodreads).enabled, base.goodreads.enabled),\n        proxyUrl: asString(asObject(next.goodreads).proxyUrl, base.goodreads.proxyUrl),\n      },`);
  if (out === source) throw new Error(`[mod:${MOD_ID}] config target snippets not found`);
  return out;
}

export function patchGoodreadsProxyRows(source) {
  return replaceOnce(source,
    "{ key: 'goodreads', label: 'Goodreads', group: 'books', hint: t('settings.metadata.providers.hints.goodreads'), fields: [] },",
    `{\n      key: 'goodreads', label: 'Goodreads', group: 'books', hint: t('settings.metadata.providers.hints.goodreads'),\n      fields: [{ key: 'proxyUrl', label: 'HTTP proxy', type: 'text', placeholder: 'http://127.0.0.1:8080', helper: 'Optional HTTP or HTTPS proxy used only for Goodreads requests. Leave empty to connect directly.', alwaysEditable: true, widthClass: 'sm:w-[26rem]' }],\n    },`,
    { modId: MOD_ID, file: ROWS, step: 'add Goodreads proxy setting to provider controls' },
  );
}

export function patchGoodreadsProxyProvider(source) {
  let out = source;
  if (!out.includes("import { ProxyAgent } from 'undici';")) {
    out = replaceOnce(out, "import { authorProviderFetch, authorRequestSignal } from '../author-fetch';", `import { authorProviderFetch, authorRequestSignal } from '../author-fetch';\nimport { ProxyAgent } from 'undici';`, { modId: MOD_ID, file: PROVIDER, step: 'import HTTP proxy dispatcher' });
  }
  const helperAnchor = 'const MAX_LIMIT = 25;';
  const helper = `const MAX_LIMIT = 25;\n\nlet cachedGoodreadsProxyUrl = '';\nlet cachedGoodreadsProxyAgent: ProxyAgent | undefined;\nfunction goodreadsProxyDispatcher(value: string): ProxyAgent | undefined {\n  const proxyUrl = value.trim();\n  if (!proxyUrl) return undefined;\n  let parsed: URL;\n  try { parsed = new URL(proxyUrl); } catch { throw new Error('Goodreads proxy URL must be a valid HTTP(S) URL'); }\n  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {\n    throw new Error('Goodreads proxy must be an HTTP(S) URL without embedded credentials');\n  }\n  if (proxyUrl !== cachedGoodreadsProxyUrl) {\n    void cachedGoodreadsProxyAgent?.close().catch(() => undefined);\n    cachedGoodreadsProxyUrl = proxyUrl;\n    cachedGoodreadsProxyAgent = new ProxyAgent(proxyUrl);\n  }\n  return cachedGoodreadsProxyAgent;\n}`;
  if (!out.includes('function goodreadsProxyDispatcher')) out = replaceOnce(out, helperAnchor, helper, { modId: MOD_ID, file: PROVIDER, step: 'create safe, cached proxy dispatcher' });
  const tryAnchor = '      const requestSignal = authorRequestSignal(REQUEST_TIMEOUT_MS, signal);';
  if (!out.includes('const goodreadsProxy = goodreadsProxyDispatcher')) {
    out = replaceOnce(out, tryAnchor, `${tryAnchor}\n      const goodreadsProxy = goodreadsProxyDispatcher((await this.providerConfig.getConfig()).goodreads.proxyUrl);`, { modId: MOD_ID, file: PROVIDER, step: 'load Goodreads proxy setting for each request' });
  }
  out = out.replace('authorProviderFetch(url, { headers, signal: requestSignal })', "authorProviderFetch(url, { headers, signal: requestSignal, ...(goodreadsProxy ? { dispatcher: goodreadsProxy } : {}) } as RequestInit)");
  out = out.replace('authorProviderFetch(alternateUrl, { headers, signal: requestSignal })', "authorProviderFetch(alternateUrl, { headers, signal: requestSignal, ...(goodreadsProxy ? { dispatcher: goodreadsProxy } : {}) } as RequestInit)");
  out = out.replace('    try {\n      const res = await fetchWithThrottle(url, { headers: JSON_HEADERS, signal: buildRequestSignal(PROVIDER_TIMEOUT_MS.SCRAPE, signal) });', `    try {\n      const goodreadsProxy = goodreadsProxyDispatcher((await this.providerConfig.getConfig()).goodreads.proxyUrl);\n      let res = await fetchWithThrottle(url, { headers: JSON_HEADERS, signal: buildRequestSignal(PROVIDER_TIMEOUT_MS.SCRAPE, signal), ...(goodreadsProxy ? { dispatcher: goodreadsProxy } : {}) } as RequestInit);\n      if ((res.status === 202 || res.status >= 400) && url.startsWith('https://www.goodreads.com/') && !signal?.aborted) {\n        const alternateUrl = url.replace(/^https:\\/\\/www\\.goodreads\\.com(?=\\/)/, 'https://goodreads.com');\n        res = await fetchWithThrottle(alternateUrl, { headers: JSON_HEADERS, signal: buildRequestSignal(PROVIDER_TIMEOUT_MS.SCRAPE, signal), ...(goodreadsProxy ? { dispatcher: goodreadsProxy } : {}) } as RequestInit);\n      }`);
  if (!out.includes('dispatcher: goodreadsProxy')) throw new Error(`[mod:${MOD_ID}] Goodreads fetch calls not found`);
  return out;
}

export function patchGoodreadsBookProvider(source) {
  let out = source;
  if (!out.includes("import { ProxyAgent } from 'undici';")) {
    out = replaceOnce(out, "import { fetchWithThrottle } from '../../fetch-with-throttle';", `import { fetchWithThrottle } from '../../fetch-with-throttle';\nimport { ProxyAgent } from 'undici';`, { modId: MOD_ID, file: BOOK_PROVIDER, step: 'import HTTP proxy dispatcher for book metadata' });
  }
  const helper = `type GoodreadsFetchOp = 'search' | 'search-autocomplete' | 'search-by-isbn' | 'lookup';`;
  const helperBlock = `${helper}\n\nlet cachedGoodreadsProxyUrl = '';\nlet cachedGoodreadsProxyAgent: ProxyAgent | undefined;\nfunction goodreadsProxyDispatcher(value: string): ProxyAgent | undefined {\n  const proxyUrl = value.trim();\n  if (!proxyUrl) return undefined;\n  let parsed: URL;\n  try { parsed = new URL(proxyUrl); } catch { throw new Error('Goodreads proxy URL must be a valid HTTP(S) URL'); }\n  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {\n    throw new Error('Goodreads proxy must be an HTTP(S) URL without embedded credentials');\n  }\n  if (proxyUrl !== cachedGoodreadsProxyUrl) {\n    void cachedGoodreadsProxyAgent?.close().catch(() => undefined);\n    cachedGoodreadsProxyUrl = proxyUrl;\n    cachedGoodreadsProxyAgent = new ProxyAgent(proxyUrl);\n  }\n  return cachedGoodreadsProxyAgent;\n}\n\nasync function fetchGoodreadsWithFallback(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {\n  const alternateUrl = url.replace(/^https:\\/\\/www\\.goodreads\\.com(?=\\/)/, 'https://goodreads.com');\n  let response: Response;\n  try {\n    response = await fetchWithThrottle(url, init);\n  } catch (error) {\n    if (signal?.aborted || alternateUrl === url) throw error;\n    response = await fetchWithThrottle(alternateUrl, init);\n    return response;\n  }\n  if ((response.status === 202 || response.status >= 400 || (response.ok && isWafChallenge(response.status, await response.clone().text()))) && alternateUrl !== url && !signal?.aborted) {\n    response = await fetchWithThrottle(alternateUrl, init);\n  }\n  return response;\n}`;
  if (!out.includes('function fetchGoodreadsWithFallback')) out = replaceOnce(out, helper, helperBlock, { modId: MOD_ID, file: BOOK_PROVIDER, step: 'add apex-host retry for network and WAF failures' });
  out = out.replace(
    '    try {\n      const res = await fetchWithThrottle(url, {\n        headers: HEADERS,\n        signal: buildRequestSignal(PROVIDER_TIMEOUT_MS.SCRAPE, context.deadline.signal),\n      });',
    '    try {\n      const goodreadsProxy = goodreadsProxyDispatcher((await this.providerConfig.getConfig()).goodreads.proxyUrl);\n      const res = await fetchGoodreadsWithFallback(url, { headers: HEADERS, signal: buildRequestSignal(PROVIDER_TIMEOUT_MS.SCRAPE, context.deadline.signal), ...(goodreadsProxy ? { dispatcher: goodreadsProxy } : {}) } as RequestInit, context.deadline.signal);',
  );
  out = out.replace(
    '    try {\n      const res = await fetchWithThrottle(url, { headers: JSON_HEADERS, signal: buildRequestSignal(PROVIDER_TIMEOUT_MS.SCRAPE, signal) });',
    '    try {\n      const goodreadsProxy = goodreadsProxyDispatcher((await this.providerConfig.getConfig()).goodreads.proxyUrl);\n      const res = await fetchGoodreadsWithFallback(url, { headers: JSON_HEADERS, signal: buildRequestSignal(PROVIDER_TIMEOUT_MS.SCRAPE, signal), ...(goodreadsProxy ? { dispatcher: goodreadsProxy } : {}) } as RequestInit, signal);',
  );
  if ((out.match(/fetchGoodreadsWithFallback\(url,/g) ?? []).length < 2) throw new Error(`[mod:${MOD_ID}] Goodreads book metadata fetch calls not found`);
  return out;
}

export const portableGoodreadsProxyMod = {
  id: MOD_ID,
  description: 'Route Goodreads book and author metadata requests through an optional HTTP(S) proxy, retrying the apex host after network and WAF failures.',
  apply(srcDir) {
    editSource(srcDir, TYPE, patchGoodreadsProxyType);
    editSource(srcDir, DTO, patchGoodreadsProxyDto);
    editSource(srcDir, CONFIG, patchGoodreadsProxyConfig);
    editSource(srcDir, ROWS, patchGoodreadsProxyRows);
    editSource(srcDir, PROVIDER, patchGoodreadsProxyProvider);
    editSource(srcDir, BOOK_PROVIDER, patchGoodreadsBookProvider);
  },
  verify(srcDir) {
    const type = readSource(srcDir, TYPE).text;
    const dto = readSource(srcDir, DTO).text;
    const config = readSource(srcDir, CONFIG).text;
    const rows = readSource(srcDir, ROWS).text;
    const provider = readSource(srcDir, PROVIDER).text;
    const bookProvider = readSource(srcDir, BOOK_PROVIDER).text;
    if (!type.includes('interface GoodreadsProviderConfig') || !dto.includes('proxyUrl?: string') ||
      !config.includes("goodreads: { enabled: true, proxyUrl: '' }") || !rows.includes("key: 'proxyUrl'") ||
      !provider.includes('dispatcher: goodreadsProxy') || (bookProvider.match(/dispatcher: goodreadsProxy/g) ?? []).length < 2) throw new Error(`[mod:${MOD_ID}] Goodreads proxy configuration is incomplete`);
  },
};
