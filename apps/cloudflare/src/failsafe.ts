/**
 * CF-27 — FAILSAFE: the switching layer that keeps the ecosystem
 * alive when CORE's brain is switched off or falls over (owner
 * directive 2026-12-16: "daj jakieś bezpieczniki, że przełącza jak
 * go wyłącza" — give me fuses, so it switches over when it's off).
 *
 * Four mechanisms, all deterministic code — no model decides
 * whether a model may be trusted with the user's screen:
 *
 *  1. CIRCUIT BREAKERS (per provider / per integration). After
 *     BREAKER_FAILURE_THRESHOLD consecutive infrastructure failures
 *     the circuit opens for BREAKER_OPEN_MS and calls are refused
 *     BEFORE they are attempted (no timeout cascades, no retry
 *     storms). After the open window the next real call is a
 *     half-open probe: success closes the circuit, failure reopens
 *     it for another window. State lives in D1 (circuit_breakers),
 *     so every isolate sees the same state and the status endpoint
 *     can show it. Manual open/close by an admin key is supported
 *     (the operator's own fuse) and audited.
 *
 *  2. THE BRAIN LADDER. computeBrainMode names the current rung:
 *       full       — the primary chat provider serves;
 *       degraded   — a fallback serves (primary circuit open or the
 *                    Workers AI foundation circuit is open);
 *       rules_only — no model can serve: chat answers come from the
 *                    deterministic rules responder or the response
 *                    cache, and SAY so;
 *       off        — the owner kill switch is engaged: the brain
 *                    refuses work with an explicit contract (503,
 *                    brain_mode: 'off', manual_mode: true) so apps
 *                    switch to local/manual mode instead of dying.
 *
 *  3. THE APP OUTBOX CONTRACT. While the brain is off or down, apps
 *     queue intended actions locally and replay them in one batch
 *     when CORE returns (POST /v1/brain/outbox/replay). Storage +
 *     dedup live here (UNIQUE org+app+client_id); dispatch lives in
 *     the route. Nothing an app intended is silently lost.
 *
 *  4. THE WATCHDOG. The 15-minute cron recomputes every organization's
 *     mode and records TRANSITIONS ONLY (brain_mode_events + the
 *     audit chain), and raises one audit alert per open episode
 *     when a circuit stays open past BREAKER_STUCK_ALERT_MS.
 *     Recovery is automatic: probes close circuits, the mode walks
 *     back up the ladder, and the history shows every switch.
 *
 * Test-mode note: with CF_TEST_MODE=1 the chat/model planes run
 * deterministic fake adapters — a fake is not a provider, so the
 * call sites skip breaker gating/recording there (failsafeEnabled).
 * The state machine itself is unit-tested against real D1
 * (test/failsafe.test.ts) and drilled live on production.
 */
import { appendAudit, newId, nowIso } from './db.js';
import { killSwitchEngaged } from './reliability.js';
import { sha256Hex } from './util.js';

// ------------------------------------------------------------ parameters
/** Consecutive infrastructure failures that open a circuit. */
export const BREAKER_FAILURE_THRESHOLD = 5;
/** How long an open circuit refuses calls before a probe is allowed. */
export const BREAKER_OPEN_MS = 60_000;
/** A circuit open longer than this raises one watchdog alert per episode. */
export const BREAKER_STUCK_ALERT_MS = 15 * 60_000;
/** Max entries accepted by one outbox replay call. */
export const OUTBOX_MAX_BATCH = 100;
/** Max serialized payload per outbox entry (bytes of JSON text). */
export const OUTBOX_MAX_PAYLOAD_CHARS = 20_000;
/** Max cached chat answer length stored by the ladder's lowest rung. */
export const CACHE_MAX_ANSWER_CHARS = 8_000;

/** Breakers guard real providers only; deterministic test fakes are
 * not providers (see the module header). */
export function failsafeEnabled(env: { CF_TEST_MODE?: string }): boolean {
  return env.CF_TEST_MODE !== '1';
}

