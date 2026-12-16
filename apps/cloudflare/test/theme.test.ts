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
  DEFAULT_THEME_PREFS,
  effectiveTokens,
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
    const base = effectiveTokens('CORE', { ...DEFAULT_THEME_PREFS });
    expect(base.css_vars['--acc']).toBe(IDENTITY_REGISTRY.CORE.accentDark);
    expect(base.motion_physics).not.toBeNull();
    const light = effectiveTokens('CORE', prefsForVariant('jasniejszy'));
    expect(light.css_vars['--acc']).toBe(IDENTITY_REGISTRY.CORE.accentLight);
    expect(light.css_vars['--bg']).toBe('#f6f7f9');
    const still = effectiveTokens('LUMLIST', prefsForVariant('mniej-ruchu'));
    expect(still.css_vars['--acc']).toBe('#ffd166');
    expect(still.motion_physics).toBeNull();
    expect(still.data_attrs.motion).toBe('reduced');
    const big = effectiveTokens('CORE', prefsForVariant('wiekszy-druk'));
    expect(big.data_attrs.font_scale).toBe('1.25');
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
});
