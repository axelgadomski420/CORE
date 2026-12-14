import { z } from 'zod';

export { buildOpenApiSpec } from './openapi.js';

/**
 * RADAR API contracts — single source of truth (RADAR_API.md §1).
 * The API validates runtime input with these schemas and generates the
 * OpenAPI document from them (see openapi.ts).
 */

export const moneySchema = z.object({
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/, 'decimal string expected'),
  currency: z.enum(['USD', 'PLN', 'EUR']),
});
export type Money = z.infer<typeof moneySchema>;

export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
    request_id: z.string(),
  }),
});

// ---------- Auth (Phase 2) ----------
export const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(12).max(256),
  display_name: z.string().min(1).max(120),
  locale: z.enum(['pl', 'en']).optional(),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(256),
  totp_code: z.string().regex(/^\d{6}$/).optional(),
  recovery_code: z.string().min(8).max(32).optional(),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const userSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  display_name: z.string(),
  locale: z.string(),
  theme: z.string(),
  mfa_enabled: z.boolean(),
  created_at: z.string(),
});
export type UserDto = z.infer<typeof userSchema>;

// ---------- Organizations ----------
export const createOrganizationSchema = z.object({
  name: z.string().min(1).max(160),
  type: z.enum(['personal', 'team']).default('personal'),
});
export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;

export const organizationSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  type: z.string(),
  role: z.enum(['owner', 'admin', 'member', 'viewer']),
  created_at: z.string(),
});

export const inviteSchema = z.object({
  email: z.string().email().max(254),
  role: z.enum(['admin', 'member', 'viewer']).default('member'),
});
export type InviteInput = z.infer<typeof inviteSchema>;

export const acceptInviteSchema = z.object({ token: z.string().min(16).max(256) });

// ---------- MFA ----------
export const mfaConfirmSchema = z.object({ code: z.string().regex(/^\d{6}$/) });

// ---------- Searches (Phase 2: record only; multi-source search is Phase 4) ----------
export const createSearchSchema = z.object({
  query: z.string().min(1).max(2000),
  project_id: z.string().uuid().nullable().optional(),
  categories: z.array(z.string().min(1).max(40)).max(10).optional(),
  region: z.string().max(10).optional(),
  languages: z.array(z.string().max(10)).max(5).optional(),
});
export type CreateSearchInput = z.infer<typeof createSearchSchema>;

export const searchRecordSchema = z.object({
  id: z.string().uuid(),
  organization_id: z.string().uuid(),
  user_id: z.string().uuid(),
  project_id: z.string().uuid().nullable(),
  query: z.string(),
  intent: z.string().nullable(),
  status: z.string(),
  cost_amount: z.string(),
  cost_currency: z.string(),
  created_at: z.string(),
  // Phase 2 honesty: no results exist yet; multi-source search is Phase 4.
  results: z.array(z.unknown()),
  notice: z.string(),
});

// ---------- Missions (Phase 2 skeleton: create/list/cancel; NEXUS is Phase 3) ----------
export const createMissionSchema = z.object({
  goal: z.string().min(3).max(4000),
  project_id: z.string().uuid().nullable().optional(),
  budget: moneySchema.optional(),
  autonomy: z.enum(['high_research']).default('high_research'),
  /** Core Engine: build the plan from a workflow template instead of the
   * rule planner. The mission keeps the template key + version. */
  template_key: z.string().min(1).max(80).optional(),
  /** Core Engine: queue priority 1 (highest) .. 1000 (lowest), default 100. */
  priority: z.number().int().min(1).max(1000).optional(),
});
export type CreateMissionInput = z.infer<typeof createMissionSchema>;

export const setMissionPrioritySchema = z.object({
  priority: z.number().int().min(1).max(1000),
});
export type SetMissionPriorityInput = z.infer<typeof setMissionPrioritySchema>;

export const replayMissionSchema = z.object({
  /** Step key to replay from; defaults to the first non-succeeded step. */
  from_step_key: z.string().min(1).max(120).optional(),
  reason: z.string().max(500).default(''),
});
export type ReplayMissionInput = z.infer<typeof replayMissionSchema>;

export const workflowTemplateSchema = z.object({
  key: z.string(),
  version: z.number().int(),
  name: z.string(),
  description: z.string(),
  intent: z.string(),
  steps: z.array(
    z.object({
      key: z.string(),
      agent_id: z.string(),
      kind: z.enum(['local', 'provider', 'external_draft']),
      title: z.string(),
      requires_approval: z.boolean(),
      depends_on: z.array(z.string()),
    }),
  ),
});
export type WorkflowTemplateDto = z.infer<typeof workflowTemplateSchema>;

