import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, Field, Input, ProviderStatusBadge, Skeleton } from '@radar/ui';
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
      <IntegrationAppsSection locale={props.locale} />
    </div>
  );
}

// ================= Stage 8: integration apps, API keys, webhooks =================

const API_SCOPES = [
  'missions:read',
  'missions:write',
  'agents:read',
  'search:read',
  'search:write',
  'knowledge:read',
  'watch:read',
  'watch:write',
  'usage:read',
  'events:read',
  'audit:read',
] as const;

const WEBHOOK_EVENTS = ['mission.completed', 'mission.failed', 'approval.required', 'watch.alert'] as const;

interface IntegrationAppDto {
  id: string;
  name: string;
  description: string;
  status: string;
  key_count?: number;
  webhook_count?: number;
  created_at: string;
}
interface ApiKeyDto {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  rate_limit_per_minute: number;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  usage_count: number;
  created_at: string;
}
interface WebhookDto {
  id: string;
  name: string;
  url: string;
  event_types: string[];
  status: string;
  created_at: string;
}
interface DeliveryDto {
  id: string;
  event_type: string;
  status: string;
  attempts: number;
  last_status_code: number | null;
  last_error: string | null;
  created_at: string;
}

function IntegrationAppsSection(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [apps, setApps] = useState<IntegrationAppDto[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [keys, setKeys] = useState<ApiKeyDto[]>([]);
  const [webhooks, setWebhooks] = useState<WebhookDto[]>([]);
  const [deliveries, setDeliveries] = useState<Record<string, DeliveryDto[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [shownSecret, setShownSecret] = useState<{ kind: 'key' | 'webhook'; value: string } | null>(null);
  const [appName, setAppName] = useState('');
  const [keyName, setKeyName] = useState('');
  const [keyScopes, setKeyScopes] = useState<string[]>(['missions:read']);
  const [hookName, setHookName] = useState('');
  const [hookUrl, setHookUrl] = useState('');
  const [hookEvents, setHookEvents] = useState<string[]>(['mission.completed']);

  const loadApps = useCallback(async () => {
    try {
      const res = await api<{ items: IntegrationAppDto[] }>('/v1/integrations/apps');
      setApps(res.items);
      setSelectedId((prev) => prev ?? res.items[0]?.id ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadApps();
  }, [loadApps]);

  const loadDetail = useCallback(async (appId: string) => {
    try {
      const [k, w] = await Promise.all([
        api<{ items: ApiKeyDto[] }>(`/v1/integrations/apps/${appId}/keys`),
        api<{ items: WebhookDto[] }>(`/v1/integrations/apps/${appId}/webhooks`),
      ]);
      setKeys(k.items);
      setWebhooks(w.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  async function createApp() {
    setError(null);
    try {
      const created = await api<IntegrationAppDto>('/v1/integrations/apps', {
        method: 'POST',
        body: JSON.stringify({ name: appName, description: '' }),
      });
      setAppName('');
      await loadApps();
      setSelectedId(created.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function toggleApp(app: IntegrationAppDto) {
    try {
      await api(`/v1/integrations/apps/${app.id}/${app.status === 'active' ? 'disable' : 'enable'}`, { method: 'POST', body: '{}' });
      await loadApps();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function createKey() {
    if (!selectedId) return;
    setError(null);
    try {
      const created = await api<ApiKeyDto & { key: string }>(`/v1/integrations/apps/${selectedId}/keys`, {
        method: 'POST',
        body: JSON.stringify({ name: keyName, scopes: keyScopes }),
      });
      setShownSecret({ kind: 'key', value: created.key });
      setKeyName('');
      await loadDetail(selectedId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function revokeKey(key: ApiKeyDto) {
    try {
      await api(`/v1/integrations/keys/${key.id}/revoke`, { method: 'POST', body: '{}' });
      if (selectedId) await loadDetail(selectedId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function createWebhook() {
    if (!selectedId) return;
    setError(null);
    try {
      const created = await api<WebhookDto & { secret: string }>(`/v1/integrations/apps/${selectedId}/webhooks`, {
        method: 'POST',
        body: JSON.stringify({ name: hookName, url: hookUrl, event_types: hookEvents }),
      });
      setShownSecret({ kind: 'webhook', value: created.secret });
      setHookName('');
      setHookUrl('');
      await loadDetail(selectedId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function webhookAction(hook: WebhookDto, action: 'pause' | 'resume' | 'delete') {
    try {
      if (action === 'delete') await api(`/v1/integrations/webhooks/${hook.id}`, { method: 'DELETE' });
      else await api(`/v1/integrations/webhooks/${hook.id}/${action}`, { method: 'POST', body: '{}' });
      if (selectedId) await loadDetail(selectedId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function loadDeliveries(hook: WebhookDto) {
    try {
      const res = await api<{ items: DeliveryDto[] }>(`/v1/integrations/webhooks/${hook.id}/deliveries`);
      setDeliveries((prev) => ({ ...prev, [hook.id]: res.items }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const toggleIn = (list: string[], value: string, set: (v: string[]) => void) =>
    set(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

  const selected = apps?.find((a) => a.id === selectedId) ?? null;

  return (
    <section aria-label={pl ? 'Aplikacje integracyjne' : 'Integration apps'} style={{ display: 'grid', gap: 14 }}>
      <h2 style={{ margin: 0, fontSize: 17 }}>
        {pl ? 'Aplikacje integracyjne, klucze API i webhooki' : 'Integration apps, API keys & webhooks'}
      </h2>
      <p style={{ margin: 0, fontSize: 13, color: 'var(--radar-muted)' }}>
        {pl
          ? 'Klucze API działają tylko na powierzchniach /v1/integration/* i tylko w granicach nadanych zakresów (scopes) oraz własnej organizacji. Ustawienia organizacji, polityki modeli, budżety i approvale nie są dostępne dla kluczy API.'
          : 'API keys work only on /v1/integration/* surfaces, only within their granted scopes and their own organization. Organization settings, model policies, budgets and approvals are never available to API keys.'}
      </p>
      {error ? <ErrorState title={pl ? 'Błąd' : 'Error'} body={error} /> : null}
      {shownSecret ? (
        <Card>
          <strong>{shownSecret.kind === 'key' ? (pl ? 'Nowy klucz API' : 'New API key') : pl ? 'Sekret podpisywania webhooka' : 'Webhook signing secret'}</strong>
          <p style={{ fontSize: 13, color: 'var(--radar-warning)', margin: '6px 0' }}>
            {pl
              ? 'Ten sekret jest pokazywany tylko raz i nie da się go odzyskać. Skopiuj go teraz do bezpiecznego miejsca.'
              : 'This secret is shown only once and cannot be recovered. Copy it now to a safe place.'}
          </p>
          <code style={{ wordBreak: 'break-all', fontSize: 13 }}>{shownSecret.value}</code>
          <div style={{ marginTop: 8 }}>
            <Button onClick={() => setShownSecret(null)}>{pl ? 'Skopiowałem — ukryj' : 'Copied — hide'}</Button>
          </div>
        </Card>
      ) : null}
      {apps === null ? (
        <Skeleton lines={4} />
      ) : (
        <>
          <Card>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'end' }}>
              <Field label={pl ? 'Nazwa nowej aplikacji' : 'New app name'} id="int-app-name">
                <Input id="int-app-name" value={appName} onChange={(e) => setAppName(e.target.value)} />
              </Field>
              <Button onClick={() => void createApp()} disabled={!appName.trim()}>
                {pl ? 'Utwórz aplikację (admin)' : 'Create app (admin)'}
              </Button>
            </div>
            {apps.length === 0 ? (
              <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{pl ? 'Brak aplikacji integracyjnych.' : 'No integration apps yet.'}</p>
            ) : (
              <ul style={{ margin: '12px 0 0', padding: 0, listStyle: 'none', display: 'grid', gap: 8 }}>
                {apps.map((a) => (
                  <li key={a.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(a.id)}
                      aria-pressed={a.id === selectedId}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', fontWeight: a.id === selectedId ? 700 : 400, color: 'inherit', padding: 0 }}
                    >
                      {a.name} · {a.status} · {pl ? 'klucze' : 'keys'}: {a.key_count ?? 0} · webhooki: {a.webhook_count ?? 0}
                    </button>
                    <Button variant="secondary" onClick={() => void toggleApp(a)}>
                      {a.status === 'active' ? (pl ? 'Wyłącz' : 'Disable') : pl ? 'Włącz' : 'Enable'}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {selected ? (
            <>
              <Card>
                <h3 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Klucze API' : 'API keys'} — {selected.name}</h3>
                <div style={{ display: 'grid', gap: 8 }}>
                  <Field label={pl ? 'Nazwa klucza' : 'Key name'} id="int-key-name">
                    <Input id="int-key-name" value={keyName} onChange={(e) => setKeyName(e.target.value)} />
                  </Field>
                  <fieldset style={{ border: '1px solid var(--radar-border)', borderRadius: 8 }}>
                    <legend style={{ fontSize: 13 }}>{pl ? 'Zakresy (scopes)' : 'Scopes'}</legend>
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                      {API_SCOPES.map((s) => (
                        <label key={s} style={{ fontSize: 13 }}>
                          <input type="checkbox" checked={keyScopes.includes(s)} onChange={() => toggleIn(keyScopes, s, setKeyScopes)} /> {s}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <div>
                    <Button onClick={() => void createKey()} disabled={!keyName.trim() || keyScopes.length === 0}>
                      {pl ? 'Utwórz klucz (sekret pokażemy raz)' : 'Create key (secret shown once)'}
                    </Button>
                  </div>
                </div>
                {keys.length === 0 ? (
                  <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{pl ? 'Brak kluczy.' : 'No keys.'}</p>
                ) : (
                  <ul style={{ margin: '12px 0 0', padding: 0, listStyle: 'none', display: 'grid', gap: 10 }}>
                    {keys.map((k) => (
                      <li key={k.id} style={{ fontSize: 13, borderBottom: '1px solid var(--radar-border)', paddingBottom: 8 }}>
                        <strong>{k.name}</strong> · <code>{k.key_prefix}…</code> ·{' '}
                        {k.revoked_at ? (pl ? 'odwołany' : 'revoked') : k.expires_at && new Date(k.expires_at) < new Date() ? (pl ? 'wygasł' : 'expired') : pl ? 'aktywny' : 'active'}
                        <div style={{ color: 'var(--radar-muted)' }}>
                          scopes: {k.scopes.join(', ')} · {pl ? 'użyć' : 'uses'}: {k.usage_count} ·{' '}
                          {pl ? 'ostatnie użycie' : 'last used'}: {k.last_used_at ? new Date(k.last_used_at).toLocaleString() : '—'} ·{' '}
                          {pl ? 'limit' : 'limit'}: {k.rate_limit_per_minute}/min
                        </div>
                        {!k.revoked_at ? (
                          <Button variant="danger" onClick={() => void revokeKey(k)}>
                            {pl ? 'Odwołaj klucz' : 'Revoke key'}
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
              <Card>
                <h3 style={{ marginTop: 0, fontSize: 15 }}>Webhooki — {selected.name}</h3>
                <div style={{ display: 'grid', gap: 8 }}>
                  <Field label={pl ? 'Nazwa webhooka' : 'Webhook name'} id="int-hook-name">
                    <Input id="int-hook-name" value={hookName} onChange={(e) => setHookName(e.target.value)} />
                  </Field>
                  <Field label="URL (https, publiczny)" id="int-hook-url">
                    <Input id="int-hook-url" value={hookUrl} onChange={(e) => setHookUrl(e.target.value)} placeholder="https://example.com/radar-hook" />
                  </Field>
                  <fieldset style={{ border: '1px solid var(--radar-border)', borderRadius: 8 }}>
                    <legend style={{ fontSize: 13 }}>{pl ? 'Zdarzenia' : 'Events'}</legend>
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                      {WEBHOOK_EVENTS.map((s) => (
                        <label key={s} style={{ fontSize: 13 }}>
                          <input type="checkbox" checked={hookEvents.includes(s)} onChange={() => toggleIn(hookEvents, s, setHookEvents)} /> {s}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <div>
                    <Button onClick={() => void createWebhook()} disabled={!hookName.trim() || !hookUrl.trim() || hookEvents.length === 0}>
                      {pl ? 'Utwórz webhook (sekret pokażemy raz)' : 'Create webhook (secret shown once)'}
                    </Button>
                  </div>
                </div>
                {webhooks.length === 0 ? (
                  <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{pl ? 'Brak webhooków.' : 'No webhooks.'}</p>
                ) : (
                  <ul style={{ margin: '12px 0 0', padding: 0, listStyle: 'none', display: 'grid', gap: 10 }}>
                    {webhooks.map((w) => (
                      <li key={w.id} style={{ fontSize: 13, borderBottom: '1px solid var(--radar-border)', paddingBottom: 8 }}>
                        <strong>{w.name}</strong> · {w.status} · {w.url}
                        <div style={{ color: 'var(--radar-muted)' }}>{w.event_types.join(', ')}</div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                          <Button variant="secondary" onClick={() => void webhookAction(w, w.status === 'active' ? 'pause' : 'resume')}>
                            {w.status === 'active' ? (pl ? 'Wstrzymaj' : 'Pause') : pl ? 'Wznów' : 'Resume'}
                          </Button>
                          <Button variant="secondary" onClick={() => void loadDeliveries(w)}>
                            {pl ? 'Pokaż dostawy' : 'Show deliveries'}
                          </Button>
                          <Button variant="danger" onClick={() => void webhookAction(w, 'delete')}>
                            {pl ? 'Usuń' : 'Delete'}
                          </Button>
                        </div>
                        {deliveries[w.id] ? (
                          deliveries[w.id]!.length === 0 ? (
                            <p style={{ color: 'var(--radar-muted)' }}>{pl ? 'Brak dostaw.' : 'No deliveries yet.'}</p>
                          ) : (
                            <ul style={{ margin: '6px 0 0', paddingLeft: 16 }}>
                              {deliveries[w.id]!.map((d) => (
                                <li key={d.id}>
                                  {d.event_type} · {d.status} · {pl ? 'próby' : 'attempts'}: {d.attempts}
                                  {d.last_status_code ? ` · HTTP ${d.last_status_code}` : ''}
                                  {d.last_error ? ` · ${d.last_error}` : ''}
                                </li>
                              ))}
                            </ul>
                          )
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
