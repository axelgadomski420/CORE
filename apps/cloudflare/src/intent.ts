import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import type { Env } from './providers.js';
import { callIntentHandler } from './egress.js';
import {
  createBrainTask,
  ensureApplication,
  forecastAccuracy,
  listMemory,
  memoryDto,
  proposeMemory,
} from './brain.js';
import type { BrainApplicationRow } from './people.js';
import { listPendingApprovals } from './approvals.js';
import { rejectPlannedMission } from './missions.js';
import { chatProviderStatus, runChatTurn } from './core-models.js';
import {
  THEME_CLARIFICATION_OPTIONS,
  THEME_LOOKS,
  applyThemePrefs,
  extractThemeLook,
  extractThemePreference,
  loadThemePrefs,
  prefsForVariant,
  revertThemePrefs,
  type ThemeLook,
  type ThemeVariant,
} from './theme.js';

/**
 * CF-25 — Język Intencji (docs/INTENT_LANGUAGE.md): sterowanie rodziną
 * aplikacji jednym zdaniem człowieka. CORE jest interpreterem, rejestr
 * zdolności jest biblioteką standardową, bramka mandatów jest twarda:
 *
 *  - read            -> wykonanie od razu, dowód w odpowiedzi;
 *  - reversible_write-> plan (zapowiedź skutku) -> zatwierdzenie ->
 *                       wykonanie -> dowód + Cofnij;
 *  - critical_write  -> plan z jawną nieodwracalnością -> zatwierdzenie
 *                       -> wykonanie -> dowód (Cofnij nie istnieje).
 *
 * Uczciwość jest częścią silnika, nie konwencją: zdolność oznaczona
 * `pending_deploy` może wejść do planu, ale jej zatwierdzenie zwraca
 * 409 — silnik nigdy nie zwraca dowodu wykonania, którego nie było.
 * Parsowanie modelowe działa tylko przy skonfigurowanym dostawcy czatu;
 * każda odpowiedź nazywa tryb rozbioru (`parse_mode`).
 */

// ---------------------------------------------------------------- registry

export type IntentApp = 'core' | 'halo' | 'saldo' | 'lumen';
export type MandateLevel = 'read' | 'reversible_write' | 'critical_write';
export type CapabilityAvailability = 'live' | 'pending_deploy';

export interface CapabilityParam {
  name: string;
  type: 'string' | 'number';
  required: boolean;
  hint: string;
}

export interface Capability {
  id: string;
  app: IntentApp;
  title: string;
  description: string;
  level: MandateLevel;
  reversible: boolean;
  availability: CapabilityAvailability;
  pendingNote?: string;
  params: CapabilityParam[];
  examples: string[];
}

export const CAPABILITIES: readonly Capability[] = [
  {
    id: 'core.status',
    app: 'core',
    title: 'Status CORE',
    description: 'Wersja CORE oraz liczniki zadań, pamięci i oczekujących zatwierdzeń Twojej organizacji.',
    level: 'read',
    reversible: false,
    availability: 'live',
    params: [],
    examples: ['Jaki jest status CORE?', 'How is CORE doing?'],
  },
  {
    id: 'core.approvals.list',
    app: 'core',
    title: 'Oczekujące zatwierdzenia',
    description: 'Lista spraw czekających na Twoją decyzję w bramce mandatów CORE.',
    level: 'read',
    reversible: false,
    availability: 'live',
    params: [],
    examples: ['Co czeka na zatwierdzenie?', 'Pokaż oczekujące decyzje'],
  },
  {
    id: 'core.memory.list',
    app: 'core',
    title: 'Przegląd pamięci CORE',
    description: 'Ostatnie wpisy pamięci Brain Twojej organizacji.',
    level: 'read',
    reversible: false,
    availability: 'live',
    params: [],
    examples: ['Co pamiętasz?', 'Pokaż pamięć'],
  },
  {
    id: 'core.memory.propose',
    app: 'core',
    title: 'Zapis pamięci CORE',
    description: 'Zapisuje podaną treść jako aktywny wpis pamięci Brain (oświadczenie właściciela). Odwracalne: Cofnij wycofuje wpis.',
    level: 'reversible_write',
    reversible: true,
    availability: 'live',
    params: [
      { name: 'content', type: 'string', required: true, hint: 'Treść do zapamiętania' },
      { name: 'subject', type: 'string', required: false, hint: 'Klucz tematu wpisu (domyślnie: notatka z intencji)' },
    ],
    examples: ['Zapamiętaj: faktury od Kontomatika przychodzą w piątki'],
  },
  {
    id: 'core.mission.create',
    app: 'core',
    title: 'Nowa misja badawcza',
    description: 'Tworzy zadanie Brain (szablon market-scan) i stawia misję w kolejce wykonawcy. Odwracalne, dopóki misja nie wystartuje.',
    level: 'reversible_write',
    reversible: true,
    availability: 'live',
    params: [
      { name: 'goal', type: 'string', required: true, hint: 'Cel misji — co zbadać' },
      { name: 'template', type: 'string', required: false, hint: 'Szablon misji (domyślnie market-scan)' },
    ],
    examples: ['Zbadaj rynek agregatorów płatności w Polsce'],
  },
  {
    id: 'core.forecast.accuracy',
    app: 'core',
    title: 'Trafność prognoz CORE',
    description: 'Kalibracja prognoz Brain: ile prognoz rozliczonych i z jakim błędem (Brier).',
    level: 'read',
    reversible: false,
    availability: 'live',
    params: [],
    examples: ['Jaka jest trafność prognoz?', 'Pokaż kalibrację prognoz'],
  },
  {
    id: 'core.theme.change',
    app: 'core',
    title: 'Zmiana motywu (Nakładka Jednego UI)',
    description:
      'Zmienia motyw użytkownika w całej rodzinie aplikacji: CORE podpytuje o kierunek, stosuje tokeny z pakietu UI na żywo i zapisuje preferencje w profilu CORE (per użytkownik). Odwracalne: Cofnij przywraca poprzedni motyw.',
    level: 'reversible_write',
    reversible: true,
    availability: 'live',
    params: [
      { name: 'preference', type: 'string', required: false, hint: 'Kierunek zmiany: ciemniejszy, jaśniejszy, spokojniejszy, żywszy, wiekszy-druk, wysoki-kontrast, mniej-ruchu albo domyslny. Bez kierunku CORE podpytuje.' },
      { name: 'look', type: 'string', required: false, hint: 'Wygląd rodziny (AETHER §13): wyglad-3 „Meta Muse Apple" (główny, domyślny), wyglad-1 „spokój i praca" albo wyglad-2 „energia i gry". Rozumiane też opisy: „ten normalny główny" = 3, „ten spokojny" = 1, „ten do gier" = 2.' },
      { name: 'note', type: 'string', required: false, hint: 'Własnymi słowami: co się nie podoba i co wolisz' },
    ],
    examples: ['Zmień mi motyw', 'Zmień motyw na ciemniejszy', 'Motyw: większy druk i wysoki kontrast', 'Zmień wygląd na trzeci', 'Wróć do wyglądu pierwszego'],
  },
  {
    id: 'halo.secretary.task',
    app: 'halo',
    title: 'Zadanie dla sekretarki HALO',
    description: 'Przekazuje zadanie sekretarce HALO (telefon, wiadomość, przypomnienie).',
    level: 'reversible_write',
    reversible: true,
    availability: 'pending_deploy',
    pendingNote:
      'HALO żyje na produkcji (halo.axelgadomski.workers.dev, 0.7.2). CORE umie już wykonać ten krok, ale dopiero gdy HALO zarejestruje w CORE handler tej zdolności (kontrakt aplikacji, admin API CORE); do tego czasu wykonanie zwraca 409 intent_handler_not_registered.',
    params: [{ name: 'task', type: 'string', required: true, hint: 'Zadanie dla sekretarki' }],
    examples: ['Sekretarka: zadzwoń jutro do klienta z przypomnieniem'],
  },
  {
    id: 'saldo.finance.summary',
    app: 'saldo',
    title: 'Podsumowanie finansów SALDO',
    description: 'Bieżące podsumowanie finansów z SALDO dla Twojej organizacji.',
    level: 'read',
    reversible: false,
    availability: 'pending_deploy',
    pendingNote:
      'SALDO żyje na produkcji (saldo.axelgadomski.workers.dev). CORE umie już wykonać ten krok, ale dopiero gdy SALDO zarejestruje w CORE handler tej zdolności (kontrakt aplikacji, admin API CORE); do tego czasu wykonanie zwraca 409 intent_handler_not_registered. (Wcześniejsza nota o HTTP 500 była nieaktualna — deploy SALDO naprawiono 2026-12-16.)',
    params: [],
    examples: ['Pokaż podsumowanie finansów w SALDO'],
  },
  {
    id: 'saldo.invoice.issue',
    app: 'saldo',
    title: 'Wystawienie faktury w SALDO',
    description: 'Wystawia fakturę w SALDO. Skutek prawny — po wystawieniu faktury nie da się „cofnąć" przyciskiem; korekta idzie fakturą korygującą.',
    level: 'critical_write',
    reversible: false,
    availability: 'pending_deploy',
    pendingNote:
      'SALDO żyje na produkcji (saldo.axelgadomski.workers.dev). CORE umie już wykonać ten krok, ale dopiero gdy SALDO zarejestruje w CORE handler tej zdolności (kontrakt aplikacji, admin API CORE); do tego czasu wykonanie zwraca 409 intent_handler_not_registered. (Wcześniejsza nota o HTTP 500 była nieaktualna — deploy SALDO naprawiono 2026-12-16.)',
    params: [{ name: 'note', type: 'string', required: true, hint: 'Opis faktury (kontrahent, przedmiot, kwota — ze zdania)' }],
    examples: ['Wystaw fakturę dla klienta za konsultacje'],
  },
  {
    id: 'lumen.search',
    app: 'lumen',
    title: 'Wyszukiwanie LUMEN',
    description: 'Szuka w internecie przez LUMEN (web, Telegram, warstwa OSINT) i odpowiada ze źródłami.',
    level: 'read',
    reversible: false,
    availability: 'pending_deploy',
    pendingNote:
      'LUMLIST żyje na produkcji (lumen.axelgadomski.workers.dev). CORE umie już wykonać ten krok, ale dopiero gdy LUMLIST zarejestruje w CORE handler tej zdolności (kontrakt aplikacji, admin API CORE); do tego czasu wykonanie zwraca 409 intent_handler_not_registered. (Wcześniejsza nota o 404 była nieaktualna.)',
    params: [{ name: 'query', type: 'string', required: true, hint: 'Zapytanie wyszukiwania' }],
    examples: ['Szukaj w internecie: nowe przepisy o KSeF'],
  },
];

