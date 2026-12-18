import { GOOGLE_STT_MODEL, GOOGLE_TTS_MODEL, GOOGLE_TTS_VOICE_CORE, GOOGLE_TTS_VOICE_HALO, NVIDIA_STT_MODEL, NVIDIA_TTS_MODEL, synthesizeSpeechGoogle, synthesizeSpeechNvidia, transcribeAudio, transcribeAudioGoogle, transcribeAudioNvidia, type GoogleTtsPersona } from './egress.js';
import { ProviderError, type Env } from './providers.js';
import { recordUsage } from './llm-optimizer.js';

/**
 * Server-side voice (the VoiceProvider interface).
 *
 * Speech-to-text: THREE real adapters behind one chain (Groq →
 * Google → NVIDIA), all verified against the providers' public
 * documentation and all called through the egress gateway:
 *  - Groq Whisper — POST https://api.groq.com/openai/v1/audio/transcriptions,
 *    multipart, models whisper-large-v3-turbo / whisper-large-v3.
 *  - Google Cloud Speech — POST https://speech.googleapis.com/v1/speech:recognize,
 *    JSON + base64 audio, pl-PL first-class, Google Cloud terms.
 *  - NVIDIA Parakeet TDT 0.6b (25 European locales) — POST
 *    https://{function-id}.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions,
 *    multipart (`file`, `language`), the same NVIDIA_API_KEY as
 *    the chat provider, NVIDIA trial terms (testing/evaluation
 *    only — see src/egress.ts).
 * Without any key the chain reports `unconfigured` — it never
 * invents a transcript; the PWA then falls back to the browser
 * Web Speech recognition, labelled as browser voice.
 *
 * Text-to-speech: Google Cloud TTS is the primary server adapter
 * (POST https://texttospeech.googleapis.com/v1/text:synthesize —
 * it speaks Polish natively, which settles the CF-11 `unconfigured`
 * slot for real). The voice generation is Chirp 3: HD (owner
 * decision 2026-12-18): CORE speaks with the male Charon voice,
 * the HALO persona with the female Kore voice, and a refused
 * Chirp voice automatically retries once on its Wavenet
 * counterpart (G/F) inside the Google adapter. NVIDIA Magpie
 * stays behind it as a fallback (trial terms; no documented
 * Polish voice — Chatterbox, which has pl-PL, is selectable via
 * env, HTTP path unverified). When every server adapter is
 * absent or refuses, the PWA keeps using the browser's pl-PL
 * synthesis, labelled as browser voice.
 */

export interface VoiceTranscriptionResult {
  status: 'ok' | 'unconfigured';
  text?: string;
  provider?: string;
  model?: string;
  error?: string;
}

export interface VoiceSynthesisResult {
  status: 'ok' | 'unconfigured' | 'failed';
  audio?: Uint8Array;
  contentType?: string;
  provider?: string;
  model?: string;
  /** The concrete voice that spoke (after any fallback), when the
   * adapter reports it — e.g. pl-PL-Chirp3-HD-Charon, or
   * pl-PL-Wavenet-G when the Wavenet fallback carried the call. */
  voice?: string;
  error?: string;
}

export interface VoiceStatus {
  status: 'unconfigured' | 'unverified_live';
  provider?: string;
  model?: string;
  /** Configured primary voice (CORE persona), when applicable. */
  voice?: string;
  /** Configured HALO-persona voice, when applicable. */
  haloVoice?: string;
  note?: string;
}

export interface VoiceProvider {
  readonly name: string;
  transcribe(
    env: Env,
    ctx: { organizationId: string; actorId: string },
    audio: { bytes: Uint8Array; filename: string; contentType: string; language?: string },
  ): Promise<VoiceTranscriptionResult>;
  synthesize(
    env: Env,
    ctx: { organizationId: string; actorId: string },
    input: { text: string; language?: string; voice?: string; persona?: GoogleTtsPersona; ssml?: string },
  ): Promise<VoiceSynthesisResult>;
  transcribeStatus(env: Env): VoiceStatus;
  synthesizeStatus(env: Env): VoiceStatus;
}

export const GROQ_STT_MODEL = 'whisper-large-v3-turbo';

function egressCtx(ctx: { organizationId: string; actorId: string }, purpose: string) {
  return { organizationId: ctx.organizationId, actorType: 'api_key' as const, actorId: ctx.actorId, purpose };
}

/** The composite provider the Worker serves: STT runs Groq
 * Whisper → Google Cloud Speech → NVIDIA Parakeet; TTS runs
 * Google Cloud TTS (the real Polish voice) → NVIDIA Magpie. */
export class CoreVoiceProvider implements VoiceProvider {
  readonly name = 'core-voice';

