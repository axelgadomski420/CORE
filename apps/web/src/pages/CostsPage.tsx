import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Card, EmptyState, ErrorState, Skeleton } from '@radar/ui';
import { api, type UsageDto } from '../api.js';

/**
 * Koszty AI (Stage 7, master prompt §13.13): usage and budgets from the
 * Stage 6 endpoints — spend by model/agent/mission/router mode, budget
 * utilization with thresholds, and the month-end forecast with its
 * insufficient-data flag. Zero calls means zero — nothing is estimated
 * into existence.
 */
export function CostsPage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [usage, setUsage] = useState<UsageDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setUsage(await api<UsageDto>('/v1/usage'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function dimension(title: string, rows?: { key: string; calls: number; cost_amount: string }[]) {
    return (
      <Card>
        <h2 style={{ marginTop: 0, fontSize: 15 }}>{title}</h2>
        {!rows || rows.length === 0 ? (
          <EmptyState title={pl ? 'Brak wywołań w tym wymiarze' : 'No calls in this dimension'} />
        ) : (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: 'grid', gap: 4 }}>
            {rows.map((r) => (
              <li key={r.key}>
                {r.key}: {r.calls} {pl ? 'wywołań' : 'calls'} · {r.cost_amount}
              </li>
            ))}
          </ul>
        )}
      </Card>
    );
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 20 }}>{pl ? 'Koszty AI' : 'AI costs'}</h1>
      {error ? <ErrorState title={pl ? 'Błąd ładowania' : 'Loading error'} body={error} retry={() => void load()} /> : null}
      {usage === null ? (
        <Skeleton lines={6} />
      ) : (
        <>
          <Card>
            <h2 style={{ marginTop: 0, fontSize: 15 }}>
              {pl ? 'Okres' : 'Period'}: {usage.period}
            </h2>
            <p style={{ fontSize: 13 }}>
              {pl ? 'Wywołania modeli' : 'Model calls'}: <strong>{usage.model_calls.count}</strong> · {pl ? 'koszt' : 'cost'}:{' '}
              <strong>{usage.model_calls.cost_amount}</strong> · tokeny in/out: {usage.model_calls.tokens_in}/{usage.model_calls.tokens_out}
              <br />
              {pl ? 'Wydatki organizacji w miesiącu' : 'Organization month spend'}: <strong>{usage.org_month_model_spend}</strong>
              <br />
              {pl ? 'Router' : 'Router'}:{' '}
              {usage.router_configured
                ? pl
                  ? 'skonfigurowany'
                  : 'configured'
                : pl
                  ? 'nieskonfigurowany — misje działają bez AI, koszt 0'
                  : 'unconfigured — missions run without AI, cost 0'}
            </p>
            {usage.forecast ? (
              <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                {pl ? 'Prognoza końca miesiąca' : 'Month-end forecast'}: {usage.forecast.projected_month_cost} (
                {pl ? 'średnia dzienna' : 'daily average'} {usage.forecast.daily_average},{' '}
                {pl ? 'próbka' : 'sample'} {usage.forecast.sample_days} {pl ? 'dni' : 'days'}
                {usage.forecast.insufficient_data ? ` · insufficient_data — ${usage.forecast.note}` : ''})
              </p>
            ) : null}
          </Card>
          <Card>
            <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Budżety' : 'Budgets'}</h2>
            {usage.budgets.length === 0 ? (
              <EmptyState title={pl ? 'Brak ustawionych budżetów (domyślny budżet płatny: 0)' : 'No budgets set (default paid budget: 0)'} />
            ) : (
              <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 12 }}>
                {usage.budgets.map((b) => (
                  <li key={b.id}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                      <span>
                        {b.scope}: {b.scope_ref} ({b.period})
                      </span>
                      <span>
                        {b.spent ?? '0'} / {b.limit_amount} {b.currency}
                        {b.utilization_pct != null ? ` (${b.utilization_pct.toFixed(0)}%)` : ''}
                      </span>
                    </div>
                    <div
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.min(100, Math.round(b.utilization_pct ?? 0))}
                      aria-label={`${b.scope} ${b.scope_ref}`}
                      style={{ height: 8, background: 'var(--radar-surface-muted)', borderRadius: 4, marginTop: 4 }}
                    >
                      <div
                        style={{
                          height: '100%',
                          width: `${Math.min(100, b.utilization_pct ?? 0)}%`,
                          background:
                            (b.utilization_pct ?? 0) >= 90
                              ? 'var(--radar-danger)'
                              : (b.utilization_pct ?? 0) >= 70
                                ? 'var(--radar-warning)'
                                : 'var(--radar-success)',
                          borderRadius: 4,
                        }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit,minmax(260px,1fr))' }}>
            {dimension(pl ? 'Wg modelu' : 'By model', usage.by_model)}
            {dimension(pl ? 'Wg agenta' : 'By agent', usage.by_agent)}
            {dimension(pl ? 'Wg trybu routera' : 'By router mode', usage.by_mode)}
          </div>
        </>
      )}
    </div>
  );
}
