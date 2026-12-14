import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Card, EmptyState, ErrorState, ProviderStatusBadge, Skeleton } from '@radar/ui';
import { api, type ProviderRegistryDto } from '../api.js';
import { cachedApi, formatCacheTime } from '../cachedApi.js';

/**
 * Źródła (Stage 7, master prompt §13.9): the provider registry with live
 * health evidence from Stage 5 probes — status, last check time, latency
 * and the last error, exactly as recorded. Nothing here upgrades a status
 * beyond what the registry holds.
 */
export function SourcesPage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [providers, setProviders] = useState<ProviderRegistryDto[] | null>(null);
  const [cachedAt, setCachedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await cachedApi<{ items: ProviderRegistryDto[] }>('providers', '/v1/providers');
      setProviders(res.data.items);
      setCachedAt(res.cachedAt);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 20 }}>{pl ? 'Źródła' : 'Sources'}</h1>
      {cachedAt ? (
        <p role="status" style={{ color: 'var(--radar-warning)', margin: 0 }}>
          {pl ? `Dane offline z ${formatCacheTime(cachedAt)}` : `Offline data from ${formatCacheTime(cachedAt)}`}
        </p>
      ) : null}
      {error ? <ErrorState title={pl ? 'Błąd ładowania' : 'Loading error'} body={error} retry={() => void load()} /> : null}
      {providers === null ? (
        <Skeleton lines={6} />
      ) : providers.length === 0 ? (
        <EmptyState title={pl ? 'Rejestr providerów jest pusty' : 'Provider registry is empty'} />
      ) : (
        <Card>
          <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 14 }}>
            {providers.map((p) => (
              <li key={p.code} style={{ borderBottom: '1px solid var(--radar-border)', paddingBottom: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <strong>{p.name}</strong>
                  <ProviderStatusBadge status={p.status} />
                </div>
                <div style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                  {p.category} · {pl ? 'autoryzacja' : 'auth'}: {p.auth_method} · {p.pricing}
                  {p.docs_url ? (
                    <>
                      {' · '}
                      <a href={p.docs_url} target="_blank" rel="noreferrer">
                        {pl ? 'dokumentacja' : 'docs'}
                      </a>
                    </>
                  ) : null}
                </div>
                <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
                  {p.last_checked_at
                    ? `${pl ? 'ostatnie sprawdzenie' : 'last check'}: ${p.last_checked_at.slice(0, 16).replace('T', ' ')}` +
                      (p.latest_health?.latency_ms != null ? ` · ${p.latest_health.latency_ms} ms` : '') +
                      (p.latest_health?.error ? ` · ${pl ? 'błąd' : 'error'}: ${p.latest_health.error}` : '')
                    : pl
                      ? 'brak zapisanego sprawdzenia na żywo'
                      : 'no live check recorded'}
                  {p.last_verified_at ? ` · ${pl ? 'zweryfikowano' : 'verified'}: ${p.last_verified_at.slice(0, 10)}` : ''}
                </div>
                {p.metadata?.note ? <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>{String(p.metadata.note)}</div> : null}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
