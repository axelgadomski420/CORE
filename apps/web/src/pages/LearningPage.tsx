import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, Skeleton } from '@radar/ui';
import {
  api,
  type FailureDto,
  type LearningMetricsDto,
  type MemoryDto,
  type RateDto,
  type RegressionCaseDto,
} from '../api.js';

const CYCLE = [
  'detected', 'classified', 'reproduced', 'root_cause', 'hypotheses',
  'solution_proposed', 'verified', 'regression_created', 'resolved', 'monitored',
];

function Rate(props: { rate: RateDto; pl: boolean }) {
  const { rate } = props;
  if (rate.value === null) {
    return <span style={{ color: 'var(--radar-muted)' }}>— (brak danych / no data)</span>;
  }
  return (
    <span>
      {(rate.value * 100).toFixed(1)}%
      {rate.insufficient_data ? (
        <span style={{ color: 'var(--radar-warning)', fontSize: 12 }}>
          {' '}· insufficient data (n={rate.sample})
        </span>
      ) : (
        <span style={{ color: 'var(--radar-muted)', fontSize: 12 }}> (n={rate.sample})</span>
      )}
    </span>
  );
}

/**
 * NEXUS LEARNING ENGINE panel (Etap 4): Failure Memory with the explicit
 * learning cycle, solution attempts (ineffective ones included — they are
 * first-class data), executable DATA regression cases (not generated code),
 * layered memory with the anonymized global engineering layer, and
 * evaluation metrics computed only from recorded data. Small samples are
 * flagged "insufficient data" instead of pretending to be percentages of
 * record. Learning through an LLM does not exist here: the router has no
 * keys, so classification and statistics are deterministic/rule-based.
 */