export function getCapability(id: string): Capability | null {
  return CAPABILITIES.find((c) => c.id === id) ?? null;
}

export function capabilityDto(c: Capability): Record<string, unknown> {
  return {
    id: c.id,
    app: c.app,
    title: c.title,
    description: c.description,
    level: c.level,
    reversible: c.reversible,
    availability: c.availability,
    pending_note: c.pendingNote ?? null,
    params: c.params,
    examples: c.examples,
  };
}

// ---------------------------------------------------------------- parsing

export interface ParsedStep {
  capability_id: string;
  params: Record<string, unknown>;
  score: number;
}

interface RuleMatch {
  capability: Capability;
  params: Record<string, unknown>;
  score: number;
}

const RULES: { capabilityId: string; patterns: RegExp[]; extract?: (text: string) => Record<string, unknown> }[] = [
  {
    capabilityId: 'core.memory.propose',
    patterns: [/zapamiętaj/i, /\bremember\b/i, /zapisz w pamięci/i],
    extract: (t) => {
      const m = /zapamiętaj[:\s]*/i.exec(t) ?? /remember[:\s]*/i.exec(t) ?? /zapisz w pamięci[:\s]*/i.exec(t);
      const content = m ? t.slice(m.index + m[0].length).trim() : t.trim();
      return { content: content || t.trim() };
    },
  },
  {
    capabilityId: 'core.memory.list',
    patterns: [/co pamiętasz/i, /pokaż pamięć/i, /przegląd pamięci/i, /lista pamięci/i, /co zapamięta/i, /\bshow (your )?memory\b/i, /\bwhat do you remember\b/i],
  },
  {
    capabilityId: 'core.approvals.list',
    patterns: [/co czeka na zatwierdzenie/i, /oczekujące (decyzje|zatwierdzenia|sprawy)/i, /pokaż zatwierdzenia/i, /co jest do zatwierdzenia/i, /\bpending approvals\b/i, /\bwhat is waiting\b/i],
  },
  {
    capabilityId: 'core.forecast.accuracy',
    patterns: [/trafność prognoz/i, /kalibracj/i, /\bforecast accuracy\b/i, /jak trafne są prognozy/i],
  },
  {
    capabilityId: 'core.status',
    patterns: [/\bstatus\b.*\bcore\b/i, /jak działa core/i, /stan (core|systemu)/i, /jak tam core/i, /\bcore status\b/i],
  },
  {
    capabilityId: 'core.mission.create',
    patterns: [/zbadaj/i, /przeanalizuj/i, /misj[aeę]/i, /zadanie badawcze/i, /\bresearch\b/i, /sprawdź rynek/i],
    extract: (t) => {
      const goal = t
        .replace(/^(proszę\s+)?(zbadaj|przeanalizuj|sprawdź rynek|misja|zadanie badawcze|research)[:\s]+/i, '')
        .trim();
      return { goal: goal || t.trim(), template: 'market-scan' };
    },
  },
  {
    capabilityId: 'core.theme.change',
    patterns: [/zmień (mi )?motyw/i, /zmien (mi )?motyw/i, /zmiana motywu/i, /motyw:/i, /zmień (mi )?wygląd/i, /zmien (mi )?wyglad/i, /wygląd\s*(nr\s*)?[123]/i, /wyglad\s*(nr\s*)?[123]/i, /meta muse apple/i, /\bchange (the |my )?theme\b/i, /\btheme:/i],
    extract: (t) => {
      const look = extractThemeLook(t);
      const preference = extractThemePreference(t);
      if (look && preference) return { look, preference };
      if (look) return { look };
      return preference ? { preference } : { note: t.trim() };
    },
  },
  {
    capabilityId: 'halo.secretary.task',
    patterns: [/sekretark/i, /\bhalo\b/i],
    extract: (t) => {
      const task = t.replace(/^(sekretarka|halo)[:,\s]+/i, '').trim();
      return { task: task || t.trim() };
    },
  },
  {
    capabilityId: 'saldo.invoice.issue',
    patterns: [/wystaw faktur/i, /faktur[ęa] (dla|na)/i, /\bissue (an? )?invoice\b/i],
    extract: (t) => ({ note: t.trim() }),
  },
  {
    capabilityId: 'saldo.finance.summary',
    patterns: [/podsumowanie finans/i, /finanse w saldo/i, /stan finansów/i, /\bsaldo\b.*\bfinans/i, /\bfinance summary\b/i],
  },
  {
    capabilityId: 'lumen.search',
    patterns: [/szukaj w internecie/i, /szukaj w sieci/i, /wyszukaj w internecie/i, /\blumen\b.*szukaj/i, /\bsearch the (web|internet)\b/i],
    extract: (t) => {
      const q = t.replace(/^(szukaj w internecie|szukaj w sieci|wyszukaj w internecie|search the web|search the internet)[:\s]+/i, '').trim();
      return { query: q || t.trim() };
    },
  },
];