export const missionSchema = z.object({
  id: z.string().uuid(),
  organization_id: z.string().uuid(),
  project_id: z.string().uuid().nullable(),
  user_id: z.string().uuid(),
  goal: z.string(),
  status: z.string(),
  plan: z.unknown().nullable(),
  budget_amount: z.string().nullable(),
  budget_currency: z.string().nullable(),
  cost_spent: z.string(),
  autonomy_level: z.string(),
  cancel_requested_at: z.string().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable().optional(),
  finished_at: z.string().nullable(),
  report: z.unknown().nullable().optional(),
  /** Core Engine: queue priority + workflow template provenance + runs. */
  priority: z.number().int().optional(),
  template_key: z.string().nullable().optional(),
  template_version: z.number().int().nullable().optional(),
});

// ---------- NEXUS (Phase 3): agents, plans, approvals, budgets, learning ----------
export const planStepSchema = z.object({
  key: z.string(),
  agent_id: z.string(),
  kind: z.enum(['local', 'provider', 'external_draft']),
  title: z.string(),
  requires_approval: z.boolean(),
  input: z.record(z.string(), z.unknown()),
  /** Core Engine: dependencies, condition and retry policy (optional for
   * backwards compatibility with Phase 3 plans). */
  depends_on: z.array(z.string()).default([]),
  condition: z
    .object({ step_key: z.string(), outcome_in: z.array(z.string()) })
    .nullable()
    .optional(),
  retry: z
    .object({ max_attempts: z.number().int().min(1).max(5), backoff_ms: z.number().int().min(0).max(60_000) })
    .optional(),
});

export const missionPlanSchema = z.object({
  version: z.literal(1),
  intent: z.string(),
  intent_agent: z.string(),
  matched_keywords: z.array(z.string()),
  provenance: z.string(),
  strategy_version: z.number().int(),
  plan_approved: z.boolean(),
  cost_estimate: z.object({ amount: z.string(), currency: z.string() }),
  steps: z.array(planStepSchema),
});

export const agentContractSchema = z.object({
  id: z.string(),
  version: z.string(),
  role: z.string(),
  description: z.string(),
  tools: z.array(z.string()),
  permissions: z.array(z.string()),
  timeout_ms: z.number(),
  max_iterations: z.number(),
  cost_limit: z.object({ amount: z.number(), currency: z.string() }),
  success_criteria: z.array(z.string()),
  runtime_status: z.enum(['active', 'skeleton', 'planned']),
  provider_phase: z.number().nullable(),
});

export const decideApprovalSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().max(1000).optional(),
});
export type DecideApprovalInput = z.infer<typeof decideApprovalSchema>;

export const upsertBudgetSchema = z.object({
  scope: z.enum(['org', 'user', 'mission', 'agent', 'model']),
  scope_ref: z.string().max(200).optional(),
  period: z.enum(['monthly', 'mission', 'total']).default('monthly'),
  limit_amount: z.string().regex(/^\d+(\.\d{1,4})?$/, 'decimal string expected'),
  currency: z.enum(['USD', 'PLN', 'EUR']).default('USD'),
  hard_stop: z.boolean().default(true),
});
export type UpsertBudgetInput = z.infer<typeof upsertBudgetSchema>;

export const autonomySettingsSchema = z.object({
  autonomy_level: z.number().int().min(0).max(5),
  /** Core Engine router cost mode (Autonomy prompt §7). Owner/admin-set. */
  router_mode: z.enum(['ZERO_COST', 'EMERGENCY', 'AUTONOMOUS_BUDGET']).optional(),
  /** Owner-approved paid model budget in USD (default 0 = paid calls
   * blocked in every mode). Decimal string, set only by a user. */
  paid_budget_usd: z
    .string()
    .regex(/^\d+(\.\d{1,4})?$/, 'decimal string expected')
    .optional(),
});
export type AutonomySettingsInput = z.infer<typeof autonomySettingsSchema>;

export const killSwitchSchema = z.object({ active: z.boolean() });