// ------------------------------------------------------------ circuit breakers
export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitRow {
  circuit_key: string;
  state: CircuitState;
  consecutive_failures: number;
  total_opens: number;
  opened_at: string | null;
  last_failure_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  alerted_at: string | null;
  updated_at: string;
}

export async function getCircuit(db: D1Database, circuitKey: string): Promise<CircuitRow | null> {
  const row = await db
    .prepare('SELECT * FROM circuit_breakers WHERE circuit_key = ?')
    .bind(circuitKey)
    .first<CircuitRow>()
    .catch(() => null);
  return row ?? null;
}

export async function listCircuits(db: D1Database): Promise<CircuitRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM circuit_breakers ORDER BY circuit_key')
    .all<CircuitRow>()
    .catch(() => ({ results: [] as CircuitRow[] }));
  return results ?? [];
}

export interface BreakerGate {
  allowed: boolean;
  /** True when this call is the half-open probe that tests recovery. */
  probe: boolean;
  state: CircuitState;
}

/**
 * May a call to this circuit proceed right now? An open circuit
 * whose window has elapsed flips to half_open and lets ONE probe
 * through (concurrent probes are tolerated — the outcome recording
 * is idempotent). A database failure fails OPEN (allow): the
 * breaker must never become the outage it guards against.
 */
export async function breakerGate(db: D1Database, circuitKey: string): Promise<BreakerGate> {
  try {
    const row = await getCircuit(db, circuitKey);
    if (!row || row.state === 'closed') return { allowed: true, probe: false, state: 'closed' };
    if (row.state === 'half_open') return { allowed: true, probe: true, state: 'half_open' };
    const openedAt = row.opened_at ? Date.parse(row.opened_at) : 0;
    if (Date.now() - openedAt >= BREAKER_OPEN_MS) {
      await db
        .prepare("UPDATE circuit_breakers SET state = 'half_open', updated_at = ? WHERE circuit_key = ? AND state = 'open'")
        .bind(nowIso(), circuitKey)
        .run();
      return { allowed: true, probe: true, state: 'half_open' };
    }
    return { allowed: false, probe: false, state: 'open' };
  } catch {
    return { allowed: true, probe: false, state: 'closed' };
  }
}

async function upsertCircuit(db: D1Database, row: CircuitRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO circuit_breakers (circuit_key, state, consecutive_failures, total_opens, opened_at, last_failure_at, last_success_at, last_error, alerted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (circuit_key) DO UPDATE SET state = excluded.state, consecutive_failures = excluded.consecutive_failures,
         total_opens = excluded.total_opens, opened_at = excluded.opened_at, last_failure_at = excluded.last_failure_at,
         last_success_at = excluded.last_success_at, last_error = excluded.last_error, alerted_at = excluded.alerted_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      row.circuit_key,
      row.state,
      row.consecutive_failures,
      row.total_opens,
      row.opened_at,
      row.last_failure_at,
      row.last_success_at,
      row.last_error,
      row.alerted_at,
      row.updated_at,
    )
    .run();
}

function blankCircuit(circuitKey: string): CircuitRow {
  return {
    circuit_key: circuitKey,
    state: 'closed',
    consecutive_failures: 0,
    total_opens: 0,
    opened_at: null,
    last_failure_at: null,
    last_success_at: null,
    last_error: null,
    alerted_at: null,
    updated_at: nowIso(),
  };
}

/** Record a successful call: the circuit closes (a half-open probe
 * that succeeds IS the recovery) and the failure streak resets. */
export async function breakerSuccess(db: D1Database, circuitKey: string): Promise<void> {
  try {
    const row = (await getCircuit(db, circuitKey)) ?? blankCircuit(circuitKey);
    row.state = 'closed';
    row.consecutive_failures = 0;
    row.opened_at = null;
    row.alerted_at = null;
    row.last_success_at = nowIso();
    row.updated_at = nowIso();
    await upsertCircuit(db, row);
  } catch {
    /* the breaker never breaks the call it guards */
  }
}

