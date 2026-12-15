import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';

import { renderNotices } from '../lib/docs.mjs';
import {
  PLUGIN_PATH,
  PLUGIN_VERSION,
  ZLIBRARY_FIX_SUMMARY,
  isRebuiltZlibraryPlugin,
  rebuildZlibraryPlugin,
} from '../mods/zlibrary-plugin.mjs';

/**
 * The bundled Z-Library plugin could not pass its own connection test against a live domain, and the
 * two reasons are fixed by the rebuild these tests pin:
 *
 *   1. `/eapi/book/search` is refused with HTTP 400 "Access denied" unless the request carries the
 *      `source: android` header the site's mobile apps send. The profile endpoint does not care, so
 *      the failure landed on the test's second request and read as a bad base URL.
 *   2. A 307 to the *same* URL plus a Set-Cookie is how the primary domains hand out the cookie the
 *      API needs. The plugin asks for `redirect: 'manual'` so that no credential ever follows a hop
 *      to another host, and so it has to follow that one hop itself.
 *
 * The pinned file cannot be edited in the repository: its SHA-256 and Ed25519 signature are what the
 * update channel verifies. So the rebuild is a pure function of the pinned bytes, tested here against
 * the pinned hash and against a stub host that reproduces both failures.
 */

const PINNED_SHA256 = 'ea7b695308973cd4ef0165523ece56b29d2473c5752abc1c46422a96e9538ff1';
/**
 * The publisher's pinned bytes, read by URL rather than kept in this repository: a second copy of a
 * signed artifact is a second thing to keep in step with its signature.
 */
const PINNED_URL =
  'https://raw.githubusercontent.com/orbit-plugins/bookorbit-plugins-extra/cd36dff78b6ea96dd6817fb699fd20561d658330/indexers/zlibrary/index.mjs';

let pinnedCache;
/**
 * @returns {Promise<string>} the pinned file. Throws rather than skipping: these are the tests that
 * prove the shipped plugin can search, so a silent skip is the failure mode worth ruling out.
 */
async function pinnedPlugin() {
  if (pinnedCache) return pinnedCache;
  if (process.env.BO_ZLIBRARY_PLUGIN) {
    return (pinnedCache = verifyPinned(fs.readFileSync(process.env.BO_ZLIBRARY_PLUGIN, 'utf8'), process.env.BO_ZLIBRARY_PLUGIN));
  }
  // A local checkout of the publisher, for offline runs.
  for (const file of ['/tmp/plugins-extra/indexers/zlibrary/index.mjs']) {
    if (fs.existsSync(file)) {
      try {
        return (pinnedCache = verifyPinned(fs.readFileSync(file, 'utf8'), file));
      } catch { /* the checkout may be at another commit; fall through to the URL */ }
    }
  }
  let response;
  try {
    response = await fetch(PINNED_URL);
  } catch (error) {
    throw new Error(
      `cannot reach ${PINNED_URL} (${error.message}); set BO_ZLIBRARY_PLUGIN to the pinned file, ` +
        'or run the suite after the plugins stage of packaging/build.mjs has downloaded it',
    );
  }
  if (!response.ok) throw new Error(`cannot read the pinned Z-Library plugin: HTTP ${response.status} from ${PINNED_URL}`);
  return (pinnedCache = verifyPinned(await response.text(), PINNED_URL));
}

function verifyPinned(source, from) {
  const actual = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
  if (actual !== PINNED_SHA256) throw new Error(`${from} is not the pinned Z-Library plugin: ${actual}`);
  return source;
}

async function rebuilt() {
  return rebuildZlibraryPlugin(await pinnedPlugin(), PINNED_SHA256);
}

/** The smallest host a plugin needs, recording every request it is handed. */
function makeHost(responses) {
  const requests = [];
  const logs = [];
  return {
    requests,
    logs,
    logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
    buildSearchText: (query) => [query.title, query.author].filter(Boolean).join(' '),
    saveCredential: async () => undefined,
    fail: (failure, message) => Object.assign(new Error(`Z-Library: ${message}`), { failure }),
    fetch: async (url, init) => {
      requests.push({ url, init });
      return responses[requests.length - 1]?.(url, init) ?? new Response('', { status: 599 });
    },
  };
}

