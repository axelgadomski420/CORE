import { z } from 'zod';
import {
  acceptInviteSchema,
  agentContractSchema,
  apiKeyCreatedSchema,
  apiKeySchema,
  createApiKeySchema,
  createIntegrationAppSchema,
  createWebhookSchema,
  integrationAppSchema,
  webhookCreatedSchema,
  webhookSchema,
  autonomySettingsSchema,
  createAttemptSchema,
  createFailureSchema,
  createHypothesisSchema,
  createMissionSchema,
  createOrganizationSchema,
  createProjectSchema,
  createProposalSchema,
  createRegressionCaseSchema,
  createSearchSchema,
  createWatchSchema,
  decideApprovalSchema,
  executeSearchSchema,
  decideHypothesisSchema,
  decideProposalSchema,
  failureProposalSchema,
  failureTransitionSchema,
  inviteSchema,
  killSwitchSchema,
  loginSchema,
  mfaConfirmSchema,
  missionFeedbackSchema,
  missionPlanSchema,
  missionSchema,
  benchmarkRunSchema,
  modelPolicyUpsertSchema,
  modelTestRunSchema,
  pushSubscriptionDtoSchema,
  pushSubscriptionSchema,
  pushUnsubscribeSchema,
  organizationSchema,
  registerSchema,
  replayMissionSchema,
  retryJustificationSchema,
  searchRecordSchema,
  setMissionPrioritySchema,
  upsertBudgetSchema,
  userSchema,
  watchSchema,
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
        'RADAR — SEE EVERYTHING THAT MATTERS. Phase 2 Foundation + Phase 3 NEXUS (agents, missions lifecycle, model router, budgets, approvals, controlled learning) + Core Engine (formal mission state machine, workflow templates, checkpoint/resume/replay, per-step retry with dead-letter, parallel steps, conditional branching, mission priority, router cost modes ZERO_COST/EMERGENCY/AUTONOMOUS_BUDGET with paid budget default 0) + Learning Engine (Failure Memory with fingerprint deduplication, explicit learning cycle, anti-repeat guard, executable data regression cases, layered memory with anonymized global engineering layer, evaluation metrics from real data). + Stage 5 Intelligence (real multi-source search over keyless Polish registries KRS/Biała Lista/ELI/BZP + RSS + SSRF-guarded web fetch; keyed web-search adapters unconfigured without keys; deterministic ranking and deduplication; claims/citations provenance with VERIFY corroboration and contradiction rules; knowledge graph entities/relations without embeddings; RADAR WATCH monitoring with snapshots, diffs and deduplicated alerts).',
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
      '/users/me/activity': {
        get: { summary: 'Own audit-log activity history (Stage 7 Historia)', parameters: orgHeader, responses: { '200': { description: 'List' } } },
      },
      '/push/config': {
        get: {
          summary: 'Web Push configuration state (honest push_unconfigured without VAPID keys)',
          responses: { '200': { description: 'Config state + VAPID public key when configured' } },
        },
      },
      '/push/subscriptions': {
        get: { summary: 'List own push subscriptions (endpoint host only)', responses: { '200': json(z.object({ items: z.array(pushSubscriptionDtoSchema) })) } },
        post: {
          summary: 'Subscribe this browser/device to Web Push (503 push_unconfigured without VAPID keys)',
          requestBody: json(pushSubscriptionSchema),
          responses: { '201': { description: 'Subscribed' }, '503': { description: 'push_unconfigured' } },
        },
      },
      '/push/subscriptions/{id}': {
        delete: { summary: 'Remove a push subscription', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '204': { description: 'Removed' } } },
      },
      '/push/unsubscribe': {
        post: { summary: 'Unsubscribe by endpoint (used by the settings toggle)', requestBody: json(pushUnsubscribeSchema), responses: { '204': { description: 'Unsubscribed' } } },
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
      '/search': {
        post: {
          summary: 'Execute a REAL multi-source search (Stage 5): query planner classification, parallel provider fan-out, deterministic ranking with explicit score components, deduplication, provenance per result, provider errors reported as outcomes',
          parameters: orgHeader,
          requestBody: json(executeSearchSchema),
          responses: { '201': { description: 'Executed search with results, provider statuses and claims' } },
        },
      },
      '/search/{id}': {
        get: { summary: 'Get an executed search with results and claims (provenance)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Search + results + claims' } } },
      },
      '/providers': {
        get: { summary: 'Provider registry with live-verification status and latest health evidence (Stage 5)', parameters: orgHeader, responses: { '200': { description: 'Providers' } } },
      },
      '/providers/verify': {
        post: { summary: 'Run live provider verification (admin): keyless providers are called for real; unconfigured keyed adapters are recorded without any HTTP call', parameters: orgHeader, responses: { '200': { description: 'Verification outcomes per provider' } } },
      },
      '/knowledge/entities': {
        get: { summary: 'Search knowledge entities (full-text + trigram; no embeddings in Stage 5 — no embedding model is configured)', parameters: orgHeader, responses: { '200': { description: 'Entities' } } },
      },
      '/knowledge/entities/{id}': {
        get: { summary: 'Entity detail with relations and provenance', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Entity + relations' } } },
      },
      '/watch': {
        get: { summary: 'List RADAR WATCH monitors', parameters: orgHeader, responses: { '200': { description: 'Watches' } } },
        post: { summary: 'Create a monitor (url/rss/registry_nip) with schedule and significance threshold', parameters: orgHeader, requestBody: json(createWatchSchema), responses: { '201': json(watchSchema) } },
      },
      '/watch/{id}': {
        get: { summary: 'Monitor detail', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(watchSchema) } },
      },
      '/watch/{id}/pause': {
        post: { summary: 'Pause a monitor', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(watchSchema) } },
      },
      '/watch/{id}/resume': {
        post: { summary: 'Resume a monitor', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(watchSchema) } },
      },
      '/watch/{id}/check': {
        post: { summary: 'Enqueue an immediate watch check on the worker queue', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '202': { description: 'Check enqueued' } } },
      },
      '/watch/{id}/alerts': {
        get: { summary: 'Alerts of a monitor (deduplicated, with diffs)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Alerts' } } },
      },
      '/watch/{id}/snapshots': {
        get: { summary: 'Snapshots of a monitor (content hashes + summaries)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Snapshots' } } },
      },
      '/alerts': {
        get: { summary: 'All alerts of the organization', parameters: orgHeader, responses: { '200': { description: 'Alerts' } } },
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
          responses: { '200': { description: 'Router result with stage and selection reason' }, '400': { description: 'provider_not_configured' }, '402': { description: 'budget_exceeded' }, '403': { description: 'data policy: no approved model policy for this data class' } },
        },
      },
      '/model-policies': {
        get: { summary: 'Per-model data policies of the organization (Stage 6). A catalog model without a policy row is unregistered and receives public data only', responses: { '200': { description: 'Policy list with the default rule explained' } } },
        put: {
          summary: 'Create or update the operator decision for one exact model (admin/owner, audited): decision, max data class, DPA basis, allowed stages',
          requestBody: json(modelPolicyUpsertSchema),
          responses: { '200': { description: 'Policy' } },
        },
      },
      '/models/stats': {
        get: { summary: 'Per-model ledger statistics (calls, success rate, p50/p95 latency, average cost, error classes), catalog parameters, ledger-derived scores with insufficient_data below 10 calls, and provider circuit-breaker health (Stage 6)', responses: { '200': { description: 'Model statistics and scores' } } },
      },
      '/model-benchmarks': {
        get: { summary: 'Recorded benchmark results (Stage 6). Empty until benchmarks actually ran against a configured adapter — results are never fabricated', responses: { '200': { description: 'Benchmark results and task fixtures' } } },
      },
      '/model-benchmarks/run': {
        post: {
          summary: 'Run the benchmark fixtures against every catalog model (admin). Without a configured adapter returns no_configured_models and records zero results; paid/policy/budget gates apply to benchmark calls exactly as to chat calls',
          requestBody: json(benchmarkRunSchema),
          responses: { '200': { description: 'Run summary with per-model results and skipped (gate-blocked) count' } },
        },
      },
      '/budgets': {
        get: { summary: 'Budgets at every level (org/user/mission/agent/model) with ledger spend and utilization (Stage 6)', responses: { '200': { description: 'Budget list with spend' } } },
        put: {
          summary: 'Create or update a budget at any level (admin). Agents can never raise a budget; this endpoint is user-only.',
          requestBody: json(upsertBudgetSchema),
          responses: { '200': { description: 'Budget' } },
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
      '/missions/{id}/feedback': {
        post: {
          summary: 'Rate a mission report (useful / not_useful + reason); stored in the user_feedback memory layer and counted in template effectiveness metrics',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: json(missionFeedbackSchema),
          responses: { '201': { description: 'Feedback recorded' } },
        },
      },
      '/learning/failures': {
        get: { summary: 'Failure Memory: list failures deduplicated by fingerprint (occurrence counter, last seen, cycle state)', parameters: orgHeader, responses: { '200': { description: 'Failure list' } } },
        post: { summary: 'Report a failure manually (the engine also auto-records dead steps and rejected validations)', parameters: orgHeader, requestBody: json(createFailureSchema), responses: { '201': { description: 'Failure (created or deduplicated)' } } },
      },
      '/learning/failures/{id}': {
        get: { summary: 'Failure detail with attempts (incl. ineffective), hypotheses and regression cases', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Failure detail' } } },
      },
      '/learning/failures/{id}/transition': {
        post: {
          summary: 'Advance the learning cycle state machine (detected -> classified -> reproduced -> root_cause -> hypotheses -> solution_proposed -> verified -> regression_created -> resolved -> monitored); illegal transitions return 409',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: json(failureTransitionSchema),
          responses: { '200': { description: 'Updated failure' }, '409': { description: 'Illegal transition or missing cycle evidence (regression case / succeeded attempt)' } },
        },
      },
      '/learning/failures/{id}/attempts': {
        get: { summary: 'Solution attempts of a failure — ineffective attempts included', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Attempt list' } } },
        post: { summary: 'Record a solution attempt (succeeded/failed/partial/abandoned) with evidence', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json(createAttemptSchema), responses: { '201': { description: 'Attempt recorded' } } },
      },
      '/learning/failures/{id}/hypotheses': {
        post: { summary: 'Add a root-cause hypothesis (provenance: user)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json(createHypothesisSchema), responses: { '201': { description: 'Hypothesis recorded' } } },
      },
      '/learning/hypotheses/{id}/decide': {
        post: { summary: 'Decide a hypothesis (accepted/rejected/confirmed); rejected hypotheses feed the false-hypothesis metric', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json(decideHypothesisSchema), responses: { '200': { description: 'Hypothesis decided' } } },
      },
      '/learning/failures/{id}/retry-justification': {
        post: { summary: 'Admin: record a user decision justifying a retry — lifts the anti-repeat block for this failure', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json(retryJustificationSchema), responses: { '200': { description: 'Justification recorded' } } },
      },
      '/learning/failures/{id}/promote-global': {
        post: { summary: 'Admin (the approval): promote an anonymized failure pattern to the global engineering memory layer — fingerprint, class, strategy and aggregate outcomes only; no organization data, no user content', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Global anonymized record' } } },
      },
      '/learning/failures/{id}/regression-case': {
        post: { summary: 'Create an executable DATA regression case from a failure (a step scenario + expected outcome; not generated code)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json(createRegressionCaseSchema), responses: { '201': { description: 'Regression case created' } } },
      },
      '/learning/failures/{id}/propose-strategy': {
        post: { summary: 'Propose a planning-strategy change derived from a failure — same approval gate as every learning proposal; the strict config schema rejects protected fields (budgets, permissions, security)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json(failureProposalSchema), responses: { '201': { description: 'Proposal created with status proposed' }, '400': { description: 'Protected or unknown config field' } } },
      },
      '/learning/regression-cases': {
        get: { summary: 'Regression cases with last run results', parameters: orgHeader, responses: { '200': { description: 'Case list' } } },
      },
      '/learning/regression-cases/run-suite': {
        post: { summary: 'Run the whole regression suite against the deterministic local step executor; pass/fail per case', responses: { '200': { description: 'Suite results' } } },
      },
      '/learning/regression-cases/{id}/run': {
        post: { summary: 'Run one regression case', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Run result' } } },
      },
      '/learning/memories': {
        get: { summary: 'Layered memory: organization layers (agent/task/workflow/project/failure/strategy/user_feedback) plus anonymized global_engineering records', parameters: orgHeader, responses: { '200': { description: 'Memory list' } } },
      },
      '/learning/metrics': {
        get: { summary: 'Learning evaluation: solution success, recurrence, agent/model effectiveness, false hypotheses, regression failure rate, template effectiveness (missions + user feedback). Computed only from recorded data; small samples flagged insufficient_data', parameters: orgHeader, responses: { '200': { description: 'Metrics' } } },
      },
      // ---- Stage 8 INTEGRATION READY ----
      // Management surface (session cookie auth, org role admin for writes).
      // API keys can NEVER call these paths — keys are confined to
      // /integration/* by the API-key fence.
      '/integrations/apps': {
        get: { summary: 'Stage 8: integration apps of the organization (with key/webhook counts)', parameters: orgHeader, responses: { '200': { description: 'App list' } } },
        post: { summary: 'Stage 8: create an integration app', parameters: orgHeader, requestBody: json(createIntegrationAppSchema), responses: { '201': json(integrationAppSchema) } },
      },
      '/integrations/apps/{id}/disable': {
        post: { summary: 'Stage 8: disable an integration app (its keys stop working immediately)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(integrationAppSchema) } },
      },
      '/integrations/apps/{id}/enable': {
        post: { summary: 'Stage 8: re-enable an integration app', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(integrationAppSchema) } },
      },
      '/integrations/apps/{appId}/keys': {
        get: { summary: 'Stage 8: API keys of an app (prefix, scopes, usage — never the secret)', parameters: [{ name: 'appId', in: 'path', required: true, schema: { type: 'string' } }, ...orgHeader], responses: { '200': { description: 'Key list' } } },
        post: { summary: 'Stage 8: create an API key — the raw secret is returned exactly once in this response', parameters: [{ name: 'appId', in: 'path', required: true, schema: { type: 'string' } }, ...orgHeader], requestBody: json(createApiKeySchema), responses: { '201': json(apiKeyCreatedSchema) } },
      },
      '/integrations/keys/{keyId}/revoke': {
        post: { summary: 'Stage 8: revoke an API key (effective immediately)', parameters: [{ name: 'keyId', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(apiKeySchema) } },
      },
      '/integrations/apps/{appId}/webhooks': {
        get: { summary: 'Stage 8: webhook subscriptions of an app', parameters: [{ name: 'appId', in: 'path', required: true, schema: { type: 'string' } }, ...orgHeader], responses: { '200': { description: 'Webhook list' } } },
        post: { summary: 'Stage 8: create a webhook subscription — the signing secret is returned exactly once', parameters: [{ name: 'appId', in: 'path', required: true, schema: { type: 'string' } }, ...orgHeader], requestBody: json(createWebhookSchema), responses: { '201': json(webhookCreatedSchema) } },
      },
      '/integrations/webhooks/{id}/pause': {
        post: { summary: 'Stage 8: pause a webhook subscription', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(webhookSchema) } },
      },
      '/integrations/webhooks/{id}/resume': {
        post: { summary: 'Stage 8: resume a webhook subscription', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': json(webhookSchema) } },
      },
      '/integrations/webhooks/{id}': {
        delete: { summary: 'Stage 8: delete a webhook subscription (deliveries are deleted with it)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '204': { description: 'Deleted' } } },
      },
      '/integrations/webhooks/{id}/deliveries': {
        get: { summary: 'Stage 8: recent delivery statuses of a webhook (pending/delivered/failed/dead, attempts, last status code)', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, ...orgHeader], responses: { '200': { description: 'Delivery list' } } },
      },
      // Integration API (Bearer API key auth; scope per endpoint; keys are
      // pinned to their own organization — there is no org selector).
      '/integration/missions': {
        get: { summary: 'Integration API (scope missions:read): missions of the key organization, cursor-paginated', responses: { '200': { description: 'Mission page' }, '403': { description: 'insufficient_scope' } } },
        post: { summary: 'Integration API (scope missions:write): create a draft mission with the deterministic rule-based plan; approval/start stay with RADAR users', parameters: idem, requestBody: json(createMissionSchema), responses: { '201': { description: 'Draft mission created' }, '403': { description: 'insufficient_scope' } } },
      },
      '/integration/missions/{id}': {
        get: { summary: 'Integration API (scope missions:read): mission with its tasks', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Mission' } } },
      },
      '/integration/missions/{id}/tasks': {
        get: { summary: 'Integration API (scope missions:read): Task surface — mission steps, read-only', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Task list' } } },
      },
      '/integration/missions/{id}/verification': {
        get: { summary: 'Integration API (scope missions:read): Verification surface — mission claims with citations and report outcome, read-only', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Verification view' } } },
      },
      '/integration/agents': {
        get: { summary: 'Integration API (scope agents:read): agent contracts, read-only', responses: { '200': { description: 'Agent contracts' } } },
      },
      '/integration/search': {
        post: { summary: 'Integration API (scope search:write): execute a real search over configured providers', requestBody: json(executeSearchSchema), responses: { '201': { description: 'Search executed' } } },
      },
      '/integration/search/{id}': {
        get: { summary: 'Integration API (scope search:read): a search with ranked results', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Search detail' } } },
      },
      '/integration/knowledge/entities': {
        get: { summary: 'Integration API (scope knowledge:read): knowledge entities of the key organization only', responses: { '200': { description: 'Entity list' } } },
      },
      '/integration/watch': {
        get: { summary: 'Integration API (scope watch:read): watches of the key organization', responses: { '200': { description: 'Watch list' } } },
        post: { summary: 'Integration API (scope watch:write): create a watch', requestBody: json(createWatchSchema), responses: { '201': { description: 'Watch created' } } },
      },
      '/integration/usage': {
        get: { summary: 'Integration API (scope usage:read): current-month model-call totals and mission cost totals (budgets are NOT exposed to API keys)', responses: { '200': { description: 'Usage totals' } } },
      },
      '/integration/events': {
        get: { summary: 'Integration API (scope events:read): integration events of the key organization, cursor-paginated', responses: { '200': { description: 'Event page' } } },
      },
      '/integration/audit': {
        get: { summary: 'Integration API (scope audit:read): audit entries of the key organization only', responses: { '200': { description: 'Audit page' } } },
      },
    },
  };
}
