import { z } from 'zod';

/**
 * NEXUS agent contracts (ARCHITECTURE §4, master prompt §6).
 *
 * Every agent has a versioned contract: id, role, description, a tool
 * allowlist, permissions, Zod input/output schemas, time/cost/iteration
 * limits and deterministic success criteria. Registration validates the
 * contract: a contract asking for a forbidden permission or a tool outside
 * the known registry is rejected (tested) — agents can never grant
 * themselves powers, and in Phase 3 NO agent executes external actions:
 * external effects exist only as approval-gated drafts prepared for a human
 * (the future OPERATOR mandate from the master prompt is not implemented).
 */

export const AGENT_IDS = [
  'ORCHESTRATOR',
  'PLANNER',
  'SEARCH',
  'WEB',
  'SOCIAL',
  'BUSINESS',
  'MARKET',
  'PRICE',
  'DEEP_RESEARCH',
  'DATA',
  'DOCUMENTS',
  'VISION',
  'VERIFY',
  'SOURCE',
  'DUPLICATE',
  'CRITIC',
  'REPORT',
  'MEMORY',
  'WATCH',
  'LEARNING',
  'SECURITY',
  'MONITOR',
] as const;
export type AgentId = (typeof AGENT_IDS)[number];

/**
 * Name mapping from the Autonomy master prompt (§5) to stable RADAR agent
 * IDs (RADAR_AUTONOMY_AUDIT §6d). Existing IDs never change:
 * - 'MUSE' (the coordinator) is a FUNCTION of ORCHESTRATOR + PLANNER,
 *   not a separate contract;
 * - 'RESEARCH' is the display alias of DEEP_RESEARCH.
 */
export const AGENT_NAME_MAPPING: Record<string, { radar_ids: string[]; note: string }> = {
  MUSE: { radar_ids: ['ORCHESTRATOR', 'PLANNER'], note: 'Coordinator function of ORCHESTRATOR + PLANNER; not a separate contract.' },
  RESEARCH: { radar_ids: ['DEEP_RESEARCH'], note: 'Display alias; the stable contract ID stays DEEP_RESEARCH.' },
};

/** Tools that exist in the platform. An agent may only use its allowlist. */
export const KNOWN_TOOLS = [
  'agent_registry',
  'mission_plan',
  'search_providers', // Phase 4 adapters
  'web_fetch', // Phase 4 egress proxy
  'meta_hub', // Phase 6, own accounts only
  'registries_pl', // Phase 4: KRS/CEIDG/Biala Lista/BZP/ELI
  'rss_feeds', // Phase 4
  'document_extract', // Phase 5
  'model_router',
  'knowledge_store', // Phase 5
  'watch_scheduler', // Phase 6
  'experiments',
  'audit_log',
  'draft_external', // prepares a draft only; sending always needs approval
] as const;
export type ToolId = (typeof KNOWN_TOOLS)[number];

/** Permissions an agent contract may request. */
export const AGENT_PERMISSIONS = [
  'mission:plan',
  'mission:coordinate',
  'search:read',
  'source:fetch',
  'source:capture',
  'model:call',
  'knowledge:read',
  'knowledge:write',
  'draft:prepare',
  'experiment:propose',
  'audit:write',
  'policy:check',
] as const;
export type AgentPermission = (typeof AGENT_PERMISSIONS)[number];

/**
 * Permissions that must never appear in an agent contract. Any contract
 * requesting one is rejected at registration: executing external actions,
 * raising budgets, weakening security or approving own steps is not an
 * agent capability in RADAR (BLUEPRINT §1, SECURITY §7, MODEL_ROUTING §4).
 */
export const FORBIDDEN_PERMISSIONS = [
  'external:execute',
  'external:send',
  'external:publish',
  'payment:execute',
  'budget:increase',
  'security:weaken',
  'approval:decide',
  'credentials:read',
] as const;

export type RuntimeStatus = 'active' | 'skeleton' | 'planned';

/**
 * Muse PYRAMID tiers (PIRAMIDA-MUSE.md): every agent contract belongs to
 * exactly one pyramid tier, which decides which Meta Model API model may
 * serve its model calls — cheap workers at the base, supervisors in the
 * middle, the coordinator + CRITIC at the top. The tier is contract DATA
 * (not a permission): it never widens an agent's tools or budget, and a
 * tier escalation never bypasses the router's paid gate or data policies.
 * - worker      -> muse-ember-1.1  (execution: search, extraction, dedupe)
 * - supervisor  -> muse-spark-1.3  (verification, synthesis, analysis)
 * - coordinator -> muse-wonder-1.0 (decomposition, CRITIC/RED TEAM, final calls)
 */
