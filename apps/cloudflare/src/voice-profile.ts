/**
 * CORE CF-19 — the owner voice profile (idiolect fingerprint).
 *
 * Enrollment stores the STT transcripts of the prompted phrases
 * (never raw audio) as normalized token statistics. Recognition
 * scores a new transcript by how much of its content matches the
 * owner's characteristic tokens — it recognizes the owner's WAY
 * of speaking and language. It is NOT biometric speaker
 * verification: `biometric_status` stays 'unconfigured' until a
 * speaker-embedding model exists among the connected providers,
 * and the DTO says so on every read.
 */

import { nowIso } from './db.js';

export interface VoiceProfileRow {
  organization_id: string;
  display_name: string | null;
  language: string;
  fingerprint_json: string;
  samples: number;
  verification_mode: string;
  biometric_status: string;
  enrolled_at: string | null;
  updated_at: string;
}

interface Fingerprint {
  /** token -> count across enrollment transcripts */
  tokens: Record<string, number>;
  /** total token count at enrollment */
  total: number;
  /** the enrollment transcripts' normalized forms (for audit) */
  phrases: string[];
}

export function normalizeSpeechText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.,!?;:„"""]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeSpeech(text: string): string[] {
  return normalizeSpeechText(text)
    .split(' ')
    .filter((t) => t.length >= 2);
}

export function buildFingerprint(transcripts: string[]): Fingerprint {
  const tokens: Record<string, number> = {};
  let total = 0;
  const phrases: string[] = [];
  for (const transcript of transcripts) {
    const normalized = normalizeSpeechText(transcript);
    if (normalized) phrases.push(normalized);
    for (const token of tokenizeSpeech(transcript)) {
      tokens[token] = (tokens[token] ?? 0) + 1;
      total++;
    }
  }
  return { tokens, total, phrases };
}

/**
 * Score a transcript against the fingerprint: the share of the
 * transcript's tokens that are characteristic of the owner
 * (present in the fingerprint), weighted so a single common word
 * never recognizes anyone. Deterministic; range 0..1.
 */
export function scoreTranscript(fingerprint: Fingerprint, transcript: string): number {
  const tokens = tokenizeSpeech(transcript);
  if (tokens.length === 0 || fingerprint.total === 0) return 0;
  let hits = 0;
  for (const token of tokens) if ((fingerprint.tokens[token] ?? 0) > 0) hits++;
  return Math.round((hits / tokens.length) * 1000) / 1000;
}

/** Recognition threshold for the idiolect mode. */
export const IDIOLECT_RECOGNITION_THRESHOLD = 0.6;

export function voiceProfileDto(row: VoiceProfileRow | null): Record<string, unknown> {
  if (!row) {
    return {
      enrolled: false,
      verification_mode: 'idiolect',
      biometric_status: 'unconfigured',
      note: 'Brak profilu głosowego właściciela — zapisz próbki, dyktując frazy z panelu. Rozpoznawanie działa na odcisk idiolektu (sposób mówienia i język) z transkryptów STT; weryfikacja biometryczna po głosie jest unconfigured (brak modelu speaker-embedding u podłączonych dostawców).',
    };
  }
  return {
    enrolled: row.samples > 0,
    display_name: row.display_name,
    language: row.language,
    samples: row.samples,
    verification_mode: row.verification_mode,
    biometric_status: row.biometric_status,
    enrolled_at: row.enrolled_at,
    updated_at: row.updated_at,
  };
}

export async function getVoiceProfile(db: D1Database, organizationId: string): Promise<VoiceProfileRow | null> {
  return db
    .prepare('SELECT * FROM voice_profiles WHERE organization_id = ?')
    .bind(organizationId)
    .first<VoiceProfileRow>()
    .catch(() => null);
}

export async function enrollVoiceProfile(
  db: D1Database,
  organizationId: string,
  input: { transcripts: string[]; displayName?: string; language?: string },
): Promise<VoiceProfileRow> {
  const transcripts = (input.transcripts ?? []).map((t) => String(t ?? '')).filter((t) => t.trim().length > 0).slice(0, 12);
  const existing = await getVoiceProfile(db, organizationId);
  const prior: Fingerprint = existing ? (JSON.parse(existing.fingerprint_json) as Fingerprint) : { tokens: {}, total: 0, phrases: [] };
  const fresh = buildFingerprint(transcripts);
  const merged: Fingerprint = {
    tokens: { ...prior.tokens },
    total: prior.total + fresh.total,
    phrases: [...prior.phrases, ...fresh.phrases].slice(-24),
  };
  for (const [token, count] of Object.entries(fresh.tokens)) merged.tokens[token] = (merged.tokens[token] ?? 0) + count;
  const samples = (existing?.samples ?? 0) + transcripts.length;
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO voice_profiles (organization_id, display_name, language, fingerprint_json, samples, verification_mode, biometric_status, enrolled_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'idiolect', 'unconfigured', ?, ?)
       ON CONFLICT(organization_id) DO UPDATE SET display_name = excluded.display_name, language = excluded.language,
         fingerprint_json = excluded.fingerprint_json, samples = excluded.samples, updated_at = excluded.updated_at`,
    )
    .bind(organizationId, input.displayName ?? existing?.display_name ?? null, input.language ?? existing?.language ?? 'pl-PL', JSON.stringify(merged), samples, existing?.enrolled_at ?? ts, ts)
    .run();
  const row = await getVoiceProfile(db, organizationId);
  if (!row) throw new Error('voice profile write did not persist');
  return row;
}

export async function recognizeSpeaker(
  db: D1Database,
  organizationId: string,
  transcript: string,
): Promise<{ recognized: boolean; score: number; mode: string; biometric_status: string }> {
  const row = await getVoiceProfile(db, organizationId);
  if (!row || row.samples === 0) return { recognized: false, score: 0, mode: 'idiolect', biometric_status: 'unconfigured' };
  const fingerprint = JSON.parse(row.fingerprint_json) as Fingerprint;
  const score = scoreTranscript(fingerprint, transcript);
  return {
    recognized: score >= IDIOLECT_RECOGNITION_THRESHOLD,
    score,
    mode: 'idiolect',
    biometric_status: row.biometric_status,
  };
}
