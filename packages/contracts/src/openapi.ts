import { z } from 'zod';
import {
  acceptInviteSchema,
  agentContractSchema,
  autonomySettingsSchema,
  createMissionSchema,
  createOrganizationSchema,
  createProjectSchema,
  createProposalSchema,
  createSearchSchema,
  decideApprovalSchema,
  decideProposalSchema,
  inviteSchema,
  killSwitchSchema,
  loginSchema,
  mfaConfirmSchema,
  missionPlanSchema,
  missionSchema,
  modelTestRunSchema,
  organizationSchema,
  registerSchema,
  replayMissionSchema,
  searchRecordSchema,
  setMissionPrioritySchema,
  upsertBudgetSchema,
  userSchema,
  workflowTemplateSchema,
} from './index.js';

/**
 * OpenAPI 3.1 document generated from the Zod contracts (zod v4 native
 * z.toJSONSchema). Only implemented endpoints are listed (Phase 2
 * foundation + Phase 3 NEXUS); later phases add their paths when
 * implemented (RADAR_API.md §8: unimplemented endpoints must not pretend
 * to exist).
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
        'RADAR — SEE EVERYTHING THAT MATTERS. Phase 2 Foundation + Phase 3 NEXUS (agents, missions lifecycle, model router, budgets, approvals, controlled learning) + Core Engine (formal mission state machine, workflow templates, checkpoint/resume/replay, per-step retry with dead-letter, parallel steps, conditional branching, mission priority, router cost modes ZERO_COST/EMERGENCY/AUTONOMOUS_BUDGET with paid budget default 0). Search execution arrives with provider adapters in a later stage and is not implemented yet.',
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
          summary: 'Create a mission: deterministic rule-based plan is built immediately (provenance rule_based, or model-enriched when the router is configured); status draft until the plan is approved and the mission is started',
          parameters: [...orgHeader, ...idem],
          requestBody: json(createMissionSchema),
          responses: { '201': json(missionSchema) },
        },
      },
      '/missions/{id}': {
        get: { summary: 'Mission details incl. plan, tasks, agent runs and report', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Mission + tasks + report' } } },
      },
      '/missions/{id}/approve-plan': {
        post: {
          summary: 'Approve the mission plan/budget (draft -> planned)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': json(missionSchema) },
        },
      },
      '/missions/{id}/start': {
        post: {
          summary: 'Start a planned mission (enqueues mission.run on the worker queue; blocked by kill switch / autonomy level 0)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': json(missionSchema), '409': { description: 'kill_switch_active / invalid status' } },
        },
      },
      '/missions/{id}/cancel': {
        post: { summary: 'Cancel a mission (cooperative, works during a run)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(missionSchema) } },
      },
      '/missions/{id}/pause': {
        post: { summary: 'Pause a mission (Core Engine): the engine does not touch a paused mission; illegal transitions return 409', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(missionSchema), '409': { description: 'Illegal state transition' } } },
      },
      '/missions/{id}/resume': {
        post: { summary: 'Resume a paused mission (Core Engine): creates a mission_run of kind resume and enqueues execution with the mission priority', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(missionSchema), '409': { description: 'Illegal state transition / kill switch' } } },
      },
      '/missions/{id}/replay': {
        post: {
          summary: 'Execution replay from a checkpoint step (Core Engine): steps before the checkpoint keep outputs and never re-run; a new mission_run of kind replay records the reason',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: json(replayMissionSchema),
          responses: { '200': json(missionSchema), '409': { description: 'Mission status does not allow replay' } },
        },
      },
      '/missions/{id}/priority': {
        patch: {
          summary: 'Set mission queue priority 1 (highest) .. 1000 (Core Engine); queued jobs are re-prioritized',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: json(setMissionPrioritySchema),
          responses: { '200': json(missionSchema) },
        },
      },
      '/templates': {
        get: { summary: 'Workflow templates (Core Engine): versioned step definitions; missions pin key + version', parameters: orgHeader, responses: { '200': json(z.object({ items: z.array(workflowTemplateSchema) })) } },
      },
      '/templates/{key}': {
        get: { summary: 'One workflow template (latest active version)', parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(workflowTemplateSchema) } },
      },
      '/engine/metrics': {
        get: { summary: 'Core Engine metrics computed from the database: missions by status, failed/dead-letter steps and jobs, mission runs by kind, average completed mission duration', parameters: orgHeader, responses: { '200': { description: 'Engine metrics' } } },
      },
      '/missions/{id}/events': {
        get: {
          summary: 'SSE stream of mission progress (mission.status, task.*, cost.updated, approval.required, report.ready); Last-Event-ID resume, state resync via GET /missions/{id}',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'text/event-stream' } },
        },
      },
      '/missions/{id}/report': {
        get: { summary: 'Mission report with per-step statuses, blocked reasons and critique (RADAR_API.md §3)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Report or 404 while not generated' } } },
      },
      '/agents': {
        get: { summary: 'NEXUS agent registry: versioned contracts with honest runtime statuses', responses: { '200': json(z.object({ items: z.array(agentContractSchema), plan_example: missionPlanSchema.optional() })) } },
      },
      '/agents/{id}/runs': {
        get: { summary: 'Agent run history for the organization (metadata only, no private content)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Run list' } } },
      },
      '/models': {
        get: { summary: 'Model catalog from configured providers (dynamic, cached; empty with an explicit status when unconfigured)', responses: { '200': { description: 'Catalog + provider configuration status' } } },
      },
      '/model-arena': {
        get: { summary: 'Model Arena: routing strategy, provider status, benchmark note (benchmarks are not fabricated)', responses: { '200': { description: 'Arena status' } } },
      },
      '/model-arena/test-run': {
        post: {
          summary: 'Run one routing test request through the model router (only when a provider is configured; otherwise provider_not_configured)',
          requestBody: json(modelTestRunSchema),
          responses: { '200': { description: 'Router result with stage and selection reason' }, '400': { description: 'provider_not_configured' }, '402': { description: 'budget_exceeded' } },
        },
      },
      '/approvals': {
        get: { summary: 'Approval queue for the organization', responses: { '200': { description: 'Approval list' } } },
      },
      '/approvals/{id}/decide': {
        post: {
          summary: 'Decide an approval (owner/admin). An unapproved step never executes; rejection skips the step, nothing is sent.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: json(decideApprovalSchema),
          responses: { '200': { description: 'Updated approval' } },
        },
      },
      '/usage': {
        get: { summary: 'Usage: model-call ledger totals, budgets and mission costs for the current period', responses: { '200': { description: 'Usage summary' } } },
      },
      '/usage/budgets': {
        get: { summary: 'List budgets', responses: { '200': { description: 'Budget list' } } },
        put: {
          summary: 'Create or update a budget (admin). Agents can never raise a budget; this endpoint is user-only.',
          requestBody: json(upsertBudgetSchema),
          responses: { '200': { description: 'Budget' } },
        },
      },
      '/security/autonomy': {
        get: { summary: 'Organization autonomy level (0-5) and kill switch state', responses: { '200': { description: 'Autonomy settings' } } },
        put: { summary: 'Set the autonomy level (admin). External actions require approval at every level.', requestBody: json(autonomySettingsSchema), responses: { '200': { description: 'Autonomy settings' } } },
      },
      '/security/kill-switch': {
        post: {
          summary: 'Global emergency stop for agent execution in the organization (owner). Pauses running missions.',
          requestBody: json(killSwitchSchema),
          responses: { '200': { description: 'Kill switch state' } },
        },
      },
      '/learning/proposals': {
        get: { summary: 'Controlled-learning proposals (experiments) for the organization', responses: { '200': { description: 'Proposal list' } } },
        post: {
          summary: 'Propose a planning-strategy change (LEARNING). A proposal changes nothing until approved; config is limited to the planning strategy schema.',
          requestBody: json(createProposalSchema),
          responses: { '201': { description: 'Proposal created with status proposed' } },
        },
      },
      '/learning/proposals/{id}/decide': {
        post: {
          summary: 'Approve/reject a proposal (admin). Approval applies it as a new planning strategy version.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: json(decideProposalSchema),
          responses: { '200': { description: 'Updated proposal' } },
        },
      },
      '/learning/strategies': {
        get: { summary: 'Planning strategy versions for the organization (active/superseded/rolled_back)', responses: { '200': { description: 'Strategy versions' } } },
      },
      '/learning/strategies/rollback': {
        post: { summary: 'Roll back to the previous planning strategy version (admin)', responses: { '200': { description: 'Active strategy after rollback' } } },
      },
    },
  };
}
