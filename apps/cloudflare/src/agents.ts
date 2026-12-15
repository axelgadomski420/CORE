/**
 * CF-7 agent contracts — the UNION of the two parent systems
 * (docs/CF7_PYRAMID_DESIGN.md §4.3):
 *
 *  - from RADAR's monolith contracts (packages/agents/src/contracts.ts):
 *    machine-validated shape, closed permission/tool lists, forbidden
 *    permissions, success criteria, honest runtime status, pyramid
 *    tier as contract data;
 *  - from SALDO's brain contracts (src/domain/brain.ts): input/output
 *    kinds, mandatory `own-organization-only` data scope, typed
 *    evidence kinds, per-finding evidence limits, a textual
 *    errorPolicy, and `canExecute` — which in the CF edition is
 *    ALWAYS false (SALDO allows it only for its OPERATOR; the CF
 *    edition has no operator and no mandates, design §4.2), enforced
 *    by the validator rejecting `canExecute: true`.
 *
 * Composition (design §4.2, tasking for CF-7): 21 contracts —
 * 12 workers, 6 supervisors, 3 coordinators. The monolith's 22nd
 * contract, SECURITY, is NOT an agent here: it is the deterministic
 * layer-0 policy gate (design §4.2 "Warstwa 0"), implemented as code
 * in the mission engine and the GUARDIAN (src/guardian.ts). SOCIAL
 * and VISION stay `planned` — no verified sources exist for them in
 * the CF edition (design §5).
 */

export type PyramidTier = 'worker' | 'supervisor' | 'coordinator';
export const PYRAMID_TIERS: readonly PyramidTier[] = ['worker', 'supervisor', 'coordinator'];
export const TIER_RANK: Record<PyramidTier, number> = { worker: 0, supervisor: 1, coordinator: 2 };

export function escalateTier(tier: PyramidTier): PyramidTier | null {
  if (tier === 'worker') return 'supervisor';
  if (tier === 'supervisor') return 'coordinator';
  return null;
}

/** CF tool vocabulary (design §4.3) — a contract may only name these. */
export const CF_TOOLS = [
  'search_providers',
  'web_fetch',
  'registries',
  'rss',
  'watch',
  'knowledge',
  'model',
  'audit',
  'draft',
] as const;
export type CfTool = (typeof CF_TOOLS)[number];

/** Closed permission list, inherited from RADAR's contracts. */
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

/** Permissions that must never appear in a contract (RADAR list). */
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

export interface AgentContract {
  id: string;
  version: string;
  role: string;
  description: string;
  tools: string[];
  permissions: string[];
  inputKinds: string[];
  outputKinds: string[];
  dataScope: 'own-organization-only';
  evidenceKinds: string[];
  limits: {
    maxFindings: number;
    maxEvidencePerFinding: number;
    maxStepsPerMission: number;
    maxNeuronsPerCall: number;
  };
  timeoutMs: number;
  retry: { maxAttempts: number; backoffMs: number };
  errorPolicy: string;
  successCriteria: string[];
  pyramidTier: PyramidTier;
  runtimeStatus: RuntimeStatus;
  canExecute: false;
  /** CF-10 (§1/§7): whether this agent's critical outputs go
   * through model consensus, and the reversibility class of its
   * actions. Defaults are set by the contract factory; an agent
   * cannot lower its own classification at runtime. */
  consensus?: 'none' | 'reduced' | 'full';
  actionClass?: 'reversible' | 'external_draft' | 'irreversible';
}

const ERROR_POLICY =
  'Missing data is reported explicitly (blocked/no_provider, insufficient_data), never guessed; a failure of this agent is recorded in Failure Memory and does not block other agents.';

