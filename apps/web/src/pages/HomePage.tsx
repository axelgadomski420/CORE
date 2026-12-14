import { useCallback, useEffect, useState } from 'react';
import { t, type Locale } from '@radar/i18n';
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  OfflineBanner,
  ProviderStatusBadge,
  SearchField,
  Skeleton,
} from '@radar/ui';
import {
  api,
  type ExecutedSearchDto,
  type MissionDto,
  type ProviderRegistryDto,
  type SearchRecordDto,
  type WorkflowTemplateDto,
} from '../api.js';

interface ModuleShortcut {
  id: string;
  label: string;
  available: boolean;
  phase?: number;
  action?: () => void;
}

/**
 * RADAR HOME (ARCHITECTURE §6, DESIGN_SYSTEM §3) — Stage 5 scope:
 * the search field executes a REAL multi-source search via /v1/search
 * (query planner, provider fan-out, deterministic ranking with visible
 * score components, provenance and claims per result), missions are
 * created with a real rule-based NEXUS plan, module shortcuts mark
 * unimplemented modules as planned (never fake clicks), service status
 * comes from /v1/health and the provider registry with health evidence.
 */
export function HomePage(props: {
  locale: Locale;
  online: boolean;
  onNavigate: (view: string) => void;
}) {
  const locale = props.locale;
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searches, setSearches] = useState<SearchRecordDto[] | null>(null);
  const [missions, setMissions] = useState<MissionDto[] | null>(null);
  const [providers, setProviders] = useState<ProviderRegistryDto[] | null>(null);
  const [executed, setExecuted] = useState<ExecutedSearchDto | null>(null);
  const [searching, setSearching] = useState(false);
  const [templates, setTemplates] = useState<WorkflowTemplateDto[]>([]);
  const [templateKey, setTemplateKey] = useState<string>('');
  const [health, setHealth] = useState<string | null>(null);
  const [queuedOffline, setQueuedOffline] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('radar-offline-queue') ?? '[]') as string[];
    } catch {
      return [];
    }
  });

  const load = useCallback(async () => {
    try {
      const [s, m, p, h] = await Promise.all([
        api<{ items: SearchRecordDto[] }>('/v1/searches?limit=5'),
        api<{ items: MissionDto[] }>('/v1/missions?limit=5'),
        api<{ items: ProviderRegistryDto[] }>('/v1/providers'),
        fetch('/v1/health', { credentials: 'include' }).then((r) => r.json() as Promise<{ status: string }>),
      ]);
      setSearches(s.items);
      setMissions(m.items);
      setProviders(p.items);
      setHealth(h.status);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void api<{ items: WorkflowTemplateDto[] }>('/v1/templates')
      .then((r) => setTemplates(r.items))
      .catch(() => setTemplates([]));
  }, []);

  // Flush the offline queue when connectivity returns (foreground sync, ADR-7).
  useEffect(() => {
    if (!props.online || queuedOffline.length === 0) return;
    const pending = [...queuedOffline];
    setQueuedOffline([]);
    localStorage.setItem('radar-offline-queue', '[]');
    void (async () => {
      for (const q of pending) {
        await api('/v1/search', { method: 'POST', body: JSON.stringify({ query: q }) }).catch(() => undefined);
      }
      await load();
    })();
  }, [props.online, queuedOffline, load]);

  async function submitSearch() {
    const value = query.trim();
    if (!value) return;
    setError(null);
    setNotice(null);
    if (!props.online) {
      const next = [...queuedOffline, value];
      setQueuedOffline(next);
      localStorage.setItem('radar-offline-queue', JSON.stringify(next));
      setQuery('');
      setNotice(locale === 'pl' ? 'Offline: zapytanie zapisane w kolejce lokalnej, wyślemy po powrocie sieci.' : 'Offline: query queued locally, will send when back online.');
      return;
    }
    try {
      setSearching(true);
      const result = await api<ExecutedSearchDto>('/v1/search', {
        method: 'POST',
        body: JSON.stringify({ query: value }),
      });
      setExecuted(result);
      setQuery('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSearching(false);
    }
  }

  async function createMission() {
    const value = query.trim();
    if (!value) return;
    setError(null);
    try {
      const mission = await api<MissionDto>('/v1/missions', {
        method: 'POST',
        headers: { 'Idempotency-Key': `web-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` },
        body: JSON.stringify({ goal: value, ...(templateKey ? { template_key: templateKey } : {}) }),
      });
      setNotice(mission.notice ?? null);
      setQuery('');
      await load();
      props.onNavigate('missions');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const modules: ModuleShortcut[] = [
    { id: 'search', label: 'RADAR SEARCH', available: true },
    { id: 'missions', label: 'NEXUS / Misje', available: true, action: () => props.onNavigate('missions') },
    { id: 'agents', label: 'NEXUS / Agenci, modele, budżety', available: true, action: () => props.onNavigate('agents') },
    { id: 'knowledge', label: 'RADAR KNOWLEDGE', available: true, action: () => props.onNavigate('knowledge') },
    { id: 'watch', label: 'RADAR WATCH', available: true, action: () => props.onNavigate('watch') },
    { id: 'social', label: 'RADAR SOCIAL', available: false, phase: 6 },
    { id: 'onion', label: 'RADAR ONION', available: false, phase: 6 },
    { id: 'security', label: 'Control Center', available: true, action: () => props.onNavigate('security') },
  ];

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      {!props.online ? <OfflineBanner text={t(locale, 'common.offline')} /> : null}
      <Card>
        <h1 style={{ marginTop: 0, fontSize: 20 }}>RADAR — {t(locale, 'app.tagline')}</h1>
        <SearchField
          value={query}
          onChange={setQuery}
          onSubmit={() => void submitSearch()}
          placeholder={t(locale, 'home.searchPlaceholder')}
          submitLabel={t(locale, 'home.searchSubmit')}
        />
        <div style={{ marginTop: 12, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <Button variant="secondary" onClick={() => void createMission()} disabled={!query.trim()}>
            {t(locale, 'home.createMission')}
          </Button>
          <label style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
            {locale === 'pl' ? 'Szablon workflow (opcjonalnie):' : 'Workflow template (optional):'}{' '}
            <select value={templateKey} onChange={(e) => setTemplateKey(e.target.value)} aria-label="Workflow template">
              <option value="">{locale === 'pl' ? '— plan regułowy —' : '— rule-based plan —'}</option>
              {templates.map((tpl) => (
                <option key={`${tpl.key}@${tpl.version}`} value={tpl.key}>
                  {tpl.name} (v{tpl.version})
                </option>
              ))}
            </select>
          </label>
        </div>
        {notice ? (
          <p role="status" style={{ color: 'var(--radar-muted)' }}>
            {notice}
          </p>
        ) : null}
        {error ? <ErrorState title={t(locale, 'common.error')} body={error} retry={() => void load()} /> : null}
        {queuedOffline.length > 0 ? (
          <p style={{ color: 'var(--radar-warning)' }}>
            {locale === 'pl' ? `W kolejce offline: ${queuedOffline.length}` : `Offline queue: ${queuedOffline.length}`}
          </p>
        ) : null}
      </Card>

      {searching ? (
        <Card>
          <Skeleton lines={4} />
        </Card>
      ) : null}
      {executed ? (
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>
            RADAR SEARCH — {executed.query}
            <span style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
              {' '}
              ({executed.planner?.kind ?? executed.intent ?? 'general'})
            </span>
          </h2>
          {executed.provider_statuses?.length ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
              {executed.provider_statuses.map((p) => (
                <span key={p.provider} style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
                  {p.provider}: <ProviderStatusBadge status={p.status === 'ok' ? 'connected' : p.status === 'unconfigured' ? 'disabled' : 'temporarily_unavailable'} label={`${p.status}${p.error ? ` — ${p.error}` : ''} · ${p.latency_ms} ms`} />
                </span>
              ))}
            </div>
          ) : null}
          {executed.unavailable?.length ? (
            <p style={{ fontSize: 13, color: 'var(--radar-warning)' }}>
              {locale === 'pl' ? 'Źródła niedostępne: ' : 'Unavailable sources: '}
              {executed.unavailable.map((u) => `${u.providerId} (${u.reason})`).join('; ')}
            </p>
          ) : null}
          {executed.results.length === 0 ? (
            <EmptyState title={locale === 'pl' ? 'Brak wyników — providery odpowiedziały uczciwie (patrz statusy powyżej).' : 'No results — providers answered honestly (see statuses above).'} />
          ) : (
            <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 12 }}>
              {executed.results.map((r) => (
                <li key={r.id}>
                  <a href={r.url} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>
                    {r.title}
                  </a>
                  <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
                    {r.domain} · {r.provider} · {r.category} · {locale === 'pl' ? 'weryfikacja' : 'verification'}: {r.verification_status}
                    {r.is_primary_source ? ` · ${locale === 'pl' ? 'źródło pierwotne' : 'primary source'}` : ''}
                    {r.published_at ? ` · ${locale === 'pl' ? 'publikacja' : 'published'}: ${r.published_at.slice(0, 10)}` : ''}
                    {' · '}
                    {locale === 'pl' ? 'pobrano' : 'fetched'}: {r.fetched_at.slice(0, 16).replace('T', ' ')}
                  </div>
                  <div style={{ fontSize: 13 }}>{r.snippet}</div>
                  <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
                    score {r.relevance_score.toFixed(2)} = {locale === 'pl' ? 'trafność' : 'relevance'} {r.score_breakdown.relevance.toFixed(2)} ·{' '}
                    {locale === 'pl' ? 'autorytet' : 'authority'} {r.score_breakdown.authority.toFixed(2)} · {locale === 'pl' ? 'świeżość' : 'freshness'}{' '}
                    {r.score_breakdown.freshness.toFixed(2)}
                  </div>
                </li>
              ))}
            </ol>
          )}
          {executed.claims.length ? (
            <div style={{ marginTop: 14, borderTop: '1px solid var(--radar-border)', paddingTop: 10 }}>
              <h3 style={{ fontSize: 14, margin: '0 0 8px' }}>{locale === 'pl' ? 'Twierdzenia (provenance)' : 'Claims (provenance)'}</h3>
              <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
                {executed.claims.map((c) => (
                  <li key={c.id} style={{ fontSize: 13, color: c.claim_type === 'contradicted' ? 'var(--radar-warning)' : undefined }}>
                    {c.statement}{' '}
                    <span style={{ color: 'var(--radar-muted)' }}>
                      [{c.claim_type} · {c.status} · {(c.confidence * 100).toFixed(0)}% · {locale === 'pl' ? 'źródeł' : 'sources'}: {c.citations.length}]
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {executed.duplicates_removed ? (
            <p style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
              {locale === 'pl' ? `Duplikaty usunięte (agent DUPLICATE): ${executed.duplicates_removed}` : `Duplicates removed (DUPLICATE agent): ${executed.duplicates_removed}`}
            </p>
          ) : null}
        </Card>
      ) : null}

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{t(locale, 'home.modules')}</h2>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {modules.map((m) =>
            m.available ? (
              <Button key={m.id} variant="secondary" onClick={m.action}>
                {m.label}
              </Button>
            ) : (
              <Button key={m.id} variant="secondary" disabled title={t(locale, 'module.planned', { phase: m.phase ?? '' })}>
                {m.label} — {t(locale, 'module.planned', { phase: m.phase ?? '' })}
              </Button>
            ),
          )}
        </div>
      </Card>

      <div style={{ display: 'grid', gap: 20, gridTemplateColumns: 'repeat(auto-fit,minmax(280px,1fr))' }}>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{t(locale, 'home.recentSearches')}</h2>
          {searches === null ? (
            <Skeleton lines={3} />
          ) : searches.length === 0 ? (
            <EmptyState title={t(locale, 'common.empty')} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {searches.map((s) => (
                <li key={s.id}>
                  {s.query} <span style={{ color: 'var(--radar-muted)' }}>({s.status})</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{t(locale, 'home.recentMissions')}</h2>
          {missions === null ? (
            <Skeleton lines={3} />
          ) : missions.length === 0 ? (
            <EmptyState title={t(locale, 'common.empty')} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {missions.map((m) => (
                <li key={m.id}>
                  {m.goal} <span style={{ color: 'var(--radar-muted)' }}>({m.status})</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{t(locale, 'home.serviceStatus')}</h2>
          <p>
            API: {health === null ? '…' : health === 'ok' ? <ProviderStatusBadge status="connected" label="ok" /> : <ProviderStatusBadge status="temporarily_unavailable" label={health} />}
          </p>
          {providers === null ? (
            <Skeleton lines={4} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
              {providers.map((p) => (
                <li key={p.code} style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                  <span>
                    {p.name}
                    {p.last_checked_at ? (
                      <span style={{ color: 'var(--radar-muted)', fontSize: 12 }}>
                        {' '}
                        · {locale === 'pl' ? 'sprawdzono' : 'checked'} {p.last_checked_at.slice(0, 16).replace('T', ' ')}
                        {p.latest_health?.latency_ms != null ? ` · ${p.latest_health.latency_ms} ms` : ''}
                        {p.latest_health?.error ? ` · ${p.latest_health.error}` : ''}
                      </span>
                    ) : null}
                  </span>
                  <ProviderStatusBadge status={p.status} />
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}
