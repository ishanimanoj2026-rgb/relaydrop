import {
  generateId,
  generateSessionToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from '../lib/crypto.js';
import { HttpError } from '../lib/http.js';
import { validateDisplayName, validateEmail, validatePassword } from '../lib/validator.js';

export function createAuthService({ db, config }) {
  const insertUserStmt = db.prepare(`
    INSERT INTO users (id, email, name, password_hash, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const findUserByEmailStmt = db.prepare(`
    SELECT id, email, name, password_hash, created_at
    FROM users
    WHERE email = ?
  `);
  const insertSessionStmt = db.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
    VALUES (?, ?, ?, ?)
  `);
  const findSessionUserStmt = db.prepare(`
    SELECT u.id, u.email, u.name, u.created_at, s.expires_at
    FROM sessions s
    INNER JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `);
  const deleteSessionStmt = db.prepare(`
    DELETE FROM sessions WHERE token_hash = ?
  `);

  function publicUser(row) {
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      createdAt: row.created_at,
    };
  }

  function createSession(userId) {
    const token = generateSessionToken();
    const tokenHash = sha256Hex(token);
    const now = Date.now();
    const expiresAt = now + config.sessionTtlMs;
    insertSessionStmt.run(tokenHash, userId, now, expiresAt);
    return { token, expiresAt };
  }

  async function register({ email, password, name }) {
    const cleanEmail = validateEmail(email);
    const validPassword = validatePassword(password, { isRegister: true });
    const displayName = validateDisplayName(name);

    const existing = findUserByEmailStmt.get(cleanEmail);
    if (existing) {
      throw new HttpError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
    }

    const userId = generateId();
    const passwordHash = await hashPassword(validPassword);
    const now = Date.now();

    try {
      insertUserStmt.run(userId, cleanEmail, displayName, passwordHash, now);
    } catch (err) {
      if (err && String(err.message || '').includes('UNIQUE')) {
        throw new HttpError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
      }
      throw err;
    }

    const session = createSession(userId);
    return {
      user: { id: userId, email: cleanEmail, name: displayName, createdAt: now },
      session,
    };
  }

  async function login({ email, password }) {
    const cleanEmail = validateEmail(email);
    const validPassword = validatePassword(password, { isRegister: false });

    const row = findUserByEmailStmt.get(cleanEmail);
    if (!row) {
      // Constant-ish work to reduce timing oracle on account enumeration.
      await hashPassword(validPassword);
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }

    const match = await verifyPassword(validPassword, row.password_hash);
    if (!match) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }

    const session = createSession(row.id);
    return {
      user: publicUser(row),
      session,
    };
  }

  function getUserByToken(token) {
    if (!token || typeof token !== 'string') return null;
    const tokenHash = sha256Hex(token);
    const row = findSessionUserStmt.get(tokenHash);
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      deleteSessionStmt.run(tokenHash);
      return null;
    }
    return publicUser(row);
  }

  function logout(token) {
    if (!token || typeof token !== 'string') return;
    deleteSessionStmt.run(sha256Hex(token));
  }

  return {
    register,
    login,
    getUserByToken,
    logout,
  };
}
