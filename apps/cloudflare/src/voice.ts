import { transcribeAudio } from './egress.js';
import { ProviderError, type Env } from './providers.js';

/**
 * CF-11 — server-side voice (the VoiceProvider interface).
 *
 * Speech-to-text: the Groq Whisper adapter is REAL — the endpoint
 * and models were verified in Groq's public Speech-to-Text
 * documentation on 2026-12-15 (POST
 * https://api.groq.com/openai/v1/audio/transcriptions, multipart,
 * models whisper-large-v3-turbo / whisper-large-v3) and the call
 * goes through the egress gateway like every other network exit.
 * Without GROQ_API_KEY the adapter reports `unconfigured` — it
 * never invents a transcript.
 *
 * Text-to-speech: NO server adapter is wired in this slice. No
 * provider's TTS endpoint was verified for Polish output quality,
 * and an invented endpoint would violate this project's rule. The
 * interface reserves the slot with an honest `unconfigured`
 * status; the WORKING speech output today is the browser's
 * Web Speech synthesis (pl-PL) in the CORE PWA, which the PWA
 * labels as browser voice.
 */

export interface VoiceTranscriptionResult {
  status: 'ok' | 'unconfigured';
  text?: string;
  provider?: string;
  model?: string;
  error?: string;
}

export interface VoiceProvider {
  readonly name: string;
  transcribe(
    env: Env,
    ctx: { organizationId: string; actorId: string },
    audio: { bytes: Uint8Array; filename: string; contentType: string; language?: string },
  ): Promise<VoiceTranscriptionResult>;
  synthesizeStatus(): { status: 'unconfigured'; note: string };
}

export const GROQ_STT_MODEL = 'whisper-large-v3-turbo';

export class GroqWhisperVoiceProvider implements VoiceProvider {
  readonly name = 'groq-whisper';

  async transcribe(
    env: Env,
    ctx: { organizationId: string; actorId: string },
    audio: { bytes: Uint8Array; filename: string; contentType: string; language?: string },
  ): Promise<VoiceTranscriptionResult> {
    if (!env.GROQ_API_KEY) {
      return {
        status: 'unconfigured',
        error: 'unconfigured: GROQ_API_KEY is not set, so server-side speech-to-text is unavailable. The CORE PWA falls back to the browser Web Speech recognition (pl-PL) — labelled as browser voice, never as a server transcript.',
      };
    }
    try {
      const result = await transcribeAudio(
        env,
        { organizationId: ctx.organizationId, actorType: 'api_key', actorId: ctx.actorId, purpose: 'core_voice_transcription' },
        { audio: audio.bytes, filename: audio.filename, contentType: audio.contentType, modelId: GROQ_STT_MODEL, ...(audio.language ? { language: audio.language } : {}) },
      );
      return { status: 'ok', text: result.text, provider: 'groq', model: GROQ_STT_MODEL };
    } catch (e) {
      if (e instanceof ProviderError && e.code === 'unconfigured') {
        return { status: 'unconfigured', error: e.message };
      }
      throw e;
    }
  }

  synthesizeStatus(): { status: 'unconfigured'; note: string } {
    return {
      status: 'unconfigured',
      note: 'No server-side TTS adapter is wired in CF-11 (no provider endpoint verified for Polish output). Speech output uses the browser Web Speech synthesis in the PWA.',
    };
  }
}

export const voiceProvider: VoiceProvider = new GroqWhisperVoiceProvider();
