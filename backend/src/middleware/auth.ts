import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import pool from '../db/connection';
import { getSessionExpiryDate } from '../utils/security';

export interface AuthRequest extends Request {
  user?: {
    id: number;
    username: string;
    role: string;
  };
}

// JWT_SECRET must be set in environment - fail loudly if not configured
const JWT_SECRET = process.env.JWT_SECRET;
const PLACEHOLDER_SECRETS = [
  'change-this-to-a-random-secret-key-in-production',
  'generate-a-random-secret-key-here',
];

/**
 * Lot 28-J : secrets publiés, refusés au démarrage. Seule leur empreinte
 * SHA-256 est ici (le dépôt est public : jamais la valeur).
 *   - ac25d4bd… : secret en clair dans `ecosystem.config.js` au commit
 *     dd971e0 (2026-06-08), retiré par 2af4127 mais toujours dans l'historique.
 */
export const SECRETS_PUBLIES_SHA256 = ['ac25d4bdfd8ddcbb56ac881c32a51bdf17902994ef844e43c092e10a91ccc166'];

/** Vrai si ce secret a été publié (comparé par empreinte). */
export function secretPublie(secret: string, empreintes: readonly string[] = SECRETS_PUBLIES_SHA256): boolean {
  return empreintes.includes(crypto.createHash('sha256').update(secret).digest('hex'));
}
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required. Please set it in your .env file.');
}
if (JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters long.');
}
if (PLACEHOLDER_SECRETS.includes(JWT_SECRET)) {
  throw new Error('JWT_SECRET is still set to the default placeholder. Change it to a random secret before starting.');
}
if (secretPublie(JWT_SECRET)) {
  throw new Error(
    'JWT_SECRET a été publié dans l’historique git du dépôt (commit dd971e0) : n’importe qui peut fabriquer un jeton de connexion. ' +
      'Générez-en un nouveau (openssl rand -hex 48) avant de démarrer.'
  );
}

const JWT_EXPIRATION = process.env.JWT_EXPIRATION || '7d';

export { JWT_SECRET, JWT_EXPIRATION };

/**
 * Extract the JWT from the request: httpOnly `auth_token` cookie (primary) or
 * `Authorization: Bearer` header (fallback for native/transitional clients).
 * Cookies are parsed from the raw header to avoid a cookie-parser dependency.
 */
export const extractToken = (req: { headers: { cookie?: string; authorization?: string } }): string | null => {
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    const match = cookieHeader
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith('auth_token='));
    if (match) return decodeURIComponent(match.slice('auth_token='.length));
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.split(' ')[1];
  }
  return null;
};

/**
 * Middleware to verify JWT token and attach user to request
 */
export const authenticate = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const token = extractToken(req);

  if (!token) {
    res.status(401).json({
      success: false,
      error: 'Token d\'authentification manquant',
    });
    return;
  }


  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as {
      id: number;
      username: string;
      role: string;
      must_change_password?: boolean;
    };

    // Block all requests except the change-password endpoint itself when a
    // password change is required — otherwise the user is permanently locked out.
    // Match the exact method+path (not a loose suffix) so no future route ending
    // in `/change-password` can silently become an unintended bypass.
    const route = `${req.baseUrl}${req.path}`;
    const isChangePasswordRequest = req.method === 'PUT' && route === '/api/auth/change-password';
    // Se déconnecter reste permis : le jeton garde `must_change_password`
    // après le changement, et la déconnexion qui le suit répondait 403 — la
    // session restait active et le cookie n'était pas effacé.
    const isLogoutRequest = req.method === 'POST' && route === '/api/auth/logout';
    if (decoded.must_change_password && !isChangePasswordRequest && !isLogoutRequest) {
      res.status(403).json({
        success: false,
        error: 'Vous devez changer votre mot de passe avant de continuer.',
        must_change_password: true,
      });
      return;
    }

    // Fail closed: a valid JWT is not enough — an active, unrevoked,
    // unexpired session row must exist for this exact token, AND the owning
    // user must still be active (a deactivated employee is denied at once,
    // not after JWT expiry).
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const { rows } = await pool.query(
      `SELECT s.id, s.revoked_at, s.expires_at, s.is_active, u.actif AS user_actif
       FROM user_sessions s
       JOIN utilisateurs u ON u.id = s.utilisateur_id
       WHERE s.token_hash = $1`,
      [tokenHash]
    );

    if (rows.length === 0) {
      res.status(401).json({
        success: false,
        error: 'Session invalide, veuillez vous reconnecter',
      });
      return;
    }

    const session = rows[0];

    if (session.revoked_at || !session.is_active) {
      res.status(401).json({
        success: false,
        error: 'Session révoquée, veuillez vous reconnecter',
      });
      return;
    }

    if (session.user_actif === false) {
      res.status(401).json({
        success: false,
        error: 'Compte désactivé',
      });
      return;
    }

    if (new Date(session.expires_at) < new Date()) {
      res.status(401).json({
        success: false,
        error: 'Session expirée, veuillez vous reconnecter',
      });
      return;
    }

    req.user = decoded;
    next();
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      res.status(401).json({
        success: false,
        error: 'Session expirée, veuillez vous reconnecter',
      });
      return;
    }

    res.status(403).json({
      success: false,
      error: 'Token invalide',
    });
    return;
  }
};

