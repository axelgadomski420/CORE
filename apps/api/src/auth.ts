import { err, hashToken, roleAtLeast, type Role } from '@radar/domain';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from './db/pool.js';

export const SESSION_COOKIE = 'radar_session';
export const CSRF_COOKIE = 'radar_csrf';

export interface AuthContext {
  userId: string;
  sessionId: string;
  email: string;
  mfaEnabled: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
    organization?: { id: string; role: Role };
  }
}

/** Resolve the session cookie to a user. Sessions store only token hashes. */
export async function authenticate(db: Db, req: FastifyRequest): Promise<AuthContext> {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) throw err.unauthorized();
  const rows = await db.query<{
    session_id: string;
    user_id: string;
    email: string;
    mfa_enabled: boolean;
    expires_at: Date;
    revoked_at: Date | null;
  }>(
    `SELECT s.id AS session_id, s.user_id, u.email, u.mfa_enabled, s.expires_at, s.revoked_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND u.deleted_at IS NULL`,
    [hashToken(raw)],
  );
  const row = rows.rows[0];
  if (!row || row.revoked_at || row.expires_at.getTime() < Date.now()) throw err.unauthorized();
  await db.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [row.session_id]);
  return { userId: row.user_id, sessionId: row.session_id, email: row.email, mfaEnabled: row.mfa_enabled };
}

export function requireAuth(db: Db) {
  return async (req: FastifyRequest): Promise<void> => {
    req.auth = await authenticate(db, req);
  };
}

/**
 * Tenant resolution: organization comes from the X-Organization-Id header
 * (or the user's first membership), NEVER from the request body, and
 * membership is always verified server-side (RADAR_API.md §1).
 */
export async function resolveOrganization(
  db: Db,
  req: FastifyRequest,
  requiredRole: Role = 'viewer',
): Promise<{ id: string; role: Role }> {
  if (!req.auth) throw err.unauthorized();
  const headerOrg = req.headers['x-organization-id'];
  let orgId: string | undefined = typeof headerOrg === 'string' ? headerOrg : undefined;
  if (!orgId) {
    const first = await db.query<{ organization_id: string }>(
      `SELECT organization_id FROM memberships WHERE user_id = $1 AND status = 'active'
        ORDER BY created_at ASC LIMIT 1`,
      [req.auth.userId],
    );
    orgId = first.rows[0]?.organization_id;
    if (!orgId) throw err.forbidden('User has no organization membership');
  }
  const rows = await db.query<{ role: string }>(
    `SELECT r.name AS role FROM memberships m JOIN roles r ON r.id = m.role_id
      WHERE m.organization_id = $1 AND m.user_id = $2 AND m.status = 'active'`,
    [orgId, req.auth.userId],
  );
  const role = rows.rows[0]?.role as Role | undefined;
  if (!role) throw err.notFound('Organization not found');
  if (!roleAtLeast(role, requiredRole)) throw err.forbidden();
  req.organization = { id: orgId, role };
  return req.organization;
}

export function setSessionCookie(reply: FastifyReply, rawToken: string, secure: boolean, ttlDays: number): void {
  reply.setCookie(SESSION_COOKIE, rawToken, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: ttlDays * 24 * 3600,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
  reply.clearCookie(CSRF_COOKIE, { path: '/' });
}
