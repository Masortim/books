import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { renderReadme } from '../lib/docs.mjs';
import { ZLIBRARY_MIRRORS } from '../mods/portable-zlibrary.mjs';

/**
 * The Z-Library plugin is the one bundled source that needs an account, so the build cannot make it
 * search by itself. What it can do is stop asking the operator to invent an API address: the form
 * starts on a published domain and names the others. Everything here is about that promise, and
 * about the one it must never make — shipping somebody's session.
 */
const MOD_SOURCE = fs.readFileSync(new URL('../mods/portable-zlibrary.mjs', import.meta.url), 'utf8');

/** The service and spec text the mod writes, lifted out of the module so the shape can be asserted. */
function writtenFile(name) {
  const start = MOD_SOURCE.indexOf(`const ${name} = \``);
  assert.notEqual(start, -1, `${name} is not declared in the mod`);
  const body = MOD_SOURCE.slice(start + `const ${name} = \``.length);
  return body.slice(0, body.indexOf('\n`;'));
}

test('Z-Library form starts on the published domain the operator asked for', () => {
  assert.deepEqual(ZLIBRARY_MIRRORS, [
    'https://z-lib.fm',
    'https://libb.la',
    'https://z-lib.cx',
    'https://z-lib.mx',
    'https://z-library.im',
    'https://z-library.sk',
    'https://z-lib.sk',
  ]);
  // The generated service takes the first entry as the starting address rather than repeating it.
  const service = writtenFile('PREFERENCE_SERVICE');
  assert.match(service, /const DOMAINS = PORTABLE_ZLIBRARY_MIRRORS;/);
  assert.match(service, /const DEFAULT_DOMAIN = DOMAINS\[0\];/);
  assert.match(service, /return \{ defaultBaseUrl: DEFAULT_DOMAIN, baseUrlHint: BASE_URL_HINT \};/);
});

test('the address hint lists every other published domain', () => {
  const service = writtenFile('PREFERENCE_SERVICE');
  assert.match(service, /DOMAINS\.slice\(1\)\.join\(', '\)/, 'the hint must be built from the mirror list, not typed out');
  for (const host of ['libb.la', 'z-lib.cx', 'z-lib.mx', 'z-library.im', 'z-library.sk', 'z-lib.sk']) {
    assert.ok(MOD_SOURCE.includes(`https://${host}`), `mirror ${host} is missing from the build`);
  }
});

test('no session, password or account id is ever written into the build', () => {
  // A session line looks like `remix_userid:remix_userkey`: a number and a long token. Nothing like
  // that may appear anywhere in the mod, because the archive is public.
  assert.doesNotMatch(MOD_SOURCE, /remix_userid\s*[:=]\s*\d{4,}/i);
  assert.doesNotMatch(MOD_SOURCE, /remix_userkey\s*[:=]\s*[A-Za-z0-9]{8,}/i);
  assert.doesNotMatch(MOD_SOURCE, /blackbox@z-library\.so/);
  // It creates no source row either: an indexer with a credential baked in would be one.
  assert.doesNotMatch(MOD_SOURCE, /indexers\.create\(/);
  assert.match(writtenFile('PREFERENCE_SERVICE'), /if \(type !== ZLIBRARY\) return null;/);
});

test('only the Z-Library descriptor is touched; every other source passes through by identity', () => {
  const service = writtenFile('PREFERENCE_SERVICE');
  assert.match(service, /return preference \? \{ \.\.\.descriptor, \.\.\.preference \} : descriptor;/);
  assert.match(service, /export function withPortablePreferences\(descriptors: IndexerAdapterDescriptor\[\]\)/);
  // The bundled plugin file is hash-pinned and signed, so the address may not come from editing it.
  assert.doesNotMatch(MOD_SOURCE, /indexers\/zlibrary\/index\.mjs/);
});

test('the refusal for a blocked domain names the next step only for Z-Library', () => {
  assert.match(MOD_SOURCE, /adapterType === 'zlibrary' \? ZLIBRARY_BLOCKED_HINT : ''/);
  assert.match(MOD_SOURCE, /const ZLIBRARY_BLOCKED_HINT =/);
  // Every other source keeps the upstream wording about torznab proxies and private addresses.
  assert.match(MOD_SOURCE, /const hint = isPrivateAddress && adapterType === 'zlibrary'/);
});

test('the credential field is named for what it takes, in the operator’s own language', () => {
  for (const locale of ['en', 'ru', 'de', 'es', 'fr', 'it', 'pt']) {
    assert.ok(MOD_SOURCE.includes(`${locale}: {`), `${locale} strings are missing`);
  }
  assert.ok(MOD_SOURCE.includes('zlibrarySession:'), 'the credential label key is missing');
  assert.ok(MOD_SOURCE.includes('zlibraryHelp:'), 'the credential hint key is missing');
  assert.ok(MOD_SOURCE.includes('zlibrarySession: \'ID сессии или пароль\''), 'ru label regressed');
});

test('packaged instructions explain both ways to supply the account, and where the code comes from', () => {
  const readme = renderReadme({
    appVersion: 'v3.12.0',
    builtAt: '2026-12-13T00:00:00Z',
    patches: [],
    upstream: { repository: 'https://github.com/bookorbit/bookorbit', tag: 'v3.12.0', commit: 'a'.repeat(40) },
    components: [],
    tools: { path: [] },
    openPlugins: { plugins: [{ label: 'Z-Library' }] },
  });
  const start = readme.indexOf('Z-Library: «Версия актуальна»');
  assert.notEqual(start, -1, 'the Z-Library section disappeared from the packaged README');
  const section = readme.slice(start, readme.indexOf('\n\n', start));
  assert.match(section, /https:\/\/z-lib\.fm/, 'the starting address is not documented');
  for (const host of ['libb.la', 'z-lib.cx', 'z-lib.mx', 'z-library.im', 'z-library.sk', 'z-lib.sk']) {
    assert.ok(section.includes(host), `the packaged README omits ${host}`);
  }
  assert.match(section, /remix_userid/, 'the README does not say where the session code is found');
  assert.match(section, /пароль/, 'the README does not mention the password login');
  assert.match(section, /зашифрованном/, 'the README does not say the fields are stored encrypted');
  // It must not still tell the operator that a trusted address has to be found by hand.
  assert.doesNotMatch(section, /укажите доверенный HTTPS-адрес/);
  // A failing test is not a bad address: the section has to say what it actually means, and that
  // the bundled plugin is a modified copy rather than the signed release under its own version.
  assert.match(section, /доработанная копия подписанного выпуска 1\.0\.3/, 'the README does not say the plugin was modified');
  assert.match(section, /VPN/, 'the README does not name the network cause');
});