export function LearningPage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [failures, setFailures] = useState<FailureDto[] | null>(null);
  const [selected, setSelected] = useState<FailureDto | null>(null);
  const [metrics, setMetrics] = useState<LearningMetricsDto | null>(null);
  const [cases, setCases] = useState<RegressionCaseDto[]>([]);
  const [memories, setMemories] = useState<MemoryDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [suiteResult, setSuiteResult] = useState<string | null>(null);
  const [attemptStrategy, setAttemptStrategy] = useState('');
  const [attemptOutcome, setAttemptOutcome] = useState<'succeeded' | 'failed' | 'partial' | 'abandoned'>('failed');
  const [hypothesisText, setHypothesisText] = useState('');
  const [justification, setJustification] = useState('');
  const [transitionTo, setTransitionTo] = useState('classified');

  const load = useCallback(async () => {
    try {
      const [f, m, c, mem] = await Promise.all([
        api<{ items: FailureDto[] }>('/v1/learning/failures'),
        api<LearningMetricsDto>('/v1/learning/metrics'),
        api<{ items: RegressionCaseDto[] }>('/v1/learning/regression-cases'),
        api<{ items: MemoryDto[] }>('/v1/learning/memories'),
      ]);
      setFailures(f.items);
      setMetrics(m);
      setCases(c.items);
      setMemories(mem.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function openFailure(id: string) {
    try {
      const detail = await api<FailureDto>(`/v1/learning/failures/${id}`);
      setSelected(detail);
      const idx = CYCLE.indexOf(detail.cycle_state);
      setTransitionTo(CYCLE[Math.min(idx + 1, CYCLE.length - 1)] ?? 'classified');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function mutate(path: string, body: unknown, refreshFailure = true) {
    setError(null);
    try {
      await api(path, { method: 'POST', body: JSON.stringify(body) });
      await load();
      if (refreshFailure && selected) await openFailure(selected.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function runSuite() {
    setSuiteResult(null);
    try {
      const res = await api<{ total: number; passed: number; failed: number }>('/v1/learning/regression-cases/run-suite', {
        method: 'POST',
        body: '{}',
      });
      setSuiteResult(`${pl ? 'Przypadki' : 'Cases'}: ${res.total} · pass: ${res.passed} · fail: ${res.failed}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      {error ? <ErrorState title={pl ? 'Błąd' : 'Error'} body={error} retry={() => void load()} /> : null}

      <Card>
        <h1 style={{ marginTop: 0, fontSize: 19 }}>{pl ? 'Learning Engine — Failure Memory i ewaluacja' : 'Learning Engine — Failure Memory & evaluation'}</h1>
        <p style={{ fontSize: 13, color: 'var(--radar-muted)', marginTop: 0 }}>
          {pl
            ? 'Uczenie jest deterministyczne i regułowe (router bez kluczy — brak uczenia przez LLM). Nieskuteczne próby są danymi pierwszej klasy. Przypadki regresyjne to wykonywalne scenariusze danych, nie generowany kod.'
            : 'Learning is deterministic and rule-based (router without keys — no LLM learning). Ineffective attempts are first-class data. Regression cases are executable data scenarios, not generated code.'}
        </p>
        {metrics === null ? (
          <Skeleton lines={4} />
        ) : (
          <div style={{ display: 'grid', gap: 6, fontSize: 14 }}>
            <div>
              {pl ? 'Porażki' : 'Failures'}: {metrics.failures.total} · {pl ? 'rozwiązane' : 'resolved'}: {metrics.failures.resolved} ·{' '}
              {pl ? 'nawroty (recurrence)' : 'recurrence'}: <Rate rate={metrics.failures.recurrence_rate} pl={pl} />
            </div>
            <div>
              {pl ? 'Skuteczność rozwiązań (próby)' : 'Solution success (attempts)'}: <Rate rate={metrics.solutions.success_rate} pl={pl} /> (
              {metrics.solutions.attempts_succeeded}/{metrics.solutions.attempts_total})
            </div>
            <div>
              {pl ? 'Fałszywe hipotezy' : 'False hypotheses'}: <Rate rate={metrics.hypotheses.false_hypothesis_rate} pl={pl} />
            </div>
            <div>
              {pl ? 'Regresje — odsetek fail' : 'Regression failure rate'}: <Rate rate={metrics.regression.failure_rate} pl={pl} /> ({metrics.regression.cases}{' '}
              {pl ? 'przypadków' : 'cases'}, {metrics.regression.runs} {pl ? 'uruchomień' : 'runs'})
            </div>
            {metrics.templates.length > 0 ? (
              <div>
                {pl ? 'Szablony' : 'Templates'}:{' '}
                {metrics.templates
                  .map(
                    (tmpl) =>
                      `${tmpl.template}: ${tmpl.completed}/${tmpl.missions} ${pl ? 'ukończonych' : 'completed'}, feedback useful ${
                        tmpl.feedback_useful_rate.value === null ? '—' : `${(tmpl.feedback_useful_rate.value * 100).toFixed(0)}%`
                      }${tmpl.feedback_useful_rate.insufficient_data ? ' (insufficient data)' : ''}`,
                  )
                  .join(' · ')}
              </div>
            ) : null}
            {metrics.agents.length > 0 ? (
              <div style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                {pl ? 'Agenci' : 'Agents'}:{' '}
                {metrics.agents
                  .map((a) => `${a.agent_id} ${a.succeeded}/${a.runs}${a.success_rate.insufficient_data ? ' (insufficient data)' : ''}`)
                  .join(' · ')}
              </div>
            ) : null}
            <p style={{ fontSize: 12, color: 'var(--radar-muted)', margin: 0 }}>{metrics.note}</p>
          </div>
        )}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Porażki (Failure Memory)' : 'Failures (Failure Memory)'}</h2>
        {failures === null ? (
          <Skeleton lines={4} />
        ) : failures.length === 0 ? (
          <EmptyState
            title={pl ? 'Brak porażek' : 'No failures'}
            body={pl ? 'Silnik zapisuje tu kroki dead oraz odrzucone walidacje raportów; deduplikacja po fingerprint.' : 'The engine records dead steps and rejected report validations here; deduplicated by fingerprint.'}
          />
        ) : (
          <ul style={{ display: 'grid', gap: 8, listStyle: 'none', margin: 0, padding: 0 }}>
            {failures.map((f) => (
              <li key={f.id} style={{ border: '1px solid var(--radar-border)', borderRadius: 12, padding: 12 }}>
                <div style={{ fontWeight: 600 }}>
                  {f.agent_id}/{f.step_key ?? '—'} <span style={{ color: 'var(--radar-warning)' }}>[{f.error_class}]</span>{' '}
                  <span style={{ color: 'var(--radar-muted)', fontWeight: 400 }}>
                    · {pl ? 'cykl' : 'cycle'}: {f.cycle_state} · ×{f.occurrence_count} · {pl ? 'ostatnio' : 'last'} {new Date(f.last_seen_at).toLocaleString()}
                  </span>
                </div>
                <div style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{f.description}</div>
                <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
                  fingerprint {f.fingerprint.slice(0, 16)}… · strategy {f.strategy_key}
                  {f.retry_justification ? ` · ${pl ? 'uzasadnienie ponowienia' : 'retry justified'}: ${f.retry_justification}` : ''}
                </div>
                <div style={{ marginTop: 8 }}>
                  <Button variant="secondary" onClick={() => void openFailure(f.id)}>
                    {pl ? 'Szczegóły i cykl uczenia' : 'Details & learning cycle'}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {selected ? (
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>
            {selected.agent_id}/{selected.step_key ?? '—'} — {pl ? 'cykl uczenia' : 'learning cycle'}: {selected.cycle_state}
          </h2>
          <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
            {pl ? 'Przyczyna' : 'Root cause'}: {selected.root_cause ?? '—'} ({selected.root_cause_status}) · {pl ? 'rozwiązanie' : 'solution'}:{' '}
            {selected.solution ?? '—'}
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <select aria-label={pl ? 'Przejście cyklu' : 'Cycle transition'} value={transitionTo} onChange={(e) => setTransitionTo(e.target.value)} style={{ minHeight: 36 }}>
              {CYCLE.map((s) => (
                <option key={s} value={s}>
                  → {s}
                </option>
              ))}
            </select>
            <Button variant="primary" onClick={() => void mutate(`/v1/learning/failures/${selected.id}/transition`, { to: transitionTo })}>
              {pl ? 'Wykonaj przejście' : 'Apply transition'}
            </Button>
            <Button variant="secondary" onClick={() => void mutate(`/v1/learning/failures/${selected.id}/regression-case`, {})}>
              {pl ? 'Utwórz przypadek regresyjny' : 'Create regression case'}
            </Button>
            <Button variant="secondary" onClick={() => void mutate(`/v1/learning/failures/${selected.id}/promote-global`, {})}>
              {pl ? 'Promuj do global (anonimowo, admin)' : 'Promote to global (anonymized, admin)'}
            </Button>
          </div>

          <h3 style={{ fontSize: 14, marginBottom: 6 }}>{pl ? 'Próby rozwiązań (też nieskuteczne)' : 'Solution attempts (incl. ineffective)'}</h3>
          {selected.attempts && selected.attempts.length > 0 ? (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
              {selected.attempts.map((a) => (
                <li key={a.id}>
                  <strong>{a.outcome}</strong> · {a.strategy} <span style={{ color: 'var(--radar-muted)' }}>({a.actor}, {new Date(a.created_at).toLocaleString()})</span>
                </li>
              ))}
            </ul>
          ) : (
            <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{pl ? 'Brak prób.' : 'No attempts yet.'}</p>
          )}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            <input aria-label={pl ? 'Opis strategii próby' : 'Attempt strategy'} value={attemptStrategy} onChange={(e) => setAttemptStrategy(e.target.value)} placeholder={pl ? 'Strategia próby…' : 'Attempt strategy…'} style={{ minHeight: 40, flex: '1 1 200px' }} />
            <select aria-label={pl ? 'Wynik próby' : 'Attempt outcome'} value={attemptOutcome} onChange={(e) => setAttemptOutcome(e.target.value as typeof attemptOutcome)} style={{ minHeight: 36 }}>
              <option value="succeeded">succeeded</option>
              <option value="failed">failed</option>
              <option value="partial">partial</option>
              <option value="abandoned">abandoned</option>
            </select>
            <Button variant="secondary" disabled={!attemptStrategy.trim()} onClick={() => void mutate(`/v1/learning/failures/${selected.id}/attempts`, { strategy: attemptStrategy, outcome: attemptOutcome })}>
              {pl ? 'Zapisz próbę' : 'Record attempt'}
            </Button>
          </div>

          <h3 style={{ fontSize: 14, marginBottom: 6 }}>{pl ? 'Hipotezy przyczyny' : 'Root-cause hypotheses'}</h3>
          {selected.hypotheses && selected.hypotheses.length > 0 ? (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
              {selected.hypotheses.map((h) => (
                <li key={h.id}>
                  {h.text} <span style={{ color: 'var(--radar-muted)' }}>({h.provenance} · {h.status})</span>
                  {h.status === 'proposed' ? (
                    <>
                      {' '}
                      <Button variant="secondary" onClick={() => void mutate(`/v1/learning/hypotheses/${h.id}/decide`, { decision: 'confirmed' })}>
                        {pl ? 'Potwierdź' : 'Confirm'}
                      </Button>{' '}
                      <Button variant="danger" onClick={() => void mutate(`/v1/learning/hypotheses/${h.id}/decide`, { decision: 'rejected' })}>
                        {pl ? 'Odrzuć' : 'Reject'}
                      </Button>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{pl ? 'Brak hipotez.' : 'No hypotheses yet.'}</p>
          )}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            <input aria-label={pl ? 'Nowa hipoteza' : 'New hypothesis'} value={hypothesisText} onChange={(e) => setHypothesisText(e.target.value)} placeholder={pl ? 'Hipoteza przyczyny…' : 'Root-cause hypothesis…'} style={{ minHeight: 40, flex: '1 1 200px' }} />
            <Button variant="secondary" disabled={!hypothesisText.trim()} onClick={() => void mutate(`/v1/learning/failures/${selected.id}/hypotheses`, { text: hypothesisText })}>
              {pl ? 'Dodaj hipotezę' : 'Add hypothesis'}
            </Button>
          </div>

          <h3 style={{ fontSize: 14, marginBottom: 6 }}>{pl ? 'Uzasadnienie ponowienia (anti-repeat, admin)' : 'Retry justification (anti-repeat, admin)'}</h3>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input aria-label={pl ? 'Uzasadnienie ponowienia strategii' : 'Retry justification'} value={justification} onChange={(e) => setJustification(e.target.value)} placeholder={pl ? 'Decyzja użytkownika: dlaczego ponawiamy…' : 'User decision: why we retry…'} style={{ minHeight: 40, flex: '1 1 200px' }} />
            <Button variant="secondary" disabled={justification.trim().length < 3} onClick={() => void mutate(`/v1/learning/failures/${selected.id}/retry-justification`, { justification })}>
              {pl ? 'Zapisz uzasadnienie' : 'Save justification'}
            </Button>
          </div>
        </Card>
      ) : null}

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Przypadki regresyjne (wykonywalne scenariusze danych)' : 'Regression cases (executable data scenarios)'}</h2>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Button variant="primary" onClick={() => void runSuite()}>
            {pl ? 'Uruchom cały suite' : 'Run regression suite'}
          </Button>
          {suiteResult ? <span role="status" style={{ fontSize: 13 }}>{suiteResult}</span> : null}
        </div>
        {cases.length === 0 ? (
          <EmptyState title={pl ? 'Brak przypadków' : 'No cases'} body={pl ? 'Przypadek tworzy się z rekordu porażki (przycisk w szczegółach).' : 'Create a case from a failure record (button in details).'} />
        ) : (
          <ul style={{ display: 'grid', gap: 8, listStyle: 'none', margin: '12px 0 0', padding: 0 }}>
            {cases.map((c) => (
              <li key={c.id} style={{ border: '1px solid var(--radar-border)', borderRadius: 12, padding: 12, fontSize: 13 }}>
                <strong>{c.name}</strong> · {pl ? 'oczekiwany' : 'expected'}: {c.expected.status ?? 'succeeded'} ·{' '}
                {pl ? 'ostatni wynik' : 'last run'}:{' '}
                <span style={{ color: c.last_run_status === 'pass' ? 'var(--radar-success, green)' : c.last_run_status === 'fail' ? 'var(--radar-danger, red)' : 'var(--radar-muted)', fontWeight: 600 }}>
                  {c.last_run_status ?? (pl ? 'nie uruchamiano' : 'never run')}
                </span>
                <div style={{ marginTop: 6 }}>
                  <Button variant="secondary" onClick={() => void mutate(`/v1/learning/regression-cases/${c.id}/run`, {}, false).then(() => load())}>
                    {pl ? 'Uruchom' : 'Run'}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Pamięć warstwowa' : 'Layered memory'}</h2>
        {memories.length === 0 ? (
          <EmptyState title={pl ? 'Brak rekordów pamięci' : 'No memory records'} />
        ) : (
          <ul style={{ display: 'grid', gap: 6, listStyle: 'none', margin: 0, padding: 0, fontSize: 13 }}>
            {memories.map((m) => (
              <li key={m.id} style={{ borderBottom: '1px solid var(--radar-border)', paddingBottom: 6 }}>
                <strong>{m.layer}</strong> · {m.kind} · <span style={{ color: 'var(--radar-muted)' }}>{m.provenance}</span>
                {m.layer === 'global_engineering' ? <span style={{ color: 'var(--radar-warning)' }}> · {pl ? 'zanonimizowane, bez danych organizacji' : 'anonymized, no organization data'}</span> : null}
                <div style={{ color: 'var(--radar-muted)', fontSize: 12 }}>{JSON.stringify(m.content).slice(0, 220)}</div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