export const createProposalSchema = z.object({
  name: z.string().min(3).max(200),
  hypothesis: z.string().max(2000).default(''),
  // A proposal may only tune the planning strategy config. Budgets,
  // permissions and security policy are rejected by the schema (strict).
  config: z
    .object({
      critic_enabled: z.boolean().optional(),
      verify_enabled: z.boolean().optional(),
      include_search_step: z.boolean().optional(),
      max_provider_steps: z.number().int().min(0).max(10).optional(),
    })
    .strict(),
  risk: z.string().max(2000).default(''),
  rollback_plan: z.string().max(2000).default(''),
});
export type CreateProposalInput = z.infer<typeof createProposalSchema>;

export const decideProposalSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().max(1000).optional(),
});

// ---------- Learning Engine (Etap 4): Failure Memory, attempts, hypotheses,
// regression cases, layered memory, mission feedback ----------
export const failureCycleStateSchema = z.enum([
  'detected', 'classified', 'reproduced', 'root_cause', 'hypotheses',
  'solution_proposed', 'verified', 'regression_created', 'resolved', 'monitored',
]);

export const createFailureSchema = z.object({
  agent_id: z.string().min(1).max(80),
  step_key: z.string().min(1).max(120),
  kind: z.enum(['local', 'provider', 'external_draft']).default('local'),
  error_class: z.string().min(1).max(80),
  error_message: z.string().min(1).max(1000),
  mission_id: z.string().uuid().nullable().optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});
export type CreateFailureInput = z.infer<typeof createFailureSchema>;

export const failureTransitionSchema = z.object({
  to: failureCycleStateSchema,
  note: z.string().max(1000).optional(),
  root_cause: z.string().max(2000).optional(),
  root_cause_status: z.enum(['unknown', 'hypothesis', 'confirmed']).optional(),
  solution: z.string().max(2000).optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export type FailureTransitionInput = z.infer<typeof failureTransitionSchema>;

export const retryJustificationSchema = z.object({
  justification: z.string().min(3).max(2000),
});
export type RetryJustificationInput = z.infer<typeof retryJustificationSchema>;

export const createAttemptSchema = z.object({
  strategy_key: z.string().min(1).max(200).optional(),
  strategy: z.string().min(1).max(1000),
  outcome: z.enum(['succeeded', 'failed', 'partial', 'abandoned']),
  evidence: z.record(z.string(), z.unknown()).optional(),
  duration_ms: z.number().int().min(0).max(86_400_000).optional(),
  cost_amount: z.number().min(0).max(1_000_000).optional(),
});
export type CreateAttemptInput = z.infer<typeof createAttemptSchema>;

export const createHypothesisSchema = z.object({
  text: z.string().min(3).max(2000),
});
export type CreateHypothesisInput = z.infer<typeof createHypothesisSchema>;

export const decideHypothesisSchema = z.object({
  decision: z.enum(['accepted', 'rejected', 'confirmed']),
});
export type DecideHypothesisInput = z.infer<typeof decideHypothesisSchema>;

export const createRegressionCaseSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  /** Expected outcome override; defaults derive from the failure's step
   * kind (local -> succeeded, provider -> blocked). */
  expected_status: z.enum(['succeeded', 'blocked', 'failed']).optional(),
  output_subset: z.record(z.string(), z.unknown()).optional(),
});
export type CreateRegressionCaseInput = z.infer<typeof createRegressionCaseSchema>;

export const missionFeedbackSchema = z.object({
  rating: z.enum(['useful', 'not_useful']),
  reason: z.string().max(1000).default(''),
});
export type MissionFeedbackInput = z.infer<typeof missionFeedbackSchema>;

/** A strategy proposal derived from a failure goes through the SAME gate
 * as every learning proposal: config is the strict planning-strategy
 * schema — protected fields (budgets, permissions, security) are rejected. */
export const failureProposalSchema = z.object({
  name: z.string().min(3).max(200),
  hypothesis: z.string().max(2000).default(''),
  config: z
    .object({
      critic_enabled: z.boolean().optional(),
      verify_enabled: z.boolean().optional(),
      include_search_step: z.boolean().optional(),
      max_provider_steps: z.number().int().min(0).max(10).optional(),
    })
    .strict(),
  risk: z.string().max(2000).default(''),
});
export type FailureProposalInput = z.infer<typeof failureProposalSchema>;

export const modelTestRunSchema = z.object({
  prompt: z.string().min(1).max(4000),
  purpose: z.string().min(1).max(80).default('arena_test'),
  data_class: z.enum(['public', 'internal', 'user', 'confidential']).default('public'),
  requires_json: z.boolean().default(false),
});
export type ModelTestRunInput = z.infer<typeof modelTestRunSchema>;

