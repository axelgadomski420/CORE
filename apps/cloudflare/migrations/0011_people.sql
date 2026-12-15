-- RADAR Cloudflare edition (Stage CF-8c) — learning about people,
-- strictly inside one organization, and the Brain decision log.
-- Design: docs/CF8_BRAIN_DESIGN.md §2 and §3.8.
--
-- Rules enforced here and in src/people.ts:
--  - every row carries organization_id; there is no cross-org query;
--  - every fact carries provenance (source_kind, source refs, times)
--    and a confidence capped per source kind (caps live in code);
--  - inference is always a candidate (assertion_state) with a
--    review_after date, never a sensitive category;
--  - sensitive facts exist only from an explicit statement or an
--    authorized explicit correction;
--  - hard deletion removes the person and all child rows; only an
--    HMAC tombstone of the external reference remains, so a silent
--    re-import of the same person is refused during suppression.

CREATE TABLE persons (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','archived','deletion_pending')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX persons_org_idx ON persons (organization_id, updated_at DESC);

CREATE TABLE person_external_ids (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  external_ref TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, application_id, external_ref)
);
CREATE INDEX person_external_ids_person_idx ON person_external_ids (organization_id, person_id);

CREATE TABLE person_aliases (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  alias_kind TEXT NOT NULL CHECK (alias_kind IN ('name','nickname','handle','other')),
  source_kind TEXT NOT NULL,
  source_ref TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (organization_id, person_id, alias_kind, alias)
);

CREATE TABLE person_facts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  predicate TEXT NOT NULL,
  value_json TEXT NOT NULL,
  normalized_value TEXT NOT NULL DEFAULT '',
  sensitivity TEXT NOT NULL DEFAULT 'standard'
    CHECK (sensitivity IN ('standard','sensitive')),
  assertion_state TEXT NOT NULL
    CHECK (assertion_state IN ('asserted','candidate','contested')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','superseded','deleted')),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'explicit_statement','explicit_correction','application_event',
    'mission_outcome','feedback','inference','import'
  )),
  source_application_id TEXT,
  source_actor_id TEXT,
  source_ref TEXT,
  source_event_id TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  review_after TEXT,
  superseded_by TEXT REFERENCES person_facts (id),
  inference_method TEXT,
  inference_version TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX person_facts_current_idx
  ON person_facts (organization_id, person_id, predicate, status, recorded_at DESC);
CREATE INDEX person_facts_source_event_idx
  ON person_facts (organization_id, source_event_id);

CREATE TABLE person_preferences (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  preference_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  is_explicit INTEGER NOT NULL CHECK (is_explicit IN (0,1)),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  source_kind TEXT NOT NULL,
  source_application_id TEXT,
  source_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','superseded','deleted')),
  superseded_by TEXT REFERENCES person_preferences (id),
  observed_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  review_after TEXT
);
CREATE UNIQUE INDEX person_preferences_one_active_idx
  ON person_preferences (organization_id, person_id, preference_key)
  WHERE status = 'active';

CREATE TABLE person_interactions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES persons (id) ON DELETE CASCADE,
  application_id TEXT,
  api_key_id TEXT,
  event_type TEXT NOT NULL,
  related_type TEXT,
  related_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  source_kind TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX person_interactions_person_time_idx
  ON person_interactions (organization_id, person_id, occurred_at DESC);

CREATE TABLE person_deletion_tombstones (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  external_ref_hmac TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  suppress_until TEXT NOT NULL,
  UNIQUE (organization_id, application_id, external_ref_hmac)
);

-- Export requests are accounted (counts only) — the export itself is
-- generated in the response and never stored as a second copy of the
-- profile (design §2.2).
CREATE TABLE person_export_requests (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  requested_by_application_id TEXT,
  requested_by_key_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed','failed')),
  record_counts_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

-- Brain decisions (design §3.8): registered decision types only,
-- deterministic rules, full trace. A decision NEVER executes
-- anything — execution stays with tasks, approvals and CF-7 gates.
CREATE TABLE brain_decisions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  decision_type TEXT NOT NULL,
  request_json TEXT NOT NULL,
  decision_json TEXT,
  rationale_codes_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL,
  abstained INTEGER NOT NULL DEFAULT 0 CHECK (abstained IN (0,1)),
  model_used INTEGER NOT NULL DEFAULT 0 CHECK (model_used IN (0,1)),
  rules_version TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX brain_decisions_org_idx ON brain_decisions (organization_id, created_at DESC);
