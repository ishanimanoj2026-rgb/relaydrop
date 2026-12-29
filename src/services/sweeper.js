/**
 * Periodic cleanup job for:
 *  1. Stale incomplete multipart uploads (frees staging disk space)
 *  2. Completed uploads whose shares are all expired or revoked past retention
 *  3. Expired session tokens
 *  4. Orphaned staging directories left behind by crashes
 */
export function createSweeper({ db, storage, config, rateLimiters = [] }) {
  const findStalePendingStmt = db.prepare(`
    SELECT id FROM uploads
    WHERE status = 'pending' AND updated_at < ?
  `);
  const markUploadAbortedStmt = db.prepare(`
    UPDATE uploads SET status = 'aborted', updated_at = ? WHERE id = ? AND status = 'pending'
  `);
  const findExpiredUploadsStmt = db.prepare(`
    SELECT u.id, u.storage_key
    FROM uploads u
    WHERE u.status = 'completed'
      AND u.storage_key IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM shares s
        WHERE s.upload_id = u.id
          AND s.revoked_at IS NULL
          AND s.expires_at > ?
      )
      AND NOT EXISTS (
        SELECT 1 FROM shares s
        WHERE s.upload_id = u.id
          AND COALESCE(s.revoked_at, s.expires_at) > ?
      )
  `);
  const markUploadExpiredStmt = db.prepare(`
    UPDATE uploads SET status = 'expired', storage_key = NULL, updated_at = ? WHERE id = ?
  `);
  const deleteExpiredSessionsStmt = db.prepare(`
    DELETE FROM sessions WHERE expires_at <= ?
  `);
  const findUploadStatusStmt = db.prepare(`SELECT status FROM uploads WHERE id = ?`);

  // Keep object files for 1 hour after expiry/revocation so senders can extend/rotate briefly.
  const objectGraceMs = 60 * 60 * 1000;

  async function runSweep(now = Date.now(), { expiredGraceMs = objectGraceMs } = {}) {
    const staleCutoff = now - config.incompleteUploadTtlMs;
    const graceCutoff = now - expiredGraceMs;

    let cleanedSessions = 0;
    let cleanedStaleUploads = 0;
    let cleanedExpiredObjects = 0;
    let cleanedOrphanDirs = 0;

    cleanedSessions = deleteExpiredSessionsStmt.run(now).changes;

    const stalePending = findStalePendingStmt.all(staleCutoff);
    for (const row of stalePending) {
      markUploadAbortedStmt.run(now, row.id);
      await storage.deleteStaging(row.id);
      cleanedStaleUploads += 1;
    }

    const expiredUploads = findExpiredUploadsStmt.all(now, graceCutoff);
    for (const row of expiredUploads) {
      await storage.deleteObject(row.storage_key);
      markUploadExpiredStmt.run(now, row.id);
      cleanedExpiredObjects += 1;
    }

    const stagingIds = await storage.listStagingIds();
    for (const dirId of stagingIds) {
      const existing = findUploadStatusStmt.get(dirId);
      if (!existing || existing.status !== 'pending') {
        const mtime = await storage.getStagingMtimeMs(dirId);
        if (mtime === 0 || now - mtime > 5 * 60 * 1000) {
          await storage.deleteStaging(dirId);
          cleanedOrphanDirs += 1;
        }
      }
    }

    for (const limiter of rateLimiters) {
      limiter.prune(now);
    }

    return {
      cleanedSessions,
      cleanedStaleUploads,
      cleanedExpiredObjects,
      cleanedOrphanDirs,
    };
  }

  let timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(() => {
      runSweep().catch((err) => {
        console.error('[sweeper] cleanup error:', err.message);
      });
    }, config.sweepIntervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { runSweep, start, stop };
}
