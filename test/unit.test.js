import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatShareCode,
  generateShareCode,
  hashPassword,
  normalizeShareCode,
  SHARE_CODE_ALPHABET,
  verifyPassword,
} from '../src/lib/crypto.js';
import { buildContentDisposition, parseRangeHeader, sanitizeFilename } from '../src/lib/http.js';
import { RateLimiter } from '../src/lib/rate-limit.js';
import { expectedPartSize, validatePartNumber, validateUploadInit } from '../src/lib/validator.js';

test('hashPassword and verifyPassword work with scrypt', async () => {
  const hash = await hashPassword('CorrectHorse!99');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(await verifyPassword('CorrectHorse!99', hash), true);
  assert.equal(await verifyPassword('WrongPassword', hash), false);
  assert.equal(await verifyPassword('anything', 'invalid-format'), false);
});

test('generateShareCode uses unambiguous alphabet and formats as XXXX-XXXX', () => {
  const seen = new Set();
  for (let i = 0; i < 50; i += 1) {
    const code = generateShareCode();
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const raw = normalizeShareCode(code);
    for (const ch of raw) {
      assert.ok(SHARE_CODE_ALPHABET.includes(ch));
    }
    assert.equal(formatShareCode(raw.toLowerCase()), code);
    seen.add(code);
  }
  assert.equal(seen.size, 50);
});

test('sanitizeFilename prevents path traversal and header injection', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('..\\..\\secret.txt'), 'secret.txt');
  assert.equal(sanitizeFilename('report\r\n"evil".pdf'), 'report___evil_.pdf');
  assert.equal(sanitizeFilename('..'), 'download');
  const cd = buildContentDisposition('notes (final).pdf');
  assert.ok(cd.startsWith('attachment; filename="'));
  assert.ok(cd.includes("filename*=UTF-8''"));
});

test('parseRangeHeader handles valid, suffix, and invalid ranges', () => {
  assert.deepEqual(parseRangeHeader('bytes=0-9', 100), { start: 0, end: 9, invalid: false });
  assert.deepEqual(parseRangeHeader('bytes=90-', 100), { start: 90, end: 99, invalid: false });
  assert.deepEqual(parseRangeHeader('bytes=-15', 100), { start: 85, end: 99, invalid: false });
  assert.equal(parseRangeHeader('bytes=100-120', 100).invalid, true);
  assert.equal(parseRangeHeader('bytes=20-10', 100).invalid, true);
  assert.equal(parseRangeHeader('bytes=0-1,2-3', 100).invalid, true);
  assert.equal(parseRangeHeader(undefined, 100), null);
});

test('RateLimiter blocks over-limit requests and recovers after window', () => {
  const limiter = new RateLimiter({ maxRequests: 2, windowMs: 1000 });
  assert.equal(limiter.consume('ip1', 1000).allowed, true);
  assert.equal(limiter.consume('ip1', 1200).allowed, true);
  const blocked = limiter.consume('ip1', 1300);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);
  assert.equal(limiter.consume('ip1', 2100).allowed, true);
  limiter.prune(5000);
  assert.equal(limiter.buckets.size, 0);
});

test('validateUploadInit enforces 500 MB max and exact part sizing', () => {
  const cfg = {
    maxFileSizeBytes: 500 * 1024 * 1024,
    defaultChunkSizeBytes: 5 * 1024 * 1024,
    minChunkSizeBytes: 64 * 1024,
    maxChunkSizeBytes: 16 * 1024 * 1024,
    maxParts: 1000,
    defaultShareTtlHours: 24,
    maxShareTtlHours: 720,
  };

  const valid = validateUploadInit({ filename: 'video.mp4', totalSize: 12 * 1024 * 1024 + 50 }, cfg);
  assert.equal(valid.totalParts, 3);
  assert.equal(
    expectedPartSize({ total_parts: 3, chunk_size: valid.chunkSize, total_size: valid.totalSize }, 3),
    2 * 1024 * 1024 + 50,
  );

  assert.throws(() => validateUploadInit({ filename: 'empty.bin', totalSize: 0 }, cfg));
  assert.throws(() =>
    validateUploadInit({ filename: 'huge.bin', totalSize: 500 * 1024 * 1024 + 1 }, cfg),
  );
  assert.throws(() => validatePartNumber('0', 3));
  assert.throws(() => validatePartNumber('4', 3));
  assert.equal(validatePartNumber('2', 3), 2);
});
