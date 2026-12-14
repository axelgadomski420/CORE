import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Card, EmptyState, Skeleton } from '@radar/ui';
import { api, type WorkflowTemplateDto } from '../api.js';
import { MissionsPage } from './MissionsPage.js';

interface EngineMetricsDto {
  missions_by_status: Record<string, number>;
  tasks: { total: number; failed: number; dead_letter: number };
  jobs_dead_letter: number;
  mission_runs_by_kind: Record<string, number>;
  avg_completed_mission_seconds: number | null;
}

/**
 * Workflow (Stage 7, master prompt §13.5): engine metrics and workflow
 * templates from the Core Engine APIs, with the full mission workspace
 * (plan, steps, approvals, pause/resume/replay) below.
 */
export function WorkflowPage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [metrics, setMetrics] = useState<EngineMetricsDto | null>(null);
  const [templates, setTemplates] = useState<WorkflowTemplateDto[] | null>(null);

  const load = useCallback(async () => {
    const [m, t] = await Promise.all([
      api<EngineMetricsDto>('/v1/engine/metrics').catch(() => null),
      api<{ items: WorkflowTemplateDto[] }>('/v1/templates').catch(() => ({ items: [] as WorkflowTemplateDto[] })),
    ]);
    setMetrics(m);
    setTemplates(t.items);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 20 }}>Workflow</h1>
      <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit,minmax(280px,1fr))' }}>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Metryki silnika' : 'Engine metrics'}</h2>
          {metrics === null ? (
            <Skeleton lines={4} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: 'grid', gap: 4 }}>
              {Object.entries(metrics.missions_by_status).map(([status, count]) => (
                <li key={status}>
                  {pl ? 'Misje' : 'Missions'} · {status}: <strong>{count}</strong>
                </li>
              ))}
              <li>
                {pl ? 'Kroki' : 'Tasks'}: {metrics.tasks.total} ({pl ? 'błędne' : 'failed'}: {metrics.tasks.failed}, dead-letter:{' '}
                {metrics.tasks.dead_letter})
              </li>
              <li>
                {pl ? 'Zadania kolejki w dead-letter' : 'Queue jobs in dead-letter'}: {metrics.jobs_dead_letter}
              </li>
              <li>
                {pl ? 'Przebiegi' : 'Runs'}:{' '}
                {Object.entries(metrics.mission_runs_by_kind)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join(', ') || '—'}
              </li>
              <li>
                {pl ? 'Średni czas ukończonej misji' : 'Avg completed mission time'}:{' '}
                {metrics.avg_completed_mission_seconds != null ? `${metrics.avg_completed_mission_seconds} s` : '—'}
              </li>
            </ul>
          )}
        </Card>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 15 }}>{pl ? 'Szablony workflow' : 'Workflow templates'}</h2>
          {templates === null ? (
            <Skeleton lines={3} />
          ) : templates.length === 0 ? (
            <EmptyState title={pl ? 'Brak szablonów' : 'No templates'} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 8 }}>
              {templates.map((tpl) => (
                <li key={`${tpl.key}@${tpl.version}`}>
                  <strong>{tpl.name}</strong> <span style={{ color: 'var(--radar-muted)' }}>v{tpl.version}</span>
                  <div style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                    {tpl.steps.map((s) => s.title).join(' → ')}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      <MissionsPage locale={props.locale} />
    </div>
  );
}
