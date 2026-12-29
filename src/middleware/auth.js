import { HttpError, parseCookies } from '../lib/http.js';

export function resolveSessionToken(req, cookieName) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[cookieName]) {
    return cookies[cookieName];
  }
  return null;
}

export function getAuthenticatedUser(req, authService, config) {
  const token = resolveSessionToken(req, config.sessionCookieName);
  if (!token) return null;
  return authService.getUserByToken(token);
}

export function requireAuth(req, authService, config) {
  const user = getAuthenticatedUser(req, authService, config);
  if (!user) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Authentication is required for this action.');
  }
  return user;
}

/**
 * Defense-in-depth CSRF check for cookie-authenticated state-changing endpoints.
 * Allows requests with no Origin header (non-browser API clients / curl / tests)
 * while rejecting cross-origin browser requests.
 */
export function assertSameOrigin(req) {
  const method = req.method || 'GET';
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;

  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite === 'cross-site') {
    throw new HttpError(403, 'CSRF_REJECTED', 'Cross-site state-changing request denied.');
  }

  const origin = req.headers.origin;
  if (!origin) return;

  const host = req.headers.host;
  if (!host) return;

  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.host !== host) {
      throw new HttpError(403, 'CSRF_REJECTED', 'Origin mismatch on state-changing request.');
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(403, 'CSRF_REJECTED', 'Invalid Origin header.');
  }
}