/** Record a failed call. A failed half-open probe reopens the
 * circuit immediately; otherwise the circuit opens when the
 * consecutive-failure streak reaches BREAKER_FAILURE_THRESHOLD. */
export async function breakerFailure(db: D1Database, circuitKey: string, error: string): Promise<void> {
  try {
    const row = (await getCircuit(db, circuitKey)) ?? blankCircuit(circuitKey);
    const now = nowIso();
    row.consecutive_failures += 1;
    row.last_failure_at = now;
    row.last_error = error.slice(0, 300);
    row.updated_at = now;
    if (row.state === 'half_open' || row.consecutive_failures >= BREAKER_FAILURE_THRESHOLD) {
      if (row.state !== 'open') row.total_opens += 1;
      row.state = 'open';
      row.opened_at = now;
      row.alerted_at = null;
    }
    await upsertCircuit(db, row);
  } catch {
    /* the breaker never breaks the call it guards */
  }
}

/** The operator's manual fuse: force a circuit open or closed.
 * Audited; used by the admin API and by the live failure drill. */
export async function setCircuitManual(
  db: D1Database,
  input: { circuitKey: string; action: 'open' | 'close'; by: string; reason?: string },
): Promise<CircuitRow> {
  const row = (await getCircuit(db, input.circuitKey)) ?? blankCircuit(input.circuitKey);
  const now = nowIso();
  if (input.action === 'open') {
    row.state = 'open';
    row.opened_at = now;
    row.total_opens += 1;
    row.alerted_at = null;
    row.last_error = `manual open by ${input.by}${input.reason ? `: ${input.reason}` : ''}`.slice(0, 300);
  } else {
    row.state = 'closed';
    row.consecutive_failures = 0;
    row.opened_at = null;
    row.alerted_at = null;
    row.last_success_at = now;
  }
  row.updated_at = now;
  await upsertCircuit(db, row);
  await appendAudit(db, {
    actorType: 'api_key',
    action: input.action === 'open' ? 'failsafe.circuit_opened_manual' : 'failsafe.circuit_closed_manual',
    entityType: 'circuit_breaker',
    entityId: input.circuitKey,
    metadata: { actor: input.by, reason: input.reason ?? null },
  }).catch(() => undefined);
  return row;
}

// ------------------------------------------------------------ the brain ladder
export type BrainMode = 'full' | 'degraded' | 'rules_only' | 'off';

export interface BrainModeInfo {
  mode: BrainMode;
  reasons: string[];
  /** Chat providers that can serve right now (configured, circuit not open). */
  serving_providers: string[];
  /** First configured provider in chain order (the primary), if any. */
  primary_provider: string | null;
  /** The mission plane's Workers AI foundation circuit. */
  foundation_circuit: CircuitState;
  kill_switch: boolean;
  checked_at: string;
}

export interface ProviderStatusLike {
  provider: string;
  status: string; // 'ready' | 'unverified_live' count as configured
}

/**
 * Compute the organization's current rung on the brain ladder.
 * Purely deterministic: kill switch -> provider configuration ->
 * circuit states. `chainOrder` decides which provider is primary.
 */