  async transcribe(
    env: Env,
    ctx: { organizationId: string; actorId: string },
    audio: { bytes: Uint8Array; filename: string; contentType: string; language?: string },
  ): Promise<VoiceTranscriptionResult> {
    const errors: string[] = [];
    let emptyResult: VoiceTranscriptionResult | null = null;
    const adapters: { configured: boolean; provider: string; model: string; run: () => Promise<{ text: string }> }[] = [
      {
        configured: Boolean(env.GROQ_API_KEY),
        provider: 'groq',
        model: GROQ_STT_MODEL,
        run: () =>
          transcribeAudio(env, egressCtx(ctx, 'core_voice_transcription'), {
            audio: audio.bytes,
            filename: audio.filename,
            contentType: audio.contentType,
            modelId: GROQ_STT_MODEL,
            ...(audio.language ? { language: audio.language } : {}),
          }),
      },
      {
        configured: Boolean(env.GOOGLE_CLOUD_API_KEY),
        provider: 'google',
        model: GOOGLE_STT_MODEL,
        run: () =>
          transcribeAudioGoogle(env, egressCtx(ctx, 'core_voice_transcription'), {
            audio: audio.bytes,
            filename: audio.filename,
            contentType: audio.contentType,
            ...(audio.language ? { language: audio.language } : {}),
          }),
      },
      {
        configured: Boolean(env.NVIDIA_API_KEY),
        provider: 'nvidia',
        model: NVIDIA_STT_MODEL,
        run: () =>
          transcribeAudioNvidia(env, egressCtx(ctx, 'core_voice_transcription'), {
            audio: audio.bytes,
            filename: audio.filename,
            contentType: audio.contentType,
            ...(audio.language ? { language: audio.language } : {}),
          }),
      },
    ];
    for (const adapter of adapters) {
      if (!adapter.configured) continue;
      try {
        const result = await adapter.run();
        if (result.text.trim().length > 0) {
          await recordUsage(env.DB, {
            organizationId: ctx.organizationId,
            provider: adapter.provider,
            model: adapter.model,
            agentName: 'core-voice',
            status: errors.length > 0 ? 'fallback' : 'ok',
          });
          return { status: 'ok', text: result.text, provider: adapter.provider, model: adapter.model };
        }
        // An empty transcript (silence) is not an error — but a
        // later adapter may still hear something, so keep going
        // and only settle for empty when every adapter agrees.
        emptyResult = { status: 'ok', text: '', provider: adapter.provider, model: adapter.model };
      } catch (e) {
        errors.push(`${adapter.provider}: ${e instanceof Error ? e.message : String(e)}`);
        await recordUsage(env.DB, {
          organizationId: ctx.organizationId,
          provider: adapter.provider,
          model: adapter.model,
          agentName: 'core-voice',
          status: 'error',
          errorMessage: e instanceof Error ? e.message : String(e),
        });
      }
    }
    if (emptyResult) return emptyResult;
    if (errors.length > 0) {
      throw new ProviderError('provider_error', `server-side speech-to-text failed on every configured adapter (${errors.join('; ')})`);
    }
    return {
      status: 'unconfigured',
      error: 'unconfigured: no STT key is set (GROQ_API_KEY / GOOGLE_CLOUD_API_KEY / NVIDIA_API_KEY), so server-side speech-to-text is unavailable. The CORE PWA falls back to the browser Web Speech recognition (pl-PL) — labelled as browser voice, never as a server transcript.',
    };
  }

