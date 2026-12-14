import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { ApiError } from '@radar/domain';
import type { Env } from './config.js';
import type { Db } from './db/pool.js';
import { registerIdentityRoutes } from './modules/identity/routes.js';
import { registerIntelligenceRoutes } from './modules/intelligence/routes.js';
import { registerIntegrationRoutes } from './modules/integrations/routes.js';
import { registerApiKeyGuard } from './modules/integrations/service.js';
import { registerLearningRoutes } from './modules/learning/routes.js';
import { registerMissionRoutes } from './modules/missions/routes.js';
import { registerNexusRoutes } from './modules/nexus/routes.js';
import { registerProjectRoutes } from './modules/projects/routes.js';
import { registerPushRoutes } from './modules/push/routes.js';
import { registerSearchRoutes } from './modules/searches/routes.js';
import { registerSystemRoutes } from './modules/system/routes.js';
import { newRequestId, registerCsrf, registerRateLimit, registerSecurityHeaders } from './plugins/security.js';

export function buildApp(db: Db, env: Env, opts: { rateLimit?: { authMax: number; generalMax: number } } = {}): FastifyInstance {
  const app = Fastify({ logger: env.NODE_ENV !== 'test', trustProxy: false });
  void app.register(cookie);

  app.addHook('onRequest', async (req) => {
    (req as unknown as { requestId: string }).requestId = newRequestId();
  });

  registerSecurityHeaders(app);
  registerRateLimit(app, opts.rateLimit);
  registerCsrf(app, env);

  app.setErrorHandler((error, req, reply) => {
    const requestId = (req as unknown as { requestId?: string }).requestId ?? newRequestId();
    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: 'validation_error',
          message: 'Validation failed',
          details: { issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
          request_id: requestId,
        },
      });
    }
    if (error instanceof ApiError) {
      return reply.status(error.status).send({
        error: { code: error.code, message: error.message, details: error.details, request_id: requestId },
      });
    }
    req.log.error(error);
    return reply.status(500).send({
      error: { code: 'internal_error', message: 'Internal error', request_id: requestId },
    });
  });

  // CORS: single configured web origin, credentials for the session cookie.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && origin === env.WEB_ORIGIN) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Access-Control-Allow-Credentials', 'true');
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token, X-Organization-Id, Idempotency-Key');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return reply.status(204).send();
  });

  // Stage 8 fence: API-key requests are confined to /v1/integration/*
  // BEFORE any other module registers its routes (Fastify applies hooks
  // only to routes registered afterwards in the same context).
  registerApiKeyGuard(app);

  registerSystemRoutes(app, db, env);
  registerIdentityRoutes(app, db, env);
  registerProjectRoutes(app, db);
  registerSearchRoutes(app, db);
  registerMissionRoutes(app, db, env);
  registerNexusRoutes(app, db, env);
  registerLearningRoutes(app, db);
  registerIntelligenceRoutes(app, db, env);
  registerPushRoutes(app, db, env);
  registerIntegrationRoutes(app, db, env);

  return app;
}
