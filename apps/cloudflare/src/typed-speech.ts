import { runChatTurn } from './core-models.js';
import { newId } from './db.js';
import type { Env } from './providers.js';

/**
 * WARSTWA C trybu „Piszesz — system mówi" (decyzja właściciela
 * 2026-12-18: wdrożyć darmową warstwę realizmu; research:
 * ~/workspace/proactivity/TTS-REALIZM-I-JEZYK-research-2026-12-18.md).
 *
 * Realizm rozmowy syntetycznej nie bierze się z barwy głosu, tylko
 * z tego, JAK napisany jest tekst: zdania „pisane" zdradzają
 * syntezator. Ta warstwa działa w TYM SAMYM kroku, który rozwija
 * skrót właściciela w pełne zdanie (jedno lekkie wywołanie modelu,
 * bez dodatkowej rundy i bez dodatkowych sekund):
 *
 *   skrót właściciela
 *     → [LLM, lekka trasa] zdanie pisane stylem właściciela,
 *       od razu w stylu mówionym (krótkie zdania, liczby słownie)
 *     → [kod deterministyczny] werbalizacja liczb, dat, godzin
 *       i kwot, które model zostawił cyframi
 *     → [kod deterministyczny] twarde reguły dysfluencji
 *     → tekst mówiony + SSML z pauzami dla syntezatora (Chirp).
 *
 * Reguły dysfluencji są TWARDE i egzekwowane kodem, nie „uznaniem
 * modelu" (research, sekcja 5): co najwyżej JEDNA drobna dysfluencja
 * (wypełniacz „yyy" / fałszywy start „no, …") na całą wypowiedź
 * i ZERO dysfluencji w zdaniach z liczbami, datami, godzinami,
 * kwotami oraz decyzjami — tam zawahanie brzmi jak niepewność
 * w sprawie, a nie jak człowiek. Zdanie zawierające którąkolwiek
 * z tych treści jest zdaniem CHRONIONYM.
 *
 * Wszystko w tym module poza expandTypedSpeech jest czyste
 * i deterministyczne — testowane jednostkowo bez sieci i bez D1.
 */

// ------------------------------------------------------------ liczby słownie (PL)

const UNITS = ['zero', 'jeden', 'dwa', 'trzy', 'cztery', 'pięć', 'sześć', 'siedem', 'osiem', 'dziewięć'];
const TEENS = ['dziesięć', 'jedenaście', 'dwanaście', 'trzynaście', 'czternaście', 'piętnaście', 'szesnaście', 'siedemnaście', 'osiemnaście', 'dziewiętnaście'];
const TENS = ['', '', 'dwadzieścia', 'trzydzieści', 'czterdzieści', 'pięćdziesiąt', 'sześćdziesiąt', 'siedemdziesiąt', 'osiemdziesiąt', 'dziewięćdziesiąt'];
const HUNDREDS = ['', 'sto', 'dwieście', 'trzysta', 'czterysta', 'pięćset', 'sześćset', 'siedemset', 'osiemset', 'dziewięćset'];

/** Polish paucal rule: 2–4 (but not 12–14) takes the middle form. */
function paucalForm(n: number, one: string, few: string, many: string): string {
  if (n === 1) return one;
  const last = n % 10;
  const lastTwo = n % 100;
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return few;
  return many;
}

function threeDigits(n: number): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (h > 0) parts.push(HUNDREDS[h]!);
  if (rest >= 10 && rest < 20) {
    parts.push(TEENS[rest - 10]!);
  } else {
    const t = Math.floor(rest / 10);
    const u = rest % 10;
    if (t > 0) parts.push(TENS[t]!);
    if (u > 0) parts.push(UNITS[u]!);
  }
  return parts.join(' ');
}

