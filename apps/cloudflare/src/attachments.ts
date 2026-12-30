import { HttpError } from './auth.js';
import { ChatProviderError, transcribeAudio, type EgressContext } from './egress.js';
import { checkFreeQuota, recordFreeQuotaUsage } from './free-quota.js';
import { recordUsage } from './llm-optimizer.js';
import { extractPdfText } from './pdf-text.js';
import type { Env } from './providers.js';

/**
 * 0.72.0-multimodalny-czat — załączniki tur czatu (polecenie
 * właściciela 2026-12-30: czytanie zdjęć, dokumentów i muzyki
 * w czacie CORE).
 *
 * Kontrakt: klient wysyła w body tury `attachments: [{kind?,
 * name, mime, data_base64}]`. Ten moduł jest JEDYNĄ bramą
 * przygotowania: waliduje liczbę, rozmiary i typy (limity niżej
 * są nazwane w UI czatu tymi samymi liczbami), wyciąga tekst
 * dokumentów, transkrybuje nagrania Whisperem Groq przez bramę
 * egress i zwraca: metadane do zapisu (attachments_json —
 * bez treści i bez bajtów), bloki tekstowe dopisywane do treści
 * tury użytkownika (dokument/transkrypcja — treść tury niesie je
 * dalej w historii, jak każda wiadomość) oraz data URL zdjęcia
 * dla bieżącej tury (ulotny, wzór CF-22: bajty obrazu nigdy nie
 * trafiają do D1).
 *
 * Zasada właściciela: treść załączników i transkrypcji NIGDY nie
 * idzie do NVIDIA. Tury niosące taką treść zwracają flagę
 * carriesUserContent — silniki tur wykluczają wtedy trasę nvidia
 * z łańcucha i wyłączają płatny fallback optymalizatora
 * (freeOnly). Zdjęcie jedzie wyłącznie trasą wizji
 * (VISION_PROVIDERS: groq → gemini), w której NVIDIA nie ma
 * udziału z definicji.
 */

export const MAX_ATTACHMENTS_PER_TURN = 3;
export const MAX_IMAGE_BYTES = 500_000;
export const MAX_DOCUMENT_BYTES = 1_000_000;
export const MAX_AUDIO_BYTES = 8_000_000;
export const MAX_EXTRACTED_TEXT_CHARS = 12_000;
export const MAX_TRANSCRIPT_CHARS = 12_000;

export const ATTACHMENT_LIMITS_NOTE =
  `Załączniki: maks. ${MAX_ATTACHMENTS_PER_TURN} na wiadomość — zdjęcie PNG/JPG do 500 KB, ` +
  `dokument do 1 MB (PDF, TXT, MD, CSV, JSON), nagranie do 8 MB (MP3, WAV, M4A, OGG, WEBM, FLAC).`;

export type AttachmentKind = 'image' | 'document' | 'audio';

export interface AttachmentMeta {
  kind: AttachmentKind;
  name: string;
  mime: string;
  size_bytes: number;
  status: 'ok' | 'error';
  /** Znaki tekstu odczytanego z dokumentu / transkrypcji. */
  chars?: number;
  note?: string;
}

export interface PreparedAttachments {
  metas: AttachmentMeta[];
  /** Data URL zdjęcia bieżącej tury (ulotny — nie zapisujemy). */
  imageDataUrl?: string;
  /** Bloki dopisywane do treści tury użytkownika (dokument i
   * transkrypcja) — ta sama postać ląduje w historii rozmowy
   * i w wiadomości do modelu. */
  persistedSuffix: string;
  /** Treść załącznika (tekst dokumentu / transkrypcja / obraz)
   * płynie w tej turze — trasa nvidia i płatny fallback są
   * dla niej zamknięte. */
  carriesUserContent: boolean;
  /** Tura ma zdjęcie — jedzie wyłącznie trasą wizji. */
  visionOnly: boolean;
}

