import axe from 'axe-core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthPage } from './pages/AuthPage.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { SettingsPage } from './pages/SettingsPage.js';

/**
 * Accessibility gate (Stage 7): axe-core over the public auth screen and
 * two logged-in sections rendered with mocked API data. jsdom cannot
 * compute colour contrast (no layout engine), so contrast is verified
 * separately from the design tokens (see report); every other axe rule
 * must report zero violations.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

async function renderAndCheck(ui: React.ReactNode) {
  await act(async () => {
    root!.render(ui);
  });
  // Let page effects (data loads) settle.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  const results = await axe.run(container!, { resultTypes: ['violations'] });
  const relevant = results.violations.filter((v) => v.id !== 'color-contrast');
  expect(relevant.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join('; ')}`)).toEqual([]);
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

describe('axe-core accessibility (Stage 7)', () => {
  it('AuthPage (public) has no axe violations', async () => {
    await renderAndCheck(<AuthPage locale="pl" onAuthed={() => undefined} />);
  });

  it('DashboardPage (logged in, mocked API) has no axe violations', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.startsWith('/v1/missions')) return jsonResponse({ items: [] });
        if (u.startsWith('/v1/providers')) return jsonResponse({ items: [] });
        if (u.startsWith('/v1/alerts')) return jsonResponse({ items: [] });
        if (u.startsWith('/v1/watch')) return jsonResponse({ items: [] });
        if (u.startsWith('/v1/usage')) return jsonResponse({ period: '2026-12', model_calls: { count: 0, cost_amount: '0', tokens_in: 0, tokens_out: 0 }, org_month_model_spend: '0', router_configured: false, budgets: [] });
        return jsonResponse({});
      }),
    );
    await renderAndCheck(<DashboardPage locale="pl" online onNavigate={() => undefined} />);
  });

  it('SettingsPage (logged in, push unconfigured) has no axe violations', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.startsWith('/v1/push/config')) return jsonResponse({ configured: false, vapid_public_key: null });
        if (u.startsWith('/v1/push/subscriptions')) return jsonResponse({ items: [] });
        if (u.startsWith('/v1/security/autonomy'))
          return jsonResponse({ autonomy_level: 2, kill_switch: false, router_mode: 'ZERO_COST', paid_budget_usd: '0' });
        if (u.startsWith('/v1/security/sessions')) return jsonResponse({ items: [] });
        if (u.startsWith('/v1/users/me')) return jsonResponse({});
        return jsonResponse({});
      }),
    );
    // jsdom has no matchMedia; SettingsPage reads it via browserEnv().
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const user = {
      id: 'u1',
      email: 'a@example.com',
      display_name: 'A',
      locale: 'pl',
      theme: 'system',
      mfa_enabled: false,
      created_at: '2026-01-01T00:00:00Z',
    };
    await renderAndCheck(
      <SettingsPage
        locale="pl"
        onLocaleChange={() => undefined}
        theme="dark"
        onThemeToggle={() => undefined}
        user={user}
        role="owner"
        onUserChange={() => undefined}
        install={{ canInstall: false, installed: false, onInstall: () => undefined }}
      />,
    );
  });
});
