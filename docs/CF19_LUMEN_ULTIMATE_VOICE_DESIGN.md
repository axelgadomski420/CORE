# CF-19 — LUMEN ULTIMATE + Voice Presence (2026-12-15)

Owner directive (2026-12-15): raise the UI to an own, ultimate
style; in this app you do not only type to a chatbot — you TALK
to it; make voice conversations comfortable WITHOUT covering the
app; CORE should be callable by a spoken command; CORE should
recognize the owner's voice/language.

## 1. LUMEN ULTIMATE — the ownable style

LUMEN (CF-13) grows into LUMEN ULTIMATE: a named, documented
design language of CORE (SALDO keeps its own LUMEN variant).

Signature elements (the recognisable assets):

1. **The living signal line** — the brain-signal line fed by real
   Mission Control data (kept from CF-13).
2. **The voice halo** — a ring of light around the voice orb in
   the dock; its state IS the conversation state: calm breathing
   (idle), brightening pulse (listening), flowing wave (CORE
   speaking). Pure CSS, driven by `data-state` on the dock; no
   fake animation when nothing is happening — the halo follows
   the real recognition/playback state.
3. **The light dock** — a slim glass bar that never covers the
   app: content scrolls above it, every view stays usable while
   talking.
4. **Light typography for numbers** (kept) and the decision seal
   (kept).

Note on "patent": a UI style is protected in practice as a
trade dress / registered design / trademark — a filing is a
lawyer + UPRP matter for the owner. What this increment does is
make the style distinctive, named and documented, i.e. an asset
that CAN be protected.

## 2. Voice Presence — talk from anywhere, app stays visible

A persistent voice dock on every view:

- orb button (tap: listen; tap again: stop), live transcript
  chip, CORE's spoken reply through the existing server-voice
  pipeline with barge-in (any new tap/utterance cuts playback);
- non-command speech goes to the chat turn pipeline (a session
  is auto-started in voice mode when none exists);
- the dock is slim and fixed; the app content gets bottom
  padding — nothing is overlaid, no full-screen call screen.

## 3. Spoken commands (deterministic, Polish)

`src/voice-commands.ts` — one parser, mirrored in the PWA for
instant UI actions:

- `zadzwoń do <nazwa|numer>` / `połącz z …` → call intent:
  checks telephony status and answers honestly (the SIP bridge
  is CF-14 scope; without it CORE says calls are not wired yet
  and shows the numbers panel) — never fakes a call;
- `pokaż <widok>` (misje / zatwierdzenia / panel / pamięć /
  integracje / numery / czat) → switches the view;
- `ile mam minut` / `ile mam agentów` → live balance readout;
- `co czeka na akceptację` → approvals count + view;
- `czego się nauczyłeś` → latest learn cycle readout;
- a leading `core` / `hej core` wake word is stripped before
  parsing, so "CORE, zadzwoń do…" works as a spoken command.

## 4. Owner voice profile — honest recognition

CORE recognizes the owner at two levels, labelled truthfully:

- **Idiolect fingerprint (built)**: the owner enrolls by
  dictating the prompted phrases; their STT transcripts are
  stored normalized (migration 0022 `voice_profiles`) as the
  owner's phrase/token fingerprint plus language (pl-PL).
  Recognition scores a new transcript against the fingerprint
  (characteristic token overlap) and reports
  `mode: 'idiolect'` with a score — this recognizes the owner's
  WAY of speaking and language, it is NOT biometrics.
- **Biometric voiceprint (slot, `unconfigured`)**: true speaker
  verification needs a speaker-embedding model, which none of
  the connected free providers exposes today. The profile table
  and API carry the `biometric_status` field so the upgrade is
  data-ready; until a model is wired, the field honestly reads
  `unconfigured` and nothing claims otherwise.

Enrollment and recognition run over the existing STT pipeline
(Groq Whisper → Google → Parakeet); enrollment stores
TRANSCRIPTS, not raw audio.

## 5. Data & routes

- Migration 0022: `voice_profiles` (one per organization).
- `GET /v1/core/voice-profile` (core:read),
  `POST /v1/core/voice-profile/enroll` (core:write) with
  `{transcripts: string[]}`,
  `POST /v1/core/voice-profile/recognize` (core:write) with
  `{transcript}` → `{recognized, score, mode}`.
- `src/voice-commands.ts` (pure parser) and
  `src/voice-profile.ts` (fingerprint math, deterministic).
