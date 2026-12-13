import assert from 'node:assert/strict';
import test from 'node:test';
import {
  patchGoodreadsProxyConfig,
  patchGoodreadsProxyDto,
  patchGoodreadsProxyProvider,
  patchGoodreadsProxyRows,
  patchGoodreadsProxyType,
} from '../mods/portable-goodreads-proxy.mjs';

test('Goodreads proxy config is represented in types, DTO, defaults, merge and settings UI', () => {
  const type = patchGoodreadsProxyType('export interface SimpleProviderConfig {\n  enabled: boolean;\n}\nexport interface ProviderConfigurations {\n  goodreads: SimpleProviderConfig;\n}');
  assert.match(type, /interface GoodreadsProviderConfig/);
  assert.match(type, /goodreads: GoodreadsProviderConfig/);

  const dto = patchGoodreadsProxyDto('export class SimpleProviderConfigDto {\n  @IsOptional() @IsBoolean() enabled?: boolean;\n}\nexport class UpdateProviderConfigDto {\n  @IsOptional() @ValidateNested() @Type(() => SimpleProviderConfigDto) goodreads?: SimpleProviderConfigDto;\n}');
  assert.match(dto, /class GoodreadsProviderConfigDto/);
  assert.match(dto, /goodreads\?: GoodreadsProviderConfigDto/);

  const config = patchGoodreadsProxyConfig(`const DEFAULT_CONFIG = {\n  goodreads: { enabled: true },\n};\ncreateDefaultConfig() { return { goodreads: { ...DEFAULT_CONFIG.goodreads } }; }\nmergeConfig(base, next) { return {\n      goodreads: mergeSimpleConfig(base.goodreads, next.goodreads),\n    }; }`);
  assert.match(config, /proxyUrl: ''/);
  assert.match(config, /proxyUrl: asString/);

  const rows = patchGoodreadsProxyRows("{ key: 'goodreads', label: 'Goodreads', group: 'books', hint: t('settings.metadata.providers.hints.goodreads'), fields: [] },");
  assert.match(rows, /key: 'proxyUrl'/);
});

test('Goodreads provider routes both canonical and fallback-host requests through the configured dispatcher', () => {
  const source = `import { authorProviderFetch, authorRequestSignal } from '../author-fetch';\nconst MAX_LIMIT = 25;\nasync fetchText() {\n      const requestSignal = authorRequestSignal(REQUEST_TIMEOUT_MS, signal);\n      let res: Response;\n      try {\n        res = await authorProviderFetch(url, { headers, signal: requestSignal });\n      } catch (error) {\n        res = await authorProviderFetch(alternateUrl, { headers, signal: requestSignal });\n      }\n}`;
  const patched = patchGoodreadsProxyProvider(source);
  assert.match(patched, /new ProxyAgent\(proxyUrl\)/);
  assert.equal((patched.match(/dispatcher: goodreadsProxy/g) ?? []).length, 2);
  assert.match(patched, /proxyUrl\);/);
});