/**
 * BookOrbit's `compareVersions`, copied from the server so this test fails if the bundled version
 * stops sorting where the update check needs it to.
 */
function compare(left, right) {
  const parse = (value) => {
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
    return match ? [match[1], match[2], match[3], match[4]] : null;
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return 0;
  for (let index = 0; index < 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  if (!a[3] && b[3]) return 1;
  if (a[3] && !b[3]) return -1;
  if (!a[3] && !b[3]) return 0;
  const leftParts = a[3].split('.');
  const rightParts = b[3].split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    if (leftParts[index] === undefined) return -1;
    if (rightParts[index] === undefined) return 1;
    if (leftParts[index] === rightParts[index]) continue;
    if (/^\d+$/.test(leftParts[index]) && /^\d+$/.test(rightParts[index])) return Math.sign(Number(leftParts[index]) - Number(rightParts[index]));
    return leftParts[index] < rightParts[index] ? -1 : 1;
  }
  return 0;
}

/** A host that answers by URL, for the cases where the order of requests is not the point. */
function route(responder) {
  const requests = [];
  const logs = [];
  return {
    requests,
    logs,
    logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
    buildSearchText: (query) => [query.title, query.author].filter(Boolean).join(' '),
    saveCredential: async () => undefined,
    fail: (failure, message) => Object.assign(new Error(`Z-Library: ${message}`), { failure }),
    fetch: async (url, init) => {
      requests.push({ url, init });
      return responder(url, init);
    },
  };
}

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const wall = (location) => new Response('<html><center>DiamWall</center></html>', { status: 307, headers: { location } });

function config(overrides = {}) {
  return {
    id: 41,
    name: 'Z-Library',
    baseUrl: 'https://z-lib.sk',
    credential: 'remix_userid=12345678; remix_userkey=0123456789abcdef0123456789abcdef',
    settings: { ebookFormats: 'epub', email: '' },
    ...overrides,
  };
}

const query = { title: 'Dune', author: 'Frank Herbert', isbn13: null, limit: 5, mediaKind: 'ebook', language: null };

test('the rebuild refuses anything that is not the pinned file', async () => {
  const pinned = await pinnedPlugin();
  assert.throws(() => rebuildZlibraryPlugin(`${pinned}\n// edited`, PINNED_SHA256), /is not the pinned file/);
  // And it refuses a file it has already rebuilt: one pass, not a stack of them.
  const rebuiltOnce = await rebuilt();
  assert.throws(() => rebuildZlibraryPlugin(rebuiltOnce, PINNED_SHA256), /is not the pinned file/);
});

test('the rebuild changes only what it has to', async () => {
  const out = await rebuilt();
  assert.ok(isRebuiltZlibraryPlugin(out));
  assert.match(out, new RegExp(`version: '${PLUGIN_VERSION.replace(/\./g, '\\.')}'`));
  // Everything the pinned plugin guarantees about logging, refusal handling and origin pinning is
  // still there, unchanged, because only one call was redirected through the new helper.
  for (const kept of [
    "const NO_API_RESPONSE =",
    'function accountOrigin(config, host) {',
    "const session = { cookie: `remix_userid=${id}; remix_userkey=${key}` };",
    '.slice(0, MAX_REFUSAL_CHARS)',
    // `refusal()` is rewritten, but only to classify better: it still matches the site's sentence
    // rather than printing it, and still falls back to an error carrying only the status.
    "  if (status === 401 || status === 403 || /log ?in|auth|credential|password|session|user ?key|access denied|not ?verified|verify|confirm|captcha|robot/i.test(message)) {",
    "  return host.fail('error', `the site refused the request (HTTP ${status}). ${next}`);",
  ]) {
    assert.ok(out.includes(kept), `the rebuild dropped upstream code: ${kept}`);
  }
  // The manual redirect policy is the whole reason the hop is followed by hand; a `follow` here
  // would send the session cookie wherever a redirect pointed.
  assert.ok(!out.includes("redirect: 'follow'"));
  assert.equal(out.split('source: MOBILE_SOURCE_HEADER,').length - 1, 1);
});

test('every API request carries the header search requires', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  const host = makeHost([() => json({ success: 1, books: [] })]);
  await plugin.search(query, config(), host);
  assert.equal(host.requests.length, 1);
  assert.equal(host.requests[0].init.headers.source, 'android');
  // And the same request still carries everything it carried before.
  assert.equal(host.requests[0].init.headers.Cookie, config().credential);
  assert.equal(host.requests[0].init.redirect, 'manual');
});

