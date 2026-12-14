-- RADAR post-Stage-8 audit hardening — hash chain for audit_logs (audit
-- finding G9 / pattern S13, named as a gap since Stage 3).
--
-- Every NEW audit entry commits to the hash of the previous entry:
--   entry_hash = sha256(prev_hash || '|' || canonical(entry fields))
-- A single-row head table holds the current chain tip; writers lock it
-- FOR UPDATE inside the insert statement itself, so concurrent audit
-- writes (API pool, API transactions, worker engine) serialize on that
-- row and the chain can never fork. pgcrypto (migration 0001) provides
-- digest().
--
-- Rows written before this migration keep prev_hash/entry_hash NULL:
-- they are the legacy, non-verifiable prefix. Verification reports them
-- separately and treats any unchained row AFTER the first chained row
-- as a chain break (a writer bypassing the chained insert).

CREATE TABLE audit_chain_head (
  id int PRIMARY KEY CHECK (id = 1),
  last_hash text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Genesis: sha256 of the domain-separated seed string. The TypeScript
-- constant AUDIT_CHAIN_GENESIS_HASH in @radar/domain must equal this.
INSERT INTO audit_chain_head (id, last_hash)
VALUES (1, encode(digest('radar:audit-chain:genesis:v1', 'sha256'), 'hex'));

ALTER TABLE audit_logs ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;
ALTER TABLE audit_logs ADD COLUMN prev_hash text;
ALTER TABLE audit_logs ADD COLUMN entry_hash text;
CREATE INDEX audit_logs_seq_idx ON audit_logs (seq);