function contract(
  partial: Pick<AgentContract, 'id' | 'role' | 'description' | 'tools' | 'permissions' | 'pyramidTier' | 'runtimeStatus'> &
    Partial<Pick<AgentContract, 'inputKinds' | 'outputKinds' | 'evidenceKinds' | 'successCriteria' | 'limits' | 'timeoutMs' | 'retry'>>,
): AgentContract {
  // Per-call reservation caps. The coordinator cap must fit its tier
  // budget (15% of the 10,000/day pool = 1,500 neurons, design §4.4):
  // a cap above the tier budget would make every coordinator call
  // unreservable. Actual usage settles below the cap in practice.
  const tierDefaults: Record<PyramidTier, number> = { worker: 600, supervisor: 1200, coordinator: 1400 };
  return {
    version: '1.0.0',
    dataScope: 'own-organization-only',
    inputKinds: ['mission_goal', 'step_input', 'prior_step_outputs'],
    outputKinds: ['findings'],
    evidenceKinds: ['source', 'step_output', 'registry', 'model_output'],
    limits: {
      maxFindings: 100,
      maxEvidencePerFinding: 10,
      maxStepsPerMission: 50,
      maxNeuronsPerCall: tierDefaults[partial.pyramidTier],
    },
    timeoutMs: 120_000,
    retry: { maxAttempts: 1, backoffMs: 0 },
    errorPolicy: ERROR_POLICY,
    successCriteria: ['every produced result is a finding with typed evidence and a rule dedupe_key'],
    canExecute: false,
    // CF-10 defaults: coordinators' critical syntheses get reduced
    // consensus; every agent's actions are reversible by default
    // (canExecute is false platform-wide — classification matters
    // for the autonomy gate, not for execution rights).
    consensus: partial.pyramidTier === 'coordinator' ? 'reduced' : 'none',
    actionClass: 'reversible',
    ...partial,
  };
}

/**
 * The 21 CF-7 contracts. Tier composition follows the monolith's
 * AGENT_PYRAMID_TIERS for the 21 agents that are agents here;
 * runtimeStatus is honest for THIS edition: 'active' = a deterministic
 * or provider runtime exists in the CF engine today; 'skeleton' =
 * bookkeeping exists, the substantive work is partial; 'planned' =
 * registered only, steps end blocked/no-adapter, never faked.
 */
