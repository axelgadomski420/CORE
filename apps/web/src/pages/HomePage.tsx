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
  type MissionDto,
  type ProviderStatusDto,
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
 * RADAR HOME (ARCHITECTURE §6, DESIGN_SYSTEM §3) — Phase 3 scope:
 * search field records the query via the API (search execution is Phase 4
 * and is labelled as such), missions are created with a real rule-based
 * NEXUS plan, module shortcuts mark unimplemented modules as planned
 * (never fake clicks), service status comes from /v1/health and the
 * provider registry.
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
  const [providers, setProviders] = useState<ProviderStatusDto[] | null>(null);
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
        api<{ items: ProviderStatusDto[] }>('/v1/status/providers'),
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
        await api('/v1/searches', { method: 'POST', body: JSON.stringify({ query: q }) }).catch(() => undefined);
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
      const record = await api<SearchRecordDto>('/v1/searches', {
        method: 'POST',
        body: JSON.stringify({ query: value }),
      });
      setNotice(record.notice);
      setQuery('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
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
    { id: 'search', label: 'RADAR SEARCH', available: false, phase: 4 },
    { id: 'missions', label: 'NEXUS / Misje', available: true, action: () => props.onNavigate('missions') },
    { id: 'agents', label: 'NEXUS / Agenci, modele, budżety', available: true, action: () => props.onNavigate('agents') },
    { id: 'knowledge', label: 'RADAR KNOWLEDGE', available: false, phase: 5 },
    { id: 'watch', label: 'RADAR WATCH', available: false, phase: 6 },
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
                  <span>{p.name}</span>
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
