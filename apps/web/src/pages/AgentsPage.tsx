import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, Skeleton } from '@radar/ui';
import { api, type AgentDto, type BudgetDto, type ProposalDto, type UsageDto } from '../api.js';

interface ArenaDto {
  status: string;
  strategy: string[];
  providers: { provider: string; configured: boolean; breaker: string }[];
  model_calls_total: number;
  benchmarks_note: string;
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

  const load = useCallback(async () => {
    try {
      const [a, ar, u, au, p] = await Promise.all([
        api<{ items: AgentDto[] }>('/v1/agents'),
        api<ArenaDto>('/v1/model-arena'),
        api<UsageDto>('/v1/usage'),
        api<AutonomyDto>('/v1/security/autonomy'),
        api<{ items: ProposalDto[] }>('/v1/learning/proposals'),
      ]);
      setAgents(a.items);
      setArena(ar);
      setUsage(u);
      setAutonomy(au);
      setProposals(p.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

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
        <h1 style={{ marginTop: 0, fontSize: 19 }}>{pl ? 'Agenci NEXUS (17 kontraktów)' : 'NEXUS agents (17 contracts)'}</h1>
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
            <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{arena.benchmarks_note}</p>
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
                    <li key={b.id}>
                      {b.scope}/{b.period}: limit {b.limit_amount} {b.currency}
                      {b.spent !== undefined ? ` · ${pl ? 'wydano' : 'spent'} ${b.spent}` : ''} · hard stop: {String(b.hard_stop)}
                    </li>
                  ))}
                </ul>
              )}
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
