import { Suspense, lazy, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { detectLocale, t, type Locale } from '@radar/i18n';
import { Button, RadarIcon, Skeleton, ensureUiStyles } from '@radar/ui';
import { api, getActiveOrganizationId, setActiveOrganizationId, type OrganizationDto, type UserDto } from './api.js';
import { flushQueue } from './offlineQueue.js';
import { shouldShowUpdateBanner, swStore } from './pwa.js';
import { AuthPage } from './pages/AuthPage.js';

ensureUiStyles();

// Route-level code splitting (Stage 7): every section is its own chunk;
// the initial bundle carries only the shell + auth + vendor.
const DashboardPage = lazy(() => import('./pages/DashboardPage.js').then((m) => ({ default: m.DashboardPage })));
const NewTaskPage = lazy(() => import('./pages/NewTaskPage.js').then((m) => ({ default: m.NewTaskPage })));
const HomePage = lazy(() => import('./pages/HomePage.js').then((m) => ({ default: m.HomePage })));
const WatchPage = lazy(() => import('./pages/WatchPage.js').then((m) => ({ default: m.WatchPage })));
const WorkflowPage = lazy(() => import('./pages/WorkflowPage.js').then((m) => ({ default: m.WorkflowPage })));
const AgentsPage = lazy(() => import('./pages/AgentsPage.js').then((m) => ({ default: m.AgentsPage })));
const KnowledgePage = lazy(() => import('./pages/KnowledgePage.js').then((m) => ({ default: m.KnowledgePage })));
const ReportsPage = lazy(() => import('./pages/ReportsPage.js').then((m) => ({ default: m.ReportsPage })));
const SourcesPage = lazy(() => import('./pages/SourcesPage.js').then((m) => ({ default: m.SourcesPage })));
const HistoryPage = lazy(() => import('./pages/HistoryPage.js').then((m) => ({ default: m.HistoryPage })));
const LearningPage = lazy(() => import('./pages/LearningPage.js').then((m) => ({ default: m.LearningPage })));
const IntegrationsPage = lazy(() => import('./pages/IntegrationsPage.js').then((m) => ({ default: m.IntegrationsPage })));
const CostsPage = lazy(() => import('./pages/CostsPage.js').then((m) => ({ default: m.CostsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage.js').then((m) => ({ default: m.SettingsPage })));

export type View =
  | 'dashboard'
  | 'new'
  | 'search'
  | 'watch'
  | 'workflow'
  | 'agents'
  | 'knowledge'
  | 'reports'
  | 'sources'
  | 'history'
  | 'learning'
  | 'integrations'
  | 'costs'
  | 'settings';

const VIEW_HASH: Record<View, string> = {
  dashboard: '#/dashboard',
  new: '#/new',
  search: '#/search',
  watch: '#/watch',
  workflow: '#/workflow',
  agents: '#/agents',
  knowledge: '#/knowledge',
  reports: '#/reports',
  sources: '#/sources',
  history: '#/history',
  learning: '#/learning',
  integrations: '#/integrations',
  costs: '#/costs',
  settings: '#/settings',
};

function viewFromHash(): View {
  const h = window.location.hash.replace('#/', '').replace('#', '');
  if (h === 'missions') return 'workflow'; // legacy alias
  if (h === 'security' || h === 'home') return h === 'security' ? 'settings' : 'search';
  return (Object.keys(VIEW_HASH) as View[]).includes(h as View) ? (h as View) : 'dashboard';
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const SHELL_CSS = `
.radar-shell{display:grid;grid-template-columns:232px 1fr;min-height:100dvh}
.radar-sidebar{border-right:1px solid var(--radar-border);padding:14px 10px;display:flex;flex-direction:column;gap:2px;position:sticky;top:0;height:100dvh;overflow:auto}
.radar-navlink{display:flex;align-items:center;gap:8px;width:100%;text-align:left;padding:9px 10px;border-radius:8px;border:1px solid transparent;background:none;color:var(--radar-text);cursor:pointer;font:inherit;font-size:14px;min-height:40px}
.radar-navlink:hover{background:var(--radar-surface-muted)}
.radar-navlink[aria-current="page"]{background:var(--radar-surface-muted);border-color:var(--radar-border);font-weight:600}
.radar-navlink:disabled{color:var(--radar-muted);cursor:not-allowed}
.radar-bottombar{display:none}
.radar-morepanel{display:none}
.radar-skip{position:absolute;left:-9999px;top:0;background:var(--radar-accent);color:#fff;padding:10px 14px;z-index:60;border-radius:0 0 8px 0}
.radar-skip:focus{left:0}
@media (max-width:900px){
  .radar-shell{grid-template-columns:1fr}
  .radar-sidebar{display:none}
  .radar-bottombar{display:flex;position:fixed;left:0;right:0;bottom:0;background:var(--radar-surface);border-top:1px solid var(--radar-border);z-index:50;padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
  .radar-bottombar button{flex:1;background:none;border:none;color:var(--radar-text);font:inherit;font-size:11px;padding:8px 2px;min-height:48px;cursor:pointer;border-radius:8px}
  .radar-bottombar button[aria-current="page"]{background:var(--radar-surface-muted);font-weight:700}
  .radar-morepanel{display:block;position:fixed;left:8px;right:8px;bottom:76px;background:var(--radar-surface);border:1px solid var(--radar-border);border-radius:12px;z-index:51;padding:10px;box-shadow:0 8px 30px rgba(0,0,0,.35);max-height:60dvh;overflow:auto}
  .radar-main{padding-bottom:84px}
}
`;

export function App() {
  const [locale, setLocale] = useState<Locale>(() => detectLocale(navigator.language));
  const [user, setUser] = useState<UserDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setViewState] = useState<View>(() => viewFromHash());
  const [orgs, setOrgs] = useState<OrganizationDto[]>([]);
  const [online, setOnline] = useState(navigator.onLine);
  const [moreOpen, setMoreOpen] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [theme, setTheme] = useState<'system' | 'dark' | 'light'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : document.documentElement.dataset.theme === 'light' ? 'light' : 'system',
  );
  const swState = useSyncExternalStore(
    (fn) => swStore.subscribe(fn),
    () => swStore.state,
  );

  const setView = useCallback((next: View) => {
    setViewState(next);
    setMoreOpen(false);
    if (window.location.hash !== VIEW_HASH[next]) window.location.hash = VIEW_HASH[next];
  }, []);

  useEffect(() => {
    const onHash = () => setViewState(viewFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const on = () => {
      setOnline(true);
      // Foreground sync: flush queued searches/missions on reconnect.
      void flushQueue().catch(() => undefined);
    };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    if (navigator.onLine) void flushQueue().catch(() => undefined);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setInstallPrompt(null);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const loadSession = useCallback(async () => {
    try {
      const me = await api<UserDto>('/v1/users/me');
      setUser(me);
      setLocale(me.locale === 'en' ? 'en' : 'pl');
      const orgRes = await api<{ items: OrganizationDto[] }>('/v1/organizations');
      setOrgs(orgRes.items);
      if (!getActiveOrganizationId() && orgRes.items[0]) setActiveOrganizationId(orgRes.items[0].id);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  function applyTheme(next: 'system' | 'dark' | 'light') {
    setTheme(next);
    if (next === 'system') {
      delete document.documentElement.dataset.theme;
      localStorage.removeItem('radar-theme');
    } else {
      document.documentElement.dataset.theme = next;
      localStorage.setItem('radar-theme', next);
    }
  }

  async function logout() {
    await api('/v1/auth/logout', { method: 'POST', body: '{}' }).catch(() => undefined);
    setUser(null);
    setOrgs([]);
    setActiveOrganizationId(null);
  }

  async function doInstall() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === 'accepted') setInstalled(true);
    setInstallPrompt(null);
  }

  if (loading) {
    return (
      <main style={{ maxWidth: 720, margin: '8vh auto', padding: 16 }}>
        <Skeleton lines={5} />
      </main>
    );
  }

  if (!user) {
    return <AuthPage locale={locale} onAuthed={() => void loadSession()} />;
  }

  const pl = locale === 'pl';
  const activeOrg = orgs.find((o) => o.id === getActiveOrganizationId()) ?? orgs[0];
  const effectiveTheme: 'light' | 'dark' =
    theme === 'system' ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme;
  const install = { canInstall: installPrompt !== null, installed, onInstall: () => void doInstall() };

  const NAV: { view: View; label: string }[] = [
    { view: 'dashboard', label: 'Dashboard' },
    { view: 'new', label: pl ? 'Nowe zadanie' : 'New task' },
    { view: 'search', label: pl ? 'Deep Search' : 'Deep Search' },
    { view: 'watch', label: pl ? 'Monitoring' : 'Monitoring' },
    { view: 'workflow', label: 'Workflow' },
    { view: 'agents', label: pl ? 'Agenci' : 'Agents' },
    { view: 'knowledge', label: pl ? 'Baza wiedzy' : 'Knowledge base' },
    { view: 'reports', label: pl ? 'Raporty' : 'Reports' },
    { view: 'sources', label: pl ? 'Źródła' : 'Sources' },
    { view: 'history', label: pl ? 'Historia' : 'History' },
    { view: 'learning', label: pl ? 'Uczenie' : 'Learning' },
    { view: 'integrations', label: pl ? 'Integracje' : 'Integrations' },
    { view: 'costs', label: pl ? 'Koszty AI' : 'AI costs' },
    { view: 'settings', label: pl ? 'Ustawienia' : 'Settings' },
  ];
  const MOBILE_PRIMARY: View[] = ['dashboard', 'new', 'search', 'watch'];

  const navLink = (item: { view: View; label: string }) => (
    <button
      key={item.view}
      type="button"
      className="radar-navlink"
      aria-current={view === item.view ? 'page' : undefined}
      onClick={() => setView(item.view)}
    >
      {item.label}
    </button>
  );

  return (
    <div style={{ minHeight: '100dvh', background: 'var(--radar-bg)', color: 'var(--radar-text)', fontFamily: 'var(--radar-font)' }}>
      <style>{SHELL_CSS}</style>
      <a className="radar-skip" href="#main">
        {pl ? 'Przejdź do treści' : 'Skip to content'}
      </a>
      {shouldShowUpdateBanner(swState) ? (
        <div
          role="alert"
          style={{
            display: 'flex',
            gap: 10,
            alignItems: 'center',
            flexWrap: 'wrap',
            padding: '10px 16px',
            background: 'var(--radar-surface-muted)',
            borderBottom: '1px solid var(--radar-border)',
          }}
        >
          <span>{pl ? 'Dostępna aktualizacja RADAR.' : 'A RADAR update is available.'}</span>
          <Button onClick={() => void swStore.applyUpdate()}>{pl ? 'Odśwież' : 'Refresh'}</Button>
          <Button variant="secondary" onClick={() => swStore.emit({ type: 'dismiss' })}>
            {pl ? 'Później' : 'Later'}
          </Button>
        </div>
      ) : null}
      <div className="radar-shell">
        <aside className="radar-sidebar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px 12px' }}>
            <RadarIcon width={26} height={26} />
            <strong>RADAR</strong>
          </div>
          <nav aria-label={pl ? 'Sekcje RADAR' : 'RADAR sections'} style={{ display: 'grid', gap: 2 }}>
            {NAV.map(navLink)}
            <button type="button" className="radar-navlink" disabled title={pl ? 'Planowane — Faza 9' : 'Planned — Phase 9'}>
              RADAR SOCIAL — {pl ? 'Faza 9' : 'Phase 9'}
            </button>
            <button type="button" className="radar-navlink" disabled title={pl ? 'Planowane — Faza 10' : 'Planned — Phase 10'}>
              RADAR ONION — {pl ? 'Faza 10' : 'Phase 10'}
            </button>
          </nav>
          <div style={{ marginTop: 'auto', display: 'grid', gap: 8, padding: '10px 8px 0' }}>
            <label style={{ fontSize: 12, color: 'var(--radar-muted)', display: 'grid', gap: 4 }}>
              {pl ? 'Organizacja' : 'Organization'}
              <select
                aria-label={pl ? 'Organizacja' : 'Organization'}
                value={getActiveOrganizationId() ?? ''}
                onChange={(e) => {
                  setActiveOrganizationId(e.target.value || null);
                  window.location.reload();
                }}
                style={{ minHeight: 36 }}
              >
                {orgs.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name} ({o.role})
                  </option>
                ))}
              </select>
            </label>
            <Button variant="secondary" onClick={() => void logout()}>
              {t(locale, 'auth.logout')}
            </Button>
          </div>
        </aside>
        <div>
          <header
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '10px 16px',
              borderBottom: '1px solid var(--radar-border)',
              flexWrap: 'wrap',
            }}
          >
            <RadarIcon width={22} height={22} />
            <strong style={{ fontSize: 14 }}>RADAR</strong>
            <span style={{ color: 'var(--radar-muted)', fontSize: 12 }}>{t(locale, 'app.tagline')}</span>
            <span style={{ marginLeft: 'auto', fontSize: 12, color: online ? 'var(--radar-success)' : 'var(--radar-warning)' }} role="status">
              {online ? 'online' : 'offline'}
            </span>
            {install.canInstall && !installed ? (
              <Button variant="secondary" onClick={() => void doInstall()}>
                {pl ? 'Zainstaluj' : 'Install'}
              </Button>
            ) : null}
            <span style={{ fontSize: 12, color: 'var(--radar-muted)' }}>{user.email}</span>
            <Button variant="secondary" onClick={() => void logout()}>
              {t(locale, 'auth.logout')}
            </Button>
          </header>
          <main id="main" className="radar-main" style={{ maxWidth: 1080, margin: '0 auto', padding: 16, width: '100%', boxSizing: 'border-box' }}>
            <Suspense fallback={<Skeleton lines={6} />}>
              {view === 'dashboard' ? <DashboardPage locale={locale} online={online} onNavigate={(v) => setView(v as View)} install={install} /> : null}
              {view === 'new' ? <NewTaskPage locale={locale} online={online} onNavigate={(v) => setView(v as View)} /> : null}
              {view === 'search' ? <HomePage locale={locale} online={online} onNavigate={(v) => setView(v as View)} /> : null}
              {view === 'watch' ? <WatchPage locale={locale} /> : null}
              {view === 'workflow' ? <WorkflowPage locale={locale} /> : null}
              {view === 'agents' ? <AgentsPage locale={locale} /> : null}
              {view === 'knowledge' ? <KnowledgePage locale={locale} /> : null}
              {view === 'reports' ? <ReportsPage locale={locale} /> : null}
              {view === 'sources' ? <SourcesPage locale={locale} /> : null}
              {view === 'history' ? <HistoryPage locale={locale} onNavigate={(v) => setView(v as View)} /> : null}
              {view === 'learning' ? <LearningPage locale={locale} /> : null}
              {view === 'integrations' ? <IntegrationsPage locale={locale} /> : null}
              {view === 'costs' ? <CostsPage locale={locale} /> : null}
              {view === 'settings' ? (
                <SettingsPage
                  locale={locale}
                  onLocaleChange={setLocale}
                  theme={effectiveTheme}
                  onThemeToggle={() => applyTheme(effectiveTheme === 'dark' ? 'light' : 'dark')}
                  user={user}
                  role={activeOrg?.role ?? ''}
                  onUserChange={setUser}
                  install={install}
                />
              ) : null}
            </Suspense>
          </main>
        </div>
      </div>
      {moreOpen ? (
        <div className="radar-morepanel" role="dialog" aria-label={pl ? 'Wszystkie sekcje' : 'All sections'}>
          <nav aria-label={pl ? 'Wszystkie sekcje' : 'All sections'} style={{ display: 'grid', gap: 2 }}>
            {NAV.map(navLink)}
            <button type="button" className="radar-navlink" disabled>
              RADAR SOCIAL — {pl ? 'Faza 9' : 'Phase 9'}
            </button>
            <button type="button" className="radar-navlink" disabled>
              RADAR ONION — {pl ? 'Faza 10' : 'Phase 10'}
            </button>
          </nav>
        </div>
      ) : null}
      <nav className="radar-bottombar" aria-label={pl ? 'Nawigacja mobilna' : 'Mobile navigation'}>
        {MOBILE_PRIMARY.map((v) => (
          <button key={v} type="button" aria-current={view === v ? 'page' : undefined} onClick={() => setView(v)}>
            {NAV.find((n) => n.view === v)?.label}
          </button>
        ))}
        <button
          type="button"
          aria-expanded={moreOpen}
          aria-current={!MOBILE_PRIMARY.includes(view) ? 'page' : undefined}
          onClick={() => setMoreOpen((o) => !o)}
        >
          {pl ? 'Więcej' : 'More'}
        </button>
      </nav>
    </div>
  );
}
