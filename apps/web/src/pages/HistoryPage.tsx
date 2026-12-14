import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Card, EmptyState, ErrorState, Skeleton } from '@radar/ui';
import { api, type MissionDto, type SearchRecordDto } from '../api.js';

interface ActivityDto {
  id: string;
  actor_type: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  created_at: string;
}

/**
 * Historia (Stage 7, master prompt §13.10): the user's searches, missions
 * and own audit-log activity — all from real API lists. The audit section
 * shows only the caller's own entries (GET /v1/users/me/activity).
 */
export function HistoryPage(props: { locale: Locale; onNavigate: (view: string) => void }) {
  const pl = props.locale === 'pl';
  const [searches, setSearches] = useState<SearchRecordDto[] | null>(null);
  const [missions, setMissions] = useState<MissionDto[] | null>(null);
  const [activity, setActivity] = useState<ActivityDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, m, a] = await Promise.all([
        api<{ items: SearchRecordDto[] }>('/v1/searches?limit=50'),
        api<{ items: MissionDto[] }>('/v1/missions?limit=50'),
        api<{ items: ActivityDto[] }>('/v1/users/me/activity?limit=50'),
      ]);
      setSearches(s.items);
      setMissions(m.items);
      setActivity(a.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 20 }}>{pl ? 'Historia' : 'History'}</h1>
      {error ? <ErrorState title={pl ? 'Błąd ładowania' : 'Loading error'} body={error} retry={() => void load()} /> : null}
      <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit,minmax(300px,1fr))' }}>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Wyszukiwania' : 'Searches'}</h2>
          {searches === null ? (
            <Skeleton lines={4} />
          ) : searches.length === 0 ? (
            <EmptyState title={pl ? 'Brak wyszukiwań' : 'No searches'} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6, fontSize: 13 }}>
              {searches.map((s) => (
                <li key={s.id}>
                  {s.query} <span style={{ color: 'var(--radar-muted)' }}>({s.status} · {s.created_at.slice(0, 16).replace('T', ' ')})</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Misje' : 'Missions'}</h2>
          {missions === null ? (
            <Skeleton lines={4} />
          ) : missions.length === 0 ? (
            <EmptyState title={pl ? 'Brak misji' : 'No missions'} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6, fontSize: 13 }}>
              {missions.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => props.onNavigate('workflow')}
                    style={{ background: 'none', border: 'none', padding: 0, color: 'inherit', cursor: 'pointer', textAlign: 'left', font: 'inherit' }}
                  >
                    {m.goal}
                  </button>{' '}
                  <span style={{ color: 'var(--radar-muted)' }}>
                    ({m.status} · {m.created_at.slice(0, 16).replace('T', ' ')})
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      <Card>
        <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Aktywność (dziennik audytu — tylko Twoje wpisy)' : 'Activity (audit log — your entries only)'}</h2>
        {activity === null ? (
          <Skeleton lines={4} />
        ) : activity.length === 0 ? (
          <EmptyState title={pl ? 'Brak wpisów aktywności' : 'No activity entries'} />
        ) : (
          <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6, fontSize: 13 }}>
            {activity.map((a) => (
              <li key={a.id}>
                <code>{a.action}</code>{' '}
                <span style={{ color: 'var(--radar-muted)' }}>
                  {a.entity_type} · {a.actor_type} · {a.created_at.slice(0, 16).replace('T', ' ')}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
