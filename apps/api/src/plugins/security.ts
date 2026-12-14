import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { err } from "@radar/domain";
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CSRF_COOKIE, SESSION_COOKIE } from '../auth.js';
import type { Env } from '../config.js';

/**
 * Security surface (SECURITY.md §4): CSP and hardening headers, CSRF
 * double-submit for cookie-authenticated mutations, and a simple in-process
 * rate limiter (per IP + route class). Edge rate limiting (Cloudflare) is
 * an additional layer in production, not a replacement.
 */
export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('X-Frame-Options', 'DENY');
    return payload;
  });
}

export function csrfTokenFor(sessionRaw: string, secret: string): string {
  return createHmac('sha256', secret).update(sessionRaw).digest('base64url');
}

export function issueCsrfCookie(req: FastifyRequest, reply: FastifyReply, env: Env): void {
  const sessionRaw = req.cookies[SESSION_COOKIE];
  if (!sessionRaw) return;
  reply.setCookie(CSRF_COOKIE, csrfTokenFor(sessionRaw, env.CSRF_SECRET), {
    httpOnly: false, // double-submit: the web app reads it and echoes it in a header
    secure: env.COOKIE_SECURE,
    sameSite: 'lax',
    path: '/',
  });
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CSRF_EXEMPT = new Set(['/v1/auth/register', '/v1/auth/login', '/v1/organizations/invites/accept']);

export function registerCsrf(app: FastifyInstance, env: Env): void {
  app.addHook('preHandler', async (req) => {
    if (!MUTATING.has(req.method)) return;
    if (CSRF_EXEMPT.has(req.url.split('?')[0]!)) return;
    if (!req.cookies[SESSION_COOKIE]) return; // unauthenticated: auth layer will reject
    const header = req.headers['x-csrf-token'];
    const cookie = req.cookies[CSRF_COOKIE];
    if (typeof header !== 'string' || !cookie) throw err.forbidden('CSRF token missing');
    const expected = csrfTokenFor(req.cookies[SESSION_COOKIE]!, env.CSRF_SECRET);
    const a = Buffer.from(header);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b) || cookie !== expected) {
      throw err.forbidden('CSRF token invalid');
    }
  });
}

interface Bucket {
  count: number;
  resetAt: number;
}

export function registerRateLimit(
  app: FastifyInstance,
  opts: { windowMs?: number; authMax?: number; generalMax?: number } = {},
): void {
  const windowMs = opts.windowMs ?? 60_000;
  const authMax = opts.authMax ?? 20;
  const generalMax = opts.generalMax ?? 300;
  const buckets = new Map<string, Bucket>();
  app.addHook('preHandler', async (req) => {
    const path = req.url.split('?')[0]!;
    const isAuth = path.startsWith('/v1/auth/');
    const key = `${req.ip}:${isAuth ? 'auth' : 'gen'}`;
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt < now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > (isAuth ? authMax : generalMax)) throw err.rateLimited();
  });
}

export function newRequestId(): string {
  return randomBytes(16).toString('hex');
}
