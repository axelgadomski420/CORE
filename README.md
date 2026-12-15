# CORE

> **Rebranding 2026-12-15:** produkt nazywa się obecnie **CORE** (decyzja właściciela) — gadający asystent i mózg aplikacji, budowany w edycji Cloudflare (`apps/cloudflare`, warstwa CORE / CF-11) na fundamencie dawnego projektu RADAR. Nazwy modułów poniżej (RADAR SEARCH, NEXUS, RADAR WATCH itd.) to nazewnictwo historyczne etapów budowy; bieżąca nazwa produktu to wyłącznie CORE.

Multi-source intelligence platform (etapy historyczne): RADAR SEARCH, NEXUS orchestrator, RADAR
WATCH, RADAR KNOWLEDGE, NEXUS VERIFY, RADAR SOCIAL, RADAR ONION.

**Status: Phase 2 — Foundation (local).** Implemented and tested: monorepo,
design system, auth with TOTP MFA, organizations/RBAC with tenant isolation,
PostgreSQL migrations (pgvector), recorded searches, mission skeletons with
cancellation, a PostgreSQL job-queue worker foundation, and the RADAR HOME
PWA shell. **Not implemented yet:** NEXUS agents (Phase 3), multi-source
search execution (Phase 4), Knowledge/Verify (Phase 5), Watch/Social/Onion
(Phase 6). The UI labels every unimplemented module as planned instead of
faking it. Design and decisions: `docs/` (Phase 1 blueprint).

## Layout

```text
apps/web       React + Vite PWA (RADAR HOME, auth, missions, Control Center)
apps/api       Node + TypeScript modular monolith (REST /v1, OpenAPI)
apps/worker    PostgreSQL job queue foundation (claim/heartbeat/cancel)
packages/contracts  Zod contracts + generated OpenAPI
packages/domain     pure domain logic (scrypt, TOTP, tokens, encryption)
packages/ui         design system (Obsidian/Pearl tokens, components)
packages/i18n       PL/EN messages
infra/              Docker Compose (PostgreSQL+pgvector; Redis optional, off by default)
docs/               Phase 1 blueprint (do not edit without owner approval)
```

## Local development

Prerequisites: Node >= 22, pnpm, PostgreSQL with the `vector` extension
(or Docker for `infra/docker-compose.yml`).

```bash
cp .env.example .env        # fill in real local secrets
pnpm install
pnpm --filter @radar/api db:migrate
pnpm --filter @radar/api dev        # API on :4000
pnpm --filter @radar/worker dev     # worker
pnpm --filter @radar/web dev        # PWA on :5173 (proxies /v1 to :4000)
node scripts/seed-dev.mjs           # optional dev account (local only)
```

## Verification

```bash
pnpm -r build
pnpm -r typecheck
pnpm -r test          # unit + integration (integration needs TEST_DATABASE_URL)
pnpm test:e2e         # HTTP smoke against a real API + PostgreSQL (see tests/e2e)
```

CI (`.github/workflows/ci.yml`) exists locally; note the Phase 0 finding in
that file about the GitHub App Workflows permission.
