import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, Field, Input, Skeleton, Textarea } from '@radar/ui';
import { api, type MissionDto, type WorkflowTemplateDto } from '../api.js';
import { enqueue, readQueue } from '../offlineQueue.js';

/**
 * Nowe zadanie (Stage 7, master prompt §13.2): mission creation with an
 * optional workflow template, extracted from Home. Offline the creation
 * is queued locally (never shown as created) and flushed on reconnect
 * with its stored idempotency key.
 */
export function NewTaskPage(props: { locale: Locale; online: boolean; onNavigate: (view: string) => void }) {
  const pl = props.locale === 'pl';
  const [goal, setGoal] = useState('');
  const [templateKey, setTemplateKey] = useState('');
  const [priority, setPriority] = useState('100');
  const [templates, setTemplates] = useState<WorkflowTemplateDto[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(() => readQueue().filter((q) => q.kind === 'mission').length);

  const loadTemplates = useCallback(async () => {
    try {
      const res = await api<{ items: WorkflowTemplateDto[] }>('/v1/templates');
      setTemplates(res.items);
    } catch {
      setTemplates([]);
    }
  }, []);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  async function submit() {
    const value = goal.trim();
    if (!value) return;
    setError(null);
    setNotice(null);
    if (!props.online) {
      const next = enqueue({ kind: 'mission', payload: { goal: value, ...(templateKey ? { template_key: templateKey } : {}) } });
      setQueued(next.filter((q) => q.kind === 'mission').length);
      setGoal('');
      setNotice(
        pl
          ? 'Offline: zadanie zapisane w kolejce lokalnej — misja powstanie dopiero po synchronizacji.'
          : 'Offline: task stored in the local queue — the mission will be created only after sync.',
      );
      return;
    }
    setBusy(true);
    try {
      const mission = await api<MissionDto>('/v1/missions', {
        method: 'POST',
        headers: { 'Idempotency-Key': `web-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` },
        body: JSON.stringify({
          goal: value,
          ...(templateKey ? { template_key: templateKey } : {}),
          priority: Math.min(1000, Math.max(1, Number(priority) || 100)),
        }),
      });
      setNotice(mission.notice ?? (pl ? 'Misja utworzona (szkic planu w Workflow).' : 'Mission created (plan draft under Workflow).'));
      setGoal('');
      props.onNavigate('workflow');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const selected = templates?.find((t) => t.key === templateKey);

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 20 }}>{pl ? 'Nowe zadanie' : 'New task'}</h1>
      <Card>
        <div style={{ display: 'grid', gap: 12 }}>
          <Field label={pl ? 'Cel zadania (język naturalny)' : 'Task goal (natural language)'} id="new-goal">
            <Textarea
              id="new-goal"
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={
                pl
                  ? 'Np. Znajdź firmy, które szukają dostawcy określonej usługi, sprawdź ich wiarygodność i przygotuj raport.'
                  : 'E.g. Find companies looking for a supplier of a given service, verify them and prepare a report.'
              }
            />
          </Field>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'end' }}>
            <Field label={pl ? 'Szablon workflow (opcjonalnie)' : 'Workflow template (optional)'} id="new-template">
              <select id="new-template" value={templateKey} onChange={(e) => setTemplateKey(e.target.value)} style={{ minHeight: 40 }}>
                <option value="">{pl ? '— plan regułowy NEXUS —' : '— NEXUS rule-based plan —'}</option>
                {(templates ?? []).map((tpl) => (
                  <option key={`${tpl.key}@${tpl.version}`} value={tpl.key}>
                    {tpl.name} (v{tpl.version})
                  </option>
                ))}
              </select>
            </Field>
            <Field label={pl ? 'Priorytet (1–1000)' : 'Priority (1–1000)'} id="new-priority">
              <Input id="new-priority" type="number" min={1} max={1000} value={priority} onChange={(e) => setPriority(e.target.value)} />
            </Field>
            <Button onClick={() => void submit()} disabled={!goal.trim() || busy}>
              {pl ? 'Utwórz misję' : 'Create mission'}
            </Button>
          </div>
          {selected ? (
            <p style={{ fontSize: 13, color: 'var(--radar-muted)', margin: 0 }}>
              {selected.description} {pl ? 'Kroki' : 'Steps'}: {selected.steps.map((s) => s.title).join(' → ')}
            </p>
          ) : null}
          {!props.online ? (
            <p role="status" style={{ color: 'var(--radar-warning)', margin: 0 }}>
              {pl ? 'Jesteś offline — zadanie trafi do kolejki lokalnej.' : 'You are offline — the task will be queued locally.'}
            </p>
          ) : null}
          {queued > 0 ? (
            <p style={{ color: 'var(--radar-warning)', margin: 0 }}>
              {pl ? `Zadań misji w kolejce offline: ${queued}` : `Queued offline missions: ${queued}`}
            </p>
          ) : null}
          {notice ? (
            <p role="status" style={{ margin: 0 }}>
              {notice}
            </p>
          ) : null}
          {error ? <ErrorState title={pl ? 'Nie udało się utworzyć misji' : 'Mission creation failed'} body={error} /> : null}
        </div>
      </Card>
      <Card>
        <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Dostępne szablony' : 'Available templates'}</h2>
        {templates === null ? (
          <Skeleton lines={3} />
        ) : templates.length === 0 ? (
          <EmptyState title={pl ? 'Brak szablonów (API niedostępne offline?)' : 'No templates (API unreachable offline?)'} />
        ) : (
          <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 8 }}>
            {templates.map((tpl) => (
              <li key={`${tpl.key}@${tpl.version}`}>
                <strong>{tpl.name}</strong> <span style={{ color: 'var(--radar-muted)' }}>v{tpl.version} · {tpl.intent}</span>
                <div style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{tpl.description}</div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