export const AGENT_CONTRACTS: AgentContract[] = [
  // ---------------------------------------------------------- coordinator
  contract({
    id: 'ORCHESTRATOR',
    role: 'Mission coordinator (CEO mode)',
    description:
      'Runs the mission lifecycle; in CEO mode it synthesizes the mission findings: dedupe by rule key, conflict detection, Top 3 priorities and a decision package for the human.',
    tools: ['knowledge', 'audit', 'draft', 'model'],
    permissions: ['mission:coordinate', 'draft:prepare', 'audit:write'],
    outputKinds: ['findings', 'decision_package'],
    successCriteria: ['every planned step reaches a terminal status', 'mission synthesis names Top 3 findings and every conflict'],
    pyramidTier: 'coordinator',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'PLANNER',
    role: 'Planning and strategy',
    description: 'Deterministic rule-based mission planning (template order is the plan); model enrichment only through the gated model path.',
    tools: ['model', 'audit'],
    permissions: ['mission:plan', 'model:call'],
    successCriteria: ['plan validates against the template rules', 'every step names a registered agent'],
    pyramidTier: 'coordinator',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'CRITIC',
    role: 'Critique (RED TEAM)',
    description: 'Deterministic critique of mission results: blocked steps, provider errors, missing evidence and gaps are reported as findings, never hidden.',
    tools: ['knowledge', 'audit', 'model'],
    permissions: ['mission:plan', 'audit:write', 'model:call'],
    outputKinds: ['findings'],
    evidenceKinds: ['step_output'],
    successCriteria: ['critique lists every blocked or failed step'],
    pyramidTier: 'coordinator',
    runtimeStatus: 'active',
  }),
  // ---------------------------------------------------------- supervisor
  contract({
    id: 'VERIFY',
    role: 'Verification (NEXUS VERIFY)',
    description:
      'Verifies findings and claims: model verification strictly above the producer tier (producer != verifier), with a deterministic recomputation module (claims vs step outputs, citation presence) as the named fallback.',
    tools: ['search_providers', 'audit', 'model'],
    permissions: ['search:read', 'audit:write', 'model:call'],
    outputKinds: ['findings', 'verification_verdict'],
    successCriteria: ['every checked output has a validation verdict', 'opinions are never labelled facts'],
    pyramidTier: 'supervisor',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'SOURCE',
    role: 'Source credibility assessment',
    description: 'Deterministic provenance assessment of step outputs and fetched sources; never upgrades an unverified claim.',
    tools: ['search_providers', 'audit'],
    permissions: ['search:read', 'audit:write'],
    outputKinds: ['findings'],
    successCriteria: ['every assessed item has a provenance verdict', 'missing provenance is reported as a gap, never filled in'],
    pyramidTier: 'supervisor',
    runtimeStatus: 'skeleton',
  }),
  contract({
    id: 'DEEP_RESEARCH',
    role: 'Deep research',
    description: 'Multi-step research and synthesis on top of SEARCH/WEB/VERIFY through the gated model path.',
    tools: ['search_providers', 'web_fetch', 'model'],
    permissions: ['search:read', 'source:fetch', 'model:call'],
    successCriteria: ['no citation without a fetched source'],
    pyramidTier: 'supervisor',
    runtimeStatus: 'skeleton',
  }),
  contract({
    id: 'REPORT',
    role: 'Report composition',
    description: 'Composes the mission report from findings (one semantics: a claim is a finding with source evidence); a report without cited findings cannot be complete.',
    tools: ['knowledge', 'model'],
    permissions: ['mission:plan', 'knowledge:write', 'model:call'],
    outputKinds: ['report'],
    successCriteria: ['every report section traces to recorded findings', 'no claim appears in the report without a finding behind it'],
    pyramidTier: 'supervisor',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'MEMORY',
    role: 'Knowledge memory',
    description: 'Stores mission findings as typed memory with provenance; detects conflicts and staleness (SALDO memory semantics).',
    tools: ['knowledge'],
    permissions: ['knowledge:read', 'knowledge:write'],
    successCriteria: ['stored memory carries provenance and date', 'secrets are never stored'],
    pyramidTier: 'supervisor',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'LEARNING',
    role: 'Controlled learning',
    description:
      'Failure Memory analysis, agent scorecards with drift, and learning proposals through the PROPOSE->...->ROLLBACK cycle. Proposals change nothing until a human approves them.',
    tools: ['knowledge', 'audit'],
    permissions: ['experiment:propose', 'audit:write'],
    outputKinds: ['scorecards', 'learning_proposals'],
    successCriteria: ['every proposal has at least 3 evidence items and a backtest before approval', 'no proposal is applied without a human decision'],
    pyramidTier: 'supervisor',
    runtimeStatus: 'active',
  }),
  // ---------------------------------------------------------- worker
  contract({
    id: 'SEARCH',
    role: 'Multi-source search',
    description: 'Queries search providers (GDELT, Hacker News in this edition) and, on model steps, the gated model path.',
    tools: ['search_providers', 'model'],
    permissions: ['search:read', 'model:call'],
    successCriteria: ['every result carries provider provenance'],
    pyramidTier: 'worker',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'WEB',
    role: 'Web fetch and extraction',
    description: 'Fetches and extracts pages through the SSRF-guarded fetch. Watch-side runtime exists; mission-step runtime is registered only.',
    tools: ['web_fetch'],
    permissions: ['source:fetch'],
    successCriteria: ['fetched content stored with hash and provenance'],
    pyramidTier: 'worker',
    runtimeStatus: 'planned',
  }),
  contract({
    id: 'SOCIAL',
    role: 'Social intelligence (own accounts)',
    description: 'No verified source exists for social data in the CF edition (Meta Content Library is not commercially embeddable); registered only, steps stay planned.',
    tools: ['draft'],
    permissions: ['search:read', 'draft:prepare'],
    successCriteria: ['drafts are never sent without approval'],
    pyramidTier: 'worker',
    runtimeStatus: 'planned',
  }),
  contract({
    id: 'BUSINESS',
    role: 'Companies and Polish registries',
    description: 'Company research on KRS/ELI through the CF provider adapters.',
    tools: ['registries', 'search_providers', 'model'],
    permissions: ['search:read', 'source:fetch', 'model:call'],
    evidenceKinds: ['registry', 'source'],
    successCriteria: ['registry data cited with the register name and fetch date'],
    pyramidTier: 'worker',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'MARKET',
    role: 'Market and competition',
    description: 'Market analysis on GDELT + NBP through the CF provider adapters.',
    tools: ['search_providers', 'rss', 'model'],
    permissions: ['search:read', 'model:call'],
    successCriteria: ['claims separated from interpretations'],
    pyramidTier: 'worker',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'PRICE',
    role: 'Prices',
    description: 'Price research. No CF provider adapter yet: provider steps fail honestly (blocked/no adapter), never faked. Never buys anything.',
    tools: ['search_providers'],
    permissions: ['search:read'],
    successCriteria: ['prices quoted with source and date'],
    pyramidTier: 'worker',
    runtimeStatus: 'planned',
  }),
  contract({
    id: 'DATA',
    role: 'Structured data analysis',
    description: 'Deterministic analysis of structured data (registry extracts, API payloads): shapes, counts, consistency.',
    tools: ['knowledge', 'model'],
    permissions: ['knowledge:read', 'model:call'],
    successCriteria: ['every computed value is reproducible from the recorded input', 'no value is estimated without being labelled'],
    pyramidTier: 'worker',
    runtimeStatus: 'skeleton',
  }),
  contract({
    id: 'DOCUMENTS',
    role: 'User documents',
    description: 'Analysis of documents the user provides. Extraction is not part of the CF edition yet; registered only.',
    tools: ['model', 'knowledge'],
    permissions: ['model:call', 'knowledge:write'],
    successCriteria: ['extracted fields carry source fragments'],
    pyramidTier: 'worker',
    runtimeStatus: 'planned',
  }),
  contract({
    id: 'VISION',
    role: 'Images',
    description: 'Image input via a multimodal model. No model track for images is configured in the CF edition; registered only. Never identifies people (no biometrics).',
    tools: ['model'],
    permissions: ['model:call'],
    successCriteria: ['no biometric identification is performed'],
    pyramidTier: 'worker',
    runtimeStatus: 'planned',
  }),
  contract({
    id: 'DUPLICATE',
    role: 'Duplicate detection',
    description: 'Deterministic deduplication of findings and step outputs by rule dedupe_key (the findings UNIQUE constraint is the mechanism).',
    tools: ['knowledge'],
    permissions: ['knowledge:read', 'knowledge:write'],
    successCriteria: ['every removed duplicate names the kept record and the match key', 'no record is merged silently'],
    pyramidTier: 'worker',
    runtimeStatus: 'active',
  }),
  contract({
    id: 'WATCH',
    role: 'Monitoring',
    description: 'Change monitoring with snapshots, diffs and deduplicated alerts — the CF-1..CF-6 cron path; mission steps are registered only.',
    tools: ['watch', 'web_fetch', 'rss'],
    permissions: ['source:fetch'],
    successCriteria: ['alerts are deduplicated per watch'],
    pyramidTier: 'worker',
    runtimeStatus: 'skeleton',
  }),
  contract({
    id: 'MONITOR',
    role: 'Monitoring and alerts (engine-level)',
    description: 'Engine-level monitoring of missions and budgets feeding alerts; distinct from WATCH (content changes).',
    tools: ['watch', 'audit'],
    permissions: ['audit:write'],
    successCriteria: ['alerts are deduplicated and carry the measured value', 'no alert without a metric behind it'],
    pyramidTier: 'worker',
    runtimeStatus: 'skeleton',
  }),
];

