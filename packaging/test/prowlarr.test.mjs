import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import { encryptAesGcm, parseAesGcmKey, resolveProwlarrSeed } from '../launcher/launcher.mjs';

const KEY_HEX = crypto.randomBytes(32).toString('hex');

function decryptAesGcm(keyHex, blob) {
  const buf = Buffer.from(blob, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

test('parseAesGcmKey accepts a 64-char hex key and rejects anything else', () => {
  assert.equal(parseAesGcmKey(KEY_HEX), KEY_HEX);
  assert.equal(parseAesGcmKey('short'), null);
  assert.equal(parseAesGcmKey('z'.repeat(64)), null);
  assert.equal(parseAesGcmKey(''), null);
});

test('encryptAesGcm produces BookOrbit blob format (iv|tag|ciphertext) and round-trips', () => {
  const plaintext = 'my-prowlarr-api-key';
  const blob = encryptAesGcm(KEY_HEX, plaintext);
  const buf = Buffer.from(blob, 'base64');
  // 12-byte IV + 16-byte auth tag + ciphertext.
  assert.ok(buf.length > 28);
  assert.equal(buf.length, 12 + 16 + (buf.length - 28));
  assert.equal(decryptAesGcm(KEY_HEX, blob), plaintext);

  // A different key must not decrypt the blob.
  const other = crypto.randomBytes(32).toString('hex');
  assert.throws(() => decryptAesGcm(other, blob));
});

test('resolveProwlarrSeed returns null when Prowlarr is not configured', () => {
  assert.equal(resolveProwlarrSeed({ encryptionKey: KEY_HEX }), null);
  assert.equal(resolveProwlarrSeed({ prowlarrUrl: '', prowlarrApiKey: '', encryptionKey: KEY_HEX }), null);
});

test('resolveProwlarrSeed builds an encrypted, sync-friendly manager plan', () => {
  const plan = resolveProwlarrSeed({
    prowlarrUrl: 'http://prowlarr:9696/',
    prowlarrApiKey: 'secret-key',
    prowlarrAllowPrivate: '1',
    encryptionKey: KEY_HEX,
  });
  assert.equal(plan.error, undefined);
  assert.equal(plan.name, 'Prowlarr');
  assert.equal(plan.type, 'prowlarr');
  assert.equal(plan.baseUrl, 'http://prowlarr:9696');
  assert.equal(plan.allowPrivateAddress, true);
  // The credential must be the encrypted API key, decryptable with the same key.
  assert.equal(decryptAesGcm(KEY_HEX, plan.credentialsEnc), 'secret-key');
});

test('resolveProwlarrSeed honours PROWLARR_ALLOW_PRIVATE=0', () => {
  const plan = resolveProwlarrSeed({
    prowlarrUrl: 'http://prowlarr:9696',
    prowlarrApiKey: 'k',
    prowlarrAllowPrivate: '0',
    encryptionKey: KEY_HEX,
  });
  assert.equal(plan.allowPrivateAddress, false);
});

test('resolveProwlarrSeed rejects unusable inputs instead of throwing', () => {
  assert.equal(resolveProwlarrSeed({ prowlarrUrl: 'not-a-url', prowlarrApiKey: 'k', encryptionKey: KEY_HEX }).error, 'invalid-url');
  assert.equal(resolveProwlarrSeed({ prowlarrUrl: 'ftp://x', prowlarrApiKey: 'k', encryptionKey: KEY_HEX }).error, 'invalid-url');
  assert.equal(resolveProwlarrSeed({ prowlarrUrl: 'http://x', prowlarrApiKey: 'k' }).error, 'missing-encryption-key');
});

test('resolveProwlarrSeed rejects embedded secrets and query parameters in a manager URL', () => {
  for (const prowlarrUrl of ['http://user:secret@localhost:9696', 'https://instance/path?apikey=secret', 'https://instance/#secret']) {
    const seed = resolveProwlarrSeed({ prowlarrUrl, prowlarrApiKey: 'key', encryptionKey: KEY_HEX });
    assert.deepEqual(seed, { error: 'invalid-url' });
  }
});