/**
 * Middleware to check if user has required role
 */
export const authorize = (...roles: (string | string[])[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        success: false,
        error: 'Non authentifié',
      });
      return;
    }

    // Support both authorize('admin', 'manager') and authorize(['admin', 'manager']) usages.
    const normalizedRoles = roles.flatMap((role) => (Array.isArray(role) ? role : [role]));

    if (!normalizedRoles.includes(req.user.role)) {
      res.status(403).json({
        success: false,
        error: 'Permissions insuffisantes',
      });
      return;
    }

    next();
  };
};

/**
 * Generate JWT token for a user and create session
 */
export const generateToken = async (user: { id: number; username: string; role: string; must_change_password?: boolean }, req?: any): Promise<string> => {
  const token = jwt.sign(
    { id: user.id, username: user.username, role: user.role, must_change_password: user.must_change_password ?? false },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRATION } as jwt.SignOptions
  );

  // Store session for revocation support. Session TTL is derived from
  // JWT_EXPIRATION (same source as the JWT itself) so the two never desync.
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expiresAt = getSessionExpiryDate();

  // Session row is mandatory: authenticate() fails closed without it, so a
  // failed INSERT must fail the login rather than mint an unusable token.
  await pool.query(
    `INSERT INTO user_sessions (utilisateur_id, token_hash, expires_at, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5)`,
    [user.id, tokenHash, expiresAt, req?.ip, req?.headers?.['user-agent']]
  );

  return token;
};

/**
 * Revoke a session (logout)
 */
export const revokeSession = async (token: string): Promise<void> => {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  
  await pool.query(
    `UPDATE user_sessions 
     SET revoked_at = CURRENT_TIMESTAMP, is_active = false 
     WHERE token_hash = $1`,
    [tokenHash]
  );
};

/**
 * Revoke all sessions for a user. Optionally keep one token alive (the caller's
 * current session, e.g. after a self-service password change). `db` lets the
 * caller revoke inside its own transaction (lot 26-A2 : la révocation et sa
 * trace s'écrivent ensemble). Returns the number of sessions revoked.
 */
export const revokeAllUserSessions = async (
  userId: number,
  exceptToken?: string,
  db: { query: typeof pool.query } = pool
): Promise<number> => {
  if (exceptToken) {
    const keepHash = crypto.createHash('sha256').update(exceptToken).digest('hex');
    const { rowCount } = await db.query(
      `UPDATE user_sessions
       SET revoked_at = CURRENT_TIMESTAMP, is_active = false
       WHERE utilisateur_id = $1 AND is_active = true AND token_hash <> $2`,
      [userId, keepHash]
    );
    return rowCount ?? 0;
  }
  const { rowCount } = await db.query(
    `UPDATE user_sessions
     SET revoked_at = CURRENT_TIMESTAMP, is_active = false
     WHERE utilisateur_id = $1 AND is_active = true`,
    [userId]
  );
  return rowCount ?? 0;
};
