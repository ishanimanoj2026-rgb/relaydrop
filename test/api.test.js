import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sha256Hex } from '../src/lib/crypto.js';
import { createApp } from '../src/server.js';

function createClient(baseUrl) {
  let cookie = '';

  function captureCookie(res) {
    const raw = res.headers.getSetCookie?.() || [];
    for (const c of raw) {
      const pair = c.split(';')[0];
      const [name, value] = pair.split('=');
      if (value === '') {
        cookie = '';
      } else {
        cookie = `${name}=${value}`;
      }
    }
  }

  async function req(urlPath, options = {}) {
    const headers = { ...options.headers };
    if (cookie) headers.Cookie = cookie;
    let body = options.body;
    if (body && !(body instanceof Buffer) && !(body instanceof Uint8Array) && typeof body === 'object') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: options.method || 'GET',
      headers,
      body,
    });
    captureCookie(res);
    return res;
  }

  return { req, getCookie: () => cookie };
}

async function setupTestApp(overrides = {}) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'relaydrop-test-'));
  const app = await createApp({
    PORT: '0',
    HOST: '127.0.0.1',
    DATA_DIR: tmpDir,
    DEFAULT_CHUNK_SIZE_BYTES: String(64 * 1024),
    MIN_CHUNK_SIZE_BYTES: String(64 * 1024),
    RATE_LIMIT_AUTH_MAX: '50',
    RATE_LIMIT_SHARE_MAX: '50',
    ...overrides,
  });
  const { port } = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const cleanup = async () => {
    await app.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  };
  return { app, baseUrl, tmpDir, cleanup };
}

async function registerUser(client, email, password = 'StrongPassword!123', name = 'Tester') {
  const res = await client.req('/api/auth/register', {
    method: 'POST',
    body: { email, password, name },
  });
  assert.equal(res.status, 201);
  return res.json();
}

