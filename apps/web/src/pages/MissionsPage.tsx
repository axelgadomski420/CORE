import { useCallback, useEffect, useRef, useState } from 'react';
import { t, type Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, Skeleton } from '@radar/ui';
import { api, type ApprovalDto, type MissionDto } from '../api.js';

const TERMINAL = ['completed', 'failed', 'cancelled', 'budget_exceeded'];

function StepBadge(props: { status: string }) {
  const color =
    props.status === 'succeeded'
      ? 'var(--radar-success, green)'
      : props.status === 'blocked'
        ? 'var(--radar-warning)'
        : props.status === 'failed'
          ? 'var(--radar-danger, red)'
          : 'var(--radar-muted)';
  return <span style={{ color, fontWeight: 600 }}>{props.status}</span>;
}

/**
 * NEXUS missions (Phase 3): plan with provenance, approve -> start, live
 * progress over SSE, cooperative cancellation, approval queue for gated
 * steps, and the final report. Provider-dependent steps honestly show
 * `blocked / no_provider` — nothing is faked.
 */
export function MissionsPage(props: { locale: Locale }) {
  const locale = props.locale;
  const pl = locale === 'pl';
  const [missions, setMissions] = useState<MissionDto[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MissionDto | null>(null);
  const [approvals, setApprovals] = useState<ApprovalDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, a] = await Promise.all([
        api<{ items: MissionDto[] }>('/v1/missions?limit=50'),
        api<{ items: ApprovalDto[] }>('/v1/approvals?status=pending'),
      ]);
      setMissions(m.items);
      setApprovals(a.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const d = await api<MissionDto>(`/v1/missions/${id}`);
      setDetail(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  // Live progress via SSE while the selected mission is non-terminal.
  useEffect(() => {
    esRef.current?.close();
    esRef.current = null;
    if (!selectedId || !detail || TERMINAL.includes(detail.status)) return;
    const es = new EventSource(`/v1/missions/${selectedId}/events`);
    esRef.current = es;
    es.addEventListener('mission.status', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { status: string };
        setLiveStatus(data.status);
        void loadDetail(selectedId);
        void load();
      } catch {
        /* ignore malformed events */
      }
    });
    es.addEventListener('report.ready', () => {
      void loadDetail(selectedId);
      void load();
    });
    return () => es.close();
  }, [selectedId, detail?.status, loadDetail, load]); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(path: string) {
    setError(null);
    try {
      await api(path, { method: 'POST', body: '{}' });
      await load();
      if (selectedId) await loadDetail(selectedId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function decide(approvalId: string, decision: 'approved' | 'rejected') {
    setError(null);
    try {
      await api(`/v1/approvals/${approvalId}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      await load();
      if (selectedId) await loadDetail(selectedId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <Card>
        <h1 style={{ marginTop: 0, fontSize: 19 }}>{pl ? 'Misje NEXUS' : 'NEXUS missions'}</h1>
        {error ? <ErrorState title={t(locale, 'common.error')} body={error} retry={() => void load()} /> : null}
        {missions === null ? (
          <Skeleton lines={4} />
        ) : missions.length === 0 ? (
          <EmptyState title={t(locale, 'common.empty')} body={pl ? 'Utwórz misję z pola wyszukiwania na ekranie głównym.' : 'Create a mission from the search field on Home.'} />
        ) : (
          <ul style={{ display: 'grid', gap: 12, listStyle: 'none', margin: 0, padding: 0 }}>
            {missions.map((m) => (
              <li
                key={m.id}
                style={{
                  border: `1px solid ${selectedId === m.id ? 'var(--radar-accent, #7c5cff)' : 'var(--radar-border)'}`,
                  borderRadius: 12,
                  padding: 14,
                }}
              >
                <button
                  onClick={() => setSelectedId(m.id)}
                  style={{ all: 'unset', cursor: 'pointer', display: 'block', width: '100%' }}
                  aria-label={m.goal}
                >
                  <div style={{ fontWeight: 600 }}>{m.goal}</div>
                  <div style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
                    {m.status} · {new Date(m.created_at).toLocaleString()}
                    {m.plan ? ` · intent: ${m.plan.intent} · provenance: ${m.plan.provenance}` : ''}
                    {m.budget_amount ? ` · budget ${m.budget_amount} ${m.budget_currency ?? ''}` : ''} · {pl ? 'koszt' : 'cost'} {m.cost_spent}
                  </div>
                </button>
                <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  {m.status === 'draft' ? (
                    <Button variant="primary" onClick={() => void act(`/v1/missions/${m.id}/approve-plan`)}>
                      {pl ? 'Zatwierdź plan' : 'Approve plan'}
                    </Button>
                  ) : null}
                  {m.status === 'planned' || m.status === 'paused' ? (
                    <Button variant="primary" onClick={() => void act(`/v1/missions/${m.id}/start`)}>
                      {pl ? 'Uruchom misję' : 'Start mission'}
                    </Button>
                  ) : null}
                  {!TERMINAL.includes(m.status) ? (
                    <Button variant="danger" onClick={() => void act(`/v1/missions/${m.id}/cancel`)}>
                      {t(locale, 'mission.cancel')}
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {approvals.length > 0 ? (
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Oczekujące zatwierdzenia (approval queue)' : 'Pending approvals'}</h2>
          <p style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
            {pl
              ? 'Krok wymagający zgody nie wykona się bez decyzji. Zatwierdzenie w Fazie 3 przygotowuje wyłącznie SZKIC — nic nie jest wysyłane.'
              : 'A gated step never runs without a decision. Approval in Phase 3 prepares a DRAFT only — nothing is sent.'}
          </p>
          <ul style={{ display: 'grid', gap: 10, listStyle: 'none', margin: 0, padding: 0 }}>
            {approvals.map((a) => (
              <li key={a.id} style={{ border: '1px solid var(--radar-border)', borderRadius: 12, padding: 12 }}>
                <div style={{ fontWeight: 600 }}>{String(a.payload.title ?? a.action_type)}</div>
                <div style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
                  {a.action_type} · {new Date(a.created_at).toLocaleString()}
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <Button variant="primary" onClick={() => void decide(a.id, 'approved')}>
                    {pl ? 'Zatwierdź (szkic)' : 'Approve (draft)'}
                  </Button>
                  <Button variant="danger" onClick={() => void decide(a.id, 'rejected')}>
                    {pl ? 'Odrzuć' : 'Reject'}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {detail ? (
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>
            {pl ? 'Szczegóły misji' : 'Mission detail'}
            {liveStatus && !TERMINAL.includes(detail.status) ? (
              <span style={{ color: 'var(--radar-muted)', fontSize: 13 }}> · live (SSE): {liveStatus}</span>
            ) : null}
          </h2>
          {detail.plan ? (
            <p style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
              intent: {detail.plan.intent} · provenance: {detail.plan.provenance} · strategia planowania v{detail.plan.strategy_version} ·{' '}
              {pl ? 'szacowany koszt planu' : 'plan cost estimate'}: {detail.plan.cost_estimate.amount} {detail.plan.cost_estimate.currency}
            </p>
          ) : null}
          {detail.tasks && detail.tasks.length > 0 ? (
            <ol style={{ display: 'grid', gap: 8, margin: 0, paddingLeft: 20 }}>
              {detail.tasks.map((task) => (
                <li key={task.id}>
                  <strong>{task.agent_id}</strong> <span style={{ color: 'var(--radar-muted)' }}>({task.kind})</span> — <StepBadge status={task.status} />
                  {task.blocked_reason ? <span style={{ color: 'var(--radar-warning)' }}> · {task.blocked_reason}</span> : null}
                  {task.error ? <span style={{ color: 'var(--radar-danger, red)' }}> · {task.error}</span> : null}
                  <div style={{ fontSize: 13, color: 'var(--radar-muted)' }}>{task.title}</div>
                  {task.output?.summary ? <div style={{ fontSize: 13 }}>{String(task.output.summary)}</div> : null}
                </li>
              ))}
            </ol>
          ) : null}
          {detail.report ? (
            <div style={{ marginTop: 14 }}>
              <h3 style={{ fontSize: 15, margin: '0 0 6px' }}>
                {pl ? 'Raport' : 'Report'} — outcome: {detail.report.outcome}
              </h3>
              {detail.report.critique?.warnings?.length ? (
                <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--radar-warning)' }}>
                  {detail.report.critique.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              ) : null}
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--radar-muted)', fontSize: 13 }}>
                {detail.report.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
              <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                {pl ? 'Cytowania' : 'Citations'}: {detail.report.citations.length} ({pl ? 'brak źródeł przed Fazą 4 — raport niczego nie udaje' : 'no sources before Phase 4 — the report fabricates nothing'})
              </p>
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}
