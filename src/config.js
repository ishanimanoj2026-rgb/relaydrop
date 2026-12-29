import path from 'node:path';

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseBool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

export function loadConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const dataDir = path.resolve(env.DATA_DIR || path.join(process.cwd(), 'data'));

  return {
    port: parsePositiveInt(env.PORT, 3000),
    host: env.HOST || '127.0.0.1',
    dataDir,
    dbPath: path.resolve(env.DB_PATH || path.join(dataDir, 'relaydrop.db')),
    stagingDir: path.join(dataDir, 'staging'),
    objectsDir: path.join(dataDir, 'objects'),
    publicDir: path.resolve(env.PUBLIC_DIR || path.join(process.cwd(), 'public')),

    maxFileSizeBytes: parsePositiveInt(env.MAX_FILE_SIZE_BYTES, 500 * 1024 * 1024),
    defaultChunkSizeBytes: parsePositiveInt(env.DEFAULT_CHUNK_SIZE_BYTES, 5 * 1024 * 1024),
    minChunkSizeBytes: parsePositiveInt(env.MIN_CHUNK_SIZE_BYTES, 64 * 1024),
    maxChunkSizeBytes: parsePositiveInt(env.MAX_CHUNK_SIZE_BYTES, 16 * 1024 * 1024),
    maxParts: parsePositiveInt(env.MAX_PARTS, 1000),

    sessionCookieName: env.SESSION_COOKIE_NAME || 'relaydrop_session',
    sessionTtlMs: parsePositiveInt(env.SESSION_TTL_HOURS, 168) * 60 * 60 * 1000,
    cookieSecure: parseBool(env.COOKIE_SECURE, false),

    defaultShareTtlHours: parsePositiveInt(env.DEFAULT_SHARE_TTL_HOURS, 24),
    maxShareTtlHours: parsePositiveInt(env.MAX_SHARE_TTL_HOURS, 720),
    incompleteUploadTtlMs: parsePositiveInt(env.INCOMPLETE_UPLOAD_TTL_HOURS, 24) * 60 * 60 * 1000,
    sweepIntervalMs: parsePositiveInt(env.SWEEP_INTERVAL_MS, 10 * 60 * 1000),

    rateLimitAuthMax: parsePositiveInt(env.RATE_LIMIT_AUTH_MAX, 20),
    rateLimitAuthWindowMs: parsePositiveInt(env.RATE_LIMIT_AUTH_WINDOW_MS, 60 * 1000),
    rateLimitShareMax: parsePositiveInt(env.RATE_LIMIT_SHARE_MAX, 60),
    rateLimitShareWindowMs: parsePositiveInt(env.RATE_LIMIT_SHARE_WINDOW_MS, 60 * 1000),
    trustProxy: parseBool(env.TRUST_PROXY, false),
  };
}
