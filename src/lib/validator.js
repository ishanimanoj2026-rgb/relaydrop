import { HttpError, sanitizeFilename } from './http.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new HttpError(400, 'INVALID_EMAIL', 'Please provide a valid email address.');
  }
  return email;
}

export function validatePassword(value, { isRegister = false } = {}) {
  const password = typeof value === 'string' ? value : '';
  if (!password) {
    throw new HttpError(400, 'INVALID_PASSWORD', 'Password is required.');
  }
  if (isRegister && password.length < 8) {
    throw new HttpError(400, 'WEAK_PASSWORD', 'Password must be at least 8 characters long.');
  }
  if (password.length > 128) {
    throw new HttpError(400, 'INVALID_PASSWORD', 'Password must be at most 128 characters long.');
  }
  return password;
}

export function validateDisplayName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length > 80) {
    throw new HttpError(400, 'INVALID_NAME', 'Name must be 80 characters or fewer.');
  }
  return name || 'User';
}

export function validateUploadInit(body, config) {
  const originalFilename = sanitizeFilename(body.filename);
  const mimeType =
    typeof body.mimeType === 'string' && body.mimeType.trim()
      ? body.mimeType.trim().slice(0, 120)
      : 'application/octet-stream';

  const totalSize = Number(body.totalSize);
  if (!Number.isInteger(totalSize) || totalSize <= 0) {
    throw new HttpError(400, 'INVALID_SIZE', 'File size must be a positive integer in bytes.');
  }
  if (totalSize > config.maxFileSizeBytes) {
    throw new HttpError(
      413,
      'FILE_TOO_LARGE',
      `File exceeds the maximum allowed size of ${Math.round(config.maxFileSizeBytes / (1024 * 1024))} MB.`,
    );
  }

  let chunkSize =
    body.chunkSize === undefined ? config.defaultChunkSizeBytes : Number(body.chunkSize);
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new HttpError(400, 'INVALID_CHUNK_SIZE', 'Chunk size must be a positive integer.');
  }
  chunkSize = Math.max(config.minChunkSizeBytes, Math.min(config.maxChunkSizeBytes, chunkSize));
  if (chunkSize > totalSize) {
    chunkSize = totalSize;
  }

  const totalParts = Math.ceil(totalSize / chunkSize);
  if (totalParts > config.maxParts) {
    throw new HttpError(
      400,
      'TOO_MANY_PARTS',
      `Upload requires ${totalParts} parts, exceeding the maximum of ${config.maxParts}. Use a larger chunk size.`,
    );
  }

  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 128)
      : null;

  const expiresInHours = validateExpiryHours(body.expiresInHours, config);
  const maxDownloads = validateMaxDownloads(body.maxDownloads);

  return {
    originalFilename,
    mimeType,
    totalSize,
    chunkSize,
    totalParts,
    idempotencyKey,
    expiresInHours,
    maxDownloads,
  };
}

export function validateExpiryHours(value, config) {
  if (value === undefined || value === null || value === '') {
    return config.defaultShareTtlHours;
  }
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new HttpError(400, 'INVALID_EXPIRY', 'Expiry duration must be a positive number of hours.');
  }
  if (hours > config.maxShareTtlHours) {
    throw new HttpError(
      400,
      'INVALID_EXPIRY',
      `Expiry duration cannot exceed ${config.maxShareTtlHours} hours.`,
    );
  }
  return hours;
}

export function validateMaxDownloads(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const max = Number(value);
  if (!Number.isInteger(max) || max < 1 || max > 10000) {
    throw new HttpError(
      400,
      'INVALID_MAX_DOWNLOADS',
      'maxDownloads must be an integer between 1 and 10000.',
    );
  }
  return max;
}

export function validatePartNumber(rawValue, totalParts) {
  const num = Number.parseInt(String(rawValue), 10);
  if (!/^\d+$/.test(String(rawValue)) || !Number.isInteger(num) || num < 1 || num > totalParts) {
    throw new HttpError(
      400,
      'INVALID_PART_NUMBER',
      `Part number must be an integer between 1 and ${totalParts}.`,
    );
  }
  return num;
}

export function expectedPartSize(upload, partNumber) {
  if (partNumber < upload.total_parts) {
    return upload.chunk_size;
  }
  return upload.total_size - upload.chunk_size * (upload.total_parts - 1);
}