const TEXT_DOC_EXTS = new Set(['txt', 'md', 'csv', 'json', 'log', 'xml', 'html', 'htm']);
const AUDIO_EXTS: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  webm: 'audio/webm',
  flac: 'audio/flac',
};

function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  return m ? m[1]!.toLowerCase() : '';
}

export function classifyAttachment(name: string, mime: string): AttachmentKind | null {
  const ext = extOf(name);
  const mt = (mime || '').toLowerCase();
  if (mt === 'image/png' || mt === 'image/jpeg' || ext === 'png' || ext === 'jpg' || ext === 'jpeg') return 'image';
  if (mt === 'application/pdf' || ext === 'pdf' || mt.startsWith('text/') || mt === 'application/json' || TEXT_DOC_EXTS.has(ext)) return 'document';
  if (mt.startsWith('audio/') || ext in AUDIO_EXTS) return 'audio';
  return null;
}

function decodeBase64(data: string): Uint8Array {
  const clean = data.replace(/\s+/g, '');
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new HttpError(400, 'attachment_invalid_base64', 'Załącznik ma uszkodzony zapis base64 — wgraj plik jeszcze raz.');
  }
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function sanitizeText(text: string): string {
  return text
    .replace(/\u0000/g, '')
    .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();
}

function truncate(text: string, cap: number): { text: string; truncated: boolean } {
  if (text.length <= cap) return { text, truncated: false };
  return { text: text.slice(0, cap), truncated: true };
}

/** Czy zapisana treść tury niesie tekst załącznika (dokument albo
 * transkrypcję) — silniki tur używają tego do zamykania trasy
 * nvidia także dla PÓŹNIEJSZYCH tur tej samej sesji, bo historia
 * z blokiem załącznika nie może popłynąć do NVIDIA przy kolejnym
 * pytaniu. */
export function contentCarriesAttachmentText(content: string): boolean {
  return content.includes('[Załączony dokument:') || content.includes('[Transkrypcja załączonego nagrania:');
}

const WHISPER_MODEL = 'whisper-large-v3-turbo';

async function transcribeAttachment(
  env: Env,
  ctx: { organizationId: string; actorId: string; sessionId: string },
  input: { bytes: Uint8Array; name: string; mime: string },
): Promise<string> {
  if (!env.GROQ_API_KEY) {
    throw new HttpError(
      503,
      'audio_transcription_unconfigured',
      'Transkrypcja nagrań nie jest teraz skonfigurowana po stronie serwera (brak klucza Groq) — nagranie nie zostało przetworzone.',
    );
  }
  // Ten sam twardy stop co bramka czatu: pula Groq jest wspólna,
  // więc transkrypcja sprawdza strażnika PRZED wywołaniem
  // i zapisuje zużycie po — nigdy nie obchodzi limitu.
  const quota = await checkFreeQuota(env.DB, 'groq', new Date(), WHISPER_MODEL).catch(() => ({ allowed: true }) as Awaited<ReturnType<typeof checkFreeQuota>>);
  if (!quota.allowed) {
    throw new HttpError(429, 'audio_transcription_quota', 'Darmowa pula Groq jest chwilowo wyczerpana albo w odstępie ochronnym — nagranie nie zostało przetworzone. Spróbuj za chwilę.');
  }
  const egressCtx: EgressContext = {
    organizationId: ctx.organizationId,
    actorType: 'api_key',
    actorId: ctx.actorId,
    stepId: `core-turn-attach-${ctx.sessionId}`,
    purpose: 'core_chat_attachment_transcription',
  };
  try {
    const result = await transcribeAudio(env, egressCtx, {
      audio: input.bytes,
      filename: input.name,
      contentType: input.mime,
      modelId: WHISPER_MODEL,
      language: 'pl',
    });
    await recordFreeQuotaUsage(env.DB, 'groq', 0, new Date(), WHISPER_MODEL).catch(() => undefined);
    await recordUsage(env.DB, {
      organizationId: ctx.organizationId,
      provider: 'groq',
      model: WHISPER_MODEL,
      agentName: 'core-chat',
      runId: `attach:${ctx.sessionId}`,
      status: 'ok',
    }).catch(() => undefined);
    return result.text;
  } catch (e) {
    if (e instanceof ChatProviderError && e.code === 'unconfigured') {
      throw new HttpError(503, 'audio_transcription_unconfigured', 'Transkrypcja nagrań nie jest teraz skonfigurowana po stronie serwera — nagranie nie zostało przetworzone.');
    }
    throw new HttpError(502, 'audio_transcription_failed', `Nie udało się przepisać nagrania „${input.name}” na tekst (dostawca transkrypcji odmówił albo nie odpowiedział). Nagranie nie zostało przetworzone.`);
  }
}