export type PyramidTier = 'worker' | 'supervisor' | 'coordinator';
export const PYRAMID_TIERS: readonly PyramidTier[] = ['worker', 'supervisor', 'coordinator'];

export const AGENT_PYRAMID_TIERS: Record<AgentId, PyramidTier> = {
  ORCHESTRATOR: 'coordinator',
  PLANNER: 'coordinator',
  CRITIC: 'coordinator',
  VERIFY: 'supervisor',
  SOURCE: 'supervisor',
  DEEP_RESEARCH: 'supervisor',
  REPORT: 'supervisor',
  MEMORY: 'supervisor',
  LEARNING: 'supervisor',
  SECURITY: 'supervisor',
  SEARCH: 'worker',
  WEB: 'worker',
  SOCIAL: 'worker',
  BUSINESS: 'worker',
  MARKET: 'worker',
  PRICE: 'worker',
  DATA: 'worker',
  DOCUMENTS: 'worker',
  VISION: 'worker',
  DUPLICATE: 'worker',
  WATCH: 'worker',
  MONITOR: 'worker',
};

export const agentStepInputSchema = z.object({
  goal: z.string().min(1).max(4000),
  context: z.record(z.string(), z.unknown()).default({}),
});
export type AgentStepInput = z.infer<typeof agentStepInputSchema>;