export async function computeBrainMode(
  db: D1Database,
  orgId: string,
  providers: ProviderStatusLike[],
  chainOrder: readonly string[],
): Promise<BrainModeInfo> {
  const checkedAt = nowIso();
  const foundation = await getCircuit(db, 'model:workers-ai');
  const foundationState: CircuitState = foundation?.state ?? 'closed';
  const kill = await killSwitchEngaged(db, orgId).catch(() => ({ engaged: false }));
  if (kill.engaged) {
    return {
      mode: 'off',
      reasons: ['kill_switch_engaged'],
      serving_providers: [],
      primary_provider: null,
      foundation_circuit: foundationState,
      kill_switch: true,
      checked_at: checkedAt,
    };
  }
  const configured = providers.filter((p) => p.status === 'ready' || p.status === 'unverified_live');
  const ordered = [...configured].sort((a, b) => chainOrder.indexOf(a.provider) - chainOrder.indexOf(b.provider));
  const primary = ordered[0]?.provider ?? null;
  if (!primary) {
    return {
      mode: 'rules_only',
      reasons: ['no_provider_configured'],
      serving_providers: [],
      primary_provider: null,
      foundation_circuit: foundationState,
      kill_switch: false,
      checked_at: checkedAt,
    };
  }
  const serving: string[] = [];
  const openReasons: string[] = [];
  for (const p of ordered) {
    const circuit = await getCircuit(db, `provider:${p.provider}`);
    const state = circuit?.state ?? 'closed';
    if (state === 'open') {
      // An open circuit whose window elapsed is probe-eligible: it
      // can serve (the next call is the probe), so it still counts.
      const openedAt = circuit?.opened_at ? Date.parse(circuit.opened_at) : 0;
      if (Date.now() - openedAt < BREAKER_OPEN_MS) {
        openReasons.push(`circuit_open:${p.provider}`);
        continue;
      }
    }
    serving.push(p.provider);
  }
  if (serving.length === 0) {
    return {
      mode: 'rules_only',
      reasons: [...openReasons, 'all_providers_circuit_open'],
      serving_providers: [],
      primary_provider: primary,
      foundation_circuit: foundationState,
      kill_switch: false,
      checked_at: checkedAt,
    };
  }
  const reasons: string[] = [...openReasons];
  if (!serving.includes(primary)) reasons.push(`primary_down:${primary}`);
  if (foundationState === 'open') reasons.push('foundation_circuit_open');
  return {
    mode: reasons.length > 0 ? 'degraded' : 'full',
    reasons,
    serving_providers: serving,
    primary_provider: primary,
    foundation_circuit: foundationState,
    kill_switch: false,
    checked_at: checkedAt,
  };
}

/** Record a mode TRANSITION (and only a transition) to
 * brain_mode_events + the audit chain. Returns true when the mode
 * changed. Called from the status route, the turn gate, the kill
 * switch route and the watchdog — whoever observes the change
 * first writes it; the others then see it as the current mode. */
