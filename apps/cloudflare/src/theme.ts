import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, nowIso } from './db.js';
import type { Env } from './providers.js';
import { IDENTITY_REGISTRY, type IdentityId } from './identity.js';

/**
 * UI-UNIF (2026-12-16) — wspólny pakiet UI ekosystemu: NAKŁADKA JEDNEGO UI
 * + silnik motywu użytkownika (docs/UI_UNIFICATION.md §0, §3, §4).
 *
 * Jedna nakładka jest nośnikiem całego UI rodziny: pasek intencji,
 * okienko czatu do CORE, sygnatura z konstelacji i silnik motywu.
 * Aplikacje są tylko gospodarzami: dają nakładce swoją tożsamość
 * z rejestru LUMEN X (akcent sygnatury), powierzchnię treści, której
 * nakładka nie zasłania, i kanał prawdziwych zdarzeń.
 *
 * Silnik motywu: preferencje użytkownika mieszkają w profilu CORE
 * (tabela user_theme_prefs), nie w jednej przeglądarce. Ustawia je
 * rozmowa (intencja core.theme.change — CORE podpytuje o kierunek,
 * plan, zatwierdzenie, dowód, Cofnij) albo przełączniki w aplikacji
 * (PUT /v1/theme) — obie drogi piszą do tego samego rekordu.
 *
 * Zasady twarde pakietu (UI_SYSTEM v2 + decyzje D2/D4/D7):
 *  - kolory tożsamości WYŁĄCZNIE z rejestru LUMEN X; wariant motywu
 *    wolno mu tylko przyciemniać / rozjaśniać / wygaszać AKCENT
 *    GOSPODARZA (pochodne odcienie), nigdy wprowadzać obcego odcienia;
 *  - kontrast ≥ 4,5:1 zostaje: warianty nie ruszają par tekst/tło
 *    poniżej kontraktu rejestru;
 *  - kolor nigdy jedynym nośnikiem znaczenia (sygnatura ma ikonę
 *    i etykietę z rejestru);
 *  - reduced-motion = statyka: profil ruchu 'reduced' zeruje ruch
 *    nakładki, a fizyka sprężyn dotyczy wyłącznie stanu 'full'.
 */

// ------------------------------------------------------------ overlay

/** Kontrakt Nakładki Jednego UI — skład zamknięty (UI_UNIFICATION §0). */
export const OVERLAY_CONTRACT = {
  version: '1.0',
  components: ['intent-bar', 'core-chat-window', 'constellation-signature', 'theme-engine'] as const,
  host_provides: ['identity_id', 'content-surface (never covered)', 'real-event channel'] as const,
  rules: [
    'Pasek intencji jest zwijany i nigdy nie zasłania treści gospodarza.',
    'Akcent koloru wewnątrz nakładki = tożsamość gospodarza z rejestru LUMEN X.',
    'Motyw użytkownika pochodzi z profilu CORE i jest jeden dla całej rodziny.',
    'Momenty WOW tylko na prawdziwych zdarzeniach gospodarza; reduced-motion = statyka.',
  ] as const,
} as const;

// ------------------------------------------------------------ motion

/** Fizyka ruchu pakietu (katalog „jak w grze", decyzja D3). Przy ruchu
 * zredukowanym wszystkie czasy = 0 (statyka), bez wyjątków. */
export const MOTION_PHYSICS = {
  card_spring: { stiffness: 320, damping: 26, overshoot: true },
  anticipation_ms: 90,
  constellation_flare_ms: 600,
  touch_response: 'same-frame',
  view_transition_ms: 300,
} as const;

// ------------------------------------------------------------ prefs

export type ThemeVariant =
  | 'domyslny'
  | 'jasniejszy'
  | 'ciemniejszy'
  | 'spokojniejszy'
  | 'zywszy'
  | 'wiekszy-druk'
  | 'wysoki-kontrast'
  | 'mniej-ruchu';

