import assert from 'node:assert/strict';
import test from 'node:test';

import { DOMAIN_PROBE_TIMEOUT_MS, probeDomain, sourceProbe } from '../launcher/domain-health.mjs';

// All network primitives are injected so the probe can be exercised without real DNS/TCP.
const okDns = () => Promise.resolve({ address: '127.0.0.1', family: 4 });
const okTcp = () => Promise.resolve();
const refuseTcp = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { code: 'ECONNREFUSED' }));
const nxdomain = () => Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND gone.example'), { code: 'ENOTFOUND' }));
const timeout = () => Promise.reject(new Error('probe timed out'));

test('probe resolves and connects to a live https origin', async () => {
  const result = await probeDomain('https://archive.example/', { resolveDns: okDns, connectTcp: okTcp });
  assert.equal(result.ok, true);
  assert.equal(result.definitive, undefined);
});

test('probe reports a non-resolving domain as definitively dead', async () => {
  const result = await probeDomain('https://gone.example/', { resolveDns: nxdomain, connectTcp: okTcp });
  assert.equal(result.ok, false);
  assert.equal(result.definitive, true);
  assert.equal(result.reason, 'dns');
});

test('probe reports a refused connection as definitively dead', async () => {
  const result = await probeDomain('https://refused.example/', { resolveDns: okDns, connectTcp: refuseTcp });
  assert.equal(result.ok, false);
  assert.equal(result.definitive, true);
  assert.equal(result.reason, 'refused');
});

test('probe treats a timeout as ambiguous so the source is retried, not quarantined', async () => {
  const result = await probeDomain('https://slow.example/', { resolveDns: okDns, connectTcp: timeout });
  assert.equal(result.ok, false);
  assert.equal(result.definitive, false);
  assert.equal(result.reason, 'unreachable');
});

test('probe refuses non-http(s) origins outright', async () => {
  for (const baseUrl of ['ftp://x.example/', 'not a url', '']) {
    const result = await probeDomain(baseUrl, { resolveDns: okDns, connectTcp: okTcp });
    assert.equal(result.ok, false);
    assert.equal(result.definitive, true);
    assert.equal(result.reason, 'invalid-url');
  }
});

test('probe honours an external abort signal without throwing', async () => {
  const controller = new AbortController();
  controller.abort();
  const resolveDns = () => Promise.resolve({ address: '1.2.3.4', family: 4 });
  const connectTcp = (_host, _port, signal) => new Promise((_resolve, reject) => {
    if (signal?.aborted) return reject(new Error('probe aborted'));
    signal?.addEventListener('abort', () => reject(new Error('probe aborted')), { once: true });
  });
  const result = await probeDomain('https://x.example/', { resolveDns, connectTcp, signal: controller.signal, timeoutMs: 50 });
  assert.equal(result.ok, false);
  assert.equal(result.definitive, false);
});

test('probe default timeout is a positive number', () => {
  assert.equal(typeof DOMAIN_PROBE_TIMEOUT_MS, 'number');
  assert.ok(DOMAIN_PROBE_TIMEOUT_MS > 0);
});

test('sourceProbe binds the probe to a source baseUrl', async () => {
  const probe = sourceProbe({ resolveDns: okDns, connectTcp: okTcp });
  const result = await probe({ id: 'archive', baseUrl: 'https://archive.example/' });
  assert.equal(result.ok, true);
});