/** Integer 0..999 999 999 999 → Polish words (cardinal, masculine). */
export function intToWordsPl(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n > 999_999_999_999) return String(n);
  if (n === 0) return 'zero';
  const groups: { value: number; forms: [string, string, string] }[] = [
    { value: 1_000_000_000, forms: ['miliard', 'miliardy', 'miliardów'] },
    { value: 1_000_000, forms: ['milion', 'miliony', 'milionów'] },
    { value: 1_000, forms: ['tysiąc', 'tysiące', 'tysięcy'] },
  ];
  const parts: string[] = [];
  let rest = n;
  for (const g of groups) {
    const count = Math.floor(rest / g.value);
    if (count > 0) {
      const form = paucalForm(count, g.forms[0], g.forms[1], g.forms[2]);
      // „jeden tysiąc" mówi się po prostu „tysiąc" — ale „jeden
      // milion" i „jeden miliard" wymagają liczebnika.
      parts.push(count === 1 && g.value === 1_000 ? form : `${threeDigits(count)} ${form}`);
      rest -= count * g.value;
    }
  }
  if (rest > 0) parts.push(threeDigits(rest));
  return parts.join(' ');
}

const MONTHS_GENITIVE = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];
const DAY_ORDINALS_GENITIVE = [
  'pierwszego', 'drugiego', 'trzeciego', 'czwartego', 'piątego', 'szóstego', 'siódmego', 'ósmego', 'dziewiątego', 'dziesiątego',
  'jedenastego', 'dwunastego', 'trzynastego', 'czternastego', 'piętnastego', 'szesnastego', 'siedemnastego', 'osiemnastego', 'dziewiętnastego', 'dwudziestego',
  'dwudziestego pierwszego', 'dwudziestego drugiego', 'dwudziestego trzeciego', 'dwudziestego czwartego', 'dwudziestego piątego',
  'dwudziestego szóstego', 'dwudziestego siódmego', 'dwudziestego ósmego', 'dwudziestego dziewiątego', 'trzydziestego', 'trzydziestego pierwszego',
];
const HOUR_ORDINALS = [
  'pierwsza', 'druga', 'trzecia', 'czwarta', 'piąta', 'szósta', 'siódma', 'ósma', 'dziewiąta', 'dziesiąta',
  'jedenasta', 'dwunasta', 'trzynasta', 'czternasta', 'piętnasta', 'szesnasta', 'siedemnasta', 'osiemnasta', 'dziewiętnasta', 'dwudziesta',
  'dwudziesta pierwsza', 'dwudziesta druga', 'dwudziesta trzecia', 'zerowa',
];

