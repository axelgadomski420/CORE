import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, ProviderStatusBadge, Skeleton } from '@radar/ui';
import { api, type AlertDto, type MissionDto, type ProviderRegistryDto, type UsageDto, type WatchDto } from '../api.js';
import { cachedApi, formatCacheTime } from '../cachedApi.js';
import { readQueue, readSyncStatus } from '../offlineQueue.js';

const ACTIVE_STATUSES = new Set(['draft', 'planned', 'awaiting_approval', 'running', 'paused', 'verifying']);

/**
 * Dashboard (Stage 7, master prompt §13.1): an overview computed ONLY from
 * existing API aggregates — active missions, new WATCH alerts, provider
 * statuses, watch count and AI usage. Lists come through the timestamped
 * offline cache and are labelled when served from it.
 */
export function DashboardPage(props: {
  locale: Locale;
  online: boolean;
  onNavigate: (view: string) => void;
  install?: { canInstall: boolean; installed: boolean; onInstall: () => void };
}) {
  const pl = props.locale === 'pl';
  const [missions, setMissions] = useState<MissionDto[] | null>(null);
  const [alerts, setAlerts] = useState<AlertDto[] | null>(null);
  const [providers, setProviders] = useState<ProviderRegistryDto[] | null>(null);
  const [watches, setWatches] = useState<WatchDto[] | null>(null);
  const [usage, setUsage] = useState<UsageDto | null>(null);
  const [cachedAt, setCachedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queueCount, setQueueCount] = useState(() => readQueue().length);

  const load = useCallback(async () => {
    try {
      const [m, p] = await Promise.all([
        cachedApi<{ items: MissionDto[] }>('missions', '/v1/missions?limit=50'),
        cachedApi<{ items: ProviderRegistryDto[] }>('providers', '/v1/providers'),
      ]);
      setMissions(m.data.items);
      setProviders(p.data.items);
      setCachedAt(m.cachedAt ?? p.cachedAt);
      const [a, w, u] = await Promise.all([
        api<{ items: AlertDto[] }>('/v1/alerts').catch(() => ({ items: [] as AlertDto[] })),
        api<{ items: WatchDto[] }>('/v1/watch').catch(() => ({ items: [] as WatchDto[] })),
        api<UsageDto>('/v1/usage').catch(() => null),
      ]);
      setAlerts(a.items);
      setWatches(w.items);
      setUsage(u);
      setQueueCount(readQueue().length);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const active = missions?.filter((m) => ACTIVE_STATUSES.has(m.status)) ?? [];
  const newAlerts = alerts?.filter((a) => a.status === 'new') ?? [];
  const connectedProviders = providers?.filter((p) => p.status === 'connected').length ?? 0;
  const sync = readSyncStatus();

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 20 }}>Dashboard</h1>
      {error ? <ErrorState title={pl ? 'Błąd ładowania' : 'Loading error'} body={error} retry={() => void load()} /> : null}
      {props.install?.canInstall && !props.install.installed ? (
        <p style={{ margin: 0 }}>
          <Button variant="secondary" onClick={props.install.onInstall}>
            {pl ? 'Zainstaluj RADAR jako aplikację' : 'Install RADAR as an app'}
          </Button>
        </p>
      ) : null}
      {cachedAt ? (
        <p role="status" style={{ color: 'var(--radar-warning)', margin: 0 }}>
          {pl ? `Dane offline z ${formatCacheTime(cachedAt)}` : `Offline data from ${formatCacheTime(cachedAt)}`}
        </p>
      ) : null}
      <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit,minmax(230px,1fr))' }}>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Aktywne misje' : 'Active missions'}</h2>
          {missions === null ? (
            <Skeleton lines={3} />
          ) : active.length === 0 ? (
            <EmptyState title={pl ? 'Brak aktywnych misji' : 'No active missions'} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
              {active.slice(0, 5).map((m) => (
                <li key={m.id}>
                  {m.goal} <span style={{ color: 'var(--radar-muted)' }}>({m.status})</span>
                </li>
              ))}
            </ul>
          )}
          <p style={{ marginBottom: 0 }}>
            <Button variant="secondary" onClick={() => props.onNavigate('new')}>
              {pl ? 'Nowe zadanie' : 'New task'}
            </Button>{' '}
            <Button variant="secondary" onClick={() => props.onNavigate('workflow')}>
              Workflow
            </Button>
          </p>
        </Card>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Alerty WATCH' : 'WATCH alerts'}</h2>
          {alerts === null ? (
            <Skeleton lines={3} />
          ) : (
            <>
              <p style={{ fontSize: 28, margin: '4px 0' }}>{newAlerts.length}</p>
              <p style={{ color: 'var(--radar-muted)', fontSize: 13, marginTop: 0 }}>
                {pl ? 'nowych alertów' : 'new alerts'} · {watches?.filter((w) => w.status === 'active').length ?? 0}{' '}
                {pl ? 'aktywnych monitoringów' : 'active watches'}
              </p>
              {newAlerts.slice(0, 3).map((a) => (
                <p key={a.id} style={{ fontSize: 13, margin: '4px 0' }}>
                  {a.title} <span style={{ color: 'var(--radar-muted)' }}>({a.created_at.slice(0, 16).replace('T', ' ')})</span>
                </p>
              ))}
            </>
          )}
          <Button variant="secondary" onClick={() => props.onNavigate('watch')}>
            Monitoring
          </Button>
        </Card>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Źródła i providery' : 'Sources & providers'}</h2>
          {providers === null ? (
            <Skeleton lines={3} />
          ) : (
            <>
              <p style={{ fontSize: 28, margin: '4px 0' }}>
                {connectedProviders}/{providers.length}
              </p>
              <p style={{ color: 'var(--radar-muted)', fontSize: 13, marginTop: 0 }}>
                {pl ? 'providerów o statusie connected (reszta ma uczciwe statusy w Źródłach)' : 'providers connected (the rest carry honest statuses under Sources)'}
              </p>
              <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4 }}>
                {providers.slice(0, 4).map((p) => (
                  <li key={p.code} style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <span>{p.name}</span>
                    <ProviderStatusBadge status={p.status} />
                  </li>
                ))}
              </ul>
            </>
          )}
          <p style={{ marginBottom: 0 }}>
            <Button variant="secondary" onClick={() => props.onNavigate('sources')}>
              {pl ? 'Źródła' : 'Sources'}
            </Button>
          </p>
        </Card>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Koszty AI i synchronizacja' : 'AI costs & sync'}</h2>
          {usage === null ? (
            <Skeleton lines={3} />
          ) : (
            <p style={{ fontSize: 13 }}>
              {pl ? 'Wywołania modeli w okresie' : 'Model calls in period'}: <strong>{usage.model_calls.count}</strong>
              <br />
              {pl ? 'Koszt' : 'Cost'}: <strong>{usage.model_calls.cost_amount}</strong>
              <br />
              {pl ? 'Router skonfigurowany' : 'Router configured'}:{' '}
              <strong>{usage.router_configured ? (pl ? 'tak' : 'yes') : pl ? 'nie (tryb bez AI)' : 'no (no-AI mode)'}</strong>
            </p>
          )}
          <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
            {pl ? 'Kolejka offline' : 'Offline queue'}: {queueCount}
            {sync.lastFlushAt
              ? ` · ${pl ? 'ostatnia synchronizacja' : 'last sync'}: ${new Date(sync.lastFlushAt).toLocaleTimeString()} (${sync.lastResult ?? ''})`
              : ''}
            <br />
            {props.online ? (pl ? 'Połączenie aktywne' : 'Online') : pl ? 'Jesteś offline' : 'You are offline'}
          </p>
          <Button variant="secondary" onClick={() => props.onNavigate('costs')}>
            {pl ? 'Koszty AI' : 'AI costs'}
          </Button>
        </Card>
      </div>
    </div>
  );
}
