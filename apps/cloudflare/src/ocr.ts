import { HttpError } from './auth.js';
import { runChatTurn, VISION_MODELS, VISION_PROVIDERS, type ChatTurnResult } from './core-models.js';
import { newId } from './db.js';
import type { Env } from './providers.js';

/**
 * 0.73.0-ocr — dedykowany endpoint OCR książeczki zdrowia
 * zwierzęcia dla Purre Pets (polecenie właściciela 2026-12-30:
 * „Buduj endpoint OCR w CORE teraz").
 *
 * Po stronie Purre stoi już UI: zdjęcie papierowej książeczki →
 * propozycje wpisów na karcie do poprawy i akceptacji przez
 * użytkownika. Ten moduł jest stroną CORE tego kontraktu: jedno
 * zdjęcie strony książeczki wchodzi, ustrukturyzowany odczyt
 * (pełny tekst + wpisy) wychodzi.
 *
 * Ścieżka wywołań jest TA SAMA co wizji czatu 0.72.x: runChatTurn
 * z onlyProviders=VISION_PROVIDERS (groq qwen/qwen3.8-27b →
 * gemini) i modelOverrides=VISION_MODELS. Żadnej równoległej
 * ścieżki: strażnik pul free-tier (egress sprawdza checkFreeQuota
 * PRZED każdym wywołaniem dostawcy, twardy stop), bramka polityki
 * i rejestr wywołań działają jak przy każdej turze. NVIDIA nie
 * ma wstępu z definicji drabiny — treść zdjęcia i wynik OCR
 * nigdy tam nie trafiają (reguła właściciela z 0.72.0).
 *
 * Uczciwość odczytu: model dostaje twardą instrukcję „przepisz
 * tylko to, co widać; nieczytelne = null", a odpowiedź przechodzi
 * przez ścisły normalizator poniżej — data w złym formacie albo
 * nieistniejąca w kalendarzu spada do null z confidence „low",
 * nieznany rodzaj wpisu spada do „inne", a odpowiedź modelu,
 * która nie jest JSON-em, wraca jako sam rozpoznany tekst
 * z pustą listą wpisów i ostrzeżeniem (zero wymyślonych wpisów).
 * Bajty zdjęcia są ulotne jak w CF-22/0.72: nie trafiają do D1;
 * w bazie zostaje wyłącznie rejestr wywołania modelu, który
 * runChatTurn zapisuje jak przy każdej turze.
 */

/** Limit rozmiaru zdjęcia strony książeczki: 1 MB bajtów.
 * Zdjęcie telefonem ma zwykle kilka MB, więc klient (Purre)
 * zmniejsza je przed wysłaniem — limit jest nazwany w komunikacie
 * odrzucenia i egzekwowany PRZED wywołaniem modelu. 1 MB jest
 * świadomie większy niż limit zdjęcia w czacie (500 KB), bo strona
 * książeczki niesie drobny druk; bramka egress dla data URL
 * obrazu jest podniesiona dokładnie pod ten limit (1 400 000
 * znaków ≈ 1 MB base64 + prefiks), a limity czatu i trybu wideo
 * zostają przy swoich niższych progach. */
export const MAX_OCR_IMAGE_BYTES = 1_000_000;
export const MAX_OCR_IMAGE_DATA_URL_CHARS = 1_400_000;

export type OcrEntryKind = 'szczepienie' | 'odrobaczenie' | 'wizyta' | 'zabieg' | 'inne';
export type OcrConfidence = 'high' | 'low';

export interface OcrEntry {
  kind: OcrEntryKind;
  date: string | null;
  name: string | null;
  dose: string | null;
  notes: string | null;
  confidence: OcrConfidence;
}

export interface OcrResult {
  text: string;
  entries: OcrEntry[];
  warnings: string[];
}

const OCR_KINDS: readonly string[] = ['szczepienie', 'odrobaczenie', 'wizyta', 'zabieg', 'inne'];

