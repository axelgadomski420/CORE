import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiKeyContext } from '../src/auth.js';
import { IDENTITY_REGISTRY } from '../src/identity.js';
import { approveIntent, submitIntent, undoIntent } from '../src/intent.js';
import type { Env } from '../src/providers.js';
import {
  DEFAULT_THEME_LOOK,
  DEFAULT_THEME_PREFS,
  applyThemePrefs,
  effectiveTokens,
  extractThemeLook,
  extractThemePreference,
  loadThemePrefs,
  prefsForVariant,
} from '../src/theme.js';

/**
 * UI-UNIF — Nakładka Jednego UI i silnik motywu (docs/UI_UNIFICATION.md).
 * Lekki harness jak CF-26: prawdziwe D1 z Miniflare, wszystkie migracje,
 * moduły src wołane wprost. Zakres: rejestr (LUMLIST), tokeny, magazyn
 * preferencji oraz pełny przepływ intencji motywu: podpytanie -> plan ->
 * zatwierdzenie -> dowód -> Cofnij.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

let mf: Miniflare | undefined;
let db: D1Database;
let persistDir = '';

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i++;
        } else {
          inString = false;
        }
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'core-uiunif-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'uiunif-harness',
          compatibilityDate: '2025-09-01',
          env: { DB: { type: 'd1', id: 'uiunif-test' } },
          manifest: {
            mainModule: 'harness.mjs',
            modulesRoot: persistDir,
            modules: { 'harness.mjs': { type: 'esm', contents: 'export default { fetch: () => new Response("ok") };' } },
          },
        },
      },
    ],
    resourcePersistencePath: persistDir,
    isolatedResourcePersistencePath: persistDir,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

function lum(hex: string): number {
  const h = hex.replace('#', '');
  const f = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(parseInt(h.slice(0, 2), 16)) + 0.7152 * f(parseInt(h.slice(2, 4), 16)) + 0.0722 * f(parseInt(h.slice(4, 6), 16));
}
function contrast(a: string, b: string): number {
  const pair = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (pair[0] + 0.05) / (pair[1] + 0.05);
}
function rgbDist(a: string, b: string): number {
  const p = (h: string) => [0, 2, 4].map((i) => parseInt(h.replace('#', '').slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return Math.hypot(x[0]! - y[0]!, x[1]! - y[1]!, x[2]! - y[2]!);
}

// Kolory semantyczne rejestru kanonicznego SALDO (src/domain/identity.ts).
const SEMANTIC_LIGHT = ['#136f2f', '#7a4d00', '#b42318', '#33566e', '#4d5665'];
const SEMANTIC_DARK = ['#6fdc8c', '#f2c94c', '#ff9d94', '#9cc4d8', '#9aa3b2'];

describe('UI-UNIF registry', () => {
  it('LUMLIST exists with its own gold identity (owner decision D4)', () => {
    const l = IDENTITY_REGISTRY.LUMLIST;
    expect(l.status).toBe('active');
    expect(l.accentDark).toBe('#ffd166');
    expect(l.accentLight).toBe('#856800');
    expect(l.icon).toBe('☼');
    expect(l.accentDark).not.toBe(IDENTITY_REGISTRY.CORE.accentDark);
  });

  it('every identity accent pair passes the registry contrast contract', () => {
    for (const idn of Object.values(IDENTITY_REGISTRY)) {
      expect(contrast(idn.accentLight, '#f6f7f9'), idn.id).toBeGreaterThanOrEqual(4.5);
      expect(contrast(idn.accentLight, '#ffffff'), idn.id).toBeGreaterThanOrEqual(4.5);
      expect(contrast(idn.accentDark, '#0a0c10'), idn.id).toBeGreaterThanOrEqual(4.5);
      expect(contrast(idn.accentDark, '#000000'), idn.id).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('LUMLIST gold keeps >= 28 RGB distance from semantic colours and RADAR amber', () => {
    const l = IDENTITY_REGISTRY.LUMLIST;
    for (const s of SEMANTIC_LIGHT) expect(rgbDist(l.accentLight, s)).toBeGreaterThanOrEqual(28);
    for (const s of SEMANTIC_DARK) expect(rgbDist(l.accentDark, s)).toBeGreaterThanOrEqual(28);
    expect(rgbDist(l.accentLight, IDENTITY_REGISTRY.RADAR.accentLight)).toBeGreaterThanOrEqual(28);
    expect(rgbDist(l.accentDark, IDENTITY_REGISTRY.RADAR.accentDark)).toBeGreaterThanOrEqual(28);
  });
});

describe('UI-UNIF theme engine', () => {
  it('extracts the direction from Polish and English sentences', () => {
    expect(extractThemePreference('Zmień motyw na ciemniejszy')).toBe('ciemniejszy');
    expect(extractThemePreference('Motyw: większy druk i wysoki kontrast')).toBe('wysoki-kontrast');
    expect(extractThemePreference('daj mniej ruchu, bez animacji')).toBe('mniej-ruchu');
    expect(extractThemePreference('przywróć domyślny')).toBe('domyslny');
    expect(extractThemePreference('zmień mi motyw')).toBeNull();
  });

  it('effective tokens come from the registry and honour profiles', () => {
    // Powierzchnia Wyglądu 1 (dotychczasowa baza) — reguły bez zmian;
    // domyślny wygląd to od 2026-12-22 Wygląd 3 (osobny describe niżej).
    const base = effectiveTokens('CORE', { ...DEFAULT_THEME_PREFS, look: 'wyglad-1' });
    expect(base.css_vars['--acc']).toBe(IDENTITY_REGISTRY.CORE.accentDark);
    expect(base.motion_physics).not.toBeNull();
    const light = effectiveTokens('CORE', { ...prefsForVariant('jasniejszy'), look: 'wyglad-1' });
    expect(light.css_vars['--acc']).toBe(IDENTITY_REGISTRY.CORE.accentLight);
    expect(light.css_vars['--bg']).toBe('#f6f7f9');
    const still = effectiveTokens('LUMLIST', { ...prefsForVariant('mniej-ruchu'), look: 'wyglad-1' });
    expect(still.css_vars['--acc']).toBe('#ffd166');
    expect(still.motion_physics).toBeNull();
    expect(still.data_attrs.motion).toBe('reduced');
    const big = effectiveTokens('CORE', prefsForVariant('wiekszy-druk'));
    expect(big.data_attrs.font_scale).toBe('1.25');
  });
});

describe('Wygląd 3 „Meta Muse Apple" (AETHER §13, decyzja 2026-12-22)', () => {
  it('is the default look for profiles without a saved choice', () => {
    expect(DEFAULT_THEME_LOOK).toBe('wyglad-3');
    expect(DEFAULT_THEME_PREFS.look).toBe('wyglad-3');
    const eff = effectiveTokens('CORE', { ...DEFAULT_THEME_PREFS });
    expect(eff.data_attrs.look).toBe('wyglad-3');
  });

  it('extracts the look from Polish descriptions (§13.8 pkt 2)', () => {
    expect(extractThemeLook('Zmień wygląd na trzeci')).toBe('wyglad-3');
    expect(extractThemeLook('daj ten normalny główny')).toBe('wyglad-3');
    expect(extractThemeLook('Meta Muse Apple')).toBe('wyglad-3');
    expect(extractThemeLook('wróć do wyglądu 1, ten spokojny')).toBe('wyglad-1');
    expect(extractThemeLook('wygląd 2, ten do gier')).toBe('wyglad-2');
    expect(extractThemeLook('zmień mi motyw')).toBeNull();
  });

  it('dark variant: graphite-indigo aura base, never pure black, CORE indigo sign', () => {
    const eff = effectiveTokens('CORE', { ...DEFAULT_THEME_PREFS });
    expect(eff.css_vars['--bg']).toBe('#1c1b2e');
    expect(eff.css_vars['--bg']).not.toBe('#000000');
    expect(eff.css_vars['--acc']).toBe('#a5a0ff');
    expect(eff.css_vars['--acc-ink']).toBe('#1a1a1a');
    expect(eff.css_vars['--aura']).toContain('radial-gradient');
    expect(eff.css_vars['--glass']).toContain('rgba(38, 36, 73');
    expect(eff.css_vars['--glass-edge']).toBeTruthy();
    expect(eff.css_vars['--radius-card']).toBe('24px');
    expect(eff.css_vars['--radius-pill']).toBe('999px');
    const darker = effectiveTokens('CORE', { ...DEFAULT_THEME_PREFS, variant: 'ciemniejszy' });
    expect(darker.css_vars['--bg']).not.toBe('#000000');
  });

  it('light variant: light aura and glass, CORE main as working colour', () => {
    const eff = effectiveTokens('CORE', { ...DEFAULT_THEME_PREFS, variant: 'jasniejszy' });
    expect(eff.css_vars['--bg']).toBe('#f5f5f7');
    expect(eff.css_vars['--acc']).toBe('#3d348b');
    expect(eff.css_vars['--acc-ink']).toBe('#ffffff');
    expect(eff.css_vars['--glass']).toContain('rgba(255, 255, 255');
    expect(eff.css_vars['--aura']).toContain('radial-gradient');
  });

  it('every text/background pair of Wygląd 3 (incl. glass) passes >= 4.5:1 in both variants, for every identity', () => {
    for (const id of Object.values(IDENTITY_REGISTRY)) {
      const dark = effectiveTokens(id.id, { ...DEFAULT_THEME_PREFS }).css_vars;
      expect(contrast(dark['--txt']!, dark['--bg']!), `${id.id} dark txt/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(dark['--txt']!, dark['--glass-strong']!), `${id.id} dark txt/glass`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(dark['--mut']!, dark['--glass-strong']!), `${id.id} dark mut/glass`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(dark['--acc']!, dark['--bg']!), `${id.id} dark acc/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(dark['--acc-ink']!, dark['--acc']!), `${id.id} dark ink/acc`).toBeGreaterThanOrEqual(4.5);
      const light = effectiveTokens(id.id, { ...DEFAULT_THEME_PREFS, variant: 'jasniejszy' }).css_vars;
      expect(contrast(light['--txt']!, light['--bg']!), `${id.id} light txt/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(light['--txt']!, light['--glass-strong']!), `${id.id} light txt/glass`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(light['--mut']!, light['--glass-strong']!), `${id.id} light mut/glass`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(light['--acc']!, light['--bg']!), `${id.id} light acc/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(light['--acc-ink']!, light['--acc']!), `${id.id} light ink/acc`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('a saved Wygląd 1/2 choice survives a round-trip and a variant-only change keeps it', async () => {
    const key2: ApiKeyContext = {
      keyId: 'key-theme-look',
      organizationId: 'org-uiunif',
      scopes: ['core:read', 'core:write'],
      keyName: 'theme-look-test',
      applicationId: null,
    };
    const fresh = await loadThemePrefs(db, key2.organizationId, key2.keyId);
    expect(fresh.prefs.look).toBe('wyglad-3');
    await applyThemePrefs(db, key2, { ...fresh.prefs, look: 'wyglad-1' }, 'settings');
    const saved = await loadThemePrefs(db, key2.organizationId, key2.keyId);
    expect(saved.prefs.look).toBe('wyglad-1');
  });
});

describe('UI-UNIF intent flow (podpytanie -> plan -> dowód -> Cofnij)', () => {
  const env = () => ({ DB: db, CF_TEST_MODE: '1' }) as unknown as Env;
  const key: ApiKeyContext = {
    keyId: 'key-theme-1',
    organizationId: 'org-uiunif',
    scopes: ['core:read', 'core:write'],
    keyName: 'theme-test',
    applicationId: null,
  };

  it('asks what the user dislikes when no direction is given', async () => {
    const { status, dto } = await submitIntent(env(), key, { text: 'Zmień mi motyw' });
    expect(status).toBe(200);
    expect(dto['status']).toBe('ambiguous');
    expect(String(dto['question'])).toContain('Co Ci się w obecnym nie podoba');
    const plan = dto['plan'] as { options: { sentence?: string }[] };
    expect(plan.options.length).toBe(8);
    expect(plan.options[0]!.sentence).toBe('Zmień motyw na ciemniejszy');
  });

  it('plans, executes on approval, persists prefs and undoes', async () => {
    const { status, dto } = await submitIntent(env(), key, { text: 'Zmień motyw na ciemniejszy' });
    expect(status).toBe(201);
    expect(dto['status']).toBe('awaiting_approval');
    const id = String(dto['id']);
    const approved = await approveIntent(env(), key, id);
    expect(approved['status']).toBe('executed');
    const { prefs, previous } = await loadThemePrefs(db, key.organizationId, key.keyId);
    expect(prefs.variant).toBe('ciemniejszy');
    expect(previous?.variant).toBe('domyslny');
    const undone = await undoIntent(env(), key, id);
    expect(undone['status']).toBe('undone');
    const after = await loadThemePrefs(db, key.organizationId, key.keyId);
    expect(after.prefs.variant).toBe('domyslny');
  });

  it('changes the look by conversation, keeps it across a variant change, and undoes', async () => {
    const key3: ApiKeyContext = { ...key, keyId: 'key-theme-look-intent' };
    const { status, dto } = await submitIntent(env(), key3, { text: 'Zmień wygląd na pierwszy' });
    expect(status).toBe(201);
    const approved = await approveIntent(env(), key3, String(dto['id']));
    expect(approved['status']).toBe('executed');
    let now = await loadThemePrefs(db, key3.organizationId, key3.keyId);
    expect(now.prefs.look).toBe('wyglad-1');
    expect(now.previous?.look).toBe('wyglad-3');
    const v = await submitIntent(env(), key3, { text: 'Zmień motyw na ciemniejszy' });
    await approveIntent(env(), key3, String(v.dto['id']));
    now = await loadThemePrefs(db, key3.organizationId, key3.keyId);
    expect(now.prefs.variant).toBe('ciemniejszy');
    expect(now.prefs.look).toBe('wyglad-1');
    const back = await submitIntent(env(), key3, { text: 'Zmień wygląd na trzeci' });
    await approveIntent(env(), key3, String(back.dto['id']));
    now = await loadThemePrefs(db, key3.organizationId, key3.keyId);
    expect(now.prefs.look).toBe('wyglad-3');
    expect(now.prefs.variant).toBe('ciemniejszy');
  });
});
