import { useState } from 'react';
import { detectLocale, t, type Locale } from '@radar/i18n';
import { Button, Card, ErrorState, Field, Input, RadarIcon } from '@radar/ui';
import { api, type UserDto } from '../api.js';

export function AuthPage(props: { locale: Locale; onAuthed: (user: UserDto) => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [totp, setTotp] = useState('');
  const [recovery, setRecovery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const locale = props.locale;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'register') {
        const user = await api<UserDto>('/v1/auth/register', {
          method: 'POST',
          body: JSON.stringify({ email, password, display_name: displayName, locale: detectLocale(navigator.language) }),
        });
        props.onAuthed(user);
      } else {
        const user = await api<UserDto>('/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            email,
            password,
            ...(totp ? { totp_code: totp } : {}),
            ...(recovery ? { recovery_code: recovery } : {}),
          }),
        });
        props.onAuthed(user);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ maxWidth: 440, margin: '8vh auto', padding: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <RadarIcon width={30} height={30} />
        <div>
          <strong style={{ fontSize: 22 }}>RADAR</strong>
          <div style={{ color: 'var(--radar-muted)', fontSize: 12 }}>{t(locale, 'app.tagline')}</div>
        </div>
      </div>
      <Card>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          style={{ display: 'grid', gap: 14 }}
        >
          <h1 style={{ margin: 0, fontSize: 19 }}>{mode === 'login' ? t(locale, 'auth.login') : t(locale, 'auth.register')}</h1>
          {error ? <ErrorState title={t(locale, 'common.error')} body={error} /> : null}
          {mode === 'register' ? (
            <Field label={t(locale, 'auth.displayName')} id="display-name">
              <Input id="display-name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} required autoComplete="name" />
            </Field>
          ) : null}
          <Field label={t(locale, 'auth.email')} id="email">
            <Input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          </Field>
          <Field label={t(locale, 'auth.password')} id="password">
            <Input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={mode === 'register' ? 12 : 1}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
            />
          </Field>
          {mode === 'login' ? (
            <>
              <Field label={t(locale, 'auth.totp')} id="totp">
                <Input id="totp" inputMode="numeric" value={totp} onChange={(e) => setTotp(e.target.value)} autoComplete="one-time-code" />
              </Field>
              <Field label={t(locale, 'auth.recovery')} id="recovery">
                <Input id="recovery" value={recovery} onChange={(e) => setRecovery(e.target.value)} />
              </Field>
            </>
          ) : null}
          <Button type="submit" disabled={busy}>
            {mode === 'login' ? t(locale, 'auth.login') : t(locale, 'auth.register')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setMode(mode === 'login' ? 'register' : 'login')}
          >
            {mode === 'login' ? t(locale, 'auth.register') : t(locale, 'auth.login')}
          </Button>
        </form>
      </Card>
    </main>
  );
}