// ---------- Stage 6: per-model data policies + benchmarks ----------

/** Operator decision on one exact model (Stage 6). Only admin/owner may
 * write; every write is audited. Defaults in the database are pending:
 * a model without an approved policy receives public data only. */
export const modelPolicyUpsertSchema = z.object({
  provider: z.string().min(1).max(80),
  model_ref: z.string().min(1).max(300),
  decision: z.enum(['approved', 'denied', 'pending']),
  max_data_class: z.enum(['public', 'internal', 'confidential']).default('internal'),
  dpa_verified: z.boolean().default(false),
  dpa_note: z.string().max(1000).default(''),
  allowed_stages: z.array(z.enum(['free', 'validation', 'critic', 'premium'])).min(1).default(['free', 'validation', 'critic', 'premium']),
  active: z.boolean().default(true),
});
export type ModelPolicyUpsertInput = z.infer<typeof modelPolicyUpsertSchema>;

export const benchmarkRunSchema = z.object({
  task_keys: z.array(z.string().min(1).max(80)).max(10).optional(),
  max_models: z.number().int().min(1).max(50).default(20),
});
export type BenchmarkRunInput = z.infer<typeof benchmarkRunSchema>;

// ---------- Intelligence (Stage 5): search execution, knowledge, WATCH ----------
export const executeSearchSchema = z.object({
  query: z.string().min(1).max(2000),
  project_id: z.string().uuid().nullable().optional(),
});
export type ExecuteSearchInput = z.infer<typeof executeSearchSchema>;

export const searchResultSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  url: z.string(),
  domain: z.string(),
  published_at: z.string().nullable(),
  fetched_at: z.string(),
  snippet: z.string(),
  category: z.string(),
  provider: z.string(),
  verification_status: z.string(),
  relevance_score: z.number(),
  score_breakdown: z.record(z.string(), z.number()),
  is_primary_source: z.boolean(),
});
export type SearchResultDto = z.infer<typeof searchResultSchema>;

export const claimSchema = z.object({
  id: z.string().uuid(),
  statement: z.string(),
  field_key: z.string().nullable(),
  claim_type: z.string(),
  status: z.string(),
  confidence: z.number(),
  citations: z.array(
    z.object({
      fragment: z.string(),
      locator: z.string().nullable(),
      search_result_id: z.string().uuid().nullable(),
    }),
  ),
});
export type ClaimDto = z.infer<typeof claimSchema>;

export const createWatchSchema = z.object({
  type: z.enum(['url', 'rss', 'registry_nip']),
  target_ref: z.string().min(3).max(2000),
  title: z.string().max(200).default(''),
  schedule_minutes: z.number().int().min(5).max(43_200).default(60),
  significance_threshold: z.number().min(0).max(1).default(0),
  project_id: z.string().uuid().nullable().optional(),
});
export type CreateWatchInput = z.infer<typeof createWatchSchema>;

export const watchSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  target_ref: z.string(),
  title: z.string(),
  schedule_minutes: z.number(),
  significance_threshold: z.number(),
  status: z.string(),
  cost_per_run: z.string(),
  last_run_at: z.string().nullable(),
  next_run_at: z.string(),
  last_hash: z.string().nullable(),
  last_error: z.string().nullable(),
  created_at: z.string(),
});
export type WatchDto = z.infer<typeof watchSchema>;

// ---------- Web Push (Stage 7 PWA) ----------
/** Browser PushSubscription JSON (W3C Push API): endpoint + ECDH keys. */
export const pushSubscriptionSchema = z.object({
  endpoint: z.string().url().max(2048),
  keys: z.object({
    p256dh: z.string().min(16).max(256),
    auth: z.string().min(8).max(128),
  }),
  user_agent: z.string().max(512).optional(),
});
export type PushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>;

export const pushUnsubscribeSchema = z.object({
  endpoint: z.string().url().max(2048),
});
export type PushUnsubscribeInput = z.infer<typeof pushUnsubscribeSchema>;

