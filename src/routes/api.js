import {
  getClientIp,
  HttpError,
  readJsonBody,
  sendJson,
  sendNoContent,
  serializeCookie,
} from '../lib/http.js';
import {
  assertSameOrigin,
  getAuthenticatedUser,
  requireAuth,
  resolveSessionToken,
} from '../middleware/auth.js';

function applyRateLimit(limiter, key, res) {
  const result = limiter.consume(key);
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  if (!result.allowed) {
    res.setHeader('Retry-After', String(result.retryAfterSec));
    throw new HttpError(
      429,
      'RATE_LIMITED',
      `Too many requests. Please wait ${result.retryAfterSec} second(s) and try again.`,
    );
  }
}

export function createApiHandler({
  config,
  authService,
  uploadService,
  shareService,
  authLimiter,
  shareLimiter,
}) {
  function setSessionCookie(res, token) {
    const cookie = serializeCookie(config.sessionCookieName, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: config.cookieSecure,
      path: '/',
      maxAge: Math.floor(config.sessionTtlMs / 1000),
    });
    res.setHeader('Set-Cookie', cookie);
  }

  function clearSessionCookie(res) {
    const cookie = serializeCookie(config.sessionCookieName, '', {
      httpOnly: true,
      sameSite: 'Lax',
      secure: config.cookieSecure,
      path: '/',
      maxAge: 0,
    });
    res.setHeader('Set-Cookie', cookie);
  }

  return async function handleApi(req, res, url) {
    const method = req.method || 'GET';
    const pathname = url.pathname;
    const ip = getClientIp(req, config.trustProxy);

    assertSameOrigin(req);

    // Health & client config
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, status: 'healthy', timestamp: Date.now() });
      return true;
    }

    if (method === 'GET' && pathname === '/api/config') {
      sendJson(res, 200, {
        maxFileSizeBytes: config.maxFileSizeBytes,
        defaultChunkSizeBytes: config.defaultChunkSizeBytes,
        minChunkSizeBytes: config.minChunkSizeBytes,
        maxChunkSizeBytes: config.maxChunkSizeBytes,
        defaultShareTtlHours: config.defaultShareTtlHours,
        maxShareTtlHours: config.maxShareTtlHours,
      });
      return true;
    }

    // Auth routes
    if (method === 'POST' && pathname === '/api/auth/register') {
      applyRateLimit(authLimiter, `auth:${ip}`, res);
      const body = await readJsonBody(req);
      const { user, session } = await authService.register(body);
      setSessionCookie(res, session.token);
      sendJson(res, 201, { user });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      applyRateLimit(authLimiter, `auth:${ip}`, res);
      const body = await readJsonBody(req);
      const { user, session } = await authService.login(body);
      setSessionCookie(res, session.token);
      sendJson(res, 200, { user });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const token = resolveSessionToken(req, config.sessionCookieName);
      if (token) authService.logout(token);
      clearSessionCookie(res);
      sendNoContent(res);
      return true;
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = getAuthenticatedUser(req, authService, config);
      sendJson(res, 200, { user });
      return true;
    }

    // Upload session routes (authenticated)
    if (method === 'POST' && pathname === '/api/uploads') {
      const user = requireAuth(req, authService, config);
      const body = await readJsonBody(req);
      const { upload, resumed } = uploadService.initUpload(user, body);
      sendJson(res, resumed ? 200 : 201, { upload, resumed });
      return true;
    }

    const uploadMatch = /^\/api\/uploads\/([a-zA-Z0-9_-]+)$/.exec(pathname);
    if (uploadMatch) {
      const uploadId = uploadMatch[1];
      const user = requireAuth(req, authService, config);
      if (method === 'GET') {
        const upload = uploadService.getUploadStatus(user, uploadId);
        sendJson(res, 200, { upload });
        return true;
      }
      if (method === 'DELETE') {
        const result = await uploadService.abortUpload(user, uploadId);
        sendJson(res, 200, result);
        return true;
      }
    }

    const partMatch = /^\/api\/uploads\/([a-zA-Z0-9_-]+)\/parts\/([^/]+)$/.exec(pathname);
    if (partMatch && method === 'PUT') {
      const user = requireAuth(req, authService, config);
      const [, uploadId, rawPartNumber] = partMatch;
      const checksumHeader = req.headers['x-chunk-sha256'];
      const part = await uploadService.uploadPart(
        user,
        uploadId,
        rawPartNumber,
        req,
        typeof checksumHeader === 'string' ? checksumHeader : undefined,
      );
      sendJson(res, 200, { part });
      return true;
    }

    const completeMatch = /^\/api\/uploads\/([a-zA-Z0-9_-]+)\/complete$/.exec(pathname);
    if (completeMatch && method === 'POST') {
      const user = requireAuth(req, authService, config);
      const result = await uploadService.completeUpload(user, completeMatch[1]);
      sendJson(res, 200, result);
      return true;
    }

    const rotateMatch = /^\/api\/uploads\/([a-zA-Z0-9_-]+)\/rotate-code$/.exec(pathname);
    if (rotateMatch && method === 'POST') {
      const user = requireAuth(req, authService, config);
      const body = await readJsonBody(req);
      const share = shareService.rotateShare(user, rotateMatch[1], body);
      sendJson(res, 201, { share });
      return true;
    }

    // History route (authenticated)
    if (method === 'GET' && pathname === '/api/history') {
      const user = requireAuth(req, authService, config);
      const limit = url.searchParams.get('limit') || '50';
      const history = shareService.getHistory(user, { limit });
      sendJson(res, 200, history);
      return true;
    }

    // Share management routes (authenticated)
    const revokeMatch = /^\/api\/shares\/([a-zA-Z0-9_-]+)\/revoke$/.exec(pathname);
    if (revokeMatch && method === 'POST') {
      const user = requireAuth(req, authService, config);
      const share = shareService.revokeShare(user, revokeMatch[1]);
      sendJson(res, 200, { share });
      return true;
    }

    const shareManageMatch = /^\/api\/shares\/([a-zA-Z0-9_-]+)$/.exec(pathname);
    if (shareManageMatch && method === 'PATCH') {
      const user = requireAuth(req, authService, config);
      const body = await readJsonBody(req);
      const share = shareService.updateShare(user, shareManageMatch[1], body);
      sendJson(res, 200, { share });
      return true;
    }

    // Public recipient routes (rate-limited)
    const metaMatch = /^\/api\/shares\/([^/]+)\/meta$/.exec(pathname);
    if (metaMatch && method === 'GET') {
      applyRateLimit(shareLimiter, `share:${ip}`, res);
      const meta = shareService.getShareMeta(decodeURIComponent(metaMatch[1]));
      sendJson(res, 200, { file: meta });
      return true;
    }

    const downloadMatch = /^\/api\/shares\/([^/]+)\/download$/.exec(pathname);
    if (downloadMatch && method === 'GET') {
      applyRateLimit(shareLimiter, `share:${ip}`, res);
      await shareService.streamDownload(decodeURIComponent(downloadMatch[1]), req, res);
      return true;
    }

    return false;
  };
}
