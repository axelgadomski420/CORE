-- CORE CF-19 (LUMEN ULTIMATE + Voice Presence): the owner
-- voice profile. One profile per organization. Enrollment stores
-- STT TRANSCRIPTS of the prompted phrases (never raw audio) as
-- the owner's idiolect fingerprint: normalized token statistics
-- used to recognize the owner's way of speaking and language.
-- This is NOT biometrics — biometric_status stays 'unconfigured'
-- until a speaker-embedding model is wired (none of the
-- connected free providers exposes one today).

CREATE TABLE voice_profiles (
  organization_id TEXT PRIMARY KEY,
  display_name TEXT,
  language TEXT NOT NULL DEFAULT 'pl-PL',
  fingerprint_json TEXT NOT NULL DEFAULT '{}',
  samples INTEGER NOT NULL DEFAULT 0,
  verification_mode TEXT NOT NULL DEFAULT 'idiolect',
  biometric_status TEXT NOT NULL DEFAULT 'unconfigured',
  enrolled_at TEXT,
  updated_at TEXT NOT NULL
);
