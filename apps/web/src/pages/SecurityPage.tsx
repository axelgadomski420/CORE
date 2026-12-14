import { useCallback, useEffect, useState } from 'react';
import { t, type Locale } from '@radar/i18n';
import { Button, Card, ErrorState, Field, Input, Skeleton } from '@radar/ui';
import { api, type UserDto } from '../api.js';

interface SessionDto {
  id: string;
  current: boolean;
  device_name: string | null;
  platform: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked: boolean;
}

export function SecurityPage(props: { locale: Locale; user: UserDto; onUserChange: (u: UserDto) => void }) {
  const locale = props.locale;
  const [sessions, setSessions] = useState<SessionDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enroll, setEnroll] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ items: SessionDto[] }>('/v1/security/sessions');
      setSessions(res.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function startEnroll() {
    setError(null);
    try {
      const res = await api<{ secret: string; otpauth_uri: string }>('/v1/security/mfa/enroll', { method: 'POST', body: '{}' });
      setEnroll(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function confirmEnroll() {
    setError(null);
    try {
      const res = await api<{ recovery_codes: string[] }>('/v1/security/mfa/confirm', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      setRecoveryCodes(res.recovery_codes);
      setEnroll(null);
      props.onUserChange({ ...props.user, mfa_enabled: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function disableMfa() {
    setError(null);
    try {
      await api('/v1/security/mfa/disable', { method: 'POST', body: JSON.stringify({ code }) });
      props.onUserChange({ ...props.user, mfa_enabled: false });
      setCode('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function revoke(id: string) {
    try {
      await api(`/v1/security/sessions/${id}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <Card>
        <h1 style={{ marginTop: 0, fontSize: 19 }}>{t(locale, 'settings.security')}</h1>
        {error ? <ErrorState title={t(locale, 'common.error')} body={error} /> : null}
        <p>
          MFA: {props.user.mfa_enabled ? (locale === 'pl' ? 'włączone' : 'enabled') : locale === 'pl' ? 'wyłączone' : 'disabled'}
        </p>
        {!props.user.mfa_enabled && !enroll ? (
          <Button onClick={() => void startEnroll()}>{t(locale, 'settings.mfaEnable')}</Button>
        ) : null}
        {enroll ? (
          <div style={{ display: 'grid', gap: 10 }}>
            <p style={{ color: 'var(--radar-muted)' }}>
              {locale === 'pl'
                ? 'Dodaj ten sekret do aplikacji TOTP (np. Authenticator), potem potwierdź kodem:'
                : 'Add this secret to your TOTP app, then confirm with a code:'}
            </p>
            <code style={{ wordBreak: 'break-all' }}>{enroll.secret}</code>
            <code style={{ wordBreak: 'break-all', color: 'var(--radar-muted)' }}>{enroll.otpauth_uri}</code>
            <Field label={t(locale, 'settings.mfaConfirm')} id="mfa-code">
              <Input id="mfa-code" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} />
            </Field>
            <Button onClick={() => void confirmEnroll()} disabled={code.length !== 6}>
              {t(locale, 'settings.mfaConfirm')}
            </Button>
          </div>
        ) : null}
        {recoveryCodes ? (
          <div role="alert" style={{ marginTop: 12 }}>
            <strong>{locale === 'pl' ? 'Kody odzyskiwania — pokażemy je tylko raz, zapisz je teraz:' : 'Recovery codes — shown only once, save them now:'}</strong>
            <ul>
              {recoveryCodes.map((c) => (
                <li key={c}>
                  <code>{c}</code>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {props.user.mfa_enabled ? (
          <div style={{ display: 'grid', gap: 10, marginTop: 12 }}>
            <Field label={t(locale, 'auth.totp')} id="mfa-disable-code">
              <Input id="mfa-disable-code" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} />
            </Field>
            <Button variant="danger" onClick={() => void disableMfa()} disabled={code.length !== 6}>
              {locale === 'pl' ? 'Wyłącz MFA' : 'Disable MFA'}
            </Button>
          </div>
        ) : null}
      </Card>
      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{locale === 'pl' ? 'Sesje i urządzenia' : 'Sessions and devices'}</h2>
        {sessions === null ? (
          <Skeleton lines={3} />
        ) : (
          <ul style={{ display: 'grid', gap: 10, listStyle: 'none', margin: 0, padding: 0 }}>
            {sessions.map((s) => (
              <li key={s.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <span>
                  {s.device_name ?? s.platform ?? 'web'} · {new Date(s.last_seen_at).toLocaleString()}
                  {s.current ? ` · ${locale === 'pl' ? 'ta sesja' : 'this session'}` : ''}
                  {s.revoked ? ` · ${locale === 'pl' ? 'unieważniona' : 'revoked'}` : ''}
                </span>
                {!s.revoked && !s.current ? (
                  <Button variant="secondary" onClick={() => void revoke(s.id)}>
                    {locale === 'pl' ? 'Unieważnij' : 'Revoke'}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