test('a same-origin 307 is retried once with the body and the session kept', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  // Exactly what z-lib.sk answers: a 307 to the same URL with the cookie the API then wants.
  const host = makeHost([
    () => wall('https://z-lib.sk/eapi/book/search'),
    () => json({ success: 1, books: [{ id: 7, hash: 'ab12cd', title: 'Dune', extension: 'epub', filesize: 1024 }] }),
  ]);
  const releases = await plugin.search(query, config(), host);

  assert.equal(releases.length, 1, 'the search behind the redirect wall was not reached');
  assert.equal(host.requests.length, 2);
  assert.equal(host.requests[1].url, 'https://z-lib.sk/eapi/book/search');
  assert.equal(host.requests[1].init.method, 'POST', '307 promises the method, so it has to be replayed as a POST');
  assert.equal(host.requests[1].init.body, host.requests[0].init.body, 'the form body was dropped on the hop');
  assert.equal(host.requests[1].init.headers.Cookie, config().credential, 'the session was dropped on the hop');
  assert.equal(host.requests[1].init.headers.source, 'android');
});

test('the connection test passes where the pinned plugin failed', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  // What a live domain does: the profile answers, and the search the test probes for is walled by
  // exactly one same-origin redirect first.
  const host = makeHost([
    () => json({ success: 1, user: { downloads_limit: 10, downloads_today: 3 } }),
    () => wall('https://z-lib.sk/eapi/book/search'),
    () => json({ success: 1, books: [] }),
  ]);
  const result = await plugin.test(config(), host);

  assert.equal(result.success, true, `the pinned failure came back: ${result.error}`);
  assert.match(result.indexerName, /7 of 10 downloads left today/);
});

test('a redirect to another origin is never followed', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  const host = makeHost([() => wall('https://elsewhere.example/eapi/book/search')]);
  const error = await plugin.search(query, config(), host).catch((failure) => failure);

  assert.equal(host.requests.length, 1, 'the session was sent to a host the operator did not configure');
  // Still never followed, but the message now says so instead of blaming the domain: the operator is
  // told that the address redirected elsewhere and that the redirect is why no session was sent.
  assert.match(error.message, /redirected the account request to https:\/\/elsewhere\.example/);
});

test('a redirect loop stops rather than spinning', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  const host = makeHost([
    () => wall('https://z-lib.sk/eapi/book/search'),
    () => wall('https://z-lib.sk/eapi/book/search'),
    () => wall('https://z-lib.sk/eapi/book/search'),
  ]);
  const error = await plugin.search(query, config(), host).catch((failure) => failure);
  assert.ok(host.requests.length <= 3, `followed ${host.requests.length} hops`);
  // A loop is the site's browser check, and the message says that rather than listing three causes.
  assert.match(error.message, /redirect \(HTTP 307\) it did not resolve, which is its browser check/);
});

test('the refusal message names the next step without repeating the site’s text', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  const marker = 'remote-detail-that-must-not-be-logged';
  const host = route((url) =>
    url.endsWith('/eapi/user/login')
      ? json({ success: 1, user: { id: 12345678, remix_userkey: '0123456789abcdef0123456789abcdef' } })
      : json({ success: 0, error: `Unexpected response ${marker}` }, 400),
  );
  // With an e-mail set the plugin logs in first, so the refusal comes from the password path.
  const error = await plugin.search(query, config({ credential: 'secret', settings: { ebookFormats: 'epub', email: 'reader@example.com' } }), host).catch((failure) => failure);

  // Upstream's answer to an unrecognised refusal was "the site refused the request (HTTP 400)" and
  // nothing else, which is what an operator reported seeing; the status alone tells them nothing to
  // do. The reason is still not echoed, but the next step must be there.
  assert.ok(error.message.includes('HTTP 400'), error.message);
  assert.ok(!error.message.includes(marker), 'the site’s own text was echoed back');
  assert.ok(/remix_userid:remix_userkey/.test(error.message), 'the message does not say what to try instead');
  assert.ok(!host.logs.some((line) => line.includes(marker)));
});