/**
 * Wyglądy rodziny AXUI (standard AETHER §13, decyzja właściciela
 * 2026-12-22 01:11): trzy powierzchnie na tych samych tokenach §5.
 *  - wyglad-1 „spokój i praca" — dotychczasowa powierzchnia (baza);
 *  - wyglad-2 „energia i gry" — powierzchnia gamingowa/HUD;
 *  - wyglad-3 „Meta Muse Apple" — MOTYW GŁÓWNY I DOMYŚLNY rodziny:
 *    struktura rozmowy Muse, kształty społeczne Meta (piguły,
 *    awatary, pływający dock), wykończenie Apple (przygaszona aura,
 *    szkło blur+saturacja z krawędzią 1 px, siatka 8 pt).
 * Wygląd jest polem profilu użytkownika w CORE (§13.8): profil bez
 * zapisanego wyboru startuje z Wyglądu 3; zapisany wybór Wyglądu 1
 * albo 2 zostaje zachowany — wdrożenie nikogo nie przestawia siłą.
 */
export type ThemeLook = 'wyglad-1' | 'wyglad-2' | 'wyglad-3';

export const DEFAULT_THEME_LOOK: ThemeLook = 'wyglad-3';

export const THEME_LOOKS: { look: ThemeLook; label: string; sentence: string }[] = [
  { look: 'wyglad-3', label: 'Wygląd 3 „Meta Muse Apple" (główny)', sentence: 'Zmień wygląd na trzeci' },
  { look: 'wyglad-1', label: 'Wygląd 1 „spokój i praca"', sentence: 'Zmień wygląd na pierwszy' },
  { look: 'wyglad-2', label: 'Wygląd 2 „energia i gry"', sentence: 'Zmień wygląd na drugi' },
];

const LOOK_SET = new Set<string>(THEME_LOOKS.map((o) => o.look));

export function isThemeLook(v: unknown): v is ThemeLook {
  return typeof v === 'string' && LOOK_SET.has(v);
}

/** Wyciąga wybór wyglądu (1/2/3) ze zdania użytkownika (PL/EN).
 * Opisy słowne z §13.8 pkt 2: „ten spokojny" = 1, „ten do gier" = 2,
 * „ten normalny główny" = 3. */
export function extractThemeLook(text: string): ThemeLook | null {
  const t = text.toLowerCase();
  if (/wygl[ąa]d\s*(nr\s*)?3|\btrzeci\w*|meta muse apple|ten normalny|g[łl]ówny (motyw|wygl[ąa]d)|main (look|theme)|third look/.test(t)) return 'wyglad-3';
  if (/wygl[ąa]d\s*(nr\s*)?2|\bdrugi\w*|energia i gry|ten do gier|gaming|second look/.test(t)) return 'wyglad-2';
  if (/wygl[ąa]d\s*(nr\s*)?1|\bpierwsz\w*|spokój i praca|spokoj i praca|ten spokojny|first look/.test(t)) return 'wyglad-1';
  return null;
}

export interface ThemePrefs {
  look: ThemeLook;
  variant: ThemeVariant;
  font_scale: 1 | 1.25;
  contrast: 'normal' | 'high';
  motion: 'full' | 'reduced';
  motion_mode: boolean;
}

export const DEFAULT_THEME_PREFS: ThemePrefs = {
  look: DEFAULT_THEME_LOOK,
  variant: 'domyslny',
  font_scale: 1,
  contrast: 'normal',
  motion: 'full',
  motion_mode: false,
};

/** Kierunki zmiany motywu jako zdania — CORE podpytuje nimi użytkownika,
 * gdy ten napisze tylko „zmień mi motyw" (decyzja D2). */
export const THEME_CLARIFICATION_OPTIONS: { preference: ThemeVariant; label: string; sentence: string }[] = [
  { preference: 'ciemniejszy', label: 'Ciemniejszy', sentence: 'Zmień motyw na ciemniejszy' },
  { preference: 'jasniejszy', label: 'Jaśniejszy', sentence: 'Zmień motyw na jaśniejszy' },
  { preference: 'spokojniejszy', label: 'Spokojniejszy (mniej intensywny kolor)', sentence: 'Zmień motyw na spokojniejszy' },
  { preference: 'zywszy', label: 'Żywszy (mocniejsze światło)', sentence: 'Zmień motyw na żywszy' },
  { preference: 'wiekszy-druk', label: 'Większy druk', sentence: 'Zmień motyw: większy druk' },
  { preference: 'wysoki-kontrast', label: 'Wysoki kontrast', sentence: 'Zmień motyw: wysoki kontrast' },
  { preference: 'mniej-ruchu', label: 'Mniej ruchu (bez animacji)', sentence: 'Zmień motyw: mniej ruchu' },
  { preference: 'domyslny', label: 'Domyślny (przywróć)', sentence: 'Zmień motyw na domyślny' },
];