export const AGENT_TIERS: Record<string, PyramidTier> = Object.fromEntries(
  AGENT_CONTRACTS.map((c) => [c.id, c.pyramidTier]),
);

/** Pyramid tier of an agent id, or null for ids outside the registry
 * (templates may name platform pseudo-agents — e.g. CF-2's COMMS draft
 * step — which are not pyramid agents and never call models). */
export function tierForAgent(agentId: string): PyramidTier | null {
  return AGENT_TIERS[agentId] ?? null;
}

export function getContract(agentId: string): AgentContract | null {
  return AGENT_CONTRACTS.find((c) => c.id === agentId) ?? null;
}

/**
 * Contract validator — the union of both parents' rules (design §4.3).
 * Returns the list of problems (empty = valid); registration throws.
 */
export function validateAgentContract(c: AgentContract): string[] {
  const problems: string[] = [];
  if (!AGENT_TIERS[c.id] && !(AGENT_CONTRACTS as AgentContract[]).some((x) => x.id === c.id)) {
    problems.push(`unknown agent id '${c.id}'`);
  }
  if (!c.version) problems.push('version is required');
  for (const permission of c.permissions) {
    if ((FORBIDDEN_PERMISSIONS as readonly string[]).includes(permission)) {
      problems.push(`forbidden permission '${permission}'`);
    } else if (!(AGENT_PERMISSIONS as readonly string[]).includes(permission)) {
      problems.push(`unknown permission '${permission}'`);
    }
  }
  for (const tool of c.tools) {
    if (!(CF_TOOLS as readonly string[]).includes(tool)) problems.push(`unknown tool '${tool}'`);
  }
  if (c.canExecute !== false) problems.push('canExecute must be false in the CF edition (no agent executes; SALDO allows it only for OPERATOR, which does not exist here)');
  if (c.dataScope !== 'own-organization-only') problems.push("dataScope must be 'own-organization-only'");
  if (!(PYRAMID_TIERS as readonly string[]).includes(c.pyramidTier)) {
    problems.push(`unknown pyramid tier '${String(c.pyramidTier)}'`);
  } else if (AGENT_TIERS[c.id] && AGENT_TIERS[c.id] !== c.pyramidTier) {
    problems.push(`pyramid tier '${c.pyramidTier}' does not match the pyramid mapping for ${c.id} ('${AGENT_TIERS[c.id]}')`);
  }
  if (!Array.isArray(c.successCriteria) || c.successCriteria.length === 0) problems.push('successCriteria must not be empty');
  if (!c.errorPolicy) problems.push('errorPolicy is required');
  const l = c.limits;
  if (!l || l.maxFindings < 1 || l.maxFindings > 500) problems.push('limits.maxFindings out of range (1..500)');
  if (l && (l.maxEvidencePerFinding < 1 || l.maxEvidencePerFinding > 50)) problems.push('limits.maxEvidencePerFinding out of range (1..50)');
  if (l && (l.maxStepsPerMission < 1 || l.maxStepsPerMission > 200)) problems.push('limits.maxStepsPerMission out of range (1..200)');
  if (l && (l.maxNeuronsPerCall < 1 || l.maxNeuronsPerCall > 100_000)) problems.push('limits.maxNeuronsPerCall out of range (1..100000)');
  if (c.timeoutMs < 1000 || c.timeoutMs > 300_000) problems.push('timeoutMs out of range (1000..300000) — narrower than the monolith, a Workflow step has its own budget');
  if (c.retry.maxAttempts < 1 || c.retry.maxAttempts > 5) problems.push('retry.maxAttempts out of range (1..5)');
  return problems;
}

