import { api, ApiError, uploadPartWithProgress } from './api.js';
import { sha256Blob } from './hash.js';

const STORAGE_KEY = 'relaydrop.pendingUpload.v1';

export function fileFingerprint(file) {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

export function savePendingSession(session) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadPendingSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.uploadId ? parsed : null;
  } catch {
    return null;
  }
}

export function clearPendingSession() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore
  }
}

function isRetryableError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return false;
  if (!(err instanceof ApiError)) return true;
  if (err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500) {
    return true;
  }
  // 422 checksum mismatch can succeed on retry if a bit flipped in transit.
  if (err.code === 'CHECKSUM_MISMATCH' || err.code === 'PART_SIZE_MISMATCH') {
    return true;
  }
  return false;
}

function backoffDelayMs(attempt) {
  const base = Math.min(8000, 450 * 2 ** (attempt - 1));
  const jitter = Math.random() * 250;
  return Math.round(base + jitter);
}

function waitInterruptible(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Upload aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Upload aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Resumable multipart upload engine:
 * - Persists upload session metadata so page refreshes recover without repeating completed parts.
 * - Queries the server for already-uploaded parts before dispatching remaining chunks.
 * - Runs bounded concurrent chunk uploads with per-chunk SHA-256 verification and exponential backoff.
 * - Tracks monotonic high-water byte progress so retries don't make the progress bar jump backward.
 */
export class ResumableUploader {
  constructor({
    file,
    chunkSize,
    expiresInHours,
    maxDownloads,
    concurrency = 3,
    existingUploadId = null,
    onState,
    onPartStatus,
    onProgress,
  }) {
    this.file = file;
    this.chunkSize = chunkSize;
    this.expiresInHours = expiresInHours;
    this.maxDownloads = maxDownloads;
    this.concurrency = Math.max(1, Math.min(6, concurrency));
    this.uploadId = existingUploadId;
    this.onState = onState || (() => {});
    this.onPartStatus = onPartStatus || (() => {});
    this.onProgress = onProgress || (() => {});

    this.abortController = null;
    this.paused = false;
    this.cancelled = false;
    this.totalParts = 0;
    this.completedParts = new Map(); // partNumber -> size
    this.inFlightBytes = new Map(); // partNumber -> bytesLoaded
    this.highWaterBytes = 0;
    this.samples = [];
  }

  #expectedPartSize(partNumber, totalSize, chunkSize, totalParts) {
    if (partNumber < totalParts) return chunkSize;
    return totalSize - chunkSize * (totalParts - 1);
  }

  #emitProgress() {
    let doneBytes = 0;
    for (const size of this.completedParts.values()) doneBytes += size;
    let activeBytes = 0;
    for (const loaded of this.inFlightBytes.values()) activeBytes += loaded;

    const currentBytes = Math.min(this.file.size, doneBytes + activeBytes);
    if (currentBytes > this.highWaterBytes) {
      this.highWaterBytes = currentBytes;
    }

    const now = Date.now();
    this.samples.push({ t: now, b: this.highWaterBytes });
    while (this.samples.length > 2 && now - this.samples[0].t > 5000) {
      this.samples.shift();
    }

    let speedBps = 0;
    if (this.samples.length >= 2) {
      const first = this.samples[0];
      const dt = (now - first.t) / 1000;
      if (dt > 0.25) {
        speedBps = Math.max(0, (this.highWaterBytes - first.b) / dt);
      }
    }

    const remaining = Math.max(0, this.file.size - this.highWaterBytes);
    const etaSeconds = speedBps > 0 ? remaining / speedBps : null;

    this.onProgress({
      bytesUploaded: this.highWaterBytes,
      totalBytes: this.file.size,
      percent: this.file.size > 0 ? (this.highWaterBytes / this.file.size) * 100 : 100,
      speedBps,
      etaSeconds,
      completedParts: this.completedParts.size,
      totalParts: this.totalParts,
    });
  }

  pause() {
    this.paused = true;
    this.abortController?.abort();
    this.onState({ status: 'paused', message: 'Upload paused. Completed chunks are safely saved.' });
  }

  async cancel() {
    this.cancelled = true;
    this.paused = false;
    this.abortController?.abort();
    if (this.uploadId) {
      try {
        await api.abortUpload(this.uploadId);
      } catch {
        // Best-effort abort on server
      }
    }
    clearPendingSession();
    this.onState({ status: 'cancelled', message: 'Upload cancelled and temporary chunks cleaned up.' });
  }

  async start() {
    this.paused = false;
    this.cancelled = false;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    try {
      this.onState({ status: 'initializing', message: 'Preparing resumable upload session...' });

      let upload;
      if (this.uploadId) {
        try {
          const resp = await api.getUpload(this.uploadId);
          upload = resp.upload;
          if (upload.status === 'completed') {
            clearPendingSession();
            this.onState({ status: 'completed', upload });
            return upload;
          }
          if (upload.status !== 'pending' && upload.status !== 'assembling') {
            upload = null;
            this.uploadId = null;
          }
        } catch (err) {
          if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
            upload = null;
            this.uploadId = null;
          } else {
            throw err;
          }
        }
      }

      if (!upload) {
        const initResp = await api.initUpload({
          filename: this.file.name,
          mimeType: this.file.type || 'application/octet-stream',
          totalSize: this.file.size,
          chunkSize: this.chunkSize,
          expiresInHours: this.expiresInHours,
          maxDownloads: this.maxDownloads,
          idempotencyKey: `fp-${fileFingerprint(this.file)}`.slice(0, 120),
        });
        upload = initResp.upload;
        if (upload.status === 'completed') {
          clearPendingSession();
          this.onState({ status: 'completed', upload });
          return upload;
        }
      }

      this.uploadId = upload.id;
      this.chunkSize = upload.chunkSize;
      this.totalParts = upload.totalParts;

      savePendingSession({
        uploadId: upload.id,
        fingerprint: fileFingerprint(this.file),
        filename: this.file.name,
        totalSize: this.file.size,
        chunkSize: upload.chunkSize,
        totalParts: upload.totalParts,
      });

      // Seed already-verified parts from the server so we never re-upload finished chunks.
      this.completedParts.clear();
      this.inFlightBytes.clear();
      for (const p of upload.uploadedParts || []) {
        this.completedParts.set(p.partNumber, p.size);
      }

      const initDoneBytes = Array.from(this.completedParts.values()).reduce((a, b) => a + b, 0);
      this.highWaterBytes = Math.max(this.highWaterBytes, initDoneBytes);

      const queue = [];
      for (let partNumber = 1; partNumber <= this.totalParts; partNumber += 1) {
        if (this.completedParts.has(partNumber)) {
          this.onPartStatus(partNumber, 'done');
        } else {
          this.onPartStatus(partNumber, 'pending');
          queue.push(partNumber);
        }
      }

      this.onState({
        status: 'uploading',
        uploadId: this.uploadId,
        totalParts: this.totalParts,
        message:
          this.completedParts.size > 0
            ? `Resumed: skipping ${this.completedParts.size} already-verified chunk(s).`
            : `Uploading ${this.totalParts} chunk(s)...`,
      });
      this.#emitProgress();

      const worker = async () => {
        while (queue.length > 0 && !signal.aborted) {
          const partNumber = queue.shift();
          await this.#uploadSinglePart(partNumber, signal);
        }
      };

      const workers = Array.from({ length: Math.min(this.concurrency, queue.length) }, () => worker());
      await Promise.all(workers);

      if (signal.aborted) {
        return null;
      }

      this.onState({ status: 'assembling', message: 'Assembling & verifying full file integrity...' });
      const completeResp = await this.#completeWithRetry(signal);
      clearPendingSession();
      this.highWaterBytes = this.file.size;
      this.#emitProgress();
      this.onState({ status: 'completed', upload: completeResp.upload });
      return completeResp.upload;
    } catch (err) {
      if (this.paused || this.cancelled || err?.name === 'AbortError') {
        return null;
      }
      this.onState({
        status: 'error',
        message: err?.message || 'Upload interrupted. Click Resume to retry remaining chunks.',
        error: err,
      });
      throw err;
    }
  }

  async #uploadSinglePart(partNumber, signal) {
    const startByte = (partNumber - 1) * this.chunkSize;
    const expectedSize = this.#expectedPartSize(
      partNumber,
      this.file.size,
      this.chunkSize,
      this.totalParts,
    );
    const blob = this.file.slice(startByte, startByte + expectedSize);
    const sha256 = await sha256Blob(blob);

    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal.aborted) throw new DOMException('Upload aborted', 'AbortError');
      this.onPartStatus(partNumber, attempt === 1 ? 'uploading' : 'retrying');

      try {
        await uploadPartWithProgress({
          uploadId: this.uploadId,
          partNumber,
          blob,
          sha256,
          signal,
          onProgress: (loaded) => {
            this.inFlightBytes.set(partNumber, loaded);
            this.#emitProgress();
          },
        });
        this.inFlightBytes.delete(partNumber);
        this.completedParts.set(partNumber, expectedSize);
        this.onPartStatus(partNumber, 'done');
        this.#emitProgress();
        return;
      } catch (err) {
        this.inFlightBytes.delete(partNumber);
        if (signal.aborted || err?.name === 'AbortError') throw err;
        if (!isRetryableError(err) || attempt === maxAttempts) {
          this.onPartStatus(partNumber, 'pending');
          throw err;
        }
        const delay = backoffDelayMs(attempt);
        this.onState({
          status: 'uploading',
          uploadId: this.uploadId,
          totalParts: this.totalParts,
          message: `Connection hiccup on part ${partNumber} — retrying (${attempt + 1}/${maxAttempts}) in ${(delay / 1000).toFixed(1)}s...`,
        });
        await waitInterruptible(delay, signal);
      }
    }
  }

  async #completeWithRetry(signal) {
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await api.completeUpload(this.uploadId);
      } catch (err) {
        if (signal.aborted || !isRetryableError(err) || attempt === maxAttempts) {
          throw err;
        }
        await waitInterruptible(backoffDelayMs(attempt), signal);
      }
    }
    throw new Error('Failed to finalize upload.');
  }
}