const OCR_SYSTEM_PROMPT = [
  'Jesteś modułem OCR CORE (książeczka zdrowia zwierzęcia). Dostajesz zdjęcie jednej strony papierowej książeczki zdrowia psa lub kota.',
  'Twoje zadanie: przepisać DOKŁADNIE to, co widać na stronie, i wyciągnąć z tego wpisy (szczepienia, odrobaczenia, wizyty, zabiegi).',
  'ZASADY UCZCIWOŚCI (bezwzględne): przepisuj wyłącznie to, co naprawdę widać. Niczego nie zgaduj i nie dopowiadaj: nie wymyślaj dat, nazw preparatów ani dawek. Fragment nieczytelny oznacz jako null i ustaw confidence na "low". Lepiej puste pole niż wymyślone.',
  'Jeśli zdjęcie jest nieczytelne, puste, rozmazane albo w ogóle nie pokazuje kartki z tekstem, ustaw "unreadable": true, a "text" i "entries" zostaw puste.',
  'Jeśli zdjęcie pokazuje stronę, ale nie jest to książeczka zdrowia (brak wpisów o zwierzęciu), przepisz widoczny tekst do "text", zostaw "entries" puste i dodaj w "warnings" uwagę, że strona nie wygląda na książeczkę zdrowia.',
  'Odpowiedz WYŁĄCZNIE jednym obiektem JSON, bez żadnego tekstu przed ani po, w dokładnie tym kształcie:',
  '{"unreadable": false, "text": "pełny rozpoznany tekst strony, linia po linii", "entries": [{"kind": "szczepienie|odrobaczenie|wizyta|zabieg|inne", "date": "YYYY-MM-DD albo null", "name": "nazwa preparatu albo czynności albo null", "dose": "dawka albo null", "notes": "dodatkowa notatka z wpisu albo null", "confidence": "high|low"}], "warnings": ["uwagi po polsku, np. o nieczytelnych fragmentach"]}',
  'Daty zapisuj jako YYYY-MM-DD. Gdy data jest częściowa albo niepewna (np. widać tylko miesiąc i rok), ustaw date na null i dopisz uwagę w warnings.',
].join('\n');

const OCR_USER_PROMPT =
  'Przeczytaj tę stronę książeczki zdrowia zwierzęcia i zwróć wyłącznie obiekt JSON według podanego kształtu.';

/** Walidacja wejścia endpointu: przyjmuje `image_data_url`
 * (data URL PNG/JPG — ten sam kształt co POST /v1/core/vision)
 * albo parę `image_base64` + `mime`. Sprawdza magic bytes, więc
 * plik o fałszywym typie jest odrzucany po polsku, oraz limit
 * rozmiaru PRZED jakimkolwiek wywołaniem modelu. Zwraca data URL
 * gotowy dla drabiny wizji. */
