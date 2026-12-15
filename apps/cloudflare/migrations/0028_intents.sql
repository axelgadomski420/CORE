-- CF-25 Język Intencji (docs/INTENT_LANGUAGE.md): one row per intent
-- spoken or typed by a human. The row is the intent's evidence: the raw
-- sentence, the parse mode that understood it, the plan shown before
-- execution (zapowiedź skutku), the proof returned by handlers after
-- execution, and the undo trail. Statuses mirror the lifecycle in the
-- spec §5; a proof exists only as proof_json written by a handler that
-- returned a real record id — the engine never fabricates one.
CREATE TABLE intent_requests (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  api_key_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'text' CHECK (source IN ('text', 'voice')),
  raw_text TEXT NOT NULL,
  parse_mode TEXT NOT NULL DEFAULT 'rules' CHECK (parse_mode IN ('rules', 'model', 'rules+model')),
  status TEXT NOT NULL DEFAULT 'parsed'
    CHECK (status IN ('ambiguous', 'awaiting_approval', 'executed', 'rejected', 'undone', 'failed', 'unrecognized')),
  plan_json TEXT,
  proof_json TEXT,
  undo_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_at TEXT,
  executed_at TEXT
);
CREATE INDEX intent_requests_org_idx ON intent_requests (organization_id, status, created_at DESC);