/**
 * The three refusals that used to read the same, each now naming the cause the operator can act on.
 * This is the report that started this change: `Authorization failed` reached the operator as a bare
 * "the site refused the request (HTTP 400)".
 */
test('each refusal from the login endpoint names its own cause', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  const answer = (error) => route((url) =>
    url.endsWith('/eapi/user/login') ? json({ success: 0, error }, 400) : json({ success: 1, user: {} }),
  );

  const authorizationFailed = await plugin.test(config({ credential: 'secret', settings: { ebookFormats: 'epub', email: 'a@example.com' } }), answer('Authorization failed'));
  assert.equal(authorizationFailed.success, false);
  assert.match(authorizationFailed.error, /declining this account rather than the password/);
  assert.match(authorizationFailed.error, /remix_userid:remix_userkey/);
  assert.doesNotMatch(authorizationFailed.error, /^the site refused the request \(HTTP 400\)\.?$/);

  // "Too many logins" is a lockout, not a credential problem, and asking again makes the wait longer.
  const tooMany = await plugin.test(config({ credential: 'secret', settings: { ebookFormats: 'epub', email: 'b@example.com' } }), answer('Too many logins #2. Try again later.'));
  assert.match(tooMany.error, /wait a few minutes/);
  assert.doesNotMatch(tooMany.error, /remix_userid:remix_userkey/);

  // A genuinely wrong password must keep saying so, and must not be blamed on the login endpoint.
  const wrongPassword = await plugin.test(config({ credential: 'secret', settings: { ebookFormats: 'epub', email: 'c@example.com' } }), answer('Incorrect email or password'));
  assert.match(wrongPassword.error, /e-mail or password is wrong/);
  assert.doesNotMatch(wrongPassword.error, /declining this account/);
});

/**
 * An operator's report: with an e-mail saved AND the cookie line pasted into the credential field
 * (the README says "cookies как есть" is accepted), the pair was posted to /eapi/user/login as the
 * password, the site answered 400 "Authorization failed", and the message blamed the login endpoint.
 * A session pair authenticates every account call on its own, so it has to win over the e-mail field
 * whatever spelling it was pasted in.
 */
test('a session pair in the credential field is used as a session, even with an e-mail saved', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;

  for (const [label, credential] of [
    ['id:key', '1234567:abcdefABCDEF123456'],
    ['cookie line', 'remix_userid=1234567; remix_userkey=abcdefABCDEF123456'],
    ['two words', '1234567 abcdefABCDEF123456'],
  ]) {
    let logins = 0;
    let cookieSeen = null;
    const host = route(async (url) => {
      if (url.endsWith('/eapi/user/login')) { logins++; return json({ success: 0, error: 'Authorization failed' }, 400); }
      if (url.includes('/eapi/user/profile')) cookieSeen = true;
      return json({ success: 1, user: { id: 1234567, remix_userkey: 'abcdefABCDEF123456', downloads_limit: 10, downloads_today: 0 }, books: [] });
    });
    const result = await plugin.test(config({ credential, settings: { ebookFormats: 'epub', email: 'reader@example.com' } }), host);
    assert.equal(result.success, true, `${label}: ${result.error}`);
    assert.equal(logins, 0, `${label}: the pair was sent to the login endpoint as a password`);
    assert.ok(cookieSeen, `${label}: the session pair was not used for the account call`);
  }

  // A password that merely contains a colon or a space is still a password and must use the login.
  for (const password of ['pass:word', 'correct horse']) {
    let logins = 0;
    const host = route(async (url) => {
      if (url.endsWith('/eapi/user/login')) { logins++; return json({ success: 0, error: 'Authorization failed' }, 400); }
      return json({ success: 1, user: { id: 1, remix_userkey: 'k' } });
    });
    const result = await plugin.test(config({ credential: password, settings: { ebookFormats: 'epub', email: 'reader@example.com' } }), host);
    assert.equal(result.success, false);
    assert.equal(logins, 1, `${password} was not treated as a password`);
    assert.match(result.error, /login endpoint is declining this account/);
  }
});