const VARIANT_SET = new Set<string>(THEME_CLARIFICATION_OPTIONS.map((o) => o.preference));

export function isThemeVariant(v: unknown): v is ThemeVariant {
  return typeof v === 'string' && VARIANT_SET.has(v);
}

/** Wyciąga kierunek zmiany motywu ze zdania użytkownika (PL/EN). */
export function extractThemePreference(text: string): ThemeVariant | null {
  const t = text.toLowerCase();
  if (/wysoki kontrast|high contrast|kontrast/.test(t)) return 'wysoki-kontrast';
  if (/większy druk|wiekszy druk|większ[ąa] czcionk|wieksz[ąa] czcionk|bigger (text|font)|larger (text|font)/.test(t)) return 'wiekszy-druk';
  if (/mniej ruchu|bez animacji|bez ruchu|reduced motion|no animation/.test(t)) return 'mniej-ruchu';
  if (/domyśln|domysln|przywróć|przywroc|reset|default/.test(t)) return 'domyslny';
  if (/jaśniejsz|jasniejsz|jasny motyw|light(er)? (theme|mode)/.test(t)) return 'jasniejszy';
  if (/ciemniejsz|dark(er)? (theme|mode)/.test(t)) return 'ciemniejszy';
  if (/spokojniejsz|przygas|wygasz|mniej intensywn|calmer|muted/.test(t)) return 'spokojniejszy';
  if (/żywszy|zywszy|mocniejsz|intensywniejsz|vivid|stronger/.test(t)) return 'zywszy';
  return null;
}

// ------------------------------------------------------------ tokens

/** Miesza dwa kolory #rrggbb (w = waga drugiego). Tylko pochodne
 * odcienie akcentu gospodarza — pakiet nie zna obcych odcieni. */