export const agentStepOutputSchema = z.object({
  summary: z.string().max(4000),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type AgentStepOutput = z.infer<typeof agentStepOutputSchema>;

export interface AgentContract {
  id: AgentId;
  version: string;
  role: string;
  description: string;
  tools: ToolId[];
  permissions: string[];
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  timeoutMs: number;
  maxIterations: number;
  costLimit: { amount: number; currency: 'USD' };
  successCriteria: string[];
  /** Muse pyramid tier of this agent (see AGENT_PYRAMID_TIERS). */
  pyramidTier: PyramidTier;
  /** Honest Phase 3 runtime status (ROADMAP §5): active = deterministic
   * local runtime exists; skeleton = local validation/reporting skeleton,
   * provider work blocked; planned = registered only, steps blocked. */
  runtimeStatus: RuntimeStatus;
  /** Phase in which the agent's provider-dependent work arrives. */
  providerPhase: number | null;
}

export class ContractValidationError extends Error {
  constructor(
    public readonly agentId: string,
    public readonly problems: string[],
  ) {
    super(`Agent contract ${agentId} rejected: ${problems.join('; ')}`);
    this.name = 'ContractValidationError';
  }
}

export function validateAgentContract(contract: AgentContract): void {
  const problems: string[] = [];
  if (!(AGENT_IDS as readonly string[]).includes(contract.id)) problems.push(`unknown agent id '${contract.id}'`);
  if (!contract.version) problems.push('version is required');
  for (const permission of contract.permissions) {
    if ((FORBIDDEN_PERMISSIONS as readonly string[]).includes(permission)) {
      problems.push(`forbidden permission '${permission}'`);
    } else if (!(AGENT_PERMISSIONS as readonly string[]).includes(permission)) {
      problems.push(`unknown permission '${permission}'`);
    }
  }
  for (const tool of contract.tools) {
    if (!(KNOWN_TOOLS as readonly string[]).includes(tool)) problems.push(`unknown tool '${tool}'`);
  }
  if (contract.timeoutMs <= 0 || contract.timeoutMs > 600_000) problems.push('timeoutMs out of range (1..600000)');
  if (contract.maxIterations < 1 || contract.maxIterations > 10) problems.push('maxIterations out of range (1..10)');
  if (contract.costLimit.amount < 0) problems.push('costLimit.amount must be >= 0');
  if (contract.successCriteria.length === 0) problems.push('successCriteria must not be empty');
  if (!(PYRAMID_TIERS as readonly string[]).includes(contract.pyramidTier)) {
    problems.push(`unknown pyramid tier '${contract.pyramidTier}'`);
  } else if (AGENT_PYRAMID_TIERS[contract.id] && contract.pyramidTier !== AGENT_PYRAMID_TIERS[contract.id]) {
    problems.push(`pyramid tier '${contract.pyramidTier}' does not match the pyramid mapping for ${contract.id} ('${AGENT_PYRAMID_TIERS[contract.id]}')`);
  }
  if (problems.length > 0) throw new ContractValidationError(contract.id, problems);
}

function base(
  partial: Omit<AgentContract, 'inputSchema' | 'outputSchema' | 'version' | 'timeoutMs' | 'maxIterations' | 'costLimit' | 'pyramidTier'> &
    Partial<Pick<AgentContract, 'timeoutMs' | 'maxIterations' | 'costLimit'>>,
): AgentContract {
  return {
    version: '1.0.0',
    timeoutMs: 120_000,
    maxIterations: 3,
    costLimit: { amount: 0.5, currency: 'USD' },
    pyramidTier: AGENT_PYRAMID_TIERS[partial.id],
    inputSchema: agentStepInputSchema,
    outputSchema: agentStepOutputSchema,
    ...partial,
  };
}

/**
 * The 17-agent registry. Runtime statuses follow ROADMAP §5 exactly:
 * ORCHESTRATOR, PLANNER, CRITIC, SECURITY are active (deterministic local
 * runtime); SEARCH, VERIFY, MEMORY are skeletons (local bookkeeping only,
 * provider work blocked with no_provider); the rest are registered with an
 * explicit planned status — their steps end blocked, never faked.
 */
export const AGENT_CONTRACTS: AgentContract[] = [
  base({
    id: 'ORCHESTRATOR',
    role: 'Mission coordinator',
    description: 'Runs the mission lifecycle, assigns steps to agents, enforces budgets, approvals and the kill switch.',
    tools: ['agent_registry', 'mission_plan', 'audit_log', 'draft_external'],
    permissions: ['mission:coordinate', 'draft:prepare', 'audit:write'],
    successCriteria: ['every planned step reaches a terminal status', 'mission report is produced'],
    runtimeStatus: 'active',
    providerPhase: null,
  }),
  base({
    id: 'PLANNER',
    role: 'Planning and strategy',
    description: 'Deterministic rule-based mission planning (intent classification, step selection); optionally enriched by the model router when configured.',
    tools: ['mission_plan', 'model_router'],
    permissions: ['mission:plan', 'model:call'],
    successCriteria: ['plan validates against the plan schema', 'every step names a registered agent'],
    runtimeStatus: 'active',
    providerPhase: null,
  }),
  base({
    id: 'SEARCH',
    role: 'Multi-source search',
    description: 'Queries search providers through the Search Provider Abstraction. Adapters arrive in Phase 4; in Phase 3 steps are blocked with no_provider.',
    tools: ['search_providers'],
    permissions: ['search:read'],
    successCriteria: ['every result carries provider provenance'],
    runtimeStatus: 'skeleton',
    providerPhase: 4,
  }),
  base({
    id: 'WEB',
    role: 'Web fetch and extraction',
    description: 'Fetches and extracts pages through the egress proxy. Phase 4; Phase 3 steps are blocked with no_provider.',
    tools: ['web_fetch'],
    permissions: ['source:fetch'],
    successCriteria: ['fetched content stored with hash and provenance'],
    runtimeStatus: 'planned',
    providerPhase: 4,
  }),
  base({
    id: 'SOCIAL',
    role: 'Social intelligence (own accounts)',
    description: 'Allowed social sources via the Meta hub for the user\u2019s own accounts, ASSIST drafts. Phase 6; Phase 3 steps are blocked.',
    tools: ['meta_hub', 'draft_external'],
    permissions: ['search:read', 'draft:prepare'],
    successCriteria: ['drafts are never sent without approval'],
    runtimeStatus: 'planned',
    providerPhase: 6,
  }),
  base({
    id: 'BUSINESS',
    role: 'Companies and Polish registries',
    description: 'Company research on KRS, CEIDG, Biala Lista, BZP. Adapters arrive in Phase 4; Phase 3 steps are blocked with no_provider.',
    tools: ['registries_pl', 'search_providers'],
    permissions: ['search:read', 'source:fetch'],
    successCriteria: ['registry data cited with the register name and fetch date'],
    runtimeStatus: 'planned',
    providerPhase: 4,
  }),
  base({
    id: 'MARKET',
    role: 'Market and competition',
    description: 'Market, competition and procurement analysis. Phase 4 providers; Phase 3 steps are blocked.',
    tools: ['search_providers', 'rss_feeds'],
    permissions: ['search:read'],
    successCriteria: ['claims separated from interpretations'],
    runtimeStatus: 'planned',
    providerPhase: 4,
  }),
  base({
    id: 'PRICE',
    role: 'Prices',
    description: 'Product and service price research. Phase 4 providers; Phase 3 steps are blocked. Never buys anything.',
    tools: ['search_providers'],
    permissions: ['search:read'],
    successCriteria: ['prices quoted with source and date'],
    runtimeStatus: 'planned',
    providerPhase: 4,
  }),
  base({
    id: 'DEEP_RESEARCH',
    role: 'Deep research',
    description: 'Multi-step research and synthesis on top of SEARCH/WEB/VERIFY. Provider-dependent in Phase 3: blocked with no_provider.',
    tools: ['search_providers', 'web_fetch', 'model_router'],
    permissions: ['search:read', 'source:fetch', 'model:call'],
    successCriteria: ['no citation without a fetched source'],
    runtimeStatus: 'planned',
    providerPhase: 4,
  }),
  base({
    id: 'DATA',
    role: 'Structured data analysis',
    description: 'Deterministic analysis of structured data (tables, registry extracts, API payloads): shapes, counts, consistency. Provider/data-source work arrives in Phase 5 of the blueprint; steps needing external data are blocked with no_provider.',
    tools: ['document_extract', 'knowledge_store'],
    permissions: ['knowledge:read'],
    successCriteria: ['every computed value is reproducible from the recorded input', 'no value is estimated without being labelled'],
    runtimeStatus: 'planned',
    providerPhase: 5,
  }),
  base({
    id: 'DOCUMENTS',
    role: 'User documents',
    description: 'Analysis of documents the user provides. Extraction arrives in Phase 5; Phase 3 steps are blocked.',
    tools: ['document_extract', 'model_router'],
    permissions: ['model:call', 'knowledge:write'],
    successCriteria: ['extracted fields carry source fragments'],
    runtimeStatus: 'planned',
    providerPhase: 5,
  }),
  base({
    id: 'VISION',
    role: 'Images',
    description: 'Image input from the user or sources via a multimodal model from the router. Phase 5; never identifies people (no biometrics).',
    tools: ['model_router'],
    permissions: ['model:call'],
    successCriteria: ['no biometric identification is performed'],
    runtimeStatus: 'planned',
    providerPhase: 5,
  }),
  base({
    id: 'VERIFY',
    role: 'Verification (NEXUS VERIFY)',
    description: 'Verifies claims against primary sources. Phase 3 skeleton validates step outputs deterministically; source verification arrives with providers in Phase 4/5.',
    tools: ['search_providers', 'audit_log'],
    permissions: ['search:read', 'audit:write'],
    successCriteria: ['every checked output has a validation verdict', 'opinions are never labelled facts'],
    runtimeStatus: 'skeleton',
    providerPhase: 4,
  }),
  base({
    id: 'SOURCE',
    role: 'Source credibility assessment',
    description: 'Deterministic provenance assessment of step outputs and (from Phase 4/5) fetched sources: primary vs secondary, provenance completeness, fetch dates. Skeleton: assesses recorded provenance only and never upgrades an unverified claim.',
    tools: ['search_providers', 'audit_log'],
    permissions: ['search:read', 'audit:write'],
    successCriteria: ['every assessed item has a provenance verdict', 'missing provenance is reported as a gap, never filled in'],
    runtimeStatus: 'skeleton',
    providerPhase: 4,
  }),
  base({
    id: 'DUPLICATE',
    role: 'Duplicate detection',
    description: 'Deterministic deduplication of step outputs and (from Phase 5) search results/entities by normalized keys. Skeleton: dedupes recorded step outputs only; semantic dedupe arrives with Knowledge in Phase 5.',
    tools: ['knowledge_store'],
    permissions: ['knowledge:read', 'knowledge:write'],
    successCriteria: ['every removed duplicate names the kept record and the match key', 'no record is merged silently'],
    runtimeStatus: 'skeleton',
    providerPhase: 5,
  }),
  base({
    id: 'CRITIC',
    role: 'Critique',
    description: 'Deterministic critique of mission results: blocked steps, missing evidence, contradictions and gaps are reported, never hidden.',
    tools: ['mission_plan', 'audit_log'],
    permissions: ['mission:plan', 'audit:write'],
    successCriteria: ['critique lists every blocked or failed step'],
    runtimeStatus: 'active',
    providerPhase: null,
  }),
  base({
    id: 'REPORT',
    role: 'Report composition',
    description: 'Deterministic composition of the mission report sections from recorded step outputs (statuses, blocked reasons, critique). Skeleton: composes from step outputs only; cited research reports arrive with sources in Phase 5.',
    tools: ['mission_plan', 'knowledge_store'],
    permissions: ['mission:plan', 'knowledge:write'],
    successCriteria: ['every report section traces to recorded step outputs', 'no claim appears in the report without a step output behind it'],
    runtimeStatus: 'skeleton',
    providerPhase: 5,
  }),
  base({
    id: 'MEMORY',
    role: 'Knowledge memory (RADAR KNOWLEDGE)',
    description: 'Stores the mission report as mission memory with provenance. Full typed Knowledge arrives in Phase 5; Phase 3 stores the report on the mission record.',
    tools: ['knowledge_store'],
    permissions: ['knowledge:read', 'knowledge:write'],
    successCriteria: ['stored memory carries provenance and date', 'secrets are never stored'],
    runtimeStatus: 'skeleton',
    providerPhase: 5,
  }),
  base({
    id: 'WATCH',
    role: 'Monitoring (RADAR WATCH)',
    description: 'Change monitoring with diffs and alerts. Phase 6; Phase 3 steps are blocked.',
    tools: ['watch_scheduler', 'web_fetch', 'rss_feeds'],
    permissions: ['source:fetch'],
    successCriteria: ['alerts are deduplicated per watch'],
    runtimeStatus: 'planned',
    providerPhase: 6,
  }),
  base({
    id: 'LEARNING',
    role: 'Controlled learning',
    description: 'Proposes planning-strategy improvements as experiments. Proposals change nothing until a user approves them; approval versions the strategy with rollback.',
    tools: ['experiments'],
    permissions: ['experiment:propose'],
    successCriteria: ['every proposal has hypothesis, risk and rollback plan', 'no proposal is applied without a user decision'],
    runtimeStatus: 'active',
    providerPhase: null,
  }),
  base({
    id: 'MONITOR',
    role: 'Monitoring and alerts (engine-level)',
    description: 'Engine-level monitoring of missions and queues (stuck runs, dead-letter growth, budget burn) feeding alerts. Distinct from WATCH (content change monitoring, Phase 6). Planned: metrics endpoint exists from Core Engine; alerting rules arrive with the monitoring stage.',
    tools: ['watch_scheduler', 'audit_log'],
    permissions: ['audit:write'],
    successCriteria: ['alerts are deduplicated and carry the measured value', 'no alert without a metric behind it'],
    runtimeStatus: 'planned',
    providerPhase: 6,
  }),
  base({
    id: 'SECURITY',
    role: 'Security policy checks',
    description: 'Deterministic policy checks on plans and steps: external actions, prompt-injection signals, budget and approval policy.',
    tools: ['audit_log'],
    permissions: ['policy:check', 'audit:write'],
    successCriteria: ['every external-action step is marked requires_approval'],
    runtimeStatus: 'active',
    providerPhase: null,
  }),
];

export class AgentRegistry {
  private readonly contracts = new Map<AgentId, AgentContract>();

  constructor(contracts: AgentContract[] = AGENT_CONTRACTS) {
    for (const contract of contracts) this.register(contract);
  }

  register(contract: AgentContract): void {
    validateAgentContract(contract);
    if (this.contracts.has(contract.id)) throw new ContractValidationError(contract.id, ['duplicate registration']);
    this.contracts.set(contract.id, contract);
  }

  get(id: AgentId): AgentContract {
    const contract = this.contracts.get(id);
    if (!contract) throw new Error(`Agent ${id} is not registered`);
    return contract;
  }

  has(id: string): id is AgentId {
    return this.contracts.has(id as AgentId);
  }

  list(): AgentContract[] {
    return [...this.contracts.values()];
  }
}

export const agentRegistry = new AgentRegistry();

/** Serializable view of a contract for the API/UI (schemas as JSON Schema). */
export function contractToDto(contract: AgentContract, runtimeStatusOverride?: RuntimeStatus) {
  return {
    id: contract.id,
    version: contract.version,
    role: contract.role,
    description: contract.description,
    tools: contract.tools,
    permissions: contract.permissions,
    timeout_ms: contract.timeoutMs,
    max_iterations: contract.maxIterations,
    cost_limit: contract.costLimit,
    success_criteria: contract.successCriteria,
    pyramid_tier: contract.pyramidTier,
    runtime_status: runtimeStatusOverride ?? contract.runtimeStatus,
    provider_phase: contract.providerPhase,
  };
}
