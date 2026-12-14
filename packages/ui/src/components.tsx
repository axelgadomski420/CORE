import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react';
import { AlertIcon, CheckIcon, OfflineIcon, SearchIcon } from './icons.js';

const css = `
.radar-btn{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:10px 18px;border-radius:var(--radar-radius-md);border:1px solid transparent;font:600 15px/1.2 var(--radar-font);cursor:pointer;transition:background var(--radar-motion-fast) var(--radar-ease)}
.radar-btn:focus-visible,.radar-input:focus-visible,.radar-textarea:focus-visible{outline:3px solid var(--radar-focus);outline-offset:2px}
.radar-btn-primary{background:var(--radar-accent);color:var(--radar-on-accent)}
.radar-btn-primary:hover{background:var(--radar-accent-strong)}
.radar-btn-secondary{background:var(--radar-surface);color:var(--radar-text);border-color:var(--radar-border)}
.radar-btn-danger{background:var(--radar-surface);color:var(--radar-danger);border-color:var(--radar-danger)}
.radar-btn[disabled]{opacity:.55;cursor:not-allowed}
.radar-input,.radar-textarea{width:100%;box-sizing:border-box;min-height:44px;padding:10px 14px;border-radius:var(--radar-radius-md);border:1px solid var(--radar-border);background:var(--radar-surface);color:var(--radar-text);font:400 15px/1.4 var(--radar-font)}
.radar-label{display:block;font:600 13px/1.3 var(--radar-font);color:var(--radar-muted);margin-bottom:6px}
.radar-card{background:var(--radar-surface);border:1px solid var(--radar-border);border-radius:var(--radar-radius-lg);box-shadow:var(--radar-shadow);padding:var(--radar-space-5)}
.radar-skeleton{border-radius:var(--radar-radius-sm);background:var(--radar-surface-muted);min-height:18px;animation:radar-pulse 1.4s ease-in-out infinite}
@keyframes radar-pulse{0%,100%{opacity:1}50%{opacity:.45}}
@media (prefers-reduced-motion: reduce){.radar-skeleton{animation:none}}
.radar-state{display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;padding:var(--radar-space-6) var(--radar-space-4);color:var(--radar-muted);font:400 15px/1.5 var(--radar-font)}
.radar-state strong{color:var(--radar-text);font-size:17px}
.radar-banner{display:flex;gap:10px;align-items:flex-start;padding:12px 16px;border-radius:var(--radar-radius-md);font:400 14px/1.5 var(--radar-font)}
.radar-banner-offline{background:var(--radar-surface-muted);color:var(--radar-text);border:1px solid var(--radar-border)}
.radar-banner-error{background:var(--radar-surface);color:var(--radar-danger);border:1px solid var(--radar-danger)}
.radar-badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font:600 12px/1.4 var(--radar-font);border:1px solid var(--radar-border);color:var(--radar-muted)}
.radar-badge-ok{color:var(--radar-success);border-color:var(--radar-success)}
.radar-badge-warn{color:var(--radar-warning);border-color:var(--radar-warning)}
.radar-searchfield{display:flex;gap:10px;align-items:stretch}
.radar-searchfield .radar-textarea{flex:1}
`;

let injected = false;
export function ensureUiStyles(): void {
  if (injected || typeof document === 'undefined') return;
  const el = document.createElement('style');
  el.dataset.radarUi = 'true';
  el.textContent = css;
  document.head.appendChild(el);
  injected = true;
}

export function Button(props: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' }) {
  const { variant = 'primary', className = '', ...rest } = props;
  return <button {...rest} className={`radar-btn radar-btn-${variant} ${className}`} />;
}

export function Field(props: { label: string; id: string; children: ReactNode }) {
  return (
    <div>
      <label className="radar-label" htmlFor={props.id}>
        {props.label}
      </label>
      {props.children}
    </div>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`radar-input ${props.className ?? ''}`} />;
}

export function Textarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={`radar-textarea ${props.className ?? ''}`} />;
}

export function Card(props: { children: ReactNode; className?: string }) {
  return <section className={`radar-card ${props.className ?? ''}`}>{props.children}</section>;
}

export function Skeleton(props: { lines?: number }) {
  const lines = props.lines ?? 3;
  return (
    <div aria-hidden="true" style={{ display: 'grid', gap: 10 }}>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="radar-skeleton" style={{ width: `${92 - i * 14}%` }} />
      ))}
    </div>
  );
}

export function EmptyState(props: { title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="radar-state" role="status">
      <strong>{props.title}</strong>
      {props.body ? <span>{props.body}</span> : null}
      {props.action ?? null}
    </div>
  );
}

export function ErrorState(props: { title: string; body?: string; retry?: () => void; retryLabel?: string }) {
  return (
    <div className="radar-banner radar-banner-error" role="alert">
      <AlertIcon />
      <div>
        <strong>{props.title}</strong>
        {props.body ? <div>{props.body}</div> : null}
        {props.retry ? (
          <Button variant="secondary" onClick={props.retry} style={{ marginTop: 8 }}>
            {props.retryLabel ?? 'Retry'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function OfflineBanner(props: { text: string }) {
  return (
    <div className="radar-banner radar-banner-offline" role="status">
      <OfflineIcon />
      <span>{props.text}</span>
    </div>
  );
}

const CONNECTOR_KIND: Record<string, 'ok' | 'warn' | 'neutral'> = {
  connected: 'ok',
  temporarily_unavailable: 'warn',
  reauthorization_required: 'warn',
  permission_denied: 'warn',
};

export function ProviderStatusBadge(props: { status: string; label?: string }) {
  const kind = CONNECTOR_KIND[props.status] ?? 'neutral';
  return (
    <span className={`radar-badge ${kind === 'ok' ? 'radar-badge-ok' : kind === 'warn' ? 'radar-badge-warn' : ''}`}>
      {props.status === 'connected' ? <CheckIcon width={14} height={14} /> : null}
      {props.label ?? props.status}
    </span>
  );
}

export function SearchField(props: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  placeholder: string;
  submitLabel: string;
  disabled?: boolean;
}) {
  return (
    <form
      className="radar-searchfield"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit();
      }}
    >
      <Textarea
        aria-label={props.placeholder}
        placeholder={props.placeholder}
        value={props.value}
        rows={2}
        onChange={(e) => props.onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            props.onSubmit();
          }
        }}
      />
      <Button type="submit" disabled={props.disabled || props.value.trim().length === 0}>
        <SearchIcon width={18} height={18} />
        {props.submitLabel}
      </Button>
    </form>
  );
}
