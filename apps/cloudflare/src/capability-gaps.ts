import { newId, nowIso } from './db.js';
import { sha256Hex } from './util.js';

/**
 * SKOK 1 rundy 2 programu „DUMA" (2026-12-22) — REJESTR BRAKÓW
 * (migracja 0041, tabela capability_gaps).
 *
 * Hipoteza: najcenniejsze dane produktu to momenty „nie umiem".
 * Przed tym modułem znikały bez śladu. Teraz trzy zdarzenia
 * zasilają rejestr braków PROPOZYCJAMI nowych zdolności:
 *
 *   1. 'missing_tool' — tura czatu poprosiła o narzędzie,
 *      którego nie zna ani rejestr narzędzi (E1), ani żadna
 *      integracja organizacji (hook: executeCoreToolCall
 *      w src/core.ts, gałąź not_registered);
 *   2. 'scope_rejection' — bramka rejestru odrzuciła wywołanie
 *      z powodu missing_scope (hook: dispatchToolCall
 *      w src/tool-registry.ts — to samo zdarzenie, które pisze
 *      wiersz w tool_rejections; rejestr braków jest jego
 *      drugim, konstruktywnym końcem: odrzucenie mówi nie tylko
 *      „nie wolno", ale „ta zdolność jest chciana i nieosiągalna
 *      dla tego wywołującego");
 *   3. 'detector_missed' — scenariusz rozliczony 'occurred'
 *      przy signal_hits = 0 (hook: settleScenario
 *      w src/scenarios.ts): detektor nie zobaczył zdarzenia,
 *      które nastąpiło — propozycja dotyczy zdolności wykrywania
 *      dla obszaru scenariusza, nie konkretnego tytułu.
 *
 * KSZTAŁT, NIE TREŚĆ (reguła prywatności modułu): propozycja
 * niesie wyłącznie kształt żądania — nazwy kluczy argumentów
 * i typy wartości (shapeFromArgs) — oraz kontrakt wejścia/
 * wyjścia WYPROWADZONY z tego kształtu (proposeInputSchema).
 * Żadna wartość argumentu, treść rozmowy, tytuł scenariusza
 * ani termin sygnału nie wchodzi do rejestru: example_shape_json
 * jest tym samym opisem kształtu. Dzięki temu odczyt rejestru
 * (GET /v1/core/capability-gaps, scope core:read) nie jest
 * kanałem wycieku danych użytkownika.
 *
 * DEDUP PO FINGERPRINCIE: fingerprint = SHA-256 kanonicznego
 * JSON {source, proposed_name, shape}. Powtórka tego samego
 * braku UPSERTUJE ten sam wiersz: occurrences + 1, last_seen_at
 * = teraz — licznik częstości jest sednem wartości rejestru
 * (roadmapa sortowana prawdziwym użyciem, nie przeczuwaniem).
 *
 * Rejestr niczego sam nie wdraża i niczego nie wykonuje:
 * status 'proposed' czeka na decyzję właściciela w rozmowie
 * („wdrażaj brak nr 3"), a wdrożenie to wpis w rejestrze
 * narzędzi E1 + handler — dokładnie mechanizm z migracji 0040.
 */

export type CapabilityGapSource = 'missing_tool' | 'scope_rejection' | 'detector_missed';

export interface CapabilityGapRow {
  id: string;
  organization_id: string;
  fingerprint: string;
  source: CapabilityGapSource;
  proposed_name: string;
  proposed_input_schema_json: string;
  proposed_output_schema_json: string;
  example_shape_json: string;
  occurrences: number;
  status: 'proposed' | 'accepted' | 'dismissed';
  actor_id: string | null;
  session_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
  created_at: string;
  updated_at: string;
}

/** Tag typu wartości BEZ wartości: jedyna postać, w jakiej
 * argument żądania może wejść do rejestru braków. Obiekty są
 * rozwijane do głębokości 2 (nazwy kluczy + tagi), głębiej tylko
 * tag 'object' — kształt ma wystarczyć do zaprojektowania
 * kontraktu, nie do odtworzenia żądania. */
export function shapeValue(value: unknown, depth = 0): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'array<empty>';
    const inner = shapeValue(value[0], depth + 1);
    return `array<${typeof inner === 'string' ? inner : 'object'}>`;
  }
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object': {
      if (depth >= 2) return 'object';
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        out[key] = shapeValue((value as Record<string, unknown>)[key], depth + 1);
      }
      return out;
    }
    default:
      return 'unknown';
  }
}

