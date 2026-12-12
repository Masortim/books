// Cheap, fast reachability probe for an indexer's origin, run from the same machine
// that will actually search. Before Prowlarr spends its bounded availability-test
// budget on a dead mirror, and before BookOrbit can ever query a closed domain, we
// resolve the host and open a TCP connection to its HTTPS port. A definitively gone
// domain (no DNS record, or nothing listening) is detected in a few seconds; ambiguous
// outcomes (timeouts, transient blips, TLS rejections) are deliberately left for the
// authoritative Prowlarr indexer test, so a merely slow source is never disabled by mistake.
import dns from 'node:dns/promises';
import net from 'node:net';

export const DOMAIN_PROBE_TIMEOUT_MS = 4000;
export const DOMAIN_PROBE_CONCURRENCY = 16;

function messageOf(error) {
  return error instanceof Error ? error.message : String(error ?? 'unknown error');
}

function hostFromUrl(baseUrl) {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname || null;
  } catch {
    return null;
  }
}

// Turn a connection-level error into a reachability verdict. Only DNS lookup failure
// and an explicit "nothing is listening" are treated as definitively dead; everything
// else (including TLS/certificate problems, resets and timeouts) is reported as not
// proven-dead so the heavier Prowlarr test remains the source of truth.
function classify(error) {
  const message = messageOf(error);
  if (/ENOTFOUND|ENODATA|EAI_NONAME|getaddrinfo|NXDOMAIN/i.test(message)) {
    return { ok: false, definitive: true, reason: 'dns', error: message };
  }
  if (/ECONNREFUSED/i.test(message)) {
    return { ok: false, definitive: true, reason: 'refused', error: message };
  }
  return { ok: false, definitive: false, reason: 'unreachable', error: message };
}

function connectPort(host, port, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (action, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { socket.destroy(); } catch { /* already gone */ }
      action(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('probe timed out')), timeoutMs);
    const onAbort = () => finish(reject, new Error('probe aborted'));
    if (signal) {
      if (signal.aborted) return finish(reject, new Error('probe aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    socket.once('connect', () => finish(resolve));
    socket.once('error', (err) => finish(reject, err));
  });
}

/**
 * Probe whether an indexer origin is alive.
 * @returns {{ ok: boolean, definitive?: boolean, reason?: string, error?: string }}
 *   `definitive` true means the domain is gone/closed and must not be enabled;
 *   false/undefined means "could not prove it is dead" (leave it to Prowlarr).
 */
export async function probeDomain(baseUrl, options = {}) {
  const {
    timeoutMs = DOMAIN_PROBE_TIMEOUT_MS,
    resolveDns = (host, signal) => dns.lookup(host, { all: false, signal }),
    connectTcp = (host, port, signal) => connectPort(host, port, signal, timeoutMs),
    signal,
    log = () => {},
  } = options;
  const host = hostFromUrl(baseUrl);
  if (!host) {
    log(`domain probe skipped (not an http(s) origin): ${baseUrl}`);
    return { ok: false, definitive: true, reason: 'invalid-url' };
  }
  // A single controller carries our own timeout; an external cancel wins and is
  // reported as an ambiguous timeout so the source is retried rather than quarantined.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => { if (signal?.aborted) controller.abort(); };
  signal?.addEventListener('abort', onAbort);
  try {
    try {
      await resolveDns(host, controller.signal);
    } catch (error) {
      if (controller.signal.aborted && !signal?.aborted) return { ok: false, definitive: false, reason: 'timeout' };
      return classify(error);
    }
    const port = baseUrl.startsWith('https://') ? 443 : 80;
    try {
      await connectTcp(host, port, controller.signal);
      return { ok: true };
    } catch (error) {
      if (controller.signal.aborted && !signal?.aborted) return { ok: false, definitive: false, reason: 'timeout' };
      return classify(error);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Bind probeDomain to a book-indexer source for seedBookIndexers' `probe` option.
export function sourceProbe(options = {}) {
  return (source) => probeDomain(source?.baseUrl, options);
}