export const pushSubscriptionDtoSchema = z.object({
  id: z.string().uuid(),
  endpoint_host: z.string(),
  user_agent: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type PushSubscriptionDto = z.infer<typeof pushSubscriptionDtoSchema>;

// ---------- Integrations (Stage 8): apps, API keys, webhooks, events ----------

/**
 * API key scopes: per resource, read/write split. This list is the WHOLE
 * grantable universe — sensitive surfaces (organization settings, model
 * policies, budgets, approvals, key management itself) have no scope at
 * all, so no API key can ever reach them (enforced in the API middleware:
 * keys are confined to /v1/integration/*).
 */
export const API_SCOPES = [
  'missions:read',
  'missions:write',
  'agents:read',
  'search:read',
  'search:write',
  'knowledge:read',
  'watch:read',
  'watch:write',
  'usage:read',
  'events:read',
  'audit:read',
] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const WEBHOOK_EVENT_TYPES = [
  'mission.completed',
  'mission.failed',
  'approval.required',
  'watch.alert',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export const createIntegrationAppSchema = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(2000).default(''),
});
export type CreateIntegrationAppInput = z.infer<typeof createIntegrationAppSchema>;

export const integrationAppSchema = z.object({
  id: z.string().uuid(),
  organization_id: z.string().uuid(),
  name: z.string(),
  description: z.string(),
  status: z.enum(['active', 'disabled']),
  created_at: z.string(),
});
export type IntegrationAppDto = z.infer<typeof integrationAppSchema>;

export const createApiKeySchema = z.object({
  name: z.string().min(1).max(160),
  scopes: z.array(z.enum(API_SCOPES)).min(1).max(API_SCOPES.length),
  expires_at: z.string().datetime().nullable().optional(),
  rate_limit_per_minute: z.number().int().min(1).max(100_000).optional(),
});
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;

export const apiKeySchema = z.object({
  id: z.string().uuid(),
  app_id: z.string().uuid(),
  name: z.string(),
  key_prefix: z.string(),
  scopes: z.array(z.string()),
  rate_limit_per_minute: z.number().int(),
  expires_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
  last_used_at: z.string().nullable(),
  usage_count: z.number(),
  created_at: z.string(),
});
export type ApiKeyDto = z.infer<typeof apiKeySchema>;

/** Creation response: the ONLY place the raw secret ever appears. */
export const apiKeyCreatedSchema = apiKeySchema.extend({ key: z.string() });
export type ApiKeyCreatedDto = z.infer<typeof apiKeyCreatedSchema>;

export const createWebhookSchema = z.object({
  name: z.string().min(1).max(160),
  url: z.string().url().max(2048),
  event_types: z.array(z.enum(WEBHOOK_EVENT_TYPES)).min(1).max(WEBHOOK_EVENT_TYPES.length),
});
export type CreateWebhookInput = z.infer<typeof createWebhookSchema>;

export const webhookSchema = z.object({
  id: z.string().uuid(),
  app_id: z.string().uuid(),
  name: z.string(),
  url: z.string(),
  event_types: z.array(z.string()),
  status: z.enum(['active', 'paused']),
  created_at: z.string(),
});
export type WebhookDto = z.infer<typeof webhookSchema>;

/** Creation response: includes the signing secret exactly once. */
export const webhookCreatedSchema = webhookSchema.extend({ secret: z.string() });
export type WebhookCreatedDto = z.infer<typeof webhookCreatedSchema>;

export const webhookDeliverySchema = z.object({
  id: z.string().uuid(),
  webhook_id: z.string().uuid(),
  event_id: z.string().uuid(),
  event_type: z.string(),
  status: z.enum(['pending', 'delivered', 'failed', 'dead']),
  attempts: z.number().int(),
  last_status_code: z.number().int().nullable(),
  last_error: z.string().nullable(),
  delivered_at: z.string().nullable(),
  created_at: z.string(),
});
export type WebhookDeliveryDto = z.infer<typeof webhookDeliverySchema>;

export const integrationEventSchema = z.object({
  id: z.string().uuid(),
  event_type: z.enum(WEBHOOK_EVENT_TYPES),
  entity_type: z.string(),
  entity_id: z.string().uuid().nullable(),
  payload: z.record(z.string(), z.unknown()),
  created_at: z.string(),
});
export type IntegrationEventDto = z.infer<typeof integrationEventSchema>;

// ---------- Projects (foundation) ----------
export const createProjectSchema = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(2000).optional(),
});
export type CreateProjectInput = z.infer<typeof createProjectSchema>;

// ---------- Pagination ----------
export const paginationSchema = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { c: string; i: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c?: unknown; i?: unknown };
    if (typeof parsed.c === 'string' && typeof parsed.i === 'string') return { c: parsed.c, i: parsed.i };
    return null;
  } catch {
    return null;
  }
}