/**
 * Waliduje i przygotowuje załączniki tury. Rzuca HttpError PRZED
 * jakimkolwiek zapisem tury — odrzucony załącznik nie zostawia
 * śladu w sesji. Zwraca null, gdy załączników nie ma.
 */
export async function prepareAttachments(
  env: Env,
  ctx: { organizationId: string; actorId: string; sessionId: string },
  raw: unknown,
): Promise<PreparedAttachments | null> {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'attachments_invalid', 'Pole attachments musi być listą załączników.');
  }
  if (raw.length === 0) return null;
  if (raw.length > MAX_ATTACHMENTS_PER_TURN) {
    throw new HttpError(400, 'attachments_too_many', `Za dużo załączników naraz — maks. ${MAX_ATTACHMENTS_PER_TURN} na wiadomość.`);
  }
  const metas: AttachmentMeta[] = [];
  const suffixBlocks: string[] = [];
  let imageDataUrl: string | undefined;
  let carriesUserContent = false;

  for (const item of raw) {
    const entry = (item ?? {}) as Record<string, unknown>;
    const name = typeof entry['name'] === 'string' && entry['name'].trim() ? entry['name'].trim().slice(0, 160) : 'załącznik';
    const mime = typeof entry['mime'] === 'string' ? entry['mime'].slice(0, 120) : '';
    const dataBase64 = typeof entry['data_base64'] === 'string' ? entry['data_base64'] : '';
    if (!dataBase64) {
      throw new HttpError(400, 'attachment_empty', `Załącznik „${name}” nie ma treści (puste data_base64).`);
    }
    const kind = classifyAttachment(name, mime);
    if (!kind) {
      throw new HttpError(400, 'attachment_type_unsupported', `Nie obsługuję pliku „${name}” (${mime || 'nieznany typ'}). Obsługiwane: zdjęcia PNG/JPG, dokumenty PDF/TXT/MD/CSV/JSON i nagrania MP3/WAV/M4A/OGG/WEBM/FLAC.`);
    }
    const bytes = decodeBase64(dataBase64);

    if (kind === 'image') {
      if (imageDataUrl) {
        throw new HttpError(400, 'attachments_one_image', 'Jedno zdjęcie na wiadomość — wyślij kolejne w następnej wiadomości.');
      }
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        throw new HttpError(400, 'attachment_too_large', `Zdjęcie „${name}” jest za duże (${bytes.byteLength} B) — limit to 500 KB.`);
      }
      const isPng = bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      if (!isPng && !isJpeg) {
        throw new HttpError(400, 'attachment_type_unsupported', `Plik „${name}” nie jest zdjęciem PNG ani JPG (treść nie zgadza się z typem).`);
      }
      const mediaType = isPng ? 'image/png' : 'image/jpeg';
      imageDataUrl = `data:${mediaType};base64,${dataBase64.replace(/\s+/g, '')}`;
      metas.push({ kind, name, mime: mediaType, size_bytes: bytes.byteLength, status: 'ok' });
      suffixBlocks.push(`[Załączone zdjęcie: ${name}]`);
      carriesUserContent = true;
      continue;
    }

    if (kind === 'document') {
      if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
        throw new HttpError(400, 'attachment_too_large', `Dokument „${name}” jest za duży (${bytes.byteLength} B) — limit to 1 MB.`);
      }
      const isPdf = bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
      let text: string;
      if (isPdf) {
        text = sanitizeText(await extractPdfText(bytes));
        if (text.length < 20) {
          throw new HttpError(422, 'pdf_no_text_layer', `Dokument „${name}” nie ma czytelnej warstwy tekstu (wygląda na skan albo obraz) — nie umiem go przeczytać. Wyślij PDF z tekstem albo zdjęcie strony.`);
        }
      } else {
        text = sanitizeText(new TextDecoder('utf-8').decode(bytes));
        if (!text) {
          throw new HttpError(422, 'document_empty', `Dokument „${name}” jest pusty albo nie zawiera tekstu.`);
        }
      }
      const cut = truncate(text, MAX_EXTRACTED_TEXT_CHARS);
      metas.push({
        kind,
        name,
        mime: isPdf ? 'application/pdf' : mime || 'text/plain',
        size_bytes: bytes.byteLength,
        status: 'ok',
        chars: cut.text.length,
        ...(cut.truncated ? { note: `tekst ucięty do ${MAX_EXTRACTED_TEXT_CHARS} znaków` } : {}),
      });
      suffixBlocks.push(`[Załączony dokument: ${name}]\n${cut.text}${cut.truncated ? '\n[tekst dokumentu ucięty — dalsza część nie została wczytana]' : ''}`);
      carriesUserContent = true;
      continue;
    }

    // audio
    if (bytes.byteLength > MAX_AUDIO_BYTES) {
      throw new HttpError(400, 'attachment_too_large', `Nagranie „${name}” jest za duże (${bytes.byteLength} B) — limit to 8 MB.`);
    }
    const ext = extOf(name);
    const audioMime = mime.startsWith('audio/') ? mime : (AUDIO_EXTS[ext] ?? 'audio/mpeg');
    const filename = ext ? name : `${name}.${audioMime === 'audio/wav' ? 'wav' : audioMime === 'audio/ogg' ? 'ogg' : audioMime === 'audio/webm' ? 'webm' : audioMime === 'audio/flac' ? 'flac' : audioMime === 'audio/mp4' ? 'm4a' : 'mp3'}`;
    const transcriptRaw = await transcribeAttachment(env, ctx, { bytes, name: filename, mime: audioMime });
    const transcript = sanitizeText(transcriptRaw);
    if (!transcript) {
      throw new HttpError(422, 'audio_transcription_empty', `Nagranie „${name}” zostało przepisane, ale transkrypcja jest pusta (cisza albo niezrozumiała mowa) — nie mam czego omówić.`);
    }
    const cut = truncate(transcript, MAX_TRANSCRIPT_CHARS);
    metas.push({
      kind,
      name,
      mime: audioMime,
      size_bytes: bytes.byteLength,
      status: 'ok',
      chars: cut.text.length,
      ...(cut.truncated ? { note: `transkrypcja ucięta do ${MAX_TRANSCRIPT_CHARS} znaków` } : {}),
    });
    suffixBlocks.push(`[Transkrypcja załączonego nagrania: ${name}]\n${cut.text}${cut.truncated ? '\n[transkrypcja ucięta — dalsza część nie została wczytana]' : ''}`);
    carriesUserContent = true;
  }

  return {
    metas,
    ...(imageDataUrl ? { imageDataUrl } : {}),
    persistedSuffix: suffixBlocks.length > 0 ? `\n\n${suffixBlocks.join('\n\n')}` : '',
    carriesUserContent,
    visionOnly: Boolean(imageDataUrl),
  };
}
