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
  const [feedbackReason, setFeedbackReason] = useState('');
  const [feedbackSent, setFeedbackSent] = useState<string | null>(null);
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

  async function replay(missionId: string, fromStepKey?: string) {
    setError(null);
    try {
      await api(`/v1/missions/${missionId}/replay`, {
        method: 'POST',
        body: JSON.stringify({ from_step_key: fromStepKey, reason: 'Replay requested from the missions UI' }),
      });
      await load();
      await loadDetail(missionId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function sendFeedback(missionId: string, rating: 'useful' | 'not_useful') {
    setError(null);
    try {
      await api(`/v1/missions/${missionId}/feedback`, {
        method: 'POST',
        body: JSON.stringify({ rating, reason: feedbackReason }),
      });
      setFeedbackSent(rating);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function setPriority(missionId: string, priority: number) {
    setError(null);
    try {
      await api(`/v1/missions/${missionId}/priority`, {
        method: 'PATCH',
        body: JSON.stringify({ priority }),
      });
      await load();
      await loadDetail(missionId);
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
                    {` · ${pl ? 'priorytet' : 'priority'} ${m.priority ?? 100}`}
                    {m.template_key ? ` · ${pl ? 'szablon' : 'template'} ${m.template_key} v${m.template_version ?? ''}` : ''}
                  </div>
                </button>
                <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  {m.status === 'draft' ? (
                    <Button variant="primary" onClick={() => void act(`/v1/missions/${m.id}/approve-plan`)}>
                      {pl ? 'Zatwierdź plan' : 'Approve plan'}
                    </Button>
                  ) : null}
                  {m.status === 'planned' ? (
                    <Button variant="primary" onClick={() => void act(`/v1/missions/${m.id}/start`)}>
                      {pl ? 'Uruchom misję' : 'Start mission'}
                    </Button>
                  ) : null}
                  {m.status === 'paused' ? (
                    <Button variant="primary" onClick={() => void act(`/v1/missions/${m.id}/resume`)}>
                      {pl ? 'Wznów misję' : 'Resume mission'}
                    </Button>
                  ) : null}
                  {['planned', 'running', 'awaiting_approval', 'verifying'].includes(m.status) ? (
                    <Button onClick={() => void act(`/v1/missions/${m.id}/pause`)}>
                      {pl ? 'Pauza' : 'Pause'}
                    </Button>
                  ) : null}
                  {[...TERMINAL, 'paused'].includes(m.status) ? (
                    <Button onClick={() => void replay(m.id)}>
                      {pl ? 'Odtwórz (replay)' : 'Replay'}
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
              {detail.template_key ? ` · ${pl ? 'szablon' : 'template'}: ${detail.template_key} v${detail.template_version ?? ''}` : ''}
            </p>
          ) : null}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
            <label style={{ fontSize: 13, color: 'var(--radar-muted)' }} htmlFor="mission-priority">
              {pl ? 'Priorytet kolejki (1 = najwyższy)' : 'Queue priority (1 = highest)'}
            </label>
            <input
              id="mission-priority"
              type="number"
              min={1}
              max={1000}
              defaultValue={detail.priority ?? 100}
              key={detail.id + String(detail.priority ?? 100)}
              style={{ width: 90 }}
              onBlur={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 1 && v <= 1000 && v !== (detail.priority ?? 100)) {
                  void setPriority(detail.id, v);
                }
              }}
            />
          </div>
          {detail.mission_runs && detail.mission_runs.length > 0 ? (
            <p style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
              {pl ? 'Przebiegi (runs)' : 'Runs'}:{' '}
              {detail.mission_runs
                .map((r) => `#${r.run_number} ${r.kind}${r.from_step_key ? ` od kroku ${r.from_step_key}` : ''} — ${r.status}`)
                .join(' · ')}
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
                  {[...TERMINAL, 'paused'].includes(detail.status) && task.step_key ? (
                    <Button onClick={() => void replay(detail.id, task.step_key ?? undefined)}>
                      {pl ? 'Replay od tego kroku' : 'Replay from this step'}
                    </Button>
                  ) : null}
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
              {detail.report.claims?.length ? (
                <div style={{ marginTop: 10 }}>
                  <h4 style={{ fontSize: 14, margin: '0 0 6px' }}>
                    {pl ? 'Twierdzenia raportu (VERIFY)' : 'Report claims (VERIFY)'} — {pl ? 'cytowań' : 'citations'}: {detail.report.citations.length}
                  </h4>
                  <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 8 }}>
                    {detail.report.claims.map((c, i) => (
                      <li key={i} style={{ fontSize: 13, color: c.claim_type === 'contradicted' ? 'var(--radar-warning)' : undefined }}>
                        {c.statement}{' '}
                        <span style={{ color: 'var(--radar-muted)' }}>
                          [{c.claim_type} · {c.status} · {(c.confidence * 100).toFixed(0)}%]
                        </span>
                        {c.citations.length ? (
                          <ul style={{ margin: '2px 0 0', paddingLeft: 16, color: 'var(--radar-muted)', fontSize: 12 }}>
                            {c.citations.map((cit, j) => (
                              <li key={j}>
                                {cit.domain}: „{cit.fragment.slice(0, 160)}"
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span style={{ color: 'var(--radar-warning)' }}> {pl ? '— bez źródeł (CRITIC)' : '— no sources (CRITIC)'}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                  {pl ? 'Cytowania' : 'Citations'}: {detail.report.citations.length} ({pl ? 'raport bez twierdzeń ze źródłami nie może być kompletny' : 'a report without sourced claims cannot be complete'})
                </p>
              )}
              <div style={{ marginTop: 10, borderTop: '1px solid var(--radar-border)', paddingTop: 10 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  {pl ? 'Oceń raport (Learning Engine — warstwa user_feedback)' : 'Rate this report (Learning Engine — user_feedback layer)'}
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  <input
                    aria-label={pl ? 'Powód oceny' : 'Feedback reason'}
                    value={feedbackReason}
                    onChange={(e) => setFeedbackReason(e.target.value)}
                    placeholder={pl ? 'Powód (opcjonalnie)…' : 'Reason (optional)…'}
                    style={{ minHeight: 40, flex: '1 1 200px' }}
                  />
                  <Button variant="primary" onClick={() => void sendFeedback(detail.id, 'useful')}>
                    {pl ? 'Przydatny' : 'Useful'}
                  </Button>
                  <Button variant="danger" onClick={() => void sendFeedback(detail.id, 'not_useful')}>
                    {pl ? 'Nieprzydatny' : 'Not useful'}
                  </Button>
                </div>
                {feedbackSent ? (
                  <p role="status" style={{ fontSize: 13, color: 'var(--radar-muted)' }}>
                    {pl ? `Zapisano ocenę: ${feedbackSent}. Trafia do metryk skuteczności szablonu.` : `Feedback saved: ${feedbackSent}. It counts toward template effectiveness metrics.`}
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  );
}
