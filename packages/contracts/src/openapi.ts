import { z } from 'zod';
import {
  acceptInviteSchema,
  createMissionSchema,
  createOrganizationSchema,
  createProjectSchema,
  createSearchSchema,
  inviteSchema,
  loginSchema,
  mfaConfirmSchema,
  missionSchema,
  organizationSchema,
  registerSchema,
  searchRecordSchema,
  userSchema,
} from './index.js';

/**
 * OpenAPI 3.1 document generated from the Zod contracts (zod v4 native
 * z.toJSONSchema). Only Phase 2 endpoints are listed; later phases add
 * their paths when implemented (RADAR_API.md §8: unimplemented endpoints
 * must not pretend to exist).
 */
export function buildOpenApiSpec(): Record<string, unknown> {
  const js = (schema: z.ZodType) => z.toJSONSchema(schema, { unrepresentable: 'any' });
  const json = (schema: z.ZodType) => ({
    content: { 'application/json': { schema: js(schema) } },
  });
  const idem = [
    {
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      schema: { type: 'string', maxLength: 128 },
      description: 'Required for mission creation (RADAR_API.md §2).',
    },
  ];
  const orgHeader = [
    {
      name: 'X-Organization-Id',
      in: 'header',
      required: false,
      schema: { type: 'string', format: 'uuid' },
      description: 'Selects the active organization; membership is verified server-side.',
    },
  ];
  return {
    openapi: '3.1.0',
    info: {
      title: 'RADAR API',
      version: '0.1.0',
      description:
        'RADAR — SEE EVERYTHING THAT MATTERS. Phase 2 Foundation surface only; search execution (Phase 4) and NEXUS (Phase 3) are not implemented yet.',
    },
    servers: [{ url: '/v1' }],
    paths: {
      '/health': { get: { summary: 'Service health (DB connectivity)', responses: { '200': { description: 'OK' } } } },
      '/status/providers': {
        get: { summary: 'Provider/connector registry status for RADAR HOME', parameters: orgHeader, responses: { '200': { description: 'Registry list' } } },
      },
      '/auth/register': {
        post: { summary: 'Register a user and a personal organization', requestBody: json(registerSchema), responses: { '201': json(userSchema) } },
      },
      '/auth/login': {
        post: { summary: 'Login (session cookie; MFA code when enabled)', requestBody: json(loginSchema), responses: { '200': { description: 'Session created' } } },
      },
      '/auth/logout': { post: { summary: 'Logout (revokes the current session)', responses: { '204': { description: 'Logged out' } } } },
      '/users/me': { get: { summary: 'Current user', responses: { '200': json(userSchema) } } },
      '/organizations': {
        get: { summary: 'Organizations of the current user', responses: { '200': { description: 'List' } } },
        post: { summary: 'Create an organization', requestBody: json(createOrganizationSchema), responses: { '201': json(organizationSchema) } },
      },
      '/organizations/{id}/invites': {
        post: { summary: 'Invite a member (one-time token)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json(inviteSchema), responses: { '201': { description: 'Invite created' } } },
      },
      '/organizations/invites/accept': {
        post: { summary: 'Accept an invitation', requestBody: json(acceptInviteSchema), responses: { '200': { description: 'Membership created' } } },
      },
      '/security/mfa/enroll': { post: { summary: 'Start TOTP enrollment (returns secret + otpauth URI once)', responses: { '200': { description: 'Enrollment data' } } } },
      '/security/mfa/confirm': {
        post: { summary: 'Confirm TOTP enrollment; returns one-time recovery codes', requestBody: json(mfaConfirmSchema), responses: { '200': { description: 'Recovery codes (shown once)' } } },
      },
      '/security/mfa/disable': { post: { summary: 'Disable MFA (requires a current TOTP code)', requestBody: json(mfaConfirmSchema), responses: { '200': { description: 'Disabled' } } } },
      '/security/sessions': {
        get: { summary: 'List own sessions/devices', responses: { '200': { description: 'List' } } },
      },
      '/security/sessions/{id}': {
        delete: { summary: 'Revoke a session', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '204': { description: 'Revoked' } } },
      },
      '/projects': {
        get: { summary: 'List projects', parameters: orgHeader, responses: { '200': { description: 'List' } } },
        post: { summary: 'Create a project', parameters: orgHeader, requestBody: json(createProjectSchema), responses: { '201': { description: 'Project created' } } },
      },
      '/searches': {
        get: { summary: 'List recorded searches', parameters: orgHeader, responses: { '200': { description: 'List' } } },
        post: {
          summary: 'Record a search query (Phase 2: record only — multi-source search executes in Phase 4)',
          parameters: orgHeader,
          requestBody: json(createSearchSchema),
          responses: { '201': json(searchRecordSchema) },
        },
      },
      '/searches/{id}': {
        get: { summary: 'Get a recorded search', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(searchRecordSchema) } },
      },
      '/missions': {
        get: { summary: 'List missions', parameters: orgHeader, responses: { '200': { description: 'List' } } },
        post: {
          summary: 'Create a mission (Phase 2 skeleton: status draft; NEXUS planning/execution is Phase 3)',
          parameters: [...orgHeader, ...idem],
          requestBody: json(createMissionSchema),
          responses: { '201': json(missionSchema) },
        },
      },
      '/missions/{id}': {
        get: { summary: 'Mission details incl. tasks', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Mission + tasks' } } },
      },
      '/missions/{id}/cancel': {
        post: { summary: 'Cancel a mission (cooperative)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(missionSchema) } },
      },
    },
  };
}