  async synthesize(
    env: Env,
    ctx: { organizationId: string; actorId: string },
    input: { text: string; language?: string; voice?: string; persona?: GoogleTtsPersona; ssml?: string },
  ): Promise<VoiceSynthesisResult> {
    const errors: string[] = [];
    if (env.GOOGLE_CLOUD_API_KEY) {
      try {
        const result = await synthesizeSpeechGoogle(env, egressCtx(ctx, 'core_voice_synthesis'), input);
        await recordUsage(env.DB, { organizationId: ctx.organizationId, provider: 'google', model: GOOGLE_TTS_MODEL, agentName: 'core-voice', status: 'ok' });
        return { status: 'ok', audio: result.audio, contentType: result.contentType, provider: 'google', model: GOOGLE_TTS_MODEL, voice: result.voice };
      } catch (e) {
        if (e instanceof ProviderError && e.code === 'egress_payload_denied') {
          return { status: 'failed', provider: 'google', model: GOOGLE_TTS_MODEL, error: e.message };
        }
        errors.push(`google: ${e instanceof Error ? e.message : String(e)}`);
        await recordUsage(env.DB, { organizationId: ctx.organizationId, provider: 'google', model: GOOGLE_TTS_MODEL, agentName: 'core-voice', status: 'error', errorMessage: e instanceof Error ? e.message : String(e) });
      }
    }
    if (env.NVIDIA_API_KEY) {
      try {
        const result = await synthesizeSpeechNvidia(env, egressCtx(ctx, 'core_voice_synthesis'), input);
        await recordUsage(env.DB, { organizationId: ctx.organizationId, provider: 'nvidia', model: NVIDIA_TTS_MODEL, agentName: 'core-voice', status: errors.length > 0 ? 'fallback' : 'ok' });
        return { status: 'ok', audio: result.audio, contentType: result.contentType, provider: 'nvidia', model: NVIDIA_TTS_MODEL };
      } catch (e) {
        if (e instanceof ProviderError && e.code === 'unconfigured') {
          return { status: 'unconfigured', error: e.message };
        }
        errors.push(`nvidia: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (errors.length > 0) {
      return { status: 'failed', error: `server-side text-to-speech failed on every configured adapter (${errors.join('; ')})` };
    }
    return {
      status: 'unconfigured',
      error: 'unconfigured: no TTS key is set (GOOGLE_CLOUD_API_KEY / NVIDIA_API_KEY), so server-side text-to-speech is unavailable. The CORE PWA uses the browser Web Speech synthesis (pl-PL) — labelled as browser voice.',
    };
  }

  transcribeStatus(env: Env): VoiceStatus {
    if (env.GROQ_API_KEY) return { status: 'unverified_live', provider: 'groq', model: GROQ_STT_MODEL, note: 'Fallbacks configured: Google Cloud Speech, then NVIDIA Parakeet (whichever keys are set)' };
    if (env.GOOGLE_CLOUD_API_KEY) return { status: 'unverified_live', provider: 'google', model: GOOGLE_STT_MODEL, note: 'Google Cloud terms; free quota 60 minutes/month' };
    if (env.NVIDIA_API_KEY) return { status: 'unverified_live', provider: 'nvidia', model: NVIDIA_STT_MODEL, note: 'NVIDIA trial terms: testing/evaluation only' };
    return { status: 'unconfigured', note: 'No STT key (GROQ_API_KEY / GOOGLE_CLOUD_API_KEY / NVIDIA_API_KEY) — the PWA uses browser Web Speech recognition (pl-PL)' };
  }

  synthesizeStatus(env: Env): VoiceStatus {
    if (env.GOOGLE_CLOUD_API_KEY) {
      return {
        status: 'unverified_live',
        provider: 'google',
        model: GOOGLE_TTS_MODEL,
        voice: env.GOOGLE_TTS_VOICE ?? GOOGLE_TTS_VOICE_CORE,
        haloVoice: env.GOOGLE_TTS_VOICE_HALO ?? GOOGLE_TTS_VOICE_HALO,
        note: 'Google Cloud TTS speaks Polish (pl-PL) natively. Voice generation: Chirp 3: HD (owner decision 2026-12-18) — CORE speaks with the Polish MALE voice pl-PL-Chirp3-HD-Charon, the HALO persona with the FEMALE pl-PL-Chirp3-HD-Kore (overrides: GOOGLE_TTS_VOICE / GOOGLE_TTS_VOICE_HALO); a refused Chirp voice automatically falls back to its Wavenet counterpart (G male / F female). Free quota 1M Chirp 3: HD / 4M Wavenet characters a month, Google Cloud terms (no training on customer content).',
      };
    }
    if (env.NVIDIA_API_KEY) {
      return {
        status: 'unverified_live',
        provider: 'nvidia',
        model: NVIDIA_TTS_MODEL,
        note: 'NVIDIA trial terms: testing/evaluation only. Magpie documents no Polish voice — but Chatterbox TTS Multilingual (also NVIDIA-hosted) does speak pl-PL: select it with NVIDIA_TTS_FUNCTION_ID + NVIDIA_TTS_MAX_CHARS=500; its hosted access is documented as gRPC-only, so the HTTP path is verified live only at deploy. The PWA falls back to browser synthesis on any refusal.',
      };
    }
    return {
      status: 'unconfigured',
      voice: env.GOOGLE_TTS_VOICE ?? GOOGLE_TTS_VOICE_CORE,
      haloVoice: env.GOOGLE_TTS_VOICE_HALO ?? GOOGLE_TTS_VOICE_HALO,
      note: 'No server-side TTS key (GOOGLE_CLOUD_API_KEY / NVIDIA_API_KEY missing). Speech output uses the browser Web Speech synthesis in the PWA. Configured server voices, ready the moment the key lands: CORE pl-PL-Chirp3-HD-Charon (male), HALO persona pl-PL-Chirp3-HD-Kore (female), Wavenet G/F as automatic fallback.',
    };
  }
}

export const voiceProvider: VoiceProvider = new CoreVoiceProvider();