export async function recordBrainModeIfChanged(
  db: D1Database,
  orgId: string,
  info: BrainModeInfo,
  actor: string,
): Promise<boolean> {
  const last = await db
    .prepare('SELECT to_mode FROM brain_mode_events WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .bind(orgId)
    .first<{ to_mode: string }>()
    .catch(() => null);
  if (last?.to_mode === info.mode) return false;
  await db
    .prepare('INSERT INTO brain_mode_events (id, org_id, from_mode, to_mode, reason, actor, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(
      newId(),
      orgId,
      last?.to_mode ?? null,
      info.mode,
      info.reasons.join('; ') || 'recovered',
      actor,
      JSON.stringify({ serving_providers: info.serving_providers, primary_provider: info.primary_provider, foundation_circuit: info.foundation_circuit }),
      nowIso(),
    )
    .run();
  await appendAudit(db, {
    organizationId: orgId,
    actorType: 'system',
    action: 'failsafe.brain_mode_changed',
    entityType: 'brain',
    entityId: orgId,
    metadata: { from_mode: last?.to_mode ?? null, to_mode: info.mode, reasons: info.reasons, actor },
  }).catch(() => undefined);
  return true;
}

export async function listBrainModeEvents(db: D1Database, orgId: string, limit = 10): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare('SELECT from_mode, to_mode, reason, actor, created_at FROM brain_mode_events WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .bind(orgId, limit)
    .all<Record<string, unknown>>()
    .catch(() => ({ results: [] as Record<string, unknown>[] }));
  return results ?? [];
}

// ------------------------------------------------------------ the rules rung + cache rung
/** Normalize a user question into the cache key: the same question
 * typed twice (case/punctuation/spacing aside) hits the same entry. */
export async function cacheKeyFor(text: string): Promise<string> {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return sha256Hex(normalized);
}

export interface CachedAnswer {
  answer_text: string;
  provider: string;
  model: string;
  created_at: string;
}

export async function cacheLookup(db: D1Database, orgId: string, promptHash: string): Promise<CachedAnswer | null> {
  const row = await db
    .prepare('SELECT answer_text, provider, model, created_at FROM chat_response_cache WHERE org_id = ? AND prompt_hash = ?')
    .bind(orgId, promptHash)
    .first<CachedAnswer>()
    .catch(() => null);
  return row ?? null;
}

export async function cacheStore(db: D1Database, orgId: string, promptHash: string, text: string, provider: string, model: string): Promise<void> {
  if (!text || text.length === 0) return;
  await db
    .prepare(
      `INSERT INTO chat_response_cache (org_id, prompt_hash, answer_text, provider, model, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id, prompt_hash) DO UPDATE SET answer_text = excluded.answer_text, provider = excluded.provider,
         model = excluded.model, created_at = excluded.created_at`,
    )
    .bind(orgId, promptHash, text.slice(0, CACHE_MAX_ANSWER_CHARS), provider, model, nowIso())
    .run()
    .catch(() => undefined);
}

function warsawNow(): string {
  return new Intl.DateTimeFormat('pl-PL', {
    timeZone: 'Europe/Warsaw',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date());
}

/**
 * The deterministic rules responder — the ladder's rules_only rung.
 * It never pretends to be a model: every reply names the mode, and
 * the patterns are a closed, auditable set (greeting, clock, status,
 * capabilities, thanks). Anything else gets an honest refusal with
 * the list of what still works without a model.
 */
export function rulesReply(rawText: string): { text: string; matched_rule: string } {
  const text = rawText.toLowerCase().replace(/\s+/g, ' ').trim();
  const notice = 'Działam teraz w trybie regułowym — modele językowe są chwilowo niedostępne, więc odpowiadam prostymi regułami, bez rozumienia kontekstu.';
  if (/^(cześć|czesc|hej|dzień dobry|dzien dobry|witaj|siema|elo)([\s.!?,]|$)/.test(text)) {
    return { text: `${notice} Cześć! Gdy modele wrócą, znów będę odpowiadać pełnymi zdaniami.`, matched_rule: 'greeting' };
  }
  if (/(która|ktora|jaka) (jest )?(godzina|data|pora)|godzina|dzisiaj mamy|jaki (dziś|dzis) dzień|jaki dzien/.test(text)) {
    return { text: `${notice} Teraz jest ${warsawNow()} (czas warszawski).`, matched_rule: 'clock' };
  }
  if (/status|jak działasz|jak dzialasz|tryb|dostępn|dostepn|nie działasz|nie dzialasz/.test(text)) {
    return {
      text: `${notice} Powód i przewidywany powrót zobaczysz w statusie CORE; obwody dostawców zamykają się same po udanej próbie, a zadania i pamięć działają bez zmian.`,
      matched_rule: 'status',
    };
  }
  if (/pomocy|pomóż|pomoz|co umiesz|co potrafisz|co możesz|co mozesz|funkcje|możliwości|mozliwosci/.test(text)) {
    return {
      text: `${notice} Bez modelu nadal działają: zadania Brain i ich statusy, pamięć, decyzje regułowe, status systemu oraz zapisywanie akcji do kolejki aplikacji. Wolna rozmowa wróci razem z modelami.`,
      matched_rule: 'capabilities',
    };
  }
  if (/dziękuję|dziekuje|dzięki|dzieki/.test(text)) {
    return { text: `${notice} Cała przyjemność po mojej stronie.`, matched_rule: 'thanks' };
  }
  return {
    text: `${notice} Tego pytania reguły nie obsłużą — potrzebny jest model. Twoja wiadomość jest zapisana w rozmowie; gdy modele wrócą, zadaj je proszę ponownie. W międzyczasie działają zadania, pamięć i status CORE.`,
    matched_rule: 'fallback_honest_refusal',
  };
}

// ------------------------------------------------------------ the app outbox
export interface OutboxEntryInput {
  client_id: string;
  action: string;
  payload: Record<string, unknown>;
}

export interface StoredOutboxEntry extends OutboxEntryInput {
  id: string;
  duplicate: boolean;
}

/** Store a replay batch with dedup: an entry whose (org, app,
 * client_id) already exists comes back as a duplicate and is NOT
 * stored (or dispatched) again. */
export async function storeOutboxEntries(
  db: D1Database,
  input: { orgId: string; applicationId: string; appName: string; entries: OutboxEntryInput[] },
): Promise<StoredOutboxEntry[]> {
  const stored: StoredOutboxEntry[] = [];
  for (const entry of input.entries) {
    const existing = await db
      .prepare('SELECT id FROM app_outbox WHERE org_id = ? AND application_id = ? AND client_id = ?')
      .bind(input.orgId, input.applicationId, entry.client_id)
      .first<{ id: string }>();
    if (existing) {
      stored.push({ ...entry, id: existing.id, duplicate: true });
      continue;
    }
    const id = newId();
    await db
      .prepare(
        'INSERT INTO app_outbox (id, org_id, application_id, app_name, client_id, action, payload_json, dispatch_status, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, input.orgId, input.applicationId, input.appName, entry.client_id, entry.action, JSON.stringify(entry.payload), 'stored', nowIso())
      .run();
    stored.push({ ...entry, id, duplicate: false });
  }
  return stored;
}

export async function updateOutboxDispatch(
  db: D1Database,
  id: string,
  status: 'dispatched' | 'error' | 'stored',
  ref?: string,
  error?: string,
): Promise<void> {
  await db
    .prepare('UPDATE app_outbox SET dispatch_status = ?, dispatch_ref = ?, dispatch_error = ? WHERE id = ?')
    .bind(status, ref ?? null, error ? error.slice(0, 300) : null, id)
    .run()
    .catch(() => undefined);
}

// ------------------------------------------------------------ the watchdog
/**
 * One watchdog sweep (rides the existing 15-minute cron): recompute
 * every known organization's brain mode and record transitions;
 * raise ONE audit alert per episode for circuits stuck open past
 * BREAKER_STUCK_ALERT_MS. Recovery itself is probe-driven (the
 * next real call closes a healed circuit) — the watchdog's job is
 * the record and the alarm, never a hidden repair.
 */
export async function runFailsafeWatchdog(
  db: D1Database,
  providers: ProviderStatusLike[],
  chainOrder: readonly string[],
): Promise<{ organizations: number; transitions: number; stuck_alerts: number }> {
  const { results } = await db
    .prepare('SELECT DISTINCT organization_id FROM api_keys LIMIT 200')
    .all<{ organization_id: string }>()
    .catch(() => ({ results: [] as { organization_id: string }[] }));
  let transitions = 0;
  for (const row of results ?? []) {
    const info = await computeBrainMode(db, row.organization_id, providers, chainOrder).catch(() => null);
    if (info && (await recordBrainModeIfChanged(db, row.organization_id, info, 'watchdog').catch(() => false))) transitions += 1;
  }
  let stuckAlerts = 0;
  for (const circuit of await listCircuits(db)) {
    if (circuit.state !== 'open' || !circuit.opened_at) continue;
    const openAge = Date.now() - Date.parse(circuit.opened_at);
    const alreadyAlerted = circuit.alerted_at !== null && circuit.opened_at !== null && circuit.alerted_at >= circuit.opened_at;
    if (openAge >= BREAKER_STUCK_ALERT_MS && !alreadyAlerted) {
      await appendAudit(db, {
        actorType: 'system',
        action: 'failsafe.circuit_stuck_open',
        entityType: 'circuit_breaker',
        entityId: circuit.circuit_key,
        metadata: { opened_at: circuit.opened_at, open_age_ms: openAge, last_error: circuit.last_error, total_opens: circuit.total_opens },
      }).catch(() => undefined);
      await db
        .prepare('UPDATE circuit_breakers SET alerted_at = ? WHERE circuit_key = ?')
        .bind(nowIso(), circuit.circuit_key)
        .run()
        .catch(() => undefined);
      stuckAlerts += 1;
    }
  }
  return { organizations: (results ?? []).length, transitions, stuck_alerts: stuckAlerts };
}