test('the notices file marks the plugin as modified, as the MIT licence requires', () => {
  const notices = renderNotices({
    appVersion: 'v3.12.0',
    builtAt: '2026-12-13T00:00:00Z',
    patches: [],
    components: [],
    tools: {},
    upstream: { repository: 'https://github.com/bookorbit/bookorbit', commit: 'b'.repeat(40) },
    openPlugins: {
      repository: 'https://github.com/orbit-plugins/bookorbit-plugins-extra',
      commit: 'c'.repeat(40),
      apiVersion: 1,
      licenseFile: 'licenses/bookorbit-open-plugins-MIT.txt',
      plugins: [{ type: 'zlibrary', label: 'Z-Library', version: PLUGIN_VERSION, sha256: 'a'.repeat(64), rebuilt: 'mobile source header and same-origin redirect handling (this package only)' }],
    },
  }, []);

  assert.match(notices, new RegExp(`Z-Library \\(zlibrary\\) ${PLUGIN_VERSION.replace(/\./g, '\\.')}`));
  assert.match(notices, /Modified for this package:/);
  assert.match(notices, /every \/eapi request now carries the source header/);
  // A plugin that was not rebuilt must not be labelled as modified.
  const untouched = renderNotices({
    appVersion: 'v3.12.0',
    builtAt: '2026-12-13T00:00:00Z',
    patches: [],
    components: [],
    tools: {},
    upstream: { repository: 'https://github.com/bookorbit/bookorbit', commit: 'b'.repeat(40) },
    openPlugins: { repository: 'https://github.com/orbit-plugins/bookorbit-plugins-extra', commit: 'c'.repeat(40), apiVersion: 1, licenseFile: 'l',
      plugins: [{ type: 'libgen', label: 'Library Genesis', version: '2.3.0', sha256: 'd'.repeat(64) }] },
  }, []);
  assert.doesNotMatch(untouched, /Modified for this package:/);
});

