import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, Field, Input, Skeleton } from '@radar/ui';
import { api, type AlertDto, type WatchDto, type WatchSnapshotDto } from '../api.js';

/**
 * RADAR WATCH (Stage 5): monitors over URLs, RSS feeds and Polish
 * registry records (KRS / Biała Lista). Each check stores a snapshot;
 * a change above the significance threshold raises a deduplicated
 * alert with a visible diff. Keyless providers only — cost per run 0.
 */
export function WatchPage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [watches, setWatches] = useState<WatchDto[] | null>(null);
  const [alerts, setAlerts] = useState<AlertDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [type, setType] = useState<'url' | 'rss' | 'registry_nip'>('url');
  const [target, setTarget] = useState('');
  const [title, setTitle] = useState('');
  const [schedule, setSchedule] = useState(60);
  const [selected, setSelected] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<WatchSnapshotDto[]>([]);

  const load = useCallback(async () => {
    try {
      const [w, a] = await Promise.all([
        api<{ items: WatchDto[] }>('/v1/watch'),
        api<{ items: AlertDto[] }>('/v1/alerts'),
      ]);
      setWatches(w.items);
      setAlerts(a.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    setError(null);
    try {
      await api('/v1/watch', {
        method: 'POST',
        body: JSON.stringify({ type, target_ref: target.trim(), title: title.trim(), schedule_minutes: schedule }),
      });
      setTarget('');
      setTitle('');
      setNotice(pl ? 'Monitor utworzony. Pierwsze pobranie wykona worker (job watch.check) — snapshot bazowy nie generuje alertu.' : 'Monitor created. The worker performs the first fetch (watch.check job) — the baseline snapshot raises no alert.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function act(id: string, action: 'pause' | 'resume' | 'check') {
    setError(null);
    try {
      await api(`/v1/watch/${id}/${action}`, { method: 'POST', body: '{}' });
      if (action === 'check') setNotice(pl ? 'Sprawdzenie zakolejkowane w workerze.' : 'Check enqueued on the worker.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function showSnapshots(id: string) {
    setSelected(id);
    try {
      const res = await api<{ items: WatchSnapshotDto[] }>(`/v1/watch/${id}/snapshots`);
      setSnapshots(res.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <Card>
        <h1 style={{ marginTop: 0, fontSize: 20 }}>RADAR WATCH</h1>
        <p style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
          {pl
            ? 'Monitoring stron, feedów RSS i rekordów rejestrowych (KRS / Biała Lista). Zmiana treści względem poprzedniego snapshotu tworzy alert z diffem; alerty są deduplikowane po parze hashy. Koszt sprawdzenia: 0 (providery bezkluczowe).'
            : 'Monitoring of pages, RSS feeds and registry records (KRS / VAT white list). A content change versus the previous snapshot raises an alert with a diff; alerts are deduplicated by hash pair. Check cost: 0 (keyless providers).'}
        </p>
        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))' }}>
          <Field label={pl ? 'Typ' : 'Type'} id="watch-type">
            <select id="watch-type" value={type} onChange={(e) => setType(e.target.value as typeof type)} style={{ minHeight: 40 }}>
              <option value="url">URL</option>
              <option value="rss">RSS</option>
              <option value="registry_nip">{pl ? 'Rejestr (KRS/NIP)' : 'Registry (KRS/NIP)'}</option>
            </select>
          </Field>
          <Field label={pl ? 'Cel (URL / feed / krs:0000028860 / nip:7740001454)' : 'Target (URL / feed / krs:0000028860 / nip:7740001454)'} id="watch-target">
            <Input id="watch-target" value={target} onChange={(e) => setTarget(e.target.value)} placeholder="https://… / krs:0000028860" />
          </Field>
          <Field label={pl ? 'Tytuł' : 'Title'} id="watch-title">
            <Input id="watch-title" value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label={pl ? 'Co ile minut (min 5)' : 'Every minutes (min 5)'} id="watch-schedule">
            <Input id="watch-schedule" type="number" min={5} max={43200} value={schedule} onChange={(e) => setSchedule(Number(e.target.value))} />
          </Field>
        </div>
        <div style={{ marginTop: 10 }}>
          <Button variant="primary" onClick={() => void create()} disabled={target.trim().length < 3}>
            {pl ? 'Dodaj monitor' : 'Add monitor'}
          </Button>
        </div>
        {notice ? <p role="status" style={{ color: 'var(--radar-muted)' }}>{notice}</p> : null}
        {error ? <ErrorState title={pl ? 'Błąd' : 'Error'} body={error} retry={() => void load()} /> : null}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Monitory' : 'Monitors'}</h2>
        {watches === null ? (
          <Skeleton lines={3} />
        ) : watches.length === 0 ? (
          <EmptyState title={pl ? 'Brak monitorów' : 'No monitors'} />
        ) : (
          <ul style={{ margin: 0, paddingLeft: 0, listStyle: 'none', display: 'grid', gap: 12 }}>
            {watches.map((w) => (
              <li key={w.id} style={{ borderBottom: '1px solid var(--radar-border)', paddingBottom: 10 }}>
                <div style={{ fontWeight: 600 }}>
                  {w.title || w.target_ref} <span style={{ color: 'var(--radar-muted)', fontWeight: 400 }}>({w.type})</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
                  {w.target_ref} · {pl ? 'status' : 'status'}: {w.status} · {pl ? 'co' : 'every'} {w.schedule_minutes} min ·{' '}
                  {pl ? 'ostatnie sprawdzenie' : 'last check'}: {w.last_run_at ? w.last_run_at.slice(0, 16).replace('T', ' ') : '—'}
                  {w.last_error ? ` · ${pl ? 'błąd' : 'error'}: ${w.last_error}` : ''}
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                  {w.status === 'active' ? (
                    <Button variant="secondary" onClick={() => void act(w.id, 'pause')}>{pl ? 'Pauza' : 'Pause'}</Button>
                  ) : (
                    <Button variant="secondary" onClick={() => void act(w.id, 'resume')}>{pl ? 'Wznów' : 'Resume'}</Button>
                  )}
                  <Button variant="secondary" onClick={() => void act(w.id, 'check')}>{pl ? 'Sprawdź teraz' : 'Check now'}</Button>
                  <Button variant="secondary" onClick={() => void showSnapshots(w.id)}>{pl ? 'Snapshoty' : 'Snapshots'}</Button>
                </div>
                {selected === w.id ? (
                  <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12, color: 'var(--radar-muted)' }}>
                    {snapshots.map((s) => (
                      <li key={s.id}>
                        {s.fetched_at.slice(0, 16).replace('T', ' ')} · hash {s.content_hash.slice(0, 12)}… · {JSON.stringify(s.summary).slice(0, 160)}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Alerty' : 'Alerts'}</h2>
        {alerts.length === 0 ? (
          <EmptyState title={pl ? 'Brak alertów' : 'No alerts'} />
        ) : (
          <ul style={{ margin: 0, paddingLeft: 0, listStyle: 'none', display: 'grid', gap: 12 }}>
            {alerts.map((a) => (
              <li key={a.id} style={{ borderBottom: '1px solid var(--radar-border)', paddingBottom: 8 }}>
                <div style={{ fontWeight: 600 }}>{a.title}</div>
                <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>{a.created_at.slice(0, 16).replace('T', ' ')}</div>
                {a.diff.changed_fields?.length ? (
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 13 }}>
                    {a.diff.changed_fields.map((f, i) => (
                      <li key={i}>
                        {f.field}: {JSON.stringify(f.before)} → {JSON.stringify(f.after)}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {a.diff.added?.length || a.diff.removed?.length ? (
                  <div style={{ fontSize: 13 }}>
                    {a.diff.added?.map((l, i) => (
                      <div key={`a${i}`} style={{ color: 'var(--radar-success, green)' }}>+ {l.slice(0, 200)}</div>
                    ))}
                    {a.diff.removed?.map((l, i) => (
                      <div key={`r${i}`} style={{ color: 'var(--radar-warning)' }}>− {l.slice(0, 200)}</div>
                    ))}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
