/** Thin API client: cookie session + CSRF double-submit + active organization header. */

export interface ApiErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}

export class ApiClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

function readCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]!) : null;
}

let activeOrganizationId: string | null = localStorage.getItem('radar-org');

export function setActiveOrganizationId(id: string | null): void {
  activeOrganizationId = id;
  if (id) localStorage.setItem('radar-org', id);
  else localStorage.removeItem('radar-org');
}

export function getActiveOrganizationId(): string | null {
  return activeOrganizationId;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json');
  const csrf = readCookie('radar_csrf');
  if (csrf && init.method && init.method !== 'GET') headers.set('X-CSRF-Token', csrf);
  if (activeOrganizationId) headers.set('X-Organization-Id', activeOrganizationId);
  const res = await fetch(path, { ...init, headers, credentials: 'include' });
  if (res.status === 204) return undefined as T;
  const body = (await res.json().catch(() => null)) as T | ApiErrorBody | null;
  if (!res.ok) {
    const e = (body as ApiErrorBody | null)?.error;
    throw new ApiClientError(e?.code ?? 'internal_error', e?.message ?? `HTTP ${res.status}`, res.status);
  }
  return body as T;
}

export interface UserDto {
  id: string;
  email: string;
  display_name: string;
  locale: string;
  theme: string;
  mfa_enabled: boolean;
  created_at: string;
}

export interface OrganizationDto {
  id: string;
  name: string;
  type: string;
  role: string;
  created_at: string;
}

export interface SearchRecordDto {
  id: string;
  query: string;
  status: string;
  created_at: string;
  results: unknown[];
  notice: string;
}

export interface PlanStepDto {
  key: string;
  agent_id: string;
  kind: 'local' | 'provider' | 'external_draft';
  title: string;
  requires_approval: boolean;
  depends_on?: string[];
}

export interface WorkflowTemplateDto {
  key: string;
  version: number;
  name: string;
  description: string;
  intent: string;
  steps: PlanStepDto[];
}