test('full resumable multipart upload, integrity, idempotency, range download, revoke, rotate', async () => {
  const { baseUrl, cleanup } = await setupTestApp();
  try {
    const alice = createClient(baseUrl);
    const bob = createClient(baseUrl);

    // Register & auth checks
    await registerUser(alice, 'alice@example.com', 'Password!123', 'Alice');
    await registerUser(bob, 'bob@example.com', 'Password!123', 'Bob');

    const dup = await alice.req('/api/auth/register', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'Password!123', name: 'Alice' },
    });
    assert.equal(dup.status, 409);

    const unauth = createClient(baseUrl);
    const unauthUpload = await unauth.req('/api/uploads', {
      method: 'POST',
      body: { filename: 'x.bin', totalSize: 100 },
    });
    assert.equal(unauthUpload.status, 401);

    // CSRF cross-origin rejection
    const csrfRes = await alice.req('/api/uploads', {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com' },
      body: { filename: 'x.bin', totalSize: 100 },
    });
    assert.equal(csrfRes.status, 403);

    // Build a multi-chunk file (~160 KB -> 3 parts of 64 KB, 64 KB, 32 KB)
    const chunkSize = 64 * 1024;
    const content = crypto.randomBytes(chunkSize * 2 + 32 * 1024);
    const expectedFullSha = sha256Hex(content);
    const part1 = content.subarray(0, chunkSize);
    const part2 = content.subarray(chunkSize, chunkSize * 2);
    const part3 = content.subarray(chunkSize * 2);

    // Init upload (idempotent key)
    const init1 = await alice.req('/api/uploads', {
      method: 'POST',
      body: {
        filename: 'dataset.bin',
        mimeType: 'application/octet-stream',
        totalSize: content.length,
        chunkSize,
        idempotencyKey: 'key-dataset-1',
        expiresInHours: 12,
        maxDownloads: 2,
      },
    });
    assert.equal(init1.status, 201);
    const { upload: u1 } = await init1.json();
    assert.equal(u1.totalParts, 3);

    // Repeating init with same idempotencyKey returns same upload session
    const init2 = await alice.req('/api/uploads', {
      method: 'POST',
      body: {
        filename: 'dataset.bin',
        mimeType: 'application/octet-stream',
        totalSize: content.length,
        chunkSize,
        idempotencyKey: 'key-dataset-1',
      },
    });
    assert.equal(init2.status, 200);
    const { upload: u1Replay, resumed } = await init2.json();
    assert.equal(resumed, true);
    assert.equal(u1Replay.id, u1.id);

    // IDOR: Bob cannot inspect, upload parts to, complete, or abort Alice's upload
    assert.equal((await bob.req(`/api/uploads/${u1.id}`)).status, 403);
    assert.equal(
      (await bob.req(`/api/uploads/${u1.id}/parts/1`, { method: 'PUT', body: part1 })).status,
      403,
    );
    assert.equal(
      (await bob.req(`/api/uploads/${u1.id}/complete`, { method: 'POST' })).status,
      403,
    );
    assert.equal((await bob.req(`/api/uploads/${u1.id}`, { method: 'DELETE' })).status, 403);

    // Upload part 3 out of order with SHA-256
    const p3Res = await alice.req(`/api/uploads/${u1.id}/parts/3`, {
      method: 'PUT',
      headers: { 'X-Chunk-SHA256': sha256Hex(part3) },
      body: part3,
    });
    assert.equal(p3Res.status, 200);

    // Corrupt checksum rejected without recording part 1
    const badP1 = await alice.req(`/api/uploads/${u1.id}/parts/1`, {
      method: 'PUT',
      headers: { 'X-Chunk-SHA256': '0'.repeat(64) },
      body: part1,
    });
    assert.equal(badP1.status, 422);

    // Wrong size rejected
    const shortP1 = await alice.req(`/api/uploads/${u1.id}/parts/1`, {
      method: 'PUT',
      body: part1.subarray(0, 100),
    });
    assert.equal(shortP1.status, 400);

    // Resume status shows ONLY part 3 uploaded
    const statusMid = await (await alice.req(`/api/uploads/${u1.id}`)).json();
    assert.deepEqual(
      statusMid.upload.uploadedParts.map((p) => p.partNumber),
      [3],
    );

    // Attempting early complete reports exact missing parts
    const earlyComplete = await alice.req(`/api/uploads/${u1.id}/complete`, { method: 'POST' });
    assert.equal(earlyComplete.status, 400);
    const earlyJson = await earlyComplete.json();
    assert.deepEqual(earlyJson.error.details.missingParts, [1, 2]);

    // Upload remaining parts 1 and 2
    assert.equal(
      (
        await alice.req(`/api/uploads/${u1.id}/parts/1`, {
          method: 'PUT',
          headers: { 'X-Chunk-SHA256': sha256Hex(part1) },
          body: part1,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await alice.req(`/api/uploads/${u1.id}/parts/2`, {
          method: 'PUT',
          headers: { 'X-Chunk-SHA256': sha256Hex(part2) },
          body: part2,
        })
      ).status,
      200,
    );

    // Concurrent duplicate complete requests must produce ONE consistent share code
    const [compA, compB] = await Promise.all([
      alice.req(`/api/uploads/${u1.id}/complete`, { method: 'POST' }),
      alice.req(`/api/uploads/${u1.id}/complete`, { method: 'POST' }),
    ]);
    assert.equal(compA.status, 200);
    assert.equal(compB.status, 200);
    const jsonA = await compA.json();
    const jsonB = await compB.json();
    assert.equal(jsonA.upload.fileSha256, expectedFullSha);
    assert.equal(jsonA.upload.share.code, jsonB.upload.share.code);

    const shareCode = jsonA.upload.share.code;
    const shareId = jsonA.upload.share.id;

    // Public recipient checks meta & downloads without auth
    const metaRes = await unauth.req(`/api/shares/${shareCode}/meta`);
    assert.equal(metaRes.status, 200);
    const metaJson = await metaRes.json();
    assert.equal(metaJson.file.filename, 'dataset.bin');
    assert.equal(metaJson.file.sha256, expectedFullSha);

    // Download #1 (full)
    const dl1 = await unauth.req(`/api/shares/${shareCode}/download`);
    assert.equal(dl1.status, 200);
    assert.equal(dl1.headers.get('x-content-options'), null);
    assert.equal(dl1.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(dl1.headers.get('content-disposition').startsWith('attachment;'));
    assert.equal(dl1.headers.get('x-content-sha256'), expectedFullSha);
    const dl1Buf = Buffer.from(await dl1.arrayBuffer());
    assert.equal(sha256Hex(dl1Buf), expectedFullSha);

    // Partial Range download starting past byte 0 must NOT increment download_count
    const rangeRes = await unauth.req(`/api/shares/${shareCode}/download`, {
      headers: { Range: 'bytes=100-199' },
    });
    assert.equal(rangeRes.status, 206);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.deepEqual(rangeBuf, content.subarray(100, 200));

    // Invalid Range -> 416
    const badRange = await unauth.req(`/api/shares/${shareCode}/download`, {
      headers: { Range: 'bytes=9999999-99999999' },
    });
    assert.equal(badRange.status, 416);

    // Download #2 hits maxDownloads=2
    const dl2 = await unauth.req(`/api/shares/${shareCode}/download`);
    assert.equal(dl2.status, 200);
    await dl2.arrayBuffer();

    const dl3 = await unauth.req(`/api/shares/${shareCode}/download`);
    assert.equal(dl3.status, 410);
    assert.equal((await dl3.json()).error.code, 'DOWNLOAD_LIMIT_REACHED');

    // Bob cannot revoke or rotate Alice's share
    assert.equal((await bob.req(`/api/shares/${shareId}/revoke`, { method: 'POST' })).status, 403);
    assert.equal(
      (await bob.req(`/api/uploads/${u1.id}/rotate-code`, { method: 'POST', body: {} })).status,
      403,
    );

    // Rotate code -> old code revoked, new code works
    const rotRes = await alice.req(`/api/uploads/${u1.id}/rotate-code`, {
      method: 'POST',
      body: { maxDownloads: 5 },
    });
    assert.equal(rotRes.status, 201);
    const { share: newShare } = await rotRes.json();
    assert.notEqual(newShare.code, shareCode);

    const oldAfterRotate = await unauth.req(`/api/shares/${shareCode}/meta`);
    assert.equal(oldAfterRotate.status, 410);
    assert.equal((await oldAfterRotate.json()).error.code, 'SHARE_REVOKED');

    const newMeta = await unauth.req(`/api/shares/${newShare.code}/meta`);
    assert.equal(newMeta.status, 200);

    // Revoke new code immediately blocks access
    const revokeRes = await alice.req(`/api/shares/${newShare.id}/revoke`, { method: 'POST' });
    assert.equal(revokeRes.status, 200);
    assert.equal((await unauth.req(`/api/shares/${newShare.code}/download`)).status, 410);

    // Extend/re-enable share restores access
    const extRes = await alice.req(`/api/shares/${newShare.id}`, {
      method: 'PATCH',
      body: { expiresInHours: 48, maxDownloads: null },
    });
    assert.equal(extRes.status, 200);
    assert.equal((await unauth.req(`/api/shares/${newShare.code}/meta`)).status, 200);

    // History reflects upload, shares, events
    const histRes = await alice.req('/api/history');
    assert.equal(histRes.status, 200);
    const hist = await histRes.json();
    assert.equal(hist.summary.totalUploads, 1);
    assert.equal(hist.summary.activeShares, 1);
    assert.equal(hist.items[0].shares.length, 2);
    assert.ok(hist.items[0].events.length >= 4);

    // Bob's history is isolated
    const bobHist = await (await bob.req('/api/history')).json();
    assert.equal(bobHist.summary.totalUploads, 0);
  } finally {
    await cleanup();
  }
});

test('simultaneous uploads, abort cleanup, rate limiting, and sweeper work reliably', async () => {
  const { app, baseUrl, tmpDir, cleanup } = await setupTestApp({
    RATE_LIMIT_SHARE_MAX: '3',
    RATE_LIMIT_SHARE_WINDOW_MS: '60000',
  });
  try {
    const userA = createClient(baseUrl);
    const userB = createClient(baseUrl);
    await registerUser(userA, 'a@example.com');
    await registerUser(userB, 'b@example.com');

    // Simultaneous 1-part uploads by two users
    const bufA = crypto.randomBytes(8000);
    const bufB = crypto.randomBytes(9500);

    const runQuickUpload = async (client, filename, buf) => {
      const init = await (
        await client.req('/api/uploads', {
          method: 'POST',
          body: { filename, totalSize: buf.length, chunkSize: 64 * 1024 },
        })
      ).json();
      const id = init.upload.id;
      const put = await client.req(`/api/uploads/${id}/parts/1`, {
        method: 'PUT',
        headers: { 'X-Chunk-SHA256': sha256Hex(buf) },
        body: buf,
      });
      assert.equal(put.status, 200);
      const comp = await (await client.req(`/api/uploads/${id}/complete`, { method: 'POST' })).json();
      return comp.upload;
    };

    const [upA, upB] = await Promise.all([
      runQuickUpload(userA, 'a.bin', bufA),
      runQuickUpload(userB, 'b.bin', bufB),
    ]);
    assert.equal(upA.fileSha256, sha256Hex(bufA));
    assert.equal(upB.fileSha256, sha256Hex(bufB));
    assert.notEqual(upA.share.code, upB.share.code);

    // Abort incomplete upload deletes staging folder
    const pendingInit = await (
      await userA.req('/api/uploads', {
        method: 'POST',
        body: { filename: 'aborted.bin', totalSize: 128 * 1024, chunkSize: 64 * 1024 },
      })
    ).json();
    const pendingId = pendingInit.upload.id;
    await userA.req(`/api/uploads/${pendingId}/parts/1`, {
      method: 'PUT',
      body: crypto.randomBytes(64 * 1024),
    });
    const stagePath = path.join(tmpDir, 'staging', pendingId);
    assert.ok((await fsp.stat(stagePath)).isDirectory());
    assert.equal((await userA.req(`/api/uploads/${pendingId}`, { method: 'DELETE' })).status, 200);
    await assert.rejects(() => fsp.stat(stagePath));

    // Sweeper cleans stale pending uploads and expired shares
    const staleInit = await (
      await userA.req('/api/uploads', {
        method: 'POST',
        body: { filename: 'stale.bin', totalSize: 64 * 1024, chunkSize: 64 * 1024 },
      })
    ).json();
    app.db.prepare('UPDATE uploads SET updated_at = ? WHERE id = ?').run(Date.now() - 48 * 3600 * 1000, staleInit.upload.id);
    app.db.prepare('UPDATE shares SET expires_at = ? WHERE id = ?').run(Date.now() - 2 * 3600 * 1000, upA.share.id);

    const sweep = await app.sweeper.runSweep(Date.now(), { expiredGraceMs: 60 * 1000 });
    assert.equal(sweep.cleanedStaleUploads, 1);
    assert.equal(sweep.cleanedExpiredObjects, 1);

    // Rate limiting on public share lookup
    const probe = createClient(baseUrl);
    assert.equal((await probe.req('/api/shares/BADCODE1/meta')).status, 404);
    assert.equal((await probe.req('/api/shares/BADCODE2/meta')).status, 404);
    assert.equal((await probe.req('/api/shares/BADCODE3/meta')).status, 404);
    const limited = await probe.req('/api/shares/BADCODE4/meta');
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));

    // Static assets & SPA share route
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    assert.ok((htmlRes.headers.get('content-security-policy') || '').includes("default-src 'self'"));

    const shareRouteRes = await fetch(`${baseUrl}/r/ABCD-2345`);
    assert.equal(shareRouteRes.status, 200);
    assert.match(await shareRouteRes.text(), /RelayDrop/);

    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    const jsRes = await fetch(`${baseUrl}/js/app.js`);
    assert.equal(jsRes.status, 200);

    // Path traversal blocked
    const traversal = await fetch(`${baseUrl}/..%2fpackage.json`);
    assert.equal(traversal.status, 404);
  } finally {
    await cleanup();
  }
});