/** Kształt argumentów wywołania: {klucz: tag typu} po kluczach
 * posortowanych (kanoniczność = stabilny fingerprint). */
export function shapeFromArgs(args: Record<string, unknown>): Record<string, unknown> {
  const shape: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    shape[key] = shapeValue(args[key]);
  }
  return shape;
}

function schemaForShapeValue(shape: unknown): Record<string, unknown> {
  if (typeof shape === 'string') {
    if (shape === 'string') return { type: 'string' };
    if (shape === 'number') return { type: 'number' };
    if (shape === 'boolean') return { type: 'boolean' };
    if (shape === 'null') return { type: 'null' };
    if (shape.startsWith('array<')) {
      const inner = shape.slice('array<'.length, -1);
      if (inner === 'empty') return { type: 'array', items: {} };
      return { type: 'array', items: schemaForShapeValue(inner) };
    }
    return { type: 'object' };
  }
  if (shape && typeof shape === 'object') {
    const properties: Record<string, unknown> = {};
    for (const key of Object.keys(shape as Record<string, unknown>).sort()) {
      properties[key] = schemaForShapeValue((shape as Record<string, unknown>)[key]);
    }
    return { type: 'object', properties, additionalProperties: false };
  }
  return {};
}

/** Proponowany kontrakt WEJŚCIA wyprowadzony z kształtu:
 * każdy zaobserwowany klucz staje się polem schematu o typie
 * zgodnym z zaobserwowanym tagiem; wszystkie zaobserwowane
 * klucze są wymagane (żądanie, które ich nie niosło, byłoby
 * innym kształtem i innym wierszem rejestru). To jest PROPOZYCJA
 * do decyzji właściciela, nie kontrakt wykonawczy. */
export function proposeInputSchema(shape: Record<string, unknown>): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const key of Object.keys(shape).sort()) {
    properties[key] = schemaForShapeValue(shape[key]);
  }
  return {
    type: 'object',
    properties,
    required: Object.keys(shape).sort(),
    additionalProperties: false,
  };
}

/** Proponowany kontrakt WYJŚCIA v1 rejestru braków: kształt
 * żądania nie mówi nic o odpowiedzi przyszłego narzędzia, więc
 * propozycja jest uczciwie ogólna — status wykonania + wynik
 * jako obiekt; doprecyzowanie należy do wdrożenia po decyzji
 * właściciela. */
export const PROPOSED_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'Czy przyszłe narzędzie wykonało żądanie' },
    result: { type: 'object', description: 'Wynik narzędzia — kształt do doprecyzowania przy wdrożeniu braku' },
  },
  required: ['ok'],
  additionalProperties: false,
};

/** Kanoniczny JSON (klucze posortowane rekurencyjnie) — ta sama
 * postać tego samego kształtu zawsze daje ten sam fingerprint. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

/** Fingerprint braku: hash źródła, proponowanej nazwy i kształtu.
 * Ta sama zdolność proszona tym samym kształtem = ten sam
 * fingerprint = ten sam wiersz (licznik rośnie). Inny kształt
 * albo inne źródło = osobna propozycja. */
export async function capabilityGapFingerprint(input: {
  source: CapabilityGapSource;
  proposedName: string;
  shape: Record<string, unknown>;
}): Promise<string> {
  return sha256Hex(canonicalJson({ source: input.source, proposed_name: input.proposedName, shape: input.shape }));
}

export interface CapabilityGapEvent {
  organizationId: string;
  source: CapabilityGapSource;
  proposedName: string;
  /** Kształt żądania (shapeFromArgs albo równoważny opis dla
   * zdarzeń bez argumentów wywołania, np. detector_missed). */
  shape: Record<string, unknown>;
  /** Kontrakt wejścia, gdy zdarzenie go zna wprost (np. wpis
   * rejestru przy odrzuceniu scope). Brak = wyprowadź z kształtu. */
  proposedInputSchema?: Record<string, unknown>;
  proposedOutputSchema?: Record<string, unknown>;
  actorId?: string | null;
  sessionId?: string | null;
}

/**
 * Zapisz zdarzenie braku: UPSERT po fingerprintcie. Zwraca
 * wiersz po zapisie i flagę, czy zdarzenie UTWORZYŁO propozycję
 * (false = podbiło licznik istniejącej). Wywołujący na ścieżkach
 * gorących (czat, bramka, rozliczenie scenariusza) łapią błąd
 * tej funkcji i idą dalej — rejestr braków jest obserwacją,
 * nigdy powodem awarii głównego przepływu.
 */
