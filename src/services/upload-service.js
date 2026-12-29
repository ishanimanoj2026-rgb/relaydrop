import { withTransaction } from '../db.js';
import {
  formatShareCode,
  generateId,
  generateShareCode,
  isValidSha256Hex,
} from '../lib/crypto.js';
import { HttpError } from '../lib/http.js';
import {
  expectedPartSize,
  validatePartNumber,
  validateUploadInit,
} from '../lib/validator.js';

export function computeShareStatus(share, now = Date.now()) {
  if (share.revoked_at) return 'revoked';
  if (share.expires_at <= now) return 'expired';
  if (share.max_downloads !== null && share.download_count >= share.max_downloads) {
    return 'limit_reached';
  }
  return 'active';
}

export function serializeShare(share, now = Date.now()) {
  return {
    id: share.id,
    code: formatShareCode(share.code),
    rawCode: share.code,
    expiresAt: share.expires_at,
    revokedAt: share.revoked_at,
    maxDownloads: share.max_downloads,
    downloadCount: share.download_count,
    status: computeShareStatus(share, now),
    createdAt: share.created_at,
  };
}

export function createUniqueShareRecord({ db, uploadId, ownerId, expiresInHours, maxDownloads }) {
  const insertStmt = db.prepare(`
    INSERT INTO shares (id, upload_id, owner_id, code, expires_at, revoked_at, max_downloads, download_count, created_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, 0, ?)
  `);
  const now = Date.now();
  const expiresAt = Math.floor(now + expiresInHours * 60 * 60 * 1000);
  const id = generateId();

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const formatted = generateShareCode();
    const rawCode = formatted.replace(/-/g, '');
    try {
      insertStmt.run(id, uploadId, ownerId, rawCode, expiresAt, maxDownloads, now);
      return {
        id,
        upload_id: uploadId,
        owner_id: ownerId,
        code: rawCode,
        expires_at: expiresAt,
        revoked_at: null,
        max_downloads: maxDownloads,
        download_count: 0,
        created_at: now,
      };
    } catch (err) {
      if (err && String(err.message || '').includes('UNIQUE')) {
        continue;
      }
      throw err;
    }
  }
  throw new HttpError(503, 'CODE_GENERATION_FAILED', 'Could not allocate a unique sharing code.');
}

