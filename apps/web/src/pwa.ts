/**
 * PWA helpers (Stage 7): service-worker update state and Web Push key
 * handling. The state logic is pure and unit-tested; the browser glue in
 * App/Settings calls it.
 */

export interface SwUpdateState {
  needRefresh: boolean;
  offlineReady: boolean;
  dismissed: boolean;
}

export const initialSwUpdateState: SwUpdateState = { needRefresh: false, offlineReady: false, dismissed: false };

export type SwUpdateEvent =
  | { type: 'need-refresh' }
  | { type: 'offline-ready' }
  | { type: 'dismiss' }
  | { type: 'apply' };

/**
 * The update banner is shown only when a new service worker is waiting AND
 * the user has not dismissed it. Applying the update is always an explicit
 * user click — never an automatic reload during work (DESIGN_SYSTEM §7).
 */
export function swUpdateReducer(state: SwUpdateState, event: SwUpdateEvent): SwUpdateState {
  switch (event.type) {
    case 'need-refresh':
      return { ...state, needRefresh: true, dismissed: false };
    case 'offline-ready':
      return { ...state, offlineReady: true };
    case 'dismiss':
      return { ...state, dismissed: true };
    case 'apply':
      return { ...state, dismissed: false };
  }
}

export function shouldShowUpdateBanner(state: SwUpdateState): boolean {
  return state.needRefresh && !state.dismissed;
}

/** VAPID public keys are base64url; PushManager needs a Uint8Array. */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

export function arrayBufferToBase64Url(buffer: ArrayBuffer | null): string {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Tiny external store bridging main.tsx (which registers the service
 * worker) and App (which renders the update banner). Applying the update
 * calls the updater returned by Workbox registration — only ever from an
 * explicit user click.
 */
export const swStore = {
  state: initialSwUpdateState as SwUpdateState,
  updater: null as null | ((reloadPage?: boolean) => Promise<void>),
  listeners: new Set<() => void>(),
  emit(event: SwUpdateEvent): void {
    this.state = swUpdateReducer(this.state, event);
    for (const l of this.listeners) l();
  },
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  },
  async applyUpdate(): Promise<void> {
    this.emit({ type: 'apply' });
    if (this.updater) await this.updater(true);
  },
};

export interface PushUiState {
  kind:
    | 'loading'
    | 'unconfigured'
    | 'unsupported'
    | 'ios-install-required'
    | 'denied'
    | 'subscribed'
    | 'unsubscribed'
    | 'error';
  message?: string;
}
