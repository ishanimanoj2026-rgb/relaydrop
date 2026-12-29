import { withTransaction } from '../db.js';
import {
  formatShareCode,
  generateId,
  normalizeShareCode,
} from '../lib/crypto.js';
import {
  buildContentDisposition,
  HttpError,
  parseRangeHeader,
} from '../lib/http.js';
import { validateExpiryHours, validateMaxDownloads } from '../lib/validator.js';
import {
  computeShareStatus,
  createUniqueShareRecord,
  serializeShare,
} from './upload-service.js';

export function createShareService({ db, storage, config }) {
  const findShareByCodeStmt = db.prepare(`
    SELECT s.*, u.original_filename, u.mime_type, u.total_size, u.storage_key,
           u.file_sha256, u.status AS upload_status
    FROM shares s
    INNER JOIN uploads u ON u.id = s.upload_id
    WHERE s.code = ?
  `);
  const findShareByIdStmt = db.prepare(`
    SELECT s.*, u.original_filename, u.mime_type, u.total_size, u.storage_key,
           u.file_sha256, u.status AS upload_status
    FROM shares s
    INNER JOIN uploads u ON u.id = s.upload_id
    WHERE s.id = ?
  `);
  const findUploadByIdStmt = db.prepare(`SELECT * FROM uploads WHERE id = ?`);
  const revokeShareStmt = db.prepare(`
    UPDATE shares SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?
  `);
  const revokeActiveSharesForUploadStmt = db.prepare(`
    UPDATE shares SET revoked_at = ? WHERE upload_id = ? AND revoked_at IS NULL
  `);
  const extendShareStmt = db.prepare(`
    UPDATE shares SET expires_at = ?, max_downloads = ?, revoked_at = NULL WHERE id = ?
  `);
  const incrementDownloadStmt = db.prepare(`
    UPDATE shares
    SET download_count = download_count + 1
    WHERE id = ?
      AND revoked_at IS NULL
      AND expires_at > ?
      AND (max_downloads IS NULL OR download_count < max_downloads)
  `);
  const insertEventStmt = db.prepare(`
    INSERT INTO transfer_events (id, upload_id, share_id, event_type, status, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const listUploadsByOwnerStmt = db.prepare(`
    SELECT * FROM uploads
    WHERE owner_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `);
  const listSharesForUploadStmt = db.prepare(`
    SELECT * FROM shares
    WHERE upload_id = ?
    ORDER BY created_at DESC
  `);
  const listEventsForUploadStmt = db.prepare(`
    SELECT id, share_id, event_type, status, meta_json, created_at
    FROM transfer_events
    WHERE upload_id = ?
    ORDER BY created_at DESC
    LIMIT 20
  `);
  const listPartsCountStmt = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
    FROM upload_parts
    WHERE upload_id = ?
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

  function assertAccessibleShare(row) {
    if (!row) {
      throw new HttpError(404, 'SHARE_NOT_FOUND', 'No file found for this sharing code.');
    }
    if (row.revoked_at) {
      throw new HttpError(410, 'SHARE_REVOKED', 'Access to this file has been revoked by the sender.');
    }
    if (row.expires_at <= Date.now()) {
      throw new HttpError(410, 'SHARE_EXPIRED', 'This sharing code has expired.');
    }
    if (row.upload_status !== 'completed' || !row.storage_key) {
      throw new HttpError(410, 'FILE_UNAVAILABLE', 'This file is no longer available.');
    }
    if (row.max_downloads !== null && row.download_count >= row.max_downloads) {
      throw new HttpError(
        410,
        'DOWNLOAD_LIMIT_REACHED',
        'This sharing code has reached its maximum download limit.',
      );
    }
    return row;
  }

  function lookupByCode(rawCode) {
    const code = normalizeShareCode(rawCode);
    if (!code || code.length < 4 || code.length > 16) {
      throw new HttpError(400, 'INVALID_CODE', 'Please enter a valid sharing code.');
    }
    return findShareByCodeStmt.get(code);
  }

  function getShareMeta(rawCode) {
    const row = assertAccessibleShare(lookupByCode(rawCode));
    return {
      code: formatShareCode(row.code),
      filename: row.original_filename,
      mimeType: row.mime_type,
      size: row.total_size,
      sha256: row.file_sha256,
      expiresAt: row.expires_at,
      maxDownloads: row.max_downloads,
      downloadCount: row.download_count,
      downloadsRemaining:
        row.max_downloads === null ? null : Math.max(0, row.max_downloads - row.download_count),
    };
  }

  async function streamDownload(rawCode, req, res) {
    const row = assertAccessibleShare(lookupByCode(rawCode));

    let stat;
    try {
      stat = await storage.statObject(row.storage_key);
    } catch {
      throw new HttpError(410, 'FILE_UNAVAILABLE', 'The underlying file is no longer available.');
    }

    const totalSize = stat.size;
    const rangeResult = parseRangeHeader(req.headers.range, totalSize);
    if (rangeResult && rangeResult.invalid) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }

    const isPartial = Boolean(rangeResult);
    const start = isPartial ? rangeResult.start : 0;
    const end = isPartial ? rangeResult.end : totalSize - 1;
    const chunkLength = end - start + 1;

    // Count a download only when reading from byte 0 so resumed Range requests don't double-count.
    if (start === 0) {
      const updated = incrementDownloadStmt.run(row.id, Date.now());
      if (updated.changes === 0) {
        assertAccessibleShare(findShareByIdStmt.get(row.id));
        throw new HttpError(410, 'FILE_UNAVAILABLE', 'This share is no longer active.');
      }
      recordEvent(row.upload_id, row.id, 'file_downloaded', 'completed', {
        code: formatShareCode(row.code),
        partial: isPartial,
      });
    }

    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': buildContentDisposition(row.original_filename),
      'Content-Length': String(chunkLength),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'ETag': `"sha256-${row.file_sha256}"`,
      'X-Content-SHA256': row.file_sha256,
    };

    if (isPartial) {
      headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
    }

    res.writeHead(isPartial ? 206 : 200, headers);
    const stream = storage.createObjectReadStream(row.storage_key, { start, end });
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        stream.destroy();
      }
    });
    stream.pipe(res);
  }

  function assertOwnedShare(shareId, userId) {
    const share = findShareByIdStmt.get(shareId);
    if (!share) {
      throw new HttpError(404, 'SHARE_NOT_FOUND', 'Share not found.');
    }
    if (share.owner_id !== userId) {
      throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to manage this share.');
    }
    return share;
  }

  function revokeShare(user, shareId) {
    const share = assertOwnedShare(shareId, user.id);
    if (!share.revoked_at) {
      const now = Date.now();
      revokeShareStmt.run(now, shareId);
      recordEvent(share.upload_id, shareId, 'share_revoked', 'revoked', {
        code: formatShareCode(share.code),
      });
    }
    return serializeShare(findShareByIdStmt.get(shareId));
  }

  function updateShare(user, shareId, body) {
    const share = assertOwnedShare(shareId, user.id);
    if (share.upload_status !== 'completed' || !share.storage_key) {
      throw new HttpError(409, 'FILE_UNAVAILABLE', 'Cannot update share for an unavailable file.');
    }
    const hours =
      body.expiresInHours !== undefined
        ? validateExpiryHours(body.expiresInHours, config)
        : null;
    const newExpiresAt =
      hours !== null ? Math.floor(Date.now() + hours * 60 * 60 * 1000) : share.expires_at;
    const newMaxDownloads =
      body.maxDownloads !== undefined ? validateMaxDownloads(body.maxDownloads) : share.max_downloads;

    extendShareStmt.run(newExpiresAt, newMaxDownloads, shareId);
    recordEvent(share.upload_id, shareId, 'share_updated', 'active', {
      code: formatShareCode(share.code),
      expiresAt: newExpiresAt,
      maxDownloads: newMaxDownloads,
    });
    return serializeShare(findShareByIdStmt.get(shareId));
  }

  function rotateShare(user, uploadId, body = {}) {
    const upload = findUploadByIdStmt.get(uploadId);
    if (!upload) {
      throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'File not found.');
    }
    if (upload.owner_id !== user.id) {
      throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to manage this file.');
    }
    if (upload.status !== 'completed' || !upload.storage_key) {
      throw new HttpError(409, 'FILE_UNAVAILABLE', 'Only completed, available files can get a new share code.');
    }

    const expiresInHours =
      body.expiresInHours !== undefined
        ? validateExpiryHours(body.expiresInHours, config)
        : upload.desired_expiry_hours;
    const maxDownloads =
      body.maxDownloads !== undefined
        ? validateMaxDownloads(body.maxDownloads)
        : upload.desired_max_downloads;

    const newShare = withTransaction(db, () => {
      revokeActiveSharesForUploadStmt.run(Date.now(), uploadId);
      const created = createUniqueShareRecord({
        db,
        uploadId,
        ownerId: user.id,
        expiresInHours,
        maxDownloads,
      });
      recordEvent(uploadId, created.id, 'share_rotated', 'active', {
        code: formatShareCode(created.code),
      });
      return created;
    });

    return serializeShare(newShare);
  }

  function getHistory(user, { limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number.parseInt(String(limit), 10) || 50));
    const now = Date.now();
    const rows = listUploadsByOwnerStmt.all(user.id, safeLimit);

    const items = rows.map((upload) => {
      const shares = listSharesForUploadStmt.all(upload.id).map((s) => serializeShare(s, now));
      const activeShare = shares.find((s) => s.status === 'active') || shares[0] || null;
      const partStats = listPartsCountStmt.get(upload.id);
      const events = listEventsForUploadStmt.all(upload.id).map((ev) => ({
        id: ev.id,
        shareId: ev.share_id,
        eventType: ev.event_type,
        status: ev.status,
        meta: ev.meta_json ? JSON.parse(ev.meta_json) : null,
        createdAt: ev.created_at,
      }));

      return {
        id: upload.id,
        filename: upload.original_filename,
        mimeType: upload.mime_type,
        totalSize: upload.total_size,
        chunkSize: upload.chunk_size,
        totalParts: upload.total_parts,
        uploadedPartCount: partStats.count,
        uploadedBytes: upload.status === 'completed' ? upload.total_size : partStats.bytes,
        status: upload.status,
        fileSha256: upload.file_sha256,
        createdAt: upload.created_at,
        updatedAt: upload.updated_at,
        completedAt: upload.completed_at,
        totalDownloads: shares.reduce((sum, s) => sum + s.downloadCount, 0),
        activeShare,
        shares,
        events,
      };
    });

    const summary = {
      totalUploads: items.length,
      completedUploads: items.filter((i) => i.status === 'completed').length,
      pendingUploads: items.filter((i) => i.status === 'pending').length,
      activeShares: items.filter((i) => i.activeShare && computeShareStatus({
        revoked_at: i.activeShare.revokedAt,
        expires_at: i.activeShare.expiresAt,
        max_downloads: i.activeShare.maxDownloads,
        download_count: i.activeShare.downloadCount,
      }, now) === 'active').length,
      totalDownloads: items.reduce((sum, i) => sum + i.totalDownloads, 0),
    };

    return { items, summary };
  }

  return {
    getShareMeta,
    streamDownload,
    revokeShare,
    updateShare,
    rotateShare,
    getHistory,
  };
}
