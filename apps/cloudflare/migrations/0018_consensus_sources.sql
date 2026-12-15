-- ============================================================ CF-10b
-- CONSENSUS + SOURCE REDUNDANCY (design §1, §6).
--
-- consensus_runs / consensus_votes: parallel production with
--   recorded votes — a consensus without recorded votes does not
--   exist. producer_kind: 'model' | 'validator' (the deterministic
--   validator is the default third voice: free and genuinely
--   independent of the models). family records the model family so
--   the same-family discount rule can be applied and audited.
-- consensus_day: the daily cap on FULL (3-voice) consensus per
--   organization; past the cap, steps degrade to the reduced
--   variant with a flag, never silently to a single production.
-- source_origins: independence of watch sources. Two sources in
--   one origin_group count as ONE source for critical claims;
--   authority 'authoritative_single' marks registers that are
--   single-source by nature (e.g. KRS for company data).
CREATE TABLE consensus_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  mission_id TEXT,
  step_id TEXT,
  task_type TEXT NOT NULL DEFAULT 'generic',
  mode TEXT NOT NULL CHECK (mode IN ('reduced','full')),
  outcome TEXT NOT NULL CHECK (outcome IN ('unanimous','majority','escalated','abstain')),
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX consensus_runs_org_idx ON consensus_runs (org_id, created_at DESC);

CREATE TABLE consensus_votes (
  id TEXT PRIMARY KEY,
  consensus_run_id TEXT NOT NULL REFERENCES consensus_runs (id),
  producer_kind TEXT NOT NULL CHECK (producer_kind IN ('model','validator')),
  producer_id TEXT NOT NULL,
  model TEXT,
  tier TEXT,
  family TEXT,
  result_hash TEXT NOT NULL,
  findings_hash TEXT NOT NULL,
  neurons INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX consensus_votes_run_idx ON consensus_votes (consensus_run_id);

CREATE TABLE consensus_day (
  day TEXT NOT NULL,
  org_id TEXT NOT NULL,
  full_consensus_used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, org_id)
);

CREATE TABLE source_origins (
  source_id TEXT PRIMARY KEY,
  origin_group TEXT NOT NULL,
  authority TEXT NOT NULL DEFAULT 'standard' CHECK (authority IN ('standard','authoritative_single'))
);