export function createUploadService({ db, storage, config }) {
  // Per-upload lock prevents concurrent duplicate complete() calls from racing on disk assembly.
  const completionLocks = new Map();

  const findByIdStmt = db.prepare(`SELECT * FROM uploads WHERE id = ?`);
  const findByOwnerIdemStmt = db.prepare(`
    SELECT * FROM uploads WHERE owner_id = ? AND idempotency_key = ?
  `);
  const insertUploadStmt = db.prepare(`
    INSERT INTO uploads (
      id, owner_id, idempotency_key, original_filename, mime_type,
      total_size, chunk_size, total_parts, storage_key, file_sha256,
      desired_expiry_hours, desired_max_downloads, status, created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'pending', ?, ?, NULL)
  `);
  const listPartsStmt = db.prepare(`
    SELECT part_number, size, sha256, uploaded_at
    FROM upload_parts
    WHERE upload_id = ?
    ORDER BY part_number ASC
  `);
  const upsertPartStmt = db.prepare(`
    INSERT INTO upload_parts (upload_id, part_number, size, sha256, uploaded_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(upload_id, part_number) DO UPDATE SET
      size = excluded.size,
      sha256 = excluded.sha256,
      uploaded_at = excluded.uploaded_at
  `);
  const touchUploadStmt = db.prepare(`
    UPDATE uploads SET updated_at = ? WHERE id = ?
  `);
  const markAssemblingStmt = db.prepare(`
    UPDATE uploads SET status = 'assembling', updated_at = ?
    WHERE id = ? AND status = 'pending'
  `);
  const revertPendingStmt = db.prepare(`
    UPDATE uploads SET status = 'pending', updated_at = ?
    WHERE id = ? AND status = 'assembling'
  `);
  const markCompletedStmt = db.prepare(`
    UPDATE uploads
    SET status = 'completed', storage_key = ?, file_sha256 = ?, completed_at = ?, updated_at = ?
    WHERE id = ?
  `);
  const markAbortedStmt = db.prepare(`
    UPDATE uploads SET status = 'aborted', updated_at = ?
    WHERE id = ? AND status IN ('pending', 'failed')
  `);
  const latestShareForUploadStmt = db.prepare(`
    SELECT * FROM shares
    WHERE upload_id = ?
    ORDER BY created_at DESC
    LIMIT 1
  `);
  const insertEventStmt = db.prepare(`
    INSERT INTO transfer_events (id, upload_id, share_id, event_type, status, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  function recordEvent(uploadId, shareId, eventType, status, meta = null) {
    insertEventStmt.run(
      generateId(),
      uploadId,
      shareId || null,
      eventType,
      status,
      meta ? JSON.stringify(meta) : null,
      Date.now(),
    );
  }

  function assertOwnedUpload(uploadId, userId) {
    const upload = findByIdStmt.get(uploadId);
    if (!upload) {
      throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'Upload session not found.');
    }
    if (upload.owner_id !== userId) {
      throw new HttpError(403, 'FORBIDDEN', 'You do not have access to this upload.');
    }
    return upload;
  }

  function serializeUpload(upload) {
    const parts = listPartsStmt.all(upload.id).map((p) => ({
      partNumber: p.part_number,
      size: p.size,
      sha256: p.sha256,
      uploadedAt: p.uploaded_at,
    }));
    const shareRow = upload.status === 'completed' ? latestShareForUploadStmt.get(upload.id) : null;
    const uploadedBytes = parts.reduce((sum, p) => sum + p.size, 0);

    return {
      id: upload.id,
      filename: upload.original_filename,
      mimeType: upload.mime_type,
      totalSize: upload.total_size,
      chunkSize: upload.chunk_size,
      totalParts: upload.total_parts,
      status: upload.status,
      fileSha256: upload.file_sha256,
      expiresInHours: upload.desired_expiry_hours,
      maxDownloads: upload.desired_max_downloads,
      uploadedParts: parts,
      uploadedBytes: upload.status === 'completed' ? upload.total_size : uploadedBytes,
      share: shareRow ? serializeShare(shareRow) : null,
      createdAt: upload.created_at,
      updatedAt: upload.updated_at,
      completedAt: upload.completed_at,
    };
  }

  function initUpload(user, body) {
    const input = validateUploadInit(body, config);

    if (input.idempotencyKey) {
      const existing = findByOwnerIdemStmt.get(user.id, input.idempotencyKey);
      if (existing) {
        if (
          existing.total_size !== input.totalSize ||
          existing.original_filename !== input.originalFilename
        ) {
          throw new HttpError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency key is already bound to a different file.',
          );
        }
        return { upload: serializeUpload(existing), resumed: true };
      }
    }

    const id = generateId();
    const now = Date.now();
    try {
      insertUploadStmt.run(
        id,
        user.id,
        input.idempotencyKey,
        input.originalFilename,
        input.mimeType,
        input.totalSize,
        input.chunkSize,
        input.totalParts,
        input.expiresInHours,
        input.maxDownloads,
        now,
        now,
      );
      recordEvent(id, null, 'upload_init', 'started', {
        filename: input.originalFilename,
        totalSize: input.totalSize,
        totalParts: input.totalParts,
      });
    } catch (err) {
      if (input.idempotencyKey && err && String(err.message || '').includes('UNIQUE')) {
        const existing = findByOwnerIdemStmt.get(user.id, input.idempotencyKey);
        if (existing) {
          return { upload: serializeUpload(existing), resumed: true };
        }
      }
      throw err;
    }

    return { upload: serializeUpload(findByIdStmt.get(id)), resumed: false };
  }

  function getUploadStatus(user, uploadId) {
    const upload = assertOwnedUpload(uploadId, user.id);
    return serializeUpload(upload);
  }

  async function uploadPart(user, uploadId, rawPartNumber, req, expectedSha256Header) {
    const upload = assertOwnedUpload(uploadId, user.id);
    if (upload.status !== 'pending') {
      throw new HttpError(
        409,
        'UPLOAD_NOT_OPEN',
        `Cannot upload parts when upload status is "${upload.status}".`,
      );
    }

    const partNumber = validatePartNumber(rawPartNumber, upload.total_parts);
    const expectedSize = expectedPartSize(upload, partNumber);

    let expectedSha256 = null;
    if (expectedSha256Header !== undefined && expectedSha256Header !== '') {
      if (!isValidSha256Hex(expectedSha256Header)) {
        throw new HttpError(400, 'INVALID_CHECKSUM', 'X-Chunk-SHA256 must be a 64-char hex string.');
      }
      expectedSha256 = expectedSha256Header.toLowerCase();
    }

    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declaredLength = Number.parseInt(String(contentLengthHeader), 10);
      if (Number.isFinite(declaredLength) && declaredLength !== expectedSize) {
        throw new HttpError(
          400,
          'PART_SIZE_MISMATCH',
          `Part ${partNumber} Content-Length must be exactly ${expectedSize} bytes.`,
        );
      }
    }

    const stored = await storage.writePartStream(upload.id, partNumber, req, {
      expectedSize,
      expectedSha256,
    });

    // Re-check status in case the upload was aborted/completed while streaming.
    const latest = findByIdStmt.get(upload.id);
    if (!latest || latest.status !== 'pending') {
      throw new HttpError(409, 'UPLOAD_NOT_OPEN', 'Upload session is no longer accepting parts.');
    }

    const now = Date.now();
    upsertPartStmt.run(upload.id, partNumber, stored.size, stored.sha256, now);
    touchUploadStmt.run(now, upload.id);

    return {
      uploadId: upload.id,
      partNumber,
      size: stored.size,
      sha256: stored.sha256,
      uploadedAt: now,
    };
  }

  async function completeUpload(user, uploadId) {
    const upload = assertOwnedUpload(uploadId, user.id);

    if (upload.status === 'completed') {
      return { upload: serializeUpload(upload), idempotentReplay: true };
    }
    if (upload.status === 'aborted' || upload.status === 'expired') {
      throw new HttpError(
        409,
        'UPLOAD_CLOSED',
        `Cannot complete an upload with status "${upload.status}".`,
      );
    }

    if (completionLocks.has(uploadId)) {
      await completionLocks.get(uploadId);
      const after = findByIdStmt.get(uploadId);
      if (after && after.status === 'completed') {
        return { upload: serializeUpload(after), idempotentReplay: true };
      }
      throw new HttpError(409, 'UPLOAD_COMPLETION_IN_PROGRESS', 'Upload completion failed; please retry.');
    }

    const task = (async () => {
      const transition = markAssemblingStmt.run(Date.now(), uploadId);
      if (transition.changes === 0) {
        const fresh = findByIdStmt.get(uploadId);
        if (fresh && fresh.status === 'completed') {
          return { upload: serializeUpload(fresh), idempotentReplay: true };
        }
        throw new HttpError(409, 'UPLOAD_NOT_READY', 'Upload cannot be finalized right now.');
      }

      try {
        const fresh = findByIdStmt.get(uploadId);
        const parts = listPartsStmt.all(uploadId);

        if (parts.length !== fresh.total_parts) {
          const present = new Set(parts.map((p) => p.part_number));
          const missingParts = [];
          for (let i = 1; i <= fresh.total_parts; i += 1) {
            if (!present.has(i)) missingParts.push(i);
          }
          throw new HttpError(
            400,
            'MISSING_PARTS',
            `Upload is missing ${missingParts.length} part(s).`,
            { missingParts },
          );
        }

        const storageKey = generateId();
        const assembled = await storage.assembleParts(uploadId, parts, storageKey);
        if (assembled.size !== fresh.total_size) {
          await storage.deleteObject(storageKey);
          throw new HttpError(
            422,
            'TOTAL_SIZE_MISMATCH',
            `Assembled file size (${assembled.size}) does not match declared size (${fresh.total_size}).`,
          );
        }

        const now = Date.now();
        withTransaction(db, () => {
          markCompletedStmt.run(assembled.storageKey, assembled.sha256, now, now, uploadId);
          const share = createUniqueShareRecord({
            db,
            uploadId,
            ownerId: user.id,
            expiresInHours: fresh.desired_expiry_hours,
            maxDownloads: fresh.desired_max_downloads,
          });
          recordEvent(uploadId, share.id, 'upload_completed', 'completed', {
            size: assembled.size,
            sha256: assembled.sha256,
            code: formatShareCode(share.code),
          });
        });

        return { upload: serializeUpload(findByIdStmt.get(uploadId)), idempotentReplay: false };
      } catch (err) {
        revertPendingStmt.run(Date.now(), uploadId);
        throw err;
      }
    })();

    completionLocks.set(uploadId, task);
    try {
      return await task;
    } finally {
      completionLocks.delete(uploadId);
    }
  }

  async function abortUpload(user, uploadId) {
    const upload = assertOwnedUpload(uploadId, user.id);
    if (upload.status === 'aborted') {
      return { uploadId, status: 'aborted' };
    }
    if (upload.status === 'completed') {
      throw new HttpError(
        409,
        'ALREADY_COMPLETED',
        'Completed uploads cannot be aborted. Revoke the share link instead.',
      );
    }
    if (upload.status === 'assembling') {
      throw new HttpError(
        409,
        'ASSEMBLY_IN_PROGRESS',
        'Upload is currently being assembled. Retry shortly.',
      );
    }

    markAbortedStmt.run(Date.now(), uploadId);
    recordEvent(uploadId, null, 'upload_aborted', 'aborted');
    await storage.deleteStaging(uploadId);

    return { uploadId, status: 'aborted' };
  }

  return {
    initUpload,
    getUploadStatus,
    uploadPart,
    completeUpload,
    abortUpload,
    serializeUpload,
  };
}