function dateToWords(day: number, month: number, year: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${DAY_ORDINALS_GENITIVE[day - 1]} ${MONTHS_GENITIVE[month - 1]} ${intToWordsPl(year)}`;
}

function timeToWords(hour: number, minute: number): string | null {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const h = HOUR_ORDINALS[hour === 0 ? 23 : hour - 1]!;
  if (minute === 0) return h;
  return `${h} ${intToWordsPl(minute)}`;
}

function moneyToWords(intPart: number, fracPart: number | null, currency: 'zl' | 'eur'): string {
  const main = currency === 'zl'
    ? `${intToWordsPl(intPart)} ${paucalForm(intPart, 'złoty', 'złote', 'złotych')}`
    : `${intToWordsPl(intPart)} euro`;
  if (fracPart === null || fracPart === 0) return main;
  const sub = currency === 'zl'
    ? `${intToWordsPl(fracPart)} ${paucalForm(fracPart, 'grosz', 'grosze', 'groszy')}`
    : `${intToWordsPl(fracPart)} ${paucalForm(fracPart, 'cent', 'centy', 'centów')}`;
  return `${main} i ${sub}`;
}

function parseGroupedInt(s: string): number {
  return Number(s.replace(/[\s.]/g, ''));
}

/**
 * Deterministic verbalisation of everything a Polish speaker
 * would never read digit-by-digit: dates, times, money, percents,
 * decimals, grouped thousands, plain integers, 9-digit phone
 * numbers (digit by digit, as spoken). Applied AFTER the model —
 * the model is asked to write numbers in words, and this pass
 * guarantees none survive as digits into the synthesizer.
 */
export function verbalizeNumbersPl(text: string): string {
  let out = text;
  // Daty ISO: 2026-12-18
  out = out.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m, y, mo, d) => dateToWords(Number(d), Number(mo), Number(y)) ?? m);
  // Daty: 18.12.2026 / 18/12/26
  out = out.replace(/\b(\d{1,2})[./](\d{1,2})[./](\d{4}|\d{2})\b/g, (m, d, mo, y) => {
    const year = y.length === 2 ? 2000 + Number(y) : Number(y);
    return dateToWords(Number(d), Number(mo), year) ?? m;
  });
  // Godziny: 10:30
  out = out.replace(/\b(\d{1,2}):(\d{2})\b/g, (m, h, mi) => timeToWords(Number(h), Number(mi)) ?? m);
  // Pieniądze z groszami/centami: 49,99 zł / 1 250,50 PLN / 20,00 €
  // (granica po walucie to lookahead unikodowy — ASCII \b nie widzi
  // granicy po literze „ł").
  out = out.replace(/(\d[\d\s.]*),(\d{2})\s*(zł|PLN|EUR|€)(?![\p{L}])/giu, (m, ip, fp, cur) =>
    moneyToWords(parseGroupedInt(ip), Number(fp), /zł|PLN/i.test(cur) ? 'zl' : 'eur'));
  // Pieniądze całkowite: 120 zł / 300 PLN / 50 €
  out = out.replace(/(\d[\d\s.]*)\s*(zł|PLN|EUR|€)(?![\p{L}])/giu, (m, ip, cur) =>
    moneyToWords(parseGroupedInt(ip), null, /zł|PLN/i.test(cur) ? 'zl' : 'eur'));
  // Procenty (przed liczbami dziesiętnymi — mają własną odmianę).
  out = out.replace(/(\d+(?:,\d+)?)\s*%/g, (m, num: string) => {
    if (num.includes(',')) {
      const [ip, fp] = num.split(',');
      return `${intToWordsPl(Number(ip))} przecinek ${fp!.split('').map((d) => UNITS[Number(d)]).join(' ')} procenta`;
    }
    const n = Number(num);
    return `${intToWordsPl(n)} ${paucalForm(n, 'procent', 'procenty', 'procentów')}`;
  });
  // Telefon PL w grupach: 502 962 367 → cyfra po cyfrze.
  out = out.replace(/\b(\d{3}) (\d{3}) (\d{3})\b/g, (_m, a: string, b: string, c: string) =>
    [a, b, c].map((g) => g.split('').map((d) => UNITS[Number(d)]).join(' ')).join(', '));
  // Liczby dziesiętne: 3,14 → trzy przecinek jeden cztery
  out = out.replace(/(\d+),(\d+)/g, (_m, ip: string, fp: string) =>
    `${intToWordsPl(Number(ip))} przecinek ${fp.split('').map((d) => UNITS[Number(d)]).join(' ')}`);
  // Tysiące z separatorem: 1 250 000 / 1.250
  out = out.replace(/\b\d{1,3}(?:[ .]\d{3})+\b/g, (m) => intToWordsPl(parseGroupedInt(m)));
  // Telefon 9-cyfrowy bez grup: cyfra po cyfrze.
  out = out.replace(/\b\d{9}\b/g, (m) => m.split('').map((d) => UNITS[Number(d)]).join(' '));
  // Zwykłe liczby całkowite (z ewentualnym minusem).
  out = out.replace(/(^|[\s(„"'])(-?)(\d+)\b/g, (_m, pre: string, sign: string, num: string) =>
    `${pre}${sign ? 'minus ' : ''}${intToWordsPl(Number(num))}`);
  return out;
}

// ------------------------------------------------------------ reguły dysfluencji

const NUMBER_WORD_RE = /\b(zero|jeden|jedna|jedno|dwa|dwie|trzy|cztery|pięć|sześć|siedem|osiem|dziewięć|dziesięć|jedenaście|dwanaście|trzynaście|czternaście|piętnaście|szesnaście|siedemnaście|osiemnaście|dziewiętnaście|dwadzieścia|trzydzieści|czterdzieści|pięćdziesiąt|sześćdziesiąt|siedemdziesiąt|osiemdziesiąt|dziewięćdziesiąt|sto|dwieście|trzysta|czterysta|pięćset|sześćset|siedemset|osiemset|dziewięćset|tysiąc|tysiące|tysięcy|milion\w*|miliard\w*|pół|ćwierć|pierwsz\w+|drug\w+|trzec\w+|czwart\w+|piąt\w+|szóst\w+|siódm\w+|ósm\w+|dziewiąt\w+|dziesiąt\w+)\b/i;
const CURRENCY_RE = /\b(złot\w+|grosz\w+|euro|cent\w+|procen\w+)\b/i;
const DATE_TIME_RE = /\b(stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|września|października|listopada|grudnia|godzin\w+|poniedział\w+|wtork\w+|środ\w+|czwart\w+|piąt\w+|sobot\w+|niedziel\w+)\b/i;
const DECISION_RE = /(potwierdzam|zgadzam się|nie zgadzam|odmawiam|odmówię|akceptuję|akceptuje|obiecuję|zobowiązuję|rezygnuję|anuluję|anuluje|wypowiadam|podpiszę|podpisuję|zapłacę|ureguluję|przeleję|przelewam|gwarantuję)/i;

/** A sentence is PROTECTED when a hesitation inside it would
 * sound like doubt about a fact or a commitment: numbers, dates,
 * times, amounts, percentages and decisions live there. */
export function isProtectedSentence(sentence: string): boolean {
  return /\d/.test(sentence)
    || NUMBER_WORD_RE.test(sentence)
    || CURRENCY_RE.test(sentence)
    || DATE_TIME_RE.test(sentence)
    || DECISION_RE.test(sentence);
}

const FILLER_RE = /\b(yyy+|ęęę+|eee+|mmm+|hmm)\b[,.]?/gi;
const FALSE_START_RE = /^(\s*)(no[ ,]+więc|no więc)\b[ ,]*/i;

export interface SpokenGuardsResult {
  text: string;
  fillersKept: number;
  fillersRemoved: number;
  disfluencyInserted: boolean;
  protectedSentences: number;
}

export function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?…])\s+/).map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * The hard dosing rules from the research, enforced in code:
 *  - fillers and false starts are REMOVED from protected sentences;
 *  - across the whole utterance at most ONE small disfluency may
 *    survive, and only inside an unprotected sentence;
 *  - when the model produced none and the utterance has a long
 *    enough unprotected sentence, exactly one gentle false start
 *    („No, …") is inserted at its head — the measured spontaneity
 *    gain without touching facts or decisions.
 */
export function applySpokenGuards(text: string): SpokenGuardsResult {
  const sentences = splitSentences(text);
  let kept = 0;
  let removed = 0;
  let protectedCount = 0;
  const out: string[] = [];
  for (const sentence of sentences) {
    const protectedS = isProtectedSentence(sentence);
    if (protectedS) protectedCount += 1;
    let s = sentence;
    // Fałszywy start na początku zdania.
    const fs = s.match(FALSE_START_RE);
    if (fs) {
      if (protectedS || kept >= 1) {
        s = s.slice(fs[0].length);
        removed += 1;
      } else {
        kept += 1;
      }
    }
    s = s.replace(FILLER_RE, (match) => {
      if (protectedS || kept >= 1) {
        removed += 1;
        return '';
      }
      kept += 1;
      return match.replace(/,$/, '');
    });
    s = s.replace(/\s{2,}/g, ' ').replace(/\s+([,.!?…])/g, '$1').trim();
    if (s.length > 0) out.push(s);
  }
  let inserted = false;
  if (kept === 0) {
    const idx = out.findIndex((s) => !isProtectedSentence(s) && s.split(/\s+/).length >= 5);
    if (idx >= 0) {
      const s = out[idx]!;
      const first = s.charAt(0);
      const isAcronym = /^[A-ZĄĆĘŁŃÓŚŹŻ]{2,}\b/.test(s);
      out[idx] = `No, ${isAcronym ? s : first.toLowerCase() + s.slice(1)}`;
      inserted = true;
      kept = 1;
    }
  }
  const joined = out.join(' ');
  return {
    text: joined.charAt(0).toUpperCase() + joined.slice(1),
    fillersKept: kept,
    fillersRemoved: removed,
    disfluencyInserted: inserted,
    protectedSentences: protectedCount,
  };
}

// ------------------------------------------------------------ prozodia (SSML dla Chirpa)

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Prosody for the synthesizer: the spoken text plus an SSML twin
 * carrying the pauses (Chirp 3: HD accepts <break> and <prosody>
 * in SYNCHRONOUS synthesis — the typed-speech mode synthesizes
 * whole short utterances, so streaming is not required; research
 * section 3.3). Sentence boundaries get a natural 350 ms pause,
 * dashes a shorter 200 ms beat. The plain spoken text stays the
 * fallback for adapters that do not take SSML.
 */
export function buildTypedSpeechSsml(spokenText: string): string {
  const sentences = splitSentences(spokenText).map((s) => escapeXml(s).replace(/\s—\s/g, '<break time="200ms"/> — '));
  return `<speak>${sentences.join('<break time="350ms"/>')}</speak>`;
}

// ------------------------------------------------------------ frazy: backchannele i naprawcze

/** Backchannele — mikro-reakcje syntetyzowane z góry i odtwarzane
 * w naturalnych pauzach cudzej wypowiedzi (przycisk właściciela;
 * nigdy nie przerywają rozmówcy). */
export const TYPED_SPEECH_BACKCHANNELS: readonly string[] = [
  'Mhm.',
  'Jasne.',
  'Rozumiem.',
  'Aha.',
  'Dobrze.',
  'No tak.',
];

/** Frazy naprawcze z projektu trybu (sekcja 5): stałe, znane
 * z wyprzedzeniem, wstępnie syntetyzowane — klik = dźwięk,
 * bez LLM i bez syntezy na żywo. */
export const TYPED_SPEECH_REPAIRS: readonly { category: string; text: string }[] = [
  { category: 'nie_doslyszalem', text: 'Przerwało — powtórzysz?' },
  { category: 'nie_doslyszalem', text: 'Słabo Cię słyszę — możesz powtórzyć ostatnie zdanie?' },
  { category: 'nie_doslyszalem', text: 'Coś przerywa. Daj mi sekundę.' },
  { category: 'kupowanie_czasu', text: 'Daj mi chwilę, sprawdzę.' },
  { category: 'kupowanie_czasu', text: 'Moment, zapiszę to sobie.' },
  { category: 'kupowanie_czasu', text: 'Już patrzę.' },
  { category: 'kupowanie_czasu', text: 'Jasne, już odpowiadam.' },
  { category: 'potwierdzenie', text: 'Rozumiem, jasne.' },
  { category: 'potwierdzenie', text: 'Dobrze, tak zrobimy.' },
  { category: 'potwierdzenie', text: 'Dziękuję — oddzwonię z potwierdzeniem.' },
];

// ------------------------------------------------------------ lekka trasa rozwinięcia

export const TYPED_SPEECH_SYSTEM_PROMPT = [
  'Jesteś głosem właściciela w trybie „Piszesz — system mówi": właściciel słyszy rozmówcę na żywo, ale odpowiada pisząc skróty myślowe. Twoje zadanie: rozwinąć skrót w wypowiedź gotową do wypowiedzenia na głos, stylem właściciela — konkretnie, zwięźle, pewnie, bez lania wody i bez asystenckiego tonu.',
  'Zasady wypowiedzi (jedno wywołanie robi rozwinięcie I przepisanie na język mówiony):',
  '1. Zwróć WYŁĄCZNIE wypowiedź — bez komentarzy, cudzysłowów i wyjaśnień.',
  '2. Krótkie zdania: jedno zdanie = jedna myśl; raczej dwa krótkie niż jedno długie.',
  '3. Liczby, daty, godziny i kwoty zapisuj SŁOWNIE, tak jak się je mówi (np. „dziesiąta trzydzieści", „dwieście pięćdziesiąt złotych", „osiemnastego grudnia").',
  '4. Mów jak w rozmowie, nie jak w piśmie: proste sformułowania, pytania i potwierdzenia jak między ludźmi.',
  '5. Co najwyżej jedna drobna dysfluencja (np. „yyy" albo początek „no, …") w całej wypowiedzi — i NIGDY w zdaniu z liczbą, datą, godziną, kwotą ani decyzją. Gdy wypowiedź zawiera takie zdanie, bezpieczniej nie dawać dysfluencji wcale.',
  '6. Nie dopowiadaj faktów, których nie ma w skrócie ani w kontekście rozmowy. Nie obiecuj niczego, czego skrót nie mówi.',
].join('\n');

export interface TypedSpeechExpansion {
  /** The model's expansion before the deterministic guards. */
  writtenText: string;
  /** After verbalisation + disfluency guards: what TTS speaks. */
  spokenText: string;
  /** SSML twin of spokenText with pause markup for Chirp. */
  ttsSsml: string;
  provider?: string;
  model?: string;
  /** Time inside the model call (the expansion step itself). */
  expandMs: number;
  guards: {
    fillersKept: number;
    fillersRemoved: number;
    disfluencyInserted: boolean;
    protectedSentences: number;
  };
}

export class TypedSpeechError extends Error {
  readonly attempts: unknown;
  constructor(message: string, attempts?: unknown) {
    super(message);
    this.name = 'TypedSpeechError';
    this.attempts = attempts;
  }
}

/**
 * One light call does expansion + spoken rewrite (research
 * section 5: the rewrite must ride the SAME step, never a second
 * ~5 s round). The short input classifies light in the router,
 * so each provider serves it with its small model
 * (CHAT_LIGHT_MODELS) under the light output budget; voiceMode
 * tightens it further. The deterministic guards then guarantee
 * the parts a prompt cannot: no digits survive, the disfluency
 * dose is capped, protected sentences stay clean.
 */
export async function expandTypedSpeech(
  env: Env,
  input: { organizationId: string; actorId: string; shortcut: string; callerText?: string },
): Promise<TypedSpeechExpansion> {
  const shortcut = input.shortcut.trim();
  if (!shortcut) throw new TypedSpeechError('empty_shortcut');
  if (shortcut.length > 600) throw new TypedSpeechError('shortcut_too_long');
  const user = [
    ...(input.callerText?.trim() ? [`Rozmówca właśnie powiedział: «${input.callerText.trim()}»`] : []),
    `Mój skrót odpowiedzi: «${shortcut}»`,
    'Zwróć wyłącznie wypowiedź do powiedzenia na głos.',
  ].join('\n');
  const started = Date.now();
  const result = await runChatTurn(env, {
    organizationId: input.organizationId,
    sessionId: `typed-speech:${newId()}`,
    generation: 0,
    voiceMode: true,
    messages: [
      { role: 'system', content: TYPED_SPEECH_SYSTEM_PROMPT },
      { role: 'user', content: user },
    ],
  });
  const expandMs = Date.now() - started;
  if (result.status !== 'completed' || !result.text?.trim()) {
    throw new TypedSpeechError(result.error ?? 'expansion_failed', result.attempts);
  }
  // Drabina zapasowa CORE (cache/reguły) nie jest rozwinięciem —
  // wypowiedź do rozmowy musi pochodzić z modelu, inaczej mówimy
  // uczciwie „nie udało się", zamiast czytać cudzą odpowiedź.
  if (result.served_by && result.served_by !== 'model') {
    throw new TypedSpeechError(`expansion_served_by_${result.served_by}`, result.attempts);
  }
  const writtenText = result.text.trim().replace(/^["«]|["»]$/g, '').trim();
  const verbalized = verbalizeNumbersPl(writtenText);
  const guards = applySpokenGuards(verbalized);
  return {
    writtenText,
    spokenText: guards.text,
    ttsSsml: buildTypedSpeechSsml(guards.text),
    ...(result.provider ? { provider: result.provider } : {}),
    ...(result.model ? { model: result.model } : {}),
    expandMs,
    guards: {
      fillersKept: guards.fillersKept,
      fillersRemoved: guards.fillersRemoved,
      disfluencyInserted: guards.disfluencyInserted,
      protectedSentences: guards.protectedSentences,
    },
  };
}