export function ocrImageDataUrlFromBody(body: Record<string, unknown> | null): string {
  if (!body) {
    throw new HttpError(400, 'invalid_body', 'Endpoint OCR wymaga ciała JSON ze zdjęciem strony książeczki (image_data_url albo image_base64 + mime).');
  }
  let dataUrl: string | undefined;
  if (typeof body['image_data_url'] === 'string' && body['image_data_url']) {
    dataUrl = body['image_data_url'];
  } else if (typeof body['image_base64'] === 'string' && body['image_base64']) {
    const mime = typeof body['mime'] === 'string' ? body['mime'].toLowerCase() : '';
    if (mime !== 'image/png' && mime !== 'image/jpeg') {
      throw new HttpError(400, 'ocr_image_type_unsupported', 'Pole mime musi wskazywać zdjęcie PNG albo JPG (image/png lub image/jpeg).');
    }
    dataUrl = `data:${mime};base64,${body['image_base64'].replace(/\s+/g, '')}`;
  }
  if (!dataUrl) {
    throw new HttpError(400, 'invalid_body', 'Brak zdjęcia: podaj image_data_url (data URL PNG/JPG) albo image_base64 + mime.');
  }
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!m) {
    throw new HttpError(400, 'ocr_image_invalid', 'Zdjęcie musi być plikiem PNG albo JPG zapisanym w base64 (data URL).');
  }
  const b64 = m[2]!.replace(/\s+/g, '');
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (approxBytes > MAX_OCR_IMAGE_BYTES) {
    throw new HttpError(
      400,
      'ocr_image_too_large',
      `Zdjęcie strony książeczki jest za duże (ok. ${approxBytes} B) — limit to ${MAX_OCR_IMAGE_BYTES} B (1 MB). Zmniejsz zdjęcie przed wysłaniem.`,
    );
  }
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new HttpError(400, 'ocr_image_invalid', 'Zdjęcie ma uszkodzony zapis base64 — wyślij plik jeszcze raz.');
  }
  const isPng = bin.length >= 4 && bin.charCodeAt(0) === 0x89 && bin.charCodeAt(1) === 0x50 && bin.charCodeAt(2) === 0x4e && bin.charCodeAt(3) === 0x47;
  const isJpeg = bin.length >= 3 && bin.charCodeAt(0) === 0xff && bin.charCodeAt(1) === 0xd8 && bin.charCodeAt(2) === 0xff;
  if (!isPng && !isJpeg) {
    throw new HttpError(400, 'ocr_image_type_unsupported', 'Przesłany plik nie jest zdjęciem PNG ani JPG (treść nie zgadza się z typem).');
  }
  const mediaType = isPng ? 'image/png' : 'image/jpeg';
  return `data:${mediaType};base64,${b64}`;
}

function cleanField(value: unknown, cap: number): string | null {
  if (typeof value !== 'string') return null;
  const v = value.replace(/\s+/g, ' ').trim();
  if (!v || v.toLowerCase() === 'null' || v === '-') return null;
  return v.slice(0, cap);
}

function validDateOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return value.trim();
}

export type ParsedOcrOutput =
  | { kind: 'ok'; result: OcrResult }
  | { kind: 'unreadable' }
  | { kind: 'unstructured'; rawText: string };

/** Ścisły normalizator odpowiedzi modelu wizyjnego. Model mógł
 * zwrócić JSON w otoczce ```json — zdejmujemy ją; każdy wpis
 * przechodzi walidację pól (data musi istnieć w kalendarzu,
 * rodzaj musi być ze słownika, confidence spoza słownika spada
 * do „low"). Odpowiedź niebędąca JSON-em NIE jest błędem
 * serwera: wraca jako 'unstructured' z surowym tekstem, a warstwa
 * endpointu dopisuje ostrzeżenie i pustą listę wpisów — lepiej
 * pokazać użytkownikowi sam odczyt niż wymyślić strukturę. */
export function parseOcrModelOutput(raw: string): ParsedOcrOutput {
  const text = (raw ?? '').trim();
  if (!text) return { kind: 'unreadable' };
  let jsonText = text;
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fence) jsonText = fence[1]!.trim();
  const first = jsonText.indexOf('{');
  const last = jsonText.lastIndexOf('}');
  if (first < 0 || last <= first) return { kind: 'unstructured', rawText: text.slice(0, 20_000) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText.slice(first, last + 1));
  } catch {
    return { kind: 'unstructured', rawText: text.slice(0, 20_000) };
  }
  if (!parsed || typeof parsed !== 'object') return { kind: 'unstructured', rawText: text.slice(0, 20_000) };
  const obj = parsed as Record<string, unknown>;
  if (obj['unreadable'] === true) return { kind: 'unreadable' };

  const warnings: string[] = [];
  if (Array.isArray(obj['warnings'])) {
    for (const w of obj['warnings']) {
      if (typeof w === 'string' && w.trim()) warnings.push(w.trim().slice(0, 300));
      if (warnings.length >= 10) break;
    }
  }
  const entries: OcrEntry[] = [];
  if (Array.isArray(obj['entries'])) {
    for (const rawEntry of obj['entries']) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const e = rawEntry as Record<string, unknown>;
      const kindRaw = typeof e['kind'] === 'string' ? e['kind'].trim().toLowerCase() : '';
      const kind = (OCR_KINDS.includes(kindRaw) ? kindRaw : 'inne') as OcrEntryKind;
      const dateRaw = e['date'];
      const date = validDateOrNull(dateRaw);
      let confidence: OcrConfidence = e['confidence'] === 'high' ? 'high' : 'low';
      if (dateRaw !== null && dateRaw !== undefined && date === null) {
        // Model podał datę, która nie przechodzi walidacji —
        // nie zgadujemy jej znaczenia, tylko obniżamy pewność.
        confidence = 'low';
        warnings.push('Jeden z wpisów miał datę w nieczytelnym albo błędnym formacie — datę pominięto, sprawdź ją na zdjęciu.');
      }
      entries.push({
        kind,
        date,
        name: cleanField(e['name'], 200),
        dose: cleanField(e['dose'], 100),
        notes: cleanField(e['notes'], 300),
        confidence,
      });
      if (entries.length >= 40) break;
    }
  }
  const fullText = typeof obj['text'] === 'string' ? obj['text'].trim().slice(0, 20_000) : '';
  return { kind: 'ok', result: { text: fullText, entries, warnings } };
}