export interface MissionRunDto {
  id: string;
  run_number: number;
  kind: 'initial' | 'resume' | 'replay';
  from_step_key: string | null;
  reason: string | null;
  status: string;
  last_completed_step_key: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface MissionPlanDto {
  version: 1;
  intent: string;
  intent_agent: string;
  provenance: string;
  strategy_version: number;
  plan_approved: boolean;
  cost_estimate: { amount: string; currency: string };
  steps: PlanStepDto[];
}

export interface MissionTaskDto {
  id: string;
  agent_id: string;
  status: string;
  step_key?: string | null;
  kind: string | null;
  title: string | null;
  requires_approval: boolean;
  depends_on?: string[];
  output: Record<string, unknown> | null;
  error: string | null;
  blocked_reason: string | null;
}

export interface ReportClaimDto {
  statement: string;
  field_key?: string | null;
  claim_type: string;
  status: string;
  confidence: number;
  citations: { fragment: string; domain: string; search_result_id?: string | null }[];
}

export interface MissionReportDto {
  version: number;
  outcome: string;
  goal: string;
  intent: string | null;
  provenance: string;
  steps: { agent_id: string; kind: string; status: string; blocked_reason: string | null }[];
  critique: { warnings?: string[] } | null;
  claims?: ReportClaimDto[];
  citations: { claim: string; fragment: string; domain: string }[];
  cost: { spent: string; budget: string | null; currency: string };
  notes: string[];
  generated_at: string;
}

// ---------- Intelligence (Etap 5) ----------
export interface SearchResultItemDto {
  id: string;
  title: string;
  url: string;
  domain: string;
  published_at: string | null;
  fetched_at: string;
  snippet: string;
  category: string;
  provider: string;
  verification_status: string;
  relevance_score: number;
  score_breakdown: { relevance: number; authority: number; freshness: number };
  is_primary_source: boolean;
}

export interface ClaimDto {
  id: string;
  statement: string;
  field_key: string | null;
  claim_type: string;
  status: string;
  confidence: number;
  citations: { fragment: string; locator: string | null; search_result_id: string | null }[];
}

export interface ExecutedSearchDto {
  id: string;
  query: string;
  intent: string | null;
  status: string;
  planner: { kind?: string; unavailable?: { providerId: string; reason: string }[] } | null;
  results: SearchResultItemDto[];
  claims: ClaimDto[];
  provider_statuses?: { provider: string; status: string; error: string | null; latency_ms: number; results: number }[];
  unavailable?: { providerId: string; reason: string }[];
  duplicates_removed?: number;
}

export interface ProviderRegistryDto {
  code: string;
  name: string;
  category: string;
  docs_url: string | null;
  auth_method: string;
  pricing: string;
  limits: Record<string, unknown> | null;
  status: string;
  last_verified_at: string | null;
  last_checked_at: string | null;
  latest_health: { ok: boolean; checked_at: string; latency_ms: number | null; error: string | null } | null;
  metadata: Record<string, unknown>;
}

export interface EntityDto {
  id: string;
  type: string;
  name: string;
  identifiers: Record<string, unknown>;
  attributes: Record<string, unknown>;
  provenance: { provider?: string; url?: string; fetched_at?: string };
  updated_at: string;
  relations?: { id: string; type: string; from_name: string; to_name: string; from_entity_id: string; to_entity_id: string }[];
}

export interface WatchDto {
  id: string;
  type: string;
  target_ref: string;
  title: string;
  schedule_minutes: number;
  significance_threshold: number;
  status: string;
  cost_per_run: string;
  last_run_at: string | null;
  next_run_at: string;
  last_hash: string | null;
  last_error: string | null;
  created_at: string;
}

export interface AlertDto {
  id: string;
  watch_id: string;
  title: string;
  change_type: string;
  classification: string;
  status: string;
  diff: {
    kind?: string;
    added?: string[];
    removed?: string[];
    changed_fields?: { field: string; before: unknown; after: unknown }[];
    ratio?: number;
  };
  created_at: string;
}

export interface WatchSnapshotDto {
  id: string;
  content_hash: string;
  summary: string;
  fetched_at: string;
}

export interface MissionDto {
  id: string;
  goal: string;
  status: string;
  cost_spent: string;
  budget_amount: string | null;
  budget_currency: string | null;
  created_at: string;
  started_at?: string | null;
  finished_at: string | null;
  plan?: MissionPlanDto | null;
  report?: MissionReportDto | null;
  tasks?: MissionTaskDto[];
  notice?: string;
  priority?: number;
  template_key?: string | null;
  template_version?: number | null;
  mission_runs?: MissionRunDto[];
}

export interface AgentDto {
  id: string;
  version: string;
  role: string;
  description: string;
  tools: string[];
  permissions: string[];
  timeout_ms: number;
  max_iterations: number;
  cost_limit: { amount: number; currency: string };
  success_criteria: string[];
  pyramid_tier: 'worker' | 'supervisor' | 'coordinator';
  runtime_status: 'active' | 'skeleton' | 'planned';
  provider_phase: number | null;
  enabled: boolean;
}

export interface ApprovalDto {
  id: string;
  mission_id: string | null;
  task_id: string | null;
  action_type: string;
  payload: Record<string, unknown>;
  status: string;
  created_at: string;
}

export interface BudgetDto {
  id: string;
  scope: string;
  scope_ref: string;
  period: string;
  limit_amount: string;
  currency: string;
  hard_stop: boolean;
  spent?: string | null;
  utilization_pct?: number | null;
}

export interface UsageDto {
  period: string;
  model_calls: { count: number; cost_amount: string; tokens_in: number; tokens_out: number };
  missions_cost_total: string;
  org_month_model_spend: string;
  budgets: BudgetDto[];
  router_configured: boolean;
  by_model?: { key: string; calls: number; cost_amount: string }[];
  by_agent?: { key: string; calls: number; cost_amount: string }[];
  by_mission?: { key: string; calls: number; cost_amount: string }[];
  by_mode?: { key: string; calls: number; cost_amount: string }[];
  forecast?: { projected_month_cost: string; daily_average: string; sample_days: number; insufficient_data: boolean; note: string };
}

export interface ModelPolicyDto {
  id: string;
  provider: string;
  model_ref: string;
  max_data_class: string;
  decision: string;
  dpa_verified: boolean;
  dpa_note: string;
  allowed_stages: string[];
  active: boolean;
}

export interface ModelStatItemDto {
  provider: string;
  modelRef: string;
  score: number | null;
  sufficient: boolean;
  insufficient_data: boolean;
  sampleSize: number;
  excluded_reason?: string;
  stats: {
    calls: number;
    succeeded: number;
    failed: number;
    success_rate: number | null;
    p50_latency_ms: number | null;
    p95_latency_ms: number | null;
    avg_cost: number | null;
    errors_by_code: Record<string, number>;
  } | null;
  catalog: { contextWindow: number | null; free: boolean } | null;
}

export interface BenchmarkDto {
  id: string;
  provider: string;
  model_ref: string;
  task_key: string;
  success: boolean;
  schema_valid: boolean;
  latency_ms: number;
  cost_amount: string;
  error_code: string | null;
  created_at: string;
}

export interface ProposalDto {
  id: string;
  name: string;
  hypothesis: string;
  config: Record<string, unknown>;
  status: string;
  risk: string;
  proposed_by: string;
  created_at: string;
}

export interface ProviderStatusDto {
  code: string;
  name: string;
  category: string;
  status: string;
  last_verified_at: string | null;
  metadata: { phase?: number; note?: string };
}

// ---------- Learning Engine (Etap 4) ----------
export interface FailureAttemptDto {
  id: string;
  strategy_key: string;
  strategy: string;
  outcome: 'succeeded' | 'failed' | 'partial' | 'abandoned';
  evidence: Record<string, unknown>;
  duration_ms: number;
  cost_amount: string;
  actor: 'system' | 'user';
  created_at: string;
}

export interface FailureHypothesisDto {
  id: string;
  text: string;
  provenance: string;
  status: string;
  created_at: string;
  decided_at: string | null;
}

export interface FailureDto {
  id: string;
  fingerprint: string;
  agent_id: string;
  step_key: string | null;
  strategy_key: string;
  error_class: string;
  description: string;
  context: Record<string, unknown>;
  root_cause: string | null;
  root_cause_status: string;
  cycle_state: string;
  solution: string | null;
  retry_justification: string | null;
  occurrence_count: number;
  total_duration_ms: number;
  confidence: string | null;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  attempts?: FailureAttemptDto[];
  hypotheses?: FailureHypothesisDto[];
  regression_cases?: { id: string; name: string; status: string; last_run_status: string | null }[];
}

export interface RegressionCaseDto {
  id: string;
  failure_id: string;
  name: string;
  agent_id: string;
  step_key: string | null;
  expected: { status?: string };
  status: string;
  last_run_status: 'pass' | 'fail' | null;
  last_run_at: string | null;
  created_at: string;
}

export interface RateDto {
  value: number | null;
  sample: number;
  insufficient_data: boolean;
}

export interface LearningMetricsDto {
  min_sample: number;
  note: string;
  failures: {
    total: number;
    resolved: number;
    recurrent: number;
    by_state: Record<string, number>;
    total_cost_amount: string;
    avg_resolution_seconds: number | null;
    recurrence_rate: RateDto;
    attempts_per_failure: RateDto;
  };
  solutions: { attempts_total: number; attempts_succeeded: number; attempts_failed: number; success_rate: RateDto };
  hypotheses: { decided: number; rejected: number; false_hypothesis_rate: RateDto };
  agents: { agent_id: string; runs: number; succeeded: number; success_rate: RateDto; avg_latency_ms: number | null }[];
  models: { provider: string; model_ref: string | null; calls: number; succeeded: number; success_rate: RateDto }[];
  regression: { cases: number; runs: number; failed_runs: number; failure_rate: RateDto };
  templates: {
    template: string;
    missions: number;
    completed: number;
    completion_rate: RateDto;
    feedback_useful_rate: RateDto;
    avg_completed_seconds: number | null;
  }[];
}

export interface MemoryDto {
  id: string;
  organization_id: string | null;
  layer: string;
  kind: string;
  subject_key: string;
  content: Record<string, unknown>;
  provenance: string;
  created_at: string;
}