test('the fix summary is what the code does', () => {
  assert.equal(ZLIBRARY_FIX_SUMMARY.length, 4);
  assert.match(ZLIBRARY_FIX_SUMMARY[0], /source: android/);
  assert.match(ZLIBRARY_FIX_SUMMARY[2], /never followed/);
  assert.match(ZLIBRARY_FIX_SUMMARY[3], /refusal names its cause/);
  assert.equal(PLUGIN_PATH, 'indexers/zlibrary/index.mjs');
  assert.equal(PLUGIN_VERSION, '1.0.4-portable.1');
  // BookOrbit's update check compares the signed manifest's 1.0.3 with this: it has to sort above
  // that (no "update" back to the broken plugin) and below 1.0.4 (a real release still installs).
  assert.equal(compare(PLUGIN_VERSION, '1.0.3'), 1);
  assert.equal(compare(PLUGIN_VERSION, '1.0.4'), -1);
  assert.equal(compare('1.0.4', PLUGIN_VERSION), 1);
  assert.match(PLUGIN_VERSION, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
});

/**
 * The build has to keep the result of installing the plugins. `assemble` reads `state.app.openPlugins`
 * and refuses to build a bundle without it — which is exactly how a release failed once the rebuild
 * was inlined into that call and the assignment went missing.
 */
test('the build assigns what installOpenPlugins returns, so assemble has something to assemble', () => {
  const build = fs.readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
  // The argument is itself a call (`installOpenPlugins(dir, rebuildOpenPlugins(source))`), so the
  // statement is matched whole rather than up to the first closing parenthesis.
  const install = build.match(/^\s*((?:state\.app\.openPlugins\s*=\s*)?installOpenPlugins\(.*\);)$/m);
  assert.ok(install, 'build.mjs no longer calls installOpenPlugins()');
  assert.match(install[1], /^state\.app\.openPlugins\s*=/, 'build.mjs calls installOpenPlugins() without keeping its result in state.app.openPlugins');
  // And the rebuild is what it installs, so the shipped bytes are the fixed ones.
  assert.match(install[1], /rebuildOpenPlugins\(pluginSource\)/);
});

/**
 * `verifyBundle` compares `manifest.json` to a five-field projection of `build-info.json`, and the
 * launcher validates the same five fields. So the manifest is a schema of its own: the `rebuilt`
 * note that the notices file needs must not leak into it, or a release fails at the verify stage
 * after the bundle is already assembled.
 */
test('the release manifest keeps its own schema while the notices still see the modification', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { rebuildOpenPlugins, installOpenPlugins } = await import('../lib/plugins.mjs');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zlibrary-manifest-'));
  try {
    const publisher = path.join(root, 'plugins');
    fs.mkdirSync(path.join(publisher, 'indexers', 'zlibrary'), { recursive: true });
    fs.writeFileSync(path.join(publisher, 'indexers', 'zlibrary', 'index.mjs'), await pinnedPlugin(), 'utf8');
    fs.writeFileSync(path.join(publisher, 'LICENSE'), 'MIT License\n', 'utf8');

    const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const source = {
      repository: 'https://github.com/orbit-plugins/bookorbit-plugins-extra',
      commit: 'c'.repeat(40),
      apiVersion: 1,
      directory: publisher,
      licenseFile: path.join(publisher, 'LICENSE'),
      licenseSha256: hash(path.join(publisher, 'LICENSE')),
      plugins: [{ type: 'zlibrary', label: 'Z-Library', version: '1.0.3', file: PLUGIN_PATH, sha256: hash(path.join(publisher, PLUGIN_PATH)) }],
    };

    const metadata = installOpenPlugins(path.join(root, 'app'), rebuildOpenPlugins(source));
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'app', 'portable-plugins', 'manifest.json'), 'utf8'));

    // What verifyBundle() builds from the metadata and compares with the manifest file.
    const projection = metadata.plugins.map(({ type, label, version, file, sha256 }) => ({ type, label, version, file, sha256 }));
    assert.deepEqual(manifest.plugins, projection, 'manifest.json and build-info.json disagree, so verify would fail');
    assert.deepEqual(Object.keys(manifest.plugins[0]).sort(), ['file', 'label', 'sha256', 'type', 'version']);

    // The facts the metadata still carries: the new version, the shipped bytes, and the notice.
    assert.equal(metadata.plugins[0].version, PLUGIN_VERSION);
    assert.equal(manifest.plugins[0].sha256, hash(path.join(root, 'app', 'portable-plugins', PLUGIN_PATH)));
    assert.match(metadata.plugins[0].rebuilt, /same-origin redirect/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Both failures this packaging change caused reached `main` and were found by the Windows build,
 * not by the tests above — because those build the manifest by hand or inspect the module in
 * isolation. This one runs the real order of operations (rebuild the pinned bytes, install them,
 * take the metadata that becomes `build-info.json`, verify the laid-out bundle) and is the check
 * that would have caught either one before a release was cut.
 */
test('a bundle built from the rebuilt plugin passes verifyBundle end to end', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const { installOpenPlugins } = await import('../lib/plugins.mjs');
  const { verifyBundle } = await import('../lib/bundle.mjs');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zlibrary-e2e-'));
  const bundleDir = path.join(root, 'BookOrbit-Portable');
  const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  try {
    // 1. A publisher tree, exactly as the plugins stage leaves it.
    const publisher = path.join(root, 'plugins');
    fs.mkdirSync(path.join(publisher, 'indexers', 'zlibrary'), { recursive: true });
    fs.writeFileSync(path.join(publisher, ...PLUGIN_PATH.split('/')), await pinnedPlugin(), 'utf8');
    const license = 'MIT License\nCopyright (c) Open Plugin Test\n';
    fs.writeFileSync(path.join(publisher, 'LICENSE'), license, 'utf8');

    const source = {
      repository: 'https://github.com/orbit-plugins/bookorbit-plugins-extra',
      commit: 'c'.repeat(40),
      apiVersion: 1,
      directory: publisher,
      licenseFile: path.join(publisher, 'LICENSE'),
      licenseSha256: hash(path.join(publisher, 'LICENSE')),
      plugins: [{
        type: 'zlibrary',
        label: 'Z-Library',
        version: '1.0.3',
        file: PLUGIN_PATH,
        sha256: hash(path.join(publisher, ...PLUGIN_PATH.split('/'))),
        rebuilt: 'mobile source header and same-origin redirect handling (this package only)',
      }],
    };

    // 2. The two calls the app stage makes, with the rebuilt bytes the ship actually carries.
    source.plugins[0].sha256 = crypto.createHash('sha256')
      .update(rebuildZlibraryPlugin(await pinnedPlugin(), PINNED_SHA256), 'utf8').digest('hex');
    fs.writeFileSync(
      path.join(publisher, ...PLUGIN_PATH.split('/')),
      rebuildZlibraryPlugin(await pinnedPlugin(), PINNED_SHA256),
      'utf8',
    );
    source.plugins[0].sha256 = hash(path.join(publisher, ...PLUGIN_PATH.split('/')));
    source.plugins[0].version = PLUGIN_VERSION;

    const appDir = path.join(root, 'app');
    const openPlugins = installOpenPlugins(appDir, source);
    const manifest = JSON.parse(fs.readFileSync(path.join(appDir, 'portable-plugins', 'manifest.json'), 'utf8'));

    // 3. What the assemble stage records as build-info.json.
    const info = {
      appVersion: 'v3.12.0',
      packageRevision: 'v3.12.0-portable.test',
      builtAt: '2026-12-14T00:00:00.000Z',
      builtBy: 'unit test',
      upstream: { repository: 'https://github.com/bookorbit/bookorbit', tag: 'v3.12.0', commit: 'b'.repeat(40) },
      patches: [],
      openPlugins,
      tools: { path: [] },
      components: [],
    };

    // 4. A bundle laid out the way assembleBundle() lays it out.
    const put = (relative, content = '') => {
      const target = path.join(bundleDir, ...relative.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    for (const relative of [
      'app/dist/main.js', 'app/dist/scripts/migrate.js', 'app/public/index.html', 'app/migrations/.keep', 'app/locales/.keep',
      'runtime/launcher/launcher.mjs', 'runtime/launcher/prowlarr.mjs', 'runtime/launcher/book-indexers.mjs',
      'runtime/launcher/domain-health.mjs', 'runtime/launcher/yandexbooks.mjs', 'runtime/launcher/server-preload.cjs',
      'Start-BookOrbit.cmd', 'Stop-BookOrbit.cmd', 'Update-BookOrbit.cmd', 'yandex-books.compose.yml',
      'README.txt', 'LICENSE', 'NOTICE', 'ADDITIONAL_TERMS.md',
    ]) put(relative, relative);
    for (const relative of fs.readdirSync(path.join(appDir, 'portable-plugins'), { recursive: true })) {
      const from = path.join(appDir, 'portable-plugins', relative);
      if (!fs.statSync(from).isFile()) continue;
      put(`app/portable-plugins/${relative.split(path.sep).join('/')}`, fs.readFileSync(from));
    }
    put('licenses/bookorbit-open-plugins-MIT.txt', license);
    put('THIRD-PARTY-NOTICES.txt', renderNotices(info, []));
    put('build-info.json', `${JSON.stringify(info, null, 2)}\n`);

    const bundle = { dir: bundleDir, folder: 'BookOrbit-Portable', hasRuntime: false, info };
    const verification = await verifyBundle({ paths: { work: root } }, bundle);

    assert.equal(verification.ok, true, `verifyBundle rejected the bundle:\n${verification.problems.join('\n')}`);
    // The two things the shipped bundle must be true about.
    assert.match(fs.readFileSync(path.join(bundleDir, 'THIRD-PARTY-NOTICES.txt'), 'utf8'), /Modified for this package:/);
    assert.match(
      fs.readFileSync(path.join(bundleDir, 'app', 'portable-plugins', ...PLUGIN_PATH.split('/')), 'utf8'),
      /MOBILE_SOURCE_HEADER = 'android'/,
    );
    // The manifest stays a five-field schema; only the metadata keeps the note.
    assert.deepEqual(Object.keys(manifest.plugins[0]).sort(), ['file', 'label', 'sha256', 'type', 'version']);
    assert.equal(manifest.plugins[0].version, PLUGIN_VERSION);
    assert.equal(openPlugins.plugins[0].rebuilt, source.plugins[0].rebuilt);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Every answer that was not the API used to produce one sentence — "the configured base URL did not
 * answer the account request. The domain may be blocked, or it may be serving its browser check" —
 * whatever the site actually did. An operator read exactly that from https://ru.z-lib.sk/, where the
 * address had answered and redirected elsewhere; nothing in the sentence said so, and the advice to
 * try another domain or a VPN would not have changed anything.
 */
test('an answer that is not the API is attributed to what the site did, not to the domain', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  // `route()` answers every hop the same way, which is what a wall does; `makeHost()` would run out
  // of stubs after the first hop and answer 599, hiding the redirect this test is about.
  // A fresh Response per request: the plugin reads the body, and a shared one is already consumed.
  const answer = (make) => route(() => make());

  // A redirect to another origin: the one action that helps is using that origin.
  const elsewhere = await plugin.search(query, config(), answer(() => wall('https://z-library.ec/eapi/book/search'))).catch((failure) => failure);
  assert.match(elsewhere.message, /redirected the account request to https:\/\/z-library\.ec/);
  assert.match(elsewhere.message, /Enter that address as the base URL/);

  // A redirect that does not resolve (a loop, or a wall that only sets a cookie): the browser check.
  const loop = await plugin.search(query, config(), answer(() => wall('https://z-lib.sk/eapi/book/search'))).catch((failure) => failure);
  assert.match(loop.message, /which is its browser check rather than the API/);

  // 403: also what the host answers for a URL outside the source's allowlist, so it must not read as
  // "the domain is blocked".
  const forbidden = await plugin.search(query, config(), answer(() => new Response('Forbidden', { status: 403 }))).catch((failure) => failure);
  assert.match(forbidden.message, /forbidden \(HTTP 403\)/);
  assert.doesNotMatch(forbidden.message, /did not answer the account request/);

  // A plain HTML wall keeps the original reading, which is right for it.
  const html = await plugin.search(query, config(), answer(() => new Response('<html>Access Denied</html>', { status: 517 }))).catch((failure) => failure);
  assert.match(html.message, /did not answer the account request/);
});

/**
 * DiamWall's gate answers a 307 back to the same URL together with a cookie (a __diamwall cookie on
 * the live site), and only a retry that sends that cookie back gets the API. Replaying the request
 * with the original session and nothing else kept bouncing off the wall until the hop limit, which
 * read as "the site answered with a redirect it did not resolve" while the address was fine.
 */
test('the cookie a same-origin 307 sets is sent back on the retry and on later calls', async () => {
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(await rebuilt())}`)).default;
  const ID = '1234567';
  let issued = false;
  const host = route((url, init) => {
    if (!issued) {
      issued = true;
      return new Response('', { status: 307, headers: { location: url, 'set-cookie': '__diamwall=abc123; Path=/; HttpOnly' } });
    }
    const cookie = init.headers.Cookie ?? '';
    if (!cookie.includes('__diamwall=abc123')) {
      return new Response('', { status: 307, headers: { location: url, 'set-cookie': '__diamwall=abc123; Path=/; HttpOnly' } });
    }
    if (url.includes('/eapi/book/search')) {
      return json({ success: 1, books: [{ id: 7, hash: 'ab12cd', title: 'Dune', extension: 'epub', filesize: 1024 }] });
    }
    return json({ success: 1, user: { id: 1, downloads_limit: 10, downloads_today: 0 } });
  });

  const releases = await plugin.search(query, config(), host);
  assert.equal(releases.length, 1, 'the search behind the wall was not reached');
  assert.ok(host.requests.some((r) => (r.init.headers.Cookie ?? '').includes('__diamwall=abc123')), 'the handshake cookie was never sent back');
  // The session still goes with it, and only to this origin.
  assert.ok(host.requests.every((r) => new URL(r.url).host === 'z-lib.sk'));
  assert.ok(host.requests.some((r) => (r.init.headers.Cookie ?? '').includes('remix_userid=1234567')));
});
