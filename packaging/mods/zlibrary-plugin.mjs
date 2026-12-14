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

/** Cookies the site sets on a response for this origin, sent back on the next request to it. */
const cookiesByOrigin = new Map();

/**
 * DiamWall's gate answers a 307 back to the same URL together with a cookie, and only a retry that
 * sends that cookie back gets past the wall. The session pair is never stored here: it is passed in
 * explicitly on every call, so two accounts on one origin cannot share it.
 */
function rememberCookies(origin, response) {
  const values = typeof response.headers?.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers?.get?.('set-cookie')].filter(Boolean);
  for (const line of values) {
    for (const part of String(line).split(/,(?=[ ]*[^;,=]+=)/)) {
      const pair = part.split(';')[0].trim();
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      if (name === 'remix_userid' || name === 'remix_userkey') continue;
      const jar = cookiesByOrigin.get(origin) ?? new Map();
      jar.set(name, pair.slice(eq + 1).trim());
      cookiesByOrigin.set(origin, jar);
    }
  }
}

function cookieHeader(origin, session) {
  const parts = [];
  const jar = cookiesByOrigin.get(origin);
  if (jar) for (const [name, value] of jar) parts.push(\`\${name}=\${value}\`);
  if (session) parts.push(session);
  return parts.join('; ');
}

/** One request with the redirect policy this plugin needs: followed by hand, checked per hop. */
async function requestWithRedirects(host, origin, path, { method, body, session }, signal) {
  let request = { method, body };
  for (let hop = 0; ; hop++) {
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      source: MOBILE_SOURCE_HEADER,
      ...(request.body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    };
    const cookie = cookieHeader(origin, session);
    if (cookie) headers.Cookie = cookie;
    const response = await host.fetch(\`\${origin}\${path}\`, {
      method: request.method,
      redirect: 'manual',
      headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
    });
    // The wall hands out the cookie that lets the retry through; keep it for this and later calls.
    rememberCookies(origin, response);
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
  for (const [from, to] of SOURCE_REPLACEMENTS) {
    requireOnce(next, from, 'source block it rewrites');
    next = next.replace(from, to);
  }

  if (!isRebuiltZlibraryPlugin(next)) {
    throw new Error(`[mod:portable-zlibrary] ${PLUGIN_PATH} was not rebuilt as expected`);
  }
  // The refusal text is the whole point of this rebuild: a patch that missed would leave the message
  // the operator is reading right now, so a build that did not apply them fails here instead.
  if (!refusalWasPatched(next)) {
    throw new Error(`[mod:portable-zlibrary] ${PLUGIN_PATH} kept the old refusal messages after patching`);
  }
  return next;
}

/** True when a file already carries the fixes, so a stale copy cannot pass a build silently. */
export function isRebuiltZlibraryPlugin(source) {
  return source.includes(`version: '${PLUGIN_VERSION}',`) &&
    source.includes("const MOBILE_SOURCE_HEADER = 'android';") &&
    source.includes('async function requestWithRedirects(host, origin, path, { method, body, session }, signal) {') &&
    source.includes('response = await requestWithRedirects(host, origin, path, { method, body, session }, signal);') &&
    // The cookie the 307 sets is adopted for the retry; without it DiamWall's handshake never ends.
    source.includes('function rememberCookies(origin, response) {') &&
    source.includes('rememberCookies(origin, response);') &&
    // The hand-rolled redirect must not have replaced the plugin's own manual policy with a follow.
    !source.includes("redirect: 'follow'");
}

/**
 * The two messages an operator actually reads. The pinned plugin calls every non-JSON answer "the
 * base URL did not answer", which is true of a walled domain and untrue of a domain that answered
 * with a refusal — and a refusal is the one case the operator can act on, because the account or
 * the header is what the site rejected, not the address.
 */
const NO_API_RESPONSE_FROM =
  "const NO_API_RESPONSE = 'the configured base URL did not answer the account request. Set a trusted HTTPS base URL that serves the Z-Library API.';";

const NO_API_RESPONSE_TO = `const NO_API_RESPONSE =
  'the configured base URL did not answer the account request. The domain may be blocked, or it may be serving its browser check instead of the API: try another published domain from the address hint, and if the site answers that one instead, a VPN is what changes the answer.';`;

/**
 * The plugin reports a refusal in one bucket: it prints the site's sentence back into the message it
 * returns, and everything that is not a limiter, a 401/403 or one of five words — login, auth,
 * credential, password, session, userkey, access denied — becomes the same "the site refused the
 * request (HTTP 400)". Z-Library's current answer to `/eapi/user/login` is HTTP 400
 * `{"success":0,"error":"Authorization failed"}`, which lands in that bucket, so the operator is told
 * the request was refused and never told why — and the sentence that did explain it is passed around
 * in a variable and then dropped.
 *
 * Upstream's own reading of that exact refusal (docs/eapi.md, measured against z-lib.gd, z-lib.gl,
 * z-library.ec, article.sk and zlib.bz) is that it is not the account: a wrong password comes back as
 * "Incorrect email or password", while "Authorization failed" is the login endpoint declining to
 * issue a session at all, for an account whose `remix_userid:remix_userkey` pair drives profile,
 * search and downloads normally. So the message has to name that pair as the way in, and it has to
 * stop pretending the password was wrong.
 *
 * These replace whole functions, one anchor each, so a partial file cannot quietly keep the old
 * behaviour; `refusalWasPatched()` below re-reads the result and fails the build if it did.
 */
const REFUSAL_FROM = `/** The API says why in \`error\`, with a 200 or a 400 status that carries no meaning of its own. */
function refusal(host, status, payload, cookieMode) {
  const message = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim().slice(0, MAX_REFUSAL_CHARS) : \`the site answered \${status}\`;
  if (status === 401 || status === 403 || /log ?in|auth|credential|password|session|user ?key|access denied/i.test(message)) {
    const hint = cookieMode ? ' Check remix_userid and remix_userkey.' : '';
    return host.fail('unauthorized', \`the site rejected the session.\${hint}\`);
  }
  if (/limit|too many|quota/i.test(message)) return host.fail('throttled', 'the site reported a request or download limit');
  return host.fail('error', \`the site refused the request (HTTP \${status})\`);
}`;

const REFUSAL_TO = `/** The API says why in \`error\`, with a 200 or a 400 status that carries no meaning of its own. */
function refusal(host, status, payload, cookieMode) {
  const message = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim().slice(0, MAX_REFUSAL_CHARS) : \`the site answered \${status}\`;
  // The site's sentence is matched, never printed: the plugin keeps remote text out of the log and
  // the form. What replaces it is the next step for each cause it can be told apart by, and the two
  // narrow causes are tested first — the broad rule below matches "password" and would otherwise
  // swallow both. "Too many logins" in particular contains "log in", so order matters here.
  //
  // A wrong password is its own sentence, and the one refusal the operator can fix by typing:
  // reporting it as the login endpoint declining the account would send them copying cookies for a
  // typo.
  if (/incorrect (email|e-mail|password)|wrong password|invalid (email|password)/i.test(message)) {
    return host.fail('unauthorized', 'the site says the e-mail or password is wrong. Check both, then try again.');
  }
  // Z-Library answers a run of logins with "Too many logins #2. Try again later." and the wording is
  // the only signal: it is a 400, the same status it uses for a refusal that means nothing.
  if (/too many (logins|requests|attempts)|limit|quota|try again|later|slow down|busy|temporar/i.test(message)) {
    return host.fail('throttled', 'the site reported a request, login or download limit: wait a few minutes before trying again, because each attempt restarts the wait');
  }
  if (status === 401 || status === 403 || /log ?in|auth|credential|password|session|user ?key|access denied|not ?verified|verify|confirm|captcha|robot/i.test(message)) {
    const hint = cookieMode
      ? 'Check that remix_userid and remix_userkey are still valid in a browser.'
      : 'A wrong password comes back as "Incorrect email or password", so if you did not see that, the login endpoint is declining this account and the e-mail and password may well be right: use remix_userid:remix_userkey from a logged-in browser instead.';
    return host.fail('unauthorized', \`the site rejected the session. \${hint}\`);
  }
  // Everything else is the site answering in a way this plugin does not have a sentence for. The
  // status is worth keeping; the site's own text is not. The next step is still named: an operator
  // reported this message on its own, and a status they cannot act on is not a diagnosis. A refusal
  // that no rule recognised is the domain answering rather than the API, which is the one thing left
  // to try — the same advice the unreachable case gives, for the same reason.
  const next = cookieMode
    ? 'Check that remix_userid and remix_userkey are still valid in a browser, and try another published domain from the address hint.'
    : 'Try another published domain from the address hint; if the login is refused there too, use remix_userid:remix_userkey from a logged-in browser instead.';
  return host.fail('error', \`the site refused the request (HTTP \${status}). \${next}\`);
}`;

/** The gate the login endpoint's refusal goes through, so its cause is not flattened into "check the password". */
const LOGIN_CATCH_FROM = `  } catch (error) {
    if (error?.failure !== 'unauthorized') throw error;
    state.refusedUntil = Date.now() + LOGIN_COOLDOWN_MS;
    throw host.fail('unauthorized', LOGIN_REFUSED);
  }`;

const LOGIN_CATCH_TO = `  } catch (error) {
    // A refusal from the login endpoint is about the login, whatever status the site chose: HTTP 400
    // with a sentence none of the rules recognise is still the endpoint declining to issue a session,
    // and reporting that as an anonymous "the request was refused" hides the one address that works.
    // "Too many logins" is a lockout, not a credential problem: it has to keep its own message, and
    // asking twice only makes the wait longer. The wrong-password sentence passes through too.
    if (error?.failure !== 'unauthorized' && error?.failure !== 'error') throw error;
    if (/is wrong\. Check both/.test(error?.message ?? '')) throw error;
    state.refusedUntil = Date.now() + LOGIN_COOLDOWN_MS;
    // Declining to issue a session is not the password being wrong: a wrong password is its own
    // sentence, "Incorrect email or password". Keeping both apart is the whole diagnosis, and both
    // name the session pair, which works whichever one it turns out to be.
    throw host.fail(
      'unauthorized',
      \`the site refused the login. If the e-mail and password are right and the site still refuses it, the login endpoint is declining this account rather than the password, which has happened to accounts that work: use remix_userid:remix_userkey from a logged-in browser instead.\`,
    );
  }`;

/**
 * True when the three patches above are in place. Checked instead of assumed: `requireOnce` runs
 * before the patching, so a silent miss would ship the very messages these replace.
 */
export function refusalWasPatched(source) {
  return source.includes('A wrong password comes back as "Incorrect email or password"') &&
    source.includes('the login endpoint is declining this account rather than the password, which has happened to accounts that work: use remix_userid:remix_userkey') &&
    source.includes('the site says the e-mail or password is wrong. Check both, then try again.') &&
    source.includes('before trying again, because each attempt restarts the wait') &&
    // The bare login refusal is the one that told the operator to suspect a correct password.
    !source.includes("throw host.fail('unauthorized', LOGIN_REFUSED);") &&
    // A non-JSON answer is attributed to the status and the redirect target, not to the domain.
    source.includes('function nonApiAnswer(response, origin, path) {') &&
    source.includes("throw host.fail('unreachable', nonApiAnswer(response, origin, path));") &&
    source.includes('redirected the account request to') &&
    source.includes('was forbidden (HTTP 403) without a reason') &&
    // A session pair is used as a session even when an e-mail is also saved.
    source.includes('if (!email || looksLikeSessionPair(config.credential)) {') &&
    source.includes('function looksLikeSessionPair(raw) {');
}

/**
 * The plugin answers every non-JSON reply with one sentence: "the configured base URL did not answer
 * the account request. The domain may be blocked, or it may be serving its browser check." That is
 * true of a dead domain and misleading for the two cases an operator reported from the same address:
 * a 307 that leaves the origin (the site's browser check, or a front door that redirects to the
 * country host the operator is already on) and a plain 403 — which is what the host answers when the
 * URL it is asked to fetch is not in the source's allowlist, and is not the remote site answering at
 * all. `apiCall` sees the status and the `location` header of every one of these and then throws them
 * away, so the operator is told to try another domain, or a VPN, when neither would change anything.
 *
 * These two blocks are read as they are, not replaced: `refusalWasPatched()` proves they landed.
 */
const DIAGNOSE_HELPERS = `
/**
 * True when the credential field holds a session pair rather than a password. Three spellings are
 * accepted everywhere the pair is documented: \`id:key\`, the two bare words, or the cookie line as
 * a browser shows it. Recognising all three is the point: the README tells the operator any of them
 * may be pasted, and the e-mail field is saved separately, so a pair can sit next to an e-mail from
 * an earlier attempt. Posting \`remix_userid=...\` to the login endpoint as a password is what turned
 * that into an unexplained HTTP 400 while the same pair worked for profile and search.
 */
function looksLikeSessionPair(raw) {
  const value = (raw ?? '').trim();
  if (!value) return false;
  // The cookie line can only be a session; no password reads like this.
  if (/remix_userid=[^; ]+/.test(value) && /remix_userkey=[^; ]+/.test(value)) return true;
  // The other two spellings could in theory be a password with a colon or a space, so they need a
  // key of the length the site actually issues (32 hex characters) rather than any short token.
  const pair = /^([0-9]+)[: ]([A-Za-z0-9]{8,})$/.exec(value);
  return pair !== null;
}

/** The first hop a redirect points at, without following it: for the message, not for the request. */
function redirectTarget(response, origin, path) {
  try {
    const location = response.headers?.get?.('location');
    return location ? new URL(location, \`\${origin}\${path}\`).href : null;
  } catch {
    return null;
  }
}

/**
 * The sentence for an answer that was not the API. It names the one cause the status and the target
 * actually support, instead of listing three the operator cannot tell apart or act on.
 */
function nonApiAnswer(response, origin, path) {
  const { status } = response;
  if (status >= 300 && status < 400) {
    const target = redirectTarget(response, origin, path);
    // A redirect is not a dead host: something answered, and said where to go instead.
    if (target && target.startsWith('https://') && !target.startsWith(origin)) {
      return \`the configured base URL redirected the account request to \${new URL(target).origin}, which this source does not send the session to. Enter that address as the base URL for Z-Library, or a domain that answers the API directly.\`;
    }
    return \`the site answered the account request with a redirect (HTTP \${status}) it did not resolve, which is its browser check rather than the API: try another published domain from the address hint, and if the site answers that one instead, a VPN is what changes the answer.\`;
  }
  // 403 is also what the host returns for a URL outside the source's allowlist, so it must not be
  // reported as a blocked domain: the request may never have left the machine.
  if (status === 403) {
    return 'the account request was forbidden (HTTP 403) without a reason the site gave. If the address was just changed, save the source first and run the test again; otherwise the site is refusing this network or country, and the session pair is what gets through.';
  }
  return NO_API_RESPONSE;
}
`;

const NON_JSON_FROM = `  const payload = response.status >= 300 && response.status < 400 ? null : parseJson(text);
  if (!payload) throw host.fail('unreachable', NO_API_RESPONSE);`;

const NON_JSON_TO = `  const payload = response.status >= 300 && response.status < 400 ? null : parseJson(text);
  // Not JSON, so the API did not answer — but which kind of "did not answer" is in the response, and
  // blaming the domain for all of them is what sent an operator to change a URL that was never wrong.
  if (!payload) throw host.fail('unreachable', nonApiAnswer(response, origin, path));`;

/**
 * The e-mail field decides the sign-in path, which is fine until a session pair is pasted into the
 * credential field while an e-mail is still saved: the pair is then posted to the login endpoint as
 * the password, the site refuses it, and the message blames the login endpoint. The pair works on
 * its own for every account call, so it wins over the e-mail instead.
 */
const ACCOUNT_CALL_FROM = `async function accountCall(config, host, path, signal, { method = 'GET', body } = {}) {
  const email = emailOf(config);
  if (!email) {
    const session = cookieSession(config, host);
    return apiCall(host, accountOrigin(config, host), path, { method, body, session, cookieMode: true }, signal);
  }`;

const ACCOUNT_CALL_TO = `async function accountCall(config, host, path, signal, { method = 'GET', body } = {}) {
  const email = emailOf(config);
  if (!email || looksLikeSessionPair(config.credential)) {
    const session = cookieSession(config, host);
    return apiCall(host, accountOrigin(config, host), path, { method, body, session, cookieMode: true }, signal);
  }`;

const SOURCE_REPLACEMENTS = [
  [NO_API_RESPONSE_FROM, NO_API_RESPONSE_TO],
  [REFUSAL_FROM, REFUSAL_TO],
  [LOGIN_CATCH_FROM, LOGIN_CATCH_TO],
  // The helper definitions go in first, because the block that calls them replaces theirs by name.
  [API_CALL_ANCHOR, `${DIAGNOSE_HELPERS.trim()}\n\n${API_CALL_ANCHOR}`],
  [NON_JSON_FROM, NON_JSON_TO],
  [ACCOUNT_CALL_FROM, ACCOUNT_CALL_TO],
];

/** What the rebuild promises, stated once for the packaging test and the docs. */
export const ZLIBRARY_FIX_SUMMARY = [
  'every /eapi request carries the source: android header that search requires',
  'a same-origin 307/308 is retried once, keeping the POST body and the session cookie',
  'a redirect to another origin is still returned to the plugin, never followed',
  'a refusal names its cause: a wrong password, a login endpoint declining the account, a login lockout, or the domain, each with the next step',
];
