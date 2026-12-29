import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { applySecurityHeaders, HttpError, sendJson } from './lib/http.js';
import { RateLimiter } from './lib/rate-limit.js';
import { createApiHandler } from './routes/api.js';
import { createAuthService } from './services/auth-service.js';
import { createShareService } from './services/share-service.js';
import { createSweeper } from './services/sweeper.js';
import { createUploadService } from './services/upload-service.js';
import { createStorage } from './storage/index.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

async function serveStatic(publicDir, pathname, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }

  let requestedPath = pathname === '/' || pathname.startsWith('/r/') ? '/index.html' : pathname;
  try {
    requestedPath = decodeURIComponent(requestedPath);
  } catch {
    throw new HttpError(400, 'BAD_PATH', 'Malformed URL path.');
  }

  const normalized = path.posix.normalize(requestedPath).replace(/^(\.\.(\/|$))+/, '');
  const fullPath = path.resolve(publicDir, `.${normalized}`);
  if (!fullPath.startsWith(publicDir + path.sep) && fullPath !== path.join(publicDir, 'index.html')) {
    return false;
  }

  let stat;
  try {
    stat = await fsp.stat(fullPath);
    if (!stat.isFile()) return false;
  } catch {
    return false;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = ext === '.html' ? 'no-cache' : 'public, max-age=300';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(stat.size),
    'Cache-Control': cacheControl,
  });

  if (req.method === 'HEAD') {
    res.end();
    return true;
  }

  const stream = fs.createReadStream(fullPath);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
  return true;
}

export async function createApp(overrides = {}) {
  const config = loadConfig(overrides);
  const db = openDatabase(config.dbPath);
  const storage = createStorage(config);
  await storage.init();

  const authLimiter = new RateLimiter({
    maxRequests: config.rateLimitAuthMax,
    windowMs: config.rateLimitAuthWindowMs,
  });
  const shareLimiter = new RateLimiter({
    maxRequests: config.rateLimitShareMax,
    windowMs: config.rateLimitShareWindowMs,
  });

  const authService = createAuthService({ db, config });
  const uploadService = createUploadService({ db, storage, config });
  const shareService = createShareService({ db, storage, config });
  const sweeper = createSweeper({
    db,
    storage,
    config,
    rateLimiters: [authLimiter, shareLimiter],
  });

  const handleApi = createApiHandler({
    config,
    authService,
    uploadService,
    shareService,
    authLimiter,
    shareLimiter,
  });

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);

    try {
      const host = req.headers.host || `${config.host}:${config.port}`;
      const url = new URL(req.url || '/', `http://${host}`);

      if (url.pathname.startsWith('/api/')) {
        const handled = await handleApi(req, res, url);
        if (!handled) {
          throw new HttpError(404, 'NOT_FOUND', `API route ${req.method} ${url.pathname} not found.`);
        }
        return;
      }

      const served = await serveStatic(config.publicDir, url.pathname, req, res);
      if (!served) {
        sendJson(res, 404, {
          error: { code: 'NOT_FOUND', message: 'Resource not found.' },
        });
      }
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        const payload = {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        };
        sendJson(res, err.status, payload);
        return;
      }
      console.error('[server] unhandled error:', err);
      sendJson(res, 500, {
        error: { code: 'INTERNAL_ERROR', message: 'An unexpected server error occurred.' },
      });
    }
  });

  // Allow long-running chunk uploads without premature Node HTTP request timeouts.
  server.requestTimeout = 5 * 60 * 1000;
  server.headersTimeout = 60 * 1000;

  async function start() {
    sweeper.start();
    await new Promise((resolve) => {
      server.listen(config.port, config.host, resolve);
    });
    const addr = server.address();
    return { port: addr.port, host: config.host };
  }

  async function close() {
    sweeper.stop();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }

  return { server, start, close, config, db, storage, sweeper };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const app = await createApp();
  const { port, host } = await app.start();
  console.log(`RelayDrop listening on http://${host}:${port}`);

  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
