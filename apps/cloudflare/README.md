# @radar/cloudflare — RADAR Cloudflare edition (slice CF-1)

The monitoring heart of RADAR as a single Cloudflare Worker + D1:

- **Cron Trigger** (`*/15 * * * *`) runs due WATCH checks: fetch →
  SHA-256 → snapshot → diff → deduplicated alert — the Stage 5 rules,
  ported from `apps/worker/src/watch.ts`.
- **HTTP API** (Stage 8 API keys, `rdr_…`, SHA-256 hash + prefix only):
  `GET /healthz`, `GET /readyz`, `GET /v1/sources`,
  `POST /v1/sources/:id/verify`, watch CRUD (`/v1/watch…`),
  `GET /v1/alerts`, `GET /v1/audit/verify` (hash chain, same
  canonicalization as migration 0010 / `@radar/domain`).
- **Providers** (Workers fetch): RSS, web-fetch (URL-rule SSRF guard —
  Workers has no DNS API; the difference vs the Node guard is named in
  `src/providers.ts`), KRS, ELI, BZP, plus CF-1 whole-network adapters:
  GDELT, NBP, Hacker News. Registry-only verified integrations are
  seeded by `migrations/0002_integrations.sql`.

There are **no user sessions in this slice** — API keys are created out
of band (e.g. `wrangler d1 execute`) or by the main stack's integration
admin. See `docs/CLOUDFLARE_ARCHITECTURE.md` for the full mapping, the
free-plan ceilings and every named degradation.

## Local development

```bash
pnpm install
pnpm --filter @radar/cloudflare test        # Miniflare v5 + local fixtures
pnpm --filter @radar/cloudflare typecheck
pnpm --filter @radar/cloudflare dev         # wrangler dev (needs a local D1)
```

The test suite (`test/worker.test.ts`, 15 tests) runs on the
Miniflare v5 API: the Worker is constructed with the config-based
`workers[].config` options (typed `env` binding objects, an inline
module manifest built by esbuild into `.test-dist`), D1 is reached
through `mf.getD1Database('DB')` with migrations 0001+0002 applied
statement-by-statement (D1's `exec()` is line-based), persistence is
isolated in a fresh temp directory per run, and the cron handler is
exercised both directly (`runDueChecks`) and through a real
scheduled-event dispatch (`mf.getWorker().scheduled(...)` — v5 has
no `dispatchScheduled`).

Deploying requires the owner's Cloudflare account and a real D1
`database_id` in `wrangler.toml` (the committed id is a placeholder).
Nothing in this package deploys itself.
