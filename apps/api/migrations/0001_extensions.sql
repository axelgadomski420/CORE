-- RADAR Phase 2: extensions. pgvector is required by the blueprint (ADR-3);
-- on an instance without the vector extension available this migration fails
-- loudly instead of silently degrading (no fake fallback).
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS vector;
