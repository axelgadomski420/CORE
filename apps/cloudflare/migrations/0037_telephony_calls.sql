-- CORE Cloudflare edition (CF-14 stage 1, 2026-12-18) — CALLING
-- on Zadarma webhooks: the call registry, the secretary IVR, PIN
-- authentication, cases and minute settlement.
--
-- Owner requirement (2026-12-18): "w całej aplikacji musi być
-- dzwonienie" — calling must work across the family. Stage 1 is
-- built entirely in CORE on Cloudflare at zero standing cost, on
-- the provider's documented webhook protocol (official API
-- documentation, read 2026-12-18):
--
--   * Zadarma POSTs PBX call notifications (NOTIFY_START,
--     NOTIFY_INTERNAL, NOTIFY_ANSWER, NOTIFY_END,
--     NOTIFY_OUT_START, NOTIFY_OUT_END, NOTIFY_RECORD,
--     NOTIFY_IVR) as form data to one URL; the URL is validated
--     by echoing the `zd_echo` parameter back verbatim.
--   * When API keys are issued, every notification carries a
--     `Signature` header: base64( hex( HMAC-SHA1( secret,
--     event-specific field concatenation ) ) ). No valid
--     signature, no processing — no exceptions.
--   * NOTIFY_START / NOTIFY_IVR responses steer the live call
--     with a JSON instruction (ivr_play, ivr_saydigits,
--     ivr_saynumber, wait_dtmf, redirect, hangup). There is NO
--     free-text TTS in the webhook protocol: spoken menu text is
--     a file generated/uploaded in the Zadarma PBX panel, played
--     by id — hence the ivr_*_file_id settings below.
--
--  1. telephony_settings gains the stage-1 IVR configuration:
--     the owner's forwarding number + PBX extension (menu digit
--     0), and the PBX audio file ids for the menu / case / PIN
--     prompts (all optional; unset means the honest degraded
--     behaviour named in src/telephony.ts, never a fake voice).
--  2. telephony_calls: one row per PBX call (inbound, outbound
--     or internal leg), keyed by the provider's pbx_call_id.
--     Answered duration settles into core_minutes_ledger exactly
--     like a voice session (kind 'session_charge', session_id
--     'zadarma:<pbx_call_id>' — the ledger's (session_id, pool)
--     unique index is the idempotency line, settled_minutes /
--     settled_at on the call row is the first).
--  3. telephony_call_events: every accepted notification, with a
--     dedupe key — provider redeliveries are acknowledged without
--     side effects.
--  4. telephony_cases: a "sprawa" left by phone (menu digit 1 =
--     a case, digit 0 without forwarding = a callback request).
--     HALO and the cockpit read these; nothing here invents a
--     caller's words — a case carries the caller's number, the
--     call and, when the PBX recorded it, the recording reference.
--  5. telephony_pins: DTMF PINs per person (CF-14 design §7:
--     number recognition alone authorizes nothing; actions need
--     the PIN). The hash is HMAC-SHA256 keyed by PEOPLE_HMAC_KEY
--     over (organization, pin) — deterministic within the
--     organization so the IVR can find the person BY the PIN,
--     and unique per organization so one PIN names one person.
--     telephony_pin_attempts: the per-caller lockout counter
--     (3 failures = 15 minutes, per the CF-14 design).

ALTER TABLE telephony_settings ADD COLUMN owner_forward_number TEXT;
ALTER TABLE telephony_settings ADD COLUMN ivr_owner_extension TEXT;
ALTER TABLE telephony_settings ADD COLUMN ivr_menu_file_id TEXT;
ALTER TABLE telephony_settings ADD COLUMN ivr_case_file_id TEXT;
ALTER TABLE telephony_settings ADD COLUMN ivr_pin_file_id TEXT;

CREATE TABLE telephony_calls (
  id TEXT PRIMARY KEY,
  organization_id TEXT,
  provider TEXT NOT NULL DEFAULT 'zadarma',
  pbx_call_id TEXT NOT NULL UNIQUE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
  caller_id TEXT,
  called_did TEXT,
  destination TEXT,
  internal_ext TEXT,
  call_start TEXT,
  answered_at TEXT,
  ended_at TEXT,
  duration_seconds INTEGER,
  disposition TEXT,
  status TEXT NOT NULL DEFAULT 'ringing'
    CHECK (status IN ('ringing','answered','ended','initiated')),
  call_type TEXT CHECK (call_type IN ('landline','mobile')),
  person_id TEXT,
  recognition TEXT NOT NULL DEFAULT 'unknown'
    CHECK (recognition IN ('known_person','registered_number','unknown')),
  ivr_state TEXT,
  ivr_json TEXT NOT NULL DEFAULT '{}',
  call_id_with_rec TEXT,
  settled_minutes INTEGER,
  settled_at TEXT,
  raw_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX telephony_calls_org_idx ON telephony_calls (organization_id, created_at DESC);
CREATE INDEX telephony_calls_caller_idx ON telephony_calls (organization_id, caller_id, created_at DESC);

CREATE TABLE telephony_call_events (
  id TEXT PRIMARY KEY,
  call_id TEXT,
  organization_id TEXT,
  event TEXT NOT NULL,
  pbx_call_id TEXT,
  dedupe_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL DEFAULT '{}',
  received_at TEXT NOT NULL
);
CREATE INDEX telephony_call_events_call_idx ON telephony_call_events (pbx_call_id, received_at);

CREATE TABLE telephony_cases (
  id TEXT PRIMARY KEY,
  organization_id TEXT,
  call_id TEXT,
  caller_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('case','callback_request')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','seen','done')),
  note TEXT,
  call_id_with_rec TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX telephony_cases_org_idx ON telephony_cases (organization_id, status, created_at DESC);

CREATE TABLE telephony_pins (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, person_id),
  UNIQUE (organization_id, pin_hash)
);
CREATE INDEX telephony_pins_org_idx ON telephony_pins (organization_id);

CREATE TABLE telephony_pin_attempts (
  organization_id TEXT NOT NULL,
  caller_id TEXT NOT NULL,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, caller_id)
);