function matchSegment(segment: string): RuleMatch[] {
  const out: RuleMatch[] = [];
  for (const rule of RULES) {
    const cap = getCapability(rule.capabilityId);
    if (!cap) continue;
    let score = 0;
    for (const p of rule.patterns) if (p.test(segment)) score += 10;
    if (score > 0) out.push({ capability: cap, params: rule.extract ? rule.extract(segment) : {}, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

const AMBIGUITY_MARGIN = 3;

export type ParseOutcome =
  | { kind: 'steps'; steps: ParsedStep[]; parseMode: 'rules' | 'model' | 'rules+model' }
  | { kind: 'ambiguous'; options: { capability_id: string; title: string; app: string }[] }
  | { kind: 'unrecognized' };

export function parseByRules(rawText: string): ParseOutcome {
  const text = rawText.trim();
  if (!text) return { kind: 'unrecognized' };

  const whole = matchSegment(text);
  if (whole.length > 0) {
    const top = whole[0]!;
    const second = whole[1];
    if (!second || top.score - second.score >= AMBIGUITY_MARGIN) {
      return { kind: 'steps', steps: [{ capability_id: top.capability.id, params: top.params, score: top.score }], parseMode: 'rules' };
    }
  }

  // Zdanie złożone: segmenty po spójnikach; wielokrokowość tylko, gdy co
  // najmniej dwa segmenty dopasowują się do RÓŻNYCH zdolności.
  const segments = text.split(/\s+(?:i|oraz|a potem|potem|and then|and)\s+|;\s*/i).map((s) => s.trim()).filter(Boolean);
  if (segments.length > 1) {
    const steps: ParsedStep[] = [];
    const seen = new Set<string>();
    for (const seg of segments) {
      const m = matchSegment(seg);
      if (m.length > 0 && !seen.has(m[0]!.capability.id)) {
        seen.add(m[0]!.capability.id);
        steps.push({ capability_id: m[0]!.capability.id, params: m[0]!.params, score: m[0]!.score });
      }
    }
    if (steps.length >= 2) return { kind: 'steps', steps, parseMode: 'rules' };
    if (steps.length === 1) return { kind: 'steps', steps, parseMode: 'rules' };
  }

  if (whole.length >= 2 && whole[0]!.score - whole[1]!.score < AMBIGUITY_MARGIN) {
    return {
      kind: 'ambiguous',
      options: whole.slice(0, 3).map((m) => ({ capability_id: m.capability.id, title: m.capability.title, app: m.capability.app })),
    };
  }
  return { kind: 'unrecognized' };
}

/** Czy jakikolwiek dostawca czatu jest skonfigurowany (sekret Workera).
 * Poprawka 2026-12-16: dostawca SKONFIGUROWANY liczy się jako gotowy
 * do rozbioru także przed pierwszą zweryfikowaną rozmową na żywo —
 * produkcja raportuje takich dostawców jako 'unverified_live', więc
 * wcześniejszy filtr na samo 'ready' wyłączał rozbiór modelowy
 * na zawsze (parseByModel zawsze zwracał null i intencje szły
 * wyłącznie regułami, nawet z kluczami). Ta sama zasada co w
 * failsafe.ts ('ready' i 'unverified_live' = skonfigurowany).
 * Bezpieczeństwo nie słabnie: rozbiór waliduje każdy proponowany
 * krok wobec rejestru zdolności, a nieudany rozbiór spada na reguły. */
export function modelParseStatus(env: Env): { status: 'ready' | 'unconfigured'; providers_ready: string[] } {
  const ready = chatProviderStatus(env)
    .filter((p) => p.status === 'ready' || p.status === 'unverified_live')
    .map((p) => p.provider);
  return { status: ready.length > 0 ? 'ready' : 'unconfigured', providers_ready: ready };
}

/**
 * Rozbiór modelowy: model proponuje kroki WYŁĄCZNIE z rejestru; silnik
 * waliduje każdy krok (zdolność istnieje, parametry wg schematu, typy).
 * Nieprawidłowa propozycja = brak rozbioru, nigdy cicha naprawa.
 */
async function parseByModel(env: Env, organizationId: string, intentId: string, rawText: string): Promise<ParsedStep[] | null> {
  if (modelParseStatus(env).status !== 'ready') return null;
  const catalogue = CAPABILITIES.map((c) => ({
    id: c.id,
    title: c.title,
    params: c.params.map((p) => ({ name: p.name, type: p.type, required: p.required })),
  }));
  const result = await runChatTurn(env, {
    organizationId,
    sessionId: `intent-parse:${intentId}`,
    generation: 1,
    messages: [
      {
        role: 'system',
        content:
          'Jesteś parserem Języka Intencji ekosystemu CORE. Odpowiadasz WYŁĄCZNIE JSON-em: {"steps":[{"capability_id":"...","params":{...}}]}. ' +
          'capability_id musi pochodzić z podanego rejestru; parametry zgodne ze schematem. Gdy zdanie nie pasuje do żadnej zdolności, zwróć {"steps":[]}. Bez komentarzy.',
      },
      {
        role: 'user',
        content: `Rejestr zdolności: ${JSON.stringify(catalogue)}\nZdanie człowieka: ${rawText}`,
      },
    ],
  }).catch(() => null);
  if (!result || result.status !== 'completed' || !result.text) return null;
  const jsonText = result.text.slice(result.text.indexOf('{'), result.text.lastIndexOf('}') + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const stepsRaw = (parsed as { steps?: unknown }).steps;
  if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) return null;
  const steps: ParsedStep[] = [];
  for (const s of stepsRaw) {
    const rec = s as { capability_id?: unknown; params?: unknown };
    if (typeof rec.capability_id !== 'string') return null;
    const cap = getCapability(rec.capability_id);
    if (!cap) return null;
    const params = (rec.params ?? {}) as Record<string, unknown>;
    if (!validateParams(cap, params)) return null;
    steps.push({ capability_id: cap.id, params, score: 10 });
  }
  return steps;
}

function validateParams(cap: Capability, params: Record<string, unknown>): boolean {
  for (const p of cap.params) {
    const v = params[p.name];
    if (v === undefined || v === null || v === '') {
      if (p.required) return false;
      continue;
    }
    if (p.type === 'string' && typeof v !== 'string') return false;
    if (p.type === 'number' && typeof v !== 'number') return false;
  }
  return true;
}

// ---------------------------------------------------------------- plan

export interface PlanStep {
  capability_id: string;
  app: IntentApp;
  title: string;
  level: MandateLevel;
  reversible: boolean;
  availability: CapabilityAvailability;
  pending_note: string | null;
  /** ARCYDZIEŁO 0.34: ten krok był pending_deploy w rejestrze,
   * ale aplikacja zarejestrowała dla niego handler w CORE —
   * dostępność efektywna to live, a wykonanie idzie dyspozycją
   * do aplikacji (dispatchAppStep). */
  via_handler?: boolean;
  params: Record<string, unknown>;
  effect: string;
}

export interface IntentPlan {
  steps: PlanStep[];
  mandate_level: MandateLevel;
  reversible: boolean;
  blocked_reason: string | null;
  options?: { capability_id: string; title: string; app: string; sentence?: string }[];
}

const LEVEL_ORDER: Record<MandateLevel, number> = { read: 0, reversible_write: 1, critical_write: 2 };

function effectLine(cap: Capability, params: Record<string, unknown>): string {
  switch (cap.id) {
    case 'core.memory.propose':
      return `CORE zapisze wpis pamięci: «${String(params['content'] ?? '')}». Zapis jest odwracalny — Cofnij zadziała po wykonaniu.`;
    case 'core.mission.create':
      return `CORE utworzy zadanie badawcze: «${String(params['goal'] ?? '')}» i postawi misję w kolejce. Odwracalne, dopóki misja nie wystartuje.`;
    case 'halo.secretary.task':
      return `HALO przyjmie zadanie sekretarki: «${String(params['task'] ?? '')}».`;
    case 'saldo.invoice.issue':
      return `SALDO wystawi fakturę: ${String(params['note'] ?? '')}. UWAGA: skutek jest NIEODWRACALNY — wystawionej faktury nie cofa przycisk Cofnij.`;
    case 'saldo.finance.summary':
      return 'SALDO pokaże bieżące podsumowanie finansów (tylko odczyt).';
    case 'lumen.search':
      return `LUMEN wyszuka: «${String(params['query'] ?? '')}» i odpowie ze źródłami (tylko odczyt).`;
    case 'core.status':
      return 'CORE pokaże swój status i liczniki organizacji (tylko odczyt).';
    case 'core.approvals.list':
      return 'CORE pokaże sprawy czekające na Twoją decyzję (tylko odczyt).';
    case 'core.memory.list':
      return 'CORE pokaże ostatnie wpisy pamięci (tylko odczyt).';
    case 'core.forecast.accuracy':
      return 'CORE pokaże trafność i kalibrację prognoz (tylko odczyt).';
    case 'core.theme.change': {
      const lookLabel = params['look'] ? THEME_LOOKS.find((o) => o.look === params['look'])?.label : undefined;
      const label = THEME_CLARIFICATION_OPTIONS.find((o) => o.preference === params['preference'])?.label ?? String(params['preference'] ?? '');
      const what = lookLabel ? `wygląd: ${lookLabel}${params['preference'] ? `; wariant: ${label}` : ''}` : label;
      return `CORE zmieni Twój motyw w całej rodzinie aplikacji na: ${what}. Tokeny zastosują się na żywo, preferencja zapisze się w Twoim profilu CORE. Odwracalne — Cofnij przywróci poprzedni motyw.`;
    }
    default:
      return `${cap.app.toUpperCase()}: ${cap.title}.`;
  }
}

export function buildPlan(steps: ParsedStep[]): IntentPlan {
  const planSteps: PlanStep[] = steps.map((s) => {
    const cap = getCapability(s.capability_id)!;
    return {
      capability_id: cap.id,
      app: cap.app,
      title: cap.title,
      level: cap.level,
      reversible: cap.reversible,
      availability: cap.availability,
      pending_note: cap.pendingNote ?? null,
      params: s.params,
      effect: effectLine(cap, s.params),
    };
  });
  const mandate = planSteps.reduce<MandateLevel>(
    (acc, s) => (LEVEL_ORDER[s.level] > LEVEL_ORDER[acc] ? s.level : acc),
    'read',
  );
  const pending = planSteps.find((s) => s.availability !== 'live');
  return {
    steps: planSteps,
    mandate_level: mandate,
    reversible: planSteps.every((s) => s.level === 'read' || s.reversible),
    blocked_reason: pending ? `capability_pending_deploy: ${pending.capability_id} — ${pending.pending_note ?? ''}` : null,
  };
}

// ---------------------------------------------------------------- storage

export interface IntentRow {
  id: string;
  organization_id: string;
  api_key_id: string;
  source: string;
  raw_text: string;
  parse_mode: string;
  status: string;
  plan_json: string | null;
  proof_json: string | null;
  undo_json: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  decided_at: string | null;
  executed_at: string | null;
}

export function intentDto(r: IntentRow): Record<string, unknown> {
  return {
    id: r.id,
    source: r.source,
    raw_text: r.raw_text,
    parse_mode: r.parse_mode,
    status: r.status,
    plan: r.plan_json ? (JSON.parse(r.plan_json) as IntentPlan) : null,
    proof: r.proof_json ? (JSON.parse(r.proof_json) as unknown) : null,
    undo: r.undo_json ? (JSON.parse(r.undo_json) as unknown) : null,
    error_code: r.error_code,
    created_at: r.created_at,
    decided_at: r.decided_at,
    executed_at: r.executed_at,
  };
}

async function loadIntent(db: D1Database, organizationId: string, id: string): Promise<IntentRow> {
  const row = await db
    .prepare('SELECT * FROM intent_requests WHERE organization_id = ? AND id = ?')
    .bind(organizationId, id)
    .first<IntentRow>();
  if (!row) throw new HttpError(404, 'intent_not_found', 'Intencja nie istnieje w Twojej organizacji.');
  return row;
}

export async function listIntents(
  db: D1Database,
  organizationId: string,
  status?: string,
  limit = 50,
): Promise<Record<string, unknown>[]> {
  const lim = Math.min(200, Math.max(1, Math.floor(limit) || 50));
  const { results } = status
    ? await db
        .prepare('SELECT * FROM intent_requests WHERE organization_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?')
        .bind(organizationId, status, lim)
        .all<IntentRow>()
    : await db
        .prepare('SELECT * FROM intent_requests WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?')
        .bind(organizationId, lim)
        .all<IntentRow>();
  return results.map(intentDto);
}

export async function getIntent(db: D1Database, organizationId: string, id: string): Promise<Record<string, unknown>> {
  return intentDto(await loadIntent(db, organizationId, id));
}

// ---------------------------------------------------------------- handlers

export interface StepProof {
  capability_id: string;
  app: IntentApp;
  ref_id: string | null;
  summary: string;
  data?: unknown;
  /** ARCYDZIEŁO 0.34: 'app_handler' = dowód wystawiła aplikacja
   * ekosystemu przez swój zarejestrowany kontrakt (dispatch). */
  via?: string;
  at: string;
}

// ---------------------------------------------------------------- app handler contracts (ARCYDZIEŁO 0.34)
/**
 * Kontrakty aplikacji ekosystemu. Do 0.34 zdolności aplikacyjne
 * były pending_deploy bez mechanizmu: executeStep nie umiał
 * wysłać kroku do aplikacji, więc 409 nie zależał od niczego po
 * stronie CORE. Teraz aplikacja rejestruje (admin API) endpoint
 * swojego kontraktu dla zdolności, a CORE:
 *  - traktuje zdolność jako efektywnie live dla organizacji,
 *    która ma zarejestrowany handler (plan się nie blokuje);
 *  - przy wykonaniu wysyła na endpoint podpisany HMAC-SHA256
 *    (APPLINK_SECRET, wzór src/applink.ts) dispatch JSON
 *    {v, intent_id, capability_id, app, organization_id, params,
 *    issued_at} z nagłówkiem x-core-signature: sha256=<hex>;
 *  - przyjmuje odpowiedź aplikacji {summary?, ref_id?, data?}
 *    jako dowód kroku — dowód wystawia aplikacja, nie CORE;
 *  - bez handlera zwraca uczciwe 409 intent_handler_not_registered
 *    (nigdy fikcyjnego wykonania), bez sekretu AppLink 503,
 *    przy błędzie aplikacji 502 intent_dispatch_failed.
 * Kontrakt v1 nie ma operacji Cofnij — undoIntent mówi to wprost.
 */
export interface IntentAppHandlerRow {
  id: string;
  org_id: string;
  app: string;
  capability_id: string;
  endpoint_url: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export function appHandlerDto(r: IntentAppHandlerRow): Record<string, unknown> {
  return {
    id: r.id,
    app: r.app,
    capability_id: r.capability_id,
    endpoint_url: r.endpoint_url,
    created_by: r.created_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export async function listAppHandlers(db: D1Database, organizationId: string): Promise<IntentAppHandlerRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM intent_app_handlers WHERE org_id = ? ORDER BY capability_id ASC')
    .bind(organizationId)
    .all<IntentAppHandlerRow>();
  return results;
}

export async function getAppHandler(
  db: D1Database,
  organizationId: string,
  capabilityId: string,
): Promise<IntentAppHandlerRow | null> {
  return db
    .prepare('SELECT * FROM intent_app_handlers WHERE org_id = ? AND capability_id = ?')
    .bind(organizationId, capabilityId)
    .first<IntentAppHandlerRow>();
}

/** Endpoint kontraktu: HTTPS wszędzie; HTTP tylko na pętli
 * zwrotnej (lokalny rozwój i testy) — żaden zewnętrzny ruch nie
 * idzie otwartym tekstem, a w URL nie wolno osadzać poświadczeń. */
export function validateHandlerEndpoint(raw: string): string {
  const url = (raw ?? '').trim();
  if (!url || url.length > 500) throw new HttpError(400, 'invalid_handler_endpoint', 'endpoint_url jest wymagany (maks. 500 znaków).');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, 'invalid_handler_endpoint', `endpoint_url nie jest poprawnym URL: ${url}`);
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'invalid_handler_endpoint', 'endpoint_url nie może zawierać poświadczeń — podpis HMAC jest jedynym poświadczeniem dispatcha.');
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new HttpError(400, 'invalid_handler_endpoint', 'endpoint_url musi być https (http dopuszczalny tylko na 127.0.0.1/localhost).');
  }
  return url;
}

export async function upsertAppHandler(
  db: D1Database,
  input: { organizationId: string; capabilityId: string; endpointUrl: string; actorKeyId: string | null },
): Promise<IntentAppHandlerRow> {
  const cap = getCapability(input.capabilityId);
  if (!cap) throw new HttpError(400, 'unknown_capability', `Zdolność ${input.capabilityId} nie istnieje w rejestrze.`);
  if (cap.app === 'core') {
    throw new HttpError(400, 'handler_not_for_core', `Zdolność ${cap.id} wykonuje samo CORE — handler aplikacji nie ma zastosowania.`);
  }
  const endpointUrl = validateHandlerEndpoint(input.endpointUrl);
  const now = nowIso();
  const existing = await getAppHandler(db, input.organizationId, cap.id);
  if (existing) {
    await db
      .prepare('UPDATE intent_app_handlers SET endpoint_url = ?, updated_at = ? WHERE id = ?')
      .bind(endpointUrl, now, existing.id)
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO intent_app_handlers (id, org_id, app, capability_id, endpoint_url, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(newId(), input.organizationId, cap.app, cap.id, endpointUrl, input.actorKeyId, now, now)
      .run();
  }
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'api_key',
    action: 'intent.handler_registered',
    entityType: 'intent_app_handler',
    entityId: cap.id,
    metadata: { app: cap.app, endpoint_url: endpointUrl },
  }).catch(() => undefined);
  return (await getAppHandler(db, input.organizationId, cap.id))!;
}

export async function deleteAppHandler(
  db: D1Database,
  input: { organizationId: string; capabilityId: string },
): Promise<boolean> {
  const existing = await getAppHandler(db, input.organizationId, input.capabilityId);
  if (!existing) return false;
  await db.prepare('DELETE FROM intent_app_handlers WHERE id = ?').bind(existing.id).run();
  await appendAudit(db, {
    organizationId: input.organizationId,
    actorType: 'api_key',
    action: 'intent.handler_removed',
    entityType: 'intent_app_handler',
    entityId: input.capabilityId,
    metadata: { app: existing.app, endpoint_url: existing.endpoint_url },
  }).catch(() => undefined);
  return true;
}

/** Efektywna dostępność planu: krok pending_deploy z
 * zarejestrowanym handlerem staje się live (via_handler), a
 * blocked_reason znika, gdy żaden krok nie zostaje zablokowany.
 * Blokada bez handlera nazywa brakującą rejestrację wprost. */
export async function resolvePlanHandlers(db: D1Database, organizationId: string, plan: IntentPlan): Promise<IntentPlan> {
  const pendingSteps = plan.steps.filter((s) => s.availability !== 'live');
  if (pendingSteps.length === 0) return plan;
  const handlers = await listAppHandlers(db, organizationId);
  const byCapability = new Map(handlers.map((h) => [h.capability_id, h]));
  const steps = plan.steps.map((s) => {
    if (s.availability === 'live') return s;
    const handler = byCapability.get(s.capability_id);
    if (!handler) return s;
    return { ...s, availability: 'live' as CapabilityAvailability, pending_note: null, via_handler: true };
  });
  const blocked = steps.find((s) => s.availability !== 'live');
  return {
    ...plan,
    steps,
    blocked_reason: blocked
      ? `capability_pending_deploy: ${blocked.capability_id} — aplikacja ${blocked.app.toUpperCase()} nie zarejestrowała w CORE handlera tej zdolności (kontrakt aplikacji, admin API CORE), więc kroku nie ma jak wykonać.`
      : null,
  };
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function dispatchAppStep(ctx: HandlerCtx, step: PlanStep): Promise<StepProof> {
  const { env, key } = ctx;
  const db = env.DB;
  const at = nowIso();
  const cap = getCapability(step.capability_id);
  const handler = await getAppHandler(db, key.organizationId, step.capability_id);
  if (!handler) {
    throw new HttpError(
      409,
      'intent_handler_not_registered',
      `Zdolność ${step.capability_id}: aplikacja ${step.app.toUpperCase()} nie zarejestrowała w CORE handlera tej zdolności (kontrakt aplikacji, admin API CORE) — kroku nie ma jak wykonać i CORE nie udaje wykonania.`,
    );
  }
  const secret = (env as { APPLINK_SECRET?: string }).APPLINK_SECRET;
  if (!secret) {
    throw new HttpError(
      503,
      'applink_unconfigured',
      'Dispatch do aplikacji wymaga podpisu HMAC wspólnym sekretem ekosystemu (APPLINK_SECRET), którego ten Worker nie ma — podpisany ruch między aplikacjami jest wyłączony.',
    );
  }
  const payload = JSON.stringify({
    v: 1,
    intent_id: ctx.intentId,
    capability_id: step.capability_id,
    app: step.app,
    organization_id: key.organizationId,
    params: step.params,
    issued_at: at,
  });
  const signature = await hmacSha256Hex(secret, payload);
  // The connection itself goes through the egress fortress
  // (callIntentHandler in egress.ts): the endpoint is re-loaded from
  // the registered row, audited before connecting, SSRF-guarded and
  // circuit-broken — intent.ts never fetches directly (CF-8 scan).
  let result: { httpStatus: number; text: string };
  try {
    result = await callIntentHandler(
      env,
      {
        organizationId: key.organizationId,
        actorType: 'api_key',
        actorId: key.keyId,
        applicationId: key.applicationId,
        purpose: 'intent_app_dispatch',
      },
      {
        organizationId: key.organizationId,
        capabilityId: step.capability_id,
        bodyText: payload,
        headers: {
          'x-core-signature': `sha256=${signature}`,
          'x-core-capability': step.capability_id,
          'x-core-intent': ctx.intentId,
        },
      },
    );
  } catch (e) {
    throw new HttpError(502, 'intent_dispatch_failed', `Dispatch do ${step.app.toUpperCase()} (${handler.endpoint_url}) nie doszedł: ${e instanceof Error ? e.message : String(e)}`);
  }
  const raw = result.text.slice(0, 20_000);
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    body = {};
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'system',
    action: 'intent.app_dispatch',
    entityType: 'intent_request',
    entityId: ctx.intentId,
    metadata: { capability_id: step.capability_id, app: step.app, endpoint_url: handler.endpoint_url, http_status: result.httpStatus },
  }).catch(() => undefined);
  if (result.httpStatus < 200 || result.httpStatus >= 300) {
    const appError = typeof body['error'] === 'string' ? body['error'] : raw.slice(0, 200);
    throw new HttpError(502, 'intent_dispatch_failed', `Aplikacja ${step.app.toUpperCase()} odrzuciła dispatch (HTTP ${result.httpStatus})${appError ? `: ${appError}` : ''}.`);
  }
  return {
    capability_id: step.capability_id,
    app: step.app,
    ref_id: typeof body['ref_id'] === 'string' ? body['ref_id'] : null,
    summary:
      typeof body['summary'] === 'string' && body['summary']
        ? body['summary']
        : `${cap?.title ?? step.capability_id} — aplikacja ${step.app.toUpperCase()} potwierdziła wykonanie kroku (HTTP ${result.httpStatus}).`,
    data: body['data'] ?? body,
    via: 'app_handler',
    at,
  };
}

interface HandlerCtx {
  env: Env;
  key: ApiKeyContext;
  app: BrainApplicationRow;
  intentId: string;
  waitUntil?: (p: Promise<unknown>) => void;
}

async function executeStep(ctx: HandlerCtx, step: PlanStep): Promise<StepProof> {
  const { env, key } = ctx;
  const db = env.DB;
  const at = nowIso();
  switch (step.capability_id) {
    case 'core.status': {
      const tasks = await db
        .prepare('SELECT COUNT(*) AS n FROM brain_tasks WHERE organization_id = ?')
        .bind(key.organizationId)
        .first<{ n: number }>();
      const memories = await db
        .prepare("SELECT COUNT(*) AS n FROM brain_memories WHERE organization_id = ? AND status = 'active'")
        .bind(key.organizationId)
        .first<{ n: number }>();
      const pending = await listPendingApprovals(db, key.organizationId);
      const providers = chatProviderStatus(env);
      return {
        capability_id: step.capability_id,
        app: 'core',
        ref_id: null,
        summary: `CORE ${env.APP_VERSION ?? ''}: zadań Brain ${tasks?.n ?? 0}, aktywnych wpisów pamięci ${memories?.n ?? 0}, oczekujących zatwierdzeń ${pending.length}.`,
        data: { version: env.APP_VERSION ?? null, brain_tasks: tasks?.n ?? 0, active_memories: memories?.n ?? 0, pending_approvals: pending.length, chat_providers: providers },
        at,
      };
    }
    case 'core.approvals.list': {
      const items = await listPendingApprovals(db, key.organizationId);
      return {
        capability_id: step.capability_id,
        app: 'core',
        ref_id: null,
        summary: items.length === 0 ? 'Nic nie czeka na Twoją decyzję.' : `${items.length} spraw czeka na Twoją decyzję.`,
        data: { items },
        at,
      };
    }
    case 'core.memory.list': {
      const rows = await listMemory(db, key.organizationId, { limit: 20 });
      return {
        capability_id: step.capability_id,
        app: 'core',
        ref_id: null,
        summary: `Pamięć CORE: ${rows.length} ostatnich wpisów.`,
        data: { items: rows.map(memoryDto) },
        at,
      };
    }
    case 'core.memory.propose': {
      const row = await proposeMemory(env, key, ctx.app, {
        kind: 'fact',
        subject_key: typeof step.params['subject'] === 'string' && step.params['subject'] ? String(step.params['subject']) : 'intent-note',
        content: String(step.params['content'] ?? ''),
        source_kind: 'explicit_statement',
        source_ref: `intent:${ctx.intentId}`,
      });
      return {
        capability_id: step.capability_id,
        app: 'core',
        ref_id: row.id,
        summary: `Zapisano wpis pamięci ${row.id} (status: ${row.status}).`,
        data: memoryDto(row),
        at,
      };
    }
    case 'core.mission.create': {
      const result = await createBrainTask(
        env,
        key,
        ctx.app,
        {
          template_key: typeof step.params['template'] === 'string' && step.params['template'] ? String(step.params['template']) : 'market-scan',
          goal: String(step.params['goal'] ?? ''),
          title: `Intencja: ${String(step.params['goal'] ?? '').slice(0, 80)}`,
          input: { source: 'intent_language', intent_id: ctx.intentId },
        },
        `intent-${ctx.intentId}`,
        ctx.waitUntil,
      );
      const taskId = String((result.dto as Record<string, unknown>)['id'] ?? '');
      return {
        capability_id: step.capability_id,
        app: 'core',
        ref_id: taskId || null,
        summary: `Utworzono zadanie Brain ${taskId} (misja w kolejce wykonawcy).`,
        data: result.dto,
        at,
      };
    }
    case 'core.forecast.accuracy': {
      const accuracy = await forecastAccuracy(db, key.organizationId);
      return {
        capability_id: step.capability_id,
        app: 'core',
        ref_id: null,
        summary: 'Trafność prognoz Brain dla Twojej organizacji (rozliczone prognozy i błąd Briera).',
        data: accuracy,
        at,
      };
    }
    case 'core.theme.change': {
      const { prefs: current } = await loadThemePrefs(db, key.organizationId, key.keyId);
      const look = step.params['look'] ? (String(step.params['look']) as ThemeLook) : null;
      const preference = step.params['preference'] ? (String(step.params['preference']) as ThemeVariant) : null;
      // Zmiana samego wyglądu zachowuje wariant i profile użytkownika;
      // zmiana samego wariantu zachowuje zapisany wygląd (§13.8 pkt 3:
      // wdrożenie i zmiany cząstkowe nigdy nie przestawiają wyboru).
      const next = preference ? prefsForVariant(preference) : { ...current };
      next.look = look ?? current.look;
      const { before, after } = await applyThemePrefs(db, key, next, 'intent');
      const lookLabel = THEME_LOOKS.find((o) => o.look === after.look)?.label ?? after.look;
      const label = preference
        ? (THEME_CLARIFICATION_OPTIONS.find((o) => o.preference === preference)?.label ?? preference)
        : `wariant bez zmian (${before.variant})`;
      return {
        capability_id: step.capability_id,
        app: 'core',
        ref_id: key.keyId,
        summary: `Motyw zmieniony: wygląd — ${lookLabel}; ${label}. Poprzedni: wygląd ${before.look}, wariant ${before.variant} — Cofnij go przywróci.`,
        data: { before, after },
        at,
      };
    }
    default:
      // ARCYDZIEŁO 0.34: zdolności aplikacyjne nie mają już
      // martwego 409 — krok idzie podpisaną dyspozycją do
      // handlera zarejestrowanego przez aplikację, a 409 wraca
      // tylko z nazwaną przyczyną (brak rejestracji handlera).
      return dispatchAppStep(ctx, step);
  }
}

async function executePlan(
  ctx: HandlerCtx,
  row: IntentRow,
  plan: IntentPlan,
): Promise<{ proof: { steps: StepProof[] }; status: 'executed' }> {
  const proofs: StepProof[] = [];
  for (const step of plan.steps) {
    proofs.push(await executeStep(ctx, step));
  }
  return { proof: { steps: proofs }, status: 'executed' };
}

// ---------------------------------------------------------------- engine API

export interface SubmitIntentInput {
  text: string;
  source?: 'text' | 'voice';
  /** Odpowiedź na pytanie doprecyzowujące: wybrana zdolność z opcji. */
  resolveCapabilityId?: string;
}

export async function submitIntent(
  env: Env,
  key: ApiKeyContext,
  input: SubmitIntentInput,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ status: number; dto: Record<string, unknown> }> {
  const db = env.DB;
  const text = (input.text ?? '').trim();
  if (!text || text.length > 2000) {
    throw new HttpError(400, 'invalid_intent_text', 'Intencja musi mieć od 1 do 2000 znaków.');
  }
  const id = newId();
  const now = nowIso();
  const source = input.source === 'voice' ? 'voice' : 'text';

  let outcome: ParseOutcome;
  let parseMode: 'rules' | 'model' | 'rules+model' = 'rules';
  if (input.resolveCapabilityId) {
    const cap = getCapability(input.resolveCapabilityId);
    if (!cap) throw new HttpError(400, 'unknown_capability', `Zdolność ${input.resolveCapabilityId} nie istnieje w rejestrze.`);
    const rule = RULES.find((r) => r.capabilityId === cap.id);
    const params = rule?.extract ? rule.extract(text) : {};
    if (!validateParams(cap, params)) {
      throw new HttpError(400, 'intent_params_missing', `Zdolność ${cap.id} wymaga parametrów, których nie da się wyciągnąć ze zdania — doprecyzuj zdanie.`);
    }
    outcome = { kind: 'steps', steps: [{ capability_id: cap.id, params, score: 10 }], parseMode: 'rules' };
  } else {
    outcome = parseByRules(text);
    if (outcome.kind !== 'steps') {
      const modelSteps = await parseByModel(env, key.organizationId, id, text);
      if (modelSteps && modelSteps.length > 0) {
        outcome = { kind: 'steps', steps: modelSteps, parseMode: 'rules+model' };
        parseMode = 'rules+model';
      }
    } else {
      parseMode = outcome.parseMode;
    }
  }

  const modelStatus = modelParseStatus(env);

  if (outcome.kind === 'ambiguous') {
    const plan: IntentPlan = {
      steps: [],
      mandate_level: 'read',
      reversible: true,
      blocked_reason: null,
      options: outcome.options,
    };
    await db
      .prepare(
        `INSERT INTO intent_requests (id, organization_id, api_key_id, source, raw_text, parse_mode, status, plan_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ambiguous', ?, ?, ?)`,
      )
      .bind(id, key.organizationId, key.keyId, source, text, parseMode, JSON.stringify(plan), now, now)
      .run();
    await appendAudit(db, {
      organizationId: key.organizationId,
      actorType: 'api_key',
      action: 'intent.ambiguous',
      entityType: 'intent_request',
      entityId: id,
      metadata: { options: outcome.options.map((o) => o.capability_id), parse_mode: parseMode },
    });
    const row = await loadIntent(db, key.organizationId, id);
    return {
      status: 200,
      dto: {
        ...intentDto(row),
        question: 'Którą czynność masz na myśli?',
        model_parse: modelStatus,
        input_channel: source === 'voice' ? 'voice_transcript' : 'text',
      },
    };
  }

  if (outcome.kind === 'unrecognized') {
    await db
      .prepare(
        `INSERT INTO intent_requests (id, organization_id, api_key_id, source, raw_text, parse_mode, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unrecognized', ?, ?)`,
      )
      .bind(id, key.organizationId, key.keyId, source, text, parseMode, now, now)
      .run();
    await appendAudit(db, {
      organizationId: key.organizationId,
      actorType: 'api_key',
      action: 'intent.unrecognized',
      entityType: 'intent_request',
      entityId: id,
      metadata: { parse_mode: parseMode, model_parse_status: modelStatus.status },
    });
    const row = await loadIntent(db, key.organizationId, id);
    return {
      status: 200,
      dto: {
        ...intentDto(row),
        message:
          modelStatus.status === 'ready'
            ? 'Nie rozpoznałem tej intencji ani regułami, ani modelem. Wybierz zdolność z rejestru albo przeformułuj zdanie.'
            : 'Nie rozpoznałem tej intencji regułami, a żaden model nie jest skonfigurowany na tym Workerze (tryb regułowy). Wybierz zdolność z rejestru albo przeformułuj zdanie.',
        known_examples: CAPABILITIES.filter((c) => c.availability === 'live').flatMap((c) => c.examples),
        model_parse: modelStatus,
        input_channel: source === 'voice' ? 'voice_transcript' : 'text',
      },
    };
  }

  // UI-UNIF (D2): zmiana motywu bez kierunku nie jest błędem — CORE
  // podpytuje właściciela, co mu się nie podoba i co woli. Odpowiedź
  // wraca jako nowe zdanie z kierunkiem (opcje niosą gotowe zdania).
  const themeStep = outcome.steps.find((s) => s.capability_id === 'core.theme.change');
  if (themeStep && !themeStep.params['preference'] && !themeStep.params['look']) {
    const plan: IntentPlan = {
      steps: [],
      mandate_level: 'read',
      reversible: true,
      blocked_reason: null,
      options: THEME_CLARIFICATION_OPTIONS.map((o) => ({
        capability_id: 'core.theme.change',
        title: o.label,
        app: 'core',
        sentence: o.sentence,
      })),
    };
    await db
      .prepare(
        `INSERT INTO intent_requests (id, organization_id, api_key_id, source, raw_text, parse_mode, status, plan_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ambiguous', ?, ?, ?)`,
      )
      .bind(id, key.organizationId, key.keyId, source, text, parseMode, JSON.stringify(plan), now, now)
      .run();
    await appendAudit(db, {
      organizationId: key.organizationId,
      actorType: 'api_key',
      action: 'intent.theme_clarification',
      entityType: 'intent_request',
      entityId: id,
      metadata: { parse_mode: parseMode },
    });
    const row = await loadIntent(db, key.organizationId, id);
    return {
      status: 200,
      dto: {
        ...intentDto(row),
        question: 'Jasne — zmienię motyw. Co Ci się w obecnym nie podoba i co wolisz? Wybierz kierunek albo dopisz własnymi słowami do zdania.',
        model_parse: modelStatus,
        input_channel: source === 'voice' ? 'voice_transcript' : 'text',
      },
    };
  }

  const plan = await resolvePlanHandlers(db, key.organizationId, buildPlan(outcome.steps));
  const allRead = plan.mandate_level === 'read';
  const initialStatus = allRead && !plan.blocked_reason ? 'executed' : 'awaiting_approval';
  await db
    .prepare(
      `INSERT INTO intent_requests (id, organization_id, api_key_id, source, raw_text, parse_mode, status, plan_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, key.organizationId, key.keyId, source, text, parseMode, initialStatus, JSON.stringify(plan), now, now)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: allRead && !plan.blocked_reason ? 'intent.executed' : 'intent.planned',
    entityType: 'intent_request',
    entityId: id,
    metadata: { steps: plan.steps.map((s) => s.capability_id), mandate_level: plan.mandate_level, parse_mode: parseMode },
  });

  let row = await loadIntent(db, key.organizationId, id);
  if (initialStatus === 'executed') {
    const app = await ensureApplication(db, key);
    try {
      const { proof } = await executePlan({ env, key, app, intentId: id, waitUntil }, row, plan);
      const doneAt = nowIso();
      await db
        .prepare('UPDATE intent_requests SET proof_json = ?, executed_at = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(proof), doneAt, doneAt, id)
        .run();
    } catch (e) {
      const code = e instanceof HttpError ? e.code : 'intent_execution_failed';
      await db
        .prepare('UPDATE intent_requests SET status = ?, error_code = ?, updated_at = ? WHERE id = ?')
        .bind('failed', code, nowIso(), id)
        .run();
      await appendAudit(db, {
        organizationId: key.organizationId,
        actorType: 'api_key',
        action: 'intent.failed',
        entityType: 'intent_request',
        entityId: id,
        metadata: { error_code: code },
      });
      row = await loadIntent(db, key.organizationId, id);
      return { status: 200, dto: { ...intentDto(row), model_parse: modelStatus, input_channel: source === 'voice' ? 'voice_transcript' : 'text' } };
    }
    row = await loadIntent(db, key.organizationId, id);
  }
  return {
    status: 201,
    dto: { ...intentDto(row), model_parse: modelStatus, input_channel: source === 'voice' ? 'voice_transcript' : 'text' },
  };
}

export async function approveIntent(
  env: Env,
  key: ApiKeyContext,
  id: string,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<Record<string, unknown>> {
  const db = env.DB;
  const row = await loadIntent(db, key.organizationId, id);
  if (row.status !== 'awaiting_approval') {
    throw new HttpError(409, 'intent_not_awaiting_approval', `Intencja ma status ${row.status} — zatwierdzić można tylko plan oczekujący.`);
  }
  let plan = JSON.parse(row.plan_json ?? '{"steps":[]}') as IntentPlan;
  if (plan.blocked_reason) {
    // ARCYDZIEŁO 0.34: handler mógł zostać zarejestrowany PO
    // utworzeniu planu — przelicz blokady na żywo, zanim odmówisz.
    const resolved = await resolvePlanHandlers(db, key.organizationId, plan);
    if (resolved.blocked_reason !== plan.blocked_reason || JSON.stringify(resolved.steps) !== JSON.stringify(plan.steps)) {
      plan = resolved;
      await db
        .prepare('UPDATE intent_requests SET plan_json = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(plan), nowIso(), id)
        .run();
    }
  }
  if (plan.blocked_reason) {
    throw new HttpError(409, 'capability_pending_deploy', plan.blocked_reason);
  }
  const app = await ensureApplication(db, key);
  const decidedAt = nowIso();
  try {
    const { proof } = await executePlan({ env, key, app, intentId: id, waitUntil }, row, plan);
    await db
      .prepare('UPDATE intent_requests SET status = ?, proof_json = ?, decided_at = ?, executed_at = ?, updated_at = ? WHERE id = ?')
      .bind('executed', JSON.stringify(proof), decidedAt, decidedAt, decidedAt, id)
      .run();
  } catch (e) {
    const code = e instanceof HttpError ? e.code : 'intent_execution_failed';
    await db
      .prepare('UPDATE intent_requests SET status = ?, error_code = ?, decided_at = ?, updated_at = ? WHERE id = ?')
      .bind('failed', code, decidedAt, decidedAt, id)
      .run();
    await appendAudit(db, {
      organizationId: key.organizationId,
      actorType: 'api_key',
      action: 'intent.failed',
      entityType: 'intent_request',
      entityId: id,
      metadata: { error_code: code },
    });
    throw e instanceof HttpError ? e : new HttpError(500, 'intent_execution_failed', 'Wykonanie intencji nie powiodło się.');
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'intent.approved_executed',
    entityType: 'intent_request',
    entityId: id,
    metadata: { steps: plan.steps.map((s) => s.capability_id) },
  });
  return intentDto(await loadIntent(db, key.organizationId, id));
}

export async function rejectIntent(env: Env, key: ApiKeyContext, id: string): Promise<Record<string, unknown>> {
  const db = env.DB;
  const row = await loadIntent(db, key.organizationId, id);
  if (row.status !== 'awaiting_approval' && row.status !== 'ambiguous') {
    throw new HttpError(409, 'intent_not_rejectable', `Intencji o statusie ${row.status} nie można odrzucić.`);
  }
  const at = nowIso();
  await db
    .prepare('UPDATE intent_requests SET status = ?, decided_at = ?, updated_at = ? WHERE id = ?')
    .bind('rejected', at, at, id)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'intent.rejected',
    entityType: 'intent_request',
    entityId: id,
    metadata: {},
  });
  return intentDto(await loadIntent(db, key.organizationId, id));
}

export async function undoIntent(env: Env, key: ApiKeyContext, id: string): Promise<Record<string, unknown>> {
  const db = env.DB;
  const row = await loadIntent(db, key.organizationId, id);
  if (row.status !== 'executed') {
    throw new HttpError(409, 'intent_not_executed', `Cofnąć można tylko wykonaną intencję (status: ${row.status}).`);
  }
  const plan = JSON.parse(row.plan_json ?? '{"steps":[]}') as IntentPlan;
  if (!plan.reversible) {
    throw new HttpError(409, 'intent_not_reversible', 'Ta intencja zawiera kroki nieodwracalne — Cofnij nie przysługuje i plan mówił to przed wykonaniem.');
  }
  const proof = JSON.parse(row.proof_json ?? '{"steps":[]}') as { steps: StepProof[] };
  const undoSteps: { capability_id: string; result: string; note?: string }[] = [];
  for (const stepProof of proof.steps) {
    if (stepProof.capability_id === 'core.memory.propose' && stepProof.ref_id) {
      await db
        .prepare("UPDATE brain_memories SET status = 'superseded', updated_at = ? WHERE id = ? AND organization_id = ?")
        .bind(nowIso(), stepProof.ref_id, key.organizationId)
        .run();
      undoSteps.push({ capability_id: stepProof.capability_id, result: 'memory_superseded' });
    } else if (stepProof.capability_id === 'core.mission.create' && stepProof.ref_id) {
      const task = await db
        .prepare('SELECT id, mission_id, status, finished_at FROM brain_tasks WHERE id = ? AND organization_id = ?')
        .bind(stepProof.ref_id, key.organizationId)
        .first<{ id: string; mission_id: string | null; status: string; finished_at: string | null }>();
      if (!task) {
        undoSteps.push({ capability_id: stepProof.capability_id, result: 'task_not_found' });
      } else if (task.finished_at || task.status === 'done' || task.status === 'failed') {
        undoSteps.push({
          capability_id: stepProof.capability_id,
          result: 'too_late',
          note: 'Misja już się zakończyła albo wystartowała — anulowanie nie jest możliwe; wynik misji pozostaje w rejestrze.',
        });
      } else {
        await db
          .prepare("UPDATE brain_tasks SET status = 'cancelled', error_code = 'intent_undone', updated_at = ? WHERE id = ?")
          .bind(nowIso(), task.id)
          .run();
        let missionNote: string | undefined;
        if (task.mission_id) {
          const mission = await db
            .prepare('SELECT status FROM missions WHERE id = ? AND organization_id = ?')
            .bind(task.mission_id, key.organizationId)
            .first<{ status: string }>();
          if (mission && mission.status === 'queued') {
            await rejectPlannedMission(env, task.mission_id).catch(() => undefined);
            missionNote = 'Misja w kolejce została odrzucona przez silnik misji.';
          } else {
            missionNote = `Misja ma status ${mission?.status ?? 'nieznany'} — zadanie Brain oznaczono jako anulowane.`;
          }
        }
        undoSteps.push({ capability_id: stepProof.capability_id, result: 'task_cancelled', note: missionNote });
      }
    } else if (stepProof.capability_id === 'core.theme.change') {
      const reverted = await revertThemePrefs(db, key);
      if (reverted) {
        undoSteps.push({
          capability_id: stepProof.capability_id,
          result: 'theme_reverted',
          note: `Przywrócono poprzedni motyw (wygląd: ${reverted.restored.look}, wariant: ${reverted.restored.variant}).`,
        });
      } else {
        undoSteps.push({ capability_id: stepProof.capability_id, result: 'nothing_to_undo', note: 'Brak zapisanego poprzedniego motywu do przywrócenia.' });
      }
    } else if (stepProof.via === 'app_handler') {
      undoSteps.push({
        capability_id: stepProof.capability_id,
        result: 'app_undo_not_supported',
        note: 'Krok wykonała aplikacja ekosystemu przez swój kontrakt (v1), który nie ma operacji cofania — skutek zostaje po stronie aplikacji, a CORE nie udaje wycofania, którego nie było.',
      });
    } else {
      undoSteps.push({ capability_id: stepProof.capability_id, result: 'nothing_to_undo', note: 'Krok był odczytem albo nie zostawił rekordu do cofnięcia.' });
    }
  }
  const at = nowIso();
  const undo = { steps: undoSteps, at };
  await db
    .prepare('UPDATE intent_requests SET status = ?, undo_json = ?, updated_at = ? WHERE id = ?')
    .bind('undone', JSON.stringify(undo), at, id)
    .run();
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'intent.undone',
    entityType: 'intent_request',
    entityId: id,
    metadata: { steps: undoSteps.map((s) => `${s.capability_id}:${s.result}`) },
  });
  return intentDto(await loadIntent(db, key.organizationId, id));
}

export async function correctIntent(
  env: Env,
  key: ApiKeyContext,
  id: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const db = env.DB;
  const row = await loadIntent(db, key.organizationId, id);
  const correctCapability = typeof body['correct_capability_id'] === 'string' ? String(body['correct_capability_id']) : null;
  if (correctCapability && !getCapability(correctCapability)) {
    throw new HttpError(400, 'unknown_capability', `Zdolność ${correctCapability} nie istnieje w rejestrze.`);
  }
  const plan = row.plan_json ? (JSON.parse(row.plan_json) as IntentPlan) : null;
  const app = await ensureApplication(db, key);
  const memory = await proposeMemory(env, key, app, {
    kind: 'failure_memory',
    subject_key: 'intent-language',
    content: {
      intent_id: id,
      raw_text: row.raw_text,
      parsed_capabilities: plan ? plan.steps.map((s) => s.capability_id) : [],
      intent_status: row.status,
      correct_capability_id: correctCapability,
      note: typeof body['note'] === 'string' ? String(body['note']) : null,
      parse_mode: row.parse_mode,
    },
    source_kind: 'application_event',
    source_ref: `intent:${id}`,
  });
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'intent.corrected',
    entityType: 'intent_request',
    entityId: id,
    metadata: { failure_memory_id: memory.id, correct_capability_id: correctCapability },
  });
  return {
    intent_id: id,
    failure_memory: memoryDto(memory),
    note: 'Korekta zapisana jako propozycja Failure Memory — aktywacja przez cykl nauki CORE, jak cała pamięć Brain.',
  };
}
