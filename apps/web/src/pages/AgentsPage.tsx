import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, Skeleton } from '@radar/ui';
import {
  api,
  type AgentDto,
  type BenchmarkDto,
  type BudgetDto,
  type ModelPolicyDto,
  type ModelStatItemDto,
  type ProposalDto,
  type UsageDto,
} from '../api.js';

interface ArenaDto {
  status: string;
  strategy: string[];
  providers: { provider: string; configured: boolean; breaker: string }[];
  model_calls_total: number;
  benchmarks_note: string;
  benchmarks?: { results_total: number; succeeded: number; last_run_at: string | null };
  policies?: { approved: number; pending: number; denied: number };
  paid_adapter?: {
    provider: string;
    status: string;
    note: string;
    pyramid?: Record<string, string>;
    models?: { id: string; pyramid_tier: string | null }[];
  };
}

/** Pyramid tier of a meta-muse model (client-side mirror of the verified
 * contract; other providers' models have no pyramid tier). */
function pyramidTierOf(provider: string, modelRef: string): string | null {
  if (provider !== 'meta-muse') return null;
  if (modelRef === 'muse-ember-1.1') return 'worker';
  if (modelRef === 'muse-spark-1.3') return 'supervisor';
  if (modelRef === 'muse-wonder-1.0') return 'coordinator';
  return null;
}

interface AutonomyDto {
  autonomy_level: number;
  kill_switch: boolean;
  note: string;
}

/**
 * NEXUS panel (Phase 3): agent contracts with honest runtime statuses,
 * Model Arena status (unconfigured without keys — stated plainly), usage
 * and budgets, autonomy level + kill switch, and controlled-learning
 * proposals. Nothing here pretends a provider or benchmark exists when
 * it does not.
 */
