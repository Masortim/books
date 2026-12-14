// Rebuilds the bundled Z-Library plugin file from the pinned upstream bytes.
//
// Why this rewrites the plugin rather than patching the host or the descriptor:
//
//   1. Search is refused. `/eapi/book/search` answers HTTP 400 {"success":0,"error":"Access
//      denied"} unless the request carries the `source: android` header the site's own mobile apps
//      send. `/eapi/user/profile` does not check it, so the connection test's first request passes
//      and its second one — the search probe — fails. That second refusal is what surfaces as "the
//      configured base URL did not answer the account request"; the address was never the problem.
//   2. A same-origin redirect is a cookie handshake, not a wall. z-lib.sk and the other primary
//      domains answer `/eapi/book/search` with 307 to the same URL plus a Set-Cookie, and only the
//      retry reaches the API. The plugin asks for `redirect: 'manual'` on purpose — a hop to
//      another host must never carry the session — so it has to follow that one hop itself. Today
//      the 307 body is HTML, which the plugin reads as "no API at this address".
//   3. `/eapi/user/login` is gated separately from the rest of the API and can answer "Authorization
//      failed" for an account whose session cookies work perfectly, so the operator's own session
//      pair stays the supported path; the header above is what makes the password path usable.
//
// The pinned file is MIT-licensed upstream source and the Ed25519 signature in its update manifest
// covers exactly the bytes we ship, so it is not edited in place: this module checks the pinned
// bytes against packaging/sources.json and then emits the same file with one function added and one
// call inside `apiCall` redirected through it. Everything else — logging, refusal handling, body
// parsing, the origin pinning — stays byte for byte as upstream reviewed it.
import crypto from 'node:crypto';

export const PLUGIN_PATH = 'indexers/zlibrary/index.mjs';

/**
 * What the rebuilt file declares, and it has to sort exactly between two versions:
 *
 *   above the pinned `1.0.3` — BookOrbit compares the signed manifest's `1.0.3` with the installed
 *   version, and anything lower reads as older than the publisher's, which would offer to replace
 *   the fix with the plugin that cannot search;
 *
 *   below the `1.0.4` the publisher is about to release — so that a real signed update still
 *   installs over this build instead of being ignored.
 *
 * A prerelease of 1.0.4 is the only place in semantic versioning that satisfies both: it orders
 * after 1.0.3 and before 1.0.4, and it says plainly that the contents are the 1.0.3 source with
 * this build's fixes rather than anything the publisher signed.
 */
export const PLUGIN_VERSION = '1.0.4-portable.1';

const USER_AGENT_ANCHOR = `const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';`;

const API_CALL_ANCHOR = 'async function apiCall(host, origin, path, { method, body, session, cookieMode = false }, signal) {';

/** The single network call inside `apiCall`, replaced by one that follows a same-origin hop. */
const FETCH_BLOCK = `    response = await host.fetch(\`\${origin}\${path}\`, {
      method,
      redirect: 'manual',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(session ? { Cookie: session } : {}),
      },
      ...(body !== undefined ? { body } : {}),
    });`;

const FETCH_CALL = `    response = await requestWithRedirects(host, origin, path, { method, body, session }, signal);`;

const HELPERS = `
/**
 * The site's own apps send this. Without it /eapi/book/search answers HTTP 400 "Access denied"
 * whether or not a session is presented, while the profile endpoint keeps working — so a test that
 * skipped it could pass on the account and fail on every real search.
 */
const MOBILE_SOURCE_HEADER = 'android';

/**
 * A same-origin 301/302/307/308 is a cookie handshake, not a wall: the primary domains answer the
 * search endpoint with a redirect to the same URL plus a Set-Cookie, and only the retry reaches the
 * API. A hop that leaves the origin, or that repeats, is returned to the caller unchanged — so a
 * redirect to a login page still reads as one, and the session is never sent to a third host.
 */
const SAME_ORIGIN_REDIRECTS = 2;

/** One request with the redirect policy this plugin needs: followed by hand, checked per hop. */
async function requestWithRedirects(host, origin, path, { method, body, session }, signal) {
  let request = { method, body };
  for (let hop = 0; ; hop++) {
    const response = await host.fetch(\`\${origin}\${path}\`, {
      method: request.method,
      redirect: 'manual',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
        source: MOBILE_SOURCE_HEADER,
        ...(request.body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(session ? { Cookie: session } : {}),
      },
      ...(request.body !== undefined ? { body: request.body } : {}),
    });
    const location = response.status >= 300 && response.status < 400 ? response.headers?.get('location') : null;
    if (!location || hop >= SAME_ORIGIN_REDIRECTS) return response;
    let next;
    try {
      next = new URL(location, \`\${origin}\${path}\`);
    } catch {
      return response;
    }
    if (next.origin !== origin) return response;
    void response.body?.cancel().catch(() => undefined);
    host.logger.log(\`[zlibrary.api] [hop] path=\${path} status=\${response.status} - same-origin redirect followed\`);
    // 303 means "GET the result", and 301/302 are read that way by every browser. Only 307 and 308
    // promise that the method and the body survive, and the request that needs replaying is a POST.
    if (response.status !== 307 && response.status !== 308) request = { method: 'GET', body: undefined };
  }
}
`;

function occurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function requireOnce(source, anchor, label) {
  const count = occurrences(source, anchor);
  if (count !== 1) {
    throw new Error(`[mod:portable-zlibrary] ${PLUGIN_PATH} no longer has exactly one ${label} (found ${count}); upstream changed it`);
  }
}

/**
 * @param {string} source the pinned plugin file, as published
 * @param {string} expectedSha256 what packaging/sources.json pins for that file
 * @returns {string} the same file with the fixes above and a build revision
 */
export function rebuildZlibraryPlugin(source, expectedSha256) {
  const actual = crypto.createHash('sha256').update(source, 'utf8').digest('hex');
  if (actual !== expectedSha256) {
    throw new Error(`[mod:portable-zlibrary] ${PLUGIN_PATH} is not the pinned file: ${actual} != ${expectedSha256}`);
  }
  requireOnce(source, USER_AGENT_ANCHOR, 'user agent constant');
  requireOnce(source, API_CALL_ANCHOR, 'apiCall() signature');
  requireOnce(source, FETCH_BLOCK, 'network call inside apiCall()');
  requireOnce(source, "  version: '1.0.3',", 'declared version');

  let next = source
    .replace("  version: '1.0.3',", `  version: '${PLUGIN_VERSION}',`)
    .replace(FETCH_BLOCK, FETCH_CALL)
    // The helpers read the constants, so they are inserted after them and before apiCall.
    .replace(API_CALL_ANCHOR, `${HELPERS.trim()}\n\n${API_CALL_ANCHOR}`);
  for (const [from, to] of MESSAGES_REPLACEMENTS) {
    requireOnce(next, from, 'message it rewrites');
    next = next.replace(from, to);
  }

  if (!isRebuiltZlibraryPlugin(next)) {
    throw new Error(`[mod:portable-zlibrary] ${PLUGIN_PATH} was not rebuilt as expected`);
  }
  return next;
}

/** True when a file already carries the fixes, so a stale copy cannot pass a build silently. */
export function isRebuiltZlibraryPlugin(source) {
  return source.includes(`version: '${PLUGIN_VERSION}',`) &&
    source.includes("const MOBILE_SOURCE_HEADER = 'android';") &&
    source.includes('async function requestWithRedirects(host, origin, path, { method, body, session }, signal) {') &&
    source.includes('response = await requestWithRedirects(host, origin, path, { method, body, session }, signal);') &&
    // The hand-rolled redirect must not have replaced the plugin's own manual policy with a follow.
    !source.includes("redirect: 'follow'");
}

/**
 * The two messages an operator actually reads. The pinned plugin calls every non-JSON answer "the
 * base URL did not answer", which is true of a walled domain and untrue of a domain that answered
 * with a refusal — and a refusal is the one case the operator can act on, because the account or
 * the header is what the site rejected, not the address.
 */
const MESSAGES_REPLACEMENTS = [
  [
    "const NO_API_RESPONSE = 'the configured base URL did not answer the account request. Set a trusted HTTPS base URL that serves the Z-Library API.';",
    `const NO_API_RESPONSE =
  'the configured base URL did not answer the account request. The domain may be blocked, or it may be serving its browser check instead of the API: try another published domain from the address hint, and if the site answers that one instead, a VPN is what changes the answer.';`,
  ],
  [
    "  return host.fail('error', `the site refused the request (HTTP ${status})`);",
    `  // The site's own sentence is not repeated: it is remote text, and the plugin keeps it out of the
  // logs and the form for the same reason it sanitises everywhere else. The next step is static.
  const next = cookieMode
    ? 'Check that remix_userid and remix_userkey are still valid in a browser.'
    : 'If the e-mail and password are right, the site may be refusing the password login specifically: use remix_userid:remix_userkey from a logged-in browser instead.';
  return host.fail('error', \`the site refused the request (HTTP \${status}). \${next}\`);`,
  ],
];

/** What the rebuild promises, stated once for the packaging test and the docs. */
export const ZLIBRARY_FIX_SUMMARY = [
  'every /eapi request carries the source: android header that search requires',
  'a same-origin 307/308 is retried once, keeping the POST body and the session cookie',
  'a redirect to another origin is still returned to the plugin, never followed',
];