export interface OcrOutcome extends OcrResult {
  provider?: string;
  model?: string;
}

/** Jedna tura OCR: zdjęcie strony książeczki → drabina wizji →
 * normalizator. Błędy uczciwe po polsku: brak konfiguracji wizji
 * = 503, zdjęcie nieczytelne wg modelu = 422, awaria dostawców
 * = 502. Nigdy 500 z wymyśloną treścią. */
export async function performOcr(env: Env, input: { organizationId: string; imageDataUrl: string }): Promise<OcrOutcome> {
  const result: ChatTurnResult = await runChatTurn(env, {
    organizationId: input.organizationId,
    sessionId: `ocr:${newId()}`,
    generation: 0,
    onlyProviders: VISION_PROVIDERS,
    modelOverrides: VISION_MODELS,
    messages: [
      { role: 'system', content: OCR_SYSTEM_PROMPT },
      { role: 'user', content: OCR_USER_PROMPT, imageDataUrl: input.imageDataUrl },
    ],
  });
  if (result.status !== 'completed' || !result.text) {
    const allUnconfigured =
      result.attempts.length > 0 && result.attempts.every((a) => a.status === 'unconfigured' || a.status === 'blocked_policy');
    if (allUnconfigured) {
      throw new HttpError(503, 'vision_unconfigured', 'Odczyt OCR nie jest teraz skonfigurowany po stronie serwera (żaden model wizyjny nie odpowiada) — zdjęcie nie zostało przetworzone.');
    }
    throw new HttpError(502, 'ocr_failed', 'Nie udało się odczytać zdjęcia książeczki (model wizyjny odmówił albo nie odpowiedział). Zdjęcie nie zostało przetworzone — spróbuj ponownie.');
  }
  const parsed = parseOcrModelOutput(result.text);
  if (parsed.kind === 'unreadable') {
    throw new HttpError(
      422,
      'ocr_image_unreadable',
      'Tego zdjęcia nie da się odczytać: jest nieczytelne, puste albo nie pokazuje kartki z tekstem. Zrób zdjęcie jeszcze raz, prosto nad stroną książeczki i przy dobrym świetle.',
    );
  }
  if (parsed.kind === 'unstructured') {
    return {
      text: parsed.rawText,
      entries: [],
      warnings: [
        'Model nie zwrócił ustrukturyzowanego odczytu — poniżej sam rozpoznany tekst. Wpisy trzeba przepisać ręcznie z tego tekstu albo ze zdjęcia.',
      ],
      provider: result.provider,
      model: result.model,
    };
  }
  const out = parsed.result;
  if (!out.text && out.entries.length === 0 && out.warnings.length === 0) {
    out.warnings.push('Nie rozpoznano tekstu książeczki zdrowia na tym zdjęciu. Sprawdź, czy zdjęcie pokazuje stronę z wpisami, i ewentualnie zrób je jeszcze raz przy lepszym świetle.');
  }
  return { ...out, provider: result.provider, model: result.model };
}
