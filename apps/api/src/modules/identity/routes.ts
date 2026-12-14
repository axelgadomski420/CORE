import {
  acceptInviteSchema,
  createOrganizationSchema,
  inviteSchema,
  loginSchema,
  mfaConfirmSchema,
  registerSchema,
} from '@radar/contracts';
import {
  checkPasswordPolicy,
  decryptSecret,
  encryptSecret,
  err,
  generateRecoveryCodes,
  generateSessionToken,
  generateTotpSecret,
  hashPassword,
  hashToken,
  recoveryCodeHash,
  totpUri,
  verifyPassword,
  verifyTotp,
} from '@radar/domain';
import type { FastifyInstance } from 'fastify';
import { hashIp, writeAudit } from '../../audit.js';
import { clearSessionCookie, requireAuth, resolveOrganization, setSessionCookie } from '../../auth.js';
import type { Env } from '../../config.js';
import { withTransaction, type Db } from '../../db/pool.js';
import { issueCsrfCookie } from '../../plugins/security.js';

async function createSession(
  db: Db,
  userId: string,
  req: { headers: Record<string, unknown> },
  ttlDays: number,
): Promise<string> {
  const { raw, hash } = generateSessionToken();
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : 'unknown';
  const device = await db.query<{ id: string }>(
    `INSERT INTO devices (user_id, name, platform, user_agent_hash)
     VALUES ($1, $2, 'web', $3) RETURNING id`,
    [userId, ua.slice(0, 120), hashToken(ua)],
  );
  await db.query(
    `INSERT INTO sessions (user_id, token_hash, device_id, expires_at)
     VALUES ($1, $2, $3, now() + ($4 || ' days')::interval)`,
    [userId, hash, device.rows[0]!.id, String(ttlDays)],
  );
  return raw;
}

async function userDto(db: Db, userId: string) {
  const rows = await db.query(
    `SELECT id, email, display_name, locale, theme, mfa_enabled, created_at FROM users WHERE id = $1`,
    [userId],
  );
  const u = rows.rows[0];
  if (!u) throw err.notFound('User not found');
  return {
    id: u.id,
    email: u.email,
    display_name: u.display_name,
    locale: u.locale,
    theme: u.theme,
    mfa_enabled: u.mfa_enabled,
    created_at: (u.created_at as Date).toISOString(),
  };
}

