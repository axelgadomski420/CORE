import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, ErrorState, Field, Skeleton } from '@radar/ui';
import { api, type UserDto } from '../api.js';
import { buildInfo } from '../buildInfo.js';
import { browserEnv, isIOS, isStandalone, needsHomeScreenInstall, pushBlockedByIosInstall, pushSupported } from '../platform.js';
import { urlBase64ToUint8Array } from '../pwa.js';
import { SecurityPage } from './SecurityPage.js';

interface PushConfigDto {
  configured: boolean;
  vapid_public_key: string | null;
}
interface PushSubDto {
  id: string;
  endpoint_host: string;
  created_at: string;
}
interface AutonomyDto {
  autonomy_level: number;
  kill_switch: boolean;
  router_mode: string;
  paid_budget_usd: string;
  note?: string;
}

/**
 * Ustawienia (Stage 7, master prompt §13.14): profile, PWA installation,
 * Web Push (consent only from this explicit toggle; honest states for
 * unconfigured VAPID, iOS home-screen requirement and denied permission),
 * security (MFA/sessions via SecurityPage), autonomy + kill switch,
 * language/theme and the app version from build info.
 */
export function SettingsPage(props: {
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  theme: 'light' | 'dark';
  onThemeToggle: () => void;
  user: UserDto;
  role: string;
  onUserChange: (user: UserDto) => void;
  install: { canInstall: boolean; installed: boolean; onInstall: () => void };
}) {
  const pl = props.locale === 'pl';
  const [pushConfig, setPushConfig] = useState<PushConfigDto | null>(null);
  const [pushSubs, setPushSubs] = useState<PushSubDto[] | null>(null);
  const [pushState, setPushState] = useState<string>('loading');
  const [pushNote, setPushNote] = useState<string | null>(null);
  const [autonomy, setAutonomy] = useState<AutonomyDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refreshPush = useCallback(async () => {
    try {
      const cfg = await api<PushConfigDto>('/v1/push/config');
      setPushConfig(cfg);
      const subs = await api<{ items: PushSubDto[] }>('/v1/push/subscriptions').catch(() => ({ items: [] as PushSubDto[] }));
      setPushSubs(subs.items);
      if (!pushSupported()) setPushState('unsupported');
      else if (pushBlockedByIosInstall(browserEnv())) setPushState('ios-install');
      else if (!cfg.configured) setPushState('unconfigured');
      else if (typeof Notification !== 'undefined' && Notification.permission === 'denied') setPushState('denied');
      else {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        setPushState(sub ? 'subscribed' : 'ready');
      }
    } catch {
      setPushConfig({ configured: false, vapid_public_key: null });
      setPushState('unconfigured');
    }
  }, []);

  const loadAutonomy = useCallback(async () => {
    try {
      setAutonomy(await api<AutonomyDto>('/v1/security/autonomy'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void refreshPush();
    void loadAutonomy();
  }, [refreshPush, loadAutonomy]);

  async function enablePush() {
    if (!pushConfig?.vapid_public_key) return;
    setBusy(true);
    setPushNote(null);
    try {
      // Consent happens only here, from the user's explicit toggle click.
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setPushState(permission === 'denied' ? 'denied' : 'ready');
        setPushNote(pl ? 'Zgoda na powiadomienia nie została udzielona.' : 'Notification permission was not granted.');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(pushConfig.vapid_public_key),
      });
      const json = sub.toJSON();
      await api('/v1/push/subscriptions', {
        method: 'POST',
        body: JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' } }),
      });
      setPushState('subscribed');
      setPushNote(pl ? 'Powiadomienia włączone dla tego urządzenia.' : 'Notifications enabled for this device.');
      await refreshPush();
    } catch (e) {
      setPushNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function disablePush() {
    setBusy(true);
    setPushNote(null);
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await api('/v1/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => undefined);
        await sub.unsubscribe();
      }
      setPushState('ready');
      setPushNote(pl ? 'Powiadomienia wyłączone dla tego urządzenia.' : 'Notifications disabled for this device.');
      await refreshPush();
    } catch (e) {
      setPushNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function setLevel(level: number) {
    setBusy(true);
    try {
      setAutonomy(await api<AutonomyDto>('/v1/security/autonomy', { method: 'PUT', body: JSON.stringify({ autonomy_level: level }) }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function setKillSwitch(active: boolean) {
    setBusy(true);
    try {
      await api('/v1/security/kill-switch', { method: 'POST', body: JSON.stringify({ active }) });
      await loadAutonomy();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const env = browserEnv();
  const iosHint = needsHomeScreenInstall(env);

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 20 }}>{pl ? 'Ustawienia' : 'Settings'}</h1>
      {error ? <ErrorState title={pl ? 'Błąd' : 'Error'} body={error} retry={() => void loadAutonomy()} /> : null}

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Profil' : 'Profile'}</h2>
        <p style={{ fontSize: 13, margin: 0 }}>
          {props.user.email} · {props.user.display_name} · {pl ? 'rola w organizacji' : 'organization role'}: {props.role}
        </p>
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Instalacja aplikacji (PWA)' : 'App installation (PWA)'}</h2>
        {props.install.installed || isStandalone(env) ? (
          <p role="status" style={{ fontSize: 13, margin: 0 }}>
            {pl ? 'RADAR działa jako zainstalowana aplikacja.' : 'RADAR runs as an installed app.'}
          </p>
        ) : iosHint ? (
          <p role="status" style={{ fontSize: 13, margin: 0 }}>
            {pl
              ? 'Na iOS: stuknij „Udostępnij” w Safari, a potem „Do ekranu początkowego” — aplikacja zainstaluje się bez App Store. Powiadomienia push na iOS działają tylko po takiej instalacji.'
              : 'On iOS: tap Share in Safari, then "Add to Home Screen" — the app installs without the App Store. Push notifications on iOS work only after such an install.'}
          </p>
        ) : props.install.canInstall ? (
          <Button onClick={props.install.onInstall}>{pl ? 'Zainstaluj RADAR' : 'Install RADAR'}</Button>
        ) : (
          <p style={{ fontSize: 13, margin: 0, color: 'var(--radar-muted)' }}>
            {pl
              ? 'Przeglądarka nie zgłosiła jeszcze możliwości instalacji (beforeinstallprompt). Zainstaluj z menu przeglądarki, gdy opcja się pojawi.'
              : 'The browser has not offered installation yet (beforeinstallprompt). Use the browser menu when the option appears.'}
          </p>
        )}
        {isIOS(env) ? (
          <p style={{ fontSize: 12, color: 'var(--radar-muted)', marginBottom: 0 }}>
            {pl
              ? 'iOS nie wspiera skrótów manifestu ani beforeinstallprompt — dlatego pokazujemy instrukcję ręczną.'
              : 'iOS supports neither manifest shortcuts nor beforeinstallprompt — hence the manual instructions.'}
          </p>
        ) : null}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Powiadomienia push' : 'Push notifications'}</h2>
        {pushConfig === null ? (
          <Skeleton lines={2} />
        ) : pushState === 'unsupported' ? (
          <p style={{ fontSize: 13, margin: 0 }}>{pl ? 'Ta przeglądarka nie obsługuje Web Push.' : 'This browser does not support Web Push.'}</p>
        ) : pushState === 'ios-install' ? (
          <p role="status" style={{ fontSize: 13, margin: 0 }}>
            {pl
              ? 'Na iOS powiadomienia wymagają instalacji aplikacji na ekranie głównym (sekcja powyżej).'
              : 'On iOS, notifications require installing the app to the home screen (section above).'}
          </p>
        ) : pushState === 'unconfigured' ? (
          <p role="status" style={{ fontSize: 13, margin: 0, color: 'var(--radar-warning)' }}>
            {pl
              ? 'Push nie jest skonfigurowany na serwerze (brak kluczy VAPID) — powiadomienia są niedostępne, nic nie jest symulowane.'
              : 'Push is not configured on the server (no VAPID keys) — notifications are unavailable, nothing is simulated.'}
          </p>
        ) : pushState === 'denied' ? (
          <p role="alert" style={{ fontSize: 13, margin: 0 }}>
            {pl
              ? 'Zgoda na powiadomienia została odrzucona w przeglądarce — zmień ją w ustawieniach witryny, aby włączyć push.'
              : 'Notification permission was denied in the browser — change it in site settings to enable push.'}
          </p>
        ) : (
          <div style={{ display: 'grid', gap: 10 }}>
            <p style={{ fontSize: 13, margin: 0 }}>
              {pushState === 'subscribed'
                ? pl
                  ? 'Włączone na tym urządzeniu. Wysyłamy tylko ogólne komunikaty (alert, ukończenie misji, oczekująca akceptacja) — bez treści poufnych.'
                  : 'Enabled on this device. We send only generic messages (alert, mission finished, pending approval) — no confidential content.'
                : pl
                  ? 'Wyłączone. Włączenie wymaga Twojej zgody w przeglądarce.'
                  : 'Disabled. Enabling asks for your browser permission.'}
            </p>
            {pushState === 'subscribed' ? (
              <Button variant="danger" onClick={() => void disablePush()} disabled={busy}>
                {pl ? 'Wyłącz powiadomienia' : 'Disable notifications'}
              </Button>
            ) : (
              <Button onClick={() => void enablePush()} disabled={busy}>
                {pl ? 'Włącz powiadomienia' : 'Enable notifications'}
              </Button>
            )}
            {pushSubs && pushSubs.length > 0 ? (
              <p style={{ fontSize: 12, color: 'var(--radar-muted)', margin: 0 }}>
                {pl ? 'Zarejestrowane urządzenia' : 'Registered devices'}: {pushSubs.map((s) => s.endpoint_host).join(', ')}
              </p>
            ) : null}
          </div>
        )}
        {pushNote ? (
          <p role="status" style={{ fontSize: 13, marginBottom: 0 }}>
            {pushNote}
          </p>
        ) : null}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Autonomia i kill switch' : 'Autonomy & kill switch'}</h2>
        {autonomy === null ? (
          <Skeleton lines={3} />
        ) : (
          <div style={{ display: 'grid', gap: 10 }}>
            <Field label={pl ? 'Poziom autonomii NEXUS (0–5, zmiana wymaga roli admin)' : 'NEXUS autonomy level (0–5, admin role required)'} id="settings-autonomy">
              <select
                id="settings-autonomy"
                value={autonomy.autonomy_level}
                disabled={busy}
                onChange={(e) => void setLevel(Number(e.target.value))}
                style={{ minHeight: 40 }}
              >
                {[0, 1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </Field>
            <p style={{ fontSize: 13, margin: 0 }}>
              {pl ? 'Tryb routera' : 'Router mode'}: {autonomy.router_mode} · {pl ? 'budżet płatny' : 'paid budget'}: {autonomy.paid_budget_usd} USD ·{' '}
              kill switch: {autonomy.kill_switch ? (pl ? 'AKTYWNY' : 'ENGAGED') : pl ? 'wyłączony' : 'off'}
            </p>
            {autonomy.kill_switch ? (
              <Button variant="secondary" onClick={() => void setKillSwitch(false)} disabled={busy}>
                {pl ? 'Wyłącz kill switch (tylko właściciel)' : 'Release kill switch (owner only)'}
              </Button>
            ) : (
              <Button variant="danger" onClick={() => void setKillSwitch(true)} disabled={busy}>
                {pl ? 'Włącz kill switch (tylko właściciel)' : 'Engage kill switch (owner only)'}
              </Button>
            )}
          </div>
        )}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Język i motyw' : 'Language & theme'}</h2>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <Button variant="secondary" onClick={() => props.onLocaleChange(props.locale === 'pl' ? 'en' : 'pl')}>
            {pl ? 'Switch to English' : 'Przełącz na polski'}
          </Button>
          <Button variant="secondary" onClick={props.onThemeToggle}>
            {pl ? 'Przełącz motyw (jasny/ciemny)' : 'Toggle theme (light/dark)'}
          </Button>
        </div>
      </Card>

      <SecurityPage locale={props.locale} user={props.user} onUserChange={props.onUserChange} />

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Wersja aplikacji' : 'App version'}</h2>
        <p style={{ fontSize: 13, margin: 0 }}>
          RADAR {buildInfo.version} · build: {buildInfo.buildDate} · commit: <code>{buildInfo.commit}</code>
          <br />
          <span style={{ color: 'var(--radar-muted)' }}>
            {pl
              ? 'Nowa wersja ogłaszana jest banerem „Dostępna aktualizacja” — odświeżenie następuje tylko po Twoim kliknięciu.'
              : 'A new version is announced with an "Update available" banner — refresh happens only on your click.'}
          </span>
        </p>
      </Card>
    </div>
  );
}