export function AgentsPage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [agents, setAgents] = useState<AgentDto[] | null>(null);
  const [arena, setArena] = useState<ArenaDto | null>(null);
  const [usage, setUsage] = useState<UsageDto | null>(null);
  const [autonomy, setAutonomy] = useState<AutonomyDto | null>(null);
  const [proposals, setProposals] = useState<ProposalDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [budgetAmount, setBudgetAmount] = useState('5.00');
  const [proposalName, setProposalName] = useState('');
  const [disableCritic, setDisableCritic] = useState(true);
  const [testPrompt, setTestPrompt] = useState('');
  const [testResult, setTestResult] = useState<string | null>(null);
  const [policies, setPolicies] = useState<ModelPolicyDto[]>([]);
  const [modelStats, setModelStats] = useState<ModelStatItemDto[]>([]);
  const [benchmarks, setBenchmarks] = useState<BenchmarkDto[]>([]);
  const [benchRunNote, setBenchRunNote] = useState<string | null>(null);
  const [policyForm, setPolicyForm] = useState({ provider: 'openrouter', model_ref: '', decision: 'approved', max_data_class: 'internal', dpa_verified: false });

  const load = useCallback(async () => {
    try {
      const [a, ar, u, au, p, pol, ms, bm] = await Promise.all([
        api<{ items: AgentDto[] }>('/v1/agents'),
        api<ArenaDto>('/v1/model-arena'),
        api<UsageDto>('/v1/usage'),
        api<AutonomyDto>('/v1/security/autonomy'),
        api<{ items: ProposalDto[] }>('/v1/learning/proposals'),
        api<{ items: ModelPolicyDto[] }>('/v1/model-policies'),
        api<{ items: ModelStatItemDto[] }>('/v1/models/stats'),
        api<{ items: BenchmarkDto[] }>('/v1/model-benchmarks'),
      ]);
      setAgents(a.items);
      setArena(ar);
      setUsage(u);
      setAutonomy(au);
      setProposals(p.items);
      setPolicies(pol.items);
      setModelStats(ms.items);
      setBenchmarks(bm.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  async function runBenchmarks() {
    setBenchRunNote(null);
    try {
      const res = await api<{ status: string; results_created: number; skipped_blocked: number; note: string }>('/v1/model-benchmarks/run', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setBenchRunNote(
        res.status === 'no_configured_models'
          ? pl
            ? 'Brak skonfigurowanych modeli (no_configured_models) — benchmark nie został uruchomiony i nie zapisano żadnych wyników.'
            : 'No configured models (no_configured_models) — the benchmark did not run and zero results were recorded.'
          : `${res.status}: ${pl ? 'wyników' : 'results'} ${res.results_created}, ${pl ? 'pominiętych przez bramki' : 'skipped by gates'} ${res.skipped_blocked}. ${res.note}`,
      );
    } catch (e) {
      setBenchRunNote(e instanceof Error ? e.message : String(e));
    }
    await load();
  }

  useEffect(() => {
    void load();
  }, [load]);

  async function mutate(path: string, method: string, body: unknown) {
    setError(null);
    try {
      await api(path, { method, body: JSON.stringify(body) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function runTest() {
    setTestResult(null);
    try {
      const res = await api<{ text: string; model: string; stage: string; cost_amount: number }>(
        '/v1/model-arena/test-run',
        { method: 'POST', body: JSON.stringify({ prompt: testPrompt }) },
      );
      setTestResult(`${res.model} · stage ${res.stage} · koszt ${res.cost_amount} · ${res.text.slice(0, 200)}`);
    } catch (e) {
      setTestResult(e instanceof Error ? e.message : String(e));
    }
    await load();
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      {error ? <ErrorState title={pl ? 'Błąd' : 'Error'} body={error} retry={() => void load()} /> : null}

      <Card>
        <h1 style={{ marginTop: 0, fontSize: 19 }}>{pl ? 'Agenci NEXUS (22 kontrakty)' : 'NEXUS agents (22 contracts)'}</h1>
        {agents === null ? (
          <Skeleton lines={5} />
        ) : (
          <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit,minmax(300px,1fr))' }}>
            {agents.map((a) => (
              <div key={a.id} style={{ border: '1px solid var(--radar-border)', borderRadius: 12, padding: 12 }}>
                <div style={{ fontWeight: 700 }}>
                  {a.id} <span style={{ color: 'var(--radar-muted)', fontWeight: 400 }}>v{a.version}</span>{' '}
                  <span
                    style={{
                      color: a.runtime_status === 'active' ? 'var(--radar-success, green)' : a.runtime_status === 'skeleton' ? 'var(--radar-warning)' : 'var(--radar-muted)',
                      fontSize: 13,
                    }}
                  >
                    {a.runtime_status}
                    {a.provider_phase ? ` · ${pl ? 'providerzy: Faza' : 'providers: Phase'} ${a.provider_phase}` : ''}
                  </span>
                </div>
                <div style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{a.description}</div>
                <div style={{ fontSize: 12, marginTop: 6 }}>
                  {pl ? 'Narzędzia' : 'Tools'}: {a.tools.join(', ') || '—'} · {pl ? 'limit kosztu kroku' : 'step cost limit'}: {a.cost_limit.amount} {a.cost_limit.currency} · timeout {a.timeout_ms} ms · max {a.max_iterations} iter.
                </div>
                <div style={{ fontSize: 12, marginTop: 4 }}>
                  {pl ? 'Piramida Muse' : 'Muse pyramid'}: <strong>{a.pyramid_tier}</strong>
                  {' · '}
                  {a.pyramid_tier === 'worker'
                    ? 'muse-ember-1.1'
                    : a.pyramid_tier === 'supervisor'
                      ? 'muse-spark-1.3'
                      : 'muse-wonder-1.0'}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>NEXUS MODEL ARENA — router</h2>
        {arena === null ? (
          <Skeleton lines={3} />
        ) : (
          <>
            <p>
              {pl ? 'Status routera' : 'Router status'}: <strong>{arena.status}</strong>
              {arena.status === 'unconfigured'
                ? pl
                  ? ' — brak klucza OPENROUTER_API_KEY / OPENAI_API_KEY. Misje działają w trybie bez AI (planner regułowy); wywołania modeli zwracają provider_not_configured.'
                  : ' — no OPENROUTER_API_KEY / OPENAI_API_KEY. Missions run in no-AI mode (rule-based planner); model calls return provider_not_configured.'
                : ''}
            </p>
            <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
              {pl ? 'Strategia' : 'Strategy'}: {arena.strategy.join(' → ')} · {pl ? 'wywołań w ledgerze' : 'ledger calls'}: {arena.model_calls_total}
            </p>
            {arena.paid_adapter ? (
              <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                Meta Model API (meta-muse): <strong>{arena.paid_adapter.status}</strong>
                {arena.paid_adapter.models
                  ? ` · ${arena.paid_adapter.models.map((m) => `${m.id} (${pl ? 'piramida' : 'pyramid'}: ${m.pyramid_tier ?? '—'})`).join(' · ')}`
                  : ''}
                <br />
                {arena.paid_adapter.note}
              </p>
            ) : null}
            <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{arena.benchmarks_note}</p>
            {arena.benchmarks ? (
              <p style={{ fontSize: 13 }}>
                {pl ? 'Wyniki benchmarków w bazie' : 'Benchmark results recorded'}: {arena.benchmarks.results_total} (
                {pl ? 'sukcesy' : 'succeeded'}: {arena.benchmarks.succeeded})
                {arena.policies
                  ? ` · ${pl ? 'polityki' : 'policies'}: approved ${arena.policies.approved} / pending ${arena.policies.pending} / denied ${arena.policies.denied}`
                  : ''}
              </p>
            ) : null}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                aria-label={pl ? 'Zapytanie testowe routera' : 'Router test prompt'}
                value={testPrompt}
                onChange={(e) => setTestPrompt(e.target.value)}
                placeholder={pl ? 'Zapytanie testowe…' : 'Test prompt…'}
                style={{ minHeight: 40, flex: '1 1 240px' }}
              />
              <Button variant="secondary" onClick={() => void runTest()} disabled={!testPrompt.trim()}>
                {pl ? 'Test routera' : 'Router test run'}
              </Button>
            </div>
            {testResult ? <p role="status" style={{ fontSize: 13 }}>{testResult}</p> : null}
          </>
        )}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>
          {pl ? 'Modele: polityki danych i statystyki z ledgeru (Etap 6)' : 'Models: data policies & ledger statistics (Stage 6)'}
        </h2>
        <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
          {pl
            ? 'Model bez zatwierdzonej polityki otrzymuje wyłącznie dane publiczne. Dane wewnętrzne wymagają decyzji operatora, poufne — dodatkowo klasy confidential i zweryfikowanej podstawy DPA. Modele free nigdy nie dostają danych poufnych. Statystyki i scoring liczone są wyłącznie z zapisanych wywołań; poniżej 10 wywołań model ma status insufficient_data i nie ma score.'
            : 'A model without an approved policy receives public data only. Internal data requires an operator decision; confidential additionally requires the confidential class and a verified DPA basis. Free models never receive confidential data. Statistics and scores are computed only from recorded calls; below 10 calls a model is insufficient_data and has no score.'}
        </p>
        {modelStats.length === 0 ? (
          <EmptyState
            title={pl ? 'Brak danych o modelach' : 'No model data'}
            body={pl ? 'Katalog jest pusty (brak skonfigurowanego providera) i ledger nie zawiera wywołań.' : 'The catalog is empty (no configured provider) and the ledger has no calls.'}
          />
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', fontSize: 13, minWidth: 640 }}>
              <thead>
                <tr>
                  {['Model', pl ? 'Polityka' : 'Policy', pl ? 'Wywołania' : 'Calls', 'Success', 'p95', pl ? 'Śr. koszt' : 'Avg cost', 'Score'].map((h) => (
                    <th key={h} style={{ textAlign: 'left', padding: '4px 8px', borderBottom: '1px solid var(--radar-border)' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {modelStats.map((s) => {
                  const policy = policies.find((p) => p.provider === s.provider && p.model_ref === s.modelRef);
                  return (
                    <tr key={`${s.provider}/${s.modelRef}`}>
                      <td style={{ padding: '4px 8px' }}>
                        {s.provider}/{s.modelRef}
                        {pyramidTierOf(s.provider, s.modelRef ?? '')
                          ? <div style={{ fontSize: 12 }}>{pl ? 'piramida Muse' : 'Muse pyramid'}: {pyramidTierOf(s.provider, s.modelRef ?? '')}</div>
                          : null}
                        {s.excluded_reason ? <div style={{ color: 'var(--radar-warning)', fontSize: 12 }}>{s.excluded_reason}</div> : null}
                      </td>
                      <td style={{ padding: '4px 8px' }}>
                        {policy ? `${policy.decision} · max ${policy.max_data_class}${policy.dpa_verified ? ' · DPA ✓' : ''}` : pl ? 'niezarejestrowany (tylko publiczne)' : 'unregistered (public only)'}
                      </td>
                      <td style={{ padding: '4px 8px' }}>{s.stats?.calls ?? 0}</td>
                      <td style={{ padding: '4px 8px' }}>{s.stats?.success_rate != null ? `${Math.round(s.stats.success_rate * 100)}%` : '—'}</td>
                      <td style={{ padding: '4px 8px' }}>{s.stats?.p95_latency_ms != null ? `${s.stats.p95_latency_ms} ms` : '—'}</td>
                      <td style={{ padding: '4px 8px' }}>{s.stats?.avg_cost != null ? s.stats.avg_cost : '—'}</td>
                      <td style={{ padding: '4px 8px' }}>{s.insufficient_data ? 'insufficient_data' : s.score?.toFixed(3)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <input aria-label="Provider" value={policyForm.provider} onChange={(e) => setPolicyForm({ ...policyForm, provider: e.target.value })} style={{ minHeight: 40, width: 130 }} />
          <input
            aria-label={pl ? 'Identyfikator modelu (model_ref)' : 'Model reference'}
            value={policyForm.model_ref}
            onChange={(e) => setPolicyForm({ ...policyForm, model_ref: e.target.value })}
            placeholder="vendor/model"
            style={{ minHeight: 40, flex: '1 1 180px' }}
          />
          <select aria-label={pl ? 'Decyzja' : 'Decision'} value={policyForm.decision} onChange={(e) => setPolicyForm({ ...policyForm, decision: e.target.value })} style={{ minHeight: 40 }}>
            <option value="approved">approved</option>
            <option value="pending">pending</option>
            <option value="denied">denied</option>
          </select>
          <select aria-label={pl ? 'Maks. klasa danych' : 'Max data class'} value={policyForm.max_data_class} onChange={(e) => setPolicyForm({ ...policyForm, max_data_class: e.target.value })} style={{ minHeight: 40 }}>
            <option value="public">public</option>
            <option value="internal">internal</option>
            <option value="confidential">confidential</option>
          </select>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
            <input type="checkbox" checked={policyForm.dpa_verified} onChange={(e) => setPolicyForm({ ...policyForm, dpa_verified: e.target.checked })} />
            DPA {pl ? 'zweryfikowane' : 'verified'}
          </label>
          <Button
            variant="secondary"
            disabled={!policyForm.model_ref.trim()}
            onClick={() => void mutate('/v1/model-policies', 'PUT', { ...policyForm, dpa_note: 'Decision recorded from the Model Arena (admin).' })}
          >
            {pl ? 'Zapisz politykę (admin)' : 'Save policy (admin)'}
          </Button>
        </div>
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Benchmarki Model Arena' : 'Model Arena benchmarks'}</h2>
        {benchmarks.length === 0 ? (
          <EmptyState
            title={pl ? 'Brak danych benchmarkowych' : 'No benchmark data'}
            body={
              pl
                ? 'Żaden benchmark jeszcze nie został uruchomiony na skonfigurowanym adapterze. Bez kluczy API uruchomienie zwraca no_configured_models i nie zapisuje wyników.'
                : 'No benchmark has run against a configured adapter yet. Without API keys a run returns no_configured_models and records nothing.'
            }
          />
        ) : (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            {benchmarks.slice(0, 20).map((b) => (
              <li key={b.id}>
                {b.provider}/{b.model_ref} · {b.task_key}: {b.error_code ? `błąd ${b.error_code}` : b.success ? 'sukces' : 'niezgodność z oczekiwaniem'} · schema {b.schema_valid ? 'OK' : 'FAIL'} · {b.latency_ms} ms · {b.cost_amount} USD
              </li>
            ))}
          </ul>
        )}
        <div style={{ marginTop: 10 }}>
          <Button variant="secondary" onClick={() => void runBenchmarks()}>
            {pl ? 'Uruchom benchmarki (admin)' : 'Run benchmarks (admin)'}
          </Button>
          {benchRunNote ? <p role="status" style={{ fontSize: 13 }}>{benchRunNote}</p> : null}
        </div>
      </Card>

      <div style={{ display: 'grid', gap: 20, gridTemplateColumns: 'repeat(auto-fit,minmax(300px,1fr))' }}>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Zużycie i budżety' : 'Usage & budgets'}</h2>
          {usage === null ? (
            <Skeleton lines={3} />
          ) : (
            <>
              <p style={{ fontSize: 13 }}>
                {pl ? 'Wywołania modeli w tym miesiącu' : 'Model calls this month'}: {usage.model_calls.count} · {pl ? 'koszt' : 'cost'} {usage.model_calls.cost_amount} USD · tokeny {usage.model_calls.tokens_in}/{usage.model_calls.tokens_out}
              </p>
              {usage.budgets.length === 0 ? (
                <EmptyState title={pl ? 'Brak budżetów' : 'No budgets'} body={pl ? 'Ustaw budżet organizacji, aby router blokował wywołania przed przekroczeniem kosztu.' : 'Set an organization budget so the router blocks calls before the cost is incurred.'} />
              ) : (
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
                  {usage.budgets.map((b: BudgetDto) => (
                    <li key={b.id} style={{ marginBottom: 6 }}>
                      {b.scope}
                      {b.scope_ref ? `/${b.scope_ref}` : ''}/{b.period}: limit {b.limit_amount} {b.currency}
                      {b.spent != null ? ` · ${pl ? 'wydano' : 'spent'} ${b.spent}` : ''} · hard stop: {String(b.hard_stop)}
                      {b.utilization_pct != null ? (
                        <span style={{ display: 'block', background: 'var(--radar-border)', borderRadius: 4, height: 6, maxWidth: 260, marginTop: 3 }}>
                          <span
                            style={{
                              display: 'block',
                              height: 6,
                              borderRadius: 4,
                              width: `${Math.min(100, b.utilization_pct)}%`,
                              background: b.utilization_pct >= 90 ? 'var(--radar-danger, red)' : b.utilization_pct >= 70 ? 'var(--radar-warning)' : 'var(--radar-success, green)',
                            }}
                          />
                        </span>
                      ) : null}
                      {b.utilization_pct != null ? <span style={{ fontSize: 12, color: 'var(--radar-muted)' }}>{b.utilization_pct}%</span> : null}
                    </li>
                  ))}
                </ul>
              )}
              {usage.forecast ? (
                <p style={{ fontSize: 13 }}>
                  {pl ? 'Prognoza kosztu na koniec miesiąca' : 'End-of-month cost forecast'}: {usage.forecast.projected_month_cost} USD
                  {usage.forecast.insufficient_data
                    ? ` · insufficient_data (${pl ? 'dni z danymi' : 'days of data'}: ${usage.forecast.sample_days})`
                    : ` (${pl ? 'dni z danymi' : 'days of data'}: ${usage.forecast.sample_days})`}
                </p>
              ) : null}
              {usage.by_model && usage.by_model.length > 0 ? (
                <p style={{ fontSize: 13 }}>
                  {pl ? 'Koszt wg modelu' : 'Cost by model'}:{' '}
                  {usage.by_model.map((r) => `${r.key}: ${r.cost_amount}`).join(' · ')}
                </p>
              ) : null}
              {usage.by_agent && usage.by_agent.length > 0 ? (
                <p style={{ fontSize: 13 }}>
                  {pl ? 'Koszt wg agenta' : 'Cost by agent'}: {usage.by_agent.map((r) => `${r.key}: ${r.cost_amount}`).join(' · ')}
                  {usage.by_mode && usage.by_mode.length > 0 ? ` · ${pl ? 'wg trybu' : 'by mode'}: ${usage.by_mode.map((r) => `${r.key}: ${r.cost_amount}`).join(' · ')}` : ''}
                </p>
              ) : null}
              <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                <input aria-label={pl ? 'Limit budżetu miesięcznego (USD)' : 'Monthly budget limit (USD)'} value={budgetAmount} onChange={(e) => setBudgetAmount(e.target.value)} style={{ minHeight: 40, width: 120 }} />
                <Button
                  variant="secondary"
                  onClick={() => void mutate('/v1/usage/budgets', 'PUT', { scope: 'org', period: 'monthly', limit_amount: budgetAmount, currency: 'USD', hard_stop: true })}
                >
                  {pl ? 'Ustaw budżet org (admin)' : 'Set org budget (admin)'}
                </Button>
              </div>
              <p style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
                {pl ? 'Agent nigdy nie podnosi własnego budżetu — robi to tylko użytkownik.' : 'An agent never raises its own budget — only a user can.'}
              </p>
            </>
          )}
        </Card>

        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Autonomia i kill switch' : 'Autonomy & kill switch'}</h2>
          {autonomy === null ? (
            <Skeleton lines={3} />
          ) : (
            <>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
                {pl ? 'Poziom autonomii (0–5)' : 'Autonomy level (0–5)'}
                <select
                  aria-label={pl ? 'Poziom autonomii' : 'Autonomy level'}
                  value={autonomy.autonomy_level}
                  onChange={(e) => void mutate('/v1/security/autonomy', 'PUT', { autonomy_level: Number(e.target.value) })}
                  style={{ minHeight: 36 }}
                >
                  {[0, 1, 2, 3, 4, 5].map((lvl) => (
                    <option key={lvl} value={lvl}>
                      {lvl}
                    </option>
                  ))}
                </select>
              </label>
              <p style={{ fontSize: 12, color: 'var(--radar-muted)' }}>{autonomy.note}</p>
              <Button
                variant={autonomy.kill_switch ? 'primary' : 'danger'}
                onClick={() => void mutate('/v1/security/kill-switch', 'POST', { active: !autonomy.kill_switch })}
              >
                {autonomy.kill_switch
                  ? pl
                    ? 'Kill switch AKTYWNY — wyłącz (owner)'
                    : 'Kill switch ACTIVE — turn off (owner)'
                  : pl
                    ? 'Włącz kill switch (owner)'
                    : 'Activate kill switch (owner)'}
              </Button>
            </>
          )}
        </Card>
      </div>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Controlled Learning — propozycje strategii planowania' : 'Controlled Learning — planning strategy proposals'}</h2>
        <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
          {pl
            ? 'Propozycja niczego nie zmienia do decyzji użytkownika. Zatwierdzenie tworzy nową wersję strategii planowania (rollback dostępny); budżety i uprawnienia są poza schematem propozycji.'
            : 'A proposal changes nothing until a user decides. Approval creates a new planning strategy version (rollback available); budgets and permissions are outside the proposal schema.'}
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
          <input aria-label={pl ? 'Nazwa propozycji' : 'Proposal name'} value={proposalName} onChange={(e) => setProposalName(e.target.value)} placeholder={pl ? 'Nazwa propozycji…' : 'Proposal name…'} style={{ minHeight: 40, flex: '1 1 220px' }} />
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
            <input type="checkbox" checked={disableCritic} onChange={(e) => setDisableCritic(e.target.checked)} />
            critic_enabled = false
          </label>
          <Button
            variant="secondary"
            disabled={!proposalName.trim()}
            onClick={() =>
              void mutate('/v1/learning/proposals', 'POST', {
                name: proposalName,
                hypothesis: 'Manual proposal from the Control Center',
                config: { critic_enabled: !disableCritic },
                risk: '',
              })
            }
          >
            {pl ? 'Zaproponuj' : 'Propose'}
          </Button>
          <Button variant="secondary" onClick={() => void mutate('/v1/learning/strategies/rollback', 'POST', {})}>
            {pl ? 'Rollback strategii' : 'Strategy rollback'}
          </Button>
        </div>
        {proposals.length === 0 ? (
          <EmptyState title={pl ? 'Brak propozycji' : 'No proposals'} />
        ) : (
          <ul style={{ display: 'grid', gap: 8, listStyle: 'none', margin: 0, padding: 0 }}>
            {proposals.map((p) => (
              <li key={p.id} style={{ border: '1px solid var(--radar-border)', borderRadius: 12, padding: 12 }}>
                <div style={{ fontWeight: 600 }}>
                  {p.name} <span style={{ color: 'var(--radar-muted)' }}>· {p.status}</span>
                </div>
                <div style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                  {JSON.stringify(p.config)} · {pl ? 'proponuje' : 'proposed by'} {p.proposed_by}
                </div>
                {p.status === 'proposed' ? (
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    <Button variant="primary" onClick={() => void mutate(`/v1/learning/proposals/${p.id}/decide`, 'POST', { decision: 'approved' })}>
                      {pl ? 'Zatwierdź i zastosuj' : 'Approve & apply'}
                    </Button>
                    <Button variant="danger" onClick={() => void mutate(`/v1/learning/proposals/${p.id}/decide`, 'POST', { decision: 'rejected' })}>
                      {pl ? 'Odrzuć' : 'Reject'}
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