export function registerIdentityRoutes(app: FastifyInstance, db: Db, env: Env): void {
  app.post('/v1/auth/register', async (req, reply) => {
    const body = registerSchema.parse(req.body);
    const policy = checkPasswordPolicy(body.password);
    if (!policy.ok) throw err.validation('Password does not meet policy', { errors: policy.errors });
    const passwordHash = await hashPassword(body.password);
    const userId = await withTransaction(db, async (client) => {
      const existing = await client.query('SELECT id FROM users WHERE email = $1', [body.email.toLowerCase()]);
      if (existing.rows[0]) throw err.conflict('An account with this email already exists');
      const user = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, display_name, locale)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [body.email.toLowerCase(), passwordHash, body.display_name, body.locale ?? 'pl'],
      );
      const org = await client.query<{ id: string }>(
        `INSERT INTO organizations (name, type) VALUES ($1, 'personal') RETURNING id`,
        [body.display_name],
      );
      await client.query(
        `INSERT INTO memberships (organization_id, user_id, role_id)
         SELECT $1, $2, id FROM roles WHERE name = 'owner'`,
        [org.rows[0]!.id, user.rows[0]!.id],
      );
      await writeAudit(client, {
        organizationId: org.rows[0]!.id,
        userId: user.rows[0]!.id,
        action: 'auth.register',
        entityType: 'user',
        entityId: user.rows[0]!.id,
        ipHash: hashIp(req.ip, env.SESSION_SECRET),
      });
      return user.rows[0]!.id;
    });
    const raw = await createSession(db, userId, req, env.SESSION_TTL_DAYS);
    setSessionCookie(reply, raw, env.COOKIE_SECURE, env.SESSION_TTL_DAYS);
    reply.status(201);
    return userDto(db, userId);
  });

  app.post('/v1/auth/login', async (req, reply) => {
    const body = loginSchema.parse(req.body);
    const rows = await db.query<{
      id: string;
      password_hash: string;
      mfa_enabled: boolean;
    }>('SELECT id, password_hash, mfa_enabled FROM users WHERE email = $1 AND deleted_at IS NULL', [
      body.email.toLowerCase(),
    ]);
    const user = rows.rows[0];
    // Anti-enumeration: same error for unknown email and wrong password.
    if (!user || !(await verifyPassword(body.password, user.password_hash))) {
      await writeAudit(db, {
        action: 'auth.login_failed',
        entityType: 'user',
        metadata: { email_domain: body.email.split('@')[1] ?? '' },
        ipHash: hashIp(req.ip, env.SESSION_SECRET),
      });
      throw err.unauthorized('Invalid email or password');
    }
    if (user.mfa_enabled) {
      let ok = false;
      if (body.totp_code) {
        const cred = await db.query<{ secret_ciphertext: string }>(
          'SELECT secret_ciphertext FROM mfa_credentials WHERE user_id = $1 AND confirmed_at IS NOT NULL',
          [user.id],
        );
        if (cred.rows[0]) {
          const secret = decryptSecret(cred.rows[0].secret_ciphertext, env.ENCRYPTION_KEY_HEX);
          ok = verifyTotp(secret, body.totp_code, Date.now());
        }
      } else if (body.recovery_code) {
        const hash = recoveryCodeHash(body.recovery_code);
        const consumed = await db.query(
          `UPDATE recovery_codes SET used_at = now()
            WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id`,
          [user.id, hash],
        );
        ok = (consumed.rowCount ?? 0) > 0;
      }
      if (!ok) throw err.unauthorized('MFA code required or invalid');
    }
    const raw = await createSession(db, user.id, req, env.SESSION_TTL_DAYS);
    setSessionCookie(reply, raw, env.COOKIE_SECURE, env.SESSION_TTL_DAYS);
    await writeAudit(db, {
      userId: user.id,
      action: 'auth.login',
      entityType: 'user',
      entityId: user.id,
      ipHash: hashIp(req.ip, env.SESSION_SECRET),
    });
    return userDto(db, user.id);
  });

  app.post('/v1/auth/logout', { preHandler: requireAuth(db) }, async (req, reply) => {
    await db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [req.auth!.sessionId]);
    await writeAudit(db, { userId: req.auth!.userId, action: 'auth.logout', entityType: 'user', entityId: req.auth!.userId });
    clearSessionCookie(reply);
    reply.status(204);
    return null;
  });

  app.get('/v1/users/me', { preHandler: requireAuth(db) }, async (req, reply) => {
    issueCsrfCookie(req, reply, env);
    return userDto(db, req.auth!.userId);
  });

  /**
   * Own activity history (Stage 7 "Historia"): the caller's rows from the
   * append-only audit log. Audit metadata is secret-free by construction
   * (see audit.ts), and only the caller's own entries are returned.
   */
  app.get('/v1/users/me/activity', { preHandler: requireAuth(db) }, async (req) => {
    const q = req.query as { limit?: string };
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50) || 50));
    const rows = await db.query(
      `SELECT id, organization_id, actor_type, action, entity_type, entity_id, metadata, created_at
         FROM audit_logs WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [req.auth!.userId, limit],
    );
    return {
      items: rows.rows.map((r) => ({
        id: r.id as string,
        organization_id: r.organization_id as string | null,
        actor_type: r.actor_type as string,
        action: r.action as string,
        entity_type: r.entity_type as string,
        entity_id: r.entity_id as string | null,
        metadata: r.metadata as Record<string, unknown>,
        created_at: (r.created_at as Date).toISOString(),
      })),
    };
  });

  // ---------- Organizations ----------
  app.get('/v1/organizations', { preHandler: requireAuth(db) }, async (req) => {
    const rows = await db.query(
      `SELECT o.id, o.name, o.type, r.name AS role, o.created_at
         FROM organizations o
         JOIN memberships m ON m.organization_id = o.id AND m.user_id = $1 AND m.status = 'active'
         JOIN roles r ON r.id = m.role_id
        WHERE o.deleted_at IS NULL
        ORDER BY o.created_at ASC`,
      [req.auth!.userId],
    );
    return {
      items: rows.rows.map((o) => ({
        id: o.id,
        name: o.name,
        type: o.type,
        role: o.role,
        created_at: (o.created_at as Date).toISOString(),
      })),
    };
  });

  app.post('/v1/organizations', { preHandler: requireAuth(db) }, async (req, reply) => {
    const body = createOrganizationSchema.parse(req.body);
    const org = await withTransaction(db, async (client) => {
      const created = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO organizations (name, type) VALUES ($1, $2) RETURNING id, created_at`,
        [body.name, body.type],
      );
      await client.query(
        `INSERT INTO memberships (organization_id, user_id, role_id)
         SELECT $1, $2, id FROM roles WHERE name = 'owner'`,
        [created.rows[0]!.id, req.auth!.userId],
      );
      await writeAudit(client, {
        organizationId: created.rows[0]!.id,
        userId: req.auth!.userId,
        action: 'organization.create',
        entityType: 'organization',
        entityId: created.rows[0]!.id,
      });
      return created.rows[0]!;
    });
    reply.status(201);
    return { id: org.id, name: body.name, type: body.type, role: 'owner', created_at: org.created_at.toISOString() };
  });

  app.post('/v1/organizations/:id/invites', { preHandler: requireAuth(db) }, async (req, reply) => {
    const { id } = req.params as { id: string };
    req.headers['x-organization-id'] = id;
    await resolveOrganization(db, req, 'admin');
    const body = inviteSchema.parse(req.body);
    const { raw, hash } = generateSessionToken();
    const invite = await withTransaction(db, async (client) => {
      const created = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO organization_invites (organization_id, email, role_id, token_hash, expires_at, created_by)
         SELECT $1, $2, id, $3, now() + interval '7 days', $4 FROM roles WHERE name = $5
         RETURNING id, expires_at`,
        [id, body.email.toLowerCase(), hash, req.auth!.userId, body.role],
      );
      await writeAudit(client, {
        organizationId: id,
        userId: req.auth!.userId,
        action: 'organization.invite',
        entityType: 'organization_invite',
        entityId: created.rows[0]!.id,
        metadata: { role: body.role },
      });
      return created.rows[0]!;
    });
    reply.status(201);
    // The raw token is returned once, to be delivered to the invitee out of band
    // (email sending is not configured in Phase 2; no fake "email sent" claim).
    return {
      id: invite.id,
      email: body.email.toLowerCase(),
      role: body.role,
      expires_at: invite.expires_at.toISOString(),
      invite_token: raw,
      delivery: 'manual',
      notice: 'Email delivery is not configured in Phase 2; share this one-time token with the invitee.',
    };
  });

  app.post('/v1/organizations/invites/accept', { preHandler: requireAuth(db) }, async (req) => {
    const body = acceptInviteSchema.parse(req.body);
    const result = await withTransaction(db, async (client) => {
      const invite = await client.query<{
        id: string;
        organization_id: string;
        role_id: string;
        email: string;
        expires_at: Date;
        accepted_at: Date | null;
      }>(
        'SELECT id, organization_id, role_id, email, expires_at, accepted_at FROM organization_invites WHERE token_hash = $1',
        [hashToken(body.token)],
      );
      const row = invite.rows[0];
      if (!row || row.accepted_at || row.expires_at.getTime() < Date.now()) {
        throw err.validation('Invite token is invalid, expired, or already used');
      }
      const me = await client.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [req.auth!.userId]);
      if (me.rows[0]!.email.toLowerCase() !== row.email.toLowerCase()) {
        throw err.forbidden('Invite was issued for a different email address');
      }
      await client.query('UPDATE organization_invites SET accepted_at = now() WHERE id = $1', [row.id]);
      await client.query(
        `INSERT INTO memberships (organization_id, user_id, role_id) VALUES ($1, $2, $3)
         ON CONFLICT (organization_id, user_id) DO NOTHING`,
        [row.organization_id, req.auth!.userId, row.role_id],
      );
      await writeAudit(client, {
        organizationId: row.organization_id,
        userId: req.auth!.userId,
        action: 'organization.invite_accept',
        entityType: 'organization',
        entityId: row.organization_id,
      });
      return { organization_id: row.organization_id };
    });
    return result;
  });

  // ---------- MFA ----------
  app.post('/v1/security/mfa/enroll', { preHandler: requireAuth(db) }, async (req) => {
    const secret = generateTotpSecret();
    await db.query(
      `INSERT INTO mfa_credentials (user_id, secret_ciphertext, confirmed_at)
       VALUES ($1, $2, NULL)
       ON CONFLICT (user_id) DO UPDATE SET secret_ciphertext = EXCLUDED.secret_ciphertext, confirmed_at = NULL`,
      [req.auth!.userId, encryptSecret(secret, env.ENCRYPTION_KEY_HEX)],
    );
    await writeAudit(db, { userId: req.auth!.userId, action: 'security.mfa_enroll', entityType: 'user', entityId: req.auth!.userId });
    return { secret, otpauth_uri: totpUri(secret, req.auth!.email) };
  });

  app.post('/v1/security/mfa/confirm', { preHandler: requireAuth(db) }, async (req) => {
    const body = mfaConfirmSchema.parse(req.body);
    const cred = await db.query<{ secret_ciphertext: string }>(
      'SELECT secret_ciphertext FROM mfa_credentials WHERE user_id = $1',
      [req.auth!.userId],
    );
    if (!cred.rows[0]) throw err.validation('MFA enrollment not started');
    const secret = decryptSecret(cred.rows[0].secret_ciphertext, env.ENCRYPTION_KEY_HEX);
    if (!verifyTotp(secret, body.code, Date.now())) throw err.validation('Invalid TOTP code');
    const codes = generateRecoveryCodes(10);
    await withTransaction(db, async (client) => {
      await client.query('UPDATE mfa_credentials SET confirmed_at = now() WHERE user_id = $1', [req.auth!.userId]);
      await client.query('UPDATE users SET mfa_enabled = true WHERE id = $1', [req.auth!.userId]);
      await client.query('DELETE FROM recovery_codes WHERE user_id = $1', [req.auth!.userId]);
      for (const hash of codes.hashes) {
        await client.query('INSERT INTO recovery_codes (user_id, code_hash) VALUES ($1, $2)', [req.auth!.userId, hash]);
      }
      await writeAudit(client, { userId: req.auth!.userId, action: 'security.mfa_confirm', entityType: 'user', entityId: req.auth!.userId });
    });
    // Plain recovery codes are shown exactly once (SECURITY.md §2).
    return { mfa_enabled: true, recovery_codes: codes.plain };
  });

  app.post('/v1/security/mfa/disable', { preHandler: requireAuth(db) }, async (req) => {
    const body = mfaConfirmSchema.parse(req.body);
    const cred = await db.query<{ secret_ciphertext: string }>(
      'SELECT secret_ciphertext FROM mfa_credentials WHERE user_id = $1 AND confirmed_at IS NOT NULL',
      [req.auth!.userId],
    );
    if (!cred.rows[0]) throw err.validation('MFA is not enabled');
    const secret = decryptSecret(cred.rows[0].secret_ciphertext, env.ENCRYPTION_KEY_HEX);
    if (!verifyTotp(secret, body.code, Date.now())) throw err.validation('Invalid TOTP code');
    await withTransaction(db, async (client) => {
      await client.query('DELETE FROM mfa_credentials WHERE user_id = $1', [req.auth!.userId]);
      await client.query('DELETE FROM recovery_codes WHERE user_id = $1', [req.auth!.userId]);
      await client.query('UPDATE users SET mfa_enabled = false WHERE id = $1', [req.auth!.userId]);
      await writeAudit(client, { userId: req.auth!.userId, action: 'security.mfa_disable', entityType: 'user', entityId: req.auth!.userId });
    });
    return { mfa_enabled: false };
  });

  // ---------- Sessions ----------
  app.get('/v1/security/sessions', { preHandler: requireAuth(db) }, async (req) => {
    const rows = await db.query(
      `SELECT s.id, s.created_at, s.last_seen_at, s.expires_at, s.revoked_at, d.name AS device_name, d.platform
         FROM sessions s LEFT JOIN devices d ON d.id = s.device_id
        WHERE s.user_id = $1 ORDER BY s.created_at DESC LIMIT 50`,
      [req.auth!.userId],
    );
    return {
      items: rows.rows.map((s) => ({
        id: s.id,
        current: s.id === req.auth!.sessionId,
        device_name: s.device_name,
        platform: s.platform,
        created_at: (s.created_at as Date).toISOString(),
        last_seen_at: (s.last_seen_at as Date).toISOString(),
        expires_at: (s.expires_at as Date).toISOString(),
        revoked: s.revoked_at !== null,
      })),
    };
  });

  app.delete('/v1/security/sessions/:id', { preHandler: requireAuth(db) }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await db.query(
      'UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
      [id, req.auth!.userId],
    );
    if ((result.rowCount ?? 0) === 0) throw err.notFound('Session not found');
    await writeAudit(db, { userId: req.auth!.userId, action: 'security.session_revoke', entityType: 'session', entityId: id });
    reply.status(204);
    return null;
  });
}