export async function recordCapabilityGap(
  db: D1Database,
  event: CapabilityGapEvent,
): Promise<{ gap: CapabilityGapRow; created: boolean }> {
  const fingerprint = await capabilityGapFingerprint(event);
  const now = nowIso();
  const existing = await db
    .prepare('SELECT * FROM capability_gaps WHERE organization_id = ? AND fingerprint = ?')
    .bind(event.organizationId, fingerprint)
    .first<CapabilityGapRow>();
  if (existing) {
    await db
      .prepare('UPDATE capability_gaps SET occurrences = occurrences + 1, last_seen_at = ?, updated_at = ? WHERE id = ?')
      .bind(now, now, existing.id)
      .run();
    return { gap: { ...existing, occurrences: existing.occurrences + 1, last_seen_at: now, updated_at: now }, created: false };
  }
  const row: CapabilityGapRow = {
    id: newId(),
    organization_id: event.organizationId,
    fingerprint,
    source: event.source,
    proposed_name: event.proposedName,
    proposed_input_schema_json: JSON.stringify(event.proposedInputSchema ?? proposeInputSchema(event.shape)),
    proposed_output_schema_json: JSON.stringify(event.proposedOutputSchema ?? PROPOSED_OUTPUT_SCHEMA),
    example_shape_json: JSON.stringify(event.shape),
    occurrences: 1,
    status: 'proposed',
    actor_id: event.actorId ?? null,
    session_id: event.sessionId ?? null,
    first_seen_at: now,
    last_seen_at: now,
    created_at: now,
    updated_at: now,
  };
  await db
    .prepare(
      `INSERT INTO capability_gaps (id, organization_id, fingerprint, source, proposed_name,
         proposed_input_schema_json, proposed_output_schema_json, example_shape_json, occurrences,
         status, actor_id, session_id, first_seen_at, last_seen_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'proposed', ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.organization_id,
      row.fingerprint,
      row.source,
      row.proposed_name,
      row.proposed_input_schema_json,
      row.proposed_output_schema_json,
      row.example_shape_json,
      row.actor_id,
      row.session_id,
      row.first_seen_at,
      row.last_seen_at,
      row.created_at,
      row.updated_at,
    )
    .run();
  return { gap: row, created: true };
}

/** Odczyt rejestru braków: domyślnie propozycje oczekujące,
 * sortowane po liczbie wystąpień malejąco (najczęstszy brak
 * pierwszy — kolejność wdrożeniowa właściciela), potem po
 * świeżości. To jest lista, z której rozmowa mówi „brak nr 3". */
export async function listCapabilityGaps(
  db: D1Database,
  organizationId: string,
  input: { status?: 'proposed' | 'accepted' | 'dismissed' | 'all'; limit?: number } = {},
): Promise<CapabilityGapRow[]> {
  const status = input.status ?? 'proposed';
  const limit = Math.min(500, Math.max(1, input.limit ?? 100));
  const query =
    status === 'all'
      ? 'SELECT * FROM capability_gaps WHERE organization_id = ? ORDER BY occurrences DESC, last_seen_at DESC LIMIT ?'
      : 'SELECT * FROM capability_gaps WHERE organization_id = ? AND status = ? ORDER BY occurrences DESC, last_seen_at DESC LIMIT ?';
  const stmt = db.prepare(query);
  const { results } =
    status === 'all'
      ? await stmt.bind(organizationId, limit).all<CapabilityGapRow>()
      : await stmt.bind(organizationId, status, limit).all<CapabilityGapRow>();
  return results;
}

export function capabilityGapDto(r: CapabilityGapRow): Record<string, unknown> {
  return {
    id: r.id,
    organization_id: r.organization_id,
    fingerprint: r.fingerprint,
    source: r.source,
    proposed_name: r.proposed_name,
    proposed_input_schema: JSON.parse(r.proposed_input_schema_json) as unknown,
    proposed_output_schema: JSON.parse(r.proposed_output_schema_json) as unknown,
    example_shape: JSON.parse(r.example_shape_json) as unknown,
    occurrences: r.occurrences,
    status: r.status,
    actor_id: r.actor_id,
    session_id: r.session_id,
    first_seen_at: r.first_seen_at,
    last_seen_at: r.last_seen_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}