function mix(hexA: string, hexB: string, w: number): string {
  const a = hexA.replace('#', '');
  const b = hexB.replace('#', '');
  const ch = (i: number) => {
    const va = parseInt(a.slice(i, i + 2), 16);
    const vb = parseInt(b.slice(i, i + 2), 16);
    return Math.round(va + (vb - va) * w)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${ch(0)}${ch(2)}${ch(4)}`;
}

export interface EffectiveTheme {
  identity: IdentityId;
  prefs: ThemePrefs;
  /** Zmienne CSS nakładki/gospodarza (nazwy jak w public/style.css). */
  css_vars: Record<string, string>;
  data_attrs: {
    look: ThemeLook;
    contrast: 'normal' | 'high';
    motion: 'full' | 'reduced';
    font_scale: string;
    motion_mode: boolean;
  };
  motion_physics: typeof MOTION_PHYSICS | null;
}

/**
 * Efektywne tokeny dla gospodarza o danej tożsamości i preferencji
 * użytkownika. Baza ciemna = finalny wygląd CF-22; wariant 'jasniejszy'
 * przełącza na bazę jasną rejestru (accentLight), pozostałe warianty
 * modyfikują wyłącznie pochodne akcentu albo profile (druk/kontrast/ruch).
 */
export function effectiveTokens(identity: IdentityId, prefs: ThemePrefs): EffectiveTheme {
  const idn = IDENTITY_REGISTRY[identity];
  const base: Record<string, string> = {
    '--bg': '#0b0e13',
    '--panel': '#12161d',
    '--panel2': '#171c26',
    '--line': '#2b3648',
    '--txt': '#eef3f9',
    '--mut': '#a9b6c6',
    '--acc': idn.accentDark,
    '--acc-ink': '#241d5e',
    '--glow': 'rgba(165, 160, 255, 0.55)',
    '--light': idn.accentDark,
    '--edge': 'rgba(170, 225, 255, 0.16)',
  };
  const vars = { ...base };
  if (prefs.variant === 'jasniejszy') {
    vars['--bg'] = '#f6f7f9';
    vars['--panel'] = '#ffffff';
    vars['--panel2'] = '#eef0f4';
    vars['--line'] = '#c9d2de';
    vars['--txt'] = '#131720';
    vars['--mut'] = '#4d5665';
    vars['--acc'] = idn.accentLight;
    vars['--acc-ink'] = '#ffffff';
    vars['--glow'] = 'rgba(61, 52, 139, 0.30)';
    vars['--light'] = idn.accentLight;
    vars['--edge'] = 'rgba(19, 23, 32, 0.14)';
  }
  if (prefs.variant === 'ciemniejszy') {
    vars['--bg'] = '#05070a';
    vars['--panel'] = '#0a0d12';
    vars['--panel2'] = '#0e1219';
    vars['--line'] = '#232c3b';
  }
  if (prefs.variant === 'spokojniejszy') {
    vars['--acc'] = mix(idn.accentDark, '#808080', 0.35);
    vars['--glow'] = 'rgba(128, 128, 128, 0.25)';
  }
  if (prefs.variant === 'zywszy') {
    vars['--glow'] = 'rgba(165, 160, 255, 0.85)';
  }
  if (prefs.contrast === 'high') {
    vars['--line'] = '#57687e';
    vars['--mut'] = '#aeb9c6';
    vars['--edge'] = '#57687e';
  }
  if (prefs.look === 'wyglad-3') {
    // Wygląd 3 „Meta Muse Apple" (AETHER §13.3–§13.5): aura to
    // przygaszony gradient-mesh w tonacji podmiotu (softLight/
    // softDark rejestru) ZA treścią, nigdy pod tekstem pracy;
    // powierzchnie to szkło (blur + saturacja + krawędź 1 px)
    // z kryjącą warstwą tak dobraną, by pary tekst/tło trzymały
    // ≥ 4,5:1 na złożonym tle (policzone w test/theme.test.ts).
    // Siatka 8 pt: promienie i odstępy są wielokrotnościami 8.
    const light = prefs.variant === 'jasniejszy';
    if (light) {
      vars['--bg'] = '#f5f5f7';
      vars['--panel'] = '#ffffff';
      vars['--panel2'] = '#eeedff';
      vars['--line'] = '#c9c9d6';
      vars['--txt'] = '#17142e';
      vars['--mut'] = '#4d4a6b';
      vars['--acc'] = idn.accentLight;
      vars['--acc-ink'] = '#ffffff';
      vars['--glass'] = 'rgba(255, 255, 255, 0.78)';
      vars['--glass-strong'] = '#ffffff';
      vars['--glass-edge'] = 'rgba(23, 20, 46, 0.14)';
      vars['--aura'] =
        `radial-gradient(120% 90% at 12% 0%, ${idn.softLight} 0%, rgba(255,255,255,0) 55%), ` +
        `radial-gradient(100% 80% at 88% 12%, ${idn.softLight} 0%, rgba(255,255,255,0) 60%)`;
      vars['--dock'] = 'rgba(255, 255, 255, 0.82)';
    } else {
      // Wariant ciemny: aura grafitowo-indygowa w tonacji podmiotu —
      // NIGDY czysta czerń #000 jako tło pracy (§13.5). Dla CORE
      // baza to ciemny odcień podmiotowy #1c1b2e (§5.3); dla
      // pozostałych podmiotów pochodna ich akcentu ciemnego.
      vars['--bg'] = identity === 'CORE' ? '#1c1b2e' : mix(idn.accentDark, '#101018', 0.88);
      vars['--panel'] = identity === 'CORE' ? '#262449' : mix(idn.accentDark, '#141422', 0.86);
      vars['--panel2'] = identity === 'CORE' ? '#2e2b57' : mix(idn.accentDark, '#191930', 0.84);
      vars['--line'] = identity === 'CORE' ? '#4a4780' : mix(idn.accentDark, '#2a2a3d', 0.55);
      vars['--txt'] = '#f2f1fa';
      vars['--mut'] = '#c6c3e4';
      vars['--acc'] = idn.accentDark;
      vars['--acc-ink'] = '#1a1a1a';
      vars['--glow'] = idn.softDark;
      vars['--light'] = idn.accentDark;
      vars['--glass'] = identity === 'CORE' ? 'rgba(38, 36, 73, 0.78)' : 'rgba(24, 24, 40, 0.78)';
      vars['--glass-strong'] = vars['--panel'];
      vars['--glass-edge'] = 'rgba(242, 241, 250, 0.16)';
      vars['--aura'] =
        `radial-gradient(120% 90% at 12% 0%, ${idn.softDark} 0%, rgba(0,0,0,0) 55%), ` +
        `radial-gradient(100% 80% at 88% 12%, ${idn.softDark} 0%, rgba(0,0,0,0) 60%)`;
      vars['--dock'] = identity === 'CORE' ? 'rgba(38, 36, 73, 0.85)' : 'rgba(24, 24, 40, 0.85)';
      if (prefs.variant === 'ciemniejszy') vars['--bg'] = '#141326';
    }
    vars['--radius-card'] = '24px';
    vars['--radius-pill'] = '999px';
    vars['--space-unit'] = '8px';
    vars['--glass-blur'] = 'blur(18px) saturate(1.5)';
    vars['--font-tracking'] = '-0.02em';
  }
  return {
    identity,
    prefs,
    css_vars: vars,
    data_attrs: {
      look: prefs.look,
      contrast: prefs.contrast,
      motion: prefs.motion,
      font_scale: String(prefs.font_scale),
      motion_mode: prefs.motion_mode,
    },
    motion_physics: prefs.motion === 'reduced' ? null : MOTION_PHYSICS,
  };
}

/** Wariant → zmiana preferencji (jedno źródło dla intencji i PUT). */
export function prefsForVariant(variant: ThemeVariant): ThemePrefs {
  const p: ThemePrefs = { ...DEFAULT_THEME_PREFS, variant };
  if (variant === 'wiekszy-druk') p.font_scale = 1.25;
  if (variant === 'wysoki-kontrast') p.contrast = 'high';
  if (variant === 'mniej-ruchu') p.motion = 'reduced';
  return p;
}

// ------------------------------------------------------------ store

interface ThemePrefsRow {
  prefs_json: string;
  previous_json: string | null;
}

function parsePrefs(json: string | null | undefined): ThemePrefs {
  if (!json) return { ...DEFAULT_THEME_PREFS };
  try {
    const raw = JSON.parse(json) as Partial<ThemePrefs>;
    return {
      // Profil bez zapisanego wyglądu (sprzed wdrożenia Wyglądu 3)
      // dostaje motyw domyślny rodziny: wyglad-3 (§13.8 pkt 3).
      // Zapisany wyglad-1 / wyglad-2 jest zachowywany bez zmian.
      look: isThemeLook(raw.look) ? raw.look : DEFAULT_THEME_LOOK,
      variant: isThemeVariant(raw.variant) ? raw.variant : 'domyslny',
      font_scale: raw.font_scale === 1.25 ? 1.25 : 1,
      contrast: raw.contrast === 'high' ? 'high' : 'normal',
      motion: raw.motion === 'reduced' ? 'reduced' : 'full',
      motion_mode: raw.motion_mode === true,
    };
  } catch {
    return { ...DEFAULT_THEME_PREFS };
  }
}

export async function loadThemePrefs(db: D1Database, organizationId: string, apiKeyId: string): Promise<{ prefs: ThemePrefs; previous: ThemePrefs | null }> {
  const row = await db
    .prepare('SELECT prefs_json, previous_json FROM user_theme_prefs WHERE organization_id = ? AND api_key_id = ?')
    .bind(organizationId, apiKeyId)
    .first<ThemePrefsRow>();
  if (!row) return { prefs: { ...DEFAULT_THEME_PREFS }, previous: null };
  return {
    prefs: parsePrefs(row.prefs_json),
    previous: row.previous_json ? parsePrefs(row.previous_json) : null,
  };
}

async function saveThemePrefs(
  db: D1Database,
  organizationId: string,
  apiKeyId: string,
  prefs: ThemePrefs,
  previous: ThemePrefs | null,
): Promise<void> {
  const at = nowIso();
  await db
    .prepare(
      `INSERT INTO user_theme_prefs (organization_id, api_key_id, prefs_json, previous_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, api_key_id) DO UPDATE SET prefs_json = excluded.prefs_json, previous_json = excluded.previous_json, updated_at = excluded.updated_at`,
    )
    .bind(organizationId, apiKeyId, JSON.stringify(prefs), previous ? JSON.stringify(previous) : null, at, at)
    .run();
}

/**
 * Jedyna droga zapisu motywu: zapisuje nowe preferencje, zachowując
 * poprzednie jako cel Cofnij, i zostawia ślad w audycie. Używane przez
 * intencję core.theme.change i przez PUT /v1/theme (przełączniki).
 */
export async function applyThemePrefs(
  db: D1Database,
  key: ApiKeyContext,
  next: ThemePrefs,
  source: 'intent' | 'settings',
): Promise<{ before: ThemePrefs; after: ThemePrefs }> {
  const { prefs: before } = await loadThemePrefs(db, key.organizationId, key.keyId);
  await saveThemePrefs(db, key.organizationId, key.keyId, next, before);
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'theme.changed',
    entityType: 'user_theme_prefs',
    entityId: key.keyId,
    metadata: { source, look: next.look, variant: next.variant, font_scale: next.font_scale, contrast: next.contrast, motion: next.motion, motion_mode: next.motion_mode },
  });
  return { before, after: next };
}

/** Cofnij dla motywu: przywraca poprzednie preferencje (zamiana miejsc). */
export async function revertThemePrefs(db: D1Database, key: ApiKeyContext): Promise<{ restored: ThemePrefs } | null> {
  const { prefs, previous } = await loadThemePrefs(db, key.organizationId, key.keyId);
  if (!previous) return null;
  await saveThemePrefs(db, key.organizationId, key.keyId, previous, prefs);
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'theme.reverted',
    entityType: 'user_theme_prefs',
    entityId: key.keyId,
    metadata: { variant: previous.variant },
  });
  return { restored: previous };
}

// ------------------------------------------------------------ API dto

export async function themeDto(env: Env, key: ApiKeyContext, identity: IdentityId = 'CORE'): Promise<Record<string, unknown>> {
  const { prefs } = await loadThemePrefs(env.DB, key.organizationId, key.keyId);
  const eff = effectiveTokens(identity, prefs);
  return {
    overlay: OVERLAY_CONTRACT,
    looks: THEME_LOOKS,
    default_look: DEFAULT_THEME_LOOK,
    identity,
    identity_accent: { light: IDENTITY_REGISTRY[identity].accentLight, dark: IDENTITY_REGISTRY[identity].accentDark, icon: IDENTITY_REGISTRY[identity].icon },
    prefs,
    css_vars: eff.css_vars,
    data_attrs: eff.data_attrs,
    motion_physics: eff.motion_physics,
  };
}

export async function updateThemeFromSettings(env: Env, key: ApiKeyContext, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { prefs } = await loadThemePrefs(env.DB, key.organizationId, key.keyId);
  const next: ThemePrefs = { ...prefs };
  if (body['look'] !== undefined) {
    if (!isThemeLook(body['look'])) throw new HttpError(400, 'invalid_theme_look', 'Nieznany wygląd (wyglad-1, wyglad-2 albo wyglad-3).');
    next.look = body['look'] as ThemeLook;
  }
  if (body['variant'] !== undefined) {
    if (!isThemeVariant(body['variant'])) throw new HttpError(400, 'invalid_theme_variant', 'Nieznany wariant motywu.');
    const keepLook = next.look;
    Object.assign(next, prefsForVariant(body['variant'] as ThemeVariant));
    next.look = keepLook;
  }
  if (body['font_scale'] !== undefined) next.font_scale = body['font_scale'] === 1.25 || body['font_scale'] === '1.25' ? 1.25 : 1;
  if (body['contrast'] !== undefined) next.contrast = body['contrast'] === 'high' ? 'high' : 'normal';
  if (body['motion'] !== undefined) next.motion = body['motion'] === 'reduced' ? 'reduced' : 'full';
  if (body['motion_mode'] !== undefined) next.motion_mode = body['motion_mode'] === true;
  await applyThemePrefs(env.DB, key, next, 'settings');
  return themeDto(env, key);
}
