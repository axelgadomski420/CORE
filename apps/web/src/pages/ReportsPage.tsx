import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Card, EmptyState, ErrorState, Skeleton } from '@radar/ui';
import { api, type MissionDto } from '../api.js';

/**
 * Raporty (Stage 7, master prompt §13.8): an aggregate view over the
 * reports already stored on missions — outcome, claims with verification
 * statuses and citation counts, critique warnings and cost. A mission
 * without a report does not appear here (nothing is fabricated).
 */
export function ReportsPage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [missions, setMissions] = useState<MissionDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ items: MissionDto[] }>('/v1/missions?limit=50');
      setMissions(res.items.filter((m) => m.report != null));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 20 }}>{pl ? 'Raporty' : 'Reports'}</h1>
      {error ? <ErrorState title={pl ? 'Błąd ładowania' : 'Loading error'} body={error} retry={() => void load()} /> : null}
      {missions === null ? (
        <Skeleton lines={5} />
      ) : missions.length === 0 ? (
        <EmptyState
          title={pl ? 'Brak raportów — żadna misja nie zakończyła się jeszcze raportem.' : 'No reports — no mission has produced a report yet.'}
        />
      ) : (
        missions.map((m) => {
          const report = m.report!;
          const open = openId === m.id;
          return (
            <Card key={m.id}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'baseline' }}>
                <strong>{m.goal}</strong>
                <span style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
                  {pl ? 'wynik' : 'outcome'}: {report.outcome} · {pl ? 'koszt' : 'cost'}: {report.cost.spent} {report.cost.currency} ·{' '}
                  {new Date(report.generated_at).toLocaleString()}
                </span>
              </div>
              <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                {pl ? 'Pochodzenie planu' : 'Plan provenance'}: {report.provenance} · {pl ? 'twierdzeń' : 'claims'}: {report.claims?.length ?? 0} ·{' '}
                {pl ? 'cytowań' : 'citations'}: {report.citations.length}
              </p>
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpenId(open ? null : m.id)}
                style={{ minHeight: 36, cursor: 'pointer' }}
              >
                {open ? (pl ? 'Ukryj szczegóły' : 'Hide details') : pl ? 'Pokaż twierdzenia i cytowania' : 'Show claims and citations'}
              </button>
              {open ? (
                <div style={{ marginTop: 10, display: 'grid', gap: 10 }}>
                  {report.critique?.warnings?.length ? (
                    <p style={{ fontSize: 13, color: 'var(--radar-warning)', margin: 0 }}>
                      CRITIC: {report.critique.warnings.join('; ')}
                    </p>
                  ) : null}
                  {report.claims?.length ? (
                    <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
                      {report.claims.map((c, i) => (
                        <li key={i} style={{ fontSize: 13 }}>
                          {c.statement}{' '}
                          <span style={{ color: 'var(--radar-muted)' }}>
                            [{c.claim_type} · {c.status} · {(c.confidence * 100).toFixed(0)}%]
                          </span>
                          {c.citations.length ? (
                            <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>
                              {c.citations.map((cit, j) => (
                                <li key={j} style={{ color: 'var(--radar-muted)', fontSize: 12 }}>
                                  „{cit.fragment}" — {cit.domain}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p style={{ fontSize: 13, color: 'var(--radar-muted)', margin: 0 }}>
                      {pl ? 'Raport bez twierdzeń z cytowaniami (wynik częściowy).' : 'Report without cited claims (partial outcome).'}
                    </p>
                  )}
                  {report.notes.length ? (
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: 'var(--radar-muted)' }}>
                      {report.notes.map((n, i) => (
                        <li key={i}>{n}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </Card>
          );
        })
      )}
    </div>
  );
}