/** Fail fast at module load if the shipped registry is invalid. */
for (const c of AGENT_CONTRACTS) {
  const problems = validateAgentContract(c);
  if (problems.length > 0) throw new Error(`Agent contract ${c.id} rejected: ${problems.join('; ')}`);
}

/** Serializable DTO for the API (contract + honest runtime status). */
export function contractDto(c: AgentContract): Record<string, unknown> {
  return {
    id: c.id,
    version: c.version,
    role: c.role,
    description: c.description,
    tools: c.tools,
    permissions: c.permissions,
    input_kinds: c.inputKinds,
    output_kinds: c.outputKinds,
    data_scope: c.dataScope,
    evidence_kinds: c.evidenceKinds,
    limits: c.limits,
    timeout_ms: c.timeoutMs,
    retry: c.retry,
    error_policy: c.errorPolicy,
    success_criteria: c.successCriteria,
    pyramid_tier: c.pyramidTier,
    runtime_status: c.runtimeStatus,
    can_execute: c.canExecute,
  };
}

/** Register the code registry's current versions in D1 (idempotent —
 * a contract change is a new version row, never an edit in place). */
export async function ensureAgentContracts(db: D1Database): Promise<void> {
  const statements = AGENT_CONTRACTS.map((c) =>
    db
      .prepare('INSERT OR IGNORE INTO agent_contracts (agent_id, version, tier, contract_json) VALUES (?, ?, ?, ?)')
      .bind(c.id, c.version, c.pyramidTier, JSON.stringify(contractDto(c))),
  );
  await db.batch(statements);
}