test('streams a larger 1.5 MB multi-chunk file end-to-end with verified SHA-256', async () => {
  const { baseUrl, cleanup } = await setupTestApp({
    DEFAULT_CHUNK_SIZE_BYTES: String(256 * 1024),
    MIN_CHUNK_SIZE_BYTES: String(64 * 1024),
  });
  try {
    const client = createClient(baseUrl);
    await registerUser(client, 'stream@example.com');

    const chunkSize = 256 * 1024;
    const payload = crypto.randomBytes(chunkSize * 6 + 12345); // ~1.51 MB across 7 chunks
    const expectedSha = sha256Hex(payload);

    const init = await (
      await client.req('/api/uploads', {
        method: 'POST',
        body: { filename: 'large-video.bin', totalSize: payload.length, chunkSize },
      })
    ).json();
    assert.equal(init.upload.totalParts, 7);

    for (let part = 1; part <= 7; part += 1) {
      const start = (part - 1) * chunkSize;
      const slice = payload.subarray(start, Math.min(payload.length, start + chunkSize));
      const put = await client.req(`/api/uploads/${init.upload.id}/parts/${part}`, {
        method: 'PUT',
        headers: { 'X-Chunk-SHA256': sha256Hex(slice) },
        body: slice,
      });
      assert.equal(put.status, 200);
    }

    const comp = await (
      await client.req(`/api/uploads/${init.upload.id}/complete`, { method: 'POST' })
    ).json();
    assert.equal(comp.upload.fileSha256, expectedSha);

    const dl = await fetch(`${baseUrl}/api/shares/${comp.upload.share.code}/download`);
    assert.equal(dl.status, 200);
    const downloaded = Buffer.from(await dl.arrayBuffer());
    assert.equal(downloaded.length, payload.length);
    assert.equal(sha256Hex(downloaded), expectedSha);
  } finally {
    await cleanup();
  }
});
