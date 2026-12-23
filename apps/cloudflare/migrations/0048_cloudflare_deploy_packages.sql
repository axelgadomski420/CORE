-- CF-34 (narzędzie deployu Cloudflare wewnątrz CORE, specyfikacja
-- ~/workspace/core-dostepy-2026-12-23/SPEC-DEPLOY-CORE.md):
-- paczki skryptów parkowane na czas oczekiwania na akceptację
-- właściciela.
--
-- Narzędzie cloudflare_worker_deploy NIGDY nie wykonuje się od
-- razu: wywołanie zapisuje paczkę tutaj (status 'pending') i
-- dokłada wiersz pending_approvals o kind 'cloudflare_deploy'.
-- Tryb wykonania to „CORE decyduje — Muse wykonuje" (korekta
-- właściciela 2026-12-23 14:35): akceptacja właściciela
-- (src/approvals.ts) wyłącznie oznacza paczkę jako 'approved',
-- a prawdziwy deploy wykonuje środowisko Muse skryptem
-- scripts/execute_approved_deploys.py poświadczeniami z sejfu
-- właściciela — Worker CORE nie trzyma żadnego tokenu
-- Cloudflare. Wykonawca przyjmuje wyłącznie paczki 'approved',
-- weryfikuje script_text wobec content_sha256 zatwierdzonego
-- przez właściciela i po wykonaniu (albo porażce) CZYŚCI
-- script_text — zostaje hash i rozmiar jako ślad audytowy,
-- baza nie jest archiwum kodu, a paczka nie wykona się dwa razy.
CREATE TABLE IF NOT EXISTS cloudflare_deploy_packages (
  id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  script_name TEXT NOT NULL,
  script_text TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cf_deploy_packages_approval
  ON cloudflare_deploy_packages (approval_id);
