# RADAR — Cloudflare-only architecture (plan change, 2026-12-14)

Owner decision (2026-12-14, supersedes the Oracle-origin plan in
RADAR_INFRASTRUCTURE.md): **everything free, Cloudflare only**, plus the
integrations needed for RADAR to genuinely watch the whole network.
This document (1) records the verified Free-plan limits, (2) maps every
component of the current Node/PostgreSQL stack onto Cloudflare, and
(3) gives the parity verdict with every hard ceiling and degradation
named. Nothing here is deployed: there is no Cloudflare account yet.

All limits below were verified on **2026-12-14** against official
Cloudflare documentation (URLs per row). Where the official docs do not
state a value, this document says so instead of repeating folklore.

## 1. Verified Free-plan limits (2026-12-14)

| Product | Free limit | Source |
|---|---|---|
| Workers | 100,000 requests/day; **10 ms CPU per invocation** (HTTP and Cron); 128 MB memory per isolate; 50 subrequests/invocation (1,000 to Cloudflare-internal services); 6 concurrent outbound connections awaiting headers; 100 workers/account | [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/), [Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Pages | 500 builds/month, 1 concurrent build, 20 min build timeout; static-asset requests free and unlimited; Pages Functions share the Workers quota; 20,000 files/site, 25 MiB/file; 100 projects/account | [Pages Limits](https://developers.cloudflare.com/pages/platform/limits/) |
| D1 | 5M rows read/day; **100,000 rows written/day**; 5 GB total storage; max 500 MB per database; 10 databases/account; 50 queries per invocation; 30 s max query time | [D1 Pricing](https://developers.cloudflare.com/d1/platform/pricing), [D1 Limits](https://developers.cloudflare.com/d1/platform/limits/) |
| KV | 100,000 reads/day; **1,000 writes/day** (1 write/s per key); 1,000 deletes/day; 1,000 lists/day; 1 GB storage; value ≤ 25 MiB; eventual consistency (≥60 s propagation) | [KV Pricing](https://developers.cloudflare.com/kv/platform/pricing), [KV Limits](https://developers.cloudflare.com/kv/platform/limits) |
| R2 | 10 GB-month storage; 1M Class A ops/month; 10M Class B ops/month; egress free | [R2 Pricing](https://developers.cloudflare.com/r2/pricing/) |
| Queues | 10,000 operations/day (a typical delivery = write+read+delete = 3 ops ⇒ ~3,300 messages/day); retention 24 h (fixed); message ≤ 128 KB | [Queues Pricing](https://developers.cloudflare.com/queues/platform/pricing), [Queues Limits](https://developers.cloudflare.com/queues/platform/limits/) |
| Workflows | 3,000 steps/day; requests shared with Workers (100k/day); 10 ms CPU per invocation; 1 GB-month state storage; ≤1,024 steps/workflow; 100 concurrent instances/account; completed-instance retention 3 days | [Workflows Pricing](https://developers.cloudflare.com/workflows/reference/pricing/), [Workflows Limits](https://developers.cloudflare.com/workflows/reference/limits/) |
| Cron Triggers | **5 triggers per account**; minimum interval 1 minute; UTC only; scheduled() wall time 15 min, CPU 10 ms | [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers), [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Durable Objects | Available on Free **only SQLite-backed** (KV-backed DO is Paid): 100,000 requests/day; 13,000 GB-s duration/day; SQLite 5M rows read / 100k rows written per day; 5 GB stored | [DO Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing) |
| Vectorize | 5M stored dimensions; 30M queried dimensions/month; 100 indexes/account; ≤1,536 dimensions/vector | [Vectorize Pricing](https://developers.cloudflare.com/vectorize/platform/pricing) |
| Workers AI | **10,000 Neurons/day per account** (shared pool, resets 00:00 UTC); overage fails on Free | [Workers AI Pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| Browser Run (ex-Browser Rendering) | 10 browser-minutes/day; 3 concurrent browsers; 60 s browser timeout; 5 crawl jobs/day | [Browser Run Pricing](https://developers.cloudflare.com/browser-run/pricing/), [Limits](https://developers.cloudflare.com/browser-run/limits/) |
| Cache | Tiered Cache (Smart Topology) is free on all plans; **Cache Reserve is NOT free** (paid add-on, no free pool). Plain CDN caching is free | [Tiered Cache](https://developers.cloudflare.com/cache/about/tiered-cache), [Cache Reserve](https://developers.cloudflare.com/cache/advanced-configuration/cache-reserve) |
| Workers Logs | From 2026-12-01: 0.5 GB/day ingestion, 7-day retention, shared account pool; after the limit Cloudflare **stops ingesting** until reset | [Observability Pricing](https://developers.cloudflare.com/observability/pricing/) |
| Web Crypto | Full `crypto.subtle` surface incl. PBKDF2 (deriveBits/deriveKey), HKDF, AES-GCM, HMAC, SHA-256; **Argon2 and scrypt do not appear in the official supported-algorithms table** (no native support); **no official PBKDF2 iteration cap is published** | [Web Crypto API](https://developers.cloudflare.com/workers/runtime-apis/web-crypto) |
| Workers fetch | Fetch addressed directly at an IP is not allowed (URLs only); error 1024 = subrequest to a Cloudflare IP; error 1021 = host unreachable for a Worker; custom ports in subrequests are ignored | [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/), [Known issues](https://developers.cloudflare.com/workers/platform/known-issues) |

**Not confirmed from official sources (do not plan on these):** a
PBKDF2 iteration ceiling; an explicit official statement that Workers
fetch blocks RFC-1918 destinations as a class (only IP-literal fetches,
Cloudflare-IP fetches and unreachable-host errors are documented); the
definitive list of Workers AI models excluded from the Free allocation;
a per-zone Cron Trigger limit (only the per-account limit of 5 is
documented). One official inconsistency: Workers Limits lists a 64 MiB
max script size while Workflows Limits still lists 3 MB for Free — plan
against the lower value wherever Workflows are involved.

## 2. Where the current RADAR breaks the Free limits

| Current component | Free-plan collision | Free workaround inside the platform |
|---|---|---|
| Password hashing with **scrypt** (`@radar/domain/password.ts`, Node `crypto.scrypt`) | scrypt is not in WebCrypto; a pure-JS/WASM scrypt at production parameters will not fit 10 ms CPU | PBKDF2-HMAC-SHA256 via WebCrypto (hardware-fast, async) with a high iteration count — the count must be benchmarked against the 10 ms CPU budget on the platform (no official cap is published). Sessions in the CF edition should prefer **API keys / passkeys (WebAuthn)** and treat password auth as a degraded path |
| Web Push payload encryption (AES-128-GCM + ECDH, `web-push` library) | The Node library does not run on Workers; CPU budget is tight but WebCrypto AES-GCM/ECDH are native and fast | Re-implement the RFC 8291/8188 encryption with WebCrypto (small, well-specified); VAPID JWT with ES256 via WebCrypto. Feasible; not yet built in CF-1 |
| Long missions (multi-step research, provider fan-out) in one request/worker job | 10 ms CPU per invocation (wall-clock waiting on fetch does **not** count as CPU), 50 subrequests per invocation, no long-running process | Decompose into **Workflows steps** (3,000 free steps/day, wall-clock per step unlimited) fed by **Queues** (~3,300 deliveries/day) and Cron Triggers; each step is a fresh 10 ms CPU budget. Total daily throughput is the ceiling, not per-request time |
| Permanent worker loop polling a PG job queue | No long-running processes exist on Workers | Cron Triggers (≥1 min) + Queues consumers + Workflow instances replace the loop |
| PostgreSQL `pg_trgm` / full-text / composite FK tenant isolation | D1 is SQLite: no pg_trgm, no composite FKs, no `jsonb` operators | FTS5 (SQLite built-in) for text search; tenant isolation by `organization_id` predicates + tests (same discipline as the CF-1 slice); JSON stored as TEXT with application-side canonicalization |
| Audit hash chain insert with `SELECT … FOR UPDATE` head lock | D1 has no row locks / pgcrypto | WebCrypto SHA-256 + UNIQUE(prev_hash) constraint + bounded retry (implemented in CF-1, `apps/cloudflare/src/db.ts`) |
| Embeddings in pgvector | — (fits) | Vectorize free pool is generous (5M stored dims); queried-dimensions pool (30M/month) is consumed by index size × queries, so large indexes eat the query budget — named ceiling |
| File/object storage (S3) | — (fits) | R2 free tier (10 GB-month, free egress) |

## 3. Component mapping (current stack → Cloudflare-only)

| Current | Cloudflare-only | Free limit that binds | Risk / notes |
|---|---|---|---|
| API (Fastify on Node) | **Workers** (plain fetch handler or Hono) | 10 ms CPU, 50 subrequests, 100k req/day | CPU-heavy handlers must move work to steps/queues. CF-1 uses a dependency-free router |
| PostgreSQL + pgvector | **D1** (+ **Vectorize** for embeddings) | 100k rows written/day, 500 MB/database, 5 GB total | Write amplification is the binding constraint: snapshots, audit rows, ledger rows all consume the same daily pool. Retention/pruning becomes a product feature, not housekeeping |
| PG job queue + worker loop | **Queues** + **Cron Triggers** + **Workflows** | ~3,300 queue deliveries/day; 3,000 workflow steps/day; 5 cron triggers/account | Retries/dead-letter semantics exist in Queues; ordering is not guaranteed (same as now) |
| Cron inside worker (due watches, digests) | **Cron Triggers** | 1-minute minimum interval, UTC | One trigger can fan out to all due work (CF-1 pattern) |
| S3-compatible storage | **R2** | 10 GB-month | Fine for documents/exports at RADAR's scale |
| Sessions (cookie + hashed token in PG) | **D1** (same hash pattern) or KV | KV writes are scarce (1,000/day) — sessions belong in D1, not KV | KV is for config/feature flags, not per-request writes |
| Cache / static PWA | **Pages** (+ Tiered Cache free) | 500 builds/month | Static assets are free and unlimited — the PWA is the easiest move |
| Web Push sending | **Workers + WebCrypto** | 10 ms CPU (native crypto OK) | Push *receiving* in the PWA is unchanged (browser-side) |
| Model router / AI calls | **Workers AI** free pool + external APIs from Workers | 10,000 Neurons/day total | This is a hard product ceiling: free-tier AI is a daily ration shared by all users, not per-user. BYOK external providers (OpenRouter etc.) remain `unconfigured` without keys, exactly as now |
| Browser-based fetching (none in core; Browser Rendering was a candidate) | **Browser Run** | 10 browser-minutes/day | Effectively a demo quota — JS-heavy page fetching cannot be a free production path |
| Logs/observability | **Workers Logs** | 0.5 GB/day, 7-day retention, ingestion stops at the cap | Production debugging on Free is time-boxed by retention |
| Rate limiting / per-key counters | **Durable Objects (SQLite)** | 100k DO requests/day, shared SQLite pools with D1 class limits | The platform-correct answer; CF-1 keeps a named per-isolate in-memory counter instead |
| SSRF protection with DNS resolution | **URL rules only** (no DNS API in Workers) | — | **Named weakening**: hostname→private-IP rebinding cannot be detected inside a Worker; platform blocks IP-literal fetches and Cloudflare-IP fetches but publishes no RFC-1918 guarantee. See `apps/cloudflare/src/providers.ts` |

## 4. Verdict — parity is NOT achievable on Free; this is the maximum

A **full-parity** Cloudflare edition does not exist within the Free
plan. The blockers are quantitative, not architectural:

1. **100,000 D1 rows written/day** caps total system writes
   (snapshots + alerts + audit + ledger + jobs combined).
2. **10,000 Workers AI Neurons/day per account** caps all AI use for
   all users together.
3. **~3,300 queue deliveries/day and 3,000 workflow steps/day** cap
   background work.
4. **100,000 worker requests/day** caps API traffic.
5. **10 ms CPU per invocation** bans scrypt-class password hashing and
   any CPU-heavy in-request processing (large parses, big diffs of
   200 KB snapshots are already a budget item, not a given).
6. **Browser Run: 10 minutes/day** — no real browser fetching.
7. **Workers Logs stop ingesting at 0.5 GB/day**, 7-day retention.

What CAN be built — the **RADAR CF edition**, and what CF-1 proves:

- The **monitoring heart at full functional parity**: sources registry,
  watch targets, cron checks, snapshots, diff, deduplicated alerts,
  API-key auth, chained audit — same rules and algorithms as the main
  stack (CF-1, `apps/cloudflare/`).
- The **PWA on Pages** at parity (static hosting is genuinely free).
- **Read-heavy APIs and registry/search lookups** within the request
  and rows-read budgets (5M rows read/day is comparatively generous).
- **Workflows/Queues-based missions** with a hard daily step budget —
  missions become a rationed resource with honest `insufficient_budget`
  style states, never silently degraded quality.

Named degradations of the CF edition (never hidden):

- No user sessions/passwords in CF-1: API-key auth only; password auth
  would return as PBKDF2 (weaker than scrypt at equal CPU) or passkeys.
- SSRF guard is URL-rules-only (no DNS pinning/rebinding detection).
- Rate limiting is per-isolate until a Durable Object counter is built.
- AI features share one 10k-Neuron daily pool for the whole account.
- Biała Lista has no CF adapter in CF-1 (the main-stack adapter is
  Node-side; from this VM its host also blocks TLS — from Cloudflare's
  edge the situation may differ, but unverified means unclaimed).
- Web Push sending is designed (WebCrypto) but not built in CF-1.
- Multi-tenant isolation in D1 rests on `organization_id` predicates
  and tests — SQLite has no composite FKs to enforce it in the schema.

**Recommendation:** treat the CF edition as the owner's free production
track for monitoring + PWA + light API, and keep the Node/PostgreSQL
monolith as the full edition (it remains the reference implementation
and the only place some features exist). Both share contracts, provider
definitions and algorithms; neither pretends to be the other.

## 5. What CF-1 built (proof, not plan)

`apps/cloudflare/` — one Worker + D1:

- D1 schema (`migrations/0001_init.sql`, `0002_integrations.sql`):
  sources, watch_targets, snapshots, alerts, api_keys (Stage 8 hash
  pattern), audit_logs + audit_chain_head (Stage 8-audit chain, same
  canonicalization as `@radar/domain`).
- Cron every 15 min → due watch checks for types: `url`, `rss`, `krs`,
  `eli`, `bzp`, `gdelt`, `nbp`, `hackernews` — providers ported to
  Workers fetch with health evidence recorded per run.
- HTTP API: `/healthz`, `/readyz`, `/v1/sources` (+ `verify` probes),
  watch CRUD + manual `check`, `/v1/alerts`, `/v1/audit/verify`.
- Miniflare tests with a local HTTP fixture server (RSS/page/KRS):
  baseline→change→alert, dedupe on repeated transitions, cross-key
  isolation, chain verification + tamper detection, SSRF rule tests.

Deploy still needs the owner's Cloudflare account, a real D1 database
and a domain — see FINAL_READINESS.md (CF gate) and
docs/runbooks/STAGING.md.
