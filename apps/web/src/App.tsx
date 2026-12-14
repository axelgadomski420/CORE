import { useCallback, useEffect, useState } from 'react';
import { detectLocale, t, type Locale } from '@radar/i18n';
import { Button, RadarIcon, Skeleton, ensureUiStyles } from '@radar/ui';
import { api, getActiveOrganizationId, setActiveOrganizationId, type OrganizationDto, type UserDto } from './api.js';
import { AgentsPage } from './pages/AgentsPage.js';
import { AuthPage } from './pages/AuthPage.js';
import { HomePage } from './pages/HomePage.js';
import { KnowledgePage } from './pages/KnowledgePage.js';
import { LearningPage } from './pages/LearningPage.js';
import { MissionsPage } from './pages/MissionsPage.js';
import { SecurityPage } from './pages/SecurityPage.js';
import { WatchPage } from './pages/WatchPage.js';

ensureUiStyles();

type View = 'home' | 'missions' | 'agents' | 'learning' | 'security' | 'watch' | 'knowledge';

export function App() {
  const [locale, setLocale] = useState<Locale>(() => detectLocale(navigator.language));
  const [user, setUser] = useState<UserDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<View>('home');
  const [orgs, setOrgs] = useState<OrganizationDto[]>([]);
  const [online, setOnline] = useState(navigator.onLine);
  const [theme, setTheme] = useState<'system' | 'dark' | 'light'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : document.documentElement.dataset.theme === 'light' ? 'light' : 'system',
  );

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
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

  return (
    <div style={{ minHeight: '100dvh', background: 'var(--radar-bg)', color: 'var(--radar-text)', fontFamily: 'var(--radar-font)' }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '12px 16px',
          borderBottom: '1px solid var(--radar-border)',
          flexWrap: 'wrap',
        }}
      >
        <RadarIcon width={26} height={26} />
        <strong>RADAR</strong>
        <span style={{ color: 'var(--radar-muted)', fontSize: 12 }}>{t(locale, 'app.tagline')}</span>
        <nav aria-label="RADAR" style={{ display: 'flex', gap: 8, marginLeft: 'auto', flexWrap: 'wrap' }}>
          <Button variant={view === 'home' ? 'primary' : 'secondary'} onClick={() => setView('home')}>
            Home
          </Button>
          <Button variant={view === 'missions' ? 'primary' : 'secondary'} onClick={() => setView('missions')}>
            {locale === 'pl' ? 'Misje' : 'Missions'}
          </Button>
          <Button variant={view === 'agents' ? 'primary' : 'secondary'} onClick={() => setView('agents')}>
            NEXUS
          </Button>
          <Button variant={view === 'learning' ? 'primary' : 'secondary'} onClick={() => setView('learning')}>
            {locale === 'pl' ? 'Uczenie' : 'Learning'}
          </Button>
          <Button variant={view === 'watch' ? 'primary' : 'secondary'} onClick={() => setView('watch')}>
            WATCH
          </Button>
          <Button variant={view === 'knowledge' ? 'primary' : 'secondary'} onClick={() => setView('knowledge')}>
            KNOWLEDGE
          </Button>
          <Button variant={view === 'security' ? 'primary' : 'secondary'} onClick={() => setView('security')}>
            Control Center
          </Button>
        </nav>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, color: 'var(--radar-muted)' }}>
          {locale === 'pl' ? 'Organizacja' : 'Organization'}
          <select
            aria-label={locale === 'pl' ? 'Organizacja' : 'Organization'}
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
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, color: 'var(--radar-muted)' }}>
          PL/EN
          <select
            aria-label="Language"
            value={locale}
            onChange={(e) => setLocale(e.target.value as Locale)}
            style={{ minHeight: 36 }}
          >
            <option value="pl">Polski</option>
            <option value="en">English</option>
          </select>
        </label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, color: 'var(--radar-muted)' }}>
          {locale === 'pl' ? 'Motyw' : 'Theme'}
          <select aria-label="Theme" value={theme} onChange={(e) => applyTheme(e.target.value as typeof theme)} style={{ minHeight: 36 }}>
            <option value="system">{locale === 'pl' ? 'Systemowy' : 'System'}</option>
            <option value="dark">Obsidian</option>
            <option value="light">Pearl</option>
          </select>
        </label>
        <Button variant="secondary" onClick={() => void logout()}>
          {t(locale, 'auth.logout')}
        </Button>
      </header>
      <main style={{ maxWidth: 1080, margin: '0 auto', padding: 16 }}>
        {view === 'home' ? <HomePage locale={locale} online={online} onNavigate={(v) => setView(v as View)} /> : null}
        {view === 'missions' ? <MissionsPage locale={locale} /> : null}
        {view === 'agents' ? <AgentsPage locale={locale} /> : null}
        {view === 'learning' ? <LearningPage locale={locale} /> : null}
        {view === 'watch' ? <WatchPage locale={locale} /> : null}
        {view === 'knowledge' ? <KnowledgePage locale={locale} /> : null}
        {view === 'security' ? <SecurityPage locale={locale} user={user} onUserChange={setUser} /> : null}
      </main>
    </div>
  );
}
