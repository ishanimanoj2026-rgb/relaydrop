import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../lib/http.js';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;

async function renameWithRetry(src, dest, attempts = 4) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (err) {
      const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      if (!retryable || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 25 * (i + 1)));
    }
  }
}

async function unlinkQuietly(filePath) {
  try {
    await fsp.unlink(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      // Best-effort cleanup; ignore ENOENT.
    }
  }
}

/**
 * Local disk chunked storage backend implementing the StorageAdapter contract.
 * Keeps memory usage constant (streaming reads/writes) even for 500 MB files.
 */
export class LocalChunkStorage {
  constructor({ stagingDir, objectsDir }) {
    this.stagingDir = path.resolve(stagingDir);
    this.objectsDir = path.resolve(objectsDir);
  }

  async init() {
    await fsp.mkdir(this.stagingDir, { recursive: true });
    await fsp.mkdir(this.objectsDir, { recursive: true });
  }

  #assertSafeId(id, label) {
    if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) {
      throw new HttpError(400, 'INVALID_ID', `Invalid ${label}.`);
    }
  }

  #resolveInside(baseDir, ...segments) {
    const target = path.resolve(baseDir, ...segments);
    if (!target.startsWith(baseDir + path.sep)) {
      throw new HttpError(400, 'INVALID_PATH', 'Resolved storage path is invalid.');
    }
    return target;
  }

  #uploadStageDir(uploadId) {
    this.#assertSafeId(uploadId, 'upload id');
    return this.#resolveInside(this.stagingDir, uploadId);
  }

  #partPath(uploadId, partNumber) {
    const dir = this.#uploadStageDir(uploadId);
    return this.#resolveInside(dir, `part-${partNumber}`);
  }

  #objectPath(storageKey) {
    this.#assertSafeId(storageKey, 'storage key');
    return this.#resolveInside(this.objectsDir, storageKey);
  }

  /**
   * Streams a single chunk to a temporary file, validates exact size & optional SHA-256,
   * and atomically promotes it into place.
   */
  async writePartStream(uploadId, partNumber, readable, { expectedSize, expectedSha256 }) {
    const dir = this.#uploadStageDir(uploadId);
    await fsp.mkdir(dir, { recursive: true });

    const finalPath = this.#partPath(uploadId, partNumber);
    const tmpPath = this.#resolveInside(dir, `part-${partNumber}.${crypto.randomUUID()}.tmp`);

    const hash = crypto.createHash('sha256');
    const writeStream = fs.createWriteStream(tmpPath, { flags: 'wx' });
    let bytesWritten = 0;

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          readable.unpipe?.(writeStream);
          writeStream.destroy();
          reject(err);
        };

        readable.on('data', (chunk) => {
          bytesWritten += chunk.length;
          if (bytesWritten > expectedSize) {
            fail(
              new HttpError(
                400,
                'PART_TOO_LARGE',
                `Part ${partNumber} exceeds expected size of ${expectedSize} bytes.`,
              ),
            );
            return;
          }
          hash.update(chunk);
          if (!writeStream.write(chunk)) {
            readable.pause();
            writeStream.once('drain', () => readable.resume());
          }
        });

        readable.on('aborted', () => {
          fail(new HttpError(400, 'UPLOAD_ABORTED', 'Client aborted chunk upload.'));
        });

        readable.on('error', (err) => fail(err));
        writeStream.on('error', (err) => fail(err));

        readable.on('end', () => {
          if (settled) return;
          writeStream.end(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          });
        });
      });

      if (bytesWritten !== expectedSize) {
        throw new HttpError(
          400,
          'PART_SIZE_MISMATCH',
          `Part ${partNumber} size mismatch: expected ${expectedSize} bytes, received ${bytesWritten} bytes.`,
        );
      }

      const actualSha256 = hash.digest('hex');
      if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
        throw new HttpError(
          422,
          'CHECKSUM_MISMATCH',
          `Part ${partNumber} checksum verification failed.`,
        );
      }

      await renameWithRetry(tmpPath, finalPath);
      return { size: bytesWritten, sha256: actualSha256 };
    } catch (err) {
      await unlinkQuietly(tmpPath);
      throw err;
    }
  }

  /**
   * Streams all parts in order into the final immutable object file while verifying
   * every part's size and SHA-256 and computing the whole-file SHA-256.
   */
  async assembleParts(uploadId, partsManifest, storageKey) {
    const finalPath = this.#objectPath(storageKey);
    const tmpPath = this.#resolveInside(this.objectsDir, `${storageKey}.${crypto.randomUUID()}.tmp`);
    const totalHash = crypto.createHash('sha256');
    const out = fs.createWriteStream(tmpPath, { flags: 'wx' });
    let totalBytes = 0;

    try {
      for (const part of partsManifest) {
        const partFile = this.#partPath(uploadId, part.part_number);
        const partHash = crypto.createHash('sha256');
        let partBytes = 0;

        let readStream;
        try {
          await fsp.access(partFile, fs.constants.R_OK);
          readStream = fs.createReadStream(partFile);
        } catch {
          throw new HttpError(
            409,
            'MISSING_PART_FILE',
            `Staged file for part ${part.part_number} is missing. Please re-upload that part.`,
          );
        }

        await new Promise((resolve, reject) => {
          readStream.on('data', (chunk) => {
            partBytes += chunk.length;
            totalBytes += chunk.length;
            partHash.update(chunk);
            totalHash.update(chunk);
            if (!out.write(chunk)) {
              readStream.pause();
              out.once('drain', () => readStream.resume());
            }
          });
          readStream.on('error', reject);
          readStream.on('end', resolve);
        });

        const computedPartSha = partHash.digest('hex');
        if (partBytes !== part.size || computedPartSha !== part.sha256) {
          throw new HttpError(
            422,
            'PART_INTEGRITY_FAILED',
            `Integrity check failed for part ${part.part_number}. Please re-upload that part.`,
          );
        }
      }

      await new Promise((resolve, reject) => {
        out.on('error', reject);
        out.end(resolve);
      });

      await renameWithRetry(tmpPath, finalPath);
      await this.deleteStaging(uploadId);

      return {
        storageKey,
        size: totalBytes,
        sha256: totalHash.digest('hex'),
      };
    } catch (err) {
      out.destroy();
      await unlinkQuietly(tmpPath);
      throw err;
    }
  }

  async statObject(storageKey) {
    const filePath = this.#objectPath(storageKey);
    return fsp.stat(filePath);
  }

  createObjectReadStream(storageKey, options = {}) {
    const filePath = this.#objectPath(storageKey);
    return fs.createReadStream(filePath, options);
  }

  async deleteStaging(uploadId) {
    const dir = this.#uploadStageDir(uploadId);
    await fsp.rm(dir, { recursive: true, force: true });
  }

  async deleteObject(storageKey) {
    if (!storageKey) return;
    const filePath = this.#objectPath(storageKey);
    await unlinkQuietly(filePath);
  }

  /**
   * Lists directories in stagingDir so the sweeper can remove orphaned temp folders
   * that are no longer tracked in the database.
   */
  async listStagingIds() {
    try {
      const entries = await fsp.readdir(this.stagingDir, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  }

  async getStagingMtimeMs(uploadId) {
    try {
      const stat = await fsp.stat(this.#uploadStageDir(uploadId));
      return stat.mtimeMs;
    } catch {
      return 0;
    }
  }
}
