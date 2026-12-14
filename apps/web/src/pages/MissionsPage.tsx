import { useCallback, useEffect, useState } from 'react';
import { t, type Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, Skeleton } from '@radar/ui';
import { api, type MissionDto } from '../api.js';

export function MissionsPage(props: { locale: Locale }) {
  const locale = props.locale;
  const [missions, setMissions] = useState<MissionDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ items: MissionDto[] }>('/v1/missions?limit=50');
      setMissions(res.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function cancel(id: string) {
    setError(null);
    try {
      await api(`/v1/missions/${id}/cancel`, { method: 'POST', body: '{}' });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Card>
      <h1 style={{ marginTop: 0, fontSize: 19 }}>
        {locale === 'pl' ? 'Misje (szkielet Fazy 2 — NEXUS w Fazie 3)' : 'Missions (Phase 2 skeleton — NEXUS in Phase 3)'}
      </h1>
      {error ? <ErrorState title={t(locale, 'common.error')} body={error} retry={() => void load()} /> : null}
      {missions === null ? (
        <Skeleton lines={4} />
      ) : missions.length === 0 ? (
        <EmptyState title={t(locale, 'common.empty')} body={locale === 'pl' ? 'Utwórz misję z pola wyszukiwania na ekranie głównym.' : 'Create a mission from the search field on Home.'} />
      ) : (
        <ul style={{ display: 'grid', gap: 12, listStyle: 'none', margin: 0, padding: 0 }}>
          {missions.map((m) => (
            <li key={m.id} style={{ border: '1px solid var(--radar-border)', borderRadius: 12, padding: 14 }}>
              <div style={{ fontWeight: 600 }}>{m.goal}</div>
              <div style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
                {m.status === 'draft' ? t(locale, 'mission.status.draft') : m.status} · {new Date(m.created_at).toLocaleString()}
                {m.budget_amount ? ` · budget ${m.budget_amount} ${m.budget_currency ?? ''}` : ''} · koszt {m.cost_spent}
              </div>
              {m.status !== 'cancelled' && m.status !== 'completed' && m.status !== 'failed' ? (
                <Button variant="danger" onClick={() => void cancel(m.id)} style={{ marginTop: 8 }}>
                  {t(locale, 'mission.cancel')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
