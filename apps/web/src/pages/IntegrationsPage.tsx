import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, ProviderStatusBadge, Skeleton } from '@radar/ui';
import { api, type ProviderRegistryDto } from '../api.js';

interface VerifyRecord {
  provider: string;
  ok: boolean;
  status_after: string;
  latency_ms?: number;
  error?: string | null;
}

/**
 * Integracje (Stage 7, master prompt §13.12): the connector/provider
 * registry with per-organization statuses and the admin "verify" action
 * (live probes, POST /v1/providers/verify). Non-admin users get the API's
 * honest error — the button never pretends a check ran.
 */
export function IntegrationsPage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [providers, setProviders] = useState<ProviderRegistryDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [verifyNote, setVerifyNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api<{ items: ProviderRegistryDto[] }>('/v1/providers');
      setProviders(res.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function verify() {
    setBusy(true);
    setVerifyNote(null);
    setError(null);
    try {
      const res = await api<{ items: VerifyRecord[] }>('/v1/providers/verify', { method: 'POST', body: '{}' });
      setVerifyNote(
        res.items.map((r) => `${r.provider}: ${r.status_after}${r.error ? ` (${r.error})` : ''}`).join('; ') ||
          (pl ? 'Brak wyników weryfikacji.' : 'No verification results.'),
      );
      await load();
    } catch (e) {
      setError(
        (e instanceof Error ? e.message : String(e)) +
          (pl ? ' (weryfikacja na żywo wymaga roli admin)' : ' (live verification requires the admin role)'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0, fontSize: 20 }}>{pl ? 'Integracje' : 'Integrations'}</h1>
        <Button onClick={() => void verify()} disabled={busy}>
          {busy ? (pl ? 'Sprawdzanie…' : 'Verifying…') : pl ? 'Zweryfikuj providery na żywo (admin)' : 'Verify providers live (admin)'}
        </Button>
      </div>
      {verifyNote ? (
        <p role="status" style={{ margin: 0, fontSize: 13 }}>
          {verifyNote}
        </p>
      ) : null}
      {error ? <ErrorState title={pl ? 'Błąd' : 'Error'} body={error} retry={() => void load()} /> : null}
      {providers === null ? (
        <Skeleton lines={6} />
      ) : providers.length === 0 ? (
        <EmptyState title={pl ? 'Brak integracji w rejestrze' : 'No integrations in the registry'} />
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
                  {p.limits && Object.keys(p.limits).length
                    ? ` · ${pl ? 'limity' : 'limits'}: ${Object.entries(p.limits)
                        .map(([k, v]) => `${k}=${String(v)}`)
                        .join(', ')}`
                    : ''}
                </div>
                {p.metadata?.note ? <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>{String(p.metadata.note)}</div> : null}
                {p.status === 'disabled' ? (
                  <div style={{ fontSize: 12, color: 'var(--radar-warning)' }}>
                    {pl
                      ? 'Nieskonfigurowany — adapter nie jest wywoływany, dopóki operator nie ustawi klucza w env serwera.'
                      : 'Unconfigured — the adapter is never called until the operator sets a key in the server env.'}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
